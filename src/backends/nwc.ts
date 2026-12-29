import { Relay } from "nostr-tools/relay";
import { finalizeEvent, getPublicKey } from "nostr-tools/pure";
import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { decodeInvoiceLoose } from "../bolt11";
import { hexToBytes } from "../crypto";
import { InvoiceError, PaymentError } from "../errors";
import type {
  Balance,
  CreateInvoiceParams,
  DecodedInvoice,
  Invoice,
  PaymentResult,
  WalletBackend,
} from "../types";

const REQUEST_KIND = 23194;
const RESPONSE_KIND = 23195;

export interface NwcConnection {
  walletPubkey: string;
  relays: string[];
  secretHex: string;
}

export function parseNwcUrl(url: string): NwcConnection {
  const trimmed = url.trim();
  if (!trimmed.startsWith("nostr+walletconnect://") && !trimmed.startsWith("nostrwalletconnect://")) {
    throw new InvoiceError("NWC_URL must be a nostr+walletconnect:// connection string");
  }
  const normalized = trimmed.replace("nostrwalletconnect://", "nostr+walletconnect://");
  const parsed = new URL(normalized.replace("nostr+walletconnect://", "https://"));
  const walletPubkey = parsed.hostname || parsed.pathname.replace(/^\//, "");
  const relays = parsed.searchParams.getAll("relay");
  const secretHex = parsed.searchParams.get("secret");
  if (!/^[0-9a-f]{64}$/i.test(walletPubkey)) {
    throw new InvoiceError("NWC connection string is missing a wallet public key");
  }
  if (!secretHex || !/^[0-9a-f]{64}$/i.test(secretHex)) {
    throw new InvoiceError("NWC connection string is missing a client secret");
  }
  if (relays.length === 0) {
    throw new InvoiceError("NWC connection string is missing a relay");
  }
  return { walletPubkey: walletPubkey.toLowerCase(), relays, secretHex: secretHex.toLowerCase() };
}

interface NwcResponse {
  result_type?: string;
  error?: { code?: string; message?: string } | null;
  result?: Record<string, unknown>;
}

export class NwcBackend implements WalletBackend {
  readonly kind = "nwc" as const;
  readonly simulated = false;
  private readonly connection: NwcConnection;
  private readonly secretKey: Uint8Array;
  private encryption: "nip44" | "nip04" = "nip44";

  constructor(nwcUrl: string) {
    this.connection = parseNwcUrl(nwcUrl);
    this.secretKey = hexToBytes(this.connection.secretHex);
  }

  async getBalance(): Promise<Balance> {
    const result = await this.call("get_balance", {});
    const msats = Number(result.balance ?? 0);
    return { balanceSats: Math.floor(msats / 1000) };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const result = await this.call("make_invoice", {
      amount: params.amountSats * 1000,
      description: params.memo,
      expiry: params.expirySeconds ?? 3600,
    });
    const now = Math.floor(Date.now() / 1000);
    return {
      bolt11: String(result.invoice ?? ""),
      paymentHash: String(result.payment_hash ?? ""),
      amountSats: Math.floor(Number(result.amount ?? params.amountSats * 1000) / 1000),
      memo: params.memo,
      status: "open",
      createdAt: Number(result.created_at ?? now),
      expiresAt: Number(result.expires_at ?? now + (params.expirySeconds ?? 3600)),
    };
  }

  async payInvoice(bolt11: string): Promise<PaymentResult> {
    const decoded = decodeInvoiceLoose(bolt11);
    const result = await this.call("pay_invoice", { invoice: bolt11 });
    return {
      paymentHash: decoded.paymentHash ?? "",
      preimage: String(result.preimage ?? ""),
      amountSats: decoded.amountSats ?? 0,
      feeSats: Math.floor(Number(result.fees_paid ?? 0) / 1000),
      status: "succeeded",
      bolt11,
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const result = await this.call("lookup_invoice", { payment_hash: paymentHash });
    const settled = Boolean(result.settled_at) || result.state === "settled" || Boolean(result.preimage);
    return {
      bolt11: String(result.invoice ?? ""),
      paymentHash: String(result.payment_hash ?? paymentHash),
      amountSats: Math.floor(Number(result.amount ?? 0) / 1000),
      memo: typeof result.description === "string" ? result.description : undefined,
      status: settled ? "paid" : "open",
      createdAt: Number(result.created_at ?? 0),
      expiresAt: Number(result.expires_at ?? 0),
      preimage: typeof result.preimage === "string" ? result.preimage : undefined,
    };
  }

  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    return decodeInvoiceLoose(bolt11);
  }

  private async call(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>> {
    const relayUrl = this.connection.relays[0];
    const relay = await Relay.connect(relayUrl);
    try {
      const clientPubkey = getPublicKey(this.secretKey);
      const payload = JSON.stringify({ method, params });
      const content = this.encrypt(payload);
      const event = finalizeEvent(
        {
          kind: REQUEST_KIND,
          created_at: Math.floor(Date.now() / 1000),
          tags: [
            ["p", this.connection.walletPubkey],
            ["encryption", this.encryption === "nip44" ? "nip44_v2" : "nip04"],
          ],
          content,
        },
        this.secretKey,
      );

      const response = await new Promise<NwcResponse>((resolve, reject) => {
        const timer = setTimeout(() => {
          sub.close();
          reject(new PaymentError(`NWC ${method} timed out`));
        }, 20_000);

        const sub = relay.subscribe(
          [
            {
              kinds: [RESPONSE_KIND],
              authors: [this.connection.walletPubkey],
              "#e": [event.id],
              "#p": [clientPubkey],
            },
          ],
          {
            onevent: (incoming) => {
              try {
                const plaintext = this.decrypt(incoming.content);
                clearTimeout(timer);
                sub.close();
                resolve(JSON.parse(plaintext) as NwcResponse);
              } catch (error) {
                clearTimeout(timer);
                sub.close();
                reject(error);
              }
            },
          },
        );

        relay.publish(event).catch((error) => {
          clearTimeout(timer);
          sub.close();
          reject(error);
        });
      });

      if (response.error) {
        throw new PaymentError(response.error.message ?? response.error.code ?? "NWC request failed");
      }
      return response.result ?? {};
    } finally {
      relay.close();
    }
  }

  private encrypt(plaintext: string): string {
    if (this.encryption === "nip04") {
      return nip04.encrypt(this.secretKey, this.connection.walletPubkey, plaintext);
    }
    const key = nip44.v2.utils.getConversationKey(this.secretKey, this.connection.walletPubkey);
    return nip44.v2.encrypt(plaintext, key);
  }

  private decrypt(payload: string): string {
    try {
      const key = nip44.v2.utils.getConversationKey(this.secretKey, this.connection.walletPubkey);
      return nip44.v2.decrypt(payload, key);
    } catch {
      this.encryption = "nip04";
      return nip04.decrypt(this.secretKey, this.connection.walletPubkey, payload);
    }
  }
}

export function nwcFromEnv(env: NodeJS.ProcessEnv = process.env): NwcBackend {
  if (!env.NWC_URL) {
    throw new InvoiceError("Set NWC_URL to a Nostr Wallet Connect connection string");
  }
  return new NwcBackend(env.NWC_URL);
}

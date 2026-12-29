import * as nip04 from "nostr-tools/nip04";
import * as nip44 from "nostr-tools/nip44";
import { finalizeEvent, getPublicKey, verifyEvent } from "nostr-tools/pure";
import { AbstractRelay } from "nostr-tools/abstract-relay";
import { decodeInvoice } from "../bolt11";
import { assertPreimage, preimageMatches } from "../crypto";
import { PaymentError, PaymentUnknownError, WalletError, ZapkitError } from "../errors";
import type {
  Balance,
  CreateInvoiceParams,
  Invoice,
  Network,
  PaymentLookup,
  PaymentResult,
  WalletBackend,
} from "../types";

const INFO_KIND = 13194;
const REQUEST_KIND = 23194;
const RESPONSE_KIND = 23195;
const CONNECT_TIMEOUT_MS = 8_000;
const REPLY_TIMEOUT_MS = 20_000;
const PAY_TIMEOUT_MS = 45_000;

/** NIP-47 codes a wallet sends when it refused to attempt the payment, or the attempt ended without paying. */
const DEFINITE_FAILURES = new Set([
  "RATE_LIMITED",
  "NOT_IMPLEMENTED",
  "INSUFFICIENT_BALANCE",
  "QUOTA_EXCEEDED",
  "RESTRICTED",
  "UNAUTHORIZED",
  "UNSUPPORTED_ENCRYPTION",
  "BAD_REQUEST",
  "EXPIRED",
]);

export interface NwcConnection {
  walletPubkey: string;
  relays: string[];
  secretHex: string;
}

export interface NwcOptions {
  /** Replaces the WebSocket used for relays, for example to restrict where it may connect. */
  webSocket?: typeof WebSocket;
  /** How long to wait for a payment before reporting its outcome as unknown. */
  payTimeoutMs?: number;
}

export interface WalletInfo {
  alias?: string;
  network?: Network;
  methods: string[];
}

class NwcResponseError extends ZapkitError {
  constructor(
    readonly nwcCode: string,
    message: string,
  ) {
    super("WALLET_ERROR", message);
  }
}

export function parseNwcUrl(url: string): NwcConnection {
  const match = /^nostr\+?walletconnect:(?:\/\/)?([0-9a-f]{64})\/?\?(.+)$/i.exec(url.trim());
  if (!match) throw new ZapkitError("BAD_CONNECTION", "That is not a Nostr Wallet Connect string (nostr+walletconnect://...)");
  const params = new URLSearchParams(match[2]);
  const secretHex = params.get("secret") ?? "";
  if (!/^[0-9a-f]{64}$/i.test(secretHex)) throw new ZapkitError("BAD_CONNECTION", "The connection string has no valid secret");
  const relays = [...new Set(params.getAll("relay"))].filter((relay) => /^wss?:\/\//i.test(relay));
  if (relays.length === 0) throw new ZapkitError("BAD_CONNECTION", "The connection string has no relay");
  return { walletPubkey: match[1].toLowerCase(), relays: relays.slice(0, 4), secretHex: secretHex.toLowerCase() };
}

const toSats = (msats: unknown) => Math.floor(Number(msats ?? 0) / 1000);

export class NwcBackend implements WalletBackend {
  readonly kind = "nwc" as const;
  private readonly connection: NwcConnection;
  private readonly secretKey: Uint8Array;
  private readonly clientPubkey: string;
  private encryption?: "nip44_v2" | "nip04";

  constructor(
    nwcUrl: string,
    private readonly options: NwcOptions = {},
  ) {
    this.connection = parseNwcUrl(nwcUrl);
    this.secretKey = Uint8Array.from(Buffer.from(this.connection.secretHex, "hex"));
    this.clientPubkey = getPublicKey(this.secretKey);
  }

  async getInfo(): Promise<WalletInfo> {
    const result = await this.call("get_info", {});
    return {
      alias: typeof result.alias === "string" ? result.alias : undefined,
      network: ["mainnet", "testnet", "signet", "regtest"].includes(String(result.network))
        ? (result.network as Network)
        : undefined,
      methods: Array.isArray(result.methods) ? result.methods.map(String) : [],
    };
  }

  async getBalance(): Promise<Balance> {
    const result = await this.call("get_balance", {});
    return { balanceSats: toSats(result.balance) };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const result = await this.call("make_invoice", {
      amount: params.amountSats * 1000,
      description: params.memo ?? "",
      expiry: params.expirySeconds ?? 3600,
    });
    const decoded = decodeInvoice(String(result.invoice ?? ""));
    if (decoded.amountMsats !== params.amountSats * 1000) {
      throw new WalletError("The wallet returned an invoice for a different amount");
    }
    return {
      bolt11: decoded.bolt11,
      paymentHash: decoded.paymentHash,
      amountSats: params.amountSats,
      memo: params.memo,
      status: "open",
      createdAt: decoded.createdAt,
      expiresAt: decoded.expiresAt,
    };
  }

  async payInvoice(bolt11: string): Promise<PaymentResult> {
    const invoice = decodeInvoice(bolt11);
    let result: Record<string, unknown>;
    try {
      result = await this.call("pay_invoice", { invoice: invoice.bolt11 }, this.options.payTimeoutMs ?? PAY_TIMEOUT_MS);
    } catch (error) {
      if (!(error instanceof NwcResponseError)) throw error;
      if (DEFINITE_FAILURES.has(error.nwcCode)) throw new PaymentError(error.message);
      // PAYMENT_FAILED can also mean "timed out", and INTERNAL or OTHER can mean anything.
      const lookup = await this.lookupPayment(invoice.paymentHash).catch(() => undefined);
      if (lookup?.state === "failed") throw new PaymentError(error.message);
      if (lookup?.state !== "succeeded") throw new PaymentUnknownError(error.message);
      result = { preimage: lookup.preimage, fees_paid: (lookup.feeSats ?? 0) * 1000 };
    }
    return {
      bolt11: invoice.bolt11,
      paymentHash: invoice.paymentHash,
      preimage: assertPreimage(result.preimage, invoice.paymentHash),
      amountSats: invoice.amountSats ?? 0,
      feeSats: Math.ceil(Number(result.fees_paid ?? 0) / 1000),
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const result = await this.call("lookup_invoice", { payment_hash: paymentHash });
    const expiresAt = Number(result.expires_at ?? 0);
    const settled = Boolean(result.settled_at) || result.state === "settled";
    const expired = result.state === "expired" || (expiresAt > 0 && expiresAt <= Date.now() / 1000);
    return {
      bolt11: String(result.invoice ?? ""),
      paymentHash,
      amountSats: toSats(result.amount),
      memo: typeof result.description === "string" ? result.description : undefined,
      status: settled ? "paid" : expired ? "expired" : "open",
      createdAt: Number(result.created_at ?? 0),
      expiresAt,
    };
  }

  async lookupPayment(paymentHash: string): Promise<PaymentLookup> {
    let result: Record<string, unknown>;
    try {
      result = await this.call("lookup_invoice", { payment_hash: paymentHash });
    } catch (error) {
      if (error instanceof NwcResponseError && error.nwcCode === "NOT_FOUND") return { state: "not_found" };
      throw error;
    }
    const preimage = typeof result.preimage === "string" ? result.preimage : "";
    // A wallet paying its own invoice may return the incoming record, whose preimage exists before settlement.
    const settled = Boolean(result.settled_at) || result.state === "settled";
    if (settled && preimageMatches(preimage, paymentHash)) {
      return { state: "succeeded", preimage, feeSats: Math.ceil(Number(result.fees_paid ?? 0) / 1000) };
    }
    return { state: result.state === "failed" && result.type !== "incoming" ? "failed" : "pending" };
  }

  private async call(
    method: string,
    params: Record<string, unknown>,
    timeoutMs = REPLY_TIMEOUT_MS,
  ): Promise<Record<string, unknown>> {
    const relay = await this.connect();
    try {
      this.encryption ??= await this.negotiateEncryption(relay);
      return await this.request(relay, method, params, timeoutMs);
    } finally {
      relay.close();
    }
  }

  private async connect(): Promise<AbstractRelay> {
    let reason = "";
    for (const url of this.connection.relays) {
      try {
        return await AbstractRelay.connect(url, {
          verifyEvent,
          websocketImplementation: this.options.webSocket,
          timeout: CONNECT_TIMEOUT_MS,
        });
      } catch (error) {
        reason = error instanceof Error ? error.message : String(error);
      }
    }
    throw new WalletError(`Could not reach the wallet's relay${reason ? ` (${reason})` : ""}`);
  }

  /** Wallets that do not announce an encryption scheme only support NIP-04. */
  private negotiateEncryption(relay: AbstractRelay): Promise<"nip44_v2" | "nip04"> {
    return new Promise((resolve) => {
      let announced: string | undefined;
      const finish = () => {
        clearTimeout(timer);
        subscription.close();
        // NIP-47: a wallet that does not announce an encryption scheme only supports NIP-04.
        resolve(announced?.includes("nip44_v2") ? "nip44_v2" : "nip04");
      };
      const timer = setTimeout(finish, CONNECT_TIMEOUT_MS);
      const subscription = relay.subscribe([{ kinds: [INFO_KIND], authors: [this.connection.walletPubkey], limit: 1 }], {
        onevent: (event) => {
          announced = event.tags.find(([name]) => name === "encryption")?.[1] ?? "nip04";
        },
        oneose: finish,
      });
    });
  }

  private request(
    relay: AbstractRelay,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<Record<string, unknown>> {
    const now = Math.floor(Date.now() / 1000);
    const event = finalizeEvent(
      {
        kind: REQUEST_KIND,
        created_at: now,
        tags: [
          ["p", this.connection.walletPubkey],
          ["encryption", this.encryption ?? "nip44_v2"],
          ["expiration", String(now + Math.ceil(timeoutMs / 1000))],
        ],
        content: this.encrypt(JSON.stringify({ method, params })),
      },
      this.secretKey,
    );
    // Once the request may have left, a missing answer to a payment does not mean it failed.
    const noAnswer = (message: string) =>
      method === "pay_invoice" ? new PaymentUnknownError(message) : new WalletError(message);

    return new Promise((resolve, reject) => {
      const settle = (finish: () => void) => {
        clearTimeout(timer);
        relay.onclose = null;
        subscription.close();
        finish();
      };
      const timer = setTimeout(
        () => settle(() => reject(noAnswer("The wallet did not answer in time. Is it online?"))),
        timeoutMs,
      );
      relay.onclose = () => settle(() => reject(noAnswer("The relay closed the connection before the wallet answered")));
      const subscription = relay.subscribe(
        [{ kinds: [RESPONSE_KIND], authors: [this.connection.walletPubkey], "#e": [event.id], "#p": [this.clientPubkey] }],
        {
          onevent: (incoming) => {
            let response: { error?: { code?: string; message?: string } | null; result?: Record<string, unknown> };
            try {
              response = JSON.parse(this.decrypt(incoming.content));
            } catch {
              settle(() => reject(noAnswer("Could not read the wallet's answer")));
              return;
            }
            const { error, result } = response;
            settle(() =>
              error
                ? reject(new NwcResponseError(error.code ?? "OTHER", error.message || error.code || "The wallet refused"))
                : resolve(result ?? {}),
            );
          },
        },
      );
      relay.publish(event).catch((error: unknown) => {
        settle(() => reject(noAnswer(`The relay did not accept the request: ${String((error as Error)?.message ?? error)}`)));
      });
    });
  }

  private encrypt(plaintext: string): string {
    if (this.encryption === "nip04") return nip04.encrypt(this.secretKey, this.connection.walletPubkey, plaintext);
    return nip44.v2.encrypt(plaintext, this.conversationKey());
  }

  private decrypt(payload: string): string {
    if (payload.includes("?iv=")) return nip04.decrypt(this.secretKey, this.connection.walletPubkey, payload);
    return nip44.v2.decrypt(payload, this.conversationKey());
  }

  private conversationKey(): Uint8Array {
    return nip44.v2.utils.getConversationKey(this.secretKey, this.connection.walletPubkey);
  }
}

export function nwcFromEnv(env: NodeJS.ProcessEnv = process.env): NwcBackend {
  if (!env.NWC_URL) throw new WalletError("Set NWC_URL to a Nostr Wallet Connect string");
  return new NwcBackend(env.NWC_URL);
}

import { readFileSync } from "node:fs";
import { Agent, fetch as undiciFetch } from "undici";
import { decodeInvoiceLoose } from "../bolt11";
import { InvoiceError, PaymentError } from "../errors";
import type {
  Balance,
  CreateInvoiceParams,
  DecodedInvoice,
  Invoice,
  PaymentResult,
  WalletBackend,
} from "../types";

export interface LndConfig {
  restUrl: string;
  macaroonHex: string;
  tlsCertPath?: string;
  tlsSkipVerify?: boolean;
}

export class LndBackend implements WalletBackend {
  readonly kind = "lnd" as const;
  readonly simulated = false;
  private readonly dispatcher?: Agent;

  constructor(private readonly config: LndConfig) {
    if (!config.restUrl || !config.macaroonHex) {
      throw new Error("LND backend requires LND_REST_URL and LND_MACAROON");
    }
    if (config.tlsCertPath || config.tlsSkipVerify) {
      this.dispatcher = new Agent({
        connect: {
          ca: config.tlsCertPath ? readFileSync(config.tlsCertPath) : undefined,
          rejectUnauthorized: config.tlsSkipVerify ? false : true,
        },
      });
    }
  }

  async getBalance(): Promise<Balance> {
    const data = await this.request<{ balance?: string; local_balance?: { sat?: string } }>(
      "/v1/balance/channels",
    );
    const sats = Number(data.local_balance?.sat ?? data.balance ?? 0);
    return { balanceSats: sats };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const data = await this.request<{
      r_hash: string;
      payment_request: string;
    }>("/v1/invoices", {
      method: "POST",
      body: JSON.stringify({
        value: String(params.amountSats),
        memo: params.memo ?? "",
        expiry: String(params.expirySeconds ?? 3600),
      }),
    });
    const paymentHash = Buffer.from(data.r_hash, "base64").toString("hex");
    const now = Math.floor(Date.now() / 1000);
    return {
      bolt11: data.payment_request,
      paymentHash,
      amountSats: params.amountSats,
      memo: params.memo,
      status: "open",
      createdAt: now,
      expiresAt: now + (params.expirySeconds ?? 3600),
    };
  }

  async payInvoice(bolt11: string): Promise<PaymentResult> {
    const decoded = decodeInvoiceLoose(bolt11);
    const data = await this.request<{
      payment_error?: string;
      payment_preimage?: string;
      payment_hash?: string;
      payment_route?: { total_fees?: string; total_amt?: string };
    }>("/v1/channels/transactions", {
      method: "POST",
      body: JSON.stringify({ payment_request: bolt11 }),
    });
    if (data.payment_error) {
      throw new PaymentError(data.payment_error);
    }
    const preimage = data.payment_preimage
      ? Buffer.from(data.payment_preimage, "base64").toString("hex")
      : "";
    const paymentHash = data.payment_hash
      ? Buffer.from(data.payment_hash, "base64").toString("hex")
      : decoded.paymentHash ?? "";
    return {
      paymentHash,
      preimage,
      amountSats: decoded.amountSats ?? Number(data.payment_route?.total_amt ?? 0),
      feeSats: Number(data.payment_route?.total_fees ?? 0),
      status: "succeeded",
      bolt11,
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const hashB64 = Buffer.from(paymentHash, "hex").toString("base64url");
    const data = await this.request<{
      settled?: boolean;
      state?: string;
      value?: string;
      memo?: string;
      payment_request?: string;
      creation_date?: string;
      expiry?: string;
      r_preimage?: string;
    }>(`/v1/invoice/${hashB64}`);
    const createdAt = Number(data.creation_date ?? 0);
    const settled = Boolean(data.settled) || data.state === "SETTLED";
    return {
      bolt11: data.payment_request ?? "",
      paymentHash,
      amountSats: Number(data.value ?? 0),
      memo: data.memo,
      status: settled ? "paid" : "open",
      createdAt,
      expiresAt: createdAt + Number(data.expiry ?? 3600),
      preimage: settled && data.r_preimage ? Buffer.from(data.r_preimage, "base64").toString("hex") : undefined,
    };
  }

  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    return decodeInvoiceLoose(bolt11);
  }

  private async request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${this.config.restUrl.replace(/\/$/, "")}${path}`;
    const response = await undiciFetch(url, {
      method: init?.method ?? "GET",
      headers: {
        "Content-Type": "application/json",
        "Grpc-Metadata-macaroon": this.config.macaroonHex,
      },
      body: typeof init?.body === "string" ? init.body : undefined,
      dispatcher: this.dispatcher,
    });
    if (!response.ok) {
      const text = await response.text();
      throw new PaymentError(`LND ${response.status}: ${text.slice(0, 240)}`);
    }
    return (await response.json()) as T;
  }
}

export function lndFromEnv(env: NodeJS.ProcessEnv = process.env): LndBackend {
  const restUrl = env.LND_REST_URL;
  const macaroonHex = env.LND_MACAROON;
  if (!restUrl || !macaroonHex) {
    throw new InvoiceError("Set LND_REST_URL and LND_MACAROON");
  }
  return new LndBackend({
    restUrl,
    macaroonHex,
    tlsCertPath: env.LND_TLS_CERT_PATH || undefined,
    tlsSkipVerify: env.LND_TLS_SKIP_VERIFY === "true",
  });
}

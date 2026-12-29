import { readFileSync } from "node:fs";
import { Agent, fetch as undiciFetch } from "undici";
import { decodeInvoice } from "../bolt11";
import { assertPreimage } from "../crypto";
import { PaymentError, PaymentUnknownError, WalletError } from "../errors";
import type { Balance, CreateInvoiceParams, Invoice, PaymentLookup, PaymentResult, WalletBackend } from "../types";

export interface LndConfig {
  restUrl: string;
  macaroonHex: string;
  tlsCertPath?: string;
  /** Highest routing fee to accept, as a percentage of the payment. At least 10 sats are always allowed. */
  maxFeePercent?: number;
}

interface LndPayment {
  status?: string;
  payment_preimage?: string;
  fee_sat?: string;
  failure_reason?: string;
}

const PAY_TIMEOUT_SECONDS = 40;

export class LndBackend implements WalletBackend {
  readonly kind = "lnd" as const;
  private readonly dispatcher?: Agent;

  constructor(private readonly config: LndConfig) {
    if (config.tlsCertPath) {
      this.dispatcher = new Agent({ connect: { ca: readFileSync(config.tlsCertPath) } });
    }
  }

  async getBalance(): Promise<Balance> {
    const data = await this.json<{ local_balance?: { sat?: string } }>("/v1/balance/channels");
    return { balanceSats: Number(data.local_balance?.sat ?? 0) };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const data = await this.json<{ payment_request: string }>("/v1/invoices", {
      value: String(params.amountSats),
      memo: params.memo ?? "",
      expiry: String(params.expirySeconds ?? 3600),
    });
    const decoded = decodeInvoice(data.payment_request);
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
    const amountSats = invoice.amountSats ?? 0;
    const maxFee = Math.max(10, Math.ceil((amountSats * (this.config.maxFeePercent ?? 1)) / 100));
    let response: Awaited<ReturnType<typeof undiciFetch>>;
    let last: LndPayment | undefined;
    try {
      response = await this.send("/v2/router/send", {
        payment_request: invoice.bolt11,
        timeout_seconds: PAY_TIMEOUT_SECONDS,
        fee_limit_sat: String(maxFee),
        no_inflight_updates: true,
      });
      const body = await response.text();
      if (!response.ok) throw new PaymentError(`LND refused the payment: ${errorText(body)}`);
      for (const line of body.split("\n").filter(Boolean)) {
        const update = JSON.parse(line) as { result?: LndPayment; error?: { message?: string } };
        if (update.error) throw new PaymentError(`LND refused the payment: ${update.error.message}`);
        last = update.result ?? last;
      }
    } catch (error) {
      if (error instanceof PaymentError) throw error;
      throw new PaymentUnknownError(`Lost contact with LND during the payment: ${(error as Error).message}`);
    }
    if (last?.status === "FAILED") {
      throw new PaymentError(`Payment failed: ${readableReason(last.failure_reason)}`);
    }
    if (last?.status !== "SUCCEEDED") throw new PaymentUnknownError("LND has not finished this payment yet");
    return {
      bolt11: invoice.bolt11,
      paymentHash: invoice.paymentHash,
      preimage: assertPreimage(last.payment_preimage, invoice.paymentHash),
      amountSats,
      feeSats: Number(last.fee_sat ?? 0),
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const data = await this.json<{
      state?: string;
      value?: string;
      memo?: string;
      payment_request?: string;
      creation_date?: string;
      expiry?: string;
    }>(`/v1/invoice/${paymentHash}`);
    const createdAt = Number(data.creation_date ?? 0);
    const expiresAt = createdAt + Number(data.expiry ?? 3600);
    const status =
      data.state === "SETTLED"
        ? "paid"
        : expiresAt <= Date.now() / 1000
          ? "expired"
          : data.state === "CANCELED"
            ? "cancelled"
            : "open";
    return {
      bolt11: data.payment_request ?? "",
      paymentHash,
      amountSats: Number(data.value ?? 0),
      memo: data.memo,
      status,
      createdAt,
      expiresAt,
    };
  }

  async lookupPayment(paymentHash: string): Promise<PaymentLookup> {
    // LND wants the URL-safe alphabet but keeps the padding, which "base64url" drops.
    const hash = Buffer.from(paymentHash, "hex").toString("base64").replaceAll("+", "-").replaceAll("/", "_");
    const response = await this.send(`/v2/router/track/${hash}?no_inflight_updates=false`);
    if (response.status === 404) {
      await response.body?.cancel();
      return { state: "not_found" };
    }
    if (!response.ok || !response.body) {
      throw new WalletError(`LND answered ${response.status}: ${errorText(await response.text())}`);
    }
    // The stream stays open while a payment is in flight. Its first line is the current state.
    let line = "";
    for await (const chunk of response.body) {
      line += Buffer.from(chunk as Uint8Array).toString("utf8");
      if (line.includes("\n")) break;
    }
    const update = JSON.parse(line.split("\n")[0]) as { result?: LndPayment; error?: { code?: number; message?: string } };
    if (update.error?.code === 5) return { state: "not_found" };
    if (update.error) throw new WalletError(`LND: ${update.error.message}`);
    const payment = update.result;
    if (payment?.status === "SUCCEEDED") {
      return {
        state: "succeeded",
        preimage: assertPreimage(payment.payment_preimage, paymentHash),
        feeSats: Number(payment.fee_sat ?? 0),
      };
    }
    return { state: payment?.status === "FAILED" ? "failed" : "pending" };
  }

  private async json<T>(path: string, body?: unknown): Promise<T> {
    const response = await this.send(path, body);
    const text = await response.text();
    if (!response.ok) throw new WalletError(`LND answered ${response.status}: ${errorText(text)}`);
    return JSON.parse(text) as T;
  }

  private send(path: string, body?: unknown) {
    return undiciFetch(`${this.config.restUrl.replace(/\/$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "Grpc-Metadata-macaroon": this.config.macaroonHex },
      body: body === undefined ? undefined : JSON.stringify(body),
      dispatcher: this.dispatcher,
      signal: AbortSignal.timeout((PAY_TIMEOUT_SECONDS + 10) * 1000),
    });
  }
}

function errorText(body: string): string {
  try {
    const data = JSON.parse(body) as { message?: string; error?: { message?: string } };
    return data.message ?? data.error?.message ?? body.slice(0, 200);
  } catch {
    return body.slice(0, 200);
  }
}

function readableReason(reason = "unknown"): string {
  return reason.replace(/^FAILURE_REASON_/, "").replaceAll("_", " ").toLowerCase();
}

export function lndFromEnv(env: NodeJS.ProcessEnv = process.env): LndBackend {
  if (!env.LND_REST_URL || !env.LND_MACAROON) throw new WalletError("Set LND_REST_URL and LND_MACAROON");
  return new LndBackend({
    restUrl: env.LND_REST_URL,
    macaroonHex: env.LND_MACAROON,
    tlsCertPath: env.LND_TLS_CERT_PATH || undefined,
  });
}

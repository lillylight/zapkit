import { decodeInvoice } from "../bolt11";
import { assertPreimage } from "../crypto";
import { PaymentError, PaymentUnknownError, WalletError } from "../errors";
import type { Balance, CreateInvoiceParams, Invoice, PaymentLookup, PaymentResult, WalletBackend } from "../types";

export interface LnbitsConfig {
  url: string;
  /** Creates invoices and reads their status. */
  invoiceKey: string;
  /** Needed to pay. */
  adminKey: string;
}

interface LnbitsPayment {
  paid: boolean;
  status?: string;
  preimage?: string | null;
  /** LNbits reports `amount` and `fee` in millisatoshis, negative for outgoing payments. */
  details?: { amount?: number; fee?: number; memo?: string; bolt11?: string; preimage?: string | null };
}

const SETTLE_POLLS = 20;

export class LnbitsBackend implements WalletBackend {
  readonly kind = "lnbits" as const;

  constructor(private readonly config: LnbitsConfig) {}

  async getBalance(): Promise<Balance> {
    const data = await this.json<{ balance: number }>("/api/v1/wallet", this.config.invoiceKey);
    return { balanceSats: Math.floor(Number(data.balance) / 1000) };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const data = await this.json<{ bolt11?: string; payment_request?: string }>(
      "/api/v1/payments",
      this.config.invoiceKey,
      { out: false, amount: params.amountSats, memo: params.memo ?? "", expiry: params.expirySeconds ?? 3600 },
    );
    const decoded = decodeInvoice(data.bolt11 ?? data.payment_request ?? "");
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
    let response: Response;
    try {
      response = await this.send("/api/v1/payments", this.config.adminKey, { out: true, bolt11: invoice.bolt11 });
    } catch (error) {
      throw new PaymentUnknownError(`Lost contact with LNbits during the payment: ${(error as Error).message}`);
    }
    if (!response.ok) {
      const body = await response.text();
      const { message, status } = errorDetail(body);
      // 520 carries the payment's own status. Client errors are refused before anything is sent.
      const definite = status === "failed" || (response.status >= 400 && response.status < 500);
      throw definite ? new PaymentError(message) : new PaymentUnknownError(message);
    }
    for (let poll = 0; poll < SETTLE_POLLS; poll++) {
      const lookup = await this.lookupPayment(invoice.paymentHash).catch(() => undefined);
      if (lookup?.state === "failed") throw new PaymentError("LNbits reports that the payment failed");
      if (lookup?.state === "succeeded") {
        return {
          bolt11: invoice.bolt11,
          paymentHash: invoice.paymentHash,
          preimage: assertPreimage(lookup.preimage, invoice.paymentHash),
          amountSats: invoice.amountSats ?? 0,
          feeSats: lookup.feeSats ?? 0,
        };
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    throw new PaymentUnknownError("LNbits has not finished this payment yet");
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const data = await this.json<LnbitsPayment>(`/api/v1/payments/${paymentHash}`, this.config.invoiceKey);
    const decoded = decodeInvoice(data.details?.bolt11 ?? "");
    const expired = decoded.expiresAt <= Date.now() / 1000;
    return {
      bolt11: decoded.bolt11,
      paymentHash,
      amountSats: decoded.amountSats ?? 0,
      memo: data.details?.memo,
      status: data.paid ? "paid" : expired ? "expired" : data.status === "failed" ? "cancelled" : "open",
      createdAt: decoded.createdAt,
      expiresAt: decoded.expiresAt,
    };
  }

  async lookupPayment(paymentHash: string): Promise<PaymentLookup> {
    const response = await this.send(`/api/v1/payments/${paymentHash}`, this.config.adminKey);
    if (response.status === 404) return { state: "not_found" };
    if (!response.ok) throw new WalletError(errorDetail(await response.text()).message);
    const data = (await response.json()) as LnbitsPayment;
    if (!data.paid) return { state: data.status === "failed" ? "failed" : "pending" };
    return {
      state: "succeeded",
      preimage: data.preimage ?? data.details?.preimage ?? undefined,
      feeSats: Math.ceil(Math.abs(Number(data.details?.fee ?? 0)) / 1000),
    };
  }

  private async json<T>(path: string, apiKey: string, body?: unknown): Promise<T> {
    const response = await this.send(path, apiKey, body);
    if (!response.ok) throw new WalletError(errorDetail(await response.text()).message);
    return (await response.json()) as T;
  }

  private send(path: string, apiKey: string, body?: unknown): Promise<Response> {
    return fetch(`${this.config.url.replace(/\/$/, "")}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json", "X-Api-Key": apiKey },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  }
}

function errorDetail(body: string): { message: string; status?: string } {
  try {
    const data = JSON.parse(body) as { detail?: unknown; status?: string };
    if (typeof data.detail === "string") return { message: `LNbits: ${data.detail}`, status: data.status };
  } catch {
    // Not JSON.
  }
  return { message: `LNbits: ${body.slice(0, 200)}` };
}

export function lnbitsFromEnv(env: NodeJS.ProcessEnv = process.env): LnbitsBackend {
  const { LNBITS_URL: url, LNBITS_INVOICE_KEY: invoiceKey, LNBITS_ADMIN_KEY: adminKey } = env;
  if (!url || !invoiceKey || !adminKey) {
    throw new WalletError("Set LNBITS_URL, LNBITS_INVOICE_KEY and LNBITS_ADMIN_KEY");
  }
  return new LnbitsBackend({ url, invoiceKey, adminKey });
}

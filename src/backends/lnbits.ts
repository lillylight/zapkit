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

export interface LnbitsConfig {
  url: string;
  invoiceKey: string;
  adminKey: string;
}

export class LnbitsBackend implements WalletBackend {
  readonly kind = "lnbits" as const;
  readonly simulated = false;

  constructor(private readonly config: LnbitsConfig) {
    if (!config.url || !config.invoiceKey || !config.adminKey) {
      throw new Error("LNbits backend requires LNBITS_URL, LNBITS_INVOICE_KEY, and LNBITS_ADMIN_KEY");
    }
  }

  async getBalance(): Promise<Balance> {
    const data = await this.request<{ balance: number }>("/api/v1/wallet", this.config.invoiceKey);
    // LNbits reports balance in millisatoshis.
    return { balanceSats: Math.floor(Number(data.balance) / 1000) };
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    const data = await this.request<{
      payment_hash: string;
      payment_request: string;
    }>("/api/v1/payments", this.config.invoiceKey, {
      method: "POST",
      body: JSON.stringify({
        out: false,
        amount: params.amountSats,
        memo: params.memo ?? "",
        expiry: params.expirySeconds ?? 3600,
      }),
    });
    const now = Math.floor(Date.now() / 1000);
    return {
      bolt11: data.payment_request,
      paymentHash: data.payment_hash,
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
      payment_hash: string;
      checking_id?: string;
    }>("/api/v1/payments", this.config.adminKey, {
      method: "POST",
      body: JSON.stringify({ out: true, bolt11 }),
    });

    const status = await this.lookupPayment(data.checking_id ?? data.payment_hash);
    if (!status.preimage && status.status !== "paid") {
      // LNbits pay is usually synchronous; poll briefly if the node is still routing.
      for (let i = 0; i < 8; i++) {
        await sleep(400);
        const again = await this.lookupPayment(data.checking_id ?? data.payment_hash);
        if (again.status === "paid") {
          return {
            paymentHash: data.payment_hash,
            preimage: again.preimage ?? "",
            amountSats: decoded.amountSats ?? again.amountSats,
            feeSats: 0,
            status: "succeeded",
            bolt11,
          };
        }
      }
    }

    return {
      paymentHash: data.payment_hash,
      preimage: status.preimage ?? "",
      amountSats: decoded.amountSats ?? status.amountSats,
      feeSats: 0,
      status: status.status === "paid" ? "succeeded" : "pending",
      bolt11,
    };
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    const paid = await this.lookupPayment(paymentHash);
    return {
      bolt11: paid.bolt11 ?? "",
      paymentHash,
      amountSats: paid.amountSats,
      memo: paid.memo,
      status: paid.status,
      createdAt: paid.createdAt,
      expiresAt: paid.createdAt,
      preimage: paid.preimage,
    };
  }

  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    return decodeInvoiceLoose(bolt11);
  }

  private async lookupPayment(checkingId: string): Promise<{
    status: Invoice["status"];
    amountSats: number;
    memo?: string;
    bolt11?: string;
    preimage?: string;
    createdAt: number;
  }> {
    const data = await this.request<{
      paid: boolean;
      preimage?: string;
      details?: {
        amount?: number;
        memo?: string;
        bolt11?: string;
        status?: string;
        time?: number;
        preimage?: string;
      };
    }>(`/api/v1/payments/${encodeURIComponent(checkingId)}`, this.config.invoiceKey);

    const details = data.details ?? {};
    const amount = Math.abs(Number(details.amount ?? 0));
    // Incoming amounts are sats; some LNbits versions use msats for outgoing.
    const amountSats = amount > 1_000_000 ? Math.floor(amount / 1000) : amount;
    return {
      status: data.paid ? "paid" : details.status === "failed" ? "cancelled" : "open",
      amountSats,
      memo: details.memo,
      bolt11: details.bolt11,
      preimage: data.preimage ?? details.preimage,
      createdAt: details.time ?? Math.floor(Date.now() / 1000),
    };
  }

  private async request<T>(path: string, apiKey: string, init?: RequestInit): Promise<T> {
    const url = `${this.config.url.replace(/\/$/, "")}${path}`;
    const response = await fetch(url, {
      ...init,
      headers: {
        "Content-Type": "application/json",
        "X-Api-Key": apiKey,
        ...(init?.headers ?? {}),
      },
    });
    if (!response.ok) {
      const text = await response.text();
      throw new PaymentError(`LNbits ${response.status}: ${text.slice(0, 240)}`);
    }
    return (await response.json()) as T;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function lnbitsFromEnv(env: NodeJS.ProcessEnv = process.env): LnbitsBackend {
  const url = env.LNBITS_URL;
  const invoiceKey = env.LNBITS_INVOICE_KEY;
  const adminKey = env.LNBITS_ADMIN_KEY;
  if (!url || !invoiceKey || !adminKey) {
    throw new InvoiceError("Set LNBITS_URL, LNBITS_INVOICE_KEY, and LNBITS_ADMIN_KEY");
  }
  return new LnbitsBackend({ url, invoiceKey, adminKey });
}

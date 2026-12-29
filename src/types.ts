export type InvoiceStatus = "open" | "paid" | "expired" | "cancelled";

export type Network = "mainnet" | "testnet" | "signet" | "regtest";

export interface CreateInvoiceParams {
  amountSats: number;
  memo?: string;
  expirySeconds?: number;
}

export interface Invoice {
  bolt11: string;
  paymentHash: string;
  amountSats: number;
  memo?: string;
  status: InvoiceStatus;
  createdAt: number;
  expiresAt: number;
}

export interface PaymentResult {
  bolt11: string;
  paymentHash: string;
  /** Proof of payment. Always checked against the payment hash. */
  preimage: string;
  amountSats: number;
  feeSats: number;
}

/** State of an outgoing payment. "not_found" means the wallet has no record of it. */
export interface PaymentLookup {
  state: "succeeded" | "failed" | "pending" | "not_found";
  preimage?: string;
  feeSats?: number;
}

export interface Balance {
  balanceSats: number;
}

export interface DecodedInvoice {
  bolt11: string;
  network: Network;
  paymentHash: string;
  /** Rounded up to a whole sat, so a budget check never under-counts. Absent on amountless invoices. */
  amountSats?: number;
  amountMsats?: number;
  memo?: string;
  descriptionHash?: string;
  payee?: string;
  createdAt: number;
  expiresAt: number;
}

export interface Budget {
  /** Reject any single payment above this amount. */
  maxPaymentSats?: number;
  /** Reject payments that would push UTC-day spend over this amount. */
  dailyLimitSats?: number;
  /** Reject payments that would push lifetime spend over this amount. */
  totalLimitSats?: number;
}

export interface BudgetSnapshot {
  budget: Budget;
  spentTodaySats: number;
  spentTotalSats: number;
  remainingTodaySats: number | null;
  remainingTotalSats: number | null;
  dayKey: string;
}

export type BackendKind = "nwc" | "lnbits" | "lnd";

export interface WalletBackend {
  readonly kind: BackendKind;
  getBalance(): Promise<Balance>;
  createInvoice(params: CreateInvoiceParams): Promise<Invoice>;
  /**
   * Resolves only when the payment settled. Rejects with PaymentError when it
   * definitely did not, and with PaymentUnknownError when it might have.
   */
  payInvoice(bolt11: string): Promise<PaymentResult>;
  /** Status of an invoice this wallet issued. */
  lookupInvoice(paymentHash: string): Promise<Invoice>;
  /** Status of a payment this wallet sent. */
  lookupPayment(paymentHash: string): Promise<PaymentLookup>;
}

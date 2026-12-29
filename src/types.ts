export type InvoiceStatus = "open" | "paid" | "expired" | "cancelled";

export type PaymentStatus = "pending" | "succeeded" | "failed";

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
  /** Present only after settlement, and only to the payee or after a successful pay. */
  preimage?: string;
}

export interface PaymentResult {
  paymentHash: string;
  preimage: string;
  amountSats: number;
  feeSats: number;
  status: PaymentStatus;
  bolt11: string;
}

export interface Balance {
  balanceSats: number;
}

export interface DecodedInvoice {
  bolt11: string;
  paymentHash?: string;
  amountSats?: number;
  memo?: string;
  expiresAt?: number;
  network?: string;
  simulated: boolean;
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

export type BackendKind = "mock" | "nwc" | "lnbits" | "lnd";

export interface WalletBackend {
  readonly kind: BackendKind;
  readonly simulated: boolean;
  getBalance(): Promise<Balance>;
  createInvoice(params: CreateInvoiceParams): Promise<Invoice>;
  payInvoice(bolt11: string): Promise<PaymentResult>;
  lookupInvoice(paymentHash: string): Promise<Invoice>;
  decodeInvoice(bolt11: string): Promise<DecodedInvoice>;
}

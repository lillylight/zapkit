export class ZapkitError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ZapkitError";
    this.code = code;
  }
}

export class BudgetExceededError extends ZapkitError {
  constructor(message: string) {
    super("BUDGET_EXCEEDED", message);
    this.name = "BudgetExceededError";
  }
}

/** The payment definitely did not go through. */
export class PaymentError extends ZapkitError {
  constructor(message: string) {
    super("PAYMENT_FAILED", message);
    this.name = "PaymentError";
  }
}

/** The payment was sent but its outcome is not known. It may still settle: check before paying again. */
export class PaymentUnknownError extends ZapkitError {
  constructor(message: string) {
    super("PAYMENT_UNKNOWN", message);
    this.name = "PaymentUnknownError";
  }
}

export class WalletError extends ZapkitError {
  constructor(message: string) {
    super("WALLET_ERROR", message);
    this.name = "WalletError";
  }
}

export class InvoiceError extends ZapkitError {
  constructor(message: string) {
    super("INVOICE_ERROR", message);
    this.name = "InvoiceError";
  }
}

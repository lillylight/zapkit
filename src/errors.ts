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

export class PaymentError extends ZapkitError {
  constructor(message: string) {
    super("PAYMENT_FAILED", message);
    this.name = "PaymentError";
  }
}

export class InvoiceError extends ZapkitError {
  constructor(message: string) {
    super("INVOICE_ERROR", message);
    this.name = "InvoiceError";
  }
}

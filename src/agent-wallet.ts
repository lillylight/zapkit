import { decodePayableInvoice } from "./bolt11";
import { SpendingBudget, type BudgetStore } from "./budget";
import { PaymentUnknownError } from "./errors";
import type {
  Balance,
  Budget,
  BudgetSnapshot,
  CreateInvoiceParams,
  Invoice,
  PaymentLookup,
  PaymentResult,
  WalletBackend,
} from "./types";

export interface AgentWalletOptions {
  agentId: string;
  backend: WalletBackend;
  budget?: Budget;
  /** Where spend is counted. Defaults to memory, which resets when the process restarts. */
  budgetStore?: BudgetStore;
}

export class AgentWallet {
  readonly agentId: string;
  readonly backend: WalletBackend;
  private readonly spending: SpendingBudget;

  constructor(options: AgentWalletOptions) {
    this.agentId = options.agentId;
    this.backend = options.backend;
    this.spending = new SpendingBudget(options.budget, options.budgetStore);
  }

  getBudget(): BudgetSnapshot {
    return this.spending.snapshot();
  }

  getBalance(): Promise<Balance> {
    return this.backend.getBalance();
  }

  createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    return this.backend.createInvoice(params);
  }

  lookupInvoice(paymentHash: string): Promise<Invoice> {
    return this.backend.lookupInvoice(paymentHash);
  }

  lookupPayment(paymentHash: string): Promise<PaymentLookup> {
    return this.backend.lookupPayment(paymentHash);
  }

  /**
   * Pays an invoice within the budget. The amount always comes from the invoice.
   * When the outcome is unknown the money stays counted as spent.
   */
  async payInvoice(bolt11: string): Promise<PaymentResult> {
    const invoice = decodePayableInvoice(bolt11);
    const reservation = this.spending.reserve(invoice.amountSats);
    try {
      const result = await this.backend.payInvoice(invoice.bolt11);
      this.spending.addFee(reservation, result.feeSats);
      return result;
    } catch (error) {
      if (!(error instanceof PaymentUnknownError)) this.spending.release(reservation);
      throw error;
    }
  }
}

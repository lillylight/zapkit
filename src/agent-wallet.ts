import { amountSatsFromBolt11 } from "./bolt11";
import { SpendingBudget } from "./budget";
import { BudgetExceededError, PaymentError } from "./errors";
import type {
  Budget,
  BudgetSnapshot,
  CreateInvoiceParams,
  DecodedInvoice,
  Invoice,
  PaymentResult,
  WalletBackend,
} from "./types";

export interface AgentWalletOptions {
  agentId: string;
  backend: WalletBackend;
  budget?: Budget;
}

export class AgentWallet {
  readonly agentId: string;
  readonly backend: WalletBackend;
  private readonly spending: SpendingBudget;

  constructor(options: AgentWalletOptions) {
    this.agentId = options.agentId;
    this.backend = options.backend;
    this.spending = new SpendingBudget(options.budget ?? {});
  }

  get simulated(): boolean {
    return this.backend.simulated;
  }

  setBudget(budget: Budget): void {
    this.spending.setBudget(budget);
  }

  getBudget(): BudgetSnapshot {
    return this.spending.snapshot();
  }

  async getBalance() {
    return this.backend.getBalance();
  }

  async createInvoice(params: CreateInvoiceParams): Promise<Invoice> {
    return this.backend.createInvoice(params);
  }

  async decodeInvoice(bolt11: string): Promise<DecodedInvoice> {
    return this.backend.decodeInvoice(bolt11);
  }

  async lookupInvoice(paymentHash: string): Promise<Invoice> {
    return this.backend.lookupInvoice(paymentHash);
  }

  async payInvoice(bolt11: string, options?: { amountSats?: number }): Promise<PaymentResult> {
    const decoded = await this.backend.decodeInvoice(bolt11);
    const amountSats = options?.amountSats ?? decoded.amountSats ?? safeAmount(bolt11);
    if (amountSats === undefined) {
      throw new PaymentError("Cannot enforce a budget on an amountless invoice without amountSats");
    }
    this.spending.assertCanSpend(amountSats);
    const result = await this.backend.payInvoice(bolt11);
    if (result.status === "succeeded" || result.status === "pending") {
      this.spending.recordSpend(result.amountSats || amountSats);
    }
    return result;
  }
}

function safeAmount(bolt11: string): number | undefined {
  try {
    return amountSatsFromBolt11(bolt11);
  } catch {
    return undefined;
  }
}

export function createAgentWallet(options: AgentWalletOptions): AgentWallet {
  return new AgentWallet(options);
}

export { BudgetExceededError };

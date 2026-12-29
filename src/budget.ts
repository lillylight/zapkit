import { BudgetExceededError } from "./errors";
import type { Budget, BudgetSnapshot } from "./types";

function utcDayKey(now = Date.now()): string {
  return new Date(now).toISOString().slice(0, 10);
}

export class SpendingBudget {
  private budget: Budget;
  private spentTodaySats = 0;
  private spentTotalSats = 0;
  private dayKey = utcDayKey();

  constructor(budget: Budget = {}) {
    this.budget = { ...budget };
  }

  setBudget(budget: Budget): void {
    this.budget = { ...budget };
  }

  getBudget(): Budget {
    return { ...this.budget };
  }

  snapshot(now = Date.now()): BudgetSnapshot {
    this.rollDay(now);
    const remainingToday =
      this.budget.dailyLimitSats === undefined
        ? null
        : Math.max(0, this.budget.dailyLimitSats - this.spentTodaySats);
    const remainingTotal =
      this.budget.totalLimitSats === undefined
        ? null
        : Math.max(0, this.budget.totalLimitSats - this.spentTotalSats);
    return {
      budget: this.getBudget(),
      spentTodaySats: this.spentTodaySats,
      spentTotalSats: this.spentTotalSats,
      remainingTodaySats: remainingToday,
      remainingTotalSats: remainingTotal,
      dayKey: this.dayKey,
    };
  }

  assertCanSpend(amountSats: number, now = Date.now()): void {
    this.rollDay(now);
    if (!Number.isInteger(amountSats) || amountSats <= 0) {
      throw new BudgetExceededError("Payment amount must be a positive integer number of sats");
    }
    if (this.budget.maxPaymentSats !== undefined && amountSats > this.budget.maxPaymentSats) {
      throw new BudgetExceededError(
        `Payment of ${amountSats} sats exceeds max per payment of ${this.budget.maxPaymentSats} sats`,
      );
    }
    if (
      this.budget.dailyLimitSats !== undefined &&
      this.spentTodaySats + amountSats > this.budget.dailyLimitSats
    ) {
      throw new BudgetExceededError(
        `Payment of ${amountSats} sats would exceed daily limit of ${this.budget.dailyLimitSats} sats`,
      );
    }
    if (
      this.budget.totalLimitSats !== undefined &&
      this.spentTotalSats + amountSats > this.budget.totalLimitSats
    ) {
      throw new BudgetExceededError(
        `Payment of ${amountSats} sats would exceed total budget of ${this.budget.totalLimitSats} sats`,
      );
    }
  }

  recordSpend(amountSats: number, now = Date.now()): void {
    this.rollDay(now);
    this.spentTodaySats += amountSats;
    this.spentTotalSats += amountSats;
  }

  private rollDay(now: number): void {
    const key = utcDayKey(now);
    if (key !== this.dayKey) {
      this.dayKey = key;
      this.spentTodaySats = 0;
    }
  }
}

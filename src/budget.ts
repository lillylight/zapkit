import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { BudgetExceededError, ZapkitError } from "./errors";
import type { Budget, BudgetSnapshot } from "./types";

export interface BudgetState {
  dayKey: string;
  spentTodaySats: number;
  spentTotalSats: number;
}

export interface BudgetStore {
  /** Applies a change to the stored state as one atomic step and returns the new state. */
  update(change: (state: BudgetState) => BudgetState): BudgetState;
}

export interface Reservation {
  readonly amountSats: number;
  readonly dayKey: string;
}

const EMPTY: BudgetState = { dayKey: "", spentTodaySats: 0, spentTotalSats: 0 };

export class MemoryBudgetStore implements BudgetStore {
  private state = EMPTY;

  update(change: (state: BudgetState) => BudgetState): BudgetState {
    this.state = change(this.state);
    return this.state;
  }
}

const LOCK_WAIT_MS = 5_000;
const STALE_LOCK_MS = 30_000;

/** Keeps spend counters in a file, so limits survive restarts and hold across processes. */
export class FileBudgetStore implements BudgetStore {
  constructor(private readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }

  update(change: (state: BudgetState) => BudgetState): BudgetState {
    const lock = `${this.path}.lock`;
    this.acquire(lock);
    try {
      const next = change(this.read());
      const temporary = `${this.path}.tmp`;
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600 });
      renameSync(temporary, this.path);
      return next;
    } finally {
      rmSync(lock, { force: true });
    }
  }

  private read(): BudgetState {
    let raw: string;
    try {
      raw = readFileSync(this.path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return EMPTY;
      throw error;
    }
    let state: Partial<BudgetState> = {};
    try {
      state = JSON.parse(raw) as Partial<BudgetState>;
    } catch {
      // Falls through to the check below.
    }
    // Refuse instead of starting again from zero, which would silently restore the full budget.
    if (
      typeof state.dayKey !== "string" ||
      !Number.isSafeInteger(state.spentTodaySats) ||
      !Number.isSafeInteger(state.spentTotalSats)
    ) {
      throw new ZapkitError("BUDGET_STATE", `The budget file ${this.path} is damaged. Fix or delete it to continue.`);
    }
    return state as BudgetState;
  }

  private acquire(lock: string): void {
    const deadline = Date.now() + LOCK_WAIT_MS;
    for (;;) {
      try {
        closeSync(openSync(lock, "wx"));
        return;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
      const age = Date.now() - (statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
      if (age > STALE_LOCK_MS) rmSync(lock, { force: true });
      else if (Date.now() > deadline) throw new ZapkitError("BUDGET_STATE", "Timed out waiting for the budget file");
      else Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

function rollDay(state: BudgetState, now: number): BudgetState {
  const dayKey = new Date(now).toISOString().slice(0, 10);
  return state.dayKey === dayKey ? state : { ...state, dayKey, spentTodaySats: 0 };
}

/**
 * Money is reserved before a payment is sent, so payments running at the same
 * time cannot each pass the check and overspend together.
 */
export class SpendingBudget {
  constructor(
    private readonly budget: Budget = {},
    private readonly store: BudgetStore = new MemoryBudgetStore(),
  ) {
    for (const [name, limit] of Object.entries(budget)) {
      if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0)) {
        throw new ZapkitError("BUDGET_CONFIG", `${name} must be a whole number of sats`);
      }
    }
  }

  snapshot(now = Date.now()): BudgetSnapshot {
    const state = this.store.update((current) => rollDay(current, now));
    const remaining = (limit: number | undefined, spent: number) =>
      limit === undefined ? null : Math.max(0, limit - spent);
    return {
      budget: { ...this.budget },
      spentTodaySats: state.spentTodaySats,
      spentTotalSats: state.spentTotalSats,
      remainingTodaySats: remaining(this.budget.dailyLimitSats, state.spentTodaySats),
      remainingTotalSats: remaining(this.budget.totalLimitSats, state.spentTotalSats),
      dayKey: state.dayKey,
    };
  }

  reserve(amountSats: number, now = Date.now()): Reservation {
    if (!Number.isSafeInteger(amountSats) || amountSats <= 0) {
      throw new BudgetExceededError("Payment amount must be a positive whole number of sats");
    }
    const { maxPaymentSats, dailyLimitSats, totalLimitSats } = this.budget;
    if (maxPaymentSats !== undefined && amountSats > maxPaymentSats) {
      throw new BudgetExceededError(`${amountSats} sats is over the ${maxPaymentSats} sat limit per payment`);
    }
    const state = this.store.update((current) => {
      const today = rollDay(current, now);
      if (dailyLimitSats !== undefined && today.spentTodaySats + amountSats > dailyLimitSats) {
        throw new BudgetExceededError(`${amountSats} sats would go over the daily limit of ${dailyLimitSats} sats`);
      }
      if (totalLimitSats !== undefined && today.spentTotalSats + amountSats > totalLimitSats) {
        throw new BudgetExceededError(`${amountSats} sats would go over the total limit of ${totalLimitSats} sats`);
      }
      return this.add(today, amountSats, today.dayKey);
    });
    return { amountSats, dayKey: state.dayKey };
  }

  /** Routing fees are only known afterwards, so they can take spend slightly over a limit. */
  addFee(reservation: Reservation, feeSats: number, now = Date.now()): void {
    if (feeSats > 0) this.store.update((state) => this.add(rollDay(state, now), feeSats, reservation.dayKey));
  }

  release(reservation: Reservation, now = Date.now()): void {
    this.store.update((state) => this.add(rollDay(state, now), -reservation.amountSats, reservation.dayKey));
  }

  private add(state: BudgetState, sats: number, dayKey: string): BudgetState {
    return {
      ...state,
      spentTodaySats: state.dayKey === dayKey ? Math.max(0, state.spentTodaySats + sats) : state.spentTodaySats,
      spentTotalSats: Math.max(0, state.spentTotalSats + sats),
    };
  }
}

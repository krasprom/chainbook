/**
 * Process-wide daily Helius credit budget.
 *
 * Chainbook's dominant paid resource is Helius credits (Wallet API, Enhanced
 * API, DAS RPC). Open registration + per-wallet sync means a botswarm or one
 * abusive account could burn the monthly plan in a day. This is the same
 * defence the AI narrator already has (EXPLAIN_GLOBAL_BUDGET_USD_PER_DAY) but
 * for the on-chain side.
 *
 * The model is deliberately coarse: we track an *estimate* of credits spent
 * since UTC midnight in memory (the plan is per-account, not per-process, so a
 * restart resetting the counter is acceptable — it's a cost ceiling, not
 * billing). Each Helius request records a weight via `recordHeliusCredits`;
 * the sync entry point checks `assertHeliusBudget` before doing expensive work
 * and short-circuits with a typed error when the day's cap is reached.
 *
 * Disabled by default (cap = 0 ⇒ no gate) so dev/test are unaffected; set
 * HELIUS_DAILY_CREDIT_BUDGET in prod to arm it.
 */

export class HeliusBudgetExhaustedError extends Error {
  readonly status = 503;
  constructor(public readonly retryAfterSec: number) {
    super('Daily on-chain data budget reached. Try again tomorrow.');
    this.name = 'HeliusBudgetExhaustedError';
  }
}

let spent = 0;
let windowStart = utcDayStart(Date.now());

function utcDayStart(nowMs: number): number {
  const d = new Date(nowMs);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}
function nextUtcMidnight(nowMs: number): number {
  return utcDayStart(nowMs) + 24 * 60 * 60 * 1000;
}

function rollIfNewDay(nowMs: number): void {
  const today = utcDayStart(nowMs);
  if (today !== windowStart) {
    windowStart = today;
    spent = 0;
  }
}

function budgetCap(): number {
  const raw = Number(process.env['HELIUS_DAILY_CREDIT_BUDGET'] ?? 0);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

/** Record credits consumed by a Helius call. No-op when the gate is disabled. */
export function recordHeliusCredits(credits: number, now: () => number = Date.now): void {
  if (budgetCap() === 0) return;
  if (!Number.isFinite(credits) || credits <= 0) return;
  rollIfNewDay(now());
  spent += credits;
}

/**
 * Throw HeliusBudgetExhaustedError if today's estimated spend has reached the
 * cap. Called at the start of an expensive flow (sync). No-op when disabled.
 */
export function assertHeliusBudget(now: () => number = Date.now): void {
  const cap = budgetCap();
  if (cap === 0) return;
  const t = now();
  rollIfNewDay(t);
  if (spent >= cap) {
    const retryAfterSec = Math.max(1, Math.ceil((nextUtcMidnight(t) - t) / 1000));
    throw new HeliusBudgetExhaustedError(retryAfterSec);
  }
}

/** Current estimated spend today — for diagnostics / tests. */
export function heliusBudgetState(): { spent: number; cap: number } {
  return { spent, cap: budgetCap() };
}

/** Test seam. */
export function _resetHeliusBudgetForTests(): void {
  spent = 0;
  windowStart = utcDayStart(Date.now());
}

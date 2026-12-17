/**
 * Daily dispatch budget — the runner's hard ceiling on upstream model
 * calls per UTC day.
 *
 * Why this exists (Dec 6, 2026): the only validated keyless provider
 * (Pollinations anonymous) caps at 100 replies/day/IP and answers 402
 * FREE_LIMIT once that is spent. The runner had no daily governor: with
 * 20 dispatch slots and a 30s per-slot gap it could fire ~2,880
 * dispatches a day, so it burned the 100-reply cap within the first
 * hours and then 402'd for the rest of the day — the fleet looked "up"
 * but did nothing. A per-tick cap is not enough; the limit is per DAY.
 *
 * This module is the pure, testable core: a UTC-day counter that rolls
 * over at midnight, a cap, and the arithmetic the runner uses to decide
 * whether another dispatch may start. The runner consumes one unit per
 * dispatch that actually reaches the endpoint; a dispatch refused for
 * budget never counts and never reaches the provider.
 *
 * The cap is configuration, not a constant of nature: on the anonymous
 * tier it must stay under the provider's daily limit (default 90, a
 * safety margin under 100); with a Pollinations API key the provider
 * has no per-IP daily cap, so the operator raises it (see
 * `TEAMZ_DAILY_DISPATCH_CAP` in scripts/runner.ts).
 */

/** Default cap: 190/day (Jesse, Dec 7, 2026 — was 90, a safety margin under the anonymous tier's 100/day). The fleet runs on keyed DeepInfra, which has no per-IP daily cap, and 90 starved the machine mid-day (Dec 7: 91/90 by 03:36 MST, nothing could dispatch). */
/** Raised 190 -> 5000 Dec 17, 2026 (Jesse: fix harvest): 190 was sized for Pollinations anonymous; on keyed NVIDIA/DeepInfra it starved harvest by 09:31 MST and needz went dry silently. Harvest watchdog alerts if this ever binds with due work. */
export const DEFAULT_DAILY_DISPATCH_CAP = 5000;

/** The persisted daily counter. */
export interface DispatchBudgetState {
  /** UTC day key, `YYYY-MM-DD`. */
  day: string;
  /** Dispatches actually started today. */
  used: number;
  /** The cap in force today (recorded so a mid-day change is visible). */
  cap: number;
}

/** UTC day key for a timestamp, e.g. `2026-12-06`. */
export function utcDayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

/** A fresh counter for the given day. */
export function emptyDispatchBudget(
  nowMs: number,
  cap: number = DEFAULT_DAILY_DISPATCH_CAP,
): DispatchBudgetState {
  return { day: utcDayKey(nowMs), used: 0, cap: normalizeCap(cap) };
}

function normalizeCap(cap: number): number {
  if (!Number.isFinite(cap) || cap < 0) return DEFAULT_DAILY_DISPATCH_CAP;
  return Math.floor(cap);
}

/**
 * Roll the counter over at UTC midnight and refresh the cap. A state
 * from a previous day starts fresh (used = 0); the same day keeps its
 * count and only picks up a changed cap. Never mutates the input.
 */
export function rollDispatchBudget(
  state: DispatchBudgetState | undefined,
  nowMs: number,
  cap: number = DEFAULT_DAILY_DISPATCH_CAP,
): DispatchBudgetState {
  const day = utcDayKey(nowMs);
  const nextCap = normalizeCap(cap);
  if (!state || state.day !== day) return { day, used: 0, cap: nextCap };
  const used = Number.isFinite(state.used) && state.used > 0 ? Math.floor(state.used) : 0;
  return { day, used, cap: nextCap };
}

/** Dispatches still allowed today (never negative). */
export function remainingBudget(state: DispatchBudgetState): number {
  return Math.max(0, state.cap - state.used);
}

/** May another dispatch start right now? */
export function hasBudget(state: DispatchBudgetState): boolean {
  return remainingBudget(state) > 0;
}

/** Count one dispatch against today's budget. Never mutates the input. */
export function consumeBudget(state: DispatchBudgetState): DispatchBudgetState {
  return { ...state, used: state.used + 1 };
}

/**
 * Thrown by the runner's dispatch path when the daily budget is spent.
 * Callers treat it as a deferral (the work stays due and runs after the
 * UTC reset), never as a provider failure — it is not a 402 and must
 * not be recorded as one.
 */
export class DispatchBudgetExhaustedError extends Error {
  constructor(public readonly budget: DispatchBudgetState) {
    super(
      `daily dispatch budget exhausted (${budget.used}/${budget.cap} on ${budget.day}); ` +
        `work stays due and resumes after the UTC reset`,
    );
    this.name = 'DispatchBudgetExhaustedError';
  }
}

/** True when an error is the budget deferral (not a provider failure). */
export function isBudgetExhausted(err: unknown): err is DispatchBudgetExhaustedError {
  return err instanceof DispatchBudgetExhaustedError;
}

/**
 * Reviewer judgment quota — the 5/hour meter, as a pure, testable module.
 *
 * Teamily.md fixes the rule: "the judgment quota is 5 per reviewer per rolling
 * hour (revised down from 10 on Dec 3) … At the cap the item waits and retries
 * on a later tick; never auto-approved, never routed elsewhere." The rule is
 * implemented inside `scripts/runner-lib.ts` — a 213 KB module that also holds
 * dispatch, governance and the tick — so the meter cannot be tested on its own
 * and the UI cannot ask it a question without importing the whole runner.
 *
 * This module is that meter, extracted: a rolling-window count per reviewer,
 * the decision at the cap, and the exact time the next slot frees. It is pure
 * and DOM-free, so the in-tab runner, the jnet1 service and the fleet-health
 * view can all share one implementation instead of three copies that drift.
 *
 * It counts decisions; it never makes one.
 */

/** Judgment calls allowed per reviewer per rolling hour (Jesse, Dec 3 2026). */
export const JUDGMENT_QUOTA_PER_HOUR = 5;

/** The rolling window the quota is counted over. */
export const JUDGMENT_WINDOW_MS = 60 * 60 * 1000;

/** One recorded judgment call. */
export interface JudgmentRecord {
  reviewerId: string;
  /** Epoch ms the decision was recorded. */
  at: number;
}

export interface QuotaState {
  reviewerId: string;
  /** Decisions inside the window. */
  used: number;
  cap: number;
  remaining: number;
  /** May this reviewer decide one more item right now? */
  allowed: boolean;
  /**
   * When the oldest counted decision leaves the window, i.e. the earliest
   * moment a slot frees. Null when a slot is free now.
   */
  nextSlotAt: number | null;
  reason: string;
}

/** The decisions by this reviewer that fall inside the window, oldest first. */
export function decisionsInWindow(
  records: JudgmentRecord[],
  reviewerId: string,
  nowMs: number,
  windowMs: number = JUDGMENT_WINDOW_MS,
): number[] {
  const since = nowMs - windowMs;
  const out: number[] = [];
  for (const r of records) {
    if (r.reviewerId !== reviewerId) continue;
    if (r.at <= since) continue;
    out.push(r.at);
  }
  return out.sort((x, y) => x - y);
}

/** How many judgment calls this reviewer has used in the window. */
export function countJudgmentCalls(
  records: JudgmentRecord[],
  reviewerId: string,
  nowMs: number,
  windowMs: number = JUDGMENT_WINDOW_MS,
): number {
  return decisionsInWindow(records, reviewerId, nowMs, windowMs).length;
}

/**
 * The quota decision for one reviewer.
 *
 * At the cap the answer is no and `nextSlotAt` names the exact moment the
 * oldest decision ages out — so the caller parks the item with a real time
 * instead of retrying every tick, and never auto-approves to clear the queue.
 */
export function quotaState(
  records: JudgmentRecord[],
  reviewerId: string,
  nowMs: number,
  cap: number = JUDGMENT_QUOTA_PER_HOUR,
  windowMs: number = JUDGMENT_WINDOW_MS,
): QuotaState {
  if (!Number.isInteger(cap) || cap < 1) throw new Error('the judgment quota must be a positive integer');
  const stamps = decisionsInWindow(records, reviewerId, nowMs, windowMs);
  const used = stamps.length;
  if (used < cap) {
    return {
      reviewerId,
      used,
      cap,
      remaining: cap - used,
      allowed: true,
      nextSlotAt: null,
      reason: `${used}/${cap} judgment calls in the last hour — ${cap - used} left`,
    };
  }
  const drop = used - cap + 1;
  const freeing = stamps[drop - 1];
  return {
    reviewerId,
    used,
    cap,
    remaining: 0,
    allowed: false,
    nextSlotAt: freeing + windowMs,
    reason: `judgment quota exhausted (${used}/${cap} in the last hour) — the item waits for the next free slot, never auto-approved`,
  };
}

/**
 * The fleet-wide view: which reviewers can decide now, and when the blocked
 * ones free up. Used by the fleet-health panel so a full quota is visible
 * before it becomes a backlog.
 */
export function fleetQuota(
  records: JudgmentRecord[],
  reviewerIds: string[],
  nowMs: number,
  cap: number = JUDGMENT_QUOTA_PER_HOUR,
  windowMs: number = JUDGMENT_WINDOW_MS,
): { states: QuotaState[]; available: number; totalRemaining: number } {
  const states = reviewerIds.map((id) => quotaState(records, id, nowMs, cap, windowMs));
  return {
    states,
    available: states.filter((s) => s.allowed).length,
    totalRemaining: states.reduce((n, s) => n + s.remaining, 0),
  };
}

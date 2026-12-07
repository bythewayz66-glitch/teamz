/**
 * Retry backoff — the missing delay between a failed stage and its retry.
 *
 * Gap. `lib/jobs.ts` `isJobDue` makes a job due again as soon as its schedule
 * says so, and a failed run does not advance the stage, so the very next tick
 * re-dispatches the same stage. A provider that is rate-limiting or down is
 * therefore hammered at tick rate, which is how a transient 429 becomes a
 * day-long outage.
 *
 * This module answers one question: given how many times this job + stage has
 * failed, when may it be tried again? The schedule is deterministic — no
 * jitter — because a jittered delay cannot be reproduced from the run log,
 * and the log is the only evidence the Reviewer has.
 */

export const BACKOFF = {
  /** First retry waits this long. */
  baseMs: 60_000,
  /** The delay never grows past this. */
  capMs: 6 * 60 * 60 * 1000,
  /** After this many failures the stage is not retried automatically. */
  maxAttempts: 5,
} as const;

export interface RetryDecision {
  /** Epoch ms the stage may be retried, or null when it may not. */
  at: number | null;
  /** The delay applied, or null when there is no retry. */
  delayMs: number | null;
  /** True when the attempt budget is spent and the caller must escalate. */
  exhausted: boolean;
  reason: string;
}

/**
 * Exponential backoff: base, 2x, 4x, 8x … capped. `attempts` is the number of
 * failures already recorded for this job + stage (1 after the first failure).
 */
export function nextAttemptAt(input: {
  attempts: number;
  lastFailedAt: number;
  baseMs?: number;
  capMs?: number;
  maxAttempts?: number;
}): RetryDecision {
  const baseMs = input.baseMs ?? BACKOFF.baseMs;
  const capMs = input.capMs ?? BACKOFF.capMs;
  const maxAttempts = input.maxAttempts ?? BACKOFF.maxAttempts;
  if (!Number.isInteger(input.attempts) || input.attempts < 0) throw new Error('attempts must be a non-negative integer');
  if (!Number.isFinite(input.lastFailedAt)) throw new Error('lastFailedAt must be a finite timestamp');
  if (!(baseMs > 0) || !(capMs >= baseMs)) throw new Error('baseMs must be positive and capMs at least baseMs');
  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) throw new Error('maxAttempts must be a positive integer');

  if (input.attempts >= maxAttempts) {
    return {
      at: null,
      delayMs: null,
      exhausted: true,
      reason: `${input.attempts} failed attempts is the limit (${maxAttempts}); escalate instead of retrying.`,
    };
  }
  const exponent = Math.max(0, input.attempts - 1);
  const delayMs = Math.min(capMs, baseMs * 2 ** exponent);
  return {
    at: input.lastFailedAt + delayMs,
    delayMs,
    exhausted: false,
    reason: `Attempt ${input.attempts + 1} waits ${Math.round(delayMs / 1000)}s after the failure.`,
  };
}

/** Is the stage allowed to retry at `nowMs`? */
export function mayRetryNow(decision: RetryDecision, nowMs: number): boolean {
  return decision.at !== null && nowMs >= decision.at;
}

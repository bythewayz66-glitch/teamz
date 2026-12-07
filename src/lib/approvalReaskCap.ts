/**
 * Approval re-ask cap — the missing brake on the approval TTL loop.
 *
 * `scripts/runner-rhythm.ts` expires an approval that sat unused past
 * `APPROVAL_TTL_MS` (12 h), and `lib/governance.ts` then treats it as neither
 * live nor pending, so the stage asks the Reviewer again. That is correct for
 * one expiry. It is a livelock for a stage nobody ever answers: expire →
 * re-ask → expire → re-ask, forever, each cycle costing a Reviewer judgment
 * out of the 5/hour quota that is the loop's scarcest resource.
 *
 * Teamily.md's rule for the analogous implement case is explicit — "if it
 * still stages no patch, it goes all the way back to Dreamz — no second
 * retry, no loop." This module applies the same shape to approvals: a job +
 * stage may be re-asked at most `maxReasks` times inside a rolling window;
 * past that the caller must escalate (send the problem to Dreamz) instead of
 * filing another request.
 *
 * Pure and DOM-free: it reads approval records and returns a decision. It
 * never mutates them and never decides the change itself.
 */

import type { ApprovalRequest } from './governance';
import type { JobStage } from './jobs';

/** Every threshold, so a spot-check can recompute the answer by hand. */
export const REASK = {
  /** Re-asks allowed per job + stage inside the window. */
  maxReasks: 2,
  /** The rolling window the cap is counted over. */
  windowMs: 24 * 60 * 60 * 1000,
} as const;

export interface ReaskState {
  /** May the caller file another approval request for this job + stage? */
  allowed: boolean;
  /** How many expiries of this job + stage fall inside the window. */
  reasks: number;
  cap: number;
  /** Human-readable reason, for the job history and the UI. */
  reason: string;
  /**
   * When the oldest counted expiry leaves the window, i.e. the earliest
   * moment a re-ask becomes allowed again. Null when a re-ask is allowed now.
   */
  nextEligibleAt: number | null;
}

/**
 * The expiry timestamps of this job + stage that fall inside the window,
 * oldest first. Only `expiredAt` counts: a denied or consumed approval is
 * history, not a re-ask, and a pending one has not been answered yet.
 */
export function reaskTimestamps(
  approvals: ApprovalRequest[],
  jobId: string,
  stage: JobStage,
  nowMs: number,
  windowMs: number = REASK.windowMs,
): number[] {
  const since = nowMs - windowMs;
  const out: number[] = [];
  for (const a of approvals) {
    if (a.jobId !== jobId || a.stage !== stage) continue;
    const expiredAt = a.expiredAt;
    if (typeof expiredAt !== 'number') continue;
    if (expiredAt <= since) continue;
    out.push(expiredAt);
  }
  return out.sort((x, y) => x - y);
}

/**
 * Decide whether another approval request may be filed for this job + stage.
 *
 * A stage with no expiry history is always allowed (the first ask is free).
 * At the cap the answer is no, with the exact time the window frees a slot,
 * so the caller can park the job with a real date instead of retrying blind.
 */
export function canReask(
  approvals: ApprovalRequest[],
  jobId: string,
  stage: JobStage,
  nowMs: number,
  cap: number = REASK.maxReasks,
  windowMs: number = REASK.windowMs,
): ReaskState {
  if (!Number.isInteger(cap) || cap < 0) throw new Error('the re-ask cap must be a non-negative integer');
  const stamps = reaskTimestamps(approvals, jobId, stage, nowMs, windowMs);
  if (stamps.length < cap) {
    return {
      allowed: true,
      reasks: stamps.length,
      cap,
      reason:
        stamps.length === 0
          ? 'first ask for this stage — no expiry history'
          : `re-ask ${stamps.length + 1} of ${cap} for this stage`,
      nextEligibleAt: null,
    };
  }
  // The slot frees when enough of the oldest expiries fall out of the window
  // that fewer than `cap` remain.
  const drop = stamps.length - cap + 1;
  const freeing = stamps[drop - 1];
  const nextEligibleAt = freeing + windowMs;
  return {
    allowed: false,
    reasks: stamps.length,
    cap,
    reason: `this stage has already been re-asked ${stamps.length} time(s) in the last ${Math.round(
      windowMs / 3_600_000,
    )} h — escalate to Dreamz instead of filing another request`,
    nextEligibleAt,
  };
}

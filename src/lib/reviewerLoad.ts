/**
 * Reviewer load — the 5/hour quota is a limit, not a plan.
 *
 * Gap. `lib/reviewerQuota.ts` (Batch 5) answers "may the Reviewer take one
 * more judgment now?". It does not answer the question the fleet actually
 * needs: given the approvals waiting and the rate they arrive, will the queue
 * drain or grow? A quota that is respected while the queue grows is a system
 * that is failing politely.
 *
 * This module projects the queue forward from the arrival rate and the quota,
 * and says whether it drains. It is arithmetic, not a forecast: it assumes the
 * current rate continues, and says so.
 */

export interface LoadInput {
  /** Approvals waiting now. */
  queued: number;
  /** Approvals that arrived in the last `windowMs`. */
  arrivedInWindow: number;
  windowMs: number;
  /** Judgments the Reviewer may make per hour. */
  perHour: number;
}

export interface LoadProjection {
  /** Approvals arriving per hour at the observed rate. */
  arrivalPerHour: number;
  /** Approvals the Reviewer can clear per hour. */
  servicePerHour: number;
  /** True when arrivals exceed service. */
  growing: boolean;
  /** Hours to clear the current queue, or null when it never clears. */
  drainHours: number | null;
  reason: string;
}

export const LOAD = {
  /** The Reviewer's judgment quota, per hour. */
  reviewerPerHour: 5,
} as const;

/**
 * Project the queue. `drainHours` is null when arrivals meet or exceed
 * service — the honest answer, rather than a very large number that reads as
 * "eventually".
 */
export function projectLoad(input: LoadInput): LoadProjection {
  if (!Number.isFinite(input.queued) || input.queued < 0) throw new Error('queued must be a non-negative number');
  if (!Number.isFinite(input.arrivedInWindow) || input.arrivedInWindow < 0) throw new Error('arrivedInWindow must be non-negative');
  if (!(input.windowMs > 0)) throw new Error('windowMs must be positive');
  if (!(input.perHour > 0)) throw new Error('perHour must be positive');

  const arrivalPerHour = (input.arrivedInWindow / input.windowMs) * 3_600_000;
  const servicePerHour = input.perHour;
  const net = servicePerHour - arrivalPerHour;
  const growing = net <= 0;
  const drainHours = growing ? null : input.queued / net;
  return {
    arrivalPerHour,
    servicePerHour,
    growing,
    drainHours,
    reason: growing
      ? `Arrivals (${arrivalPerHour.toFixed(1)}/h) meet or exceed the ${servicePerHour}/h quota, so the ${input.queued}-request queue never drains at this rate.`
      : `Arrivals (${arrivalPerHour.toFixed(1)}/h) are below the ${servicePerHour}/h quota; the ${input.queued}-request queue clears in about ${drainHours!.toFixed(1)} h.`,
  };
}

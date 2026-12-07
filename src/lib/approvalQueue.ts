/**
 * Approval queue fairness — the oldest request is not always the one to answer.
 *
 * Gap. `lib/governance.ts` `pendingApprovals` returns every undecided request
 * in array order, and the Reviewer's 5/hour quota means most of them wait.
 * Nothing ranks them, so a trivial `document` publish that arrived first is
 * answered before a `release` that has been blocking a job for two days. The
 * queue is FIFO by accident, and FIFO is the wrong policy for a scarce
 * decision-maker.
 *
 * This module ranks pending approvals by what answering them unblocks, and
 * says why each one is where it is.
 */

export interface PendingApproval {
  id: string;
  jobId: string;
  stage: string;
  requestedAt: number;
  /** True when the stage is high-stakes (release / advertise / sell / spend / publish / destructive). */
  highStakes: boolean;
  /** How many later stages of the job are waiting behind this one. */
  stagesBehind: number;
}

export const QUEUE = {
  /** Weight of each stage unblocked. */
  perStageBehind: 3,
  /** Weight of a high-stakes request. */
  highStakes: 5,
  /** Weight of waiting time, per hour. */
  waitPerHour: 1,
} as const;

export interface RankedApproval extends PendingApproval {
  score: number;
  reason: string;
}

/**
 * Higher score is answered first. High-stakes requests rank above routine ones
 * because they are the ones that spend money or publish; a request that
 * unblocks many stages ranks above one that unblocks none.
 */
export function rankApprovals(approvals: PendingApproval[], nowMs: number): RankedApproval[] {
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be a finite timestamp');
  return approvals
    .map((a) => {
      const waitHours = Math.max(0, (nowMs - a.requestedAt) / 3_600_000);
      const score =
        a.stagesBehind * QUEUE.perStageBehind +
        (a.highStakes ? QUEUE.highStakes : 0) +
        waitHours * QUEUE.waitPerHour;
      const parts: string[] = [];
      if (a.highStakes) parts.push('high-stakes');
      if (a.stagesBehind > 0) parts.push(`unblocks ${a.stagesBehind} stage${a.stagesBehind === 1 ? '' : 's'}`);
      parts.push(`waiting ${waitHours.toFixed(1)} h`);
      return { ...a, score, reason: parts.join(', ') };
    })
    .sort((x, y) => (y.score === x.score ? x.requestedAt - y.requestedAt : y.score - x.score));
}

/** The next `quota` requests to answer, in order. */
export function nextToAnswer(approvals: PendingApproval[], nowMs: number, quota: number): RankedApproval[] {
  if (!Number.isInteger(quota) || quota < 0) throw new Error('quota must be a non-negative integer');
  return rankApprovals(approvals, nowMs).slice(0, quota);
}

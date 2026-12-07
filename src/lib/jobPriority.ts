/**
 * Job priority — which due job runs first, and why.
 *
 * Gap. `scripts/runner-rhythm.ts` `pickJobsToStart` orders due jobs, but the
 * order is not a stated policy: a job that has been waiting three days for
 * one stage competes on equal terms with a job created a minute ago, and a
 * job that is one stage from done competes with one that has not started.
 * When the dispatch budget is short (see `lib/dispatchBudget.ts`) the order
 * decides which work actually happens, so it needs to be a rule, not an
 * accident of array order.
 *
 * This module scores a due job on three things that matter and nothing else:
 * how long it has waited, how close it is to done, and whether it is blocked
 * on a human. Pure: it reads job fields and returns a number.
 */

export interface PriorityInput {
  id: string;
  /** Epoch ms the job last ran, or null if it never has. */
  lastRunAt: number | null;
  createdAt: number;
  currentStageIndex: number;
  stageCount: number;
  /** True when the job is parked awaiting an approval. */
  awaitingApproval: boolean;
}

export const PRIORITY = {
  /** Weight of waiting time, per hour. */
  waitPerHour: 1,
  /** Weight of progress toward done, per completed stage. */
  progressPerStage: 4,
  /** A job blocked on a human is not competing for dispatch. */
  awaitingApprovalPenalty: -1000,
} as const;

export interface ScoredJob {
  id: string;
  score: number;
  /** The single biggest contributor, for the log. */
  dominant: 'wait' | 'progress' | 'blocked';
  reason: string;
}

/**
 * Higher score runs first. A job awaiting approval scores far below every
 * runnable job: it cannot be dispatched anyway, and letting it sit at the top
 * of the queue would hide the jobs that can.
 */
export function scoreJob(job: PriorityInput, nowMs: number): ScoredJob {
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be a finite timestamp');
  if (job.stageCount <= 0) throw new Error('a job needs at least one stage');
  if (job.currentStageIndex < 0 || job.currentStageIndex > job.stageCount) {
    throw new Error('currentStageIndex is outside the job');
  }
  if (job.awaitingApproval) {
    return {
      id: job.id,
      score: PRIORITY.awaitingApprovalPenalty,
      dominant: 'blocked',
      reason: 'Awaiting an approval, so it is not competing for a dispatch.',
    };
  }
  const since = job.lastRunAt ?? job.createdAt;
  const waitHours = Math.max(0, (nowMs - since) / 3_600_000);
  const waitScore = waitHours * PRIORITY.waitPerHour;
  const progressScore = job.currentStageIndex * PRIORITY.progressPerStage;
  const score = waitScore + progressScore;
  const dominant: ScoredJob['dominant'] = progressScore >= waitScore ? 'progress' : 'wait';
  const reason =
    dominant === 'progress'
      ? `${job.currentStageIndex} of ${job.stageCount} stages done, waiting ${waitHours.toFixed(1)} h.`
      : `Waiting ${waitHours.toFixed(1)} h, ${job.currentStageIndex} of ${job.stageCount} stages done.`;
  return { id: job.id, score, dominant, reason };
}

/** Due jobs, highest score first; ties broken by id so the order is stable. */
export function orderByPriority(jobs: PriorityInput[], nowMs: number): ScoredJob[] {
  return jobs
    .map((j) => scoreJob(j, nowMs))
    .sort((a, b) => (b.score === a.score ? a.id.localeCompare(b.id) : b.score - a.score));
}

/**
 * Job health — a job that is "active" and doing nothing.
 *
 * Gap. `lib/jobs.ts` has five statuses and `isJobDue` decides whether a job
 * fires. A job can be `active`, enabled, and never due — a cron expression
 * that never matches, an interval longer than the process lives, a stage
 * index past the end — and nothing reports it. The fleet view in
 * `lib/metering.ts` reports agent health, not job health, so a job that has
 * silently stopped is invisible until someone notices the work is not done.
 *
 * This module classifies a job from its own record: running, waiting, stalled,
 * or finished. `stalled` is the one that matters, and it is defined by
 * evidence (a last run older than the schedule allows), never by a guess.
 */

export type JobHealthState = 'running' | 'waiting' | 'stalled' | 'finished' | 'blocked';

export interface JobHealthInput {
  id: string;
  name: string;
  status: string;
  enabled: boolean;
  currentStageIndex: number;
  stageCount: number;
  lastRunAt: number | null;
  createdAt: number;
  /** The schedule's expected gap, in ms; null for a manual job. */
  expectedGapMs: number | null;
}

export interface JobHealth {
  id: string;
  name: string;
  state: JobHealthState;
  /** How long since the last run, or since creation when it never ran. */
  idleMs: number;
  reason: string;
}

export const JOB_HEALTH = {
  /** A job idle this many times its expected gap is stalled. */
  stallFactor: 3,
  /** A manual job idle this long is reported as waiting, not stalled. */
  manualIdleMs: 7 * 24 * 60 * 60 * 1000,
} as const;

/**
 * Classify one job. `stalled` requires an expected gap: without a schedule
 * there is no definition of "too long", and calling a manual job stalled
 * would be inventing a deadline its author never set.
 */
export function jobHealth(job: JobHealthInput, nowMs: number): JobHealth {
  if (!Number.isFinite(nowMs)) throw new Error('nowMs must be a finite timestamp');
  const idleMs = Math.max(0, nowMs - (job.lastRunAt ?? job.createdAt));
  const base = { id: job.id, name: job.name, idleMs };

  if (job.currentStageIndex >= job.stageCount) {
    return { ...base, state: 'finished', reason: 'Every stage is complete.' };
  }
  if (job.status === 'awaiting_approval') {
    return { ...base, state: 'blocked', reason: 'Parked awaiting an approval.' };
  }
  if (job.status === 'paused') {
    return { ...base, state: 'waiting', reason: 'Paused by hand.' };
  }
  if (job.status === 'failed') {
    return { ...base, state: 'stalled', reason: 'The job is marked failed and will not run again without a decision.' };
  }
  if (!job.enabled) {
    return { ...base, state: 'waiting', reason: 'Disabled.' };
  }
  if (job.expectedGapMs === null) {
    return {
      ...base,
      state: 'waiting',
      reason: 'A manual job; it runs only when started by hand.',
    };
  }
  const limit = job.expectedGapMs * JOB_HEALTH.stallFactor;
  if (idleMs > limit) {
    return {
      ...base,
      state: 'stalled',
      reason: `Idle ${Math.round(idleMs / 60000)} min, more than ${JOB_HEALTH.stallFactor}x its ${Math.round(job.expectedGapMs / 60000)} min schedule.`,
    };
  }
  return { ...base, state: 'waiting', reason: `Idle ${Math.round(idleMs / 60000)} min, inside its schedule.` };
}

/** The stalled jobs, worst first — the list a human should look at. */
export function stalledJobs(jobs: JobHealthInput[], nowMs: number): JobHealth[] {
  return jobs
    .map((j) => jobHealth(j, nowMs))
    .filter((h) => h.state === 'stalled')
    .sort((a, b) => b.idleMs - a.idleMs);
}

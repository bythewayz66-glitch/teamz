/**
 * Job lifecycle timeout — the dispatch-timeout primitive.
 *
 * Dreamz invented this as `job-lifecycle-timeout-primitive` (Batch 1, #5) and
 * it was built in the mem20 repo and moved native to Teamz Dec 17 2026
 * (`server/teamz_server/job_lifecycle.py`, inline merge Item 1)
 * but never wired into Teamz. Teamily.md states the rule Teamz is supposed to
 * follow:
 *
 *   "Dispatched runs have a timeout (default 30 min; per-run/job override via
 *    `dispatch_timeout_seconds` — the job-lifecycle-timeout primitive,
 *    `server/teamz_server/job_lifecycle.py`); `expire_dispatched_runs` fails overdue
 *    dispatched runs with `failure_reason: dispatch-timeout`. Runs with no
 *    dispatch timestamp are left alone, never failed on missing evidence."
 *
 * Teamz had only the 2-hour orphan reaper (`reapOrphanedRuns`), which is a
 * different rule with a different meaning: it assumes the *process* died.
 * A run whose process is alive but whose agent never answered is not an
 * orphan — it is a run that blew its budget, and it must fail at 30 minutes,
 * not 2 hours, or the job sits on a dead stage for 90 extra minutes while
 * every other job waits behind it.
 *
 * Design constraints, deliberately:
 *  - Pure: no I/O, no clock, no timers. The caller passes `nowMs`. Every rule
 *    is provable by a deterministic test.
 *  - It never invents a timestamp. A run with no `startedAt` is left alone —
 *    "never failed on missing evidence" is the pack's rule, and it is the
 *    right one: a missing timestamp is a data problem, not a timeout.
 *  - It fails the run through `completeStageRun`, so the stage does not
 *    advance, a gated stage's approval is not consumed, and the existing
 *    retry path picks it up on the next tick. It does not delete the run.
 */

import { completeStageRun, type ProductJob, type StageRunFailureReason } from '../src/lib/jobs';
import type { ApprovalRequest } from '../src/lib/governance';

/** Teamily.md: "default 30 min". */
export const DEFAULT_DISPATCH_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * The floor a per-job override may not go under. A stage that legitimately
 * needs a provider round trip cannot finish in under a minute, so a smaller
 * value would fail every run it touched — a footgun, not a setting.
 */
export const MIN_DISPATCH_TIMEOUT_MS = 60 * 1000;

/** The ceiling: the orphan reaper's 2 h backstop is the outer bound. */
export const MAX_DISPATCH_TIMEOUT_MS = 2 * 60 * 60 * 1000;

export interface LifecycleState {
  jobs: ProductJob[];
  approvals: ApprovalRequest[];
}

/** A lifecycle rule changed state, or noticed something worth recording. */
export interface LifecycleEvent {
  type: 'run_timed_out';
  /** Plain-words line for the tick log. */
  line: string;
  /** Structured fields for the telemetry log. */
  fields: Record<string, unknown>;
}

const minutes = (ms: number): number => Math.round(ms / 60000);

/**
 * The timeout that applies to one job: its own override when it has a sane
 * one, otherwise the 30-minute default.
 *
 * An override outside [MIN, MAX] is clamped rather than rejected. A job
 * record is data on disk that a human may have hand-edited; refusing to run
 * the whole tick because one job has `dispatchTimeoutMs: 5` would be a worse
 * failure than running it with a sane bound. The clamp is reported by the
 * caller's log line, not silently swallowed.
 */
export function dispatchTimeoutFor(job: ProductJob): number {
  const raw = job.dispatchTimeoutMs;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) return DEFAULT_DISPATCH_TIMEOUT_MS;
  return Math.min(Math.max(raw, MIN_DISPATCH_TIMEOUT_MS), MAX_DISPATCH_TIMEOUT_MS);
}

/**
 * Fail every dispatched run that has been in flight longer than its job's
 * timeout.
 *
 * This is the `expire_dispatched_runs` rule. It is deliberately separate
 * from `reapOrphanedRuns`:
 *  - the orphan reaper runs at boot with `minAgeMs = 0` (nothing can be in
 *    flight in a process that just started) and at 2 h as a backstop;
 *  - this rule runs every tick at the job's own budget, because a live
 *    process can still have a run that will never answer.
 *
 * A run with no `startedAt` is skipped: "runs with no dispatch timestamp are
 * left alone, never failed on missing evidence."
 */
export function expireDispatchedRuns(
  state: LifecycleState,
  nowMs: number,
  defaultTimeoutMs: number = DEFAULT_DISPATCH_TIMEOUT_MS,
): LifecycleEvent[] {
  const events: LifecycleEvent[] = [];
  for (const job of [...state.jobs]) {
    const timeoutMs = job.dispatchTimeoutMs === undefined ? defaultTimeoutMs : dispatchTimeoutFor(job);
    for (const run of job.runs) {
      if (run.status !== 'dispatched') continue;
      // No evidence of when it started: leave it alone.
      if (typeof run.startedAt !== 'number' || !Number.isFinite(run.startedAt)) continue;
      const ageMs = nowMs - run.startedAt;
      if (ageMs < timeoutMs) continue;
      // Re-read the job: an earlier run in this same loop may have changed it.
      const current = state.jobs.find((j) => j.id === job.id) ?? job;
      const done = completeStageRun(
        current,
        run.id,
        `dispatch-timeout: still "dispatched" after ${minutes(ageMs)} min (budget ${minutes(timeoutMs)} min) — the agent never answered; failed so the stage retries`,
        false,
        state.approvals,
        nowMs,
      );
      state.jobs = state.jobs.map((j) => (j.id === job.id ? done.job : j));
      state.approvals = done.approvals;
      // Stamp the machine-readable cause on the finished run. `completeStageRun`
      // records the human-readable output; this is the field an operator or a
      // dashboard can branch on without parsing prose.
      state.jobs = state.jobs.map((j) =>
        j.id === job.id
          ? {
              ...j,
              // Lossless requeue (Dec 17, 2026): due immediately instead
              // of sitting out the schedule startStage advanced; park
              // past the interruption attempt cap (see runner-rhythm).
              lastRunAt: 0,
              ...((run.attempts ?? 1) >= 5 && j.status === 'active'
                ? { status: 'paused' as const }
                : {}),
              runs: j.runs.map((r) =>
                r.id === run.id ? { ...r, failureReason: 'dispatch-timeout' as StageRunFailureReason } : r,
              ),
            }
          : j,
      );
      events.push({
        type: 'run_timed_out',
        line: `job ${job.name} / ${run.stage}: dispatched run timed out after ${minutes(ageMs)} min (budget ${minutes(timeoutMs)} min) — the stage will retry`,
        fields: {
          jobId: job.id,
          job: job.name,
          stage: run.stage,
          runId: run.id,
          ageMin: minutes(ageMs),
          budgetMin: minutes(timeoutMs),
          failureReason: 'dispatch-timeout',
        },
      });
    }
  }
  return events;
}

/**
 * Is this job currently holding a run that has blown its budget? Used by the
 * tick to explain why a job is not being dispatched, without mutating state.
 */
export function hasOverdueRun(job: ProductJob, nowMs: number): boolean {
  const timeoutMs = dispatchTimeoutFor(job);
  return job.runs.some(
    (r) =>
      r.status === 'dispatched' &&
      typeof r.startedAt === 'number' &&
      Number.isFinite(r.startedAt) &&
      nowMs - r.startedAt >= timeoutMs,
  );
}

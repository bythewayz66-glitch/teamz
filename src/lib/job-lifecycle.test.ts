/**
 * The dispatch-timeout rule (job-lifecycle-timeout primitive).
 *
 * Teamily.md states the rule Teamz is supposed to follow: "Dispatched runs
 * have a timeout (default 30 min; per-run/job override via
 * `dispatch_timeout_seconds`); `expire_dispatched_runs` fails overdue
 * dispatched runs with `failure_reason: dispatch-timeout`. Runs with no
 * dispatch timestamp are left alone, never failed on missing evidence."
 *
 * Before this, Teamz had only the 2 h orphan reaper, which assumes the
 * process died. These tests pin the difference: a live process with a run
 * that will never answer must fail at the job's budget, not at 2 h.
 */
import { describe, expect, it } from 'vitest';
import { createJob, currentStage, isJobDue, startStage, type ProductJob } from './jobs';
import {
  DEFAULT_DISPATCH_TIMEOUT_MS,
  MAX_DISPATCH_TIMEOUT_MS,
  MIN_DISPATCH_TIMEOUT_MS,
  dispatchTimeoutFor,
  expireDispatchedRuns,
  hasOverdueRun,
} from '../../scripts/job-lifecycle';

const T0 = 1_700_000_000_000;
const CHANNEL = 'conv-build-room';
const MIN = 60_000;

function job(overrides: { dispatchTimeoutMs?: number } = {}): ProductJob {
  return createJob(
    {
      name: 'lifecycle job',
      channelId: CHANNEL,
      stages: [
        { stage: 'implement', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.' },
        { stage: 'upgrade', agentId: 'agent-scout', prompt: 'Upgrade it.', expectedOutput: 'An upgrade.' },
      ],
      schedule: { kind: 'interval', everyMs: 1000 },
      ...overrides,
    },
    T0,
  );
}

/** A job with one run left `dispatched` at `startedAt`. */
function withDispatchedRun(startedAt: number, overrides: { dispatchTimeoutMs?: number } = {}) {
  const j = job(overrides);
  const started = startStage(j, [], startedAt);
  if (!started.ok) throw new Error('unreachable');
  return started.job;
}

describe('dispatchTimeoutFor', () => {
  it('defaults to 30 minutes', () => {
    expect(dispatchTimeoutFor(job())).toBe(30 * MIN);
    expect(DEFAULT_DISPATCH_TIMEOUT_MS).toBe(30 * MIN);
  });

  it('honours a per-job override', () => {
    expect(dispatchTimeoutFor(job({ dispatchTimeoutMs: 45 * MIN }))).toBe(45 * MIN);
  });

  it('clamps an override below the floor instead of failing every run', () => {
    expect(dispatchTimeoutFor(job({ dispatchTimeoutMs: 5_000 }))).toBe(MIN_DISPATCH_TIMEOUT_MS);
  });

  it('clamps an override above the 2 h orphan backstop', () => {
    expect(dispatchTimeoutFor(job({ dispatchTimeoutMs: 9 * 60 * MIN }))).toBe(MAX_DISPATCH_TIMEOUT_MS);
  });

  it('falls back to the default for a non-finite override', () => {
    expect(dispatchTimeoutFor(job({ dispatchTimeoutMs: Number.NaN }))).toBe(DEFAULT_DISPATCH_TIMEOUT_MS);
  });
});

describe('expireDispatchedRuns', () => {
  it('leaves a run inside its budget alone', () => {
    const state = { jobs: [withDispatchedRun(T0)], approvals: [] };
    const events = expireDispatchedRuns(state, T0 + 29 * MIN);
    expect(events).toHaveLength(0);
    expect(state.jobs[0].runs[0].status).toBe('dispatched');
  });

  it('fails a run that blew the 30-minute default, with failureReason dispatch-timeout', () => {
    const state = { jobs: [withDispatchedRun(T0)], approvals: [] };
    const events = expireDispatchedRuns(state, T0 + 31 * MIN);

    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('run_timed_out');
    expect(events[0].fields.failureReason).toBe('dispatch-timeout');
    expect(events[0].fields.budgetMin).toBe(30);

    const run = state.jobs[0].runs[0];
    expect(run.status).toBe('failed');
    expect(run.failureReason).toBe('dispatch-timeout');
    expect(run.output).toContain('dispatch-timeout');
    expect(run.output).toContain('31 min');
    // The stage did not advance.
    expect(state.jobs[0].currentStageIndex).toBe(0);
    expect(currentStage(state.jobs[0])?.stage).toBe('implement');
  });

  it('fails at the job override, not the default', () => {
    const state = { jobs: [withDispatchedRun(T0, { dispatchTimeoutMs: 45 * MIN })], approvals: [] };
    // 31 min: past the default, inside this job's 45 min budget.
    expect(expireDispatchedRuns(state, T0 + 31 * MIN)).toHaveLength(0);
    expect(state.jobs[0].runs[0].status).toBe('dispatched');
    // 46 min: past its own budget.
    expect(expireDispatchedRuns(state, T0 + 46 * MIN)).toHaveLength(1);
    expect(state.jobs[0].runs[0].status).toBe('failed');
  });

  it('leaves a run with no startedAt alone — never failed on missing evidence', () => {
    const j = job();
    const started = startStage(j, [], T0);
    if (!started.ok) throw new Error('unreachable');
    // Simulate a corrupt/hand-edited record with no dispatch timestamp.
    const broken: ProductJob = {
      ...started.job,
      runs: started.job.runs.map((r) => ({ ...r, startedAt: undefined as unknown as number })),
    };
    const state = { jobs: [broken], approvals: [] };
    const events = expireDispatchedRuns(state, T0 + 10 * 60 * MIN);
    expect(events).toHaveLength(0);
    expect(state.jobs[0].runs[0].status).toBe('dispatched');
  });

  it('ignores runs that are already finished', () => {
    const j = job();
    const started = startStage(j, [], T0);
    if (!started.ok) throw new Error('unreachable');
    const finished: ProductJob = {
      ...started.job,
      runs: started.job.runs.map((r) => ({ ...r, status: 'ok' as const, finishedAt: T0 + 1000 })),
    };
    const state = { jobs: [finished], approvals: [] };
    expect(expireDispatchedRuns(state, T0 + 10 * 60 * MIN)).toHaveLength(0);
  });

  it('the job is due again after the timeout, so the stage retries', () => {
    const state = { jobs: [withDispatchedRun(T0)], approvals: [] };
    // While dispatched, the runner skips the job (it has a run in flight).
    expect(isJobDue(state.jobs[0], new Date(T0 + 31 * MIN))).toBe(true);
    expireDispatchedRuns(state, T0 + 31 * MIN);
    const after = state.jobs[0];
    expect(after.runs[0].status).toBe('failed');
    // Now the stage can start again on the next tick.
    expect(startStage(after, [], T0 + 32 * MIN).ok).toBe(true);
  });

  it('expires several overdue runs across jobs in one pass', () => {
    const a = withDispatchedRun(T0);
    const b = withDispatchedRun(T0 + 5 * MIN);
    const state = { jobs: [a, b], approvals: [] };
    const events = expireDispatchedRuns(state, T0 + 40 * MIN);
    expect(events).toHaveLength(2);
    expect(state.jobs.every((j) => j.runs[0].status === 'failed')).toBe(true);
    expect(state.jobs.every((j) => j.runs[0].failureReason === 'dispatch-timeout')).toBe(true);
  });

  it('does not consume a gated approval', () => {
    // A timed-out run must not burn the Reviewer's decision: the retry
    // should not need a second approval.
    const state = { jobs: [withDispatchedRun(T0)], approvals: [] };
    expireDispatchedRuns(state, T0 + 31 * MIN);
    expect(state.approvals).toHaveLength(0);
    expect(startStage(state.jobs[0], state.approvals, T0 + 32 * MIN).ok).toBe(true);
  });
});

describe('hasOverdueRun', () => {
  it('reports a job holding a run past its budget, without mutating it', () => {
    const j = withDispatchedRun(T0);
    expect(hasOverdueRun(j, T0 + 29 * MIN)).toBe(false);
    expect(hasOverdueRun(j, T0 + 31 * MIN)).toBe(true);
    // Pure: the run is still dispatched.
    expect(j.runs[0].status).toBe('dispatched');
  });
});

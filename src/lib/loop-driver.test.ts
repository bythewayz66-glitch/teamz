import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLockWait,
  applyRunnerEdits,
  countInflightDispatches,
  DECISION_ROUTING,
  DISPATCH_DEADLINE_MS,
  type EnforcementResult,
  DREAMZ_DECISIONS,
  dreamworkJobId,
  dreamworkSlug,
  FAILURE_DETECTION,
  findUnjobbedInventions,
  frontInsertIndex,
  JESSE_SEEDED_DREAM_IDS,
  consumeNeedFile,
  countConsecutiveFailedRuns,
  detectStuckJobs,
  emptyState,
  ENFORCEMENT_BATCH_TICKS,
  failureFingerprint,
  loadState,
  LOOP_STAGES,
  newCycle,
  parseFailureRecord,
  parseProblemDreamReport,
  readNeeds,
  releaseLock,
  saveState,
  subStageToLoopStage,
  tick,
  verifyLive,
  type EnforcerOptions,
  type FailureRecord,
  type RunnerEdit,
  type RunnerJob,
  type RunnerStateData,
  type TickOptions,
} from '../../scripts/loop-driver';
import type { ProblemFailure } from '../../scripts/loop-feedback';
import type { DeployRecord } from '../../scripts/loop-records';
import { emptyRunnerState, routeNeeds } from '../../scripts/runner-lib';
import { createJob } from './jobs';

function record(overrides: Partial<DeployRecord> = {}): DeployRecord {
  return {
    record_id: 'inv-123',
    invention_id: 'inv-123',
    dream_id: 'dream-20261202-180000-abcdef',
    title: 'Widget that sorts the shelf',
    sha: '0123456789abcdef0123456789abcdef01234567',
    repo: 'bythewayz66-glitch/teamz',
    branch: 'loop/slack-notifier-driver',
    live_url: 'https://example.com/widget',
    evidence: ['tests green'],
    landed_at: '2026-12-02T18:00:00.000Z',
    live_marker: null,
    fixes_problem_dream_id: null,
    parent_record_id: null,
    job_id: null,
    ...overrides,
  };
}

function failure(overrides: Partial<FailureRecord> = {}): FailureRecord {
  return {
    record_id: 'inv-123',
    invention_id: 'inv-123',
    stage: 'teamz',
    title: 'Widget that sorts the shelf',
    error: 'npm test exited 1: 3 tests failed in shelf-sort',
    behaviour: '',
    evidence: ['run-abc123 stage implement'],
    reported_at: '2026-12-02T18:30:00.000Z',
    dream_id: 'dream-20261202-180000-abcdef',
    ...overrides,
  };
}

function problemDreamOutput(overrides: Record<string, unknown> = {}): string {
  const block = {
    kind: 'problem-dream',
    jobId: 'job-widget-shelf',
    failedJobId: 'job-widget-shelf',
    inventionId: 'inv-123',
    invention: 'Widget that sorts the shelf: a widget that keeps the shelf sorted.',
    failedStage: 'implement',
    failedAgentId: 'agent-minimal-change-engineer',
    runIds: ['run-1'],
    whatFailed: 'shelf-sort tests fail: items come back unsorted',
    error: 'AssertionError: expected [3,1,2] to equal [1,2,3]',
    evidence: ['shelf-sort.test.ts:42'],
    tried: ['re-ran the sort twice', 'checked the comparator'],
    suspectedCause: 'comparator returns 0 for distinct items (hypothesis)',
    acceptance: 'shelf-sort tests pass',
    stoppedAt: 1764728000000,
    ...overrides,
  };
  return `PROBLEM-DREAM: inv-123\n\`\`\`json\n${JSON.stringify(block, null, 2)}\n\`\`\``;
}

function runnerJob(overrides: Partial<RunnerJob> = {}): RunnerJob {
  return {
    id: 'job-widget-shelf',
    name: 'Build Widget',
    description: 'Build the dream invention inv-123: a widget that sorts the shelf.',
    status: 'active',
    enabled: true,
    schedule: { kind: 'interval', everyMs: 60000 },
    currentStageIndex: 2,
    stages: [
      { stage: 'design', agentId: 'agent-backend-architect' },
      { stage: 'build', agentId: 'agent-test-automation-engineer' },
      { stage: 'implement', agentId: 'agent-minimal-change-engineer' },
    ],
    runs: [],
    cyclesCompleted: 0,
    lastResetAt: null,
    ...overrides,
  };
}

interface Harness {
  root: string;
  stateDir: string;
  deploysDir: string;
  failuresDir: string;
  needsDir: string;
  log: ReturnType<typeof vi.fn>;
  options: (extra?: Partial<TickOptions>) => TickOptions;
}

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), 'loop-driver-test-'));
  const stateDir = join(root, 'state');
  const deploysDir = join(root, 'deploys');
  const failuresDir = join(root, 'failures');
  const needsDir = join(root, 'needs');
  mkdirSync(deploysDir, { recursive: true });
  mkdirSync(failuresDir, { recursive: true });
  mkdirSync(needsDir, { recursive: true });
  const log = vi.fn();
  const options = (extra: Partial<TickOptions> = {}): TickOptions => ({
    stateDir,
    deploysDir,
    failuresDir,
    needsDir,
    controlPlane: 'http://127.0.0.1:8890',
    runnerStateUrl: null,
    dryRun: false,
    log,
    createFeedbackDreamFn: async () => ({ dream_id: 'dream-20261202-190000-123456' }),
    createProblemDreamFn: async () => ({ dream_id: 'dream-20261202-190100-abcdef' }),
    createNeedDreamFn: async () => ({ dream_id: 'dream-20261203-090000-abcdef' }),
    startDreamRunFn: async () => ({ job_id: 'run-abc123', dream_id: 'dream-x', status: 'running' }),
    idleStatsFn: async () => ({ active_run: null }),
    dreamIterationsFn: async () => 0,
    liveCheckFn: async () => ({ ok: true, detail: 'live verification ok' }),
    applyEditsFn: async (edits) => ({ applied: edits, backupPath: null, detail: 'applied' }),
    // Immediate enforcement by default in tests; the batching tests
    // below override this with explicit windows.
    enforcementBatchTicks: 1,
    ...extra,
  });
  return { root, stateDir, deploysDir, failuresDir, needsDir, log, options };
}

let h: Harness;

beforeEach(() => {
  h = harness();
});

afterEach(() => {
  rmSync(h.root, { recursive: true, force: true });
});

function writeDeploy(rec: DeployRecord): void {
  writeFileSync(join(h.deploysDir, `${rec.record_id}.json`), JSON.stringify(rec), 'utf-8');
}

function writeFailure(rec: FailureRecord): void {
  writeFileSync(
    join(h.failuresDir, `${rec.record_id}-${rec.stage}.json`),
    JSON.stringify(rec),
    'utf-8',
  );
}

function runnerState(jobs: RunnerJob[]): RunnerStateData {
  return { jobs };
}

describe('loop driver — failure taxonomy', () => {
  it('defines detection for every stage', () => {
    for (const stage of LOOP_STAGES) {
      expect(FAILURE_DETECTION[stage]).toBeDefined();
      expect(FAILURE_DETECTION[stage].counts_as.length).toBeGreaterThan(0);
    }
    expect(FAILURE_DETECTION['slack'].detected_by).toBe('driver-direct');
    expect(FAILURE_DETECTION['feedback'].detected_by).toBe('driver-direct');
    expect(FAILURE_DETECTION['teamz'].detected_by).toBe('both');
    expect(FAILURE_DETECTION['reviewer'].detected_by).toBe('failure-record');
    expect(FAILURE_DETECTION['github'].detected_by).toBe('both');
    expect(FAILURE_DETECTION['dreamz'].detected_by).toBe('failure-record');
    expect(FAILURE_DETECTION['jnet1'].detected_by).toBe('both');
  });

  it('maps the upgrade sub-stage to github and the rest to teamz', () => {
    expect(subStageToLoopStage('upgrade')).toBe('github');
    expect(subStageToLoopStage('design')).toBe('teamz');
    expect(subStageToLoopStage('build')).toBe('teamz');
    expect(subStageToLoopStage('implement')).toBe('teamz');
    expect(subStageToLoopStage('document')).toBe('teamz');
  });

  it('rejects a failure record with neither error nor behaviour, and an unknown stage', () => {
    expect(() => parseFailureRecord({ ...failure(), error: '', behaviour: '' })).toThrow(
      'at least one of error or behaviour',
    );
    expect(() => parseFailureRecord({ ...failure(), stage: 'nope' })).toThrow('stage');
  });

  it('fingerprints the same failure identically regardless of case and spacing', () => {
    expect(failureFingerprint('teamz', 'NPM  Test  Exited 1', '')).toBe(
      failureFingerprint('teamz', 'npm test exited 1', ''),
    );
    expect(failureFingerprint('teamz', 'npm test exited 1', '')).not.toBe(
      failureFingerprint('reviewer', 'npm test exited 1', ''),
    );
  });
});

describe('loop driver — lock waiting', () => {
  it('acquires a free lock, steals a stale one, and waits out a live one instead of exiting at once', () => {
    const dir = join(h.root, 'lock-test');
    expect(acquireLockWait(dir, 0)).toBe(true);
    releaseLock(dir);
    // Stale lock (dead pid) is stolen.
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'driver.lock'), '999999\n', 'utf-8');
    expect(acquireLockWait(dir, 0)).toBe(true);
    releaseLock(dir);
    // Live lock (our own pid) is waited out, not taken: it must take ~2s to give up.
    writeFileSync(join(dir, 'driver.lock'), `${process.pid}\n`, 'utf-8');
    const started = Date.now();
    expect(acquireLockWait(dir, 2100)).toBe(false);
    expect(Date.now() - started).toBeGreaterThanOrEqual(1900);
    rmSync(join(dir, 'driver.lock'), { force: true });
  });
});

describe('loop driver — decision routing', () => {
  it('routes decisions to the Reviewer, never to Jesse', () => {
    expect(DECISION_ROUTING.route).toBe('reviewer');
    expect(DECISION_ROUTING.never).toBe('jesse');
    expect(DECISION_ROUTING.decisions_are_not_failures).toBe(true);
  });

  it('dreamz decisions: Jesse decides nothing; D1/D2/D3 are the Reviewer; the pocket-library dream is never re-asked', () => {
    expect(DREAMZ_DECISIONS.jesse_decides).toEqual([]);
    expect(DREAMZ_DECISIONS.reviewer_decides).toContain('ce 4.0 D1: self-model/affective/procedural defer');
    expect(DREAMZ_DECISIONS.reviewer_decides).toContain('ce 4.0 D2: #13 per-module scope-outs');
    expect(DREAMZ_DECISIONS.reviewer_decides).toContain('ce 4.0 D3: numpy-only vector backend');
    expect(DREAMZ_DECISIONS.system_rules_decide).toContain('hollow-lineage refusal');
    expect(DREAMZ_DECISIONS.never_reask).toEqual(['dream-20261202-051205-4bdc2f']);
  });

  it('a job awaiting approval is recorded as routed to the Reviewer — once, with no problem dream and no enforcement', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const fetchRunnerStateFn = async () =>
      runnerState([runnerJob({ status: 'awaiting_approval' })]);
    const createProblemDreamFn = async () => ({ dream_id: 'dream-20261202-190100-abcdef' });
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ fetchRunnerStateFn, createProblemDreamFn, applyEditsFn }),
    );
    expect(summary.failures_handled).toBe(0);
    expect(summary.problem_dreams_created).toBe(0);
    expect(applyEditsFn).not.toHaveBeenCalled();
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('open');
    expect(cycle.decisions_routed).toHaveLength(1);
    expect(cycle.decisions_routed[0].job_id).toBe('job-widget-shelf');
    expect(cycle.decisions_routed[0].note).toContain('Reviewer');

    // Second tick: the routing is not recorded twice.
    await tick(h.options({ fetchRunnerStateFn, createProblemDreamFn, applyEditsFn }));
    expect(loadState(h.stateDir).cycles['inv-123'].decisions_routed).toHaveLength(1);
  });
});

describe('loop driver — PROBLEM-DREAM reports', () => {
  it('parses the marker line and the JSON block', () => {
    const report = parseProblemDreamReport(problemDreamOutput());
    expect(report?.kind).toBe('problem-dream');
    expect(report?.inventionId).toBe('inv-123');
    expect(report?.failedStage).toBe('implement');
    expect(report?.suspectedCause).toContain('hypothesis');
    expect(report?.tried).toEqual(['re-ran the sort twice', 'checked the comparator']);
    expect(report?.stoppedAt).toBe(1764728000000);
  });

  it('returns null with no marker, and throws on a malformed block', () => {
    expect(parseProblemDreamReport('just a normal stage reply')).toBeNull();
    expect(() => parseProblemDreamReport('PROBLEM-DREAM: inv-123\nno json here')).toThrow(
      'no JSON block',
    );
    expect(() =>
      parseProblemDreamReport('PROBLEM-DREAM: inv-123\n{"kind": "wrong"}'),
    ).toThrow('kind must be "problem-dream"');
    expect(() =>
      parseProblemDreamReport(problemDreamOutput({ failedStage: 'test' })),
    ).toThrow('failedStage');
    expect(() =>
      parseProblemDreamReport(problemDreamOutput({ suspectedCause: 42 })),
    ).toThrow('suspectedCause');
  });

  it('a report parks the cycle, files the enriched problem dream, and enforces job failed', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const fetchRunnerStateFn = async () =>
      runnerState([
        runnerJob({
          runs: [
            {
              id: 'run-1',
              jobId: 'job-widget-shelf',
              stage: 'implement',
              agentId: 'agent-minimal-change-engineer',
              status: 'ok',
              output: problemDreamOutput(),
              startedAt: 1764727000000,
              finishedAt: 1764728000000,
            },
          ],
        }),
      ]);
    let captured: ProblemFailure | undefined;
    let problemCalls = 0;
    const createProblemDreamFn = async (p: ProblemFailure) => {
      captured = p;
      problemCalls += 1;
      return { dream_id: 'dream-20261202-190100-abcdef' };
    };
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string; status?: 'failed'; enabled?: boolean }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ fetchRunnerStateFn, createProblemDreamFn, applyEditsFn }),
    );
    expect(summary.problem_reports_seen).toBe(1);
    expect(summary.failures_handled).toBe(1);
    expect(summary.problem_dreams_created).toBe(1);
    expect(summary.jobs_failed).toBe(1);
    expect(problemCalls).toBe(1);
    const problem = captured;
    expect(problem?.invention_id).toBe('inv-123');
    expect(problem?.stage).toBe('teamz');
    expect(problem?.failedSubStage).toBe('implement');
    expect(problem?.whatFailed).toContain('shelf-sort tests fail');
    expect(problem?.tried).toContain('re-ran the sort twice');
    expect(problem?.suspectedCause).toContain('hypothesis');
    expect(problem?.acceptance).toBe('shelf-sort tests pass');
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    expect(applyEditsFn.mock.calls[0]?.[0]).toEqual([{ jobId: 'job-widget-shelf', status: 'failed' }]);
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('awaiting-fix-dream');
    expect(cycle.stages['teamz'].status).toBe('failed');
    expect(cycle.problem_dream_id).toBe('dream-20261202-190100-abcdef');
    expect(loadState(h.stateDir).pending_enforcements).toEqual([]);
  });

  it('a report for an unknown invention builds a shell cycle and still enforces', async () => {
    const fetchRunnerStateFn = async () =>
      runnerState([
        runnerJob({
          runs: [
            {
              id: 'run-1',
              jobId: 'job-widget-shelf',
              stage: 'implement',
              agentId: 'agent-minimal-change-engineer',
              status: 'ok',
              output: problemDreamOutput(),
              startedAt: 1764727000000,
              finishedAt: 1764728000000,
            },
          ],
        }),
      ]);
    const { summary } = await tick(h.options({ fetchRunnerStateFn }));
    expect(summary.cycles_new).toBe(1);
    expect(summary.problem_dreams_created).toBe(1);
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('awaiting-fix-dream');
    expect(cycle.job_id).toBe('job-widget-shelf');
  });
});

describe('loop driver — consecutive failed runs (trigger 2)', () => {
  function failedRun(id: string, stage: string, startedAt: number) {
    return {
      id,
      jobId: 'job-widget-shelf',
      stage,
      agentId: 'agent-minimal-change-engineer',
      status: 'failed' as const,
      output: 'boom',
      startedAt,
      finishedAt: startedAt + 1000,
    };
  }

  it('counts only unbroken failed runs of the same stage', () => {
    const runs = [
      failedRun('r1', 'implement', 1000),
      failedRun('r2', 'implement', 2000),
      { ...failedRun('r3', 'implement', 3000), status: 'ok' as const },
      failedRun('r4', 'implement', 4000),
    ];
    expect(countConsecutiveFailedRuns(runs, 'implement')).toBe(1);
    expect(countConsecutiveFailedRuns(runs.slice(0, 2), 'implement')).toBe(2);
    expect(countConsecutiveFailedRuns(runs, 'design')).toBe(0);
  });

  it('two consecutive implement failures park the cycle and enforce failed', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const fetchRunnerStateFn = async () =>
      runnerState([
        runnerJob({
          runs: [failedRun('r1', 'implement', 1000), failedRun('r2', 'implement', 2000)],
        }),
      ]);
    const { summary } = await tick(h.options({ fetchRunnerStateFn }));
    expect(summary.failures_handled).toBe(1);
    expect(summary.problem_dreams_created).toBe(1);
    expect(summary.jobs_failed).toBe(1);
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('awaiting-fix-dream');
    expect(cycle.failure?.behaviour).toContain('2 consecutive runs');
  });

  it('one failed run, or failed-ok-failed, does not trigger', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const fetchRunnerStateFn = async () =>
      runnerState([
        runnerJob({
          runs: [
            failedRun('r1', 'implement', 1000),
            { ...failedRun('r2', 'implement', 2000), status: 'ok' as const },
            failedRun('r3', 'implement', 3000),
          ],
        }),
      ]);
    const { summary } = await tick(h.options({ fetchRunnerStateFn }));
    expect(summary.failures_handled).toBe(0);
    expect(summary.problem_dreams_created).toBe(0);
    expect(loadState(h.stateDir).cycles['inv-123'].status).toBe('open');
  });
});

describe('loop driver — happy path (digest-gated)', () => {
  it('intakes a deploy record and live-verifies it, but feedback waits for the digest', async () => {
    writeDeploy(record());
    const createFeedbackDreamFn = vi.fn(async () => ({ dream_id: 'dream-20261202-190000-123456' }));
    const { summary } = await tick(h.options({ createFeedbackDreamFn }));
    expect(summary.cycles_new).toBe(1);
    expect(summary.feedback_created).toBe(0);
    expect(createFeedbackDreamFn).not.toHaveBeenCalled();
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('open');
    expect(cycle.stages['slack'].status).toBe('pending');
    expect(cycle.live_verified_at).not.toBeNull();

    // After the digest marks slack done, the next tick creates the feedback dream.
    const state = loadState(h.stateDir);
    state.cycles['inv-123'].stages.slack = {
      status: 'done',
      at: new Date().toISOString(),
      detail: 'included in daily digest 2026-12-02',
    };
    saveState(h.stateDir, state);
    const second = await tick(h.options({ createFeedbackDreamFn }));
    expect(second.summary.feedback_created).toBe(1);
    expect(loadState(h.stateDir).cycles['inv-123'].status).toBe('complete');

    // Third tick: idempotent — nothing re-runs for the same invention.
    createFeedbackDreamFn.mockClear();
    const third = await tick(h.options({ createFeedbackDreamFn }));
    expect(third.summary.feedback_created).toBe(0);
    expect(createFeedbackDreamFn).not.toHaveBeenCalled();
  });

  it('dry-run writes no state, verifies nothing, and creates no dream', async () => {
    writeDeploy(record());
    const liveCheckFn = vi.fn(async () => ({ ok: true, detail: 'live verification ok' }));
    const { summary } = await tick(h.options({ dryRun: true, liveCheckFn }));
    expect(summary.cycles_new).toBe(1);
    expect(liveCheckFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).cycles['inv-123']).toBeUndefined();
  });
});

describe('loop driver — failure path', () => {
  it('a teamz failure record parks the cycle awaiting-fix-dream with a problem dream, and never retries the stage', async () => {
    writeDeploy(record());
    writeFailure(failure());
    let captured: ProblemFailure | undefined;
    let problemCalls = 0;
    const createProblemDreamFn = async (p: ProblemFailure) => {
      captured = p;
      problemCalls += 1;
      return { dream_id: 'dream-20261202-190100-abcdef' };
    };
    const { summary } = await tick(h.options({ createProblemDreamFn }));
    expect(summary.failures_handled).toBe(1);
    expect(summary.problem_dreams_created).toBe(1);
    expect(problemCalls).toBe(1);
    const problem = captured;
    expect(problem?.invention_id).toBe('inv-123');
    expect(problem?.stage).toBe('teamz');
    expect(problem?.error).toContain('npm test exited 1');
    const state = loadState(h.stateDir);
    const cycle = state.cycles['inv-123'];
    expect(cycle.status).toBe('awaiting-fix-dream');
    expect(cycle.stages['teamz'].status).toBe('failed');
    expect(cycle.problem_dream_id).toBe('dream-20261202-190100-abcdef');
    expect(cycle.failure?.fingerprint).toBe(
      failureFingerprint('teamz', 'npm test exited 1: 3 tests failed in shelf-sort', ''),
    );

    // Second tick with the same failure record: no second problem dream, no retry.
    const second = await tick(h.options({ createProblemDreamFn }));
    expect(second.summary.problem_dreams_created).toBe(0);
    expect(second.summary.failures_handled).toBe(0);
    expect(problemCalls).toBe(1);
  });

  it('a Reviewer denial is noted for triage rework — no problem dream, cycle stays open', async () => {
    writeDeploy(record());
    writeFailure(
      failure({ stage: 'reviewer', error: '', behaviour: 'DENIED by Reviewer — no evidence for the claim' }),
    );
    const createProblemDreamFn = vi.fn(async () => ({ dream_id: 'dream-20261202-190100-abcdef' }));
    const { summary } = await tick(h.options({ createProblemDreamFn }));
    expect(summary.failures_handled).toBe(0);
    expect(summary.problem_dreams_created).toBe(0);
    expect(createProblemDreamFn).not.toHaveBeenCalled();
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('open');
    expect(cycle.triage_noted.length).toBe(1);

    // Second tick: the denial is not re-logged.
    h.log.mockClear();
    await tick(h.options({ createProblemDreamFn }));
    expect(loadState(h.stateDir).cycles['inv-123'].triage_noted.length).toBe(1);
  });

  it("a live verification failure at intake is a jnet1 doesn't-work-live failure with enforcement", async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const liveCheckFn = vi.fn(async () => ({
      ok: false,
      detail: 'live verification failed: GET https://example.com/widget returned HTTP 500',
    }));
    const createFeedbackDreamFn = vi.fn(async () => ({ dream_id: 'dream-x' }));
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string; status?: 'failed' }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(h.options({ liveCheckFn, createFeedbackDreamFn, applyEditsFn }));
    expect(summary.feedback_created).toBe(0);
    expect(summary.failures_handled).toBe(1);
    expect(summary.jobs_failed).toBe(1);
    expect(createFeedbackDreamFn).not.toHaveBeenCalled();
    expect(applyEditsFn.mock.calls[0]?.[0]).toEqual([{ jobId: 'job-widget-shelf', status: 'failed' }]);
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.stages['jnet1'].status).toBe('failed');
    expect(cycle.failure?.behaviour).toContain("doesn't-work-live");
    expect(cycle.live_verified_at).toBeNull();
  });

  it('when the problem-dream POST itself fails, the failure is recorded once and never loops', async () => {
    writeDeploy(record());
    writeFailure(failure());
    const createProblemDreamFn = vi.fn(async () => {
      throw new Error('control plane POST /api/dreams failed — HTTP 500');
    });
    const first = await tick(h.options({ createProblemDreamFn }));
    expect(first.summary.failures_handled).toBe(1);
    expect(first.summary.problem_dreams_created).toBe(0);
    expect(first.summary.errors.length).toBe(1);
    const cycle = loadState(h.stateDir).cycles['inv-123'];
    expect(cycle.status).toBe('awaiting-fix-dream');
    expect(cycle.problem_dream_id).toBeNull();
    expect(cycle.failure?.problem_dream_id).toBeNull();

    createProblemDreamFn.mockClear();
    const second = await tick(h.options({ createProblemDreamFn }));
    expect(second.summary.failures_handled).toBe(0);
    expect(createProblemDreamFn).not.toHaveBeenCalled();
  });

  it('a failed enforcement stays pending and is retried next tick', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    writeFailure(failure());
    const applyEditsFn = vi.fn(
      async (edits: Array<{ jobId: string; status?: 'failed'; enabled?: boolean }>) => ({
        applied: edits,
        backupPath: null,
        detail: 'applied',
      }),
    );
    applyEditsFn.mockImplementationOnce(async () => {
      throw new Error('systemctl stop timed out');
    });
    const first = await tick(h.options({ applyEditsFn }));
    expect(first.summary.errors.length).toBe(1);
    expect(loadState(h.stateDir).pending_enforcements.length).toBe(1);
    const second = await tick(h.options({ applyEditsFn }));
    expect(second.summary.errors.length).toBe(0);
    expect(loadState(h.stateDir).pending_enforcements).toEqual([]);
  });

  it('a malformed deploy record is skipped with an error, not a crash', async () => {
    writeFileSync(join(h.deploysDir, 'bad.json'), JSON.stringify({ record_id: 'bad' }), 'utf-8');
    writeDeploy(record());
    const { summary } = await tick(h.options());
    expect(summary.errors.length).toBe(1);
    expect(summary.cycles_new).toBe(1);
  });
});

describe('loop driver — enforcement batching', () => {
  function seedEnforcements(count: number, counter = 0): void {
    const state = emptyState();
    state.pending_enforcements = Array.from({ length: count }, (_, i) => ({
      job_id: `job-batch-${i}`,
      status: 'failed' as const,
      reason: 'test',
      first_seen: '2026-12-03T00:00:00.000Z',
    }));
    state.enforcement_ticks_since_apply = counter;
    saveState(h.stateDir, state);
  }

  function countingApply(): ReturnType<typeof vi.fn> {
    return vi.fn(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
  }

  it('the production batch window is six ticks (30 min)', () => {
    expect(ENFORCEMENT_BATCH_TICKS).toBe(6);
  });

  it('defers a queued enforcement until the batch window, then applies it and resets the counter', async () => {
    const applyEditsFn = countingApply();
    seedEnforcements(1);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(1);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(2);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    expect(applyEditsFn.mock.calls[0]?.[0]).toEqual([{ jobId: 'job-batch-0', status: 'failed' }]);
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(0);
    expect(loadState(h.stateDir).pending_enforcements).toEqual([]);
  });

  it('applies early when the edit threshold is reached', async () => {
    const applyEditsFn = countingApply();
    seedEnforcements(2);
    await tick(
      h.options({ applyEditsFn, enforcementBatchTicks: 6, enforcementBatchMaxEdits: 2 }),
    );
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(0);
  });

  it('applies on the first tick after a quiet stretch longer than the window', async () => {
    const applyEditsFn = countingApply();
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(3);
    seedEnforcements(1, 3);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
  });

  it('retries at once after a failed apply instead of deferring for another window', async () => {
    const applyEditsFn = countingApply();
    applyEditsFn.mockRejectedValueOnce(new Error('systemctl stop failed'));
    seedEnforcements(1, 3);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    expect(loadState(h.stateDir).pending_enforcements.length).toBe(1);
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBeGreaterThanOrEqual(3);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(2);
    expect(loadState(h.stateDir).pending_enforcements).toEqual([]);
  });
});

describe('loop driver — never reset a working runner', () => {
  function seedEnforcements(count: number, counter = 0): void {
    const state = emptyState();
    state.pending_enforcements = Array.from({ length: count }, (_, i) => ({
      job_id: `job-batch-${i}`,
      status: 'failed' as const,
      reason: 'test',
      first_seen: '2026-12-03T00:00:00.000Z',
    }));
    state.enforcement_ticks_since_apply = counter;
    saveState(h.stateDir, state);
  }

  function runnerStateText(runs: Array<{ status: string; startedAt: number }>): string {
    return JSON.stringify({
      jobs: [{ id: 'job-x', runs }],
    });
  }

  it('counts only young dispatched runs as in flight', () => {
    const now = Date.now();
    expect(countInflightDispatches(runnerStateText([]), now)).toBe(0);
    expect(
      countInflightDispatches(
        runnerStateText([{ status: 'dispatched', startedAt: now - 10_000 }]),
        now,
      ),
    ).toBe(1);
    // A dispatched run older than the deadline is dead, not in flight.
    expect(
      countInflightDispatches(
        runnerStateText([{ status: 'dispatched', startedAt: now - DISPATCH_DEADLINE_MS - 1 }]),
        now,
      ),
    ).toBe(0);
    // Completed runs never count, and bad JSON counts as none.
    expect(
      countInflightDispatches(
        runnerStateText([{ status: 'ok', startedAt: now - 10_000 }]),
        now,
      ),
    ).toBe(0);
    expect(countInflightDispatches('not json', now)).toBe(0);
  });

  it('defers the apply without stopping the runner while a dispatch is in flight', async () => {
    const execFn = vi.fn(async () => ({ stdout: '', stderr: '' }));
    const writeState = vi.fn();
    const result = await applyRunnerEdits(
      [{ jobId: 'job-x', status: 'failed' }],
      {
        statePath: '/tmp/never-used-state.json',
        service: 'teamz-runner.service',
        execFn,
        readState: () => runnerStateText([{ status: 'dispatched', startedAt: Date.now() }]),
        writeState,
        backupState: vi.fn(),
        log: () => {},
      },
    );
    expect(result.deferred).toBe(true);
    expect(result.applied).toEqual([]);
    expect(execFn).not.toHaveBeenCalled();
    expect(writeState).not.toHaveBeenCalled();
  });

  it('applies the edit without restarting the runner once nothing is in flight (Dec 4, 2026: no restarts)', async () => {
    // NO RESTART (Jesse, Dec 4, 2026 — "remove the restarts"): the
    // runner reloads state from disk on its next tick, so edits take
    // effect without stopping it. Even when a caller still supplies
    // the old stop/start hooks, they are never called.
    const execFn = vi.fn(async () => ({ stdout: '', stderr: '' }));
    let written = '';
    const result = await applyRunnerEdits(
      [{ jobId: 'job-x', status: 'failed' }],
      {
        statePath: '/tmp/never-used-state.json',
        service: 'teamz-runner.service',
        execFn,
        readState: () =>
          JSON.stringify({ jobs: [{ id: 'job-x', status: 'active', runs: [] }] }),
        writeState: (text: string) => {
          written = text;
        },
        backupState: vi.fn(),
        log: () => {},
      },
    );
    expect(result.deferred).toBeFalsy();
    expect(result.applied).toHaveLength(1);
    expect(execFn).not.toHaveBeenCalled(); // no stop, no start — the runner is never restarted
    expect(JSON.parse(written).jobs[0].status).toBe('failed');
  });

  it('a deferred apply leaves the batch counter past the window, so the next tick retries at once', async () => {
    const applyEditsFn = vi.fn(
      async (_edits: RunnerEdit[]): Promise<EnforcementResult> => ({
        applied: [],
        backupPath: null,
        detail: 'deferred — 1 dispatch(es) in flight; runner not stopped, edits stay pending',
        deferred: true,
      }),
    );
    seedEnforcements(1, 3);
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    expect(loadState(h.stateDir).pending_enforcements).toHaveLength(1);
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBeGreaterThanOrEqual(3);
    applyEditsFn.mockImplementationOnce(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
      deferred: false,
    }));
    await tick(h.options({ applyEditsFn, enforcementBatchTicks: 3 }));
    expect(applyEditsFn).toHaveBeenCalledTimes(2);
    expect(loadState(h.stateDir).pending_enforcements).toEqual([]);
    expect(loadState(h.stateDir).enforcement_ticks_since_apply).toBe(0);
  });
});

describe('loop driver — one-off done enforcement', () => {
  it('a finished one-off job still enabled is disabled, and a re-cycle is surfaced not re-disabled', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const doneJob = runnerJob({ status: 'done', currentStageIndex: 3 });
    const fetchRunnerStateFn = async () => runnerState([doneJob]);
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string; enabled?: boolean }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const first = await tick(h.options({ fetchRunnerStateFn, applyEditsFn }));
    expect(first.summary.jobs_disabled).toBe(1);
    expect(applyEditsFn.mock.calls[0]?.[0]).toEqual([{ jobId: 'job-widget-shelf', enabled: false }]);
    expect(loadState(h.stateDir).cycles['inv-123'].one_off_disabled_at).not.toBeNull();

    // Next tick the job is active again (re-cycled): error surfaced, no new disable.
    applyEditsFn.mockClear();
    const recycled = runnerJob({ status: 'active', currentStageIndex: 0 });
    const second = await tick(
      h.options({ fetchRunnerStateFn: async () => runnerState([recycled]), applyEditsFn }),
    );
    expect(second.summary.errors.some((e) => e.includes('re-cycled'))).toBe(true);
    expect(applyEditsFn).not.toHaveBeenCalled();
  });

  it('a done recurring job and a done one-off job for another invention are left alone', async () => {
    writeDeploy(record({ job_id: 'job-widget-shelf' }));
    const hourly = runnerJob({
      id: 'job-hourly-other',
      description: 'Nightly repo check',
      status: 'done',
      schedule: { kind: 'interval', everyMs: 3600000 },
    });
    const fetchRunnerStateFn = async () => runnerState([hourly]);
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(h.options({ fetchRunnerStateFn, applyEditsFn }));
    expect(summary.jobs_disabled).toBe(0);
    expect(applyEditsFn).not.toHaveBeenCalled();
  });
});

describe('loop driver — live verification', () => {
  it('passes a 2xx page, fails a 500, and skips non-http URLs', async () => {
    const okFetch = vi.fn(async () => ({ ok: true, status: 200, text: async () => 'hello marker' }));
    await expect(
      verifyLive('https://example.com/x', 'marker', okFetch as unknown as typeof fetch),
    ).resolves.toEqual(expect.objectContaining({ ok: true }));
    const missingMarker = vi.fn(async () => ({ ok: true, status: 200, text: async () => 'hello' }));
    await expect(
      verifyLive('https://example.com/x', 'marker', missingMarker as unknown as typeof fetch),
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    const failing = vi.fn(async () => ({ ok: false, status: 500, text: async () => '' }));
    await expect(
      verifyLive('https://example.com/x', null, failing as unknown as typeof fetch),
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    const neverCalled = vi.fn();
    await expect(
      verifyLive('jnet1:/opt/mem20/store/dreams/x', null, neverCalled as unknown as typeof fetch),
    ).resolves.toEqual(expect.objectContaining({ ok: true }));
    expect(neverCalled).not.toHaveBeenCalled();
  });
});

describe('loop driver — cycle construction', () => {
  it('marks upstream stages done from the deploy record and leaves slack/feedback pending', () => {
    const cycle = newCycle(record(), '2026-12-02T18:00:00.000Z');
    for (const stage of ['dreamz', 'teamz', 'reviewer', 'github', 'jnet1'] as const) {
      expect(cycle.stages[stage].status).toBe('done');
      expect(cycle.stages[stage].detail).toContain('deploy record inv-123');
    }
    expect(cycle.stages['slack'].status).toBe('pending');
    expect(cycle.stages['feedback'].status).toBe('pending');
    expect(cycle.status).toBe('open');
    expect(cycle.live_verified_at).toBeNull();
  });
});

function stuckRun(id: string, stage: string, startedAt: number, output?: string) {
  return {
    id,
    jobId: 'job-tutorial-creator',
    stage,
    agentId: 'agent-minimal-change-engineer',
    status: 'failed' as const,
    output: output ?? `vitest exited 1: ${stage} failed`,
    startedAt,
    finishedAt: startedAt + 1000,
  };
}

function stuckJob(overrides: Partial<RunnerJob> = {}): RunnerJob {
  return runnerJob({
    id: 'job-tutorial-creator',
    name: 'Tutorial Creator',
    description: 'Build tutorials for mem20 features.',
    stages: [
      { stage: 'design', agentId: 'agent-backend-architect' },
      { stage: 'build', agentId: 'agent-test-automation-engineer' },
      { stage: 'implement', agentId: 'agent-minimal-change-engineer' },
    ],
    runs: [
      stuckRun('run-1', 'implement', 1000),
      stuckRun('run-2', 'implement', 2000),
      stuckRun('run-3', 'implement', 3000),
    ],
    ...overrides,
  });
}

function writeNeed(name: string, value: Record<string, unknown>): void {
  writeFileSync(join(h.needsDir, name), JSON.stringify(value), 'utf-8');
}

describe('loop driver — stuck-job detection', () => {
  it('finds an active job with 2+ consecutive failed runs of one stage, and skips the rest', async () => {
    const state = loadState(h.stateDir);
    const stuck = stuckJob();
    const oneFailure = stuckJob({
      id: 'job-one-failure',
      runs: [stuckRun('run-a', 'implement', 1000)],
    });
    const okBreaksChain = stuckJob({
      id: 'job-ok-breaks',
      runs: [
        stuckRun('run-a', 'implement', 1000),
        { ...stuckRun('run-b', 'implement', 2000), status: 'ok' as const },
      ],
    });
    const awaiting = stuckJob({ id: 'job-awaiting', status: 'awaiting_approval' });
    const idleBacklog = stuckJob({
      id: 'job-future-backlog',
      runs: [{ ...stuckRun('run-old', 'design', 1000), status: 'ok' as const }],
    });
    const found = detectStuckJobs([stuck, oneFailure, okBreaksChain, awaiting, idleBacklog], state);
    expect(found.map((entry) => entry.job.id)).toEqual(['job-tutorial-creator']);
    expect(found[0]?.stage).toBe('implement');
    expect(found[0]?.consecutive).toBe(3);
    expect(found[0]?.lastError).toContain('vitest exited 1');
    expect(found[0]?.runIds).toEqual(['run-1', 'run-2', 'run-3']);
  });

  it('skips a stuck-looking job that belongs to a loop cycle', async () => {
    const cycle = newCycle(record({ job_id: 'job-tutorial-creator' }), '2026-12-02T18:00:00.000Z');
    const state = loadState(h.stateDir);
    state.cycles[cycle.record_id] = cycle;
    expect(detectStuckJobs([stuckJob()], state)).toEqual([]);
  });
});

describe('loop driver — needs inbox', () => {
  it('reads valid needs oldest-first, reports malformed files, and leaves them in place', () => {
    writeNeed('b.json', {
      need: 'second need',
      source: 'agent-orchestrator',
      at: '2026-12-03T10:00:00.000Z',
    });
    writeNeed('a.json', {
      need: 'first need',
      source: 'agent-orchestrator',
      at: '2026-12-03T09:00:00.000Z',
    });
    writeNeed('bad.json', { source: 'agent-orchestrator', at: '2026-12-03T09:00:00.000Z' });
    writeFileSync(join(h.needsDir, 'notes.txt'), 'not a need', 'utf-8');
    const { needs, errors } = readNeeds(h.needsDir);
    expect(needs.map((entry) => entry.need.need)).toEqual(['first need', 'second need']);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain('bad.json');
    expect(existsSync(join(h.needsDir, 'bad.json'))).toBe(true);
  });

  it('consuming a need moves it to done/ with the dream recorded', () => {
    writeNeed('a.json', {
      need: 'first need',
      source: 'agent-orchestrator',
      at: '2026-12-03T09:00:00.000Z',
    });
    const { needs } = readNeeds(h.needsDir);
    consumeNeedFile(h.needsDir, needs[0], 'dream-20261203-090000-abcdef');
    expect(existsSync(join(h.needsDir, 'a.json'))).toBe(false);
    const done = JSON.parse(readFileSync(join(h.needsDir, 'done', 'a.json'), 'utf-8')) as Record<
      string,
      unknown
    >;
    expect(done['dream_id']).toBe('dream-20261203-090000-abcdef');
    expect(done['need']).toBe('first need');
  });

  it('a missing inbox is empty, not an error', () => {
    expect(readNeeds(join(h.root, 'no-such-dir'))).toEqual({ needs: [], errors: [] });
  });
});

describe('loop driver — stuck-job seeding', () => {
  it('seeds one stuck-job dream per tick, never marks the job failed, and dedups by fingerprint', async () => {
    const fetchRunnerStateFn = async () => runnerState([stuckJob()]);
    const createProblemDreamFn = vi.fn(async () => ({ dream_id: 'dream-stuck-1' }));
    const applyEditsFn = vi.fn(async (edits: Array<{ jobId: string }>) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const first = await tick(h.options({ fetchRunnerStateFn, createProblemDreamFn, applyEditsFn }));
    expect(first.summary.stuck_jobs_seen).toBe(1);
    expect(first.summary.stuck_dreams_seeded).toBe(1);
    expect(createProblemDreamFn).toHaveBeenCalledTimes(1);
    expect(applyEditsFn).not.toHaveBeenCalled();
    const state = loadState(h.stateDir);
    expect(state.stuck_seeds['job-tutorial-creator'].dream_id).toBe('dream-stuck-1');
    expect(state.stuck_seeds['job-tutorial-creator'].consecutive).toBe(3);
    // Seeded and started in the same tick (the lock was free): the run
    // is running by the time the tick ends.
    expect(state.pending_dream_runs).toEqual([
      expect.objectContaining({
        dream_id: 'dream-stuck-1',
        kind: 'stuck-job',
        job_id: 'job-tutorial-creator',
        status: 'running',
        run_job_id: 'run-abc123',
      }),
    ]);

    // Second tick, same last error: dedup — no new dream.
    createProblemDreamFn.mockClear();
    const second = await tick(h.options({ fetchRunnerStateFn, createProblemDreamFn, applyEditsFn }));
    expect(second.summary.stuck_dreams_seeded).toBe(0);
    expect(createProblemDreamFn).not.toHaveBeenCalled();

    // A new last error is a new fingerprint: re-seed.
    const changed = stuckJob({
      runs: [
        stuckRun('run-1', 'implement', 1000),
        stuckRun('run-2', 'implement', 2000),
        stuckRun('run-3', 'implement', 3000),
        stuckRun('run-4', 'implement', 4000, 'new failure: tutorial renderer crashed'),
      ],
    });
    const third = await tick(
      h.options({
        fetchRunnerStateFn: async () => runnerState([changed]),
        createProblemDreamFn,
        applyEditsFn,
      }),
    );
    expect(third.summary.stuck_dreams_seeded).toBe(1);
    expect(createProblemDreamFn).toHaveBeenCalledTimes(1);
  });

  it('dry-run seeds nothing and writes no state', async () => {
    const fetchRunnerStateFn = async () => runnerState([stuckJob()]);
    const createProblemDreamFn = vi.fn(async () => ({ dream_id: 'dream-stuck-1' }));
    const { summary } = await tick(
      h.options({ fetchRunnerStateFn, createProblemDreamFn, dryRun: true }),
    );
    expect(summary.stuck_dreams_seeded).toBe(0);
    expect(createProblemDreamFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).stuck_seeds).toEqual({});
  });
});

describe('loop driver — need seeding', () => {
  it('seeds one need dream per tick, oldest first, and consumes the file', async () => {
    writeNeed('b.json', {
      need: 'second need',
      source: 'agent-orchestrator',
      at: '2026-12-03T10:00:00.000Z',
    });
    writeNeed('a.json', {
      need: 'first need',
      source: 'agent-orchestrator',
      at: '2026-12-03T09:00:00.000Z',
    });
    const createNeedDreamFn = vi.fn(async () => ({ dream_id: 'dream-need-1' }));
    const { summary } = await tick(h.options({ createNeedDreamFn }));
    expect(summary.need_dreams_seeded).toBe(1);
    expect(createNeedDreamFn).toHaveBeenCalledTimes(1);
    expect(existsSync(join(h.needsDir, 'a.json'))).toBe(false);
    expect(existsSync(join(h.needsDir, 'done', 'a.json'))).toBe(true);
    expect(existsSync(join(h.needsDir, 'b.json'))).toBe(true);
    const state = loadState(h.stateDir);
    // Seeded and started in the same tick (the lock was free).
    expect(state.pending_dream_runs).toEqual([
      expect.objectContaining({
        dream_id: 'dream-need-1',
        kind: 'need',
        status: 'running',
        run_job_id: 'run-abc123',
      }),
    ]);
  });
});

describe('loop driver — dream run starting', () => {
  it('starts one pending run per tick when the lock is free, and marks it done at 2 iterations', async () => {
    const fetchRunnerStateFn = async () => runnerState([stuckJob()]);
    const startDreamRunFn = vi.fn(async (dreamId: string, _iterations: number) => ({
      job_id: 'run-stuck-1',
      dream_id: dreamId,
      status: 'running',
    }));
    const first = await tick(h.options({ fetchRunnerStateFn, startDreamRunFn }));
    expect(first.summary.stuck_dreams_seeded).toBe(1);
    expect(first.summary.dream_runs_started).toBe(1);
    expect(startDreamRunFn).toHaveBeenCalledTimes(1);
    expect(startDreamRunFn.mock.calls[0]?.[0]).toBe('dream-20261202-190100-abcdef');
    expect(startDreamRunFn.mock.calls[0]?.[1]).toBe(2);
    const state = loadState(h.stateDir);
    expect(state.pending_dream_runs[0]?.status).toBe('running');
    expect(state.pending_dream_runs[0]?.run_job_id).toBe('run-stuck-1');

    // Next tick, the run has 2 committed iterations: done, no new start.
    startDreamRunFn.mockClear();
    const second = await tick(
      h.options({
        fetchRunnerStateFn,
        startDreamRunFn,
        dreamIterationsFn: async () => 2,
      }),
    );
    expect(second.summary.dream_runs_completed).toBe(1);
    expect(second.summary.dream_runs_started).toBe(0);
    expect(startDreamRunFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).pending_dream_runs[0]?.status).toBe('done');
  });

  it('starts nothing while the dream lock is held', async () => {
    const fetchRunnerStateFn = async () => runnerState([stuckJob()]);
    const startDreamRunFn = vi.fn(async (dreamId: string) => ({
      job_id: 'run-x',
      dream_id: dreamId,
      status: 'running',
    }));
    const { summary } = await tick(
      h.options({
        fetchRunnerStateFn,
        startDreamRunFn,
        idleStatsFn: async () => ({ active_run: 'run-busy' }),
      }),
    );
    expect(summary.stuck_dreams_seeded).toBe(1);
    expect(summary.dream_runs_started).toBe(0);
    expect(startDreamRunFn).not.toHaveBeenCalled();
    expect(loadState(h.stateDir).pending_dream_runs[0]?.status).toBe('pending');
  });

  it('a lock-held start leaves the run pending; any other refusal skips it', async () => {
    const fetchRunnerStateFn = async () => runnerState([stuckJob()]);
    const lockHeld = vi.fn(async () => {
      throw new Error('control plane POST /api/dreams/runs failed — HTTP 409: another run holds the lock');
    });
    const first = await tick(h.options({ fetchRunnerStateFn, startDreamRunFn: lockHeld }));
    expect(first.summary.dream_runs_started).toBe(0);
    expect(loadState(h.stateDir).pending_dream_runs[0]?.status).toBe('pending');

    const refusing = vi.fn(async () => {
      throw new Error('control plane POST /api/dreams/runs failed — HTTP 409: dream is done');
    });
    const second = await tick(h.options({ fetchRunnerStateFn, startDreamRunFn: refusing }));
    expect(second.summary.dream_runs_started).toBe(0);
    const run = loadState(h.stateDir).pending_dream_runs[0];
    expect(run?.status).toBe('skipped');
    expect(run?.note).toContain('dream is done');
  });

  it('a complete cycle with an unrun feedback dream gets queued and started', async () => {
    writeDeploy(record());
    const state = loadState(h.stateDir);
    const cycle = newCycle(record(), '2026-12-02T18:00:00.000Z');
    cycle.status = 'complete';
    cycle.completed_at = '2026-12-02T19:00:00.000Z';
    cycle.feedback_dream_id = 'dream-20261202-190000-123456';
    cycle.stages.slack = { status: 'done', at: '2026-12-02T19:00:00.000Z', detail: 'digest' };
    cycle.stages.feedback = {
      status: 'done',
      at: '2026-12-02T19:00:00.000Z',
      detail: 'feedback dream dream-20261202-190000-123456',
    };
    state.cycles[cycle.record_id] = cycle;
    saveState(h.stateDir, state);
    const startDreamRunFn = vi.fn(async (dreamId: string) => ({
      job_id: 'run-feedback-1',
      dream_id: dreamId,
      status: 'running',
    }));
    const { summary } = await tick(h.options({ startDreamRunFn }));
    expect(summary.dream_runs_started).toBe(1);
    expect(startDreamRunFn.mock.calls[0]?.[0]).toBe('dream-20261202-190000-123456');
    const run = loadState(h.stateDir).pending_dream_runs[0];
    expect(run?.kind).toBe('feedback');
    expect(run?.status).toBe('running');
  });
});

describe('loop driver — dreamwork jobs first in line', () => {
  it('slugs invention names the way the bridge does', () => {
    expect(dreamworkSlug('GroundedSimulatedDiffTool')).toBe('groundedsimulateddifftool');
    expect(dreamworkSlug('Mem20 MCP Envelope Shim')).toBe('mem20mcpenvelopeshim');
    expect(dreamworkSlug('stuck-job_circuit-breaker')).toBe('stuckjobcircuitbreaker');
    expect(dreamworkJobId('TestParityDriftMonitor')).toBe('job-dreamwork-testparitydriftmonitor');
  });

  it('front-inserts right after the leading ballot block', () => {
    expect(frontInsertIndex([])).toBe(0);
    expect(frontInsertIndex([{ id: 'job-a' }])).toBe(0);
    expect(
      frontInsertIndex([
        { id: 'job-elect-panel-a' },
        { id: 'job-elect-panel-b' },
        { id: 'job-x' },
      ]),
    ).toBe(2);
    expect(
      frontInsertIndex([{ id: 'job-elect-panel-a' }, { id: 'job-elect-panel-b' }]),
    ).toBe(2);
    // Ballots that drifted elsewhere are never moved by an insert.
    expect(
      frontInsertIndex([
        { id: 'job-elect-panel-a' },
        { id: 'job-x' },
        { id: 'job-elect-panel-z' },
      ]),
    ).toBe(1);
  });

  function fakeJob(id: string): Record<string, unknown> {
    return runnerJob({ id }) as unknown as Record<string, unknown>;
  }

  function dreamsDir(): string {
    const dir = join(h.root, 'dreams');
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  function writeLineage(
    dir: string,
    dreamId: string,
    inventions: string[],
    extra: Record<string, unknown> = {},
  ): void {
    const dreamDir = join(dir, dreamId);
    mkdirSync(dreamDir, { recursive: true });
    writeFileSync(
      join(dreamDir, 'lineage.json'),
      JSON.stringify({
        inventions: { entries: inventions.map((name) => ({ name })) },
        ...extra,
      }),
      'utf-8',
    );
  }

  it('finds unjobbed inventions oldest-first and skips jobbed, hollow, and empty lineages', () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter', 'ShelfCounter']);
    writeLineage(dir, 'dream-20261203-030000-bbbbbb', ['GroundedSimulatedDiffTool']);
    writeLineage(dir, 'dream-20261203-040000-cccccc', ['DeadDreamWidget'], { hollow: true });
    writeLineage(dir, 'dream-20261203-050000-dddddd', []);
    mkdirSync(join(dir, 'not-a-dream'), { recursive: true });
    const errors: string[] = [];
    const found = findUnjobbedInventions(
      dir,
      [runnerJob({ id: 'job-dreamwork-shelfcounter' })],
      errors,
    );
    expect(errors).toEqual([]);
    expect(found.map((item) => item.name)).toEqual([
      'WidgetSorter',
      'GroundedSimulatedDiffTool',
    ]);
    expect(found[0]?.dreamId).toBe('dream-20261203-020000-aaaaaa');
    expect(found[0]?.lineagePath).toBe(join(dir, 'dream-20261203-020000-aaaaaa', 'lineage.json'));
  });

  it('treats a fix job as jobbed and reports an unreadable dream store', () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter']);
    const errors: string[] = [];
    const found = findUnjobbedInventions(
      dir,
      [runnerJob({ id: 'job-dreamwork-fix-widgetsorter' })],
      errors,
    );
    expect(found).toEqual([]);
    const missingErrors: string[] = [];
    expect(findUnjobbedInventions(join(h.root, 'no-such-dreams'), [], missingErrors)).toEqual([]);
    expect(missingErrors).toHaveLength(1);
    expect(missingErrors[0]).toContain('dream store unreadable');
  });

  it('skips Jesse-seeded dreams by id — seed_source cannot tell them apart', () => {
    // The Jesse-seeded set is the same 12 ids the dreamer watch uses.
    expect(JESSE_SEEDED_DREAM_IDS.size).toBe(12);
    expect(JESSE_SEEDED_DREAM_IDS.has('dream-20261201-193348-b0e1ff')).toBe(true);
    expect(JESSE_SEEDED_DREAM_IDS.has('dream-20261202-182107-9772cb')).toBe(true);
    const dir = dreamsDir();
    // Jesse-seeded first dream, live shape: seed_source null, kind active.
    writeLineage(dir, 'dream-20261201-193348-b0e1ff', ['MicrosaleWidget'], {
      kind: 'active',
      seed: 'A saas marketplace provided by mem20',
      seed_source: null,
    });
    // Jesse-seeded polyglot dream, live shape: seed_source {} — the same
    // empty object the own-invention problem dreams carry, so a
    // "non-empty seed_source" filter would NOT skip this one.
    writeLineage(dir, 'dream-20261202-174828-9c8ad6', ['PolyglotWidget'], {
      kind: 'active',
      seed: 'mem20 core edition 4.0, fully implemented natively in seven languages',
      seed_source: {},
    });
    // A non-seeded dream with inventions is still picked up.
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter']);
    const found = findUnjobbedInventions(dir, [], []);
    expect(found.map((item) => item.name)).toEqual(['WidgetSorter']);
  });

  it('still picks up own problem, grounded, and idle dreams', () => {
    const dir = dreamsDir();
    // Own-invention problem dream, live shape: seed_source {}, kind active,
    // seed starting "Problem dream:" — must NOT be skipped.
    writeLineage(dir, 'dream-20261203-030001-08aba1', ['GatewayCircuitBreakerMcp'], {
      kind: 'active',
      seed: 'Problem dream: Stuck job job-website-currency: Website currency check failed at teamz (design) — dream the fix.',
      seed_source: {},
    });
    // Grounded dream, live shape: seed_source {kind: 'series', ...}.
    writeLineage(dir, 'dream-20261202-181324-491788', ['SeriesWidget'], {
      kind: 'idle_idea',
      seed: '[cartoon — docs/series/cartoon/index.html]\nThe cartoon of THE Z CORPS.',
      seed_source: { kind: 'series', path: 'docs/series/cartoon/index.html' },
    });
    // Idle dream, live shape: seed_source null, kind idle_idea.
    writeLineage(dir, 'dream-20261203-010000-eeeeee', ['IdleWidget'], {
      kind: 'idle_idea',
      seed: 'a random idle idea',
      seed_source: null,
    });
    const found = findUnjobbedInventions(dir, [], []);
    expect(found.map((item) => item.name)).toEqual([
      'SeriesWidget',
      'IdleWidget',
      'GatewayCircuitBreakerMcp',
    ]);
    expect(found.map((item) => item.dreamId)).toEqual([
      'dream-20261202-181324-491788',
      'dream-20261203-010000-eeeeee',
      'dream-20261203-030001-08aba1',
    ]);
  });

  it('tick creates nothing when the only unjobbed inventions are Jesse-seeded', async () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261201-193348-b0e1ff', ['MicrosaleWidget'], {
      kind: 'active',
      seed: 'A saas marketplace provided by mem20',
      seed_source: null,
    });
    const fetchRunnerStateFn = async () =>
      runnerState([runnerJob({ id: 'job-elect-panel-a' }), runnerJob({ id: 'job-backlog' })]);
    const buildDreamworkJobFn = vi.fn(async () =>
      fakeJob('job-dreamwork-microsalewidget'),
    );
    const applyEditsFn = vi.fn(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn, applyEditsFn }),
    );
    expect(buildDreamworkJobFn).not.toHaveBeenCalled();
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(summary.dreamwork_jobs_created).toBe(0);
    expect(summary.errors).toEqual([]);
  });

  it('applyRunnerEdits inserts a new job behind the leading ballots and refuses duplicates', async () => {
    let text = JSON.stringify({
      jobs: [
        runnerJob({ id: 'job-elect-panel-a' }),
        runnerJob({ id: 'job-elect-panel-b' }),
        runnerJob({ id: 'job-backlog' }),
        runnerJob({ id: 'job-elect-panel-stray' }),
      ],
    });
    const options: EnforcerOptions = {
      execFn: async () => ({ stdout: '', stderr: '' }),
      readState: () => text,
      writeState: (next: string) => {
        text = next;
      },
      backupState: () => {},
      log: () => {},
    };
    const job = fakeJob('job-dreamwork-widgetsorter');
    const result = await applyRunnerEdits(
      [{ jobId: 'job-dreamwork-widgetsorter', insert: { job, dreamId: 'dream-1', invention: 'WidgetSorter' } }],
      options,
    );
    expect(result.applied).toHaveLength(1);
    const jobs = (JSON.parse(text) as { jobs: Array<{ id: string }> }).jobs;
    expect(jobs.map((item) => item.id)).toEqual([
      'job-elect-panel-a',
      'job-elect-panel-b',
      'job-dreamwork-widgetsorter',
      'job-backlog',
      'job-elect-panel-stray',
    ]);
    await expect(
      applyRunnerEdits(
        [{ jobId: 'job-dreamwork-widgetsorter', insert: { job, dreamId: 'dream-1', invention: 'WidgetSorter' } }],
        options,
      ),
    ).rejects.toThrow('refusing to insert a duplicate');
    await expect(
      applyRunnerEdits(
        [{ jobId: 'job-dreamwork-other', insert: { job, dreamId: 'dream-1', invention: 'WidgetSorter' } }],
        options,
      ),
    ).rejects.toThrow('does not match job id');
  });

  it('tick creates one dreamwork job per tick and records it in state', async () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter', 'ShelfCounter']);
    const fetchRunnerStateFn = async () =>
      runnerState([
        runnerJob({ id: 'job-elect-panel-a' }),
        runnerJob({ id: 'job-backlog' }),
      ]);
    const buildDreamworkJobFn = vi.fn(async (_lineagePath: string, _invention: string) =>
      fakeJob('job-dreamwork-widgetsorter'),
    );
    const applyEditsFn = vi.fn(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn, applyEditsFn }),
    );
    expect(buildDreamworkJobFn).toHaveBeenCalledTimes(1);
    expect(buildDreamworkJobFn.mock.calls[0]?.[1]).toBe('WidgetSorter');
    expect(applyEditsFn).toHaveBeenCalledTimes(1);
    const edits = applyEditsFn.mock.calls[0]?.[0] as RunnerEdit[];
    expect(edits).toHaveLength(1);
    expect(edits[0]?.jobId).toBe('job-dreamwork-widgetsorter');
    expect(edits[0]?.insert?.dreamId).toBe('dream-20261203-020000-aaaaaa');
    expect(edits[0]?.insert?.invention).toBe('WidgetSorter');
    expect(summary.dreamwork_jobs_created).toBe(1);
    expect(summary.errors).toEqual([]);
    const created = loadState(h.stateDir).dreamwork_created['job-dreamwork-widgetsorter'];
    expect(created?.dream_id).toBe('dream-20261203-020000-aaaaaa');
    expect(created?.invention).toBe('WidgetSorter');
  });

  it('tick skips an invention that already has a job and never rebuilds it', async () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter']);
    const fetchRunnerStateFn = async () =>
      runnerState([runnerJob({ id: 'job-dreamwork-widgetsorter' })]);
    const buildDreamworkJobFn = vi.fn(async () =>
      fakeJob('job-dreamwork-widgetsorter'),
    );
    const applyEditsFn = vi.fn(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn, applyEditsFn }),
    );
    expect(buildDreamworkJobFn).not.toHaveBeenCalled();
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(summary.dreamwork_jobs_created).toBe(0);
  });

  it('tick does not build in a dry run and records a build failure without inserting', async () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter']);
    const fetchRunnerStateFn = async () => runnerState([runnerJob({ id: 'job-backlog' })]);
    const buildDreamworkJobFn = vi.fn(async () =>
      fakeJob('job-dreamwork-widgetsorter'),
    );
    const { summary: dry } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn, dryRun: true }),
    );
    expect(buildDreamworkJobFn).not.toHaveBeenCalled();
    expect(dry.dreamwork_jobs_created).toBe(0);

    const failingBuild = vi.fn(async () => {
      throw new Error('bridge build failed: lineage not found');
    });
    const applyEditsFn = vi.fn(async (edits: RunnerEdit[]) => ({
      applied: edits,
      backupPath: null,
      detail: 'applied',
    }));
    const { summary } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn: failingBuild, applyEditsFn }),
    );
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(summary.dreamwork_jobs_created).toBe(0);
    expect(summary.errors.some((error) => error.includes('WidgetSorter'))).toBe(true);

    const wrongIdBuild = vi.fn(async () => fakeJob('job-dreamwork-somethingelse'));
    const { summary: wrong } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn: wrongIdBuild, applyEditsFn }),
    );
    expect(applyEditsFn).not.toHaveBeenCalled();
    expect(wrong.dreamwork_jobs_created).toBe(0);
    expect(wrong.errors.some((error) => error.includes('expected job-dreamwork-widgetsorter'))).toBe(true);
  });

  it('tick skips step 3g entirely when the runner-state read fails', async () => {
    const dir = dreamsDir();
    writeLineage(dir, 'dream-20261203-020000-aaaaaa', ['WidgetSorter']);
    const fetchRunnerStateFn = async (): Promise<never> => {
      throw new Error('runner state unreachable');
    };
    const buildDreamworkJobFn = vi.fn(async () =>
      fakeJob('job-dreamwork-widgetsorter'),
    );
    const { summary } = await tick(
      h.options({ dreamsDir: dir, fetchRunnerStateFn, buildDreamworkJobFn }),
    );
    expect(buildDreamworkJobFn).not.toHaveBeenCalled();
    expect(summary.dreamwork_jobs_created).toBe(0);
    expect(summary.errors.some((error) => error.includes('runner-state read failed'))).toBe(true);
  });
});

describe('loop driver — need router chain (LLM-to-runtime rewrite, Dec 3 2026)', () => {
  it('a problem detected by routeNeeds reaches Dreamz as a seeded dream', async () => {
    // The runtime Orchestrator (routeNeeds) detects the stuck job and
    // writes the need file to the inbox; the driver (step 3f, unchanged)
    // seeds its dream, ≤1 per tick, and starts the run only when idle.
    // This is the preserved third problem-work path (Jesse, Dec 3 ~19:13).
    const job = createJob({
      name: 'Stuck tutorial job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    const failed = (id: string, at: number) => ({
      id,
      jobId: job.id,
      stage: 'build' as const,
      agentId: 'agent-atlas',
      prompt: 'Build.',
      status: 'failed' as const,
      output: 'vitest exited 1: build failed',
      conversationId: 'conv-build-room',
      messageId: null,
      startedAt: at,
      finishedAt: at + 1000,
      blockedReason: null,
      approvalId: null,
      kind: 'prompt' as const,
    });
    const runnerState = {
      ...emptyRunnerState(),
      jobs: [{ ...job, runs: [failed('run-1', Date.now() - 3000), failed('run-2', Date.now() - 1000)] }],
    };
    const report = routeNeeds(runnerState, h.needsDir, Date.now(), {});
    expect(report.needsWritten).toHaveLength(1);
    expect(report.jobsCreated).toHaveLength(0);

    const createNeedDreamFn = vi.fn(async (_need: { need: string }) => ({ dream_id: 'dream-need-chain-1' }));
    const { summary } = await tick(h.options({ createNeedDreamFn }));
    expect(summary.need_dreams_seeded).toBe(1);
    expect(createNeedDreamFn).toHaveBeenCalledTimes(1);
    expect(createNeedDreamFn.mock.calls[0]?.[0]?.need).toContain('Stuck job');
    // Consumed to done/, not left in the inbox.
    expect(existsSync(join(h.needsDir, report.needsWritten[0]))).toBe(false);
    expect(existsSync(join(h.needsDir, 'done', report.needsWritten[0]))).toBe(true);
    // Idle, so the run started in the same tick.
    const state = loadState(h.stateDir);
    expect(state.pending_dream_runs).toEqual([
      expect.objectContaining({
        dream_id: 'dream-need-chain-1',
        kind: 'need',
        status: 'running',
        run_job_id: 'run-abc123',
      }),
    ]);
  });
});

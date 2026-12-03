import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acquireLockWait,
  DECISION_ROUTING,
  DREAMZ_DECISIONS,
  FAILURE_DETECTION,
  countConsecutiveFailedRuns,
  failureFingerprint,
  loadState,
  LOOP_STAGES,
  newCycle,
  parseFailureRecord,
  parseProblemDreamReport,
  releaseLock,
  saveState,
  subStageToLoopStage,
  tick,
  verifyLive,
  type FailureRecord,
  type RunnerJob,
  type RunnerStateData,
  type TickOptions,
} from '../../scripts/loop-driver';
import type { ProblemFailure } from '../../scripts/loop-feedback';
import type { DeployRecord } from '../../scripts/loop-records';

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
  log: ReturnType<typeof vi.fn>;
  options: (extra?: Partial<TickOptions>) => TickOptions;
}

function harness(): Harness {
  const root = mkdtempSync(join(tmpdir(), 'loop-driver-test-'));
  const stateDir = join(root, 'state');
  const deploysDir = join(root, 'deploys');
  const failuresDir = join(root, 'failures');
  mkdirSync(deploysDir, { recursive: true });
  mkdirSync(failuresDir, { recursive: true });
  const log = vi.fn();
  const options = (extra: Partial<TickOptions> = {}): TickOptions => ({
    stateDir,
    deploysDir,
    failuresDir,
    controlPlane: 'http://127.0.0.1:8890',
    runnerStateUrl: null,
    dryRun: false,
    log,
    createFeedbackDreamFn: async () => ({ dream_id: 'dream-20261202-190000-123456' }),
    createProblemDreamFn: async () => ({ dream_id: 'dream-20261202-190100-abcdef' }),
    liveCheckFn: async () => ({ ok: true, detail: 'live verification ok' }),
    applyEditsFn: async (edits) => ({ applied: edits, backupPath: null, detail: 'applied' }),
    ...extra,
  });
  return { root, stateDir, deploysDir, failuresDir, log, options };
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

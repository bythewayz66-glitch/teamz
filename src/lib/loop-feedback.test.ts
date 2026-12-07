import { describe, expect, it, vi } from 'vitest';
import {
  buildFeedbackSeed,
  buildNeedDreamSeed,
  buildProblemDreamSeed,
  createDream,
  createFeedbackDream,
  createNeedDream,
  createProblemDream,
  getDreamIterations,
  getIdleStats,
  MAX_SEED_CHARS,
  parseNeedFile,
  startDreamRun,
  stuckJobToProblemFailure,
  type Mem20Need,
  type ProblemFailure,
  type StuckJob,
} from '../../scripts/loop-feedback';
import type { DeployRecord } from '../../scripts/loop-records';

function record(overrides: Partial<DeployRecord> = {}): DeployRecord {
  return {
    record_id: 'loop-pipeline-v1',
    invention_id: 'loop-pipeline',
    dream_id: null,
    title: 'Looped pipeline: Slack notifier + loop driver + feedback',
    sha: '0123456789abcdef0123456789abcdef01234567',
    repo: 'bythewayz66-glitch/teamz',
    branch: 'loop/slack-notifier-driver',
    live_url: 'https://github.com/bythewayz66-glitch/teamz/commit/0123456789abcdef0123456789abcdef01234567',
    evidence: ['tests green', 'cron installed on jnet1'],
    landed_at: '2026-12-02T18:00:00.000Z',
    live_marker: null,
    fixes_problem_dream_id: null,
    parent_record_id: null,
    job_id: null,
    ...overrides,
  };
}

function failure(overrides: Partial<ProblemFailure> = {}): ProblemFailure {
  return {
    record_id: 'inv-123',
    invention_id: 'inv-123',
    dream_id: 'dream-20261202-180000-abcdef',
    title: 'Widget that sorts the shelf',
    stage: 'teamz',
    error: 'npm test exited 1: 3 tests failed in shelf-sort',
    behaviour: '',
    evidence: ['run-abc123 stage implement'],
    ...overrides,
  };
}

describe('loop feedback — feedback seed', () => {
  it('names the landing, the SHA, and the live evidence, and asks for the next step', () => {
    const seed = buildFeedbackSeed(record());
    expect(seed).toContain('Loop feedback from a live deploy');
    expect(seed).toContain('bythewayz66-glitch/teamz@0123456789ab');
    expect(seed).toContain('https://github.com/bythewayz66-glitch/teamz/commit/0123456789abcdef0123456789abcdef01234567');
    expect(seed).toContain('Dream the next step');
    expect(seed.length).toBeLessThanOrEqual(MAX_SEED_CHARS);
  });

  it('traces a landing back to its source dream and invention', () => {
    const seed = buildFeedbackSeed(
      record({ dream_id: 'dream-20261202-180000-abcdef', invention_id: 'inv-123' }),
    );
    expect(seed).toContain('dream-20261202-180000-abcdef');
    expect(seed).toContain('inv-123');
  });
});

describe('loop feedback — problem seed', () => {
  it('carries the invention, the stage, and the error', () => {
    const seed = buildProblemDreamSeed(failure());
    expect(seed).toContain('Problem dream: Widget that sorts the shelf failed at teamz — dream the fix.');
    expect(seed).toContain('invention inv-123');
    expect(seed).toContain('from dream dream-20261202-180000-abcdef');
    expect(seed).toContain('npm test exited 1: 3 tests failed in shelf-sort');
    expect(seed).toContain('Dream the fix');
    expect(seed).not.toContain('Dream the next step');
  });

  it('carries behaviour when there is no error text', () => {
    const seed = buildProblemDreamSeed(
      failure({ error: '', behaviour: 'shelf renders empty after deploy, no error logged' }),
    );
    expect(seed).toContain('Error: none reported.');
    expect(seed).toContain('shelf renders empty after deploy, no error logged');
  });

  it('carries the report extras: tried, hypothesis-labelled cause, acceptance', () => {
    const seed = buildProblemDreamSeed(
      failure({
        failedSubStage: 'implement',
        whatFailed: 'shelf-sort tests fail: items come back unsorted',
        tried: ['re-ran the sort twice', 'checked the comparator'],
        suspectedCause: 'comparator returns 0 for distinct items',
        acceptance: 'shelf-sort tests pass',
        jobId: 'job-widget-shelf',
      }),
    );
    expect(seed).toContain('failed at teamz (implement)');
    expect(seed).toContain('What failed: shelf-sort tests fail: items come back unsorted');
    expect(seed).toContain('Already tried (do not re-propose): re-ran the sort twice; checked the comparator.');
    expect(seed).toContain('Hypothesis, not a finding: comparator returns 0 for distinct items');
    expect(seed).toContain('Acceptance criteria: shelf-sort tests pass');
    expect(seed).toContain('job job-widget-shelf');
  });

  it('caps the seed at the control-plane limit', () => {
    const seed = buildProblemDreamSeed(
      failure({ error: 'x'.repeat(5000), evidence: ['y'.repeat(5000)] }),
    );
    expect(seed.length).toBeLessThanOrEqual(MAX_SEED_CHARS);
  });
});

describe('loop feedback — control-plane POST', () => {
  it('creates a feedback dream with the seed and kind active', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        dream_id: 'dream-20261202-190000-123456',
        kind: 'active',
        state_path: '/opt/mem20/store/dreams/dream-20261202-190000-123456/lineage.json',
      }),
    });
    const created = await createFeedbackDream(record(), {
      controlPlane: 'http://127.0.0.1:8890',
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(created.dream_id).toBe('dream-20261202-190000-123456');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8890/api/dreams');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body['kind']).toBe('active');
    expect(String(body['seed'])).toContain('Loop feedback from a live deploy');
  });

  it('creates a problem dream with the problem seed', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ dream_id: 'dream-20261202-190100-abcdef', kind: 'active', state_path: '' }),
    });
    const created = await createProblemDream(failure(), {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(created.dream_id).toBe('dream-20261202-190100-abcdef');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<
      string,
      unknown
    >;
    expect(String(body['seed'])).toContain('Problem dream: Widget that sorts the shelf failed at teamz');
  });

  it('throws on a non-2xx response and on a response without a dream_id', async () => {
    const failing = vi.fn().mockResolvedValue({
      ok: false,
      status: 500,
      text: async () => 'boom',
    });
    await expect(
      createFeedbackDream(record(), { fetchFn: failing as unknown as typeof fetch }),
    ).rejects.toThrow('HTTP 500');
    const noId = vi.fn().mockResolvedValue({ ok: true, json: async () => ({}) });
    await expect(
      createProblemDream(failure(), { fetchFn: noId as unknown as typeof fetch }),
    ).rejects.toThrow('no dream_id');
  });
});

function stuckJob(overrides: Partial<StuckJob> = {}): StuckJob {
  return {
    jobId: 'job-tutorial-creator',
    jobName: 'Tutorial Creator',
    stage: 'implement',
    consecutive: 6,
    lastError: 'vitest exited 1: 4 tests failed in tutorial-build',
    runIds: ['run-1', 'run-2', 'run-3', 'run-4', 'run-5', 'run-6'],
    brief: 'Build tutorials for mem20 features, one per agent capability.',
    ...overrides,
  };
}

function need(overrides: Partial<Mem20Need> = {}): Mem20Need {
  return {
    need: 'mem20 needs a way to tell a caller a memory tool failed, instead of returning plain text with is_error=false',
    source: 'agent-orchestrator',
    at: '2026-12-03T09:00:00.000Z',
    ...overrides,
  };
}

describe('loop feedback — stuck-job seed', () => {
  it('carries the job, the stage, the count, the verbatim error, and the brief — and no invented cause', () => {
    const seed = buildProblemDreamSeed(stuckJobToProblemFailure(stuckJob()));
    expect(seed).toContain('Stuck job job-tutorial-creator: Tutorial Creator');
    expect(seed).toContain('failed at teamz (implement)');
    expect(seed).toContain('stage implement failed 6 consecutive runs');
    expect(seed).toContain('vitest exited 1: 4 tests failed in tutorial-build');
    expect(seed).toContain('run-3 (implement): failed');
    expect(seed).toContain('Acceptance criteria: Build tutorials for mem20 features');
    expect(seed).not.toContain('Hypothesis');
  });

  it('caps the seed at the control-plane limit', () => {
    const seed = buildProblemDreamSeed(
      stuckJobToProblemFailure(stuckJob({ lastError: 'x'.repeat(5000) })),
    );
    expect(seed.length).toBeLessThanOrEqual(MAX_SEED_CHARS);
  });
});

describe('loop feedback — need file', () => {
  it('accepts a valid need and trims the fields', () => {
    const parsed = parseNeedFile({
      need: '  mem20 needs a thing  ',
      source: 'agent-orchestrator',
      at: '2026-12-03T09:00:00.000Z',
      job_id: 'job-123',
    });
    expect(parsed.need).toBe('mem20 needs a thing');
    expect(parsed.job_id).toBe('job-123');
  });

  it('rejects a missing need, an empty need, an oversized need, a bad timestamp, and a bad job_id', () => {
    expect(() => parseNeedFile({ source: 'x', at: '2026-12-03T09:00:00.000Z' })).toThrow('need');
    expect(() => parseNeedFile({ ...need(), need: '   ' })).toThrow('need');
    expect(() => parseNeedFile({ ...need(), need: 'x'.repeat(4001) })).toThrow('4000');
    expect(() => parseNeedFile({ ...need(), at: 'not a date' })).toThrow('at');
    expect(() => parseNeedFile({ ...need(), job_id: 42 })).toThrow('job_id');
    expect(() => parseNeedFile('not an object')).toThrow('JSON object');
  });

  it('builds a need seed that states the need, the source, and the smallest-invention ask', () => {
    const seed = buildNeedDreamSeed(need({ job_id: 'job-123' }));
    expect(seed).toContain('mem20 need, raised by agent-orchestrator');
    expect(seed).toContain('is_error=false');
    expect(seed).toContain('Related Teamz job: job-123.');
    expect(seed).toContain('Dream the smallest invention that meets this need');
    expect(seed).toContain('Do not re-dream an existing tool');
    expect(seed.length).toBeLessThanOrEqual(MAX_SEED_CHARS);
  });

  it('creates a need dream with the need seed', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ dream_id: 'dream-20261203-090000-abcdef', kind: 'active', state_path: '' }),
    });
    const created = await createNeedDream(need(), {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(created.dream_id).toBe('dream-20261203-090000-abcdef');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<
      string,
      unknown
    >;
    expect(String(body['seed'])).toContain('mem20 need, raised by agent-orchestrator');
  });
});

describe('loop feedback — run control', () => {
  it('starts a run with the dream id and 2 iterations', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        job_id: 'run-abc123',
        dream_id: 'dream-20261203-090000-abcdef',
        status: 'running',
      }),
    });
    const run = await startDreamRun('dream-20261203-090000-abcdef', 2, {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(run.job_id).toBe('run-abc123');
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('http://127.0.0.1:8890/api/dreams/runs');
    expect(init.method).toBe('POST');
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toEqual({ dream_id: 'dream-20261203-090000-abcdef', iterations: 2 });
  });

  it('carries the control plane 409 refusal in the start error', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 409,
      text: async () => 'another run holds the lock',
    });
    await expect(
      startDreamRun('dream-20261203-090000-abcdef', 2, {
        fetchFn: fetchMock as unknown as typeof fetch,
      }),
    ).rejects.toThrow('HTTP 409');
  });

  it('reads idle stats and the chain iteration count', async () => {
    const idleMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ active_run: 'run-busy' }),
    });
    expect(
      (await getIdleStats({ fetchFn: idleMock as unknown as typeof fetch })).active_run,
    ).toBe('run-busy');
    expect(idleMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8890/api/dreams/idle-stats');
    // Live shape: active_run is an OBJECT when a run holds the lock.
    const objectMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        active_run: { dream_id: 'idle-dreaming', token: 't-1', pid: 576942, age_s: 3001 },
      }),
    });
    expect(
      (await getIdleStats({ fetchFn: objectMock as unknown as typeof fetch })).active_run,
    ).toBe('idle-dreaming');
    const freeMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ active_run: null }),
    });
    expect(
      (await getIdleStats({ fetchFn: freeMock as unknown as typeof fetch })).active_run,
    ).toBeNull();
    const chainMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ dream_id: 'dream-x', iterations: 2 }),
    });
    expect(
      await getDreamIterations('dream-x', { fetchFn: chainMock as unknown as typeof fetch }),
    ).toBe(2);
    expect(chainMock.mock.calls[0]?.[0]).toBe('http://127.0.0.1:8890/api/dreams/dream-x/chain');
  });

  it('createDream posts an explicit seed with kind active', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ dream_id: 'dream-seed', kind: 'active', state_path: '' }),
    });
    const created = await createDream('a seed, verbatim', {
      fetchFn: fetchMock as unknown as typeof fetch,
    });
    expect(created.dream_id).toBe('dream-seed');
    const body = JSON.parse(String((fetchMock.mock.calls[0] as [string, RequestInit])[1].body)) as Record<
      string,
      unknown
    >;
    expect(body).toEqual({ seed: 'a seed, verbatim', kind: 'active' });
  });
});

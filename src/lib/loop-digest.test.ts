import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  denverDate,
  formatDigest,
  runDigest,
  selectDigestItems,
} from '../../scripts/loop-digest';
import {
  loadState,
  saveState,
  type Cycle,
  type LoopState,
} from '../../scripts/loop-driver';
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

function cycle(overrides: Partial<Cycle>): Cycle {
  const base: Cycle = {
    record_id: 'inv-123',
    invention_id: 'inv-123',
    dream_id: 'dream-20261202-180000-abcdef',
    title: 'Widget that sorts the shelf',
    live_url: 'https://example.com/widget',
    live_marker: null,
    job_id: null,
    fixes_problem_dream_id: null,
    live_verified_at: '2026-12-02T18:00:00.000Z',
    one_off_disabled_at: null,
    triage_noted: [],
    decisions_routed: [],
    record: record(),
    status: 'open',
    stages: {
      dreamz: { status: 'done', at: '2026-12-02T18:00:00.000Z', detail: 'deploy record' },
      teamz: { status: 'done', at: '2026-12-02T18:00:00.000Z', detail: 'deploy record' },
      reviewer: { status: 'done', at: '2026-12-02T18:00:00.000Z', detail: 'deploy record' },
      github: { status: 'done', at: '2026-12-02T18:00:00.000Z', detail: 'deploy record' },
      jnet1: { status: 'done', at: '2026-12-02T18:00:00.000Z', detail: 'deploy record' },
      slack: { status: 'pending', at: null, detail: '' },
      feedback: { status: 'pending', at: null, detail: '' },
    },
    failure: null,
    problem_dream_id: null,
    feedback_dream_id: null,
    handled_fingerprints: [],
    completed_at: null,
  };
  return { ...base, ...overrides };
}

function stateWith(cycles: Cycle[]): LoopState {
  const state: LoopState = {
    version: 1,
    cycles: {},
    digests: [],
    pending_enforcements: [],
    enforcement_ticks_since_apply: 0,
    stuck_seeds: {},
    pending_dream_runs: [],
    dreamwork_created: {},
    last_tick: null,
  };
  for (const c of cycles) state.cycles[c.record_id] = c;
  return state;
}

interface Harness {
  root: string;
  stateDir: string;
  log: ReturnType<typeof vi.fn>;
}

let h: Harness;

beforeEach(() => {
  const root = mkdtempSync(join(tmpdir(), 'loop-digest-test-'));
  h = { root, stateDir: join(root, 'state'), log: vi.fn() };
});

afterEach(() => {
  rmSync(h.root, { recursive: true, force: true });
});

function save(state: LoopState): void {
  saveState(h.stateDir, state);
}

describe('loop digest — Denver dates', () => {
  it('maps a UTC evening to the same Denver calendar day', () => {
    // 2026-12-02 18:00 UTC is 11:00 MST the same day.
    expect(denverDate(new Date('2026-12-02T18:00:00.000Z'))).toBe('2026-12-02');
    // 2026-12-03 02:00 UTC is 19:00 MST on Dec 2.
    expect(denverDate(new Date('2026-12-03T02:00:00.000Z'))).toBe('2026-12-02');
  });
});

describe('loop digest — selection', () => {
  it('counts only cycles live-verified on the digest day as improved', () => {
    const state = stateWith([
      cycle({ record_id: 'a', live_verified_at: '2026-12-02T18:00:00.000Z' }),
      cycle({ record_id: 'b', live_verified_at: '2026-12-01T18:00:00.000Z' }),
      cycle({ record_id: 'c', live_verified_at: null }),
    ]);
    const selection = selectDigestItems(state, '2026-12-02');
    expect(selection.improved.map((c) => c.record_id)).toEqual(['a']);
    // All three are open, so all three are tomorrow's plan.
    expect(selection.planned.map((c) => c.record_id)).toEqual(['a', 'b', 'c']);
    expect(selection.parked).toEqual([]);
  });

  it('lists parked cycles under the plan and under needs-a-fix', () => {
    const parked = cycle({
      record_id: 'p',
      status: 'awaiting-fix-dream',
      problem_dream_id: 'dream-20261202-190100-abcdef',
      failure: {
        stage: 'teamz',
        sub_stage: 'implement',
        error: 'tests failed',
        behaviour: '',
        evidence: [],
        reported_at: '2026-12-02T18:30:00.000Z',
        fingerprint: 'teamz::tests failed',
        problem_dream_id: 'dream-20261202-190100-abcdef',
      },
    });
    const selection = selectDigestItems(stateWith([parked]), '2026-12-02');
    expect(selection.planned.map((c) => c.record_id)).toEqual(['p']);
    expect(selection.parked.map((c) => c.record_id)).toEqual(['p']);
    const text = formatDigest('2026-12-02', selection);
    expect(text).toContain('Fix in flight: Widget that sorts the shelf');
    expect(text).toContain('dream-20261202-190100-abcdef');
    expect(text).toContain('failed at teamz: tests failed');
  });

  it('never dresses in-progress items as done', () => {
    const selection = selectDigestItems(
      stateWith([cycle({ live_verified_at: null })]),
      '2026-12-02',
    );
    const text = formatDigest('2026-12-02', selection);
    expect(text).toContain('Nothing verified landed today.');
    expect(text).toContain("Tomorrow's plan");
    expect(text).toContain('awaiting digest + feedback dream');
  });
});

describe('loop digest — decision routing', () => {
  it('has exactly its three sections and never a decisions/questions section', () => {
    const parked = cycle({
      record_id: 'p',
      status: 'awaiting-fix-dream',
      problem_dream_id: 'dream-20261202-190100-abcdef',
      failure: {
        stage: 'teamz',
        sub_stage: 'implement',
        error: 'tests failed',
        behaviour: '',
        evidence: [],
        reported_at: '2026-12-02T18:30:00.000Z',
        fingerprint: 'teamz::tests failed',
        problem_dream_id: 'dream-20261202-190100-abcdef',
      },
    });
    const text = formatDigest('2026-12-02', selectDigestItems(stateWith([cycle({}), parked]), '2026-12-02'));
    const headers = text
      .split('\n')
      .filter((line) => line.startsWith('*') && line.endsWith('*'))
      .map((line) => line.replace(/\*/g, ''));
    expect(headers).toEqual(['Improved today', "Tomorrow's plan", 'Needs a fix']);
    expect(text).not.toContain('Decisions needed');
    expect(text).not.toContain('Open questions');
    expect(text).not.toContain('should Jesse');
  });
});

describe('loop digest — run', () => {
  it('draft composes the real digest, writes the file, posts nothing, changes no state', async () => {
    save(stateWith([cycle({})]));
    const before = readFileSync(join(h.stateDir, 'state.json'), 'utf-8');
    const result = await runDigest({
      stateDir: h.stateDir,
      dateStr: '2026-12-02',
      draft: true,
      log: h.log,
      postFn: async () => {
        throw new Error('draft must not post');
      },
    });
    expect(result.outcome).toBe('draft');
    expect(result.posted).toBe(false);
    expect(result.improved).toBe(1);
    expect(result.text).toContain('Loop digest — 2026-12-02');
    expect(result.text).toContain('Widget that sorts the shelf');
    const draftPath = join(h.root, 'digests', '2026-12-02-draft.md');
    expect(existsSync(draftPath)).toBe(true);
    expect(readFileSync(draftPath, 'utf-8')).toContain('Widget that sorts the shelf');
    expect(readFileSync(join(h.stateDir, 'state.json'), 'utf-8')).toBe(before);
  });

  it('a real run posts once and marks every named cycle digested', async () => {
    save(stateWith([cycle({})]));
    const postFn = vi.fn(async (_text: string) => true);
    const result = await runDigest({
      stateDir: h.stateDir,
      dateStr: '2026-12-02',
      draft: false,
      log: h.log,
      postFn,
    });
    expect(result.outcome).toBe('posted');
    expect(result.posted).toBe(true);
    expect(postFn).toHaveBeenCalledTimes(1);
    expect(String(postFn.mock.calls[0]?.[0])).toContain('Loop digest — 2026-12-02');
    const state = loadState(h.stateDir);
    expect(state.cycles['inv-123'].stages.slack.status).toBe('done');
    expect(state.cycles['inv-123'].stages.slack.detail).toContain('daily digest 2026-12-02');
    expect(state.digests).toHaveLength(1);
    expect(state.digests[0].posted).toBe(true);
    expect(state.digests[0].cycle_ids).toEqual(['inv-123']);

    // A second run the same day does not post a second briefing.
    const second = await runDigest({
      stateDir: h.stateDir,
      dateStr: '2026-12-02',
      draft: false,
      log: h.log,
      postFn,
    });
    expect(second.outcome).toBe('already-posted');
    expect(postFn).toHaveBeenCalledTimes(1);
  });

  it('a failed post records the digest as failed and leaves cycles undigested', async () => {
    save(stateWith([cycle({})]));
    const postFn = vi.fn(async (_text: string) => false);
    const result = await runDigest({
      stateDir: h.stateDir,
      dateStr: '2026-12-02',
      draft: false,
      log: h.log,
      postFn,
    });
    expect(result.outcome).toBe('post-failed');
    expect(result.posted).toBe(false);
    const state = loadState(h.stateDir);
    expect(state.cycles['inv-123'].stages.slack.status).toBe('pending');
    expect(state.digests).toHaveLength(1);
    expect(state.digests[0].posted).toBe(false);
    expect(state.digests[0].error).toContain('webhook');
  });

  it('an empty ledger posts nothing', async () => {
    save(stateWith([]));
    const postFn = vi.fn(async (_text: string) => true);
    const result = await runDigest({
      stateDir: h.stateDir,
      dateStr: '2026-12-02',
      draft: false,
      log: h.log,
      postFn,
    });
    expect(result.outcome).toBe('empty');
    expect(postFn).not.toHaveBeenCalled();
  });
});

import { execFileSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  MAX_BATCH_PATCHES,
  MAX_CHANGED_LINES,
  PUSH_STAGE,
  describePreflight,
  hasLivePushApproval,
  isOnPushStage,
  preflightPush,
  type Blocker,
  type PreflightInput,
  type PreflightState,
} from './pushPreflight';
import type { StagedPatch } from './patchStaging';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, '../..');
const PARITY = join(REPO, 'scripts/push-preflight-parity.py');

const JOB = 'job-atlas-1';
const FILE = 'a.md';
const OLD = 'alpha line one\n';
const NEW = 'alpha line TWO\n';

function patch(over: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: JOB,
    file: FILE,
    oldText: OLD,
    newText: NEW,
    message: 'test: update a.md',
    ...over,
  };
}

function state(over: Partial<PreflightState> = {}): PreflightState {
  return {
    jobs: [{ id: JOB, stages: [{ stage: 'design' }, { stage: PUSH_STAGE }, { stage: 'document' }], currentStageIndex: 1 }],
    approvals: [
      {
        id: `appr-${JOB}`,
        jobId: JOB,
        stage: PUSH_STAGE,
        status: 'approved',
        decidedBy: 'reviewer',
        consumedAt: null,
      },
    ],
    ...over,
  };
}

function input(over: Partial<PreflightInput> = {}): PreflightInput {
  return {
    patches: [patch()],
    state: state(),
    repo: { branch: 'main', clean: true, head: 'aaaa1111', remoteHead: 'aaaa1111' },
    currentText: (f) => (f === FILE ? OLD : null),
    ...over,
  };
}

function codes(i: PreflightInput): Blocker[] {
  return preflightPush(i).blockers;
}

describe('preflightPush — the clean case', () => {
  it('returns ok with no blockers', () => {
    const result = preflightPush(input());
    expect(result.ok).toBe(true);
    expect(result.blockers).toEqual([]);
    expect(result.details).toEqual([]);
    expect(describePreflight(result)).toBe('PUSH PREFLIGHT OK');
  });

  it('does not need currentText to pass a well-formed patch', () => {
    const result = preflightPush(input({ currentText: undefined }));
    expect(result.ok).toBe(true);
  });
});

describe('preflightPush — one case per blocker (9)', () => {
  it('no_patch', () => {
    expect(codes(input({ patches: [] }))).toEqual(['no_patch']);
  });

  it('multiple_patches — more than one invocation may push', () => {
    const many = Array.from({ length: 3 }, (_, i) =>
      patch({ jobId: `job-atlas-${i}`, file: `f${i}.md` }),
    );
    const st = state({
      jobs: many.map((p) => ({
        id: p.jobId,
        stages: [{ stage: PUSH_STAGE }],
        currentStageIndex: 0,
      })),
      approvals: many.map((p) => ({
        id: `appr-${p.jobId}`,
        jobId: p.jobId,
        stage: PUSH_STAGE,
        status: 'approved',
        decidedBy: 'reviewer',
        consumedAt: null,
      })),
    });
    expect(codes(input({ patches: many, state: st, maxPatches: 2 }))).toContain('multiple_patches');
  });

  it('multiple_patches — two patches for one job cannot share one approval', () => {
    const two = [patch(), patch({ file: 'b.md' })];
    const result = preflightPush(input({ patches: two }));
    expect(result.blockers).toContain('multiple_patches');
    expect(result.details.some((d) => d.reason.includes('one approval cannot cover two patches'))).toBe(true);
  });

  it('invalid_patch — malformed job id', () => {
    expect(codes(input({ patches: [patch({ jobId: 'not a job id!' })] }))).toContain('invalid_patch');
  });

  it('invalid_patch — oldText no longer in the file', () => {
    expect(codes(input({ currentText: () => 'something else\n' }))).toContain('invalid_patch');
  });

  it('invalid_patch — oldText ambiguous', () => {
    expect(codes(input({ currentText: () => `${OLD}${OLD}` }))).toContain('invalid_patch');
  });

  it('blocked_path', () => {
    const result = preflightPush(
      input({ patches: [patch({ file: '.github/workflows/ci.yml' })], currentText: () => OLD }),
    );
    expect(result.blockers).toEqual(['blocked_path']);
    expect(result.details[0].reason).toContain('prefix: .github/');
  });

  it('not_on_push_stage', () => {
    const st = state({
      jobs: [{ id: JOB, stages: [{ stage: 'design' }, { stage: 'implement' }], currentStageIndex: 1 }],
    });
    expect(codes(input({ state: st }))).toEqual(['not_on_push_stage']);
  });

  it('no_live_approval — consumed', () => {
    const st = state({
      approvals: [
        {
          id: 'appr-x',
          jobId: JOB,
          stage: PUSH_STAGE,
          status: 'approved',
          decidedBy: 'reviewer',
          consumedAt: 1234,
        },
      ],
    });
    expect(codes(input({ state: st }))).toEqual(['no_live_approval']);
  });

  it('no_live_approval — decided by someone other than the Reviewer', () => {
    const st = state({
      approvals: [
        {
          id: 'appr-x',
          jobId: JOB,
          stage: PUSH_STAGE,
          status: 'approved',
          decidedBy: 'mechanical-gate',
          consumedAt: null,
        },
      ],
    });
    expect(codes(input({ state: st }))).toEqual(['no_live_approval']);
  });

  it('no_live_approval — expired', () => {
    const st = state({
      approvals: [
        {
          id: 'appr-x',
          jobId: JOB,
          stage: PUSH_STAGE,
          status: 'approved',
          decidedBy: 'reviewer',
          consumedAt: null,
          expiredAt: 999,
        },
      ],
    });
    expect(codes(input({ state: st }))).toEqual(['no_live_approval']);
  });

  it('dirty_tree', () => {
    expect(codes(input({ repo: { branch: 'main', clean: false, head: 'a', remoteHead: 'a' } }))).toEqual([
      'dirty_tree',
    ]);
  });

  it('head_behind_remote — HEAD != origin/main', () => {
    const result = preflightPush(
      input({ repo: { branch: 'main', clean: true, head: '30c2123', remoteHead: '7b4534eb' } }),
    );
    expect(result.blockers).toEqual(['head_behind_remote']);
    expect(result.details[0].reason).toContain('re-sync first');
  });

  it('head_behind_remote — wrong branch', () => {
    expect(
      codes(input({ repo: { branch: 'jnet1-mem20agentz-mods', clean: true, head: 'a', remoteHead: 'a' } })),
    ).toEqual(['head_behind_remote']);
  });

  it('diff_shape — over the line cap', () => {
    const big = Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n');
    const result = preflightPush(
      input({ patches: [patch({ oldText: 'seed', newText: big })], currentText: () => 'seed' }),
    );
    expect(result.blockers).toEqual(['diff_shape']);
    expect(result.details[0].reason).toContain(`cap is ${MAX_CHANGED_LINES}`);
  });

  it('diff_shape — a deletion', () => {
    // A deletion is `newText: ''`, which is also an empty newText — the
    // script refuses it on both counts, so the prediction names both.
    expect(codes(input({ patches: [patch({ newText: '' })] }))).toEqual([
      'invalid_patch',
      'diff_shape',
    ]);
  });
});

describe('preflightPush — reports every blocker, not just the first', () => {
  it('a dirty tree on a moved remote with no approval lists all three', () => {
    const st = state({ approvals: [] });
    const result = preflightPush(
      input({ state: st, repo: { branch: 'main', clean: false, head: 'a', remoteHead: 'b' } }),
    );
    expect(result.blockers).toEqual(['no_live_approval', 'dirty_tree', 'head_behind_remote']);
    expect(result.ok).toBe(false);
    expect(describePreflight(result)).toBe(
      'PUSH PREFLIGHT BLOCKED: no_live_approval, dirty_tree, head_behind_remote',
    );
  });

  it('deduplicates codes but keeps one detail per cause', () => {
    const two = [patch({ file: '.github/x.yml' }), patch({ file: 'secrets/y.json' })];
    const result = preflightPush(input({ patches: two, currentText: () => OLD }));
    expect(result.blockers.filter((b) => b === 'blocked_path')).toHaveLength(1);
    expect(result.details.filter((d) => d.code === 'blocked_path')).toHaveLength(2);
  });
});

describe('preflightPush — helpers', () => {
  it('isOnPushStage reads the current stage index', () => {
    expect(isOnPushStage(state(), JOB, PUSH_STAGE)).toBe(true);
    expect(isOnPushStage(state(), 'job-missing', PUSH_STAGE)).toBe(false);
    expect(
      isOnPushStage({ jobs: [{ id: JOB, stages: [{ stage: PUSH_STAGE }] }], approvals: [] }, JOB, PUSH_STAGE),
    ).toBe(false);
  });

  it('hasLivePushApproval requires reviewer + unconsumed + unexpired', () => {
    expect(hasLivePushApproval(state(), JOB, PUSH_STAGE)).toBe(true);
    expect(hasLivePushApproval(state({ approvals: [] }), JOB, PUSH_STAGE)).toBe(false);
  });

  it('the batch cap mirrors the script', () => {
    expect(MAX_BATCH_PATCHES).toBe(106);
  });
});

/* ---------------------------------------------------------------------------
 * Parity — preflightPush and the root script's own guard agree.
 *
 * Each fixture is run through BOTH: the TypeScript prediction here, and the
 * real `scripts/push-mem20.py` via `scripts/push-preflight-parity.py` against
 * a throwaway bare origin. The assertion is the decision (`ok` vs `pushed`)
 * plus, for a refusal, that the script's refusal maps to a code the
 * prediction also named. That is the point of the module: two
 * implementations of one rule, and a test that fails the moment they
 * disagree.
 * ------------------------------------------------------------------------- */

interface Fixture {
  name: string;
  files: Record<string, string>;
  patches: StagedPatch[];
  state: PreflightState;
  repo: { dirty?: boolean; diverge?: boolean; branch?: string };
  maxPatches?: number;
  /** What the prediction must say. */
  expectOk: boolean;
  expectCodes?: Blocker[];
  /**
   * How the script expresses the same answer. `refuse` is a hard refusal
   * (exit 1, `PUSH REFUSED`); `skip` is the script's deliberate
   * not-ready path (exit 0, `NOTHING-TO-PUSH`) — a patch whose job has no
   * live approval is skipped and stays queued, not treated as an error.
   * Both mean "did not push", which is the decision the two sides share.
   */
  scriptOutcome?: 'refuse' | 'skip';
}

const FIXTURES: Fixture[] = [
  {
    name: 'clean push',
    files: { 'a.md': OLD },
    patches: [patch()],
    state: state(),
    repo: {},
    expectOk: true,
  },
  {
    name: 'no patch',
    files: { 'a.md': OLD },
    patches: [],
    state: state(),
    repo: {},
    expectOk: false,
    expectCodes: ['no_patch'],
    scriptOutcome: 'skip',
  },
  {
    name: 'blocked path',
    files: { 'a.md': OLD },
    patches: [patch({ file: '.github/workflows/ci.yml' })],
    state: state(),
    repo: {},
    expectOk: false,
    expectCodes: ['blocked_path'],
  },
  {
    name: 'oldText missing',
    files: { 'a.md': 'different text\n' },
    patches: [patch()],
    state: state(),
    repo: {},
    expectOk: false,
    expectCodes: ['invalid_patch'],
  },
  {
    name: 'not on push stage',
    files: { 'a.md': OLD },
    patches: [patch()],
    state: state({
      jobs: [{ id: JOB, stages: [{ stage: 'design' }, { stage: 'implement' }], currentStageIndex: 1 }],
    }),
    repo: {},
    expectOk: false,
    expectCodes: ['not_on_push_stage'],
    scriptOutcome: 'skip',
  },
  {
    name: 'no live approval',
    files: { 'a.md': OLD },
    patches: [patch()],
    state: state({ approvals: [] }),
    repo: {},
    expectOk: false,
    expectCodes: ['no_live_approval'],
    scriptOutcome: 'skip',
  },
  {
    name: 'dirty tree',
    files: { 'a.md': OLD },
    patches: [patch()],
    state: state(),
    repo: { dirty: true },
    expectOk: false,
    expectCodes: ['dirty_tree'],
  },
  {
    name: 'remote moved',
    files: { 'a.md': OLD },
    patches: [patch()],
    state: state(),
    repo: { diverge: true },
    expectOk: false,
    expectCodes: ['head_behind_remote'],
  },
  {
    name: 'diff too large',
    files: { 'a.md': 'seed\n' },
    patches: [
      patch({
        oldText: 'seed',
        newText: Array.from({ length: 60 }, (_, i) => `line ${i}`).join('\n'),
      }),
    ],
    state: state(),
    repo: {},
    expectOk: false,
    expectCodes: ['diff_shape'],
  },
];

function runScript(fixture: Fixture): { pushed: boolean; refusals: string[]; output: string } {
  const payload = {
    files: fixture.files,
    patches: fixture.patches,
    state: fixture.state,
    repo: fixture.repo,
    maxPatches: fixture.maxPatches ?? MAX_BATCH_PATCHES,
  };
  const out = execFileSync('python3', [PARITY], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
  });
  return JSON.parse(out) as { pushed: boolean; refusals: string[]; output: string };
}

describe('preflightPush — parity with the root script', () => {
  it.each(FIXTURES)('$name: both sides agree', (fixture) => {
    const predicted = preflightPush({
      patches: fixture.patches,
      state: fixture.state,
      repo: {
        branch: fixture.repo.branch ?? 'main',
        clean: !fixture.repo.dirty,
        // The script fetches origin/main itself; the prediction is given the
        // same answer the fetch would produce.
        head: fixture.repo.diverge ? 'local-head' : 'same-head',
        remoteHead: fixture.repo.diverge ? 'remote-head' : 'same-head',
      },
      currentText: (f) => fixture.files[f] ?? null,
      maxPatches: fixture.maxPatches ?? MAX_BATCH_PATCHES,
    });

    expect(predicted.ok).toBe(fixture.expectOk);
    if (fixture.expectCodes) {
      expect(predicted.blockers).toEqual(fixture.expectCodes);
    }

    const script = runScript(fixture);
    // The decision is the contract: a prediction of "ok" must push, and a
    // prediction of "blocked" must not.
    expect({ name: fixture.name, pushed: script.pushed }).toEqual({
      name: fixture.name,
      pushed: fixture.expectOk,
    });

    if (!fixture.expectOk) {
      if (fixture.scriptOutcome === 'skip') {
        // The script's not-ready path: it must say so, and must not refuse.
        expect({ name: fixture.name, skip: script.output.includes('NOTHING-TO-PUSH') }).toEqual({
          name: fixture.name,
          skip: true,
        });
        expect(script.refusals).toEqual([]);
      } else {
        // And the refusal must be the one predicted, not some other refusal
        // that happens to also stop the push.
        const predictedCodes = new Set(predicted.blockers);
        const matched = script.refusals.some((r) => predictedCodes.has(r as Blocker));
        expect({ name: fixture.name, matched, refusals: script.refusals }).toEqual({
          name: fixture.name,
          matched: true,
          refusals: script.refusals,
        });
      }
    }
  });
});

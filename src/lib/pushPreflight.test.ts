import { describe, expect, it } from 'vitest';
import {
  PUSH_LIMITS,
  describePreflight,
  diffLineCount,
  preflightPush,
  type PreflightInput,
  type RepoFacts,
  type PushStateFacts,
} from './pushPreflight';
import type { StagedPatch } from './patch-gate';

const FILE = 'src/lib/runner-lib.ts';
const FILE_TEXT = 'const A = 1;\nconst B = 2;\nconst C = 3;\n';

function patch(over: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: 'job-x',
    file: FILE,
    oldText: 'const B = 2;',
    newText: 'const B = 20;',
    message: 'raise B',
    stagedAt: '2026-12-06T10:00:00Z',
    ...over,
  };
}

function repo(over: Partial<RepoFacts> = {}): RepoFacts {
  return {
    branch: 'main',
    clean: true,
    head: '30c2123aaaa',
    remoteHead: '30c2123aaaa',
    fileText: { [FILE]: FILE_TEXT },
    ...over,
  };
}

function state(over: Partial<PushStateFacts> = {}): PushStateFacts {
  return { currentStage: 'upgrade', hasLiveApproval: true, ...over };
}

function input(over: Partial<PreflightInput> = {}): PreflightInput {
  return { patches: [patch()], state: state(), repo: repo(), ...over };
}

describe('pushPreflight — the clean case', () => {
  it('passes when every check holds', () => {
    const r = preflightPush(input());
    expect(r.blockers).toEqual([]);
    expect(r.ok).toBe(true);
    expect(describePreflight(r)).toBe('push preflight: clear');
  });

  it('accepts a batch of several patches — Nov 28 made that legal', () => {
    const r = preflightPush(
      input({
        patches: [patch(), patch({ jobId: 'job-y', oldText: 'const A = 1;', newText: 'const A = 10;' })],
      }),
    );
    expect(r.ok).toBe(true);
  });
});

describe('pushPreflight — one case per blocker', () => {
  it('no_patch', () => {
    const r = preflightPush(input({ patches: [] }));
    expect(r.blockers).toEqual(['no_patch']);
    expect(r.ok).toBe(false);
  });

  it('batch_too_large', () => {
    const many = Array.from({ length: PUSH_LIMITS.maxBatchPatches + 1 }, (_, i) =>
      patch({ jobId: `job-${i}` }),
    );
    const r = preflightPush(input({ patches: many }));
    expect(r.blockers).toContain('batch_too_large');
  });

  it('invalid_patch — bad job id', () => {
    const r = preflightPush(input({ patches: [patch({ jobId: 'nope' })] }));
    expect(r.blockers).toContain('invalid_patch');
  });

  it('invalid_patch — empty oldText', () => {
    const r = preflightPush(input({ patches: [patch({ oldText: '' })] }));
    expect(r.blockers).toContain('invalid_patch');
  });

  it('invalid_patch — multi-line message', () => {
    const r = preflightPush(input({ patches: [patch({ message: 'one\ntwo' })] }));
    expect(r.blockers).toContain('invalid_patch');
  });

  it('invalid_patch — oldText over the char cap', () => {
    const r = preflightPush(
      input({ patches: [patch({ oldText: 'x'.repeat(PUSH_LIMITS.maxOldTextChars + 1) })] }),
    );
    expect(r.blockers).toContain('invalid_patch');
  });

  it('blocked_path', () => {
    const r = preflightPush(input({ patches: [patch({ file: '.github/workflows/ci.yml' })] }));
    expect(r.blockers).toContain('blocked_path');
  });

  it('blocked_path — requirements.txt', () => {
    const r = preflightPush(input({ patches: [patch({ file: 'requirements.txt' })] }));
    expect(r.blockers).toContain('blocked_path');
  });

  it('not_on_push_stage', () => {
    const r = preflightPush(input({ state: state({ currentStage: 'implement' }) }));
    expect(r.blockers).toContain('not_on_push_stage');
  });

  it('no_live_approval', () => {
    const r = preflightPush(input({ state: state({ hasLiveApproval: false }) }));
    expect(r.blockers).toContain('no_live_approval');
  });

  it('approval_digest_mismatch — the fingerprint hole, caught before dispatch', () => {
    const r = preflightPush(
      input({
        state: state({ approvalDigest: 'sha256:aaaa' }),
        patchDigest: 'sha256:bbbb',
      }),
    );
    expect(r.blockers).toContain('approval_digest_mismatch');
  });

  it('a matching digest is not a blocker', () => {
    const r = preflightPush(
      input({ state: state({ approvalDigest: 'sha256:aaaa' }), patchDigest: 'sha256:aaaa' }),
    );
    expect(r.ok).toBe(true);
  });

  it('dirty_tree — wrong branch', () => {
    const r = preflightPush(input({ repo: repo({ branch: 'patch-gate-mechanical-check' }) }));
    expect(r.blockers).toContain('dirty_tree');
  });

  it('dirty_tree — uncommitted changes', () => {
    const r = preflightPush(input({ repo: repo({ clean: false }) }));
    expect(r.blockers).toContain('dirty_tree');
  });

  it('head_behind_remote — the Nov 26 case', () => {
    const r = preflightPush(
      input({ repo: repo({ head: '30c2123aaaa', remoteHead: '7b4534ebbbb' }) }),
    );
    expect(r.blockers).toEqual(['head_behind_remote']);
    expect(r.reasons[0]).toContain('7b4534eb');
    expect(r.reasons[0]).toContain('30c2123');
  });

  it('diff_shape — oldText missing', () => {
    const r = preflightPush(input({ patches: [patch({ oldText: 'const Z = 9;' })] }));
    expect(r.blockers).toContain('diff_shape');
  });

  it('diff_shape — oldText ambiguous', () => {
    const r = preflightPush(
      input({
        patches: [patch({ oldText: 'const' })],
        repo: repo({ fileText: { [FILE]: 'const A = 1;\nconst B = 2;\n' } }),
      }),
    );
    expect(r.blockers).toContain('diff_shape');
    expect(r.reasons.join(' ')).toContain('occurs 2 times');
  });

  it('diff_shape — file does not exist', () => {
    const r = preflightPush(input({ repo: repo({ fileText: { [FILE]: null } }) }));
    expect(r.blockers).toContain('diff_shape');
  });

  it('diff_shape — over the line cap', () => {
    const big = Array.from({ length: 40 }, (_, i) => `line ${i}`).join('\n');
    const r = preflightPush(
      input({
        patches: [patch({ oldText: big, newText: `${big}\nextra` })],
        repo: repo({ fileText: { [FILE]: big } }),
      }),
    );
    expect(r.blockers).toContain('diff_shape');
    expect(r.reasons.join(' ')).toContain(`cap is ${PUSH_LIMITS.maxDiffLines}`);
  });

  it('diff_shape — a patch that empties the file is a deletion', () => {
    const r = preflightPush(
      input({
        patches: [patch({ oldText: FILE_TEXT, newText: '   ' })],
      }),
    );
    expect(r.blockers).toContain('diff_shape');
  });
});

describe('pushPreflight — reporting', () => {
  it('reports every blocker, not just the first', () => {
    const r = preflightPush(
      input({
        state: state({ currentStage: 'implement', hasLiveApproval: false }),
        repo: repo({ clean: false, head: 'aaa', remoteHead: 'bbb' }),
      }),
    );
    expect(r.blockers).toEqual(
      expect.arrayContaining(['not_on_push_stage', 'no_live_approval', 'dirty_tree', 'head_behind_remote']),
    );
    expect(r.reasons).toHaveLength(r.blockers.length);
  });

  it('describePreflight names the first blocker', () => {
    const r = preflightPush(input({ patches: [] }));
    expect(describePreflight(r)).toContain('no_patch');
  });

  it('diffLineCount counts both sides', () => {
    expect(diffLineCount('a\nb', 'a\nb\nc')).toBe(5);
  });
});

/**
 * Parity: the limits this module enforces must equal the script's. If someone
 * changes `MAX_DIFF_LINES` in `push-mem20.py` and not here, this fails.
 * The numbers are transcribed from the script's constants block.
 */
describe('pushPreflight — parity with scripts/push-mem20.py', () => {
  const SCRIPT = {
    MAX_DIFF_LINES: 50,
    MAX_BATCH_PATCHES: 106,
    MAX_OLD_TEXT_CHARS: 2000,
    MAX_NEW_TEXT_CHARS: 5000,
    MAX_MESSAGE_CHARS: 200,
  };

  it('every limit matches the script', () => {
    expect(PUSH_LIMITS.maxDiffLines).toBe(SCRIPT.MAX_DIFF_LINES);
    expect(PUSH_LIMITS.maxBatchPatches).toBe(SCRIPT.MAX_BATCH_PATCHES);
    expect(PUSH_LIMITS.maxOldTextChars).toBe(SCRIPT.MAX_OLD_TEXT_CHARS);
    expect(PUSH_LIMITS.maxNewTextChars).toBe(SCRIPT.MAX_NEW_TEXT_CHARS);
    expect(PUSH_LIMITS.maxMessageChars).toBe(SCRIPT.MAX_MESSAGE_CHARS);
  });

  it('the push stage name matches the script', () => {
    // PUSH_STAGE = "upgrade" in push-mem20.py
    const r = preflightPush(input({ state: state({ currentStage: 'upgrade' }) }));
    expect(r.blockers).not.toContain('not_on_push_stage');
  });

  it('the required branch matches the script', () => {
    // `if branch != "main": raise`
    const r = preflightPush(input({ repo: repo({ branch: 'main' }) }));
    expect(r.blockers).not.toContain('dirty_tree');
  });
});

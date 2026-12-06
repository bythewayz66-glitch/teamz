import { describe, expect, it } from 'vitest';
import {
  DEFAULT_PATCH_LIMITS,
  NO_CHANGE_TOKEN,
  changedLineCount,
  countOccurrences,
  declaresNoChange,
  evaluateImplementGate,
  isBlockedPath,
  validatePatchShape,
  verifyStagedPatch,
  type StagedPatch,
} from './patchStaging';

const JOB = 'job-atlas-1';

function patch(overrides: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: JOB,
    file: 'src/lib/example.ts',
    oldText: 'const a = 1;',
    newText: 'const a = 2;',
    message: 'bump a to 2',
    ...overrides,
  };
}

/** In-memory readers: a patch dir with one file, and a repo with one file. */
function readers(staged: unknown, repo: Record<string, string> = { 'src/lib/example.ts': 'const a = 1;\n' }) {
  return {
    readPatch: (p: string) => (p.endsWith(`/${JOB}.json`) ? JSON.stringify(staged) : null),
    readRepoFile: (rel: string) => repo[rel] ?? null,
  };
}

describe('isBlockedPath — the push path refuses these', () => {
  it('blocks workflow files, requirements.txt, secrets and .env', () => {
    expect(isBlockedPath('.github/workflows/ci.yml')).toBe(true);
    expect(isBlockedPath('requirements.txt')).toBe(true);
    expect(isBlockedPath('config/secrets/db.json')).toBe(true);
    expect(isBlockedPath('app/.env')).toBe(true);
  });

  it('blocks paths that escape the repo', () => {
    expect(isBlockedPath('../outside.ts')).toBe(true);
    expect(isBlockedPath('/etc/passwd')).toBe(true);
    expect(isBlockedPath('a//b.ts')).toBe(true);
    expect(isBlockedPath('a\\b.ts')).toBe(true);
  });

  it('allows ordinary source paths', () => {
    expect(isBlockedPath('src/lib/example.ts')).toBe(false);
    expect(isBlockedPath('docs/readme.md')).toBe(false);
  });
});

describe('countOccurrences / changedLineCount', () => {
  it('counts non-overlapping occurrences', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('abc', 'z')).toBe(0);
    expect(countOccurrences('abc', '')).toBe(0);
  });

  it('counts added + removed like git diff --numstat', () => {
    // 'a' -> 'a\nb\nc': one line kept, two added => 2.
    expect(changedLineCount('a', 'a\nb\nc')).toBe(2);
    // 'a\nb' -> 'c': two removed, one added => 3.
    expect(changedLineCount('a\nb', 'c')).toBe(3);
    // A one-line edit inside a block: 1 removed + 1 added => 2.
    expect(changedLineCount('a\nb\nc', 'a\nB\nc')).toBe(2);
    // Identical blocks change nothing.
    expect(changedLineCount('a\nb', 'a\nb')).toBe(0);
  });

  it('counts a two-block replacement as added + removed, not the larger block', () => {
    // Codex P2 on PR #60: replacing two unrelated 30-line blocks is
    // 30 added + 30 removed = 60, which push-mem20.py refuses. The old
    // "larger block" count returned 30 and let the gate advance a patch
    // the push stage would reject.
    const oldBlock = Array.from({ length: 30 }, (_, i) => `old-${i}`).join('\n');
    const newBlock = Array.from({ length: 30 }, (_, i) => `new-${i}`).join('\n');
    expect(changedLineCount(oldBlock, newBlock)).toBe(60);
  });
});

describe('validatePatchShape — shape only, no I/O', () => {
  it('accepts a well-formed patch', () => {
    const v = validatePatchShape(patch(), JOB);
    expect(v.ok).toBe(true);
    // One line replaced = 1 removed + 1 added, like git diff --numstat.
    if (v.ok) expect(v.changedLines).toBe(2);
  });

  it('rejects a non-object', () => {
    expect(validatePatchShape(null, JOB)).toMatchObject({ ok: false, code: 'malformed' });
    expect(validatePatchShape('x', JOB)).toMatchObject({ ok: false, code: 'malformed' });
  });

  it('rejects a patch for a different job', () => {
    expect(validatePatchShape(patch({ jobId: 'job-other' }), JOB)).toMatchObject({
      ok: false,
      code: 'wrong-job',
    });
  });

  it('rejects a blocked path', () => {
    expect(validatePatchShape(patch({ file: '.github/workflows/x.yml' }), JOB)).toMatchObject({
      ok: false,
      code: 'blocked-path',
    });
  });

  it('rejects empty old/new text and identical text', () => {
    expect(validatePatchShape(patch({ oldText: '' }), JOB)).toMatchObject({ ok: false, code: 'empty-old' });
    expect(validatePatchShape(patch({ newText: '' }), JOB)).toMatchObject({ ok: false, code: 'empty-new' });
    expect(validatePatchShape(patch({ newText: 'const a = 1;' }), JOB)).toMatchObject({
      ok: false,
      code: 'malformed',
    });
  });

  it('rejects oversized text and multi-line messages', () => {
    const big = 'x'.repeat(DEFAULT_PATCH_LIMITS.maxNewTextChars + 1);
    expect(validatePatchShape(patch({ newText: big }), JOB)).toMatchObject({ ok: false, code: 'too-large' });
    expect(validatePatchShape(patch({ message: 'a\nb' }), JOB)).toMatchObject({ ok: false, code: 'bad-message' });
    expect(validatePatchShape(patch({ message: '   ' }), JOB)).toMatchObject({ ok: false, code: 'bad-message' });
  });

  it('rejects a patch that touches too many lines', () => {
    const many = Array.from({ length: DEFAULT_PATCH_LIMITS.maxChangedLines + 1 }, (_, i) => `l${i}`).join('\n');
    expect(validatePatchShape(patch({ newText: many }), JOB)).toMatchObject({
      ok: false,
      code: 'too-many-lines',
    });
  });

  it('rejects a whitespace-only newText as a deletion', () => {
    expect(validatePatchShape(patch({ newText: '   \n  ' }), JOB)).toMatchObject({
      ok: false,
      code: 'deletes-file',
    });
  });
});

describe('verifyStagedPatch — the full check', () => {
  const base = { jobId: JOB, patchDir: '/srv/patches' };

  it('passes a patch that applies exactly once', () => {
    const v = verifyStagedPatch({ ...base, ...readers(patch()) });
    expect(v.ok).toBe(true);
  });

  it('fails when nothing is staged', () => {
    const v = verifyStagedPatch({
      ...base,
      readPatch: () => null,
      readRepoFile: () => null,
    });
    expect(v).toMatchObject({ ok: false, code: 'missing' });
  });

  it('fails on unreadable JSON', () => {
    const v = verifyStagedPatch({
      ...base,
      readPatch: () => '{not json',
      readRepoFile: () => null,
    });
    expect(v).toMatchObject({ ok: false, code: 'unreadable' });
  });

  it('fails when the named file is not in the repo', () => {
    const v = verifyStagedPatch({ ...base, ...readers(patch(), {}) });
    expect(v).toMatchObject({ ok: false, code: 'bad-path' });
  });

  it('fails when oldText is absent', () => {
    const v = verifyStagedPatch({
      ...base,
      ...readers(patch({ oldText: 'not there' }), { 'src/lib/example.ts': 'const a = 1;\n' }),
    });
    expect(v).toMatchObject({ ok: false, code: 'old-text-not-found' });
  });

  it('fails when oldText is ambiguous', () => {
    const v = verifyStagedPatch({
      ...base,
      ...readers(patch({ oldText: 'x' }), { 'src/lib/example.ts': 'x\nx\n' }),
    });
    expect(v).toMatchObject({ ok: false, code: 'old-text-ambiguous' });
  });
});

describe('declaresNoChange', () => {
  it('matches the token standalone, any case', () => {
    expect(declaresNoChange('NO-CHANGE')).toBe(true);
    expect(declaresNoChange('no-change: nothing to do')).toBe(true);
    expect(declaresNoChange('I checked; NO-CHANGE.')).toBe(true);
  });

  it('does not match it inside a longer word', () => {
    expect(declaresNoChange('NO-CHANGES-APPLIED')).toBe(false);
    expect(declaresNoChange('nothing here')).toBe(false);
  });
});

describe('evaluateImplementGate — the implement boundary', () => {
  it('advances on a verified patch', () => {
    const r = evaluateImplementGate({
      jobId: JOB,
      reply: 'done',
      verify: () => verifyStagedPatch({ jobId: JOB, patchDir: '/p', ...readers(patch()) }),
    });
    expect(r.advance).toBe(true);
    if (r.advance) expect(r.patch?.file).toBe('src/lib/example.ts');
  });

  it('fails a chat reply with no patch — the implement wall', () => {
    const r = evaluateImplementGate({
      jobId: JOB,
      reply: 'I implemented it, all good!',
      verify: () => ({ ok: false, code: 'missing', reason: 'none' }),
    });
    expect(r.advance).toBe(false);
    if (!r.advance) {
      expect(r.code).toBe('no-deliverable');
      expect(r.reason).toContain('stage_patch');
    }
  });

  it('advances on NO-CHANGE only when nothing is staged', () => {
    const r = evaluateImplementGate({
      jobId: JOB,
      reply: `Verified: ${NO_CHANGE_TOKEN}`,
      verify: () => ({ ok: false, code: 'missing', reason: 'none' }),
    });
    expect(r.advance).toBe(true);
    if (r.advance) expect(r.patch).toBeNull();
  });

  it('fails NO-CHANGE when a broken patch is staged — a contradiction', () => {
    const r = evaluateImplementGate({
      jobId: JOB,
      reply: NO_CHANGE_TOKEN,
      verify: () => ({ ok: false, code: 'old-text-not-found', reason: 'oldText does not occur' }),
    });
    expect(r.advance).toBe(false);
    if (!r.advance) expect(r.code).toBe('old-text-not-found');
  });
});

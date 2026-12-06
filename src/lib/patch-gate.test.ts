import { describe, expect, it } from 'vitest';
import {
  applyStagedPatch,
  countOccurrences,
  isBlockedPatchPath,
  verifyStagedPatch,
  type StagedPatch,
} from './patch-gate';

const JOB = 'job-dreamz-42';

function patch(over: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: JOB,
    file: 'src/features/notes.ts',
    oldText: 'export const LIMIT = 10;',
    newText: 'export const LIMIT = 25;',
    message: 'notes: raise page limit to 25',
    stagedAt: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

const FILE = 'export const LIMIT = 10;\nexport const NAME = "notes";\n';

describe('isBlockedPatchPath', () => {
  it('blocks workflow, secrets, requirements and env files', () => {
    for (const p of [
      '.github/workflows/ci.yml',
      'secrets/key.txt',
      'requirements.txt',
      'config/.env',
      '../escape.ts',
      '/abs/path.ts',
    ]) {
      expect(isBlockedPatchPath(p)).toBe(true);
    }
  });

  it('allows ordinary source files', () => {
    expect(isBlockedPatchPath('src/features/notes.ts')).toBe(false);
    expect(isBlockedPatchPath('docs/README.md')).toBe(false);
  });
});

describe('countOccurrences', () => {
  it('counts non-overlapping matches', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('abc', 'z')).toBe(0);
    expect(countOccurrences('abc', '')).toBe(0);
  });
});

describe('verifyStagedPatch', () => {
  it('accepts a real, applicable patch', () => {
    const r = verifyStagedPatch(JOB, patch(), FILE);
    expect(r.ok).toBe(true);
  });

  it('rejects a missing patch — the implement wall', () => {
    const r = verifyStagedPatch(JOB, null, FILE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no patch was staged/);
  });

  it('rejects a patch staged for a different job', () => {
    const r = verifyStagedPatch(JOB, patch({ jobId: 'job-other' }), FILE);
    expect(r.ok).toBe(false);
  });

  it('rejects a no-op patch', () => {
    const r = verifyStagedPatch(JOB, patch({ newText: 'export const LIMIT = 10;' }), FILE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/changes nothing/);
  });

  it('rejects oldText that does not occur exactly once', () => {
    const twice = 'x\nx\n';
    const r = verifyStagedPatch(JOB, patch({ oldText: 'x', newText: 'y' }), twice);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/exactly once/);
  });

  it('rejects a patch against a file that does not exist', () => {
    const r = verifyStagedPatch(JOB, patch(), null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/does not exist/);
  });

  it('rejects a blocked path', () => {
    const r = verifyStagedPatch(JOB, patch({ file: '.github/workflows/ci.yml' }), FILE);
    expect(r.ok).toBe(false);
  });

  it('rejects a patch with no commit message', () => {
    const r = verifyStagedPatch(JOB, patch({ message: '   ' }), FILE);
    expect(r.ok).toBe(false);
  });
});

describe('applyStagedPatch', () => {
  it('applies the change exactly once', () => {
    const out = applyStagedPatch(FILE, patch());
    expect(out).toContain('export const LIMIT = 25;');
    expect(out).not.toContain('export const LIMIT = 10;');
    expect(out).toContain('export const NAME = "notes";');
  });
});

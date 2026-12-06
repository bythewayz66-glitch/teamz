import { describe, expect, it } from 'vitest';
import {
  checkStagedPatch,
  isBlockedPath,
  isCodeFile,
  MAX_DIFF_LINES,
  type StagedPatch,
} from './patchGate';

/** A well-formed docs patch against a file whose text is `FILE`. */
const FILE = 'line one\nline two\nline three\n';

function patch(overrides: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: 'job-dreamwork-example',
    file: 'docs/EXAMPLE.md',
    oldText: 'line two',
    newText: 'line two, corrected',
    message: 'docs: correct line two',
    ...overrides,
  };
}

describe('checkStagedPatch — the happy path', () => {
  it('passes a well-formed docs patch that applies cleanly', () => {
    const result = checkStagedPatch(patch(), FILE);
    expect(result.ok).toBe(true);
    expect(result.code).toBe('ok');
  });

  it('passes a code patch that carries passing test evidence for its own job', () => {
    const result = checkStagedPatch(
      patch({ file: 'mem20dreamz/engine.py', oldText: 'line two', newText: 'line two # fixed' }),
      FILE,
      { testEvidence: { jobId: 'job-dreamwork-example', passed: true, summary: '12 passed' } },
    );
    expect(result.ok).toBe(true);
  });
});

describe('checkStagedPatch — shape and identity', () => {
  it('denies a non-object', () => {
    expect(checkStagedPatch(null, FILE).code).toBe('not-an-object');
    expect(checkStagedPatch('nope', FILE).code).toBe('not-an-object');
    expect(checkStagedPatch([], FILE).code).toBe('not-an-object');
  });

  it('denies a job id that is not a job-... id', () => {
    expect(checkStagedPatch(patch({ jobId: 'nope' }), FILE).code).toBe('bad-job-id');
    expect(checkStagedPatch(patch({ jobId: 'job-' }), FILE).code).toBe('bad-job-id');
  });

  it('denies a missing or absolute file path', () => {
    expect(checkStagedPatch(patch({ file: '' }), FILE).code).toBe('bad-file');
    expect(checkStagedPatch(patch({ file: '/etc/passwd' }), FILE).code).toBe('bad-file');
    expect(checkStagedPatch(patch({ file: '../outside.md' }), FILE).code).toBe('bad-file');
  });
});

describe('checkStagedPatch — blocked paths', () => {
  it('denies workflow files, requirements.txt, secrets, and .env', () => {
    expect(checkStagedPatch(patch({ file: '.github/workflows/ci.yml' }), FILE).code).toBe('blocked-path');
    expect(checkStagedPatch(patch({ file: 'requirements.txt' }), FILE).code).toBe('blocked-path');
    expect(checkStagedPatch(patch({ file: 'secrets/keys.json' }), FILE).code).toBe('blocked-path');
    expect(checkStagedPatch(patch({ file: 'config/prod.env' }), FILE).code).toBe('blocked-path');
  });

  it('isBlockedPath agrees with the staging endpoint blocklist', () => {
    expect(isBlockedPath('.git/config')).toBe(true);
    expect(isBlockedPath('docs/README.md')).toBe(false);
    expect(isBlockedPath('src/lib/jobs.ts')).toBe(false);
  });
});

describe('checkStagedPatch — text fields', () => {
  it('denies empty or oversized oldText / newText', () => {
    expect(checkStagedPatch(patch({ oldText: '' }), FILE).code).toBe('bad-old-text');
    expect(checkStagedPatch(patch({ oldText: 'x'.repeat(2001) }), FILE).code).toBe('bad-old-text');
    expect(checkStagedPatch(patch({ newText: '' }), FILE).code).toBe('bad-new-text');
    expect(checkStagedPatch(patch({ newText: 'x'.repeat(5001) }), FILE).code).toBe('bad-new-text');
  });

  it('denies a missing, multi-line, or oversized commit message', () => {
    expect(checkStagedPatch(patch({ message: '' }), FILE).code).toBe('bad-message');
    expect(checkStagedPatch(patch({ message: 'two\nlines' }), FILE).code).toBe('bad-message');
    expect(checkStagedPatch(patch({ message: 'x'.repeat(201) }), FILE).code).toBe('bad-message');
  });
});

describe('checkStagedPatch — applying cleanly', () => {
  it('denies when the file cannot be read', () => {
    expect(checkStagedPatch(patch(), null).code).toBe('file-unreadable');
  });

  it('denies when oldText is not in the file', () => {
    expect(checkStagedPatch(patch({ oldText: 'not present' }), FILE).code).toBe('old-text-not-found');
  });

  it('denies when oldText occurs more than once', () => {
    const twice = 'dup\ndup\n';
    expect(checkStagedPatch(patch({ oldText: 'dup' }), twice).code).toBe('old-text-ambiguous');
  });
});

describe('checkStagedPatch — size', () => {
  it('denies a patch over the diff-line cap', () => {
    const big = Array.from({ length: MAX_DIFF_LINES + 1 }, (_, i) => `l${i}`).join('\n');
    const result = checkStagedPatch(patch({ oldText: 'line two', newText: big }), FILE);
    expect(result.code).toBe('diff-too-large');
  });

  it('honours a caller-supplied cap', () => {
    const result = checkStagedPatch(
      patch({ oldText: 'line two', newText: 'a\nb\nc' }),
      FILE,
      { maxDiffLines: 2 },
    );
    expect(result.code).toBe('diff-too-large');
  });
});

describe('checkStagedPatch — test evidence for code', () => {
  it('denies a code patch with no evidence', () => {
    const result = checkStagedPatch(patch({ file: 'src/lib/jobs.ts' }), FILE);
    expect(result.code).toBe('missing-test-evidence');
  });

  it('denies evidence that belongs to another job', () => {
    const result = checkStagedPatch(patch({ file: 'src/lib/jobs.ts' }), FILE, {
      testEvidence: { jobId: 'job-someone-else', passed: true },
    });
    expect(result.code).toBe('missing-test-evidence');
  });

  it('denies evidence from a failing run', () => {
    const result = checkStagedPatch(patch({ file: 'src/lib/jobs.ts' }), FILE, {
      testEvidence: { jobId: 'job-dreamwork-example', passed: false },
    });
    expect(result.code).toBe('missing-test-evidence');
  });

  it('does not require evidence for a docs patch', () => {
    expect(checkStagedPatch(patch({ file: 'docs/EXAMPLE.md' }), FILE).ok).toBe(true);
  });

  it('isCodeFile classifies code and non-code files', () => {
    expect(isCodeFile('src/lib/jobs.ts')).toBe(true);
    expect(isCodeFile('mem20dreamz/engine.py')).toBe(true);
    expect(isCodeFile('docs/README.md')).toBe(false);
    expect(isCodeFile('data/seed.json')).toBe(false);
    expect(isCodeFile('Makefile')).toBe(false);
  });
});

describe('checkStagedPatch — evidence is bound to the exact patch', () => {
  const codePatch = () => patch({ file: 'src/lib/jobs.ts' });
  const SHA = 'a'.repeat(64);

  it('passes when the evidence names the same patch hash', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      patchSha256: SHA,
      testEvidence: { jobId: 'job-dreamwork-example', passed: true, patchSha256: SHA },
    });
    expect(result.ok).toBe(true);
  });

  it('denies evidence produced against a different patch', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      patchSha256: SHA,
      testEvidence: { jobId: 'job-dreamwork-example', passed: true, patchSha256: 'b'.repeat(64) },
    });
    expect(result.code).toBe('stale-test-evidence');
  });

  it('denies evidence that does not name a patch at all when a hash is required', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      patchSha256: SHA,
      testEvidence: { jobId: 'job-dreamwork-example', passed: true },
    });
    expect(result.code).toBe('stale-test-evidence');
  });

  it('denies evidence that predates the patch', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      stagedAt: 2_000,
      testEvidence: { jobId: 'job-dreamwork-example', passed: true, ranAt: 1_000 },
    });
    expect(result.code).toBe('stale-test-evidence');
  });

  it('accepts evidence produced after the patch was staged', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      stagedAt: 1_000,
      testEvidence: { jobId: 'job-dreamwork-example', passed: true, ranAt: 2_000 },
    });
    expect(result.ok).toBe(true);
  });

  it('does not require a hash when the caller cannot compute one', () => {
    const result = checkStagedPatch(codePatch(), FILE, {
      testEvidence: { jobId: 'job-dreamwork-example', passed: true },
    });
    expect(result.ok).toBe(true);
  });
});

import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  approvalMatches,
  findMatchingApproval,
  patchDigest,
  patchDigestInput,
  sha256Hex,
  type FingerprintedApproval,
} from './approvalFingerprint';
import type { StagedPatch } from './patchStaging';

const JOB = 'job-atlas-1';
const STAGE = 'upgrade';

function patchA(): StagedPatch {
  return {
    jobId: JOB,
    file: 'docs/series/cartoon/index.html',
    oldText: 'no episode has been produced yet',
    newText: 'Episode 1 is in production — 30 clips, 5 scenes',
    message: 'docs(cartoon): Episode 1 is in production',
  };
}

function patchB(): StagedPatch {
  return {
    ...patchA(),
    newText: 'Episode 1 is in production — 30 clips, 5 scenes, Nov 26',
  };
}

function approval(over: Partial<FingerprintedApproval> = {}): FingerprintedApproval {
  return {
    id: 'appr-abc',
    jobId: JOB,
    stage: STAGE,
    status: 'approved',
    decidedBy: 'reviewer',
    consumedAt: null,
    patchDigest: patchDigest(patchA()),
    ...over,
  };
}

describe('sha256Hex — it is really SHA-256', () => {
  const corpus = [
    '',
    'a',
    'abc',
    'hello',
    'The quick brown fox jumps over the lazy dog',
    'x'.repeat(55),
    'x'.repeat(56),
    'x'.repeat(63),
    'x'.repeat(64),
    'x'.repeat(65),
    'x'.repeat(1000),
    'unicode: ✓ 日本語 — emoji 🎉',
    'line\nbreaks\r\nand\ttabs',
  ];

  it.each(corpus)('agrees with node:crypto on %#', (text) => {
    const expected = createHash('sha256').update(text, 'utf8').digest('hex');
    expect(sha256Hex(text)).toBe(expected);
  });

  it('is 64 lowercase hex chars', () => {
    expect(sha256Hex('anything')).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('patchDigest — the semantic fields only', () => {
  it('is stable for the same patch', () => {
    expect(patchDigest(patchA())).toBe(patchDigest(patchA()));
  });

  it('ignores the commit message and stagedAt', () => {
    const a = patchA();
    const reworded = { ...a, message: 'a different message', stagedAt: '2026-12-06T00:00:00Z' };
    expect(patchDigest(reworded)).toBe(patchDigest(a));
  });

  it('changes when the file, oldText or newText changes', () => {
    const base = patchDigest(patchA());
    expect(patchDigest({ ...patchA(), file: 'other.md' })).not.toBe(base);
    expect(patchDigest({ ...patchA(), oldText: 'something else' })).not.toBe(base);
    expect(patchDigest(patchB())).not.toBe(base);
  });

  it('length-prefixes the fields, so boundaries cannot be moved', () => {
    // ("ab","c") and ("a","bc") must not collide.
    const one = patchDigest({ file: 'f', oldText: 'ab', newText: 'c' });
    const two = patchDigest({ file: 'f', oldText: 'a', newText: 'bc' });
    expect(one).not.toBe(two);
    expect(patchDigestInput({ file: 'f', oldText: 'ab', newText: 'c' })).toBe('1:f|2:ab|1:c');
  });
});

describe('approvalMatches — the correctness hole', () => {
  it('approve A, re-stage B for the same (jobId, stage) -> false', () => {
    const approved = approval(); // digest of A
    const verdict = approvalMatches(approved, patchB());
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe('approval_stale_patch');
      expect(verdict.reason).toContain('the patch changed after approval');
    }
  });

  it('an unchanged patch still matches', () => {
    expect(approvalMatches(approval(), patchA())).toEqual({ ok: true });
  });

  it('a whitespace-only re-stage is a different patch (and is refused)', () => {
    // The doc's stated risk: the digest is over the semantic fields, so a
    // whitespace change IS a change. Refusing it is correct — the Reviewer
    // read the other text — and the message names the digest so it is
    // obvious it is a different patch, not a bug.
    const whitespace = { ...patchA(), newText: `${patchA().newText} ` };
    const verdict = approvalMatches(approval(), whitespace);
    expect(verdict.ok).toBe(false);
  });

  it('an approval with no digest is refused, not accepted', () => {
    const legacy = approval({ patchDigest: undefined });
    const verdict = approvalMatches(legacy, patchA());
    expect(verdict.ok).toBe(false);
    if (!verdict.ok) {
      expect(verdict.code).toBe('approval_missing_digest');
      expect(verdict.reason).toContain('re-request the approval');
    }
  });
});

describe('findMatchingApproval — the push-path check', () => {
  it('returns the approval that covers the patch', () => {
    const result = findMatchingApproval([approval()], JOB, STAGE, patchA());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.approval.id).toBe('appr-abc');
  });

  it('refuses with approval_stale_patch when the patch changed', () => {
    const result = findMatchingApproval([approval()], JOB, STAGE, patchB());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.code).toBe('approval_stale_patch');
  });

  it('ignores consumed, expired, denied and non-reviewer approvals', () => {
    const variants: FingerprintedApproval[] = [
      approval({ id: 'consumed', consumedAt: 1 }),
      approval({ id: 'expired', expiredAt: 1 }),
      approval({ id: 'denied', status: 'denied' }),
      approval({ id: 'mechanical', decidedBy: 'mechanical-gate' }),
    ];
    const result = findMatchingApproval(variants, JOB, STAGE, patchA());
    expect(result.ok).toBe(false);
  });

  it('picks the live approval that matches when an older one does not', () => {
    const stale = approval({ id: 'stale', patchDigest: patchDigest(patchB()) });
    const good = approval({ id: 'good' });
    const result = findMatchingApproval([stale, good], JOB, STAGE, patchA());
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.approval.id).toBe('good');
  });

  it('refuses when there is no live approval at all', () => {
    const result = findMatchingApproval([], JOB, STAGE, patchA());
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.reason).toContain('no live Reviewer approval');
  });
});

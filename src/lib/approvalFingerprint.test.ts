import { describe, expect, it } from 'vitest';
import {
  canonicalPatchBytes,
  checkApprovalFingerprint,
  describeFingerprintRefusal,
  fingerprintPatch,
  shortDigest,
  type FingerprintedApproval,
  type PatchIdentity,
} from './approvalFingerprint';

const PATCH_A: PatchIdentity = {
  path: 'src/lib/runner-lib.ts',
  oldText: 'const MAX = 10;',
  newText: 'const MAX = 20;',
  message: 'raise the dispatch cap',
};

const PATCH_B: PatchIdentity = {
  path: 'src/lib/runner-lib.ts',
  oldText: 'const MAX = 10;',
  newText: 'const MAX = 200;',
  message: 'raise the dispatch cap',
};

const approvalFor = (digest: string, id = 'ap-1'): FingerprintedApproval => ({
  id,
  jobId: 'job-x',
  stage: 'upgrade',
  patchDigest: digest,
});

describe('approvalFingerprint — the substitution hole', () => {
  it('the same patch always fingerprints the same', async () => {
    const a1 = await fingerprintPatch(PATCH_A);
    const a2 = await fingerprintPatch({ ...PATCH_A });
    expect(a1.digest).toBe(a2.digest);
    expect(a1.digest).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  it('a different newText is a different patch', async () => {
    const a = await fingerprintPatch(PATCH_A);
    const b = await fingerprintPatch(PATCH_B);
    expect(a.digest).not.toBe(b.digest);
  });

  it('a different path is a different patch, even with identical text', async () => {
    const a = await fingerprintPatch(PATCH_A);
    const moved = await fingerprintPatch({ ...PATCH_A, path: 'src/lib/other.ts' });
    expect(a.digest).not.toBe(moved.digest);
  });

  it('a different oldText is a different patch', async () => {
    const a = await fingerprintPatch(PATCH_A);
    const rebased = await fingerprintPatch({ ...PATCH_A, oldText: 'const MAX = 11;' });
    expect(a.digest).not.toBe(rebased.digest);
  });

  it('a different message is a different patch', async () => {
    const a = await fingerprintPatch(PATCH_A);
    const relabelled = await fingerprintPatch({ ...PATCH_A, message: 'unrelated change' });
    expect(a.digest).not.toBe(relabelled.digest);
  });

  it('length prefixes stop a field boundary from being shifted', async () => {
    // Without length prefixes these two would encode to the same bytes.
    const one = await fingerprintPatch({
      path: 'ab',
      oldText: 'c',
      newText: '',
      message: '',
    });
    const two = await fingerprintPatch({
      path: 'a',
      oldText: 'bc',
      newText: '',
      message: '',
    });
    expect(one.digest).not.toBe(two.digest);
  });

  it('the canonical encoding is byte-length prefixed, not JSON', () => {
    const bytes = canonicalPatchBytes(PATCH_A);
    const text = new TextDecoder().decode(bytes);
    // The path is length-prefixed with its own byte count, then the value.
    const pathLen = new TextEncoder().encode(PATCH_A.path).length;
    expect(text.startsWith(`${pathLen}:${PATCH_A.path}`)).toBe(true);
    expect(bytes.length).toBeGreaterThan(0);
  });

  it('rejects a non-string field instead of hashing "undefined"', () => {
    expect(() =>
      canonicalPatchBytes({ ...PATCH_A, newText: undefined as unknown as string }),
    ).toThrow();
  });
});

describe('approvalFingerprint — the verdict', () => {
  it('accepts an approval granted for exactly this patch', async () => {
    const fp = await fingerprintPatch(PATCH_A);
    const v = checkApprovalFingerprint(approvalFor(fp.digest), fp);
    expect(v).toEqual({ ok: true, approvalId: 'ap-1' });
  });

  it('refuses patch B under patch A’s approval — the hole this closes', async () => {
    const approved = await fingerprintPatch(PATCH_A);
    const staged = await fingerprintPatch(PATCH_B);
    const v = checkApprovalFingerprint(approvalFor(approved.digest), staged);
    expect(v.ok).toBe(false);
    if (v.ok || v.code !== 'digest-mismatch') throw new Error('expected digest-mismatch');
    expect(v.approved).toBe(approved.digest);
    expect(v.presented).toBe(staged.digest);
  });

  it('refuses when there is no approval at all', async () => {
    const fp = await fingerprintPatch(PATCH_A);
    expect(checkApprovalFingerprint(null, fp)).toEqual({ ok: false, code: 'no-approval' });
    expect(checkApprovalFingerprint(undefined, fp)).toEqual({ ok: false, code: 'no-approval' });
  });

  it('names a pre-digest approval separately, so it can be re-asked not failed', async () => {
    const fp = await fingerprintPatch(PATCH_A);
    const legacy: FingerprintedApproval = {
      id: 'ap-old',
      jobId: 'job-x',
      stage: 'upgrade',
      patchDigest: '',
    };
    const v = checkApprovalFingerprint(legacy, fp);
    expect(v.ok).toBe(false);
    if (v.ok || v.code !== 'legacy-approval') throw new Error('expected legacy-approval');
    expect(v.approvalId).toBe('ap-old');
  });

  it('explains each refusal in a sentence a Reviewer can act on', async () => {
    const a = await fingerprintPatch(PATCH_A);
    const b = await fingerprintPatch(PATCH_B);
    const mismatch = checkApprovalFingerprint(approvalFor(a.digest), b);
    const text = describeFingerprintRefusal(mismatch);
    expect(text).toContain('ap-1');
    expect(text).toContain('changed after approval');

    expect(describeFingerprintRefusal({ ok: false, code: 'no-approval' })).toContain(
      'no live approval',
    );
    expect(
      describeFingerprintRefusal({ ok: false, code: 'legacy-approval', approvalId: 'ap-old' }),
    ).toContain('re-ask the Reviewer once');
  });

  it('shortDigest is stable and readable in a log line', async () => {
    const fp = await fingerprintPatch(PATCH_A);
    const short = shortDigest(fp);
    expect(short).toHaveLength(8);
    expect(short).toMatch(/^[0-9a-f]{8}$/);
    expect(fp.digest).toContain(short);
  });
});

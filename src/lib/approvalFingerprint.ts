/**
 * Approval fingerprint — bind an approval to the patch it approved.
 *
 * The defect this closes is a correctness hole, not a visibility one.
 *
 * `governance.ts` keys an approval on `(jobId, stage)`. `findLiveApproval`
 * returns the newest live approval for that pair, and `consumeApproval` marks
 * it used. Nothing in that key mentions *what was approved*. So this sequence
 * is legal today:
 *
 *   1. Agent stages patch A for `job-x` / `upgrade`.
 *   2. Reviewer reads A and approves it. Approval `ap-1` is live.
 *   3. Agent stages patch B for the same job and stage — different file,
 *      different content, possibly a different intent.
 *   4. The push step runs. `findLiveApproval('job-x','upgrade')` returns
 *      `ap-1`, which is live and unconsumed, so B is pushed under A's
 *      approval.
 *
 * The Reviewer approved one thing and a different thing shipped. The window
 * is not exotic: a re-stage after a failed apply, a retry after a dispatch
 * timeout, or two agents on the same job all produce it.
 *
 * The fix is to make the approval carry a digest of the patch it approved,
 * and to require the digest to match at push time. This module is the digest
 * and the comparison — deliberately pure, so the runner can call it at both
 * ends (approve, push) without either side owning the rule.
 *
 * What is hashed, and why:
 *   - the repo-relative path, so a patch cannot be re-pointed at another file;
 *   - `oldText`, so the approval is bound to the exact context it was read in;
 *   - `newText`, so the change itself is bound;
 *   - the message, so the commit intent is bound.
 *
 * Not hashed: the job id and stage. Those are already the approval's key, and
 * including them would make a digest that cannot be compared across a
 * re-keyed approval. The digest answers "is this the same patch", not "is this
 * the same job".
 *
 * The hash is SHA-256 over a length-prefixed encoding. Length prefixes matter:
 * without them, `("ab","c")` and `("a","bc")` hash identically, and a patch
 * could be split differently to collide. This is not a security boundary
 * against a hostile author (the author can compute any digest it likes) — it
 * is a guard against *accidental* substitution, which is the actual failure.
 */

/** The parts of a staged patch that an approval is bound to. */
export interface PatchIdentity {
  /** Repo-relative path, as it will be written. */
  path: string;
  /** The exact text the patch replaces. */
  oldText: string;
  /** The exact text the patch writes. */
  newText: string;
  /** The one-line commit message. */
  message: string;
}

/** A digest plus the fields it was computed over, for a readable mismatch. */
export interface PatchFingerprint {
  /** `sha256:<64 hex chars>`. */
  digest: string;
  /** Byte length of the canonical encoding, so a mismatch can be localised. */
  bytes: number;
}

/**
 * Canonical encoding: each field as `<byteLength>:<value>`, concatenated.
 * Deterministic across platforms because it is built from UTF-8 bytes, not
 * from a JSON serialisation whose key order or escaping could drift.
 */
export function canonicalPatchBytes(patch: PatchIdentity): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  for (const field of [patch.path, patch.oldText, patch.newText, patch.message]) {
    if (typeof field !== 'string') {
      throw new Error('every patch field must be a string');
    }
    const value = enc.encode(field);
    const prefix = enc.encode(`${value.length}:`);
    parts.push(prefix, value);
  }
  const total = parts.reduce((n, p) => n + p.length, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function toHex(buf: ArrayBuffer): string {
  return Array.from(new Uint8Array(buf))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

/**
 * SHA-256 of the canonical encoding. Async because WebCrypto is async; the
 * runner awaits it once per approve and once per push, which is nothing next
 * to a git operation.
 */
export async function fingerprintPatch(patch: PatchIdentity): Promise<PatchFingerprint> {
  const bytes = canonicalPatchBytes(patch);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return { digest: `sha256:${toHex(digest)}`, bytes: bytes.length };
}

/** The approval as it is stored, with the digest it was granted for. */
export interface FingerprintedApproval {
  id: string;
  jobId: string;
  stage: string;
  /** Digest of the patch the Reviewer actually read. */
  patchDigest: string;
  /** Absent on approvals written before this field existed. */
  decidedAt?: number;
}

export type FingerprintVerdict =
  | { ok: true; approvalId: string }
  | { ok: false; code: 'no-approval' }
  | { ok: false; code: 'legacy-approval'; approvalId: string }
  | { ok: false; code: 'digest-mismatch'; approvalId: string; approved: string; presented: string };

/**
 * Does this approval authorise this patch?
 *
 * Three outcomes, and the middle one is the important one. An approval with
 * no digest was granted before this rule existed. Treating it as valid would
 * leave the hole open for every approval already on disk; treating it as
 * invalid would strand every job mid-flight on deploy. So it is refused with
 * its own code, and the caller decides: the runner re-asks the Reviewer once
 * (`legacy-approval` is a re-ask, not a failure), and the push step refuses.
 * Naming it separately is what makes that choice possible.
 */
export function checkApprovalFingerprint(
  approval: FingerprintedApproval | null | undefined,
  presented: PatchFingerprint,
): FingerprintVerdict {
  if (!approval) return { ok: false, code: 'no-approval' };
  if (!approval.patchDigest) {
    return { ok: false, code: 'legacy-approval', approvalId: approval.id };
  }
  if (approval.patchDigest !== presented.digest) {
    return {
      ok: false,
      code: 'digest-mismatch',
      approvalId: approval.id,
      approved: approval.patchDigest,
      presented: presented.digest,
    };
  }
  return { ok: true, approvalId: approval.id };
}

/**
 * The message a re-ask carries. It names the approval that no longer applies
 * and the digest that replaced it, so the Reviewer can see *why* it is being
 * asked again rather than reading it as a duplicate.
 */
export function describeFingerprintRefusal(verdict: FingerprintVerdict): string {
  if (verdict.ok) return `approval ${verdict.approvalId} applies to this patch`;
  switch (verdict.code) {
    case 'no-approval':
      return 'no live approval for this job and stage';
    case 'legacy-approval':
      return `approval ${verdict.approvalId} predates patch digests — re-ask the Reviewer once`;
    case 'digest-mismatch':
      return (
        `approval ${verdict.approvalId} was granted for ${verdict.approved.slice(0, 19)}… ` +
        `but the staged patch is ${verdict.presented.slice(0, 19)}… — the patch changed after approval`
      );
  }
}

/**
 * A short, stable label for logs and commit trailers. Eight hex chars is
 * enough to tell two patches apart in a log line and short enough to read.
 */
export function shortDigest(fp: PatchFingerprint): string {
  return fp.digest.replace(/^sha256:/, '').slice(0, 8);
}

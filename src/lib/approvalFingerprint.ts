/**
 * Approval fingerprint — an approval is bound to the patch it approved.
 *
 * `docs/PUSH_PATH.md` says the push script re-checks "the approval on disk,
 * the branch, and the diff". It does NOT check that the diff is the one the
 * Reviewer read. Between approval and push, `stage_patch` can be called again
 * — a retry, a second attempt, a stale dispatch — and the approval still
 * matches, because it is keyed on `(jobId, stage)`, not on content. The
 * Reviewer approved patch A; the push applies patch B; the record says the
 * Reviewer approved it. That is a correctness hole, not a visibility one, and
 * it is the only entry in batch 6 that closes one.
 *
 * The fix: bind the approval to a digest of the patch's semantic fields.
 * `approval.patchDigest` is written when the Reviewer approves. A push whose
 * patch digest differs is refused with `approval_stale_patch` — a mechanical
 * refusal, so the Reviewer is not re-asked for a patch they never saw.
 *
 * Design constraints, deliberately:
 *  - The digest is over `file` + `oldText` + `newText` only. `message` and
 *    `stagedAt` are not part of the change: a re-worded commit message must
 *    not invalidate a valid approval, and a re-stage that only touches the
 *    timestamp is the same patch.
 *  - The fields are length-prefixed before hashing, so no two different
 *    patches can produce the same input by moving a boundary
 *    (`("ab","c")` and `("a","bc")` must not collide).
 *  - It is synchronous and dependency-free: a small SHA-256 implementation
 *    rather than `node:crypto`, because the in-tab runner bundles this module
 *    and must not reach for a Node built-in. The implementation is checked
 *    against `node:crypto` in the test, so "it is really SHA-256" is a
 *    checked claim.
 */

import type { StagedPatch } from './patchStaging';

/** The fields that make a patch the patch the Reviewer read. */
export interface PatchIdentity {
  file: string;
  oldText: string;
  newText: string;
}

/** The minimum of an approval record this module reads. */
export interface FingerprintedApproval {
  id: string;
  jobId: string;
  stage: string;
  status: string;
  decidedBy?: string;
  consumedAt?: number | null;
  expiredAt?: number | null;
  /**
   * The digest of the patch the Reviewer approved. Absent on approvals
   * created before this field existed — see `approvalMatches` for how those
   * are treated.
   */
  patchDigest?: string;
}

/** Why a push was refused on fingerprint grounds. */
export type FingerprintRefusal = 'approval_stale_patch' | 'approval_missing_digest';

export type FingerprintVerdict =
  | { ok: true }
  | { ok: false; code: FingerprintRefusal; reason: string };

/* ---------------------------------------------------------------------------
 * SHA-256, synchronous, no Node built-ins.
 *
 * A compact FIPS 180-4 implementation. It is here rather than imported so the
 * module bundles for the in-tab runner; `approvalFingerprint.test.ts` asserts
 * it agrees with `node:crypto` on a corpus, so it is not a bespoke hash in
 * any sense that matters.
 * ------------------------------------------------------------------------- */

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x: number, n: number): number {
  return (x >>> n) | (x << (32 - n));
}

/** UTF-8 bytes of a string, without `TextEncoder` (which is fine, but this
 * keeps the module usable in any JS runtime the runner might bundle for). */
function utf8Bytes(text: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < text.length; i += 1) {
    let cp = text.charCodeAt(i);
    if (cp >= 0xd800 && cp <= 0xdbff && i + 1 < text.length) {
      const next = text.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cp = 0x10000 + ((cp - 0xd800) << 10) + (next - 0xdc00);
        i += 1;
      }
    }
    if (cp < 0x80) out.push(cp);
    else if (cp < 0x800) out.push(0xc0 | (cp >> 6), 0x80 | (cp & 0x3f));
    else if (cp < 0x10000) out.push(0xe0 | (cp >> 12), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
    else
      out.push(
        0xf0 | (cp >> 18),
        0x80 | ((cp >> 12) & 0x3f),
        0x80 | ((cp >> 6) & 0x3f),
        0x80 | (cp & 0x3f),
      );
  }
  return Uint8Array.from(out);
}

/** SHA-256 of a string, as lowercase hex. */
export function sha256Hex(text: string): string {
  const bytes = utf8Bytes(text);
  const bitLen = bytes.length * 8;
  // Pad: 0x80, zeros, then the 64-bit big-endian length.
  const padded = new Uint8Array(((bytes.length + 9 + 63) >> 6) << 6);
  padded.set(bytes);
  padded[bytes.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000));
  view.setUint32(padded.length - 4, bitLen >>> 0);

  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const t1 = (hh + S1 + ch + K[i] + w[i]) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const t2 = (S0 + maj) >>> 0;
      hh = g;
      g = f;
      f = e;
      e = (d + t1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  return [...h].map((x) => x.toString(16).padStart(8, '0')).join('');
}

/* ---------------------------------------------------------------------------
 * The digest
 * ------------------------------------------------------------------------- */

/**
 * The canonical string a patch digest is computed over.
 *
 * Length-prefixed, so the encoding is unambiguous: `("ab","c")` and
 * `("a","bc")` produce different inputs. Exported so a test (or a future
 * Python port) can assert the exact bytes rather than only the hash.
 */
export function patchDigestInput(patch: PatchIdentity): string {
  const parts = [patch.file ?? '', patch.oldText ?? '', patch.newText ?? ''];
  return parts.map((p) => `${p.length}:${p}`).join('|');
}

/**
 * `sha256` of `file` + `oldText` + `newText`.
 *
 * The semantic fields only: a re-worded commit message or a new `stagedAt`
 * is the same patch, and must not invalidate an approval.
 */
export function patchDigest(patch: StagedPatch | PatchIdentity): string {
  return sha256Hex(patchDigestInput(patch));
}

/**
 * Does this approval cover this patch?
 *
 * A live approval with no `patchDigest` (created before this field existed)
 * is refused as `approval_missing_digest` rather than accepted: the whole
 * point is that an approval must name the patch it approved, and an approval
 * that cannot is exactly the hole this module closes. The refusal is
 * mechanical and the message says what to do — re-request the approval, which
 * writes the digest.
 */
export function approvalMatches(
  approval: FingerprintedApproval,
  patch: StagedPatch | PatchIdentity,
): FingerprintVerdict {
  if (!approval.patchDigest) {
    return {
      ok: false,
      code: 'approval_missing_digest',
      reason: `approval ${approval.id} carries no patch digest — it cannot be shown to cover this patch; re-request the approval`,
    };
  }
  const actual = patchDigest(patch);
  if (approval.patchDigest !== actual) {
    return {
      ok: false,
      code: 'approval_stale_patch',
      reason: `approval ${approval.id} approved patch ${approval.patchDigest.slice(0, 12)}, but the staged patch is ${actual.slice(0, 12)} — the patch changed after approval`,
    };
  }
  return { ok: true };
}

/**
 * The push-path check: a live approval for `(jobId, stage)` that also covers
 * this exact patch. Returns the approval when it does, or the refusal.
 *
 * This is the function the runner calls before dispatching the push stage,
 * alongside `preflightPush`. `preflightPush` answers "is there a live
 * approval"; this answers "is it the right one".
 */
export function findMatchingApproval(
  approvals: readonly FingerprintedApproval[],
  jobId: string,
  stage: string,
  patch: StagedPatch | PatchIdentity,
): { ok: true; approval: FingerprintedApproval } | { ok: false; code: FingerprintRefusal; reason: string } {
  const live = approvals.filter(
    (a) =>
      a.jobId === jobId &&
      a.stage === stage &&
      a.status === 'approved' &&
      a.decidedBy === 'reviewer' &&
      a.consumedAt === null &&
      !a.expiredAt,
  );
  if (live.length === 0) {
    return {
      ok: false,
      code: 'approval_stale_patch',
      reason: `no live Reviewer approval for ${jobId} on "${stage}"`,
    };
  }
  // Any live approval that covers the patch is enough; if none does, report
  // the first one's mismatch so the message names a real digest.
  for (const approval of live) {
    const verdict = approvalMatches(approval, patch);
    if (verdict.ok) return { ok: true, approval };
  }
  const first = approvalMatches(live[0], patch);
  return first.ok
    ? { ok: true, approval: live[0] }
    : { ok: false, code: first.code, reason: first.reason };
}

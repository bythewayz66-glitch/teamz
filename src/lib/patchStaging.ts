/**
 * Patch staging verifier — the mechanical gate at the implement boundary.
 *
 * Dreamz invented this as her 142nd dream and it was never built. It is the
 * missing primitive behind the implement wall: 448 implement runs, 11 ok
 * (2.5%), no patch staged since Nov 26, 2026. The implement stage was
 * allowed to "succeed" on a chat reply alone, so a job could walk past
 * implement having delivered nothing, and the failure only surfaced later
 * at the push stage where there was no patch to push.
 *
 * This module makes the rule checkable instead of aspirational: a stage
 * that claims to have implemented something must have a staged patch on
 * disk, and that patch must be well-formed, inside the repo, small, and
 * actually applicable to the file it names. If it is not, the stage fails
 * with a reason that tells the agent exactly what to fix — it does not
 * advance on a promise.
 *
 * Design constraints, deliberately:
 *  - Pure and DOM-free, and it imports nothing from `node:fs`. The caller
 *    injects `readPatch` / `readRepoFile`, so the same gate runs in the
 *    server runner (real filesystem) and in tests (in-memory maps) and
 *    still bundles for the in-tab runner.
 *  - It never writes. Staging is `stage_patch`'s job; applying is the
 *    governed push script's job. This only decides whether what was
 *    staged is real.
 *  - It treats the patch file as untrusted input, exactly like the push
 *    script does, because it is written by an agent.
 *
 * The limits mirror `scripts/agent-endpoint/agent.mjs` (stage_patch) and
 * `docs/PUSH_PATH.md` (one file, <= 50 changed lines counted as
 * added + removed like `git diff --numstat`, no deletions, no blocked
 * paths) so the gate cannot pass something the push path would refuse.
 */

import {
  BLOCKED_FILES,
  BLOCKED_PREFIXES,
  BLOCKED_SEGMENTS,
  BLOCKED_SUFFIXES,
  isPathBlocked,
} from './blockedPathGuard';

/** The patch JSON `stage_patch` writes to `<patchDir>/<jobId>.json`. */
export interface StagedPatch {
  jobId: string;
  file: string;
  oldText: string;
  newText: string;
  message: string;
  stagedAt?: string;
}

export interface PatchLimits {
  /** Max chars in `oldText` (agent.mjs MAX_OLD_TEXT_CHARS). */
  maxOldTextChars: number;
  /** Max chars in `newText` (agent.mjs MAX_NEW_TEXT_CHARS). */
  maxNewTextChars: number;
  /** Max chars in the one-line commit message (agent.mjs MAX_MESSAGE_CHARS). */
  maxMessageChars: number;
  /**
   * Max lines a single patch may change, counted as added + removed the
   * way `git diff --numstat` counts them (PUSH_PATH.md: <= 50).
   */
  maxChangedLines: number;
}

export const DEFAULT_PATCH_LIMITS: PatchLimits = {
  maxOldTextChars: 2000,
  maxNewTextChars: 5000,
  maxMessageChars: 200,
  maxChangedLines: 50,
};

/**
 * Paths a staged patch may never touch — same list as stage_patch.
 *
 * These are re-exports of the single source in `blockedPathGuard.ts`, kept
 * under their old names so existing callers and tests do not change. They
 * are not a second table: editing them here is impossible, and the guard's
 * own test asserts the generated JSON and both non-TS consumers agree.
 */
export const PATCH_BLOCKED_PREFIXES: readonly string[] = BLOCKED_PREFIXES;
export const PATCH_BLOCKED_NAMES: readonly string[] = BLOCKED_FILES;
export const PATCH_BLOCKED_SEGMENTS: readonly string[] = BLOCKED_SEGMENTS;
export const PATCH_BLOCKED_SUFFIXES: readonly string[] = BLOCKED_SUFFIXES;

/** Why a patch was refused. Stable codes so callers can branch on them. */
export type PatchRejectionCode =
  | 'missing'
  | 'unreadable'
  | 'malformed'
  | 'wrong-job'
  | 'bad-path'
  | 'blocked-path'
  | 'empty-old'
  | 'empty-new'
  | 'too-large'
  | 'bad-message'
  | 'too-many-lines'
  | 'deletes-file'
  | 'old-text-not-found'
  | 'old-text-ambiguous';

export type PatchVerdict =
  | { ok: true; patch: StagedPatch; changedLines: number }
  | { ok: false; code: PatchRejectionCode; reason: string };

const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;

/**
 * Is this repo-relative path one the push path refuses? Delegates to the
 * single source in `blockedPathGuard.ts` — blocked prefixes, blocked file
 * names at any depth, any blocked path segment, and blocked suffixes. A
 * path that escapes the repo (`..`, absolute, backslash, empty segment) is
 * also refused: it is not a repo path at all.
 */
export function isBlockedPath(rel: string): boolean {
  return isPathBlocked(rel);
}

/** Count non-overlapping occurrences of `needle` in `haystack`. */
export function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at === -1) return count;
    count += 1;
    from = at + needle.length;
  }
}

/**
 * Length of the longest common subsequence of two line arrays.
 * Rolling-row DP: O(n*m) time, O(m) space. Patches are capped at 50
 * lines and 5000 chars, so this is trivially cheap.
 */
function lcsLength(a: readonly string[], b: readonly string[]): number {
  const m = b.length;
  let prev = new Array<number>(m + 1).fill(0);
  let cur = new Array<number>(m + 1).fill(0);
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= m; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    const swap = prev;
    prev = cur;
    cur = swap;
    cur.fill(0);
  }
  return prev[m];
}

/**
 * Lines a patch changes, counted the way `git diff --numstat` counts them:
 * **added + removed**, not the size of the larger block.
 *
 * This matters because the governed push script (`scripts/push-mem20.py`)
 * refuses a patch whose `added_n + removed_n` exceeds its 50-line cap. A
 * gate that counted only the larger block would pass a patch that replaces
 * two unrelated 30-line blocks (30 added + 30 removed = 60) and the push
 * stage would then refuse it — the exact "gate advances, push rejects"
 * mismatch this module exists to prevent. Counting the minimal line diff
 * (via LCS) matches git: unchanged lines shared by both blocks are not
 * counted, so a one-line edit inside a 30-line block still counts as 2.
 */
export function changedLineCount(oldText: string, newText: string): number {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const common = lcsLength(a, b);
  return a.length + b.length - 2 * common;
}

/**
 * Validate the SHAPE of a patch object — everything that can be decided
 * without reading the repo file. Pure: no I/O. Returns the typed patch on
 * success so callers never re-parse.
 */
export function validatePatchShape(
  raw: unknown,
  expectedJobId: string,
  limits: PatchLimits = DEFAULT_PATCH_LIMITS,
): PatchVerdict {
  if (raw === null || typeof raw !== 'object') {
    return { ok: false, code: 'malformed', reason: 'patch is not a JSON object' };
  }
  const p = raw as Record<string, unknown>;
  const { jobId, file, oldText, newText, message } = p;

  if (typeof jobId !== 'string' || !JOB_ID_RE.test(jobId)) {
    return { ok: false, code: 'malformed', reason: 'patch has no valid jobId' };
  }
  if (jobId !== expectedJobId) {
    return {
      ok: false,
      code: 'wrong-job',
      reason: `patch is for job "${jobId}", not "${expectedJobId}"`,
    };
  }
  if (typeof file !== 'string' || !file) {
    return { ok: false, code: 'bad-path', reason: 'patch has no file path' };
  }
  if (isBlockedPath(file)) {
    return {
      ok: false,
      code: 'blocked-path',
      reason: `${file} is blocked — workflow files, requirements.txt, secrets, and paths outside the repo are never pushed`,
    };
  }
  if (typeof oldText !== 'string' || !oldText) {
    return { ok: false, code: 'empty-old', reason: 'patch has no oldText' };
  }
  if (typeof newText !== 'string' || !newText) {
    return { ok: false, code: 'empty-new', reason: 'patch has no newText' };
  }
  if (oldText.length > limits.maxOldTextChars) {
    return {
      ok: false,
      code: 'too-large',
      reason: `oldText is ${oldText.length} chars (max ${limits.maxOldTextChars})`,
    };
  }
  if (newText.length > limits.maxNewTextChars) {
    return {
      ok: false,
      code: 'too-large',
      reason: `newText is ${newText.length} chars (max ${limits.maxNewTextChars})`,
    };
  }
  if (
    typeof message !== 'string' ||
    !message.trim() ||
    message.trim().length > limits.maxMessageChars ||
    message.includes('\n')
  ) {
    return {
      ok: false,
      code: 'bad-message',
      reason: `message must be one line, 1–${limits.maxMessageChars} chars`,
    };
  }
  if (oldText === newText) {
    return { ok: false, code: 'malformed', reason: 'oldText and newText are identical — nothing changes' };
  }
  const lines = changedLineCount(oldText, newText);
  if (lines > limits.maxChangedLines) {
    return {
      ok: false,
      code: 'too-many-lines',
      reason: `patch changes ${lines} lines, added + removed (max ${limits.maxChangedLines}) — split it`,
    };
  }
  if (newText.trim() === '') {
    return {
      ok: false,
      code: 'deletes-file',
      reason: 'newText is empty — this path never deletes a file',
    };
  }
  return {
    ok: true,
    patch: {
      jobId,
      file,
      oldText,
      newText,
      message: message.trim(),
      stagedAt: typeof p.stagedAt === 'string' ? p.stagedAt : undefined,
    },
    changedLines: lines,
  };
}

export interface VerifyStagedPatchOptions {
  jobId: string;
  /** Directory `stage_patch` writes to (PATCH_DIR on the server). */
  patchDir: string;
  /** Read `<patchDir>/<jobId>.json`; return null when it does not exist. */
  readPatch: (path: string) => string | null;
  /** Read a repo file by repo-relative path; return null when absent. */
  readRepoFile: (rel: string) => string | null;
  limits?: PatchLimits;
}

/**
 * The full check: is there a staged patch for this job, is it well-formed,
 * and does it actually apply to the file it names? This is the gate the
 * implement stage must pass. Pure apart from the two injected readers.
 */
export function verifyStagedPatch(opts: VerifyStagedPatchOptions): PatchVerdict {
  const limits = opts.limits ?? DEFAULT_PATCH_LIMITS;
  const path = `${opts.patchDir.replace(/\/+$/, '')}/${opts.jobId}.json`;
  const raw = opts.readPatch(path);
  if (raw === null) {
    return {
      ok: false,
      code: 'missing',
      reason: `no patch staged for ${opts.jobId} — the implement stage delivered nothing`,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, code: 'unreadable', reason: `staged patch ${path} is not valid JSON` };
  }
  const shape = validatePatchShape(parsed, opts.jobId, limits);
  if (!shape.ok) return shape;

  const target = opts.readRepoFile(shape.patch.file);
  if (target === null) {
    return {
      ok: false,
      code: 'bad-path',
      reason: `patch names ${shape.patch.file}, which does not exist in the repo`,
    };
  }
  const occurrences = countOccurrences(target, shape.patch.oldText);
  if (occurrences === 0) {
    return {
      ok: false,
      code: 'old-text-not-found',
      reason: `oldText does not occur in ${shape.patch.file} — re-read the file and copy the exact text`,
    };
  }
  if (occurrences > 1) {
    return {
      ok: false,
      code: 'old-text-ambiguous',
      reason: `oldText occurs ${occurrences} times in ${shape.patch.file} — it must occur exactly once`,
    };
  }
  return shape;
}

/** The exact token an agent replies with when it verified nothing needs changing. */
export const NO_CHANGE_TOKEN = 'NO-CHANGE';

/** Does the reply declare NO-CHANGE? Matched as a standalone token, any case. */
export function declaresNoChange(reply: string): boolean {
  return new RegExp(`(^|[^A-Za-z0-9-])${NO_CHANGE_TOKEN}([^A-Za-z0-9-]|$)`, 'i').test(reply);
}

export type ImplementGateResult =
  | { advance: true; reason: string; patch: StagedPatch | null }
  | { advance: false; code: PatchRejectionCode | 'no-deliverable'; reason: string };

export interface ImplementGateOptions {
  jobId: string;
  /** The implement stage's agent reply. */
  reply: string;
  /** Verify a staged patch exists and applies. */
  verify: () => PatchVerdict;
}

/**
 * The implement gate. Decides whether a completed implement run may advance
 * to the next stage.
 *
 * Rules, in order:
 *  1. A valid staged patch always advances — the work is real and on disk.
 *  2. NO-CHANGE advances ONLY when nothing is staged, i.e. the agent
 *     verified there is genuinely nothing to change. A NO-CHANGE with a
 *     broken patch staged is a contradiction and fails.
 *  3. Anything else fails with a reason that tells the agent to stage a
 *     patch. The caller records the run as failed; the existing retry /
 *     send-back-to-Dreamz logic takes it from there.
 */
export function evaluateImplementGate(opts: ImplementGateOptions): ImplementGateResult {
  const verdict = opts.verify();
  if (verdict.ok) {
    return {
      advance: true,
      reason: `staged patch verified: ${verdict.patch.file} (${verdict.changedLines} line(s))`,
      patch: verdict.patch,
    };
  }
  if (verdict.code === 'missing' && declaresNoChange(opts.reply)) {
    return {
      advance: true,
      reason: 'NO-CHANGE declared and nothing staged — verified nothing to change',
      patch: null,
    };
  }
  if (verdict.code === 'missing') {
    return {
      advance: false,
      code: 'no-deliverable',
      reason:
        'implement produced no staged patch — a chat reply is not a deliverable. ' +
        'Stage the change with stage_patch (file, old text, new text, why), or reply NO-CHANGE only if you verified there is genuinely nothing to change.',
    };
  }
  return { advance: false, code: verdict.code, reason: verdict.reason };
}

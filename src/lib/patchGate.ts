/**
 * The mechanical patch gate — the check that runs BEFORE the Reviewer.
 *
 * `Teamily.md` §6 documents this gate as part of the runner ("Mechanical gate
 * runs before the Reviewer: for the push (`upgrade`) stage it checks the
 * staged patch exists in `PATCH_DIR`, is well-formed, applies cleanly
 * (`oldText` exactly once, ≤ 50 lines, no blocked path); a code patch needs
 * test evidence from a `run-patch-tests.py` run. Mechanical denials are
 * recorded with `decidedBy: 'mechanical-gate'` and never reach the
 * Reviewer."). The behaviour was documented but the code was not in the repo,
 * so every malformed or unverifiable patch still cost a Reviewer dispatch —
 * and the Reviewer is the single most contended resource in the loop (5
 * judgments per reviewer per rolling hour).
 *
 * This module is that gate, as a pure, DOM-free function so both runners
 * (the in-tab one and the jnet1 service) can call it and so it is testable
 * without a repo, a network, or a model.
 *
 * It is deliberately a *mechanical* gate: it never judges whether a change is
 * a good idea. It only proves the patch is well-formed, applies cleanly, is
 * small, touches no blocked path, and — for code — carries test evidence.
 * Anything it cannot prove is a denial with a reason the agent can act on;
 * anything it can prove still goes to the Reviewer, which remains the sole
 * decision-maker for the change itself.
 *
 * The limits mirror the two places that already enforce them on the live
 * path, so the gate can never be looser than the code that actually pushes:
 *  - `scripts/agent-endpoint/agent.mjs` (`runStagePatch`, the staging side)
 *  - `scripts/push-mem20.py` (`validate_patch` / `push_one`, the push side)
 */

/** A staged patch, exactly as `stage_patch` writes it to `PATCH_DIR`. */
export interface StagedPatch {
  jobId: string;
  file: string;
  oldText: string;
  newText: string;
  message: string;
  stagedAt?: string;
}

/** Test evidence for a code patch — one `run-patch-tests.py` run. */
export interface PatchTestEvidence {
  /** The job the evidence belongs to; evidence for another job never counts. */
  jobId: string;
  /** True only when the test run actually passed. */
  passed: boolean;
  /** Optional one-line summary for the record (counts, command). */
  summary?: string;
  /**
   * SHA-256 of the exact patch file the tests were run against. When the
   * caller supplies the current patch's hash (see `PatchGateOptions`), a
   * mismatch means the evidence belongs to a DIFFERENT patch — a passing
   * run for an earlier patch must never let a later, broken one through.
   */
  patchSha256?: string;
  /** Epoch ms the test run finished; must not predate the patch it covers. */
  ranAt?: number;
}

export interface PatchGateOptions {
  /**
   * Test evidence for this patch, when one exists. A code patch with no
   * passing evidence for its own job is denied; a docs-only patch needs none.
   */
  testEvidence?: PatchTestEvidence | null;
  /**
   * SHA-256 of the patch file being gated. When set, evidence must carry the
   * same hash — evidence from an earlier patch is refused as stale.
   */
  patchSha256?: string;
  /**
   * Epoch ms the patch was staged. When set, evidence must have been produced
   * at or after it — a test run from before the patch cannot vouch for it.
   */
  stagedAt?: number;
  /** Diff-line cap. Defaults to 50, the same cap `push-mem20.py` enforces. */
  maxDiffLines?: number;
}

export type PatchGateCode =
  | 'ok'
  | 'not-an-object'
  | 'bad-job-id'
  | 'bad-file'
  | 'blocked-path'
  | 'bad-old-text'
  | 'bad-new-text'
  | 'bad-message'
  | 'file-unreadable'
  | 'old-text-not-found'
  | 'old-text-ambiguous'
  | 'diff-too-large'
  | 'missing-test-evidence'
  | 'stale-test-evidence';

export interface PatchGateResult {
  ok: boolean;
  code: PatchGateCode;
  /** One line, safe to record on the approval and show the agent. */
  reason: string;
}

/** Same shape the staging endpoint and the push script both accept. */
const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;

/** Mirrors `PATCH_BLOCKED_*` in `scripts/agent-endpoint/agent.mjs`. */
const BLOCKED_PREFIXES = ['.github/', '.git/'];
const BLOCKED_NAMES = new Set(['requirements.txt']);
const BLOCKED_SEGMENTS = new Set(['secrets', '.git']);
const BLOCKED_SUFFIXES = ['.env'];

/** Mirrors `MAX_OLD_TEXT_CHARS` / `MAX_NEW_TEXT_CHARS` / `MAX_MESSAGE_CHARS`. */
export const MAX_OLD_TEXT_CHARS = 2000;
export const MAX_NEW_TEXT_CHARS = 5000;
export const MAX_MESSAGE_CHARS = 200;

/** Mirrors `MAX_DIFF_LINES` in `scripts/push-mem20.py`. */
export const MAX_DIFF_LINES = 50;

/**
 * Extensions treated as code, so a change to one needs test evidence. Docs,
 * data, and config are not code: a docs fix is verified by reading the file,
 * not by a test run.
 */
const CODE_EXTENSIONS = new Set([
  '.py',
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.rs',
  '.go',
  '.java',
  '.kt',
  '.c',
  '.h',
  '.cc',
  '.cpp',
  '.hpp',
  '.cs',
  '.rb',
  '.php',
  '.swift',
  '.scala',
  '.sh',
  '.bash',
]);

/** Is this repo-relative path a code file (and so in need of test evidence)? */
export function isCodeFile(file: string): boolean {
  const lower = file.toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot < 0) return false;
  return CODE_EXTENSIONS.has(lower.slice(dot));
}

/**
 * Is this repo-relative path blocked from the governed push path? Blocked
 * paths are the ones the staging endpoint and the push script both refuse:
 * workflow files, git internals, `requirements.txt` (Jesse decides that one),
 * anything under `secrets/`, and `*.env`.
 */
export function isBlockedPath(file: string): boolean {
  const rel = file.replace(/\\/g, '/');
  if (BLOCKED_PREFIXES.some((p) => rel.startsWith(p))) return true;
  const segments = rel.split('/');
  if (segments.some((s) => BLOCKED_SEGMENTS.has(s))) return true;
  const name = segments[segments.length - 1] ?? '';
  if (BLOCKED_NAMES.has(name)) return true;
  return BLOCKED_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

/** Count occurrences of `needle` in `haystack` without regex escaping traps. */
function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function deny(code: PatchGateCode, reason: string): PatchGateResult {
  return { ok: false, code, reason };
}

/**
 * Check one staged patch against the mechanical rules.
 *
 * `fileContents` is the current text of the patch's target file, read from the
 * repo at gate time — `null` when the file could not be read (missing, or the
 * path escaped the repo). The gate never reads the filesystem itself: the
 * caller owns the repo, so the check stays pure and testable.
 *
 * Returns `{ok: true}` only when every rule passes. Every failure carries a
 * `code` and a one-line `reason` written for the agent that staged the patch,
 * so a denial is actionable rather than a dead end.
 */
export function checkStagedPatch(
  patch: unknown,
  fileContents: string | null,
  options: PatchGateOptions = {},
): PatchGateResult {
  const maxDiffLines = options.maxDiffLines ?? MAX_DIFF_LINES;

  if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
    return deny('not-an-object', 'staged patch is not a JSON object');
  }
  const p = patch as Partial<StagedPatch>;

  if (typeof p.jobId !== 'string' || !JOB_ID_RE.test(p.jobId)) {
    return deny('bad-job-id', `jobId ${JSON.stringify(p.jobId)} is not a valid "job-..." id`);
  }

  if (typeof p.file !== 'string' || !p.file.trim()) {
    return deny('bad-file', 'patch has no file path');
  }
  const file = p.file.trim();
  if (file.startsWith('/') || file.includes('..') || /^[a-zA-Z]:/.test(file)) {
    return deny('bad-file', `file ${JSON.stringify(file)} must be a relative path inside the repo`);
  }
  if (isBlockedPath(file)) {
    return deny(
      'blocked-path',
      `${file} is blocked — workflow files, requirements.txt, and secrets are never pushed by this path`,
    );
  }

  if (typeof p.oldText !== 'string' || !p.oldText || p.oldText.length > MAX_OLD_TEXT_CHARS) {
    return deny('bad-old-text', `oldText must be 1–${MAX_OLD_TEXT_CHARS} chars`);
  }
  if (typeof p.newText !== 'string' || !p.newText || p.newText.length > MAX_NEW_TEXT_CHARS) {
    return deny('bad-new-text', `newText must be 1–${MAX_NEW_TEXT_CHARS} chars`);
  }
  if (
    typeof p.message !== 'string' ||
    !p.message.trim() ||
    p.message.trim().length > MAX_MESSAGE_CHARS ||
    /\n/.test(p.message)
  ) {
    return deny('bad-message', `message must be one line, 1–${MAX_MESSAGE_CHARS} chars`);
  }

  if (fileContents === null) {
    return deny('file-unreadable', `cannot read ${file} — no such file in the repo`);
  }

  const occurrences = countOccurrences(fileContents, p.oldText);
  if (occurrences === 0) {
    return deny('old-text-not-found', `oldText does not occur in ${file} — re-read the file and copy the exact text`);
  }
  if (occurrences > 1) {
    return deny(
      'old-text-ambiguous',
      `oldText occurs ${occurrences} times in ${file} — it must occur exactly once`,
    );
  }

  const removed = p.oldText.split('\n').length;
  const added = p.newText.split('\n').length;
  if (removed + added > maxDiffLines) {
    return deny(
      'diff-too-large',
      `patch changes ${removed + added} lines, cap is ${maxDiffLines} — split it into smaller patches`,
    );
  }

  if (isCodeFile(file)) {
    const evidence = options.testEvidence;
    if (!evidence || evidence.jobId !== p.jobId || !evidence.passed) {
      return deny(
        'missing-test-evidence',
        `code patch to ${file} needs a passing run-patch-tests.py run for ${p.jobId} — none recorded`,
      );
    }
    // Evidence must be for THIS patch, not an earlier one that happened to
    // pass. Only enforced when the caller knows the patch's hash / stage time,
    // so a caller that cannot compute them is never silently loosened.
    if (options.patchSha256 && evidence.patchSha256 && evidence.patchSha256 !== options.patchSha256) {
      return deny(
        'stale-test-evidence',
        `test evidence for ${p.jobId} was produced against a different patch — re-run run-patch-tests.py on this one`,
      );
    }
    if (options.patchSha256 && !evidence.patchSha256) {
      return deny(
        'stale-test-evidence',
        `test evidence for ${p.jobId} does not name the patch it covers — re-run run-patch-tests.py on this one`,
      );
    }
    if (options.stagedAt && typeof evidence.ranAt === 'number' && evidence.ranAt < options.stagedAt) {
      return deny(
        'stale-test-evidence',
        `test evidence for ${p.jobId} predates the patch — re-run run-patch-tests.py after staging`,
      );
    }
  }

  return { ok: true, code: 'ok', reason: `patch to ${file} passed the mechanical gate` };
}

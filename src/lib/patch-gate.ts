/**
 * Patch gate — the mechanical check the implement stage was missing.
 *
 * The implement stage is the one stage whose whole job is to produce a
 * change: the agent calls `stage_patch`, which writes ONE patch JSON under
 * PATCH_DIR, and the governed push step applies it only after Reviewer
 * approval. Until now nothing in the runner verified that a patch was
 * actually staged — the "stage a patch before you finish" rule lived only
 * in the prompt. An agent that replied with a nice summary and staged
 * nothing still advanced the job, so the push step had nothing to apply
 * and the cycle stalled. That is the implement wall.
 *
 * This module is the code-level gate. It is pure and DOM-free (no fs, no
 * network) so both runners and the tests can use it: the caller reads the
 * patch file and the current repo file text and hands them in. It answers
 * one question — "is there a real, applicable patch for this job?" — and
 * returns a reason when the answer is no, so the stage can fail loudly
 * instead of advancing on an empty promise.
 *
 * It deliberately mirrors the refusals `stage_patch` already enforces
 * (blocked paths, oldText must occur exactly once) so a patch that would
 * be rejected at push time is caught at stage time, where the agent can
 * still fix it on the next tick.
 */

/** The shape `stage_patch` writes to `${PATCH_DIR}/${jobId}.json`. */
export interface StagedPatch {
  jobId: string;
  file: string;
  oldText: string;
  newText: string;
  message: string;
  stagedAt: string;
}

export type PatchGateResult =
  | { ok: true; patch: StagedPatch }
  | { ok: false; reason: string };

/** Paths the push path never touches — kept in sync with agent.mjs. */
const BLOCKED_PREFIXES = ['.github/', '.git/'];
const BLOCKED_NAMES = new Set(['requirements.txt']);
const BLOCKED_SEGMENTS = new Set(['secrets', '.git']);
const BLOCKED_SUFFIXES = ['.env'];

const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;

/** True when `rel` is a path the governed push path refuses to touch. */
export function isBlockedPatchPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('..')) return true;
  const lower = rel.toLowerCase();
  if (BLOCKED_PREFIXES.some((p) => lower.startsWith(p))) return true;
  const segments = lower.split('/');
  if (segments.some((s) => BLOCKED_SEGMENTS.has(s))) return true;
  const name = segments[segments.length - 1] ?? '';
  if (BLOCKED_NAMES.has(name)) return true;
  if (BLOCKED_SUFFIXES.some((s) => lower.endsWith(s))) return true;
  return false;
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
 * Validate a staged patch against the job it claims to belong to and the
 * current text of the file it edits.
 *
 * @param jobId      the job whose implement stage just ran
 * @param raw        the parsed patch JSON, or null when no file was staged
 * @param fileText   current text of `patch.file` in the repo, or null when
 *                   the file does not exist
 */
export function verifyStagedPatch(
  jobId: string,
  raw: unknown,
  fileText: string | null,
): PatchGateResult {
  if (!JOB_ID_RE.test(jobId)) {
    return { ok: false, reason: `bad job id ${JSON.stringify(jobId)}` };
  }
  if (raw === null || raw === undefined) {
    return {
      ok: false,
      reason: 'no patch was staged — call stage_patch with the exact oldText/newText before finishing the implement stage',
    };
  }
  if (typeof raw !== 'object') {
    return { ok: false, reason: 'staged patch is not a JSON object' };
  }
  const p = raw as Partial<StagedPatch>;
  if (p.jobId !== jobId) {
    return {
      ok: false,
      reason: `staged patch belongs to ${JSON.stringify(p.jobId)}, not ${jobId}`,
    };
  }
  if (typeof p.file !== 'string' || !p.file) {
    return { ok: false, reason: 'staged patch has no file' };
  }
  if (isBlockedPatchPath(p.file)) {
    return { ok: false, reason: `${p.file} is a blocked path — the push path never touches it` };
  }
  if (typeof p.oldText !== 'string' || !p.oldText) {
    return { ok: false, reason: 'staged patch has no oldText' };
  }
  if (typeof p.newText !== 'string' || !p.newText) {
    return { ok: false, reason: 'staged patch has no newText' };
  }
  if (p.oldText === p.newText) {
    return { ok: false, reason: 'staged patch changes nothing (oldText === newText)' };
  }
  if (typeof p.message !== 'string' || !p.message.trim()) {
    return { ok: false, reason: 'staged patch has no commit message' };
  }
  if (fileText === null) {
    return { ok: false, reason: `${p.file} does not exist in the repo — stage_patch only edits existing files` };
  }
  const occurrences = countOccurrences(fileText, p.oldText);
  if (occurrences !== 1) {
    return {
      ok: false,
      reason: `oldText occurs ${occurrences} time(s) in ${p.file} — it must occur exactly once`,
    };
  }
  return { ok: true, patch: p as StagedPatch };
}

/** Apply a verified patch to `fileText` (pure; used by tests and previews). */
export function applyStagedPatch(fileText: string, patch: StagedPatch): string {
  const at = fileText.indexOf(patch.oldText);
  if (at === -1) throw new Error('oldText not found');
  return fileText.slice(0, at) + patch.newText + fileText.slice(at + patch.oldText.length);
}

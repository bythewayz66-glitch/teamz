/**
 * Stage gates — the mechanical checks the prompt stages were missing.
 *
 * Every stage in the product lifecycle used to be trusted on its reply
 * alone. The "stage a patch before you finish" rule lived only in the
 * prompt, so an agent that replied with a plausible summary and did
 * nothing still advanced the job. The implement stage was the visible
 * wall (the push step had nothing to apply), but the same hole existed
 * on design, build, upgrade and document: a stub reply — "I'll look into
 * it", "TODO", a two-line restatement of the prompt — was recorded as a
 * successful stage and the cycle moved on with nothing behind it.
 *
 * This module is the code-level gate for all five. It is pure and
 * DOM-free (no fs, no network) so both runners and the tests can use it:
 * the caller reads the patch file and the current repo file text and
 * hands them in. Each check answers one question — "did this stage
 * actually produce its deliverable?" — and returns a reason when the
 * answer is no, so the stage fails loudly instead of advancing on an
 * empty promise.
 *
 * The implement check deliberately mirrors the refusals `stage_patch`
 * already enforces (blocked paths, oldText must occur exactly once) so a
 * patch that would be rejected at push time is caught at stage time,
 * where the agent can still fix it on the next tick.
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

/* ---------------------------------------------------------------------------
 * Stage gates — design / build / implement / upgrade / document
 * ------------------------------------------------------------------------- */

/**
 * The stages that carry a mechanical gate. `release`, `advertise` and
 * `sell` are deliberately NOT here: their deliverable is a draft that the
 * Reviewer judges, and a length/shape check would only add noise to a
 * decision a human-readable review already makes.
 */
export const GATED_STAGES = ['design', 'build', 'implement', 'upgrade', 'document'] as const;

export type GatedStage = (typeof GATED_STAGES)[number];

/** True when `stage` is one of the mechanically gated stages. */
export function isGatedStage(stage: string): stage is GatedStage {
  return (GATED_STAGES as readonly string[]).includes(stage);
}

/** What the caller hands the gate: the reply, plus whatever it could read. */
export interface StageGateInput {
  /** The job whose stage just ran. */
  jobId: string;
  /** 'prompt' (default) or 'command' — command stages are gated on their output. */
  kind?: 'prompt' | 'command';
  /** implement: the parsed patch JSON, or null when nothing was staged. */
  patch?: unknown;
  /** implement: current text of `patch.file`, or null when it does not exist. */
  fileText?: string | null;
  /** command stages: the executed command's result. */
  command?: {
    ok: boolean;
    exitCode: number | null;
    output: string;
    blocked: boolean;
    blockedReason: string | null;
  };
}

export type StageGateResult = { ok: true } | { ok: false; reason: string };

/** A stage's explicit "there is genuinely nothing to change" reply. */
const NO_CHANGE_RE = /^\s*NO[- ]?CHANGE\b/i;

/** Openers that mean the agent declined the work instead of doing it. */
const REFUSAL_RE =
  /^\s*(?:i (?:cannot|can't|can not|am unable|'m unable|am not able)|as an ai|i don'?t have (?:access|the ability)|unable to (?:complete|do|perform)|sorry,? i)/i;

/** Stub markers — only treated as a failure on a short reply (see stubReason). */
const PLACEHOLDER_RE = /\b(?:TODO|TBD|FIXME|lorem ipsum|\[insert|placeholder text)\b/i;

/** A path with at least one slash and an extension, e.g. `src/lib/jobs.ts`. */
const FILE_PATH_RE = /\b[\w.-]+(?:\/[\w.-]+)+\.[A-Za-z0-9]{1,8}\b/;

/** A markdown list item or a numbered item. */
const LIST_RE = /^\s*(?:[-*•]|\d+[.)])\s+\S/m;

/** A semantic version, e.g. 4.0.0. */
const VERSION_RE = /\b\d+\.\d+\.\d+\b/;

/** The push script's one-line records (see docs/PUSH_PATH.md). */
const PUSH_RECORD_RE = /\b(?:PUSHED|NOTHING-TO-PUSH|ALREADY-PUSHED)\b/;

/** Minimum length of a real report. Below this it is a stub, not a deliverable. */
export const MIN_REPORT_CHARS = 200;

/** Non-empty, non-refusal, non-placeholder text — or the reason it is not. */
function stubReason(reply: string): string | null {
  const text = (reply ?? '').trim();
  if (!text) return 'the stage produced no output';
  if (text.length < MIN_REPORT_CHARS) {
    return `the stage output is only ${text.length} chars — too short to be a real deliverable (min ${MIN_REPORT_CHARS})`;
  }
  if (REFUSAL_RE.test(text)) return 'the stage output is a refusal, not a deliverable';
  if (text.length < 400 && PLACEHOLDER_RE.test(text)) {
    return 'the stage output is a placeholder, not a deliverable';
  }
  return null;
}

/** Number of non-empty lines in `text`. */
function lineCount(text: string): number {
  return text.split('\n').filter((l) => l.trim().length > 0).length;
}

/**
 * The mechanical check for one stage. Returns `{ ok: true }` when the
 * stage produced its deliverable, or `{ ok: false, reason }` when it did
 * not — the caller records the stage as failed with that reason instead
 * of advancing the job.
 *
 * Per stage:
 *  - `implement` — either an explicit `NO-CHANGE` (and nothing staged), or
 *    a staged patch that passes `verifyStagedPatch`.
 *  - `design`    — a real plan: substantive, and structured (a list or a
 *    named file path).
 *  - `build`     — a real build report: substantive, and it names at least
 *    one file it changed.
 *  - `upgrade`   — a command stage must print a recognised push record
 *    (`PUSHED` / `NOTHING-TO-PUSH` / `ALREADY-PUSHED`); a prompt stage must
 *    be substantive and carry a version.
 *  - `document`  — a real report: substantive and more than one line.
 */
export function verifyStageOutput(
  stage: GatedStage,
  reply: string,
  input: StageGateInput,
): StageGateResult {
  const text = (reply ?? '').trim();

  if (stage === 'implement') {
    const noChange = NO_CHANGE_RE.test(text);
    const hasPatch = input.patch !== null && input.patch !== undefined;
    if (noChange && hasPatch) {
      return {
        ok: false,
        reason: 'replied NO-CHANGE but a patch is staged — either stage the change or reply NO-CHANGE with nothing staged',
      };
    }
    if (noChange) return { ok: true };
    const patch = verifyStagedPatch(input.jobId, input.patch ?? null, input.fileText ?? null);
    return patch.ok ? { ok: true } : { ok: false, reason: patch.reason };
  }

  if (stage === 'upgrade' && input.kind === 'command') {
    const cmd = input.command;
    if (!cmd) return { ok: false, reason: 'upgrade command stage has no command result' };
    if (cmd.blocked) {
      return { ok: false, reason: `upgrade command was blocked — ${cmd.blockedReason ?? 'not on the allowlist'}` };
    }
    if (!cmd.ok) {
      return {
        ok: false,
        reason: `upgrade command failed (exit ${cmd.exitCode ?? 'null'}) — ${(cmd.output || '').trim().slice(0, 200) || 'no output'}`,
      };
    }
    if (!PUSH_RECORD_RE.test(cmd.output ?? '')) {
      return {
        ok: false,
        reason:
          'upgrade command exited 0 but printed no push record (expected PUSHED, NOTHING-TO-PUSH or ALREADY-PUSHED) — the push did not happen',
      };
    }
    return { ok: true };
  }

  const stub = stubReason(text);
  if (stub) return { ok: false, reason: stub };

  if (stage === 'design') {
    if (!LIST_RE.test(text) && !FILE_PATH_RE.test(text)) {
      return {
        ok: false,
        reason: 'design output is not a plan — it names no file and has no list of checks',
      };
    }
    return { ok: true };
  }

  if (stage === 'build') {
    if (!FILE_PATH_RE.test(text)) {
      return { ok: false, reason: 'build output names no file — a build report must say which files changed' };
    }
    return { ok: true };
  }

  if (stage === 'upgrade') {
    if (!VERSION_RE.test(text) && !/\bversion\b/i.test(text)) {
      return { ok: false, reason: 'upgrade output carries no version — an upgrade report must state the version it moved to' };
    }
    return { ok: true };
  }

  // document
  if (lineCount(text) < 2) {
    return { ok: false, reason: 'document output is a single line — a report needs more than one line' };
  }
  return { ok: true };
}

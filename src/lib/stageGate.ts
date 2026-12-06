/**
 * Stage gates for design / build / upgrade / document.
 *
 * The implement stage already has a mechanical gate (`lib/patchStaging.ts`,
 * installed process-wide by `scripts/runner.ts`). The other four prompt
 * stages were still trusted on their reply alone: an agent could answer
 * "I'll look into it", "TODO", or a two-line restatement of the prompt and
 * the run was recorded as `ok`, so the job advanced with nothing behind it.
 *
 * This module is the same idea for those four. It is pure and DOM-free (no
 * fs, no network) so the in-tab runner and the tests can use it; the caller
 * hands in whatever evidence it could read.
 *
 * It is deliberately NOT a quality judgement. It answers one narrow
 * question — "did this stage produce the *shape* of its deliverable?" — and
 * refuses only what is provably not a deliverable: empty, a refusal, a
 * placeholder, or a report that names nothing it was supposed to name. The
 * Reviewer still judges whether the work is any good.
 *
 * `release`, `advertise` and `sell` are not gated: their deliverable is a
 * draft the Reviewer reads, and a shape check would only add noise to a
 * decision a readable review already makes.
 */

/** The stages this module gates. `implement` is gated by patchStaging.ts. */
export const STAGE_GATE_STAGES = ['design', 'build', 'upgrade', 'document'] as const;

export type StageGateStage = (typeof STAGE_GATE_STAGES)[number];

/** True when `stage` is gated by this module. */
export function isStageGateStage(stage: string): stage is StageGateStage {
  return (STAGE_GATE_STAGES as readonly string[]).includes(stage);
}

/** Minimum length of a real report. Below this it is a stub, not a deliverable. */
export const MIN_REPORT_CHARS = 200;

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

/** What the caller could read about the stage that just ran. */
export interface StageEvidence {
  /**
   * Command stages only: the executed command's result. `processDue` records
   * a blocked or failed command as a failed run before the gate is consulted,
   * so in practice this is the successful case — the push-record check is
   * what matters here.
   */
  command?: {
    ok: boolean;
    exitCode: number | null;
    output: string;
    blocked: boolean;
    blockedReason: string | null;
  } | null;
}

export type StageGateVerdict =
  | { advance: true; reason: string }
  | { advance: false; reason: string };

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
 * The mechanical check for one gated stage.
 *
 *  - `design`   — a real plan: substantive, and structured (a list of checks
 *                 or a named file path).
 *  - `build`    — a real build report: substantive, and it names at least one
 *                 file it changed.
 *  - `upgrade`  — a command stage must print a recognised push record
 *                 (`PUSHED` / `NOTHING-TO-PUSH` / `ALREADY-PUSHED`); a prompt
 *                 stage must be substantive and carry a version.
 *  - `document` — a real report: substantive and more than one line.
 *
 * Returns `{ advance: true }` when the stage produced its deliverable, or
 * `{ advance: false, reason }` when it did not — the caller records the run
 * as failed with that reason instead of advancing the job.
 */
export function evaluateStageGate(
  stage: StageGateStage,
  reply: string,
  evidence: StageEvidence = {},
): StageGateVerdict {
  const text = (reply ?? '').trim();

  if (stage === 'upgrade' && evidence.command) {
    const cmd = evidence.command;
    if (cmd.blocked) {
      return {
        advance: false,
        reason: `upgrade command was blocked — ${cmd.blockedReason ?? 'not on the allowlist'}`,
      };
    }
    if (!cmd.ok) {
      return {
        advance: false,
        reason: `upgrade command failed (exit ${cmd.exitCode ?? 'null'}) — ${
          (cmd.output || '').trim().slice(0, 200) || 'no output'
        }`,
      };
    }
    if (!PUSH_RECORD_RE.test(cmd.output ?? '')) {
      return {
        advance: false,
        reason:
          'upgrade command exited 0 but printed no push record (expected PUSHED, NOTHING-TO-PUSH or ALREADY-PUSHED) — the push did not happen',
      };
    }
    return { advance: true, reason: 'upgrade command printed a push record' };
  }

  const stub = stubReason(text);
  if (stub) return { advance: false, reason: stub };

  if (stage === 'design') {
    if (!LIST_RE.test(text) && !FILE_PATH_RE.test(text)) {
      return {
        advance: false,
        reason: 'design output is not a plan — it names no file and has no list of checks',
      };
    }
    return { advance: true, reason: 'design output is a structured plan' };
  }

  if (stage === 'build') {
    if (!FILE_PATH_RE.test(text)) {
      return {
        advance: false,
        reason: 'build output names no file — a build report must say which files changed',
      };
    }
    return { advance: true, reason: 'build output names the files it changed' };
  }

  if (stage === 'upgrade') {
    if (!VERSION_RE.test(text) && !/\bversion\b/i.test(text)) {
      return {
        advance: false,
        reason: 'upgrade output carries no version — an upgrade report must state the version it moved to',
      };
    }
    return { advance: true, reason: 'upgrade output carries a version' };
  }

  // document
  if (lineCount(text) < 2) {
    return { advance: false, reason: 'document output is a single line — a report needs more than one line' };
  }
  return { advance: true, reason: 'document output is a multi-line report' };
}

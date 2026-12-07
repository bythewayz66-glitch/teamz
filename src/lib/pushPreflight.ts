/**
 * Push preflight — the six refusals, predicted before the root script runs.
 *
 * `docs/PUSH_PATH.md` lists six checks `scripts/push-mem20.py` performs
 * "before it commits anything". All six run INSIDE the root script, after the
 * approval has been spent and the tick has been consumed. So a refusal a
 * machine could have computed for free — a dirty tree, `HEAD != origin/main`,
 * a patch for a job that is not on its push stage — costs a whole dispatch
 * cycle to discover. On Nov 26, 2026 that is exactly what happened: the push
 * was refused for a moved remote, the upgrade stage retried on its interval,
 * and refused the same way every time (see `docs/PUSH_PATH.md`, "First
 * end-to-end run").
 *
 * This module is the same six checks as a pure function the runner calls
 * FIRST. It imports nothing, touches no filesystem, and runs no git: the
 * caller supplies `repo: { branch, clean, head, remoteHead }`. That keeps it
 * testable and lets the in-tab runner use it too.
 *
 * The root script keeps its checks — defence in depth. They should never
 * fire, and `pushPreflight.test.ts` asserts the two implementations agree on
 * a fixture matrix so "should never fire" is a checked claim, not a hope.
 *
 * Deliberately NOT here:
 *  - Whether the change is a good idea. That is the Reviewer's judgment.
 *  - The approval fingerprint. A live approval that was granted for a
 *    DIFFERENT patch is refused by `approvalFingerprint.ts` with its own code
 *    (`approval_stale_patch`); this module answers "is there a live reviewer
 *    approval at all". Two mechanical refusals, two codes, one cause each.
 */

import type { StagedPatch } from './patchStaging';
import { changedLineCount, countOccurrences } from './patchStaging';
import { isBlockedPath } from './blockedPathGuard';

/** The refusal codes. Exactly the nine the doc enumerates. */
export type Blocker =
  | 'no_patch'
  | 'multiple_patches'
  | 'invalid_patch'
  | 'blocked_path'
  | 'not_on_push_stage'
  | 'no_live_approval'
  | 'dirty_tree'
  | 'head_behind_remote'
  | 'diff_shape';

export interface BlockerDetail {
  code: Blocker;
  /** One line, safe to record on the run and show the agent. */
  reason: string;
  /** The patch this blocker is about, when it is about one. */
  file?: string;
}

/** The minimum of a runner job this module reads. */
export interface PreflightJob {
  id: string;
  stages: { stage: string }[];
  currentStageIndex?: number;
}

/** The minimum of an approval record this module reads. */
export interface PreflightApproval {
  id: string;
  jobId: string;
  stage: string;
  status: string;
  decidedBy?: string;
  consumedAt?: number | null;
  expiredAt?: number | null;
}

export interface PreflightState {
  jobs: PreflightJob[];
  approvals: PreflightApproval[];
}

export interface PreflightRepo {
  branch: string;
  clean: boolean;
  head: string;
  remoteHead: string;
}

export interface PreflightInput {
  patches: StagedPatch[];
  state: PreflightState;
  repo: PreflightRepo;
  /**
   * Current text of each patch's target file, when the caller can read it.
   * Supplied, `invalid_patch` can catch an `oldText` that is gone or
   * ambiguous — the script's check 5 — before the dispatch. Omitted, that
   * check is left to the script (the preflight is then strictly weaker, never
   * wrong in the other direction).
   */
  currentText?: (file: string) => string | null;
  /** Stage name a push runs on. Defaults to the governed push stage. */
  pushStage?: string;
  /**
   * How many patches one invocation may push. Mirrors the script's
   * `MAX_BATCH_PATCHES` (106) so the two agree; a single-patch deployment
   * passes 1 and gets the original "exactly one patch" rule.
   */
  maxPatches?: number;
  /** Diff cap, counted added + removed like `git diff --numstat`. */
  maxChangedLines?: number;
  /** Branch a push may run on. Defaults to `main`. */
  branch?: string;
}

export interface PreflightResult {
  ok: boolean;
  /** The distinct codes, in the order the script checks them. */
  blockers: Blocker[];
  /** Every blocker with its reason — one entry per patch where relevant. */
  details: BlockerDetail[];
}

export const PUSH_STAGE = 'upgrade';
export const MAX_BATCH_PATCHES = 106;
export const MAX_CHANGED_LINES = 50;

const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;

/**
 * Is this a live Reviewer approval for the job's push stage? Mirrors
 * `find_live_approval` in `scripts/push-mem20.py`: approved, decided by the
 * Reviewer, not consumed — and (added here and in the script together) not
 * expired, because an approval past its TTL was never meant to authorise a
 * push either.
 */
export function hasLivePushApproval(state: PreflightState, jobId: string, pushStage: string): boolean {
  return state.approvals.some(
    (a) =>
      a.jobId === jobId &&
      a.stage === pushStage &&
      a.status === 'approved' &&
      a.decidedBy === 'reviewer' &&
      a.consumedAt === null &&
      !a.expiredAt,
  );
}

/** Is the job sitting on its push stage? */
export function isOnPushStage(state: PreflightState, jobId: string, pushStage: string): boolean {
  const job = state.jobs.find((j) => j.id === jobId);
  if (!job) return false;
  const idx = job.currentStageIndex;
  if (typeof idx !== 'number' || idx < 0 || idx >= job.stages.length) return false;
  return job.stages[idx]?.stage === pushStage;
}

/**
 * Everything wrong with one patch, considered alone: is it well-formed, may
 * it touch that path, does it apply, is its resulting diff within the cap.
 */
function patchBlockers(
  patch: StagedPatch,
  input: Required<Pick<PreflightInput, 'maxChangedLines'>> & {
    currentText?: (file: string) => string | null;
  },
): BlockerDetail[] {
  const found: BlockerDetail[] = [];
  const file = typeof patch.file === 'string' ? patch.file : '';

  // Shape — the same checks `validate_patch` makes in the script.
  if (typeof patch.jobId !== 'string' || !JOB_ID_RE.test(patch.jobId)) {
    found.push({ code: 'invalid_patch', reason: `bad jobId ${JSON.stringify(patch.jobId)}`, file });
  }
  if (typeof patch.oldText !== 'string' || !patch.oldText) {
    found.push({ code: 'invalid_patch', reason: 'oldText is empty', file });
  }
  if (typeof patch.newText !== 'string' || !patch.newText) {
    found.push({ code: 'invalid_patch', reason: 'newText is empty', file });
  }
  if (
    typeof patch.message !== 'string' ||
    !patch.message.trim() ||
    patch.message.includes('\n') ||
    patch.message.trim().length > 200
  ) {
    found.push({ code: 'invalid_patch', reason: 'message is not one line of 1-200 chars', file });
  }
  if (!file) {
    found.push({ code: 'invalid_patch', reason: 'no file path', file });
  }

  // Blocked path — one predicate, shared with stage_patch and the gate.
  const blocked = isBlockedPath(file);
  if (blocked.blocked) {
    found.push({
      code: 'blocked_path',
      reason: `${file} is blocked (${blocked.rule}: ${blocked.detail})`,
      file,
    });
  }

  // Applies cleanly, when the caller could read the file.
  const text = file ? input.currentText?.(file) ?? null : null;
  if (text !== null && typeof patch.oldText === 'string' && patch.oldText) {
    const occurrences = countOccurrences(text, patch.oldText);
    if (occurrences === 0) {
      found.push({ code: 'invalid_patch', reason: `oldText not found in ${file}`, file });
    } else if (occurrences > 1) {
      found.push({
        code: 'invalid_patch',
        reason: `oldText occurs ${occurrences} times in ${file} — must occur exactly once`,
        file,
      });
    }
  }

  // Diff shape — added + removed, the same count `git diff --numstat` makes.
  if (typeof patch.oldText === 'string' && typeof patch.newText === 'string') {
    if (patch.newText === '') {
      found.push({ code: 'diff_shape', reason: 'patch deletes the file', file });
    } else {
      const changed = changedLineCount(patch.oldText, patch.newText);
      if (changed > input.maxChangedLines) {
        found.push({
          code: 'diff_shape',
          reason: `${changed} changed lines, cap is ${input.maxChangedLines} — split the patch`,
          file,
        });
      }
    }
  }

  return found;
}

/**
 * Predict every reason the governed push would refuse, before dispatching it.
 *
 * Returns every blocker that applies, not just the first — a runner that
 * fixes one and retries blindly should see the whole list once instead of
 * discovering the next refusal a cycle later.
 */
export function preflightPush(input: PreflightInput): PreflightResult {
  const pushStage = input.pushStage ?? PUSH_STAGE;
  const maxPatches = input.maxPatches ?? MAX_BATCH_PATCHES;
  const maxChangedLines = input.maxChangedLines ?? MAX_CHANGED_LINES;
  const branch = input.branch ?? 'main';
  const patches = Array.isArray(input.patches) ? input.patches : [];
  const details: BlockerDetail[] = [];

  // Check 1 — is there anything to push, and one approval per patch.
  if (patches.length === 0) {
    details.push({ code: 'no_patch', reason: 'no staged patch — the push has nothing to do' });
  }
  if (patches.length > maxPatches) {
    details.push({
      code: 'multiple_patches',
      reason: `${patches.length} patches pending, one invocation may push ${maxPatches}`,
    });
  }
  // Two patches for one job cannot both be covered by that job's single
  // approval: the script would push both under the same approval id, and the
  // Reviewer would have seen only one of them. Refuse rather than guess.
  const perJob = new Map<string, number>();
  for (const p of patches) {
    if (typeof p.jobId !== 'string') continue;
    perJob.set(p.jobId, (perJob.get(p.jobId) ?? 0) + 1);
  }
  for (const [jobId, count] of perJob) {
    if (count > 1) {
      details.push({
        code: 'multiple_patches',
        reason: `${count} patches staged for ${jobId} — one approval cannot cover two patches`,
      });
    }
  }

  for (const patch of patches) {
    // Checks 2 and 5 — validity, blocked path, applies, diff shape.
    details.push(...patchBlockers(patch, { maxChangedLines, currentText: input.currentText }));

    // Check 3 — the job is on its push stage and has a live approval.
    if (typeof patch.jobId === 'string' && JOB_ID_RE.test(patch.jobId)) {
      if (!isOnPushStage(input.state, patch.jobId, pushStage)) {
        details.push({
          code: 'not_on_push_stage',
          reason: `${patch.jobId} is not on its "${pushStage}" stage`,
          file: patch.file,
        });
      } else if (!hasLivePushApproval(input.state, patch.jobId, pushStage)) {
        details.push({
          code: 'no_live_approval',
          reason: `${patch.jobId} has no live Reviewer approval for "${pushStage}"`,
          file: patch.file,
        });
      }
    }
  }

  // Check 4 — the repo is in the one state a push may start from.
  //
  // `head_behind_remote` is the code for "the repo is not pushable as-is":
  // either it is on the wrong branch, or `HEAD != origin/main`. The two are
  // one check in the script and one refusal for the runner, but the reason
  // names which it was, so the resync plan has something to work from.
  if (!input.repo.clean) {
    details.push({ code: 'dirty_tree', reason: 'working tree is not clean' });
  }
  if (input.repo.branch !== branch) {
    details.push({
      code: 'head_behind_remote',
      reason: `repo is on branch ${JSON.stringify(input.repo.branch)}, not ${JSON.stringify(branch)}`,
    });
  } else if (input.repo.head !== input.repo.remoteHead) {
    details.push({
      code: 'head_behind_remote',
      reason: `HEAD ${input.repo.head.slice(0, 12)} != origin/${branch} ${input.repo.remoteHead.slice(0, 12)} — re-sync first`,
    });
  }

  const blockers: Blocker[] = [];
  for (const d of details) {
    if (!blockers.includes(d.code)) blockers.push(d.code);
  }
  return { ok: blockers.length === 0, blockers, details };
}

/** A one-line summary for the stage output: the codes, or `ok`. */
export function describePreflight(result: PreflightResult): string {
  if (result.ok) return 'PUSH PREFLIGHT OK';
  return `PUSH PREFLIGHT BLOCKED: ${result.blockers.join(', ')}`;
}

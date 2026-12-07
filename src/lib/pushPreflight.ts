/**
 * Push preflight — predict the privileged script's refusals before it runs.
 *
 * `scripts/push-mem20.py` performs nine checks before it commits anything.
 * All nine run *inside* the root script, which means they run *after* the
 * tick has been consumed and the Reviewer approval has been spent. A refusal
 * that was computable in advance therefore costs a full cycle to discover.
 *
 * `docs/PUSH_PATH.md` records exactly that: the push was refused because
 * remote `main` had moved, the upgrade stage retried on its interval, and it
 * refused the same way each time. "The retry loop works as designed" — and
 * accomplished nothing, because the condition was knowable before dispatch.
 *
 * This module is the same nine checks as a pure function. The runner calls it
 * first and does not dispatch the push stage when it returns blockers. The
 * root script keeps its own checks: defence in depth, and the script is the
 * only thing that runs as root, so it must never trust its caller.
 *
 * Two implementations of one rule drift. That is the real risk here, and the
 * mitigation is the parity test in `pushPreflight.test.ts`: every fixture is
 * asserted against both this function and a transcription of the script's
 * guard, so the moment they disagree the suite fails. `blockedPathGuard`
 * (#14) removes the duplication structurally; until then the test is the
 * contract.
 *
 * Deliberately pure: no fs, no git, no clock. The caller reads the repo and
 * the state and hands them in, which is what makes every case testable.
 */

import { countOccurrences, isBlockedPatchPath, type StagedPatch } from './patch-gate';

/**
 * Every way the push can be refused, named once.
 *
 * `multiple_patches` is kept for compatibility with the invention spec, but
 * its meaning changed on Nov 28, 2026: the script now drains up to
 * `MAX_BATCH_PATCHES` (106) per invocation, so "more than one patch" is
 * legal. The blocker now fires only when the queue exceeds that cap. Naming
 * it `multiple_patches` while it means "batch too large" would be a lie in
 * the log, so the code is `batch_too_large` and `multiple_patches` is gone.
 */
export type Blocker =
  | 'no_patch'
  | 'batch_too_large'
  | 'invalid_patch'
  | 'blocked_path'
  | 'not_on_push_stage'
  | 'no_live_approval'
  | 'approval_digest_mismatch'
  | 'dirty_tree'
  | 'head_behind_remote'
  | 'diff_shape';

/** Limits, copied from `scripts/push-mem20.py` and asserted by the parity test. */
export const PUSH_LIMITS = {
  maxDiffLines: 50,
  maxBatchPatches: 106,
  maxOldTextChars: 2000,
  maxNewTextChars: 5000,
  maxMessageChars: 200,
} as const;

const JOB_ID_RE = /^job-[a-z0-9][a-z0-9-]*$/;

/** The repo facts the script reads with git, handed in by the caller. */
export interface RepoFacts {
  /** Branch the script requires. */
  branch: string;
  /** `git status --porcelain` is empty. */
  clean: boolean;
  /** Local HEAD sha. */
  head: string;
  /** `origin/main` sha after a fetch. */
  remoteHead: string;
  /** Current text of each file a patch touches, keyed by repo-relative path. */
  fileText: Record<string, string | null>;
}

/** The runner-state facts the script re-checks on disk. */
export interface PushStateFacts {
  /** The job's current stage. */
  currentStage: string;
  /** A live, unconsumed Reviewer approval exists for (job, 'upgrade'). */
  hasLiveApproval: boolean;
  /** Digest the approval was granted for, when the approval carries one. */
  approvalDigest?: string | null;
}

export interface PreflightInput {
  patches: StagedPatch[];
  state: PushStateFacts;
  repo: RepoFacts;
  /** Digest of the patch being pushed, when the caller computed one. */
  patchDigest?: string | null;
}

export interface PreflightResult {
  ok: boolean;
  blockers: Blocker[];
  /** One human sentence per blocker, in the same order. */
  reasons: string[];
}

const PUSH_STAGE = 'upgrade';
const REQUIRED_BRANCH = 'main';

/** Count the lines a patch's diff would add and remove. */
export function diffLineCount(oldText: string, newText: string): number {
  const oldLines = oldText.split('\n').length;
  const newLines = newText.split('\n').length;
  return oldLines + newLines;
}

/**
 * The nine checks, in the order the script performs them, so the first
 * blocker reported is the one the script would have hit first.
 */
export function preflightPush(input: PreflightInput): PreflightResult {
  const blockers: Blocker[] = [];
  const reasons: string[] = [];
  const add = (b: Blocker, why: string) => {
    blockers.push(b);
    reasons.push(why);
  };

  const { patches, state, repo } = input;

  // 1. Something is staged.
  if (patches.length === 0) {
    add('no_patch', 'no staged patch — the push stage has nothing to apply');
    return { ok: false, blockers, reasons };
  }

  // 2. The batch fits the script's cap.
  if (patches.length > PUSH_LIMITS.maxBatchPatches) {
    add(
      'batch_too_large',
      `${patches.length} patches queued, the script drains at most ${PUSH_LIMITS.maxBatchPatches} per run`,
    );
  }

  // 3. Each patch is well-formed. The script stops the batch on the first
  //    bad one, so reporting all of them here is strictly more useful.
  for (const p of patches) {
    if (!JOB_ID_RE.test(p.jobId ?? '')) {
      add('invalid_patch', `bad jobId ${JSON.stringify(p.jobId)}`);
      continue;
    }
    if (typeof p.oldText !== 'string' || !p.oldText || p.oldText.length > PUSH_LIMITS.maxOldTextChars) {
      add('invalid_patch', `${p.jobId}: oldText must be 1-${PUSH_LIMITS.maxOldTextChars} chars`);
      continue;
    }
    if (typeof p.newText !== 'string' || !p.newText || p.newText.length > PUSH_LIMITS.maxNewTextChars) {
      add('invalid_patch', `${p.jobId}: newText must be 1-${PUSH_LIMITS.maxNewTextChars} chars`);
      continue;
    }
    const msg = typeof p.message === 'string' ? p.message.trim() : '';
    if (!msg || msg.length > PUSH_LIMITS.maxMessageChars || msg.includes('\n')) {
      add('invalid_patch', `${p.jobId}: message must be one line, 1-${PUSH_LIMITS.maxMessageChars} chars`);
    }
  }

  // 4. No patch touches a blocked path.
  for (const p of patches) {
    if (typeof p.file === 'string' && isBlockedPatchPath(p.file)) {
      add('blocked_path', `${p.jobId}: ${p.file} is a blocked path`);
    }
  }

  // 5. The job is on its push stage.
  if (state.currentStage !== PUSH_STAGE) {
    add(
      'not_on_push_stage',
      `job is on ${JSON.stringify(state.currentStage)}, the push stage is ${JSON.stringify(PUSH_STAGE)}`,
    );
  }

  // 6. A live approval exists.
  if (!state.hasLiveApproval) {
    add('no_live_approval', 'no live unconsumed Reviewer approval for this job and stage');
  }

  // 7. The approval was granted for *this* patch. Only checked when both
  //    digests are known — a caller that has not computed them yet gets the
  //    other eight checks, not a false pass.
  if (
    state.hasLiveApproval &&
    state.approvalDigest &&
    input.patchDigest &&
    state.approvalDigest !== input.patchDigest
  ) {
    add(
      'approval_digest_mismatch',
      `approval was granted for ${state.approvalDigest.slice(0, 19)}… but the staged patch is ${input.patchDigest.slice(0, 19)}…`,
    );
  }

  // 8. The tree is clean and on the right branch.
  if (repo.branch !== REQUIRED_BRANCH) {
    add('dirty_tree', `repo is on ${JSON.stringify(repo.branch)}, the push path requires ${JSON.stringify(REQUIRED_BRANCH)}`);
  }
  if (!repo.clean) {
    add('dirty_tree', 'working tree is not clean — the script refuses to push on top of unrelated changes');
  }

  // 9. HEAD equals origin/main.
  if (repo.head !== repo.remoteHead) {
    add(
      'head_behind_remote',
      `remote main is at ${repo.remoteHead.slice(0, 8)} but the repo is at ${repo.head.slice(0, 8)} — re-sync first`,
    );
  }

  // 10. The diff has the shape the script accepts: oldText occurs exactly
  //     once, the change is within the line cap, and it deletes nothing.
  for (const p of patches) {
    if (typeof p.file !== 'string' || typeof p.oldText !== 'string') continue;
    const text = repo.fileText[p.file];
    if (text === null || text === undefined) {
      add('diff_shape', `${p.jobId}: ${p.file} does not exist in the repo`);
      continue;
    }
    const hits = countOccurrences(text, p.oldText);
    if (hits === 0) {
      add('diff_shape', `${p.jobId}: oldText not found in ${p.file}`);
      continue;
    }
    if (hits > 1) {
      add('diff_shape', `${p.jobId}: oldText occurs ${hits} times in ${p.file}, it must occur exactly once`);
      continue;
    }
    const lines = diffLineCount(p.oldText, p.newText);
    if (lines > PUSH_LIMITS.maxDiffLines) {
      add(
        'diff_shape',
        `${p.jobId}: diff changes ${lines} lines, the cap is ${PUSH_LIMITS.maxDiffLines}`,
      );
    }
    if (p.newText.trim() === '') {
      add('diff_shape', `${p.jobId}: the patch would empty ${p.file} — deletions are refused`);
    }
  }

  return { ok: blockers.length === 0, blockers, reasons };
}

/**
 * The one-line summary the tick log records. A refusal that names its blocker
 * is actionable; "push failed" is not.
 */
export function describePreflight(result: PreflightResult): string {
  if (result.ok) return 'push preflight: clear';
  const codes = result.blockers.join(',');
  return `push preflight: ${result.blockers.length} blocker(s) [${codes}] — ${result.reasons[0]}`;
}

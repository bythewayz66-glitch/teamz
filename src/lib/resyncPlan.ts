/**
 * Re-sync plan — turn "remote moved, re-sync first" into an action.
 *
 * `docs/PUSH_PATH.md` records the first end-to-end run of the governed push:
 *
 *   "remote `main` had moved to `7b4534eb` … while `/opt/mem20` was still at
 *    `30c2123`, and the script refuses to push when `HEAD != origin/main`
 *    ('remote moved, re-sync first'). The upgrade stage retried on its
 *    interval … and refused the same way each time — the retry loop works as
 *    designed."
 *
 * It worked as designed and accomplished nothing. The refusal is correct; the
 * problem is that its remedy is a sentence, and a sentence is not something a
 * tick can execute. Every retry re-discovers the same condition and produces
 * the same prose.
 *
 * This module computes the remedy. Given the two heads, the dirty paths, and
 * the ancestry answer, it returns one of four actions and the exact steps to
 * perform it. The runner writes the plan into the stage output, so the next
 * tick has something to do instead of something to read.
 *
 * Ancestry is an *input*, not a guess. `git merge-base --is-ancestor` is the
 * only thing that can answer it, and a wrong answer here means a
 * `fast_forward` that silently drops local commits. The caller supplies it;
 * this module never infers it from sha prefixes.
 *
 * Pure: no fs, no git, no clock.
 */

/** What the caller learned from git, handed in. */
export interface ResyncFacts {
  /** Local HEAD sha. */
  localHead: string;
  /** `origin/main` sha after a fetch. */
  remoteHead: string;
  /** `git status --porcelain` paths, empty when the tree is clean. */
  dirtyPaths: string[];
  /**
   * `git merge-base --is-ancestor <localHead> <remoteHead>` — true when local
   * is strictly behind remote and a fast-forward is safe. The caller must
   * pass the real answer; `undefined` means "not checked", which is treated
   * as unsafe rather than assumed true.
   */
  localIsAncestorOfRemote?: boolean;
  /**
   * `git merge-base --is-ancestor <remoteHead> <localHead>` — true when local
   * is ahead, so there is nothing to re-sync and the push can proceed.
   */
  remoteIsAncestorOfLocal?: boolean;
}

export type ResyncAction = 'none' | 'fast_forward' | 'rebase' | 'manual';

export interface ResyncPlan {
  action: ResyncAction;
  /** Commands to run, in order. Empty for `none`. */
  steps: string[];
  /** One sentence: why this action, in terms of the facts given. */
  reason: string;
  /** Paths that block an automatic plan, for `manual`. */
  blockingPaths: string[];
}

const short = (sha: string) => (sha ? sha.slice(0, 8) : '(unknown)');

/**
 * Decide what to do about a moved remote.
 *
 * Order matters, and it is the order of increasing risk:
 *   1. equal heads            → nothing to do
 *   2. local ahead            → nothing to re-sync; the push is the next step
 *   3. dirty tree             → manual, because a stash/checkout is a human call
 *   4. local behind, clean    → fast-forward
 *   5. diverged, clean        → rebase
 *   6. ancestry unknown       → manual, never a guess
 */
export function planResync(facts: ResyncFacts): ResyncPlan {
  const { localHead, remoteHead, dirtyPaths } = facts;

  if (!localHead || !remoteHead) {
    return {
      action: 'manual',
      steps: [],
      reason: 'one of the heads is unknown — fetch and re-read before planning',
      blockingPaths: [],
    };
  }

  if (localHead === remoteHead) {
    return {
      action: 'none',
      steps: [],
      reason: `local and remote are both at ${short(localHead)} — nothing to re-sync`,
      blockingPaths: [],
    };
  }

  if (facts.remoteIsAncestorOfLocal === true) {
    return {
      action: 'none',
      steps: [],
      reason: `local ${short(localHead)} is ahead of remote ${short(remoteHead)} — nothing to re-sync, push next`,
      blockingPaths: [],
    };
  }

  if (dirtyPaths.length > 0) {
    return {
      action: 'manual',
      steps: [
        'git status --porcelain',
        '# commit or stash the paths above, then re-run the preflight',
      ],
      reason: `working tree has ${dirtyPaths.length} uncommitted path(s) — an automatic re-sync would move them under the patch`,
      blockingPaths: [...dirtyPaths],
    };
  }

  if (facts.localIsAncestorOfRemote === true) {
    return {
      action: 'fast_forward',
      steps: [
        'git fetch origin main',
        `git merge --ff-only origin/main`,
        'git rev-parse HEAD  # must equal ' + short(remoteHead),
      ],
      reason: `local ${short(localHead)} is behind remote ${short(remoteHead)} and the tree is clean — fast-forward is safe`,
      blockingPaths: [],
    };
  }

  if (facts.localIsAncestorOfRemote === false && facts.remoteIsAncestorOfLocal === false) {
    return {
      action: 'rebase',
      steps: [
        'git fetch origin main',
        'git rebase origin/main',
        'git rev-parse HEAD  # must be a descendant of ' + short(remoteHead),
      ],
      reason: `local ${short(localHead)} and remote ${short(remoteHead)} have diverged — rebase local commits onto remote`,
      blockingPaths: [],
    };
  }

  // Ancestry was not checked. Guessing here is how a fast-forward drops work.
  return {
    action: 'manual',
    steps: [
      'git fetch origin main',
      `git merge-base --is-ancestor ${localHead} ${remoteHead}  # exit 0 means fast-forward is safe`,
      `git merge-base --is-ancestor ${remoteHead} ${localHead}  # exit 0 means local is ahead`,
    ],
    reason: `ancestry of ${short(localHead)} and ${short(remoteHead)} was not checked — run the two merge-base probes above, then re-plan`,
    blockingPaths: [],
  };
}

/**
 * The line the stage output carries. A plan that is not written down is a
 * plan the next tick cannot follow.
 */
export function describeResyncPlan(plan: ResyncPlan): string {
  if (plan.action === 'none') return `re-sync: none — ${plan.reason}`;
  const steps = plan.steps.map((s, i) => `  ${i + 1}. ${s}`).join('\n');
  return `re-sync: ${plan.action} — ${plan.reason}\n${steps}`;
}

/** True when the plan needs a human before the push can proceed. */
export function needsHuman(plan: ResyncPlan): boolean {
  return plan.action === 'manual';
}

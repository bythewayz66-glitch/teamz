/**
 * Resync plan — "remote moved" becomes an action, not a loop.
 *
 * `docs/PUSH_PATH.md`, "First end-to-end run (Nov 26, 2026)": the push was
 * refused because remote `main` had moved to `7b4534eb` while `/opt/mem20`
 * was still at `30c2123`, and the script refuses to push when
 * `HEAD != origin/main` ("remote moved, re-sync first"). The upgrade stage
 * retried on its interval and refused the same way each time — "the retry
 * loop works as designed". It worked as designed and accomplished nothing,
 * because "re-sync first" is not an instruction a machine can execute.
 *
 * This module computes the re-sync. It is a pure function: the caller
 * supplies the ancestry answer (`isAncestor`, from
 * `git merge-base --is-ancestor`), because guessing ancestry from SHAs is
 * exactly the kind of guess that makes a fast-forward wrong.
 *
 * The plan is written into the stage output, so the next tick has something
 * to do instead of the same refusal.
 */

export type ResyncAction = 'none' | 'fast_forward' | 'rebase' | 'manual';

export interface ResyncPlan {
  action: ResyncAction;
  /** Ordered, executable steps. Empty only for `none`. */
  steps: string[];
  /** Why this action — one line, safe to record and show. */
  reason: string;
  /** The dirty paths that forced `manual`, when they did. */
  dirtyPaths?: string[];
}

/**
 * Plan the re-sync from `localHead` to `remoteHead`.
 *
 * @param localHead  `git rev-parse HEAD`
 * @param remoteHead `git rev-parse origin/main` (after a fetch)
 * @param dirtyPaths `git status --porcelain` paths — empty means clean
 * @param isAncestor `git merge-base --is-ancestor <local> <remote>` — true
 *                   when local is behind remote and a fast-forward is safe
 */
export function planResync(
  localHead: string,
  remoteHead: string,
  dirtyPaths: readonly string[],
  isAncestor: boolean,
): ResyncPlan {
  const local = (localHead ?? '').trim();
  const remote = (remoteHead ?? '').trim();
  const dirty = (dirtyPaths ?? []).filter((p) => typeof p === 'string' && p.trim() !== '');

  if (!local || !remote) {
    return {
      action: 'manual',
      steps: [],
      reason: 'cannot plan a re-sync without both HEAD and origin/main — fetch and re-read them',
    };
  }

  if (local === remote) {
    return {
      action: 'none',
      steps: [],
      reason: `HEAD already equals origin/main (${short(local)}) — nothing to re-sync`,
    };
  }

  // A dirty tree is the one case a machine must not resolve on its own: a
  // fast-forward or a rebase would either fail halfway or carry unrelated
  // work into the push. Name the paths so a human (or the agent) can decide.
  if (dirty.length > 0) {
    return {
      action: 'manual',
      steps: [
        `git -C <repo> status --porcelain   # ${dirty.length} dirty path(s)`,
        `# resolve or stash: ${dirty.join(', ')}`,
        `git -C <repo> fetch origin main`,
        `git -C <repo> merge --ff-only origin/main   # only once the tree is clean`,
      ],
      reason: `working tree is dirty (${dirty.length} path(s)) — a re-sync would carry unrelated changes; clean or stash them first`,
      dirtyPaths: dirty,
    };
  }

  if (isAncestor) {
    return {
      action: 'fast_forward',
      steps: [
        'git -C <repo> fetch origin main',
        `git -C <repo> merge --ff-only origin/main   # ${short(local)} -> ${short(remote)}`,
        'git -C <repo> rev-parse HEAD   # must equal origin/main',
      ],
      reason: `local ${short(local)} is an ancestor of origin/main ${short(remote)} — a fast-forward is safe and loses nothing`,
    };
  }

  // Diverged: local has commits remote does not. A rebase replays them on
  // top of the remote, which is the only way to keep them AND push.
  return {
    action: 'rebase',
    steps: [
      'git -C <repo> fetch origin main',
      `git -C <repo> rebase origin/main   # replay local commits onto ${short(remote)}`,
      'git -C <repo> rev-parse HEAD   # must equal origin/main after the rebase',
    ],
    reason: `local ${short(local)} and origin/main ${short(remote)} have diverged — rebase the local commits onto the remote`,
  };
}

/** A one-line summary for the stage output. */
export function describeResync(plan: ResyncPlan): string {
  if (plan.action === 'none') return `RESYNC none — ${plan.reason}`;
  return `RESYNC ${plan.action} — ${plan.reason}`;
}

function short(sha: string): string {
  return sha.slice(0, 12);
}

/**
 * Approval scope — an approval for one thing authorising another.
 *
 * Gap. `lib/governance.ts` keys an approval on `jobId` + `stage`. That is
 * right for a stage, but a gated stage can do several things: a `release`
 * stage that publishes a package AND posts an announcement AND spends on ads
 * is covered by one approval whose `reason` mentions only the release. The
 * Reviewer approved a release; the stage also spent money. Nothing in the
 * record distinguishes them.
 *
 * This module makes the scope of an approval explicit: the actions it covers,
 * and a check that a stage's actual actions are a subset. An action outside
 * the scope is a new decision, not an extension of the old one.
 */

export type GatedAction = 'publish' | 'spend' | 'delete' | 'release' | 'advertise' | 'sell';

export interface ScopedApproval {
  id: string;
  jobId: string;
  stage: string;
  /** The actions this approval actually covers. */
  actions: GatedAction[];
  /** Epoch ms it was decided. */
  decidedAt: number;
}

export interface ScopeCheck {
  allowed: boolean;
  /** Actions the stage wants that the approval does not cover. */
  uncovered: GatedAction[];
  reason: string;
}

/**
 * Does `approval` cover every action in `wants`? An approval with an empty
 * action list covers nothing — an approval that names no action cannot be
 * read as covering all of them.
 */
export function checkScope(approval: ScopedApproval, wants: GatedAction[]): ScopeCheck {
  if (approval.actions.length === 0) {
    return {
      allowed: false,
      uncovered: [...wants],
      reason: 'The approval names no action, so it covers nothing.',
    };
  }
  const covered = new Set(approval.actions);
  const uncovered = wants.filter((w) => !covered.has(w));
  if (uncovered.length === 0) {
    return { allowed: true, uncovered, reason: `The approval covers ${wants.join(', ') || 'no actions'}.` };
  }
  return {
    allowed: false,
    uncovered,
    reason: `The approval covers ${approval.actions.join(', ')} but the stage also wants ${uncovered.join(', ')}; that needs its own decision.`,
  };
}

/**
 * The actions a stage implies from its flags and its lifecycle position. This
 * is the mapping the caller uses to build `wants`, so the two sides cannot
 * drift.
 */
export function actionsForStage(input: {
  stage: string;
  spendsMoney?: boolean;
  publishesPublic?: boolean;
  destructive?: boolean;
}): GatedAction[] {
  const out = new Set<GatedAction>();
  if (input.stage === 'release') out.add('release');
  if (input.stage === 'advertise') out.add('advertise');
  if (input.stage === 'sell') out.add('sell');
  if (input.spendsMoney) out.add('spend');
  if (input.publishesPublic) out.add('publish');
  if (input.destructive) out.add('delete');
  return [...out];
}

/**
 * Stage spend cap — a cap on what ONE stage run may spend.
 *
 * Gap. `lib/metering.ts` bounds an agent or the fleet per day/week
 * (`evaluateBudgets`) and `lib/budgetGate.ts` makes that bound block a
 * dispatch. Neither bounds a single stage: one runaway stage (a model that
 * loops, a command that prints a huge log) can consume the whole day's
 * allowance in one run, and every later stage of every job is then starved
 * with no record of which stage ate it.
 *
 * Note the distinction from the Principal Architect's `stageBudget`
 * (`docs/INVENTIONS_BATCH6.md` §4): that one is a per-stage *wall clock*
 * (8/15/20 min). This one is a per-stage *spend* ceiling. A stage can finish
 * inside its wall clock and still burn the whole day's tokens.
 *
 * This module gives each stage a share of what is left, and settles the
 * actual spend back so the next stage sees the truth. Pure: it takes numbers
 * and returns numbers; it never reads a ledger or a clock.
 */

export interface StageCap {
  /** Hard ceiling for one stage run, in the budget's unit. */
  perStage: number;
  /** Never let a stage take more than this share of what remains (0..1]. */
  maxShareOfRemaining: number;
}

export const DEFAULT_STAGE_CAP: StageCap = { perStage: 20_000, maxShareOfRemaining: 0.5 };

export interface StageAllowance {
  /** What this stage may spend. */
  allowance: number;
  /** The binding constraint, so the caller can say why. */
  boundBy: 'per-stage' | 'share-of-remaining' | 'exhausted';
  remainingBefore: number;
  reason: string;
}

/**
 * How much one stage may spend, given what is left and how many stages are
 * still to come. The share rule is what stops the first stage of a job from
 * taking everything: with 4 stages left and a 50% share, stage one may take
 * at most half, leaving half for the rest.
 */
export function stageAllowance(input: {
  remaining: number;
  stagesLeft: number;
  cap?: StageCap;
}): StageAllowance {
  const cap = input.cap ?? DEFAULT_STAGE_CAP;
  if (!Number.isFinite(input.remaining)) throw new Error('remaining must be a finite number');
  if (!Number.isFinite(cap.perStage) || cap.perStage <= 0) throw new Error('perStage must be a positive number');
  if (!(cap.maxShareOfRemaining > 0 && cap.maxShareOfRemaining <= 1)) {
    throw new Error('maxShareOfRemaining must be in (0, 1]');
  }
  const remaining = Math.max(0, input.remaining);
  if (remaining <= 0) {
    return {
      allowance: 0,
      boundBy: 'exhausted',
      remainingBefore: 0,
      reason: 'Nothing is left in the budget, so this stage may not spend.',
    };
  }
  // The share is always <= remaining, so "remaining" can never be the binding
  // constraint on its own; the two real bounds are the ceiling and the share.
  const share = remaining * cap.maxShareOfRemaining;
  const allowance = Math.min(cap.perStage, share);
  const boundBy: StageAllowance['boundBy'] = allowance === cap.perStage ? 'per-stage' : 'share-of-remaining';
  const reason =
    boundBy === 'per-stage'
      ? `Capped at the per-stage ceiling of ${cap.perStage}.`
      : `Capped at ${Math.round(cap.maxShareOfRemaining * 100)}% of the ${remaining} left, so later stages are not starved.`;
  return { allowance, boundBy, remainingBefore: remaining, reason };
}

export interface StageSettlement {
  /** What is left after this stage's real spend. */
  remaining: number;
  /** How far over its allowance the stage went (0 when it stayed inside). */
  overspent: number;
  over: boolean;
  reason: string;
}

/**
 * Settle a finished stage against its allowance. The spend is subtracted from
 * what was left, never from the allowance — a stage that spent less than it
 * was allowed returns the difference to the pool, which is the whole point of
 * a per-stage cap rather than a per-stage reservation.
 */
export function settleStage(input: {
  allowance: number;
  spent: number;
  remainingBefore: number;
}): StageSettlement {
  if (!Number.isFinite(input.spent) || input.spent < 0) throw new Error('spent must be a non-negative number');
  if (!Number.isFinite(input.remainingBefore) || input.remainingBefore < 0) {
    throw new Error('remainingBefore must be a non-negative number');
  }
  const remaining = Math.max(0, input.remainingBefore - input.spent);
  const overspent = Math.max(0, input.spent - input.allowance);
  const over = overspent > 0;
  return {
    remaining,
    overspent,
    over,
    reason: over
      ? `Stage spent ${input.spent}, ${overspent} over its ${input.allowance} allowance; ${remaining} left for the rest.`
      : `Stage spent ${input.spent} of its ${input.allowance} allowance; ${remaining} left for the rest.`,
  };
}

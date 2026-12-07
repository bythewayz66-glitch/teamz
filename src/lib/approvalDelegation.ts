/**
 * Approval delegation — what happens when the Reviewer cannot answer.
 *
 * Gap. `lib/governance.ts` makes the Reviewer the SOLE approver of every
 * gated stage, and `canExecuteStage` blocks without a live approval. That is
 * correct, but it has no answer for the Reviewer being unreachable: the
 * approval sits `pending` until `runner-rhythm.ts` expires it at 12 h, the
 * stage re-asks, and the job is parked forever. A single-approver system with
 * no fallback is a single point of failure, and the code has no fallback.
 *
 * This module adds one, with the constraint the governance doc insists on:
 * a delegation is still a Reviewer decision, recorded as such, and it expires.
 * It never routes to Jesse and it never auto-approves.
 */

export interface Delegation {
  /** The agent the Reviewer delegated to. */
  delegateAgentId: string;
  /** Epoch ms the delegation was granted. */
  grantedAt: number;
  /** Epoch ms it stops being valid. */
  expiresAt: number;
  /** Stages it covers; empty means every gated stage. */
  stages: string[];
}

export const DELEGATION = {
  /** A delegation is short-lived by design. */
  maxMs: 4 * 60 * 60 * 1000,
  /** The Reviewer must be silent this long before a delegation may be used. */
  reviewerSilenceMs: 60 * 60 * 1000,
} as const;

export type DelegationCheck =
  | { allowed: true; delegateAgentId: string; reason: string }
  | { allowed: false; reason: string };

/**
 * May `delegation` decide this stage at `nowMs`? A delegation is only usable
 * when it is unexpired, covers the stage, and the Reviewer has actually been
 * silent long enough that the delegation is a fallback rather than a bypass.
 */
export function checkDelegation(input: {
  delegation: Delegation | null;
  stage: string;
  nowMs: number;
  reviewerLastSeenAt: number | null;
  reviewerSilenceMs?: number;
}): DelegationCheck {
  const silence = input.reviewerSilenceMs ?? DELEGATION.reviewerSilenceMs;
  if (!input.delegation) return { allowed: false, reason: 'No delegation is on record; the Reviewer must decide.' };
  const d = input.delegation;
  if (!d.delegateAgentId) return { allowed: false, reason: 'The delegation names no delegate.' };
  if (d.delegateAgentId === 'agent-reviewer') {
    return { allowed: false, reason: 'A delegation to the Reviewer itself is not a fallback.' };
  }
  if (input.nowMs >= d.expiresAt) {
    return { allowed: false, reason: `The delegation expired at ${new Date(d.expiresAt).toISOString()}.` };
  }
  if (d.stages.length > 0 && !d.stages.includes(input.stage)) {
    return { allowed: false, reason: `The delegation does not cover the ${input.stage} stage.` };
  }
  if (input.reviewerLastSeenAt === null) {
    return { allowed: false, reason: 'The Reviewer has never been seen, so silence cannot be measured.' };
  }
  const silentFor = input.nowMs - input.reviewerLastSeenAt;
  if (silentFor < silence) {
    return {
      allowed: false,
      reason: `The Reviewer was seen ${Math.round(silentFor / 60000)} min ago; a delegation needs ${Math.round(silence / 60000)} min of silence.`,
    };
  }
  return {
    allowed: true,
    delegateAgentId: d.delegateAgentId,
    reason: `The Reviewer has been silent ${Math.round(silentFor / 60000)} min; ${d.delegateAgentId} may decide the ${input.stage} stage until ${new Date(d.expiresAt).toISOString()}.`,
  };
}

/** A delegation longer than the maximum is clamped, never accepted as given. */
export function grantDelegation(input: {
  delegateAgentId: string;
  nowMs: number;
  durationMs: number;
  stages?: string[];
}): Delegation {
  if (!input.delegateAgentId) throw new Error('a delegation needs a delegate');
  if (input.delegateAgentId === 'agent-reviewer') throw new Error('the Reviewer cannot delegate to itself');
  if (!Number.isFinite(input.durationMs) || input.durationMs <= 0) throw new Error('durationMs must be positive');
  const duration = Math.min(input.durationMs, DELEGATION.maxMs);
  return {
    delegateAgentId: input.delegateAgentId,
    grantedAt: input.nowMs,
    expiresAt: input.nowMs + duration,
    stages: [...(input.stages ?? [])],
  };
}

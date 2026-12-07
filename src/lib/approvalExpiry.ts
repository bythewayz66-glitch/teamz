/**
 * Approval expiry policy — one TTL for every stage is the wrong shape.
 *
 * Gap. `scripts/runner-rhythm.ts` expires every approval at the same
 * `APPROVAL_TTL_MS` (12 h). A `document` publish and a `sell` stage that
 * spends money are not the same risk, and they are not the same urgency: a
 * 12 h window on a routine publish means the Reviewer's queue is full of
 * stale requests, while a 12 h window on a spend means a job that could have
 * been decided in an hour sits idle for half a day.
 *
 * This module gives each stage its own TTL, and makes the TTL a function of
 * what the stage does rather than of the stage's name alone.
 */

export interface TtlPolicy {
  /** Base TTL for the stage. */
  baseMs: number;
  /** Extra time granted when the stage is high-stakes (it deserves a slower decision). */
  highStakesExtraMs: number;
  /** The TTL never exceeds this. */
  maxMs: number;
}

export const TTL: TtlPolicy = {
  baseMs: 12 * 60 * 60 * 1000,
  highStakesExtraMs: 12 * 60 * 60 * 1000,
  maxMs: 48 * 60 * 60 * 1000,
};

/** Per-stage base TTLs. A stage not listed uses `TTL.baseMs`. */
export const STAGE_TTL_MS: Record<string, number> = {
  release: 24 * 60 * 60 * 1000,
  advertise: 24 * 60 * 60 * 1000,
  sell: 24 * 60 * 60 * 1000,
  document: 6 * 60 * 60 * 1000,
};

export interface ExpiryDecision {
  /** Epoch ms the approval expires. */
  expiresAt: number;
  ttlMs: number;
  reason: string;
}

/**
 * When does an approval requested at `requestedAt` expire? A high-stakes stage
 * gets the extra time on top of its base, capped at `maxMs`.
 */
export function expiryFor(input: {
  stage: string;
  requestedAt: number;
  highStakes: boolean;
  policy?: TtlPolicy;
  stageTtls?: Record<string, number>;
}): ExpiryDecision {
  const policy = input.policy ?? TTL;
  const stageTtls = input.stageTtls ?? STAGE_TTL_MS;
  if (!Number.isFinite(input.requestedAt)) throw new Error('requestedAt must be a finite timestamp');
  const base = stageTtls[input.stage] ?? policy.baseMs;
  const ttlMs = Math.min(policy.maxMs, base + (input.highStakes ? policy.highStakesExtraMs : 0));
  return {
    expiresAt: input.requestedAt + ttlMs,
    ttlMs,
    reason: `${input.stage}${input.highStakes ? ' (high-stakes)' : ''} expires after ${Math.round(ttlMs / 3_600_000)} h.`,
  };
}

/** Has an approval requested at `requestedAt` expired at `nowMs`? */
export function isExpired(input: { stage: string; requestedAt: number; nowMs: number; highStakes: boolean }): boolean {
  return input.nowMs >= expiryFor(input).expiresAt;
}

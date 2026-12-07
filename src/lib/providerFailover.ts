/**
 * Provider failover — the runner has one provider and no plan B.
 *
 * Gap. `scripts/runner-lib.ts` dispatches to whatever `endpointUrl` the agent
 * carries. When that provider returns 402 (out of credits) or 429, the run
 * fails and the stage retries against the same provider. `lib/metering.ts`
 * can *report* a provider as exhausted, but nothing on the dispatch path
 * chooses a different one. The fleet therefore stops when one provider does,
 * even when another is healthy.
 *
 * This module picks the provider to try, in order, from what is known about
 * each. It is a pure ranking: it never calls a provider and never assumes one
 * is healthy because it has not failed yet.
 */

export type ProviderState = 'healthy' | 'degraded' | 'exhausted' | 'unknown';

export interface ProviderCandidate {
  id: string;
  state: ProviderState;
  /** Epoch ms the state was last observed, or null when never observed. */
  observedAt: number | null;
  /** Relative cost, lower is cheaper; null when unknown. */
  costRank: number | null;
  /** True when the provider is keyless (no credential needed). */
  keyless: boolean;
}

export interface FailoverPlan {
  /** Providers to try, best first. Empty when none may be used. */
  order: string[];
  /** Providers excluded, with why. */
  excluded: Array<{ id: string; reason: string }>;
  reason: string;
}

export const FAILOVER = {
  /** An observation older than this is not evidence of health. */
  staleMs: 30 * 60 * 1000,
} as const;

const STATE_RANK: Record<ProviderState, number> = { healthy: 0, unknown: 1, degraded: 2, exhausted: 3 };

/**
 * Rank candidates. `exhausted` is always excluded — a provider that said it
 * has no credits will say so again. `degraded` is kept but ranked last, so it
 * is only used when nothing better exists. A stale `healthy` is downgraded to
 * `unknown`, because health that was true half an hour ago is not health now.
 */
export function planFailover(input: {
  candidates: ProviderCandidate[];
  nowMs: number;
  staleMs?: number;
  /** Providers already tried for this run, in order. */
  tried?: string[];
}): FailoverPlan {
  const staleMs = input.staleMs ?? FAILOVER.staleMs;
  const tried = new Set(input.tried ?? []);
  const excluded: Array<{ id: string; reason: string }> = [];
  const usable: Array<{ c: ProviderCandidate; rank: number }> = [];

  for (const c of input.candidates) {
    if (tried.has(c.id)) {
      excluded.push({ id: c.id, reason: 'Already tried for this run.' });
      continue;
    }
    if (c.state === 'exhausted') {
      excluded.push({ id: c.id, reason: 'Reported out of credits; it will refuse again.' });
      continue;
    }
    let state = c.state;
    if (state === 'healthy' && (c.observedAt === null || input.nowMs - c.observedAt > staleMs)) {
      state = 'unknown';
    }
    usable.push({ c: { ...c, state }, rank: STATE_RANK[state] });
  }

  usable.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    const ac = a.c.costRank ?? Number.POSITIVE_INFINITY;
    const bc = b.c.costRank ?? Number.POSITIVE_INFINITY;
    if (ac !== bc) return ac - bc;
    if (a.c.keyless !== b.c.keyless) return a.c.keyless ? -1 : 1;
    return a.c.id.localeCompare(b.c.id);
  });

  const order = usable.map((u) => u.c.id);
  return {
    order,
    excluded,
    reason:
      order.length === 0
        ? 'No provider may be used: every candidate is exhausted or already tried.'
        : `Try ${order.join(' → ')}; ${excluded.length} excluded.`,
  };
}

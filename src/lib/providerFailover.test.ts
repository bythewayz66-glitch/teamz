import { describe, expect, it } from 'vitest';
import { FAILOVER, planFailover, type ProviderCandidate } from './providerFailover';

const T0 = 1_700_000_000_000;

const p = (over: Partial<ProviderCandidate> = {}): ProviderCandidate => ({
  id: 'pollinations',
  state: 'healthy',
  observedAt: T0,
  costRank: 1,
  keyless: true,
  ...over,
});

describe('planFailover', () => {
  it('puts a healthy provider first', () => {
    const plan = planFailover({ candidates: [p({ id: 'b', state: 'degraded' }), p({ id: 'a' })], nowMs: T0 });
    expect(plan.order[0]).toBe('a');
  });

  it('excludes an exhausted provider', () => {
    const plan = planFailover({ candidates: [p({ id: 'dead', state: 'exhausted' }), p({ id: 'ok' })], nowMs: T0 });
    expect(plan.order).toEqual(['ok']);
    expect(plan.excluded[0].id).toBe('dead');
  });

  it('excludes a provider already tried this run', () => {
    const plan = planFailover({ candidates: [p({ id: 'a' }), p({ id: 'b' })], nowMs: T0, tried: ['a'] });
    expect(plan.order).toEqual(['b']);
  });

  it('downgrades a stale healthy to unknown', () => {
    const stale = p({ id: 'stale', observedAt: T0 - FAILOVER.staleMs - 1 });
    const fresh = p({ id: 'fresh', observedAt: T0 });
    const plan = planFailover({ candidates: [stale, fresh], nowMs: T0 });
    expect(plan.order[0]).toBe('fresh');
  });

  it('treats a never-observed healthy as unknown', () => {
    const plan = planFailover({ candidates: [p({ id: 'never', observedAt: null }), p({ id: 'seen' })], nowMs: T0 });
    expect(plan.order[0]).toBe('seen');
  });

  it('prefers the cheaper provider at the same state', () => {
    const plan = planFailover({ candidates: [p({ id: 'pricey', costRank: 9 }), p({ id: 'cheap', costRank: 1 })], nowMs: T0 });
    expect(plan.order[0]).toBe('cheap');
  });

  it('prefers a keyless provider when cost is unknown', () => {
    const plan = planFailover({
      candidates: [p({ id: 'keyed', costRank: null, keyless: false }), p({ id: 'keyless', costRank: null, keyless: true })],
      nowMs: T0,
    });
    expect(plan.order[0]).toBe('keyless');
  });

  it('returns an empty order when nothing may be used', () => {
    const plan = planFailover({ candidates: [p({ state: 'exhausted' })], nowMs: T0 });
    expect(plan.order).toEqual([]);
    expect(plan.reason).toContain('No provider');
  });

  it('keeps a degraded provider as a last resort', () => {
    const plan = planFailover({ candidates: [p({ id: 'deg', state: 'degraded' })], nowMs: T0 });
    expect(plan.order).toEqual(['deg']);
  });
});

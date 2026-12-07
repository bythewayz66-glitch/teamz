import { describe, expect, it } from 'vitest';
import { expiryFor, isExpired, STAGE_TTL_MS, TTL } from './approvalExpiry';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

describe('expiryFor', () => {
  it('uses the stage-specific TTL', () => {
    const e = expiryFor({ stage: 'document', requestedAt: T0, highStakes: false });
    expect(e.ttlMs).toBe(STAGE_TTL_MS.document);
  });

  it('falls back to the base TTL for an unlisted stage', () => {
    const e = expiryFor({ stage: 'design', requestedAt: T0, highStakes: false });
    expect(e.ttlMs).toBe(TTL.baseMs);
  });

  it('gives a high-stakes stage extra time', () => {
    const plain = expiryFor({ stage: 'release', requestedAt: T0, highStakes: false });
    const stakes = expiryFor({ stage: 'release', requestedAt: T0, highStakes: true });
    expect(stakes.ttlMs).toBe(plain.ttlMs + TTL.highStakesExtraMs);
  });

  it('never exceeds the maximum', () => {
    const e = expiryFor({ stage: 'release', requestedAt: T0, highStakes: true, policy: { baseMs: HOUR, highStakesExtraMs: 100 * HOUR, maxMs: 2 * HOUR } });
    expect(e.ttlMs).toBe(2 * HOUR);
  });

  it('computes the expiry from the request time', () => {
    const e = expiryFor({ stage: 'document', requestedAt: T0, highStakes: false });
    expect(e.expiresAt).toBe(T0 + STAGE_TTL_MS.document);
  });

  it('rejects a non-finite request time', () => {
    expect(() => expiryFor({ stage: 'document', requestedAt: Number.NaN, highStakes: false })).toThrow();
  });
});

describe('isExpired', () => {
  it('is false before the expiry and true at it', () => {
    const ttl = STAGE_TTL_MS.document;
    expect(isExpired({ stage: 'document', requestedAt: T0, nowMs: T0 + ttl - 1, highStakes: false })).toBe(false);
    expect(isExpired({ stage: 'document', requestedAt: T0, nowMs: T0 + ttl, highStakes: false })).toBe(true);
  });

  it('gives a high-stakes request longer before it expires', () => {
    const ttl = STAGE_TTL_MS.release;
    expect(isExpired({ stage: 'release', requestedAt: T0, nowMs: T0 + ttl + 1, highStakes: false })).toBe(true);
    expect(isExpired({ stage: 'release', requestedAt: T0, nowMs: T0 + ttl + 1, highStakes: true })).toBe(false);
  });
});

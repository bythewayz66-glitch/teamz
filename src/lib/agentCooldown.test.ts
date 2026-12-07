import { describe, expect, it } from 'vitest';
import { COOLDOWN, cooldownState, mayDispatch } from './agentCooldown';

const T0 = 1_700_000_000_000;
const MIN = 60_000;

describe('cooldownState', () => {
  it('does not cool an agent under the failure threshold', () => {
    const s = cooldownState({ failureTimes: [T0 - MIN, T0 - 2 * MIN], nowMs: T0 });
    expect(s.cooling).toBe(false);
    expect(s.failures).toBe(2);
  });

  it('cools an agent that crosses the threshold', () => {
    const s = cooldownState({ failureTimes: [T0 - MIN, T0 - 2 * MIN, T0 - 3 * MIN], nowMs: T0 });
    expect(s.cooling).toBe(true);
    expect(s.until).toBe(T0 + COOLDOWN.baseMs);
  });

  it('ignores failures outside the window', () => {
    const old = T0 - COOLDOWN.windowMs - MIN;
    const s = cooldownState({ failureTimes: [old, old, old, T0 - MIN], nowMs: T0 });
    expect(s.cooling).toBe(false);
    expect(s.failures).toBe(1);
  });

  it('grows the cooldown on each further trip', () => {
    const times = [T0 - MIN, T0 - 2 * MIN, T0 - 3 * MIN];
    const first = cooldownState({ failureTimes: times, nowMs: T0, trips: 0 });
    const second = cooldownState({ failureTimes: times, nowMs: T0, trips: 1 });
    expect(second.until! - T0).toBe((first.until! - T0) * 2);
  });

  it('never grows past the cap', () => {
    const times = [T0 - MIN, T0 - 2 * MIN, T0 - 3 * MIN];
    const s = cooldownState({ failureTimes: times, nowMs: T0, trips: 20 });
    expect(s.until! - T0).toBe(COOLDOWN.capMs);
  });

  it('rejects a nonsense threshold', () => {
    expect(() => cooldownState({ failureTimes: [], nowMs: T0, failuresToTrip: 0 })).toThrow();
  });
});

describe('mayDispatch', () => {
  it('blocks during the cooldown and allows after it', () => {
    const s = cooldownState({ failureTimes: [T0 - MIN, T0 - 2 * MIN, T0 - 3 * MIN], nowMs: T0 });
    expect(mayDispatch(s, T0 + 1)).toBe(false);
    expect(mayDispatch(s, s.until!)).toBe(true);
  });

  it('allows an agent that is not cooling', () => {
    const s = cooldownState({ failureTimes: [], nowMs: T0 });
    expect(mayDispatch(s, T0)).toBe(true);
  });
});

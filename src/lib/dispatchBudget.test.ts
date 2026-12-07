import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DAILY_DISPATCH_CAP,
  DispatchBudgetExhaustedError,
  consumeBudget,
  emptyDispatchBudget,
  hasBudget,
  isBudgetExhausted,
  remainingBudget,
  rollDispatchBudget,
  utcDayKey,
} from './dispatchBudget';

const T = (iso: string) => Date.parse(iso);

describe('dispatchBudget', () => {
  it('starts a fresh day at zero used with the default cap', () => {
    const b = emptyDispatchBudget(T('2026-12-06T10:00:00Z'));
    expect(b.day).toBe('2026-12-06');
    expect(b.used).toBe(0);
    expect(b.cap).toBe(DEFAULT_DAILY_DISPATCH_CAP);
    expect(remainingBudget(b)).toBe(DEFAULT_DAILY_DISPATCH_CAP);
    expect(hasBudget(b)).toBe(true);
  });

  it('utcDayKey uses the UTC date, not local', () => {
    // 23:30 in Denver (UTC-7) on Dec 6 is 06:30 UTC on Dec 7.
    expect(utcDayKey(T('2026-12-07T06:30:00Z'))).toBe('2026-12-07');
  });

  it('rolls over to a fresh counter at UTC midnight', () => {
    const before = { day: '2026-12-06', used: 90, cap: 90 };
    const after = rollDispatchBudget(before, T('2026-12-07T00:00:01Z'), 90);
    expect(after.day).toBe('2026-12-07');
    expect(after.used).toBe(0);
    expect(hasBudget(after)).toBe(true);
  });

  it('keeps the count within the same day and picks up a changed cap', () => {
    const before = { day: '2026-12-06', used: 40, cap: 90 };
    const after = rollDispatchBudget(before, T('2026-12-06T18:00:00Z'), 500);
    expect(after.used).toBe(40);
    expect(after.cap).toBe(500);
    expect(remainingBudget(after)).toBe(460);
  });

  it('consumes one unit per dispatch without mutating the input', () => {
    const b = emptyDispatchBudget(T('2026-12-06T10:00:00Z'), 3);
    const c1 = consumeBudget(b);
    const c2 = consumeBudget(c1);
    expect(b.used).toBe(0);
    expect(c1.used).toBe(1);
    expect(c2.used).toBe(2);
    expect(remainingBudget(c2)).toBe(1);
  });

  it('reports no budget once the cap is reached, never negative', () => {
    let b = emptyDispatchBudget(T('2026-12-06T10:00:00Z'), 2);
    b = consumeBudget(consumeBudget(b));
    expect(hasBudget(b)).toBe(false);
    expect(remainingBudget(b)).toBe(0);
    // A further consume cannot push remaining below zero.
    expect(remainingBudget(consumeBudget(b))).toBe(0);
  });

  it('normalizes a bad cap to the default and a bad used to zero', () => {
    const b = rollDispatchBudget({ day: '2026-12-06', used: -5, cap: Number.NaN }, T('2026-12-06T10:00:00Z'));
    expect(b.cap).toBe(DEFAULT_DAILY_DISPATCH_CAP);
    expect(b.used).toBe(0);
  });

  it('a zero cap means no dispatches at all', () => {
    const b = emptyDispatchBudget(T('2026-12-06T10:00:00Z'), 0);
    expect(hasBudget(b)).toBe(false);
  });

  it('DispatchBudgetExhaustedError is recognized as a deferral, not a failure', () => {
    const err = new DispatchBudgetExhaustedError({ day: '2026-12-06', used: 90, cap: 90 });
    expect(isBudgetExhausted(err)).toBe(true);
    expect(isBudgetExhausted(new Error('Pollinations 402'))).toBe(false);
    expect(err.message).toContain('90/90');
  });
});

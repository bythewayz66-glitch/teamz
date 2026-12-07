import { describe, expect, it } from 'vitest';
import { DEFAULT_STAGE_CAP, settleStage, stageAllowance } from './stageSpendCap';

describe('stageAllowance', () => {
  it('caps at the per-stage ceiling when there is plenty left', () => {
    const a = stageAllowance({ remaining: 1_000_000, stagesLeft: 4 });
    expect(a.allowance).toBe(DEFAULT_STAGE_CAP.perStage);
    expect(a.boundBy).toBe('per-stage');
  });

  it('caps at the share of what remains so later stages are not starved', () => {
    const a = stageAllowance({ remaining: 10_000, stagesLeft: 4 });
    expect(a.allowance).toBe(5_000);
    expect(a.boundBy).toBe('share-of-remaining');
  });

  it('never allows more than what is left, even with a full share', () => {
    const a = stageAllowance({ remaining: 100, stagesLeft: 1, cap: { perStage: 20_000, maxShareOfRemaining: 1 } });
    expect(a.allowance).toBe(100);
    expect(a.boundBy).toBe('share-of-remaining');
  });

  it('allows nothing when the budget is spent', () => {
    const a = stageAllowance({ remaining: 0, stagesLeft: 3 });
    expect(a.allowance).toBe(0);
    expect(a.boundBy).toBe('exhausted');
  });

  it('treats a negative remaining as spent, not as credit', () => {
    expect(stageAllowance({ remaining: -50, stagesLeft: 2 }).allowance).toBe(0);
  });

  it('rejects a nonsense share', () => {
    expect(() => stageAllowance({ remaining: 100, stagesLeft: 1, cap: { perStage: 10, maxShareOfRemaining: 0 } })).toThrow();
    expect(() => stageAllowance({ remaining: 100, stagesLeft: 1, cap: { perStage: 10, maxShareOfRemaining: 1.5 } })).toThrow();
  });

  it('rejects a non-finite remaining', () => {
    expect(() => stageAllowance({ remaining: Number.NaN, stagesLeft: 1 })).toThrow();
  });
});

describe('settleStage', () => {
  it('returns unspent allowance to the pool', () => {
    const s = settleStage({ allowance: 5_000, spent: 1_200, remainingBefore: 10_000 });
    expect(s.remaining).toBe(8_800);
    expect(s.over).toBe(false);
    expect(s.overspent).toBe(0);
  });

  it('reports an overspend rather than hiding it', () => {
    const s = settleStage({ allowance: 1_000, spent: 1_500, remainingBefore: 10_000 });
    expect(s.over).toBe(true);
    expect(s.overspent).toBe(500);
    expect(s.remaining).toBe(8_500);
  });

  it('never reports a negative remaining', () => {
    const s = settleStage({ allowance: 1_000, spent: 9_000, remainingBefore: 2_000 });
    expect(s.remaining).toBe(0);
  });

  it('rejects a negative spend', () => {
    expect(() => settleStage({ allowance: 10, spent: -1, remainingBefore: 10 })).toThrow();
  });
});

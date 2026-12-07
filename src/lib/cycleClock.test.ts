import { describe, expect, it } from 'vitest';
import {
  CYCLE,
  compareCycleRules,
  cycleFloorMs,
  cycleLengthChained,
  cycleLengthIntervalRule,
  cyclesPerDayChained,
  cyclesPerDayIntervalRule,
  describeCycle,
  isCycleStalled,
  nextStageDueAt,
  type CycleClockState,
} from './cycleClock';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The job `docs/RHYTHM.md` names: three stages, hourly. */
const THREE_STAGE_HOURLY = { stages: 3, intervalMs: HOUR };

describe('cycleClock — the 8-vs-20 claim', () => {
  it('today’s rule gives a 3-stage hourly job 8 cycles a day, not 24', () => {
    // Each stage waits its own interval, so one cycle costs 3 h.
    expect(cycleLengthIntervalRule(THREE_STAGE_HOURLY)).toBe(3 * HOUR);
    expect(cyclesPerDayIntervalRule(THREE_STAGE_HOURLY)).toBe(8);
  });

  it('the chained rule gives the same job 20 cycles a day', () => {
    // 3 stages x 24 min = 72 min, which beats the 1 h floor.
    expect(cycleFloorMs(3)).toBe(72 * MIN);
    expect(cycleLengthChained(THREE_STAGE_HOURLY)).toBe(72 * MIN);
    expect(cyclesPerDayChained(THREE_STAGE_HOURLY)).toBe(20);
  });

  it('states the difference as 8 vs 20, a 2.5x gain', () => {
    const c = compareCycleRules(THREE_STAGE_HOURLY);
    expect(c.intervalRule.cyclesPerDay).toBe(8);
    expect(c.chainedRule.cyclesPerDay).toBe(20);
    expect(c.extraCyclesPerDay).toBe(12);
    expect(c.gain).toBe(2.5);
  });

  it('the two rules agree on the arithmetic a reader can redo by hand', () => {
    // 24 h / 3 h = 8.  24 h / 72 min = 20.  Both exact, no rounding involved.
    expect(DAY / (3 * HOUR)).toBe(8);
    expect(DAY / (72 * MIN)).toBe(20);
  });

  it('the gain is not a constant — and it does not grow monotonically', () => {
    const two = compareCycleRules({ stages: 2, intervalMs: HOUR });
    const three = compareCycleRules({ stages: 3, intervalMs: HOUR });
    const four = compareCycleRules({ stages: 4, intervalMs: HOUR });
    // 2 stages: 2 h/cycle = 12/day vs max(1h, 48min)=1h = 24/day -> +12
    expect(two.intervalRule.cyclesPerDay).toBe(12);
    expect(two.chainedRule.cyclesPerDay).toBe(24);
    expect(two.extraCyclesPerDay).toBe(12);
    // 3 stages: 3 h/cycle = 8/day vs 72 min = 20/day -> +12
    expect(three.extraCyclesPerDay).toBe(12);
    // 4 stages: 4 h/cycle = 6/day vs 96 min = 15/day -> +9
    expect(four.intervalRule.cyclesPerDay).toBe(6);
    expect(four.chainedRule.cyclesPerDay).toBe(15);
    expect(four.extraCyclesPerDay).toBe(9);
    // The extra cycles peak at 2-3 stages and fall after, because the stage
    // budget starts to dominate the floor. Worth knowing before promising
    // "more stages, more throughput".
    expect(four.extraCyclesPerDay).toBeLessThan(three.extraCyclesPerDay);
  });

  it('a single-stage job is unchanged — the defect is stage pacing, not the interval', () => {
    const one = compareCycleRules({ stages: 1, intervalMs: HOUR });
    expect(one.intervalRule.cyclesPerDay).toBe(24);
    expect(one.chainedRule.cyclesPerDay).toBe(24);
    expect(one.extraCyclesPerDay).toBe(0);
    expect(one.gain).toBe(1);
  });

  it('the floor wins when the stages are cheap', () => {
    // 2 stages x 5 min = 10 min, but a cycle never runs faster than the floor.
    expect(cycleFloorMs(2, 5 * MIN, HOUR)).toBe(HOUR);
    expect(cyclesPerDayChained({ stages: 2, intervalMs: HOUR }, 5 * MIN, HOUR)).toBe(24);
  });

  it('a slow stage budget can make the chained rule no better than today', () => {
    // 3 stages x 2 h = 6 h/cycle, worse than the 3 h interval rule.
    const c = compareCycleRules(THREE_STAGE_HOURLY, 2 * HOUR, HOUR);
    expect(c.chainedRule.cyclesPerDay).toBe(4);
    expect(c.intervalRule.cyclesPerDay).toBe(8);
    expect(c.extraCyclesPerDay).toBe(-4);
    expect(c.gain).toBe(0.5);
  });

  it('reports null gain rather than dividing by zero', () => {
    // A 3-stage job on a 9 h interval: 27 h/cycle, so zero cycles a day.
    const c = compareCycleRules({ stages: 3, intervalMs: 9 * HOUR });
    expect(c.intervalRule.cyclesPerDay).toBe(0);
    expect(c.gain).toBeNull();
  });

  it('rejects nonsense plans instead of returning a plausible number', () => {
    expect(() => cycleLengthIntervalRule({ stages: 0, intervalMs: HOUR })).toThrow();
    expect(() => cycleLengthIntervalRule({ stages: 1.5, intervalMs: HOUR })).toThrow();
    expect(() => cycleLengthIntervalRule({ stages: 3, intervalMs: 0 })).toThrow();
    expect(() => cycleFloorMs(3, 0)).toThrow();
    expect(() => cycleFloorMs(3, MIN, -1)).toThrow();
  });

  it('names its thresholds so a spot-check can recompute them', () => {
    expect(CYCLE.stageBudgetMs).toBe(24 * MIN);
    expect(CYCLE.minCycleMs).toBe(HOUR);
  });
});

describe('cycleClock — where a job is inside its cycle', () => {
  const T0 = Date.parse('2026-12-06T10:00:00Z');

  it('a cycle that has not started is due immediately', () => {
    const s: CycleClockState = { cycleStartedAt: null, lastStageCompletedAt: null, stagesDone: 0 };
    expect(nextStageDueAt(s, THREE_STAGE_HOURLY)).toBe(0);
  });

  it('mid-cycle the next stage is due as soon as the last one finished', () => {
    const s: CycleClockState = {
      cycleStartedAt: T0,
      lastStageCompletedAt: T0 + 20 * MIN,
      stagesDone: 1,
    };
    expect(nextStageDueAt(s, THREE_STAGE_HOURLY)).toBe(T0 + 20 * MIN);
  });

  it('at the cycle boundary the floor applies, not the interval', () => {
    const s: CycleClockState = {
      cycleStartedAt: T0,
      lastStageCompletedAt: T0 + 70 * MIN,
      stagesDone: 3,
    };
    // Floor is T0 + 72 min, which is later than the last stage finished.
    expect(nextStageDueAt(s, THREE_STAGE_HOURLY)).toBe(T0 + 72 * MIN);
  });

  it('a cycle that overran its floor starts the next one immediately', () => {
    const s: CycleClockState = {
      cycleStartedAt: T0,
      lastStageCompletedAt: T0 + 100 * MIN,
      stagesDone: 3,
    };
    expect(nextStageDueAt(s, THREE_STAGE_HOURLY)).toBe(T0 + 100 * MIN);
  });

  it('flags a cycle that has been open longer than the interval rule allows', () => {
    const s: CycleClockState = {
      cycleStartedAt: T0,
      lastStageCompletedAt: T0 + 20 * MIN,
      stagesDone: 1,
    };
    // Interval rule says 3 h; at 2 h it is not yet stalled, at 4 h it is.
    expect(isCycleStalled(s, THREE_STAGE_HOURLY, T0 + 2 * HOUR)).toBe(false);
    expect(isCycleStalled(s, THREE_STAGE_HOURLY, T0 + 4 * HOUR)).toBe(true);
  });

  it('a finished cycle is never reported as stalled', () => {
    const s: CycleClockState = {
      cycleStartedAt: T0,
      lastStageCompletedAt: T0 + 70 * MIN,
      stagesDone: 3,
    };
    expect(isCycleStalled(s, THREE_STAGE_HOURLY, T0 + 10 * HOUR)).toBe(false);
  });

  it('describes the comparison in one log line', () => {
    const line = describeCycle(THREE_STAGE_HOURLY);
    expect(line).toContain('3-stage job at 60 min');
    expect(line).toContain('interval rule 8/day');
    expect(line).toContain('chained rule 20/day');
  });
});

/**
 * The Reviewer judgment quota meter.
 *
 * Pins the 5/hour rule: the cap blocks, the item waits for a real time, and
 * nothing is ever auto-approved to clear a queue.
 */
import { describe, expect, it } from 'vitest';
import {
  countJudgmentCalls,
  decisionsInWindow,
  fleetQuota,
  JUDGMENT_QUOTA_PER_HOUR,
  JUDGMENT_WINDOW_MS,
  quotaState,
  type JudgmentRecord,
} from './reviewerQuota';

const NOW = 1_700_000_000_000;
const MIN = 60_000;

const rec = (reviewerId: string, minutesAgo: number): JudgmentRecord => ({
  reviewerId,
  at: NOW - minutesAgo * MIN,
});

describe('decisionsInWindow', () => {
  it('counts only this reviewer inside the hour, oldest first', () => {
    const list = [rec('r1', 10), rec('r1', 50), rec('r1', 90), rec('r2', 5)];
    expect(decisionsInWindow(list, 'r1', NOW)).toEqual([NOW - 50 * MIN, NOW - 10 * MIN]);
  });
});

describe('countJudgmentCalls', () => {
  it('matches the window count', () => {
    const list = [rec('r1', 10), rec('r1', 20), rec('r1', 70)];
    expect(countJudgmentCalls(list, 'r1', NOW)).toBe(2);
  });
});

describe('quotaState', () => {
  it('allows under the cap and reports what is left', () => {
    const s = quotaState([rec('r1', 10), rec('r1', 20)], 'r1', NOW);
    expect(s.allowed).toBe(true);
    expect(s.used).toBe(2);
    expect(s.remaining).toBe(JUDGMENT_QUOTA_PER_HOUR - 2);
    expect(s.nextSlotAt).toBeNull();
  });

  it('refuses at the cap and names when the next slot frees', () => {
    const list = [1, 2, 3, 4, 5].map((m) => rec('r1', m * 5));
    const s = quotaState(list, 'r1', NOW);
    expect(s.allowed).toBe(false);
    expect(s.used).toBe(5);
    expect(s.remaining).toBe(0);
    // The oldest (25 min ago) leaves the window at NOW - 25min + 1h.
    expect(s.nextSlotAt).toBe(NOW - 25 * MIN + JUDGMENT_WINDOW_MS);
    expect(s.reason).toContain('never auto-approved');
  });

  it('frees a slot once the oldest decision ages out', () => {
    const list = [rec('r1', 61), rec('r1', 10), rec('r1', 20), rec('r1', 30), rec('r1', 40)];
    const s = quotaState(list, 'r1', NOW);
    expect(s.allowed).toBe(true);
    expect(s.used).toBe(4);
  });

  it('is per reviewer — one reviewer at the cap does not block another', () => {
    const list = [1, 2, 3, 4, 5].map((m) => rec('r1', m * 5));
    expect(quotaState(list, 'r1', NOW).allowed).toBe(false);
    expect(quotaState(list, 'r2', NOW).allowed).toBe(true);
  });

  it('honours a custom cap', () => {
    const list = [rec('r1', 5), rec('r1', 10)];
    expect(quotaState(list, 'r1', NOW, 2).allowed).toBe(false);
    expect(quotaState(list, 'r1', NOW, 3).allowed).toBe(true);
  });

  it('rejects a nonsense cap', () => {
    expect(() => quotaState([], 'r1', NOW, 0)).toThrow(/positive integer/);
  });
});

describe('fleetQuota', () => {
  it('reports how many reviewers can decide and the total headroom', () => {
    const list = [1, 2, 3, 4, 5].map((m) => rec('r1', m * 5));
    const f = fleetQuota(list, ['r1', 'r2', 'r3'], NOW);
    expect(f.available).toBe(2);
    expect(f.totalRemaining).toBe(JUDGMENT_QUOTA_PER_HOUR * 2);
    expect(f.states).toHaveLength(3);
  });
});

/**
 * The approval re-ask cap.
 *
 * Pins the difference between "expire once and ask again" (correct) and
 * "expire and ask again forever" (a livelock that burns the Reviewer quota).
 */
import { describe, expect, it } from 'vitest';
import { canReask, reaskTimestamps, REASK } from './approvalReaskCap';
import type { ApprovalRequest } from './governance';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

function approval(over: Partial<ApprovalRequest> = {}): ApprovalRequest {
  return {
    id: `appr-${Math.random().toString(36).slice(2, 8)}`,
    jobId: 'job-a',
    jobName: 'Job A',
    stage: 'release',
    reason: 'needs a decision',
    requestedAt: T0,
    status: 'pending',
    decidedAt: null,
    consumedAt: null,
    ...over,
  };
}

const expired = (at: number, over: Partial<ApprovalRequest> = {}) =>
  approval({ status: 'pending', expiredAt: at, ...over });

describe('reaskTimestamps', () => {
  it('counts only expiries of this job + stage inside the window', () => {
    const list = [
      expired(T0 - 1 * HOUR),
      expired(T0 - 2 * HOUR),
      expired(T0 - 30 * HOUR), // outside the 24 h window
      expired(T0 - 1 * HOUR, { jobId: 'job-b' }),
      expired(T0 - 1 * HOUR, { stage: 'sell' }),
      approval({ status: 'denied', decidedAt: T0 - HOUR }), // never a re-ask
      approval({ status: 'approved', decidedAt: T0 - HOUR, consumedAt: T0 - HOUR }),
    ];
    expect(reaskTimestamps(list, 'job-a', 'release', T0)).toEqual([T0 - 2 * HOUR, T0 - 1 * HOUR]);
  });

  it('returns them oldest first regardless of array order', () => {
    const list = [expired(T0 - 1 * HOUR), expired(T0 - 5 * HOUR), expired(T0 - 3 * HOUR)];
    expect(reaskTimestamps(list, 'job-a', 'release', T0)).toEqual([
      T0 - 5 * HOUR,
      T0 - 3 * HOUR,
      T0 - 1 * HOUR,
    ]);
  });
});

describe('canReask', () => {
  it('allows the first ask with no expiry history', () => {
    const s = canReask([], 'job-a', 'release', T0);
    expect(s.allowed).toBe(true);
    expect(s.reasks).toBe(0);
    expect(s.nextEligibleAt).toBeNull();
    expect(s.reason).toContain('first ask');
  });

  it('allows re-asks up to the cap', () => {
    const one = canReask([expired(T0 - HOUR)], 'job-a', 'release', T0);
    expect(one.allowed).toBe(true);
    expect(one.reasks).toBe(1);
    expect(one.reason).toContain('re-ask 2 of 2');
  });

  it('refuses at the cap and names when a slot frees', () => {
    const list = [expired(T0 - 5 * HOUR), expired(T0 - 2 * HOUR)];
    const s = canReask(list, 'job-a', 'release', T0);
    expect(s.allowed).toBe(false);
    expect(s.reasks).toBe(2);
    expect(s.cap).toBe(REASK.maxReasks);
    // The oldest (T0-5h) leaves the window at T0-5h+24h.
    expect(s.nextEligibleAt).toBe(T0 - 5 * HOUR + REASK.windowMs);
    expect(s.reason).toContain('escalate to Dreamz');
  });

  it('frees a slot once the oldest expiry ages out', () => {
    const list = [expired(T0 - 25 * HOUR), expired(T0 - 2 * HOUR)];
    const s = canReask(list, 'job-a', 'release', T0);
    expect(s.allowed).toBe(true);
    expect(s.reasks).toBe(1);
  });

  it('honours a custom cap and window', () => {
    const list = [expired(T0 - HOUR)];
    expect(canReask(list, 'job-a', 'release', T0, 1, 24 * HOUR).allowed).toBe(false);
    expect(canReask(list, 'job-a', 'release', T0, 3, 24 * HOUR).allowed).toBe(true);
    expect(canReask(list, 'job-a', 'release', T0, 2, 30 * 60_000).allowed).toBe(true);
  });

  it('rejects a nonsense cap', () => {
    expect(() => canReask([], 'job-a', 'release', T0, -1)).toThrow(/non-negative integer/);
    expect(() => canReask([], 'job-a', 'release', T0, 1.5)).toThrow(/non-negative integer/);
  });
});

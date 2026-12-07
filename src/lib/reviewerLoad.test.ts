import { describe, expect, it } from 'vitest';
import { LOAD, projectLoad } from './reviewerLoad';

const HOUR = 3_600_000;

describe('projectLoad', () => {
  it('projects a draining queue', () => {
    const p = projectLoad({ queued: 10, arrivedInWindow: 2, windowMs: HOUR, perHour: 5 });
    expect(p.growing).toBe(false);
    expect(p.drainHours).toBeCloseTo(10 / 3, 5);
  });

  it('reports a growing queue as never draining, not as a huge number', () => {
    const p = projectLoad({ queued: 10, arrivedInWindow: 10, windowMs: HOUR, perHour: 5 });
    expect(p.growing).toBe(true);
    expect(p.drainHours).toBeNull();
    expect(p.reason).toContain('never drains');
  });

  it('treats arrivals equal to service as growing', () => {
    const p = projectLoad({ queued: 5, arrivedInWindow: 5, windowMs: HOUR, perHour: 5 });
    expect(p.growing).toBe(true);
  });

  it('scales the arrival rate to the window', () => {
    const p = projectLoad({ queued: 0, arrivedInWindow: 1, windowMs: 2 * HOUR, perHour: 5 });
    expect(p.arrivalPerHour).toBeCloseTo(0.5, 5);
  });

  it('clears an empty queue immediately', () => {
    const p = projectLoad({ queued: 0, arrivedInWindow: 0, windowMs: HOUR, perHour: 5 });
    expect(p.drainHours).toBe(0);
  });

  it('rejects a non-positive window', () => {
    expect(() => projectLoad({ queued: 1, arrivedInWindow: 1, windowMs: 0, perHour: 5 })).toThrow();
  });

  it('rejects a non-positive quota', () => {
    expect(() => projectLoad({ queued: 1, arrivedInWindow: 1, windowMs: HOUR, perHour: 0 })).toThrow();
  });

  it('exposes the Reviewer quota', () => {
    expect(LOAD.reviewerPerHour).toBe(5);
  });
});

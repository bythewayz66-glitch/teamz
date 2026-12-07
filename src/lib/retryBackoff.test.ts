import { describe, expect, it } from 'vitest';
import { BACKOFF, mayRetryNow, nextAttemptAt } from './retryBackoff';

const T0 = 1_700_000_000_000;

describe('nextAttemptAt', () => {
  it('waits the base delay after the first failure', () => {
    const d = nextAttemptAt({ attempts: 1, lastFailedAt: T0 });
    expect(d.delayMs).toBe(BACKOFF.baseMs);
    expect(d.at).toBe(T0 + BACKOFF.baseMs);
    expect(d.exhausted).toBe(false);
  });

  it('doubles the delay on each further failure', () => {
    expect(nextAttemptAt({ attempts: 2, lastFailedAt: T0 }).delayMs).toBe(BACKOFF.baseMs * 2);
    expect(nextAttemptAt({ attempts: 3, lastFailedAt: T0 }).delayMs).toBe(BACKOFF.baseMs * 4);
  });

  it('never grows past the cap', () => {
    const d = nextAttemptAt({ attempts: 4, lastFailedAt: T0, baseMs: 60_000, capMs: 120_000, maxAttempts: 10 });
    expect(d.delayMs).toBe(120_000);
  });

  it('stops retrying once the attempt budget is spent', () => {
    const d = nextAttemptAt({ attempts: BACKOFF.maxAttempts, lastFailedAt: T0 });
    expect(d.exhausted).toBe(true);
    expect(d.at).toBeNull();
    expect(d.delayMs).toBeNull();
  });

  it('is deterministic — the same input gives the same time', () => {
    const a = nextAttemptAt({ attempts: 2, lastFailedAt: T0 });
    const b = nextAttemptAt({ attempts: 2, lastFailedAt: T0 });
    expect(a.at).toBe(b.at);
  });

  it('rejects a negative attempt count', () => {
    expect(() => nextAttemptAt({ attempts: -1, lastFailedAt: T0 })).toThrow();
  });

  it('rejects a cap below the base', () => {
    expect(() => nextAttemptAt({ attempts: 1, lastFailedAt: T0, baseMs: 100, capMs: 50 })).toThrow();
  });
});

describe('mayRetryNow', () => {
  it('is false before the retry time and true at it', () => {
    const d = nextAttemptAt({ attempts: 1, lastFailedAt: T0 });
    expect(mayRetryNow(d, T0 + 1)).toBe(false);
    expect(mayRetryNow(d, T0 + BACKOFF.baseMs)).toBe(true);
  });

  it('is false when the retry budget is exhausted', () => {
    const d = nextAttemptAt({ attempts: BACKOFF.maxAttempts, lastFailedAt: T0 });
    expect(mayRetryNow(d, T0 + 10 * BACKOFF.capMs)).toBe(false);
  });
});

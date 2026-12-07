import { describe, expect, it } from 'vitest';
import { nextToAnswer, rankApprovals, type PendingApproval } from './approvalQueue';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const a = (over: Partial<PendingApproval> = {}): PendingApproval => ({
  id: 'appr-1',
  jobId: 'job-a',
  stage: 'document',
  requestedAt: T0 - HOUR,
  highStakes: false,
  stagesBehind: 0,
  ...over,
});

describe('rankApprovals', () => {
  it('ranks a high-stakes request above a routine one', () => {
    const out = rankApprovals([a({ id: 'routine' }), a({ id: 'stakes', highStakes: true })], T0);
    expect(out[0].id).toBe('stakes');
  });

  it('ranks a request that unblocks more stages higher', () => {
    const out = rankApprovals([a({ id: 'one', stagesBehind: 1 }), a({ id: 'many', stagesBehind: 4 })], T0);
    expect(out[0].id).toBe('many');
  });

  it('ranks a longer wait higher when the rest is equal', () => {
    const out = rankApprovals([a({ id: 'new', requestedAt: T0 - HOUR }), a({ id: 'old', requestedAt: T0 - 10 * HOUR })], T0);
    expect(out[0].id).toBe('old');
  });

  it('breaks a full tie by the earlier request', () => {
    const out = rankApprovals([a({ id: 'b', requestedAt: T0 - HOUR }), a({ id: 'a', requestedAt: T0 - HOUR })], T0);
    expect(out[0].id).toBe('b');
  });

  it('explains why each request is where it is', () => {
    const out = rankApprovals([a({ highStakes: true, stagesBehind: 2 })], T0);
    expect(out[0].reason).toContain('high-stakes');
    expect(out[0].reason).toContain('unblocks 2 stages');
  });

  it('rejects a non-finite clock', () => {
    expect(() => rankApprovals([a()], Number.NaN)).toThrow();
  });
});

describe('nextToAnswer', () => {
  it('returns at most the quota', () => {
    const out = nextToAnswer([a({ id: '1' }), a({ id: '2' }), a({ id: '3' })], T0, 2);
    expect(out).toHaveLength(2);
  });

  it('returns nothing for a zero quota', () => {
    expect(nextToAnswer([a()], T0, 0)).toEqual([]);
  });

  it('rejects a negative quota', () => {
    expect(() => nextToAnswer([a()], T0, -1)).toThrow();
  });
});

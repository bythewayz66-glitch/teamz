import { describe, expect, it } from 'vitest';
import { orderByPriority, PRIORITY, scoreJob, type PriorityInput } from './jobPriority';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const job = (over: Partial<PriorityInput> = {}): PriorityInput => ({
  id: 'job-a',
  lastRunAt: T0 - HOUR,
  createdAt: T0 - 10 * HOUR,
  currentStageIndex: 0,
  stageCount: 4,
  awaitingApproval: false,
  ...over,
});

describe('scoreJob', () => {
  it('scores a job that has waited longer above one that just ran', () => {
    const old = scoreJob(job({ id: 'old', lastRunAt: T0 - 10 * HOUR }), T0);
    const fresh = scoreJob(job({ id: 'fresh', lastRunAt: T0 - HOUR }), T0);
    expect(old.score).toBeGreaterThan(fresh.score);
  });

  it('scores a job closer to done above one that has not started', () => {
    const near = scoreJob(job({ id: 'near', currentStageIndex: 3 }), T0);
    const early = scoreJob(job({ id: 'early', currentStageIndex: 0 }), T0);
    expect(near.score).toBeGreaterThan(early.score);
  });

  it('puts a job awaiting approval far below every runnable job', () => {
    const blocked = scoreJob(job({ awaitingApproval: true }), T0);
    const runnable = scoreJob(job({ lastRunAt: T0 }), T0);
    expect(blocked.score).toBe(PRIORITY.awaitingApprovalPenalty);
    expect(blocked.dominant).toBe('blocked');
    expect(blocked.score).toBeLessThan(runnable.score);
  });

  it('uses createdAt when the job has never run', () => {
    const s = scoreJob(job({ lastRunAt: null, createdAt: T0 - 5 * HOUR }), T0);
    expect(s.score).toBeGreaterThan(0);
  });

  it('rejects a stage index outside the job', () => {
    expect(() => scoreJob(job({ currentStageIndex: 9 }), T0)).toThrow();
  });

  it('rejects a job with no stages', () => {
    expect(() => scoreJob(job({ stageCount: 0 }), T0)).toThrow();
  });
});

describe('orderByPriority', () => {
  it('orders highest score first', () => {
    const out = orderByPriority(
      [job({ id: 'a', lastRunAt: T0 - HOUR }), job({ id: 'b', lastRunAt: T0 - 20 * HOUR })],
      T0,
    );
    expect(out[0].id).toBe('b');
  });

  it('breaks ties by id so the order is stable', () => {
    const out = orderByPriority([job({ id: 'z' }), job({ id: 'a' })], T0);
    expect(out.map((o) => o.id)).toEqual(['a', 'z']);
  });

  it('keeps blocked jobs last', () => {
    const out = orderByPriority([job({ id: 'blocked', awaitingApproval: true }), job({ id: 'run' })], T0);
    expect(out[out.length - 1].id).toBe('blocked');
  });
});

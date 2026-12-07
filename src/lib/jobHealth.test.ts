import { describe, expect, it } from 'vitest';
import { JOB_HEALTH, jobHealth, stalledJobs, type JobHealthInput } from './jobHealth';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const job = (over: Partial<JobHealthInput> = {}): JobHealthInput => ({
  id: 'job-a',
  name: 'Job A',
  status: 'active',
  enabled: true,
  currentStageIndex: 1,
  stageCount: 4,
  lastRunAt: T0 - HOUR,
  createdAt: T0 - 10 * HOUR,
  expectedGapMs: HOUR,
  ...over,
});

describe('jobHealth', () => {
  it('reports finished when every stage is complete', () => {
    expect(jobHealth(job({ currentStageIndex: 4 }), T0).state).toBe('finished');
  });

  it('reports blocked when awaiting approval', () => {
    expect(jobHealth(job({ status: 'awaiting_approval' }), T0).state).toBe('blocked');
  });

  it('reports waiting when paused', () => {
    expect(jobHealth(job({ status: 'paused' }), T0).state).toBe('waiting');
  });

  it('reports stalled when the job is marked failed', () => {
    expect(jobHealth(job({ status: 'failed' }), T0).state).toBe('stalled');
  });

  it('reports waiting when disabled', () => {
    expect(jobHealth(job({ enabled: false }), T0).state).toBe('waiting');
  });

  it('reports stalled when idle past the stall factor of its schedule', () => {
    const h = jobHealth(job({ lastRunAt: T0 - HOUR * (JOB_HEALTH.stallFactor + 1) }), T0);
    expect(h.state).toBe('stalled');
    expect(h.reason).toContain('schedule');
  });

  it('reports waiting when idle inside its schedule', () => {
    expect(jobHealth(job({ lastRunAt: T0 - HOUR }), T0).state).toBe('waiting');
  });

  it('never calls a manual job stalled — it has no deadline', () => {
    const h = jobHealth(job({ expectedGapMs: null, lastRunAt: T0 - 30 * 24 * HOUR }), T0);
    expect(h.state).toBe('waiting');
    expect(h.reason).toContain('manual');
  });

  it('measures idle from creation when the job never ran', () => {
    const h = jobHealth(job({ lastRunAt: null, createdAt: T0 - 5 * HOUR }), T0);
    expect(h.idleMs).toBe(5 * HOUR);
  });

  it('rejects a non-finite clock', () => {
    expect(() => jobHealth(job(), Number.NaN)).toThrow();
  });
});

describe('stalledJobs', () => {
  it('returns only stalled jobs, worst first', () => {
    const out = stalledJobs(
      [
        job({ id: 'ok', lastRunAt: T0 - HOUR }),
        job({ id: 'bad', lastRunAt: T0 - 20 * HOUR }),
        job({ id: 'worse', lastRunAt: T0 - 40 * HOUR }),
      ],
      T0,
    );
    expect(out.map((h) => h.id)).toEqual(['worse', 'bad']);
  });

  it('is empty when nothing is stalled', () => {
    expect(stalledJobs([job()], T0)).toEqual([]);
  });
});

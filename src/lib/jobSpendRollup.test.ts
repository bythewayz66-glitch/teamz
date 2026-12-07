import { describe, expect, it } from 'vitest';
import { attributeJobCost, topSpenders, type RunUsage } from './jobSpendRollup';

const u = (over: Partial<RunUsage> = {}): RunUsage => ({
  jobId: 'job-a',
  stage: 'build',
  agentId: 'agent-a',
  tokens: 100,
  calls: 1,
  at: 1_700_000_000_000,
  ...over,
});

describe('attributeJobCost', () => {
  it("sums a job's runs", () => {
    const out = attributeJobCost([u({ tokens: 100 }), u({ tokens: 50 })]);
    expect(out[0].tokens).toBe(150);
    expect(out[0].runs).toBe(2);
  });

  it('keeps jobs separate', () => {
    const out = attributeJobCost([u({ jobId: 'a', tokens: 100 }), u({ jobId: 'b', tokens: 20 })]);
    expect(out.find((c) => c.jobId === 'a')!.tokens).toBe(100);
    expect(out.find((c) => c.jobId === 'b')!.tokens).toBe(20);
  });

  it('names the stage that spent the most', () => {
    const out = attributeJobCost([u({ stage: 'design', tokens: 10 }), u({ stage: 'build', tokens: 90 })]);
    expect(out[0].topStage).toBe('build');
  });

  it('sorts the biggest spender first', () => {
    const out = attributeJobCost([u({ jobId: 'small', tokens: 1 }), u({ jobId: 'big', tokens: 1000 })]);
    expect(out[0].jobId).toBe('big');
  });

  it('reports a job that spent nothing honestly', () => {
    const out = attributeJobCost([u({ tokens: 0 })]);
    expect(out[0].reason).toContain('no token use');
  });

  it('rejects a negative token count rather than absorbing it', () => {
    expect(() => attributeJobCost([u({ tokens: -1 })])).toThrow();
  });

  it('rejects a non-finite call count', () => {
    expect(() => attributeJobCost([u({ calls: Number.NaN })])).toThrow();
  });

  it('returns nothing for no usage', () => {
    expect(attributeJobCost([])).toEqual([]);
  });
});

describe('topSpenders', () => {
  it('returns the jobs that account for the requested share', () => {
    const costs = attributeJobCost([u({ jobId: 'a', tokens: 80 }), u({ jobId: 'b', tokens: 15 }), u({ jobId: 'c', tokens: 5 })]);
    const top = topSpenders(costs, 0.8);
    expect(top.map((c) => c.jobId)).toEqual(['a']);
  });

  it('returns nothing when nothing was spent', () => {
    expect(topSpenders(attributeJobCost([u({ tokens: 0 })]), 0.5)).toEqual([]);
  });

  it('rejects a nonsense share', () => {
    expect(() => topSpenders([], 0)).toThrow();
    expect(() => topSpenders([], 1.1)).toThrow();
  });
});

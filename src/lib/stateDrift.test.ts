import { describe, expect, it } from 'vitest';
import { detectDrift, rewindRisk, type JobFingerprint } from './stateDrift';

const fp = (over: Partial<JobFingerprint> = {}): JobFingerprint => ({
  id: 'job-a',
  currentStageIndex: 1,
  status: 'active',
  runCount: 2,
  updatedAt: 1000,
  ...over,
});

describe('detectDrift', () => {
  it('reports in sync when memory and disk agree', () => {
    const r = detectDrift([fp()], [fp()]);
    expect(r.inSync).toBe(true);
    expect(r.drifted).toEqual([]);
  });

  it('reports memory ahead when memory has a newer updatedAt', () => {
    const r = detectDrift([fp({ updatedAt: 2000 })], [fp({ updatedAt: 1000 })]);
    expect(r.drifted[0].kind).toBe('memory-ahead');
    expect(r.drifted[0].reason).toContain('rewind');
  });

  it('reports disk ahead when disk has a newer updatedAt', () => {
    const r = detectDrift([fp({ updatedAt: 1000 })], [fp({ updatedAt: 2000 })]);
    expect(r.drifted[0].kind).toBe('disk-ahead');
  });

  it('uses runCount to break an updatedAt tie', () => {
    const r = detectDrift([fp({ runCount: 3 })], [fp({ runCount: 2 })]);
    expect(r.drifted[0].kind).toBe('memory-ahead');
  });

  it('uses stage index to break a runCount tie', () => {
    const r = detectDrift([fp({ currentStageIndex: 2 })], [fp({ currentStageIndex: 1 })]);
    expect(r.drifted[0].kind).toBe('memory-ahead');
  });

  it('reports a job in memory but never written to disk', () => {
    const r = detectDrift([fp({ id: 'job-new' })], []);
    expect(r.drifted[0].kind).toBe('missing-on-disk');
  });

  it('reports a job on disk but not in memory', () => {
    const r = detectDrift([], [fp({ id: 'job-old' })]);
    expect(r.drifted[0].kind).toBe('missing-in-memory');
  });

  it('says how many jobs disagree', () => {
    const r = detectDrift([fp({ id: 'a', updatedAt: 2000 }), fp({ id: 'b', updatedAt: 2000 })], [fp({ id: 'a' }), fp({ id: 'b' })]);
    expect(r.reason).toContain('2 jobs');
  });
});

describe('rewindRisk', () => {
  it('names the jobs a restart would rewind', () => {
    const r = detectDrift([fp({ id: 'a', updatedAt: 2000 }), fp({ id: 'b' })], [fp({ id: 'a' }), fp({ id: 'b' })]);
    expect(rewindRisk(r)).toEqual(['a']);
  });

  it('includes a job never written to disk', () => {
    const r = detectDrift([fp({ id: 'new' })], []);
    expect(rewindRisk(r)).toEqual(['new']);
  });

  it('is empty when nothing is at risk', () => {
    expect(rewindRisk(detectDrift([fp()], [fp()]))).toEqual([]);
  });
});

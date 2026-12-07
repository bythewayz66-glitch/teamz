import { describe, expect, it } from 'vitest';
import { buildHandoffRecord, handoffLine, type RunLike } from './handoffRecord';

const T0 = 1_700_000_000_000;

const run = (over: Partial<RunLike> = {}): RunLike => ({
  stage: 'build',
  agentId: 'agent-builder',
  status: 'ok',
  output: 'built the thing',
  finishedAt: T0,
  startedAt: T0 - 1000,
  ...over,
});

describe('buildHandoffRecord', () => {
  it('marks a step missing when there is no run for it', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [] });
    expect(r.steps.every((s) => s.state === 'missing')).toBe(true);
    expect(r.complete).toBe(false);
  });

  it('marks built done from a build run', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run()] });
    expect(r.steps.find((s) => s.step === 'built')!.state).toBe('done');
  });

  it('accepts an implement run as the build step', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run({ stage: 'implement' })] });
    expect(r.steps.find((s) => s.step === 'built')!.state).toBe('done');
  });

  it('marks a step failed when its run failed', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run({ status: 'failed' })] });
    expect(r.steps.find((s) => s.step === 'built')!.state).toBe('failed');
  });

  it('is complete only when all three steps are done', () => {
    const r = buildHandoffRecord({
      jobId: 'j',
      jobName: 'J',
      runs: [run({ stage: 'build' }), run({ stage: 'review' }), run({ stage: 'upgrade' })],
    });
    expect(r.complete).toBe(true);
  });

  it('uses the last run of a step', () => {
    const r = buildHandoffRecord({
      jobId: 'j',
      jobName: 'J',
      runs: [run({ status: 'failed' }), run({ status: 'ok', output: 'second try' })],
    });
    expect(r.steps.find((s) => s.step === 'built')!.state).toBe('done');
    expect(r.steps.find((s) => s.step === 'built')!.evidence).toBe('second try');
  });

  it('caps the evidence', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run({ output: 'x'.repeat(500) })] });
    expect(r.steps.find((s) => s.step === 'built')!.evidence.length).toBeLessThanOrEqual(160);
  });

  it('names the steps that are not done', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run()] });
    expect(r.reason).toContain('reviewed');
    expect(r.reason).toContain('pushed');
  });
});

describe('handoffLine', () => {
  it('renders one line with each step state', () => {
    const r = buildHandoffRecord({ jobId: 'j', jobName: 'J', runs: [run()] });
    const line = handoffLine(r);
    expect(line).toContain('built=done');
    expect(line).toContain('reviewed=missing');
  });
});

import { describe, expect, it } from 'vitest';
import { completeStageRun, createJob, setDefaultImplementGate, startStage, type ProductJob } from './jobs';

const T0 = 1_700_000_000_000;
const CHANNEL = 'conv-build-room';

function implementJob(): ProductJob {
  return createJob(
    {
      name: 'impl job',
      channelId: CHANNEL,
      stages: [
        { stage: 'implement', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.' },
        { stage: 'upgrade', agentId: 'agent-scout', prompt: 'Upgrade it.', expectedOutput: 'An upgrade.' },
      ],
      schedule: { kind: 'manual' },
    },
    T0,
  );
}

describe('the implement gate at completeStageRun (Dreamz\'s 142nd dream)', () => {
  it('a refused implement run is recorded as failed and does not advance', () => {
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    const gate = () => ({ advance: false, reason: 'no patch staged' });
    const { job: next } = completeStageRun(started.job, started.run.id, 'I built it!', true, [], T0 + 1000, gate);
    expect(next.currentStageIndex).toBe(0);
    expect(next.runs[0].status).toBe('failed');
    expect(next.runs[0].output).toContain('implement gate refused: no patch staged');
  });

  it('a passing implement run advances normally', () => {
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    const gate = () => ({ advance: true, reason: 'patch verified' });
    const { job: next } = completeStageRun(started.job, started.run.id, 'done', true, [], T0 + 1000, gate);
    expect(next.currentStageIndex).toBe(1);
    expect(next.runs[0].status).toBe('ok');
  });

  it('the gate is not consulted for non-implement stages', () => {
    const job = implementJob();
    const first = startStage(job, [], T0);
    if (!first.ok) throw new Error('unreachable');
    const afterImpl = completeStageRun(first.job, first.run.id, 'ok', true, [], T0 + 1000).job;
    const second = startStage(afterImpl, [], T0 + 2000);
    if (!second.ok) throw new Error('unreachable');
    let called = false;
    const gate = () => {
      called = true;
      return { advance: false, reason: 'should not run' };
    };
    const { job: next } = completeStageRun(second.job, second.run.id, 'ok', true, [], T0 + 3000, gate);
    expect(called).toBe(false);
    expect(next.runs[1].status).toBe('ok');
  });

  it('without a gate, behaviour is unchanged (opt-in)', () => {
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    const { job: next } = completeStageRun(started.job, started.run.id, 'reply only', true, [], T0 + 1000);
    expect(next.currentStageIndex).toBe(1);
    expect(next.runs[0].status).toBe('ok');
  });

  it('the process-wide default gate is enforced when no explicit gate is passed', () => {
    // The live runner installs this at boot (scripts/runner.ts). It must
    // apply to every completeStageRun in the process, and it receives the
    // job so it can find that job's staged patch.
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    let seenJobId: string | null = null;
    setDefaultImplementGate((j, _output) => {
      seenJobId = j.id;
      return { advance: false, reason: 'no patch staged for this job' };
    });
    try {
      const { job: next } = completeStageRun(started.job, started.run.id, 'I built it!', true, [], T0 + 1000);
      expect(seenJobId).toBe(job.id);
      expect(next.currentStageIndex).toBe(0);
      expect(next.runs[0].status).toBe('failed');
      expect(next.runs[0].output).toContain('implement gate refused');
    } finally {
      setDefaultImplementGate(undefined);
    }
  });

  it('an explicit gate still wins over the process-wide default', () => {
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    setDefaultImplementGate(() => ({ advance: false, reason: 'default says no' }));
    try {
      const { job: next } = completeStageRun(
        started.job,
        started.run.id,
        'ok',
        true,
        [],
        T0 + 1000,
        () => ({ advance: true, reason: 'explicit says yes' }),
      );
      expect(next.currentStageIndex).toBe(1);
      expect(next.runs[0].status).toBe('ok');
    } finally {
      setDefaultImplementGate(undefined);
    }
  });
});

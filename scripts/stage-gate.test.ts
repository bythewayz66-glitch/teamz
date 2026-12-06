/**
 * Tests for the post-tick stage-gate reconciliation.
 *
 * `reconcileStageGates` is the piece that actually stops the pipeline: it
 * looks at the run `processDue` just recorded as `ok` and demotes it when
 * the stage's deliverable is not there. These tests drive it with plain
 * job objects — no disk, no runner — so the rollback is checked directly.
 */

import { describe, expect, it } from 'vitest';
import { reconcileStageGates } from './stage-gate';
import type { ProductJob, StageRun } from '../src/lib/jobs';

const TICK = 1_000_000;

function run(over: Partial<StageRun> = {}): StageRun {
  return {
    id: 'run-1',
    jobId: 'job-1',
    stage: 'implement',
    agentId: 'agent-builder',
    prompt: 'implement the fix',
    status: 'ok',
    output: 'I implemented the fix and it all works.',
    conversationId: 'chan-1',
    messageId: null,
    startedAt: TICK - 1000,
    finishedAt: TICK + 500,
    blockedReason: null,
    approvalId: null,
    kind: 'prompt',
    ...over,
  };
}

function job(over: Partial<ProductJob> = {}): ProductJob {
  return {
    id: 'job-1',
    name: 'dreamz-cycle',
    description: 'the pipeline',
    channelId: 'chan-1',
    managerAgentId: null,
    stages: [
      { stage: 'design', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
      { stage: 'implement', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
      { stage: 'document', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
    ],
    currentStageIndex: 2,
    status: 'active',
    schedule: { kind: 'manual' },
    enabled: true,
    lastRunAt: null,
    runs: [run()],
    createdAt: TICK - 10_000,
    updatedAt: TICK,
    cyclesCompleted: 0,
    lastResetAt: null,
    ...over,
  } as ProductJob;
}

describe('reconcileStageGates', () => {
  it('demotes an implement run that staged no patch — the implement wall', () => {
    const state = { jobs: [job()] };
    const lines = reconcileStageGates(state, TICK, TICK + 1000);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/STAGE GATE FAILED/);
    expect(lines[0]).toMatch(/no patch was staged/);

    const j = state.jobs[0];
    expect(j.runs[0].status).toBe('failed');
    expect(j.runs[0].output).toMatch(/^stage gate refused this run:/);
    // Rolled back from document (2) to implement (1) so it retries.
    expect(j.currentStageIndex).toBe(1);
  });

  it('leaves a run that finished before this tick alone', () => {
    const state = { jobs: [job({ runs: [run({ finishedAt: TICK - 5000 })] })] };
    expect(reconcileStageGates(state, TICK, TICK + 1000)).toHaveLength(0);
    expect(state.jobs[0].runs[0].status).toBe('ok');
  });

  it('leaves an already-failed run alone', () => {
    const state = { jobs: [job({ runs: [run({ status: 'failed' })] })] };
    expect(reconcileStageGates(state, TICK, TICK + 1000)).toHaveLength(0);
  });

  it('does not gate the draft stages', () => {
    const state = {
      jobs: [
        job({
          stages: [
            { stage: 'release', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
          ],
          currentStageIndex: 1,
          runs: [run({ stage: 'release', output: 'draft' })],
        }),
      ],
    };
    expect(reconcileStageGates(state, TICK, TICK + 1000)).toHaveLength(0);
    expect(state.jobs[0].runs[0].status).toBe('ok');
  });

  it('demotes a stub document reply', () => {
    const state = {
      jobs: [
        job({
          stages: [
            { stage: 'document', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
          ],
          currentStageIndex: 1,
          runs: [run({ stage: 'document', output: 'Done.' })],
        }),
      ],
    };
    const lines = reconcileStageGates(state, TICK, TICK + 1000);
    expect(lines).toHaveLength(1);
    expect(state.jobs[0].runs[0].status).toBe('failed');
  });

  it('demotes an upgrade command that printed no push record', () => {
    const state = {
      jobs: [
        job({
          stages: [
            { stage: 'upgrade', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
          ],
          currentStageIndex: 1,
          runs: [run({ stage: 'upgrade', kind: 'command', output: 'done' })],
        }),
      ],
    };
    const lines = reconcileStageGates(state, TICK, TICK + 1000);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/no push record/);
  });

  it('keeps an upgrade command that printed PUSHED', () => {
    const state = {
      jobs: [
        job({
          stages: [
            { stage: 'upgrade', agentId: 'a', prompt: 'p', expectedOutput: 'e', contextStages: [], humanInput: false },
          ],
          currentStageIndex: 1,
          runs: [run({ stage: 'upgrade', kind: 'command', output: 'PUSHED abc1234 docs/x.md +1/-1' })],
        }),
      ],
    };
    expect(reconcileStageGates(state, TICK, TICK + 1000)).toHaveLength(0);
  });

  it('reopens a job that had been marked done', () => {
    const state = { jobs: [job({ status: 'done' })] };
    reconcileStageGates(state, TICK, TICK + 1000);
    expect(state.jobs[0].status).toBe('active');
  });
});

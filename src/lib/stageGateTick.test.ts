import { describe, expect, it } from 'vitest';
import { emptyRunnerState, processDue, type RunnerAgent, type RunnerState } from '../../scripts/runner-lib';
import { createJob, setDefaultStageGate, type ProductJob } from './jobs';
import { evaluateStageGate, isStageGateStage } from './stageGate';

/**
 * The gate must run INSIDE the tick, at the stage-completion choke point —
 * not in a pass after `processDue` returns.
 *
 * Why this test exists: an earlier design reconciled the gates after the
 * tick. That leaves a window — a tick killed between `processDue` and the
 * reconcile call skips the gate entirely, and the gated stage stays recorded
 * as `ok` on disk, so the job advances on an empty promise. The fix is to
 * consult the gate where the run is recorded, so the checkpoint that
 * `processDue` already takes after each dispatch carries the refusal.
 *
 * This test simulates exactly that kill: it runs one tick, captures the
 * state at the last checkpoint (what would be on disk if the process died
 * right after `processDue`), and asserts the gated run is ALREADY failed
 * there — with no reconciliation pass run at all.
 */

const T0 = new Date(2026, 10, 26, 10, 0, 0);

function agent(id: string, name: string): RunnerAgent {
  return { id, name, endpointUrl: 'http://127.0.0.1:8897/chat', model: 'openai-fast', provider: 'pollinations' };
}

function designJob(): ProductJob {
  return createJob({
    name: 'Design job',
    channelId: 'conv-build-room',
    schedule: { kind: 'interval', everyMs: 1000 },
    stages: [
      { stage: 'design', agentId: 'agent-atlas', prompt: 'Plan the change.', expectedOutput: 'A plan.' },
      { stage: 'build', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.' },
    ],
  });
}

/** Install the same gate the live runner installs at boot. */
function installGate(): void {
  setDefaultStageGate((_job, stage, output, kind) => {
    if (!isStageGateStage(stage)) return { advance: true, reason: 'not a gated stage' };
    const verdict = evaluateStageGate(stage, output, {
      command: kind === 'command' ? { ok: true, exitCode: 0, output, blocked: false, blockedReason: null } : null,
    });
    return { advance: verdict.advance, reason: verdict.reason };
  });
}

describe('the stage gate runs inside the tick (no killed-tick window)', () => {
  it('a stub design reply is already failed at the last checkpoint — no reconcile pass needed', async () => {
    installGate();
    try {
      const state: RunnerState = {
        ...emptyRunnerState(),
        agents: [agent('agent-atlas', 'Atlas')],
        jobs: [designJob()],
      };

      // Every checkpoint `processDue` takes, in order. The last one is what
      // would be on disk if the process were killed right after the tick.
      const checkpoints: RunnerState[] = [];

      const { state: out } = await processDue(state, T0, {
        dispatchPrompt: async () => "I'll look into it.",
        executeCommand: async () => ({
          ok: true,
          exitCode: 0,
          output: '',
          timedOut: false,
          blocked: false,
          blockedReason: null,
        }),
        log: () => {},
        onCheckpoint: (s) => {
          checkpoints.push(structuredClone(s));
        },
      });

      expect(checkpoints.length).toBeGreaterThan(0);
      const onDisk = checkpoints[checkpoints.length - 1];
      const jobOnDisk = onDisk.jobs[0];

      // The refusal is already recorded at the checkpoint — this is the
      // property a post-tick reconcile could not guarantee.
      expect(jobOnDisk.runs[0].status).toBe('failed');
      expect(jobOnDisk.runs[0].output).toMatch(/^stage gate refused:/);
      expect(jobOnDisk.currentStageIndex).toBe(0);

      // And the returned state agrees.
      expect(out.jobs[0].runs[0].status).toBe('failed');
      expect(out.jobs[0].currentStageIndex).toBe(0);
    } finally {
      setDefaultStageGate(undefined);
    }
  });

  it('a real design plan advances, and the checkpoint shows it ok', async () => {
    installGate();
    try {
      const state: RunnerState = {
        ...emptyRunnerState(),
        agents: [agent('agent-atlas', 'Atlas')],
        jobs: [designJob()],
      };
      const checkpoints: RunnerState[] = [];
      const plan = `Plan for the change.

- Read src/lib/jobs.ts and confirm the stage-completion choke point.
- Add the gate call before the run is recorded, so a killed tick cannot
  leave a gated stage recorded as ok.
- Cover the refusal path with a test that drives processDue directly.
- Run typecheck and the full suite before opening the pull request.`;

      const { state: out } = await processDue(state, T0, {
        dispatchPrompt: async () => plan,
        executeCommand: async () => ({
          ok: true,
          exitCode: 0,
          output: '',
          timedOut: false,
          blocked: false,
          blockedReason: null,
        }),
        log: () => {},
        onCheckpoint: (s) => {
          checkpoints.push(structuredClone(s));
        },
      });

      const onDisk = checkpoints[checkpoints.length - 1].jobs[0];
      expect(onDisk.runs[0].status).toBe('ok');
      expect(onDisk.currentStageIndex).toBe(1);
      expect(out.jobs[0].currentStageIndex).toBe(1);
    } finally {
      setDefaultStageGate(undefined);
    }
  });

  it('with no gate installed, behaviour is unchanged (opt-in)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [designJob()],
    };
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => "I'll look into it.",
      executeCommand: async () => ({
        ok: true,
        exitCode: 0,
        output: '',
        timedOut: false,
        blocked: false,
        blockedReason: null,
      }),
      log: () => {},
    });
    expect(out.jobs[0].runs[0].status).toBe('ok');
    expect(out.jobs[0].currentStageIndex).toBe(1);
  });
});

/**
 * Handoff record — the runner's own account of what it did.
 *
 * Gap. `docs/PUSH_PATH.md` and the group's own instruction ask the runner to
 * emit built / reviewed / pushed records so a human can see the chain. The
 * runner writes telemetry events (`scripts/runner-telemetry.ts`) and stage
 * runs (`lib/jobs.ts`), but there is no single record that says, for one job:
 * this was built, this was reviewed by whom, this was pushed to which ref.
 * Reconstructing that means joining three logs by timestamp, which is exactly
 * the work a handoff record exists to save.
 *
 * This module builds that record from the stage runs a job already has. It
 * invents nothing: a step with no run is `missing`, not `done`.
 */

export type HandoffStep = 'built' | 'reviewed' | 'pushed';
export type StepState = 'done' | 'missing' | 'failed';

export interface HandoffStepRecord {
  step: HandoffStep;
  state: StepState;
  /** The agent that did it, when a run exists. */
  agentId: string | null;
  /** Epoch ms it completed, when a run exists. */
  at: number | null;
  /** One line of evidence, capped. */
  evidence: string;
}

export interface HandoffRecord {
  jobId: string;
  jobName: string;
  steps: HandoffStepRecord[];
  /** True only when all three steps are done. */
  complete: boolean;
  reason: string;
}

/** The minimum a stage run must expose for this module. */
export interface RunLike {
  stage: string;
  agentId: string;
  status: string;
  output: string;
  finishedAt: number | null;
  startedAt: number;
}

const STEP_STAGES: Record<HandoffStep, string[]> = {
  built: ['build', 'implement'],
  reviewed: ['review'],
  pushed: ['upgrade', 'release'],
};

const EVIDENCE_CHARS = 160;

function lastRunFor(runs: RunLike[], stages: string[]): RunLike | undefined {
  for (let i = runs.length - 1; i >= 0; i--) {
    if (stages.includes(runs[i].stage)) return runs[i];
  }
  return undefined;
}

/**
 * Build the record. A step is `done` only when its run is `ok`; a run that
 * exists but failed is `failed` (so the record shows an attempt was made and
 * did not land), and no run at all is `missing`.
 */
export function buildHandoffRecord(input: { jobId: string; jobName: string; runs: RunLike[] }): HandoffRecord {
  const steps: HandoffStepRecord[] = (['built', 'reviewed', 'pushed'] as HandoffStep[]).map((step) => {
    const run = lastRunFor(input.runs, STEP_STAGES[step]);
    if (!run) {
      return { step, state: 'missing', agentId: null, at: null, evidence: `No ${STEP_STAGES[step].join(' or ')} run is recorded.` };
    }
    const state: StepState = run.status === 'ok' ? 'done' : 'failed';
    return {
      step,
      state,
      agentId: run.agentId,
      at: run.finishedAt ?? run.startedAt,
      evidence: run.output.trim().slice(0, EVIDENCE_CHARS) || '(no output recorded)',
    };
  });
  const complete = steps.every((s) => s.state === 'done');
  const missing = steps.filter((s) => s.state !== 'done').map((s) => s.step);
  return {
    jobId: input.jobId,
    jobName: input.jobName,
    steps,
    complete,
    reason: complete ? 'Built, reviewed and pushed are all recorded.' : `Not complete: ${missing.join(', ')} ${missing.length === 1 ? 'is' : 'are'} not done.`,
  };
}

/** One line per job, for the tick log. */
export function handoffLine(record: HandoffRecord): string {
  const marks = record.steps.map((s) => `${s.step}=${s.state}`).join(' ');
  return `${record.jobName} (${record.jobId}): ${marks}`;
}

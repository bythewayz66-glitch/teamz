/**
 * Stage-gate wiring for the headless runner.
 *
 * `src/lib/patch-gate.ts` holds the checks and stays pure (no fs, no
 * network) so the in-tab runner and the tests can use it. This module is
 * the Node side: it reads the evidence the gate needs off disk and hands
 * it in, so the runner only has to call one function.
 *
 * Why this exists at all: every prompt stage used to be trusted on its
 * reply alone. The "stage a patch before you finish" rule lived only in
 * the prompt, so an agent that replied with a plausible summary and did
 * nothing still advanced the job. The implement stage was the visible
 * wall — `stage_patch` writes one patch JSON, the governed push step
 * applies it, and nothing checked that a patch existed, so the push step
 * had nothing to apply and the Dreamz → Teamz → Dreamz cycle stalled
 * there. The same hole existed on design, build, upgrade and document.
 *
 * See docs/PATCH_GATE.md.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { ProductJob } from '../src/lib/jobs';
import { isGatedStage, verifyStageOutput, type StageGateResult } from '../src/lib/patch-gate';

/**
 * Where `stage_patch` writes patches. Same default as
 * `scripts/agent-endpoint/agent.mjs`; PATCH_DIR overrides it.
 */
export const DEFAULT_PATCH_DIR = '/var/lib/teamz-runner/patches';

/** The patch directory in force (PATCH_DIR env, else the default). */
export function patchDir(): string {
  return process.env.PATCH_DIR || DEFAULT_PATCH_DIR;
}

/**
 * Read the patch `stage_patch` staged for a job, or null when nothing was
 * staged. A missing file is null; an unreadable or malformed file is also
 * null — the gate then reports "no patch was staged", which is the honest
 * reading of a patch file the push step could not use either.
 */
export function readStagedPatchFromDisk(jobId: string): unknown | null {
  const path = join(patchDir(), `${jobId}.json`);
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf-8'));
  } catch {
    return null;
  }
}

/**
 * Read a repo-relative file's current text, or null when it does not
 * exist. A path that escapes the job's workdir reads as null — the gate
 * refuses it rather than reading something outside the repo.
 */
export function readRepoFileFromDisk(job: ProductJob, relPath: string): string | null {
  const root = resolve(job.workdir || process.cwd());
  const full = resolve(root, relPath);
  if (full !== root && !full.startsWith(root + '/')) return null;
  if (!existsSync(full)) return null;
  try {
    return readFileSync(full, 'utf-8');
  } catch {
    return null;
  }
}

/** The command result `processDue` already has when a command stage ends. */
export interface CommandOutcome {
  ok: boolean;
  exitCode: number | null;
  output: string;
  blocked: boolean;
  blockedReason: string | null;
}

/**
 * Gate one finished stage. Returns `{ ok: true }` when the stage produced
 * its deliverable, or `{ ok: false, reason }` when it did not — the caller
 * records the stage as failed with that reason instead of advancing.
 *
 * Ungated stages (release / advertise / sell) always pass: their
 * deliverable is a draft the Reviewer judges.
 */
export function gateProductStage(
  stage: string,
  job: ProductJob,
  reply: string,
  command?: CommandOutcome,
): StageGateResult {
  if (!isGatedStage(stage)) return { ok: true };

  if (command) {
    return verifyStageOutput(stage, reply, {
      jobId: job.id,
      kind: 'command',
      command,
    });
  }

  let patch: unknown = null;
  let fileText: string | null = null;
  if (stage === 'implement') {
    patch = readStagedPatchFromDisk(job.id);
    const rel = (patch as { file?: unknown } | null)?.file;
    if (typeof rel === 'string' && rel) fileText = readRepoFileFromDisk(job, rel);
  }
  return verifyStageOutput(stage, reply, {
    jobId: job.id,
    kind: 'prompt',
    patch,
    fileText,
  });
}

/**
 * Post-tick reconciliation: demote any gated stage that `processDue`
 * recorded as `ok` this tick but whose deliverable is not actually there.
 *
 * `processDue` advances `currentStageIndex` the moment a dispatch returns,
 * so the gate has to run after the tick and roll the job back. That is
 * deliberate: it keeps the whole change inside this module plus one call
 * in `runner-tick.ts`, instead of threading a new hook through the 130KB
 * `runner-lib.ts` and every caller of `processDue`.
 *
 * A demoted run is marked `failed` with the gate's reason prefixed to its
 * output, and the job's stage pointer moves back one so the stage retries
 * on a later tick. Returns one log line per demotion.
 */
export function reconcileStageGates(
  state: RunnerStateLike,
  tickStartMs: number,
  nowMs: number = Date.now(),
): string[] {
  const lines: string[] = [];
  for (const job of state.jobs) {
    // The run this tick finished, if any.
    const run = [...job.runs].reverse().find((r) => r.finishedAt !== null && r.finishedAt >= tickStartMs);
    if (!run || run.status !== 'ok' || !isGatedStage(run.stage)) continue;

    const command =
      run.kind === 'command'
        ? { ok: true, exitCode: 0, output: run.output ?? '', blocked: false, blockedReason: null }
        : undefined;
    const gate = gateProductStage(run.stage, job, run.output ?? '', command);
    if (gate.ok) continue;

    const failed = {
      ...run,
      status: 'failed' as const,
      output: `stage gate refused this run: ${gate.reason}\n\n${run.output ?? ''}`.slice(0, 8000),
    };
    const rolledBack = job.currentStageIndex > 0 && job.stages[job.currentStageIndex - 1]?.stage === run.stage;
    state.jobs = state.jobs.map((j) =>
      j.id !== job.id
        ? j
        : {
            ...j,
            runs: j.runs.map((r) => (r.id === run.id ? failed : r)),
            currentStageIndex: rolledBack ? j.currentStageIndex - 1 : j.currentStageIndex,
            status: j.status === 'done' ? 'active' : j.status,
            updatedAt: nowMs,
          },
    );
    lines.push(`job ${job.name} / ${run.stage}: STAGE GATE FAILED — ${gate.reason}`);
  }
  return lines;
}

/** The slice of `RunnerState` this module touches (kept structural). */
export interface RunnerStateLike {
  jobs: ProductJob[];
}

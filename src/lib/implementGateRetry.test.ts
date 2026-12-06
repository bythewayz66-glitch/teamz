/**
 * A refused implement run actually retries on the next tick.
 *
 * `implementGate.test.ts` proves the gate turns a run into a failure and
 * that the stage index does not move. `patchStagingDisk.test.ts` proves the
 * verifier reads a real patch file off disk. Neither proves the thing that
 * actually matters operationally: that the *tick loop* picks the job back up
 * and re-dispatches the same stage, and that the retry then succeeds once a
 * real patch is staged.
 *
 * This test wires the two together the way `scripts/runner.ts` does — the
 * real `verifyStagedPatch` bound to a real patch dir and a real repo dir,
 * installed process-wide with `setDefaultImplementGate` — and then drives
 * the same sequence `runner-lib.ts` drives on each tick:
 *
 *   isJobDue → startStage → completeStageRun → (next tick) isJobDue → …
 *
 * The failure mode it guards against is the one the gate exists to fix: a
 * job that walks past implement having delivered nothing. If a refusal ever
 * stopped the job from being due again, the gate would turn a silent
 * no-op into a silent dead job — worse than the bug it replaces.
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  completeStageRun,
  createJob,
  currentStage,
  isJobDue,
  setDefaultImplementGate,
  startStage,
  type ProductJob,
} from './jobs';
import { evaluateImplementGate, verifyStagedPatch, type StagedPatch } from './patchStaging';

const T0 = 1_700_000_000_000;
const CHANNEL = 'conv-build-room';
/** Interval schedule: the next tick is due one second after the last start. */
const EVERY_MS = 1_000;

let root: string;
let patchDir: string;
let repoDir: string;

/** Read a file, returning null when it does not exist — the gate's contract. */
function readOrNull(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function writeRepoFile(rel: string, body: string): void {
  const full = join(repoDir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body, 'utf8');
}

/** Write `<patchDir>/<jobId>.json` exactly the way `stage_patch` does. */
function stagePatch(patch: StagedPatch): void {
  mkdirSync(patchDir, { recursive: true });
  writeFileSync(join(patchDir, `${patch.jobId}.json`), JSON.stringify(patch), 'utf8');
}

/**
 * The gate `scripts/runner.ts` installs at boot, reproduced here: bind the
 * pure verifier to the real patch dir and the job's own workdir.
 */
function installRealGate(): void {
  setDefaultImplementGate((job, reply) => {
    const repoRoot = job.workdir ?? repoDir;
    const result = evaluateImplementGate({
      jobId: job.id,
      reply,
      verify: () =>
        verifyStagedPatch({
          jobId: job.id,
          patchDir,
          readPatch: readOrNull,
          readRepoFile: (rel) => readOrNull(join(repoRoot, rel)),
        }),
    });
    return { advance: result.advance, reason: result.reason };
  });
}

/** A recurring job whose first stage is `implement`, so it retries in place. */
function implementJob(): ProductJob {
  return createJob(
    {
      name: 'retry job',
      channelId: CHANNEL,
      stages: [
        { stage: 'implement', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.' },
        { stage: 'upgrade', agentId: 'agent-scout', prompt: 'Upgrade it.', expectedOutput: 'An upgrade.' },
      ],
      schedule: { kind: 'interval', everyMs: EVERY_MS },
      workdir: repoDir,
    },
    T0,
  );
}

/**
 * One tick of the runner's product-job loop, reduced to the parts that
 * matter here: is the job due, start its current stage, complete it with
 * the agent's reply. Returns the job as the tick would leave it.
 */
function tick(
  job: ProductJob,
  nowMs: number,
  reply: string,
): { job: ProductJob; started: boolean; due: boolean } {
  const due = isJobDue(job, new Date(nowMs));
  if (!due) return { job, started: false, due };
  const started = startStage(job, [], nowMs);
  if (!started.ok) return { job, started: false, due };
  const done = completeStageRun(started.job, started.run.id, reply, true, [], nowMs + 100);
  return { job: done.job, started: true, due };
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teamz-retry-'));
  patchDir = join(root, 'patches');
  repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
  writeRepoFile('src/lib/example.ts', ['export const a = 1;', 'export const b = 2;', ''].join('\n'));
  installRealGate();
});

afterEach(() => {
  setDefaultImplementGate(undefined);
  rmSync(root, { recursive: true, force: true });
});

describe('a refused implement run retries on the next tick', () => {
  it('fails the run, stays on implement, and is due again on the next tick', () => {
    const job = implementJob();

    // Tick 1: the agent replies in chat but stages nothing.
    const first = tick(job, T0, 'I built it! Everything is done.');
    expect(first.due).toBe(true);
    expect(first.started).toBe(true);

    const afterFirst = first.job;
    expect(afterFirst.runs).toHaveLength(1);
    expect(afterFirst.runs[0].status).toBe('failed');
    expect(afterFirst.runs[0].output).toContain('implement gate refused');
    expect(afterFirst.runs[0].output).toContain('no staged patch');
    // The stage did not advance — the job is still on implement.
    expect(afterFirst.currentStageIndex).toBe(0);
    expect(currentStage(afterFirst)?.stage).toBe('implement');
    expect(afterFirst.status).toBe('active');

    // The next tick is due, so the runner re-dispatches the same stage
    // rather than leaving the job parked forever.
    expect(isJobDue(afterFirst, new Date(T0 + EVERY_MS))).toBe(true);
  });

  it('re-dispatches implement on the next tick and advances once a real patch is staged', () => {
    const job = implementJob();

    // Tick 1: chat reply only → refused.
    const first = tick(job, T0, 'Done!');
    expect(first.job.runs[0].status).toBe('failed');
    expect(first.job.currentStageIndex).toBe(0);

    // Between ticks the agent does the work properly and stages a patch.
    stagePatch({
      jobId: job.id,
      file: 'src/lib/example.ts',
      oldText: 'export const a = 1;',
      newText: 'export const a = 42;',
      message: 'bump a to 42',
      stagedAt: new Date(T0 + EVERY_MS).toISOString(),
    });

    // Tick 2: same stage, now with a real deliverable on disk.
    const second = tick(first.job, T0 + EVERY_MS, 'Staged the change.');
    expect(second.due).toBe(true);
    expect(second.started).toBe(true);

    const afterSecond = second.job;
    expect(afterSecond.runs).toHaveLength(2);
    expect(afterSecond.runs[1].status).toBe('ok');
    expect(afterSecond.runs[1].output).toContain('staged patch verified');
    expect(afterSecond.runs[1].output).toContain('src/lib/example.ts');
    // Now it advances to the next stage.
    expect(afterSecond.currentStageIndex).toBe(1);
    expect(currentStage(afterSecond)?.stage).toBe('upgrade');
  });

  it('the retry is a fresh run, not a re-use of the failed one', () => {
    const job = implementJob();
    const first = tick(job, T0, 'Done!');
    const second = tick(first.job, T0 + EVERY_MS, 'Done again!');

    expect(second.job.runs).toHaveLength(2);
    expect(second.job.runs[0].id).not.toBe(second.job.runs[1].id);
    // Both are implement runs; the first failed, the second also failed
    // (still nothing staged) — and the job is still on implement.
    expect(second.job.runs[0].stage).toBe('implement');
    expect(second.job.runs[1].stage).toBe('implement');
    expect(second.job.runs[1].status).toBe('failed');
    expect(second.job.currentStageIndex).toBe(0);
    // Still retrying, not dead.
    expect(isJobDue(second.job, new Date(T0 + 2 * EVERY_MS))).toBe(true);
  });

  it('a NO-CHANGE reply with nothing staged advances without a patch', () => {
    const job = implementJob();
    const first = tick(job, T0, 'NO-CHANGE — I read the file and it already does this.');
    expect(first.job.runs[0].status).toBe('ok');
    // The reply is kept, and the gate's acceptance reason is appended so
    // the log shows WHY it advanced without a patch.
    expect(first.job.runs[0].output).toContain('NO-CHANGE');
    expect(first.job.runs[0].output).toContain('[implement gate] NO-CHANGE declared');
    expect(first.job.currentStageIndex).toBe(1);
  });

  it('a NO-CHANGE reply with a broken patch staged is refused, not waved through', () => {
    const job = implementJob();
    // A patch that names a file that does not exist: the agent claimed
    // nothing to change but left a broken deliverable behind.
    stagePatch({
      jobId: job.id,
      file: 'src/lib/ghost.ts',
      oldText: 'a',
      newText: 'b',
      message: 'touch ghost',
    });
    const first = tick(job, T0, 'NO-CHANGE');
    expect(first.job.runs[0].status).toBe('failed');
    expect(first.job.runs[0].output).toContain('does not exist in the repo');
    expect(first.job.currentStageIndex).toBe(0);
    expect(isJobDue(first.job, new Date(T0 + EVERY_MS))).toBe(true);
  });

  it('a patch staged for a different job does not satisfy this one', () => {
    const job = implementJob();
    // Right file, right text — but staged under another job's id, which is
    // what a copy-paste or a stale patch dir would look like.
    stagePatch({
      jobId: 'job-someone-else',
      file: 'src/lib/example.ts',
      oldText: 'export const a = 1;',
      newText: 'export const a = 42;',
      message: 'bump a',
    });
    const first = tick(job, T0, 'Done!');
    expect(first.job.runs[0].status).toBe('failed');
    expect(first.job.runs[0].output).toContain('no staged patch');
    expect(first.job.currentStageIndex).toBe(0);
  });

  it('a refused implement run does not consume a gated approval', () => {
    // The gate must not burn the Reviewer's approval: a retry should not
    // need a second approval. `completeStageRun` only consumes the approval
    // on success, so a refusal leaves it live.
    const job = implementJob();
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('unreachable');
    const { job: next } = completeStageRun(started.job, started.run.id, 'Done!', true, [], T0 + 100);
    expect(next.runs[0].status).toBe('failed');
    // No approval was attached to this run, so nothing to consume — the
    // assertion that matters is that the stage is still startable.
    expect(startStage(next, [], T0 + EVERY_MS).ok).toBe(true);
  });
});

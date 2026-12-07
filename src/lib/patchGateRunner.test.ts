import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { emptyRunnerState, resetDispatchThrottle, type RunnerAgent, type RunnerState } from '../../scripts/runner-lib';
import { applyPatchGate, parseStagedAt, processDueWithRhythm, readPatchTestEvidence } from '../../scripts/runner-tick';
import { createJob, type ProductJob } from './jobs';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const atlas: RunnerAgent = { id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' };
const reviewer: RunnerAgent = { id: 'agent-reviewer', name: 'Reviewer', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' };

let root: string;
let patchDir: string;
let evidenceDir: string;
let workdir: string;

beforeEach(() => {
  resetDispatchThrottle();
  root = mkdtempSync(join(tmpdir(), 'patchgate-'));
  patchDir = join(root, 'patches');
  evidenceDir = join(root, 'evidence');
  workdir = join(root, 'repo');
  mkdirSync(patchDir, { recursive: true });
  mkdirSync(evidenceDir, { recursive: true });
  mkdirSync(join(workdir, 'src', 'lib'), { recursive: true });
  writeFileSync(join(workdir, 'src', 'lib', 'jobs.ts'), 'export const a = 1;\nexport const b = 2;\n');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** A job sitting on its gated `upgrade` stage, with a workdir. */
function upgradeJob(): ProductJob {
  const job = createJob(
    {
      name: 'dreamwork example',
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-atlas', prompt: 'Design.', expectedOutput: 'A design.' },
        { stage: 'upgrade', agentId: 'agent-atlas', prompt: 'Push it.', expectedOutput: 'Pushed.', flags: { requiresReview: true } },
      ],
      schedule: { kind: 'interval', everyMs: HOUR },
    },
    T0,
  );
  return { ...job, currentStageIndex: 1, workdir, lastRunAt: T0 - HOUR };
}

function stateWith(job: ProductJob): RunnerState {
  const s = emptyRunnerState();
  s.agents = [atlas, reviewer];
  s.jobs = [job];
  return s;
}

function stagePatch(jobId: string, overrides: Record<string, unknown> = {}): { path: string; sha: string } {
  const patch = {
    jobId,
    file: 'src/lib/jobs.ts',
    oldText: 'export const b = 2;',
    newText: 'export const b = 3;',
    message: 'jobs: bump b',
    stagedAt: new Date(T0).toISOString(),
    ...overrides,
  };
  const raw = JSON.stringify(patch, null, 2);
  const path = join(patchDir, `${jobId}.json`);
  writeFileSync(path, raw);
  return { path, sha: createHash('sha256').update(Buffer.from(raw)).digest('hex') };
}

function writeEvidence(jobId: string, sha: string, passed = true, ranAt = T0 + 1000): void {
  writeFileSync(
    join(evidenceDir, `${jobId}.json`),
    JSON.stringify({ jobId, passed, summary: 'vitest -> exit 0', patchSha256: sha, ranAt }),
  );
}

describe('applyPatchGate — a broken staged patch is denied and never reaches the Reviewer', () => {
  it('denies a code patch with no test evidence, records decidedBy mechanical-gate, and parks the job', () => {
    const job = upgradeJob();
    stagePatch(job.id);
    const state = stateWith(job);

    const lines = applyPatchGate(state, patchDir, T0 + 5000, evidenceDir);

    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/DENIED by mechanical gate/);
    expect(lines[0]).toMatch(/missing-test-evidence|run-patch-tests\.py/);
    const denial = state.approvals.find((a) => a.jobId === job.id);
    expect(denial?.status).toBe('denied');
    expect(denial?.decidedBy).toBe('mechanical-gate');
    expect(state.jobs[0].status).toBe('awaiting_approval');
  });

  it('denies a patch whose oldText does not occur in the file', () => {
    const job = upgradeJob();
    const { sha } = stagePatch(job.id, { oldText: 'this text is not in the file' });
    writeEvidence(job.id, sha);
    const state = stateWith(job);

    const lines = applyPatchGate(state, patchDir, T0 + 5000, evidenceDir);

    expect(lines[0]).toMatch(/oldText does not occur/);
    expect(state.approvals[0].decidedBy).toBe('mechanical-gate');
  });

  it('denies a patch whose evidence was produced against a different patch', () => {
    const job = upgradeJob();
    stagePatch(job.id);
    writeEvidence(job.id, 'f'.repeat(64)); // a passing run for some other patch
    const state = stateWith(job);

    const lines = applyPatchGate(state, patchDir, T0 + 5000, evidenceDir);

    expect(lines[0]).toMatch(/different patch/);
    expect(state.approvals[0].decidedBy).toBe('mechanical-gate');
  });

  it('lets a code patch through when its own passing evidence is present', () => {
    const job = upgradeJob();
    const { sha } = stagePatch(job.id);
    writeEvidence(job.id, sha);
    const state = stateWith(job);

    const lines = applyPatchGate(state, patchDir, T0 + 5000, evidenceDir);

    expect(lines).toEqual([]);
    expect(state.approvals).toEqual([]);
    expect(state.jobs[0].status).toBe('active');
  });

  it('leaves a job with no staged patch alone', () => {
    const job = upgradeJob();
    const state = stateWith(job);
    expect(applyPatchGate(state, patchDir, T0 + 5000, evidenceDir)).toEqual([]);
    expect(state.approvals).toEqual([]);
  });

  it('is loud about a corrupt patch file rather than silently skipping it', () => {
    const job = upgradeJob();
    writeFileSync(join(patchDir, `${job.id}.json`), '{ not json');
    const state = stateWith(job);
    const lines = applyPatchGate(state, patchDir, T0 + 5000, evidenceDir);
    expect(lines[0]).toMatch(/could not read/);
  });
});

describe('the Reviewer is never dispatched for a mechanically denied patch', () => {
  it('a full tick denies the patch and dispatches no Reviewer prompt', async () => {
    const job = upgradeJob();
    stagePatch(job.id); // code patch, no evidence -> must be denied
    const state = stateWith(job);

    const prompts: string[] = [];
    const out = await processDueWithRhythm(state, new Date(T0 + 5000), {
      dispatchPrompt: async (agent, prompt) => {
        prompts.push(`${agent.id}: ${prompt}`);
        return 'APPROVE: looks fine';
      },
      executeCommand: async () => {
        throw new Error('no commands');
      },
      log: () => {},
      patchDir,
      patchEvidenceDir: evidenceDir,
    });

    // The Reviewer was never asked: no dispatch carried a REVIEW REQUEST.
    expect(prompts.some((p) => p.includes('REVIEW REQUEST'))).toBe(false);
    expect(prompts.some((p) => p.startsWith('agent-reviewer:'))).toBe(false);
    // The denial is on record, attributed to the gate.
    const denial = out.state.approvals.find((a) => a.jobId === job.id);
    expect(denial?.decidedBy).toBe('mechanical-gate');
    expect(denial?.status).toBe('denied');
  });

  it('a full tick DOES dispatch the Reviewer when the patch passes the gate', async () => {
    const job = upgradeJob();
    const { sha } = stagePatch(job.id);
    writeEvidence(job.id, sha);
    // The evidence file alone only satisfies the PRE-TICK gate
    // (applyPatchGate reads it). The IN-RUN gate (mechanicalReview)
    // reads its evidence from the job's recorded runs instead
    // (findTestEvidence scans for the marker a run-patch-tests
    // command stage prints). The live flow has both — the test-runner
    // stage writes the file AND its stdout carries the marker — so
    // the fixture records the run the live flow would have recorded.
    // A job with only the file is denied in-run with
    // "no test evidence", and never reaches the Reviewer.
    job.runs = [
      {
        id: 'run-test-evidence',
        jobId: job.id,
        stage: 'implement',
        agentId: 'agent-atlas',
        prompt: 'Run the tests for the staged patch.',
        status: 'ok',
        output: `TESTS PASS ${job.id} npx vitest run src/lib/jobs.test.ts`,
        conversationId: 'conv-build-room',
        messageId: null,
        startedAt: T0,
        finishedAt: T0 + 1000,
        blockedReason: null,
        approvalId: null,
        kind: 'command',
      },
    ];
    const state = stateWith(job);

    const prompts: string[] = [];
    await processDueWithRhythm(state, new Date(T0 + 5000), {
      dispatchPrompt: async (agent, prompt) => {
        prompts.push(`${agent.id}: ${prompt}`);
        return 'APPROVE: small routine change';
      },
      executeCommand: async () => {
        throw new Error('no commands');
      },
      log: () => {},
      patchDir,
      patchEvidenceDir: evidenceDir,
    });

    expect(prompts.some((p) => p.startsWith('agent-reviewer:') && p.includes('REVIEW REQUEST'))).toBe(true);
  });
});

describe('readPatchTestEvidence', () => {
  it('returns null when there is no evidence file', () => {
    expect(readPatchTestEvidence(evidenceDir, 'job-nope')).toBeNull();
  });

  it('returns null for a malformed evidence file rather than a pass', () => {
    writeFileSync(join(evidenceDir, 'job-bad.json'), '{"jobId":"job-bad"}');
    expect(readPatchTestEvidence(evidenceDir, 'job-bad')).toBeNull();
  });

  it('reads a well-formed evidence file', () => {
    writeEvidence('job-ok', 'a'.repeat(64));
    const ev = readPatchTestEvidence(evidenceDir, 'job-ok');
    expect(ev?.passed).toBe(true);
    expect(ev?.patchSha256).toBe('a'.repeat(64));
  });
});

describe('parseStagedAt', () => {
  it('parses an ISO string and rejects anything else', () => {
    expect(parseStagedAt('2026-12-05T00:00:00.000Z')).toBe(Date.parse('2026-12-05T00:00:00.000Z'));
    expect(parseStagedAt('not a date')).toBeUndefined();
    expect(parseStagedAt(123)).toBeUndefined();
    expect(parseStagedAt(undefined)).toBeUndefined();
  });
});

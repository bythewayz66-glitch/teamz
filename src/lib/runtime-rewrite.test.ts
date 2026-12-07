import { describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BRIEF_STANDING_RULES,
  buildDenialBrief,
  buildMatchContext,
  collectNeedCandidates,
  compileBrief,
  countJudgmentCalls,
  countJudgmentDecisions,
  emptyRunnerState,
  findTestEvidence,
  isJudgmentQuotaExhausted,
  JESSE_BYPASS_ENABLED,
  JUDGMENT_QUOTA_PER_HOUR,
  matchAgentForNeed,
  mechanicalReview,
  patchExists,
  processDue,
  recordJudgmentCall,
  routeDenial,
  routeNeeds,
  runDenialRework,
  shouldBypassReviewer,
  validatePatchFile,
  type RunnerAgent,
  type RunnerState,
} from '../../scripts/runner-lib';
import { SKILL_ALIASES } from '../../scripts/skill-aliases';
import { createJob, repoCheckTemplate } from './jobs';
import { decideApprovalByDecider, decideApprovalByReviewer, requestApproval } from './governance';
import type { AgentSkill } from '../types';

const T0 = new Date(2026, 10, 26, 10, 0, 0);
const T0_MS = T0.getTime();

function agent(id: string, name: string, skills?: AgentSkill[]): RunnerAgent {
  return {
    id,
    name,
    endpointUrl: 'http://127.0.0.1:8897/chat',
    model: 'openai-fast',
    provider: 'pollinations',
    ...(skills ? { skills } : {}),
  };
}

function silentLog(): (message: string) => void {
  return () => {};
}

function commandStub() {
  return async () => ({
    ok: true,
    exitCode: 0,
    output: '',
    timedOut: false,
    blocked: false,
    blockedReason: null,
  });
}

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'runtime-rewrite-'));
}

function writePatch(patchDir: string, patch: Record<string, unknown>): string {
  mkdirSync(patchDir, { recursive: true });
  const path = join(patchDir, `${patch.jobId as string}.json`);
  writeFileSync(path, JSON.stringify(patch));
  return path;
}

/** A temp repo with one code file and one doc file to patch against. */
function fixtureRepo(): { root: string; code: string; doc: string } {
  const root = tmpDir();
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'docs'), { recursive: true });
  const code = 'export const x = 1;\nexport const y = 2;\n';
  const doc = '# Guide\n\nSome words here.\n';
  writeFileSync(join(root, 'src', 'thing.ts'), code);
  writeFileSync(join(root, 'docs', 'guide.md'), doc);
  return { root, code, doc };
}

function codePatch(jobId: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    jobId,
    file: 'src/thing.ts',
    oldText: 'export const x = 1;',
    newText: 'export const x = 2;',
    message: 'bump x',
    ...overrides,
  };
}

describe('mechanicalReview — Runtime 1, the mechanical review gate', () => {
  it('denies when no patch is staged for a job that should have one', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('no patch staged for job job-1');
    expect(r.reason).toContain(join(patchDir, 'job-1.json'));
    expect(r.needsJudgment).toBe(false);
  });

  it('denies a malformed patch (not JSON)', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    mkdirSync(patchDir, { recursive: true });
    writeFileSync(join(patchDir, 'job-1.json'), '{not json');
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('not valid JSON');
  });

  it('denies a patch touching a blocked path', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1', { file: '.github/workflows/x.yml' }));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('blocked');
  });

  it('denies when oldText occurs zero times — the evidence names the count', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1', { oldText: 'export const z = 9;' }));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('occurs 0 times');
  });

  it('denies when oldText occurs twice — ambiguous patches never apply', () => {
    const root = tmpDir();
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'thing.ts'), 'export const x = 1;\nexport const x = 1;\n');
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1'));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('occurs 2 times');
  });

  it('denies when oldText equals newText — the diff is not real', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1', { newText: 'export const x = 1;' }));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('changes nothing');
  });

  it('denies a patch changing more than 50 lines', () => {
    const root = tmpDir();
    mkdirSync(join(root, 'src'), { recursive: true });
    const oldText = Array.from({ length: 30 }, (_, i) => `line ${i}`).join('\n');
    writeFileSync(join(root, 'src', 'thing.ts'), `${oldText}\n`);
    const newText = Array.from({ length: 30 }, (_, i) => `changed ${i}`).join('\n');
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1', { oldText, newText }));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('cap is 50');
  });

  it('denies a code patch with no test evidence — never assumes tests passed', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1'));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('no test evidence');
  });

  it('passes a code patch with passing test evidence — and it still needs judgment', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1'));
    const r = mechanicalReview(
      {
        kind: 'stage',
        jobId: 'job-1',
        targetAgentId: 'agent-atlas',
        brief: 'Push it.',
        patchExpected: true,
        testEvidence: { status: 'pass', command: 'npx vitest run src/thing.test.ts' },
      },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('pass');
    expect(r.needsJudgment).toBe(true);
    expect(r.reason).toContain('escalating to judgment');
  });

  it('denies a code patch whose tests failed — the reason carries the failing output', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1'));
    const r = mechanicalReview(
      {
        kind: 'stage',
        jobId: 'job-1',
        targetAgentId: 'agent-atlas',
        brief: 'Push it.',
        patchExpected: true,
        testEvidence: { status: 'fail', output: 'FAIL src/thing.test.ts — 1 failed' },
      },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('tests failed');
    expect(r.reason).toContain('1 failed');
  });

  it('passes a docs-only patch with no test evidence — docs need no tests', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    writePatch(patchDir, codePatch('job-1', { file: 'docs/guide.md', oldText: 'Some words here.', newText: 'Better words here.' }));
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', targetAgentId: 'agent-atlas', brief: 'Push it.', patchExpected: true },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('pass');
    expect(r.needsJudgment).toBe(false);
  });

  it('passes a NO-CHANGE reply with no patch — verified nothing to change', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const r = mechanicalReview(
      {
        kind: 'stage',
        jobId: 'job-1',
        targetAgentId: 'agent-atlas',
        brief: 'Push it.',
        replyText: 'NO-CHANGE',
        patchExpected: true,
      },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('pass');
    expect(r.checks.some((c) => c.name === 'patch' && c.detail.includes('NO-CHANGE'))).toBe(true);
  });

  it('passes a NO-CHANGE reply with an explanation — agents reply "NO-CHANGE: <why>", not the bare word', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const r = mechanicalReview(
      {
        kind: 'stage',
        jobId: 'job-1',
        targetAgentId: 'agent-atlas',
        brief: 'Push it.',
        replyText: 'NO-CHANGE: nothing verifiably wrong.',
        patchExpected: true,
      },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('pass');
    expect(r.checks.some((c) => c.name === 'patch' && c.detail.includes('NO-CHANGE'))).toBe(true);
  });

  it('still validates a staged patch when the reply claims NO-CHANGE — the claim excuses a missing patch, never an unvalidated one', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    // oldText occurs twice in the target file, so the patch is invalid.
    writePatch(patchDir, {
      jobId: 'job-1',
      file: 'src/thing.ts',
      oldText: 'export const x = 1;',
      newText: 'export const x = 1; // changed',
      message: 'contradictory patch',
    });
    // Make oldText occur twice so validation fails.
    writeFileSync(join(root, 'src', 'thing.ts'), 'export const x = 1;\nexport const x = 1;\n');
    const r = mechanicalReview(
      {
        kind: 'stage',
        jobId: 'job-1',
        targetAgentId: 'agent-atlas',
        brief: 'Push it.',
        replyText: 'NO-CHANGE: nothing verifiably wrong.',
        patchExpected: true,
      },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('deny');
    expect(r.reason).toContain('2 times');
  });

  it('does not check for a patch when none is expected — a pre-execution review cannot see one yet', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const r = mechanicalReview(
      { kind: 'stage', jobId: 'job-1', stage: 'build', targetAgentId: 'agent-atlas', brief: 'Do the build step.' },
      { patchDir, repoRoot: root },
    );
    expect(r.decision).toBe('pass');
    expect(r.checks.some((c) => c.name === 'patch' && c.detail.includes('no patch expected'))).toBe(true);
  });

  it('denies carve-outs in an ungated item, passes them in a gated one', () => {
    const denied = mechanicalReview({
      kind: 'assignment',
      targetAgentId: 'agent-atlas',
      brief: 'Publish the release notes.',
    });
    expect(denied.decision).toBe('deny');
    expect(denied.reason).toContain('high-stakes work');
    const passed = mechanicalReview({
      kind: 'stage',
      stage: 'release',
      targetAgentId: 'agent-atlas',
      brief: 'Publish the release notes.',
      gated: true,
      highStakes: true,
    });
    expect(passed.decision).toBe('pass');
    expect(passed.needsJudgment).toBe(true);
  });

  it('does not trip the carve-out scan on the standing rules — "Spend your budget" is boilerplate, not the assignment', () => {
    const target = agent('agent-qa-tester', 'QA Tester');
    const compiled = compileBrief(
      '@QA Tester write the test plan for the next mem20 change and report back.\nExpected output: a test plan.',
      target,
    );
    expect(compiled.ok).toBe(true);
    expect(compiled.briefs[0]).toContain('Spend your budget');
    const r = mechanicalReview({ kind: 'assignment', targetAgentId: target.id, brief: compiled.briefs[0] });
    expect(r.decision).toBe('pass');
  });

  it('patchExists finds a staged patch file and nothing else', () => {
    const patchDir = tmpDir();
    expect(patchExists(patchDir, 'job-1')).toBe(false);
    writePatch(patchDir, codePatch('job-1'));
    expect(patchExists(patchDir, 'job-1')).toBe(true);
    expect(patchExists(patchDir, 'job-2')).toBe(false);
  });

  it('findTestEvidence reads the newest TESTS PASS / TESTS FAIL marker from the job runs', () => {
    const job = createJob({
      name: 'Job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    expect(findTestEvidence(job, job.id).status).toBe('missing');
    const run = {
      id: 'run-1',
      jobId: job.id,
      stage: 'build' as const,
      agentId: 'agent-atlas',
      prompt: 'Build.',
      status: 'ok' as const,
      output: `TESTS PASS ${job.id} npx vitest run src/thing.test.ts`,
      conversationId: 'conv-build-room',
      messageId: null,
      startedAt: T0_MS,
      finishedAt: T0_MS + 1000,
      blockedReason: null,
      approvalId: null,
      kind: 'prompt' as const,
    };
    const withEvidence = { ...job, runs: [run] };
    const found = findTestEvidence(withEvidence, job.id);
    expect(found.status).toBe('pass');
    expect(found.command).toContain('npx vitest run src/thing.test.ts');
    const failed = { ...withEvidence, runs: [{ ...run, output: `TESTS FAIL ${job.id} 1 failed` }] };
    expect(findTestEvidence(failed, job.id).status).toBe('fail');
  });
});

describe('run-patch-tests.py — the allowlisted test runner', () => {
  const script = join(process.cwd(), 'scripts', 'run-patch-tests.py');

  function runScript(patchPath: string, repo: string, extra: string[] = []): { code: number; out: string } {
    try {
      const out = execFileSync('python3', [script, patchPath, '--repo', repo, ...extra], { encoding: 'utf-8' });
      return { code: 0, out };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, out: `${e.stdout ?? ''}${e.stderr ?? ''}` };
    }
  }

  it('agrees with validatePatchFile on a fixture matrix (--validate-only parity)', () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const cases: Array<{ patch: Record<string, unknown>; expectOk: boolean }> = [
      { patch: codePatch('job-ok'), expectOk: true },
      { patch: codePatch('job-blocked', { file: 'secrets/key.txt' }), expectOk: false },
      { patch: codePatch('job-missing', { oldText: 'export const z = 9;' }), expectOk: false },
      { patch: codePatch('job-equal', { newText: 'export const x = 1;' }), expectOk: false },
      { patch: codePatch('bad-id', { jobId: 'not-a-job' }), expectOk: false },
      { patch: codePatch('job-multiline', { message: 'line one\nline two' }), expectOk: false },
    ];
    for (const { patch, expectOk } of cases) {
      const path = writePatch(patchDir, patch);
      const ts = validatePatchFile(path, root);
      const py = runScript(path, root, ['--validate-only']);
      expect(ts.ok, `TS validatePatchFile for ${patch.jobId}`).toBe(expectOk);
      expect(py.code, `run-patch-tests.py --validate-only for ${patch.jobId}: ${py.out}`).toBe(expectOk ? 0 : 1);
      expect(py.out.includes('TESTS PASS'), `script output for ${patch.jobId}`).toBe(expectOk);
      expect(py.out.includes('TESTS FAIL'), `script output for ${patch.jobId}`).toBe(!expectOk);
      expect(py.out).toContain(String(patch.jobId));
    }
  });

  it('runs the real vitest suite for a code patch touching src/lib/governance.ts', async () => {
    const patchDir = tmpDir();
    const path = writePatch(patchDir, {
      jobId: 'job-governance-check',
      file: 'src/lib/governance.ts',
      oldText: "export const GATED_STAGES: readonly JobStage[] = ['release', 'advertise', 'sell'];",
      newText: "export const GATED_STAGES: readonly JobStage[] = ['release', 'advertise', 'sell']; // check",
      message: 'governance check',
    });
    // NOTE: --evidence-dir must point at a temp dir — the script's
    // default (/var/lib/teamz-runner/patch-tests) does not exist in CI
    // and the runner cannot create it, so the script dies on the
    // evidence write before it ever prints a marker.
    const { code, out } = runScript(path, process.cwd(), ['--evidence-dir', tmpDir()]);
    expect(out).toContain('TESTS PASS job-governance-check');
    expect(code).toBe(0);
  }, 60_000);

  it('passes a docs-only patch without running anything', () => {
    const patchDir = tmpDir();
    const path = writePatch(patchDir, {
      jobId: 'job-docs-check',
      file: 'docs/ORCHESTRATOR.md',
      // NOTE: this line must exist verbatim in docs/ORCHESTRATOR.md —
      // an earlier version of this fixture used the old header line
      // "the Build Room moving. It runs every 15 minutes …", which the
      // Dec 3 doc rewrite removed, and the test failed on a 0-occurrence
      // oldText. Keep the fixture line in sync with the doc.
      oldText: 'After the week the cron entry is deleted.',
      newText: 'After the week, the cron entry is deleted.',
      message: 'docs check',
    });
    const { code, out } = runScript(path, process.cwd(), ['--evidence-dir', tmpDir()]);
    expect(code).toBe(0);
    expect(out).toContain('TESTS PASS job-docs-check docs-only, no code');
  });

  it('fails, never silently passes, for a file with no configured test command', () => {
    // NOTE: scripts/runner-tick.ts is the fixture, not scripts/runner.ts —
    // runner.ts maps by stem to src/lib/runner.test.ts (which tests
    // runner-lib, not runner.ts), so it DOES have a configured test
    // command. runner-tick.ts has no test file anywhere in the repo.
    const patchDir = tmpDir();
    const path = writePatch(patchDir, {
      jobId: 'job-runner-check',
      file: 'scripts/runner-tick.ts',
      oldText: 'export function reapOrphansOnDisk(path: string, nowMs: number): RhythmEvent[] {',
      newText: 'export function reapOrphansOnDisk(path: string, nowMs: number): RhythmEvent[] { // check',
      message: 'runner check',
    });
    const { code, out } = runScript(path, process.cwd(), ['--evidence-dir', tmpDir()]);
    expect(code).toBe(1);
    expect(out).toContain('TESTS FAIL job-runner-check');
    expect(out).toContain('no test command configured for scripts/runner-tick.ts');
  });
});

describe('compileBrief — Runtime 4, the brief compiler', () => {
  const target = agent('agent-atlas', 'Atlas');

  it('compiles a valid draft and appends the five standing rules verbatim', () => {
    const r = compileBrief(
      '@Atlas Draft the build plan for the next mem20 change, with exact steps.\nExpected output: a build plan.',
      target,
    );
    expect(r.ok).toBe(true);
    expect(r.briefs).toHaveLength(1);
    expect(r.briefs[0]).toContain(BRIEF_STANDING_RULES);
    expect(r.briefs[0]).toContain('@Atlas');
    expect(r.briefs[0]).toContain('Expected output: a build plan.');
  });

  it('refuses a draft with no @mention of the target, naming the missing field', () => {
    const r = compileBrief(
      'Draft the build plan for the next mem20 change, with exact steps.\nExpected output: a build plan.',
      target,
    );
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('@mention');
  });

  it('refuses a draft whose task sentence is too short', () => {
    const r = compileBrief('@Atlas Do it now.\nExpected output: x.', target);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('brief missing task');
  });

  it('refuses a draft with no expected output', () => {
    const r = compileBrief('@Atlas Draft the build plan for the next mem20 change, with exact steps.', target);
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('brief missing expected output');
  });

  it('refuses carve-outs in an ungated draft, allows them when gated', () => {
    const draft = '@Atlas Publish the release notes for the next mem20 change.\nExpected output: published notes.';
    const refused = compileBrief(draft, target);
    expect(refused.ok).toBe(false);
    expect(refused.reason).toContain('high-stakes');
    const allowed = compileBrief(draft, target, { gated: true });
    expect(allowed.ok).toBe(true);
  });

  it('truncates a long draft to 2000 chars before appending the rules', () => {
    const long = `@Atlas ${'Write the test plan for the next mem20 change. '.repeat(60)}\nExpected output: a test plan.`;
    const r = compileBrief(long, target);
    expect(r.ok).toBe(true);
    const core = r.briefs[0].split('\n\nWorking rules:')[0];
    expect(core.length).toBeLessThanOrEqual(2000);
    expect(r.briefs[0]).toContain(BRIEF_STANDING_RULES);
  });

  it('splits a draft naming two files into one brief per file', () => {
    const r = compileBrief(
      '@Atlas Fix the drift check in src/lib/governance.ts. Also fix the same drift check in src/lib/jobs.ts. Both need a one-line change.\nExpected output: both files fixed.',
      target,
    );
    expect(r.ok).toBe(true);
    expect(r.briefs).toHaveLength(2);
    expect(r.briefs[0]).toContain('src/lib/governance.ts');
    expect(r.briefs[0]).not.toContain('src/lib/jobs.ts');
    expect(r.briefs[1]).toContain('src/lib/jobs.ts');
    expect(r.briefs[1]).not.toContain('src/lib/governance.ts');
  });
});

describe('routeDenial — Runtime 3, the denial router', () => {
  const plan = {
    stage: 'build' as const,
    agentId: 'agent-atlas',
    prompt: 'Do the routine build step.',
    expectedOutput: 'Built.',
    contextStages: [] as never[],
    humanInput: false,
  };

  function denialState() {
    return {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-reviewer', 'Reviewer'),
        agent('agent-minimal-change-engineer', 'Minimal Change Engineer'),
        agent('agent-scout', 'Scout', [{ key: 'build', label: 'Build', level: 5 }]),
      ],
    };
  }

  it('the Reviewer-named fixer wins over the matcher', () => {
    const state = denialState();
    const route = routeDenial(
      {
        jobId: 'job-1',
        jobName: 'Job',
        stage: 'build',
        reason: 'the build step touches a blocked path. — FIX BY: @agent-minimal-change-engineer',
        fixByAgentId: 'agent-minimal-change-engineer',
        failedAgentId: 'agent-atlas',
        plan,
      },
      state,
      T0_MS,
    );
    expect(route.ok).toBe(true);
    if (route.ok) {
      expect(route.agentId).toBe('agent-minimal-change-engineer');
      expect(route.source).toBe('fix-by');
      expect(route.prompt).toContain('@Minimal Change Engineer');
    }
  });

  it('a FIX BY naming the failed agent is refused — the matcher picks someone else', () => {
    const state = denialState();
    const route = routeDenial(
      {
        jobId: 'job-1',
        jobName: 'Job',
        stage: 'build',
        reason: 'the build step touches a blocked path. — FIX BY: @agent-atlas',
        fixByAgentId: 'agent-atlas',
        failedAgentId: 'agent-atlas',
        plan,
      },
      state,
      T0_MS,
    );
    expect(route.ok).toBe(true);
    if (route.ok) {
      expect(route.agentId).toBe('agent-scout');
      expect(route.source).toBe('match');
    }
  });

  it('a FIX BY naming an unknown agent falls through to the matcher — never an invented id', () => {
    const state = denialState();
    const route = routeDenial(
      {
        jobId: 'job-1',
        jobName: 'Job',
        stage: 'build',
        reason: 'the build step touches a blocked path. — FIX BY: @agent-ghost',
        fixByAgentId: 'agent-ghost',
        failedAgentId: 'agent-atlas',
        plan,
      },
      state,
      T0_MS,
    );
    expect(route.ok).toBe(true);
    if (route.ok) {
      expect(route.agentId).toBe('agent-scout');
      expect(route.agentId).not.toBe('agent-ghost');
    }
  });

  it('no fixer at all queues to the supervisor queue — never dropped', () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
    };
    const route = routeDenial(
      {
        jobId: 'job-1',
        jobName: 'Job',
        stage: 'build',
        reason: 'the build step touches a blocked path.',
        failedAgentId: 'agent-atlas',
        plan,
      },
      state,
      T0_MS,
    );
    expect(route.ok).toBe(false);
    if (!route.ok) {
      expect(route.queuedTo).toBe('supervisor');
      expect(route.reason).toContain('no fixer found');
    }
  });

  it('the corrected brief is a template: numbered issues, original brief, expected output, rules', () => {
    const brief = buildDenialBrief(
      {
        jobId: 'job-1',
        jobName: 'Reviewable job',
        stage: 'build',
        reason: 'the build step touches a blocked path. The scope is wrong.',
        failedAgentId: 'agent-atlas',
        plan,
      },
      'Scout',
    );
    expect(brief).toContain('@Scout');
    expect(brief).toContain('Fix stage "build" of job "Reviewable job"');
    expect(brief).toContain('1. the build step touches a blocked path.');
    expect(brief).toContain('2. The scope is wrong.');
    expect(brief).toContain('Original brief: Do the routine build step.');
    expect(brief).toContain('Expected output: Built.');
    expect(brief).toContain('Rules: STAGE ALWAYS');
  });

  it('a denial with no plan and no original brief cannot be built — and runDenialRework still routes the fallback to the named fixer', async () => {
    const state = denialState();
    const route = routeDenial(
      {
        jobId: 'job-1',
        stage: 'build',
        reason: 'the build step touches a blocked path. — FIX BY: @agent-minimal-change-engineer',
        fixByAgentId: 'agent-minimal-change-engineer',
        failedAgentId: 'agent-atlas',
      },
      state,
      T0_MS,
    );
    expect(route.ok).toBe(false);
    if (!route.ok) expect(route.reason).toContain('no stage plan or original brief');

    const calls: Array<{ agentId: string; prompt: string }> = [];
    const fired: string[] = [];
    const out = await runDenialRework(
      {
        jobId: 'job-1',
        stage: 'build',
        reason: 'the build step touches a blocked path. — FIX BY: @agent-minimal-change-engineer',
        fixByAgentId: 'agent-minimal-change-engineer',
        failedAgentId: 'agent-atlas',
      },
      'agent-atlas',
      'test',
      {
        state,
        dispatch: async (a, prompt) => {
          calls.push({ agentId: a.id, prompt });
          return 'Fixed.';
        },
        dispatchReview: async () => 'APPROVE: fine.',
        agentsById: new Map(state.agents.map((a) => [a.id, a])),
        channelId: 'conv-build-room',
        emit: (line) => fired.push(line),
        preferredAgentId: 'agent-minimal-change-engineer',
        fallbackPrompt:
          '@Minimal Change Engineer fix the build step without the blocked path.\nExpected output: the fixed build step.',
        nowMs: T0_MS,
      },
    );
    expect(out.ok).toBe(true);
    expect(out.agentId).toBe('agent-minimal-change-engineer');
    expect(calls).toHaveLength(1);
    expect(calls[0].prompt).toContain('fix the build step without the blocked path');
    expect(fired.some((f) => f.includes('routing the Reviewer-named fixer'))).toBe(true);
  });
});

describe('matchAgentForNeed — deterministic skill matching', () => {
  it('scores by skill level and follows the alias map (billing → finance)', () => {
    expect(SKILL_ALIASES['billing']).toBe('finance');
    const agents = [
      agent('agent-finance', 'Finance', [{ key: 'finance', label: 'Finance', level: 4 }]),
      agent('agent-frontend', 'Frontend', [{ key: 'frontend', label: 'Frontend', level: 5 }]),
    ];
    const match = matchAgentForNeed('Fix the billing flow for the next launch', agents, {});
    expect(match?.agentId).toBe('agent-finance');
    expect(match?.score).toBe(4);
    expect(match?.matchedSkills).toEqual(['finance']);
  });

  it('prior-stage ownership is worth +10 — the last good agent wins a tie', () => {
    const agents = [
      agent('agent-a', 'A', [{ key: 'build', label: 'Build', level: 5 }]),
      agent('agent-b', 'B', [{ key: 'build', label: 'Build', level: 5 }]),
    ];
    const match = matchAgentForNeed('the build step failed', agents, { priorOwnerAgentId: 'agent-b' });
    expect(match?.agentId).toBe('agent-b');
    expect(match?.score).toBe(15);
  });

  it('unavailable agents are a hard filter — stranded, backed off, dispatched', () => {
    const agents = [
      agent('agent-best', 'Best', [{ key: 'build', label: 'Build', level: 5 }]),
      agent('agent-next', 'Next', [{ key: 'build', label: 'Build', level: 3 }]),
    ];
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        { ...agents[0], provider: undefined },
        agents[1],
      ],
    };
    const ctx = buildMatchContext(state, T0_MS, {});
    expect(ctx.unavailableAgentIds?.has('agent-best')).toBe(true);
    const match = matchAgentForNeed('the build step failed', state.agents, ctx);
    expect(match?.agentId).toBe('agent-next');
  });

  it('equal scores break to the least-recently-used agent', () => {
    const agents = [
      agent('agent-a', 'A', [{ key: 'build', label: 'Build', level: 5 }]),
      agent('agent-b', 'B', [{ key: 'build', label: 'Build', level: 5 }]),
    ];
    const match = matchAgentForNeed('the build step failed', agents, {
      lastRunAtByAgent: new Map([
        ['agent-a', T0_MS - 1000],
        ['agent-b', T0_MS - 9000],
      ]),
    });
    expect(match?.agentId).toBe('agent-b');
  });

  it('score 0 for every agent is null — an unassigned need, never a guess', () => {
    const agents = [agent('agent-frontend', 'Frontend', [{ key: 'frontend', label: 'Frontend', level: 5 }])];
    expect(matchAgentForNeed('Fix the quantum flux capacitor', agents, {})).toBeNull();
  });
});

describe('judgment quota meter — 5/hour per reviewer, judgment calls only', () => {
  it('counts only judgment dispatches inside the rolling hour', () => {
    const state = emptyRunnerState();
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 1000);
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 2000);
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 3000);
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 3600_001);
    expect(countJudgmentCalls(state, 'agent-reviewer', T0_MS)).toBe(3);
    expect(isJudgmentQuotaExhausted(state, 'agent-reviewer', T0_MS)).toBe(false);
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 4000);
    recordJudgmentCall(state, 'agent-reviewer', T0_MS - 5000);
    expect(countJudgmentCalls(state, 'agent-reviewer', T0_MS)).toBe(5);
    expect(isJudgmentQuotaExhausted(state, 'agent-reviewer', T0_MS)).toBe(true);
    expect(JUDGMENT_QUOTA_PER_HOUR).toBe(5);
  });

  it('mechanical denials are not metered — the gate records no judgment call', () => {
    const state = emptyRunnerState();
    mechanicalReview({ kind: 'assignment', targetAgentId: 'agent-atlas', brief: 'Publish the release notes.' });
    expect(countJudgmentCalls(state, 'agent-reviewer', T0_MS)).toBe(0);
    expect(state.judgmentCalls).toEqual({});
  });

  it('the audit helper counts Reviewer decisions only, inside the hour', () => {
    const approvals = [
      decideApprovalByReviewer(requestApproval('job-1', 'Job', 'build', 'r', T0_MS - 1000), 'approved', 'ok', T0_MS - 500),
      decideApprovalByReviewer(requestApproval('job-2', 'Job', 'build', 'r', T0_MS - 1000), 'denied', 'no', T0_MS - 400),
      decideApprovalByReviewer(requestApproval('job-3', 'Job', 'build', 'r', T0_MS - 7200_000), 'approved', 'ok', T0_MS - 7200_000),
    ];
    expect(countJudgmentDecisions(approvals, T0_MS)).toBe(2);
  });
});

describe('Jesse bypass — ships DISABLED until authenticated (design §8 Q2)', () => {
  it('the master switch is false', () => {
    expect(JESSE_BYPASS_ENABLED).toBe(false);
  });

  it('a Jesse-initiated job does not bypass while the switch is off', () => {
    const job = createJob({
      name: 'Job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
      initiatedBy: 'jesse',
    });
    expect(shouldBypassReviewer(job)).toBe(false);
    expect(shouldBypassReviewer(job, false)).toBe(false);
  });

  it('the check itself works when the flag is passed true — and only for Jesse-initiated jobs', () => {
    const jesseJob = createJob({
      name: 'Job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
      initiatedBy: 'jesse',
    });
    const fleetJob = createJob({
      name: 'Job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    expect(shouldBypassReviewer(jesseJob, true)).toBe(true);
    expect(shouldBypassReviewer(fleetJob, true)).toBe(false);
  });
});

describe('routeNeeds — Runtime 2, the need router', () => {
  function failedRun(jobId: string, stage: 'build', agentId: string, at: number, output: string) {
    return {
      id: `run-${stage}-${at}`,
      jobId,
      stage,
      agentId,
      prompt: 'Build.',
      status: 'failed' as const,
      output,
      conversationId: 'conv-build-room',
      messageId: null,
      startedAt: at,
      finishedAt: at + 1000,
      blockedReason: null,
      approvalId: null,
      kind: 'prompt' as const,
    };
  }

  function okRun(jobId: string, stage: 'build', agentId: string, at: number, durationMs: number) {
    return {
      id: `run-${stage}-${at}`,
      jobId,
      stage,
      agentId,
      prompt: 'Build.',
      status: 'ok' as const,
      output: 'Built.',
      conversationId: 'conv-build-room',
      messageId: null,
      startedAt: at,
      finishedAt: at + durationMs,
      blockedReason: null,
      approvalId: null,
      kind: 'prompt' as const,
    };
  }

  function stuckJob() {
    const job = createJob({
      name: 'Stuck job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    return {
      ...job,
      runs: [
        failedRun(job.id, 'build', 'agent-atlas', T0_MS - 3000, 'boom: something broke'),
        failedRun(job.id, 'build', 'agent-atlas', T0_MS - 1000, 'boom: something broke'),
      ],
    };
  }

  it('writes one need file for a stuck job — and no second job, the stuck job IS the work', () => {
    const needsDir = tmpDir();
    const state: RunnerState = { ...emptyRunnerState(), agents: [agent('agent-atlas', 'Atlas')], jobs: [stuckJob()] };
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(1);
    expect(report.jobsCreated).toHaveLength(0);
    const files = readdirSync(needsDir).filter((n) => n.endsWith('.json'));
    expect(files).toHaveLength(1);
    const need = JSON.parse(readFileSync(join(needsDir, files[0]), 'utf-8')) as Record<string, unknown>;
    expect(need.source).toBe('need-router');
    expect(need.job_id).toBe(state.jobs[0].id);
    expect(String(need.need)).toContain('Stuck job');
    expect(report.lines.some((l) => l.includes('no second job created'))).toBe(true);
  });

  it('dedups within 24h — the same need is not written twice', () => {
    const needsDir = tmpDir();
    const state: RunnerState = { ...emptyRunnerState(), agents: [agent('agent-atlas', 'Atlas')], jobs: [stuckJob()] };
    expect(routeNeeds(state, needsDir, T0_MS, {}).needsWritten).toHaveLength(1);
    const second = routeNeeds(state, needsDir, T0_MS + 60_000, {});
    expect(second.needsWritten).toHaveLength(0);
    expect(second.lines.some((l) => l.includes('duplicate need'))).toBe(true);
  });

  it('caps at one need per tick even with two stuck jobs', () => {
    const needsDir = tmpDir();
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [stuckJob(), stuckJob()],
    };
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(1);
  });

  it('detects a slow stage (G1) and creates a need-based job for a matching agent', () => {
    const needsDir = tmpDir();
    const job = createJob({
      name: 'Slow job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    // The slow run was done by an agent no longer on the roster, so no
    // prior-owner +10 applies — the skill match (slow -> performance) decides.
    const slowJob = { ...job, runs: [okRun(job.id, 'build', 'agent-gone', T0_MS - 1000, 45 * 60_000)] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-perf', 'Perf', [{ key: 'performance', label: 'Performance', level: 4 }]),
      ],
      jobs: [slowJob],
    };
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(1);
    expect(report.jobsCreated).toHaveLength(1);
    const need = JSON.parse(readFileSync(join(needsDir, report.needsWritten[0]), 'utf-8')) as Record<string, unknown>;
    expect(need.source).toBe('need-router-gap');
    expect(String(need.need)).toContain('slow');
    const created = state.jobs.find((j) => j.id === report.jobsCreated[0]);
    expect(created).toBeDefined();
    expect(created?.stages).toHaveLength(5);
    expect(created?.stages.map((s) => s.stage)).toEqual(['design', 'build', 'implement', 'upgrade', 'document']);
    expect(created?.stages[0].agentId).toBe('agent-perf');
    // Idempotent: a second tick does not rebuild the job.
    const second = routeNeeds(state, needsDir, T0_MS + 60_000, {});
    expect(second.jobsCreated).toHaveLength(0);
  });

  it('detects a no-progress job (G2) — runs in 7 days, none ok', () => {
    const needsDir = tmpDir();
    const job = createJob({
      name: 'Blocked job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    const blockedJob = { ...job, runs: [failedRun(job.id, 'build', 'agent-atlas', T0_MS - 1000, 'boom')] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-debug', 'Debugger', [{ key: 'debugging', label: 'Debugging', level: 4 }]),
      ],
      jobs: [blockedJob],
    };
    const candidates = collectNeedCandidates(state, T0_MS);
    expect(candidates.some((c) => c.kind === 'gap' && c.text.includes('no successful progress'))).toBe(true);
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(1);
    expect(report.jobsCreated).toHaveLength(1);
  });

  it('records an unassigned need in state when no agent matches — never dropped, never a dream alone', () => {
    const needsDir = tmpDir();
    const job = createJob({
      name: 'Slow job',
      channelId: 'conv-build-room',
      schedule: { kind: 'manual' },
      stages: [{ stage: 'build', agentId: 'agent-atlas', prompt: 'Build.', expectedOutput: 'Built.' }],
    });
    const slowJob = { ...job, runs: [okRun(job.id, 'build', 'agent-gone', T0_MS - 1000, 45 * 60_000)] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [slowJob],
    };
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(1);
    expect(report.unassigned).toHaveLength(1);
    expect(report.jobsCreated).toHaveLength(0);
    expect(state.unassignedNeeds).toHaveLength(1);
    expect(state.unassignedNeeds[0].reason).toContain('no skill match');
    const gates = state.channelMessages.filter((m) => m.kind === 'gate');
    expect(gates.some((m) => m.text.includes('no agent matches the need'))).toBe(true);
  });

  it('denied / parked jobs are triage work, never needs', () => {
    const needsDir = tmpDir();
    const job = stuckJob();
    const parkedJob = { ...job, status: 'awaiting_approval' as const };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [parkedJob],
      approvals: [
        decideApprovalByReviewer(
          requestApproval(job.id, job.name, 'build', 'needs a decision', T0_MS - 1000),
          'denied',
          'too risky',
          T0_MS - 500,
        ),
      ],
    };
    expect(collectNeedCandidates(state, T0_MS)).toHaveLength(0);
    const report = routeNeeds(state, needsDir, T0_MS, {});
    expect(report.needsWritten).toHaveLength(0);
    expect(report.lines.some((l) => l.includes('triage work, not needs'))).toBe(true);
  });

  it('runs inside processDue and writes the need file there', async () => {
    const needsDir = tmpDir();
    const state: RunnerState = { ...emptyRunnerState(), agents: [agent('agent-atlas', 'Atlas')], jobs: [stuckJob()] };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'should never run',
      executeCommand: commandStub(),
      log: silentLog(),
      needsDir,
    });
    expect(fired.some((f) => f.includes('need-router: wrote need'))).toBe(true);
    expect(readdirSync(needsDir).filter((n) => n.endsWith('.json'))).toHaveLength(1);
    expect(out.jobs[0].status).toBe('active');
  });
});

describe('processDue — the four runtimes working together', () => {
  function upgradeJob(workdir: string, jobId?: string) {
    const job = repoCheckTemplate(
      {
        channelId: 'conv-build-room',
        agentId: 'agent-atlas',
        workdir,
        schedule: { kind: 'interval', everyMs: 1000 },
      },
      T0_MS,
    );
    const withId = jobId ? { ...job, id: jobId } : job;
    const designRun = {
      id: 'run-design',
      jobId: withId.id,
      stage: 'design' as const,
      agentId: 'agent-atlas',
      prompt: 'Design.',
      status: 'ok' as const,
      output: 'Design done.',
      conversationId: 'conv-build-room',
      messageId: null,
      startedAt: T0_MS - 3000,
      finishedAt: T0_MS - 2000,
      blockedReason: null,
      approvalId: null,
      kind: 'prompt' as const,
    };
    const implementRun = {
      ...designRun,
      id: 'run-implement',
      stage: 'implement' as const,
      output: 'Staged patch: src/thing.ts, old text, new text.',
      startedAt: T0_MS - 2000,
      finishedAt: T0_MS - 1000,
    };
    return { ...withId, currentStageIndex: 2, runs: [designRun, implementRun] };
  }

  it('an upgrade stage with no patch is denied by the mechanical gate and sent back to implement — no Reviewer call, no supervisor queue', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const job = upgradeJob(root);
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
    };
    const calls: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
    });
    expect(calls).toEqual([]);
    // The denial is still recorded (audit trail + send-back count) …
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('denied');
    expect(out.approvals[0].decidedBy).toBe('mechanical-gate');
    expect(out.approvals[0].reason).toContain('no patch staged');
    // … but the job is rewound to implement, active and due at once,
    // instead of parking at upgrade behind a denial that can never be
    // fixed from there — and nothing goes to the supervisor queue.
    expect(out.jobs[0].currentStageIndex).toBe(1);
    expect(out.jobs[0].status).toBe('active');
    expect(out.jobs[0].lastRunAt).toBe(0);
    expect(out.supervisorQueue).toHaveLength(0);
    expect(fired.some((f) => f.includes('DENIED by mechanical gate'))).toBe(true);
    expect(fired.some((f) => f.includes('sent back to implement'))).toBe(true);
  });

  it('a job already parked at upgrade behind a no-patch denial is rewound by the sweep, not left there until the denial expires', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const job = upgradeJob(root);
    // Manual schedule so the rewound job is not re-dispatched in the
    // same tick — this test isolates the sweep itself.
    const parked = { ...job, status: 'awaiting_approval' as const, schedule: { kind: 'manual' as const } };
    const priorDenial = decideApprovalByDecider(
      requestApproval(job.id, job.name, 'upgrade', 'needs a decision', T0_MS - 1000),
      'denied',
      'no patch staged for job job-x (checked /var/lib/teamz-runner/patches/job-x.json)',
      'mechanical-gate',
      T0_MS - 500,
    );
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [parked],
      approvals: [priorDenial],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'should never run — the sweep rewinds, the job is manual so it is not re-dispatched',
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
    });
    // Rewound to implement, active and due at once — the parked job
    // does not wait out the 12h denial TTL.
    expect(out.jobs[0].currentStageIndex).toBe(1);
    expect(out.jobs[0].status).toBe('active');
    expect(out.jobs[0].lastRunAt).toBe(0);
    expect(fired.some((f) => f.includes('sent back to implement'))).toBe(true);
  });

  it('a parked job that already had its send-back is sent to Dreamz by the sweep, not rewound again', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const needsDir = tmpDir();
    const job = upgradeJob(root);
    const parked = { ...job, status: 'awaiting_approval' as const };
    const denial = (when: number) =>
      decideApprovalByDecider(
        requestApproval(job.id, job.name, 'upgrade', 'needs a decision', when - 1000),
        'denied',
        'no patch staged for job job-x (checked /var/lib/teamz-runner/patches/job-x.json)',
        'mechanical-gate',
        when - 500,
      );
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [parked],
      approvals: [denial(T0_MS - 2000), denial(T0_MS - 1000)],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'should never run',
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
      needsDir,
    });
    expect(out.jobs[0].currentStageIndex).toBe(2);
    expect(out.jobs[0].status).toBe('paused');
    expect(readdirSync(needsDir).filter((n) => n.endsWith('.json'))).toHaveLength(1);
    expect(fired.some((f) => f.includes('sent all the way back to Dreamz'))).toBe(true);
  });

  it('a second no-patch upgrade denial goes all the way back to Dreamz, not around again', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const needsDir = tmpDir();
    const job = upgradeJob(root);
    const priorDenial = decideApprovalByDecider(
      requestApproval(job.id, job.name, 'upgrade', 'needs a decision', T0_MS - 1000),
      'denied',
      'no patch staged for job job-x (checked /var/lib/teamz-runner/patches/job-x.json)',
      'mechanical-gate',
      T0_MS - 500,
    );
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
      approvals: [priorDenial],
    };
    const calls: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
      needsDir,
    });
    expect(calls).toEqual([]);
    // Send-back already used up: parked, and a need written to Dreamz.
    expect(out.jobs[0].currentStageIndex).toBe(2);
    expect(out.jobs[0].status).toBe('paused');
    expect(readdirSync(needsDir).filter((n) => n.endsWith('.json'))).toHaveLength(1);
    expect(fired.some((f) => f.includes('sent all the way back to Dreamz'))).toBe(true);
  });

  it('an implement run with no staged patch is marked failed, with a reason telling the agent to stage a patch', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const job = upgradeJob(root);
    const atImplement = { ...job, currentStageIndex: 1, runs: [job.runs[0]] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [atImplement],
    };
    const calls: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'Did some work, here is a summary of the change.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
    });
    expect(calls).toEqual(['agent-atlas']);
    const implementRun = out.jobs[0].runs.find((r) => r.stage === 'implement');
    expect(implementRun?.status).toBe('failed');
    expect(implementRun?.output).toContain('no patch staged');
    expect(implementRun?.output).toContain('stage a patch via stage_patch');
    // Stays at implement to retry — it did not advance to upgrade.
    expect(out.jobs[0].currentStageIndex).toBe(1);
    expect(out.jobs[0].status).toBe('active');
    expect(fired.some((f) => f.includes('FAILED — no patch staged'))).toBe(true);
  });

  it('an implement run that stages a patch passes, and a NO-CHANGE reply passes without one', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const job = upgradeJob(root);
    writePatch(patchDir, codePatch(job.id));
    const atImplement = { ...job, currentStageIndex: 1, runs: [job.runs[0]] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [atImplement],
    };
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => 'Staged the fix.',
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
    });
    expect(out.jobs[0].runs.find((r) => r.stage === 'implement')?.status).toBe('ok');
    expect(out.jobs[0].currentStageIndex).toBe(2);

    // NO-CHANGE: no patch file, still passes.
    const patchDir2 = tmpDir();
    const atImplement2 = { ...job, currentStageIndex: 1, runs: [job.runs[0]] };
    const state2: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [atImplement2],
    };
    const { state: out2 } = await processDue(state2, T0, {
      dispatchPrompt: async () => 'NO-CHANGE: nothing verifiably wrong.',
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir: patchDir2,
      repoRoot: root,
    });
    expect(out2.jobs[0].runs.find((r) => r.stage === 'implement')?.status).toBe('ok');
    expect(out2.jobs[0].currentStageIndex).toBe(2);
  });

  it('a second implement run with no patch staged goes all the way back to Dreamz', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const needsDir = tmpDir();
    const job = upgradeJob(root);
    const priorFail = {
      ...job.runs[1],
      id: 'run-implement-1',
      status: 'failed' as const,
      output: '[implement FAILED: no patch staged — you must stage a patch via stage_patch before completing implement.]',
      startedAt: T0_MS - 2000,
      finishedAt: T0_MS - 1000,
    };
    const atImplement = { ...job, currentStageIndex: 1, runs: [job.runs[0], priorFail] };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [atImplement],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'Did more work, still no patch.',
      executeCommand: commandStub(),
      log: silentLog(),
      patchDir,
      repoRoot: root,
      needsDir,
    });
    const implementRuns = out.jobs[0].runs.filter((r) => r.stage === 'implement');
    expect(implementRuns).toHaveLength(2);
    expect(implementRuns[1].status).toBe('failed');
    // Send-back used up: parked, need written to Dreamz.
    expect(out.jobs[0].status).toBe('paused');
    expect(readdirSync(needsDir).filter((n) => n.endsWith('.json'))).toHaveLength(1);
    expect(fired.some((f) => f.includes('sent all the way back to Dreamz'))).toBe(true);
  });

  it('an upgrade stage with a valid patch and passing tests goes to the Reviewer, is approved, and the push command runs', async () => {
    const { root } = fixtureRepo();
    const patchDir = tmpDir();
    const job = upgradeJob(root);
    writePatch(patchDir, codePatch(job.id));
    const withEvidence = {
      ...job,
      runs: [
        ...job.runs,
        {
          ...job.runs[1],
          id: 'run-tests',
          stage: 'implement' as const,
          output: `TESTS PASS ${job.id} npx vitest run src/thing.test.ts`,
          startedAt: T0_MS - 500,
          finishedAt: T0_MS - 100,
        },
      ],
    };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [withEvidence],
    };
    const calls: string[] = [];
    let commandRan = false;
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-reviewer') return 'APPROVE: patch verified, tests pass.';
        return 'should never run';
      },
      executeCommand: async () => {
        commandRan = true;
        return { ok: true, exitCode: 0, output: 'PUSHED: abc123', timedOut: false, blocked: false, blockedReason: null };
      },
      log: silentLog(),
      patchDir,
      repoRoot: root,
    });
    expect(calls).toEqual(['agent-reviewer']);
    expect(commandRan).toBe(true);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('approved');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    expect(out.jobs[0].currentStageIndex).toBe(3);
    const upgradeRun = out.jobs[0].runs.find((r) => r.stage === 'upgrade');
    expect(upgradeRun?.status).toBe('ok');
    expect(fired.some((f) => f.includes('APPROVED by Reviewer'))).toBe(true);
  });

  it('a judgment quota exhausted parks the job with no approval filed and no Reviewer call', async () => {
    const job = createJob({
      name: 'Reviewable job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          flags: { requiresReview: true },
        },
      ],
    });
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
      judgmentCalls: {
        'agent-reviewer': [T0_MS - 1000, T0_MS - 2000, T0_MS - 3000, T0_MS - 4000, T0_MS - 5000],
      },
    };
    const calls: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual([]);
    expect(out.approvals).toHaveLength(0);
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(fired.some((f) => f.includes('judgment quota exhausted (5/5 in the last hour)'))).toBe(true);
  });
});

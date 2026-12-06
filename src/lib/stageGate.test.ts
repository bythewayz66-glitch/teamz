import { describe, expect, it } from 'vitest';
import { evaluateStageGate, isStageGateStage, MIN_REPORT_CHARS } from './stageGate';

const PLAN = `Plan for the change.

- Read src/lib/jobs.ts and confirm the stage-completion choke point.
- Add the gate call before the run is recorded, so a killed tick cannot
  leave a gated stage recorded as ok.
- Cover the refusal path with a test that drives processDue directly.
- Run typecheck and the full suite before opening the pull request.`;

const BUILD = `Built the change.

Changed src/lib/jobs.ts to consult the stage gate before recording the run,
and added src/lib/stageGate.ts with the per-stage checks. Typecheck is clean
and the full suite passes, including the new refusal-path tests.`;

const DOC = `# Report

The stage gate now runs inside the tick, at the single stage-completion
choke point, so a killed tick cannot leave a gated stage recorded as ok.

## What changed

- src/lib/jobs.ts consults the gate before recording the run.
- src/lib/stageGate.ts holds the checks.`;

describe('isStageGateStage', () => {
  it('gates design, build, upgrade and document', () => {
    for (const s of ['design', 'build', 'upgrade', 'document']) expect(isStageGateStage(s)).toBe(true);
  });

  it('does not gate implement (patchStaging.ts owns it) or the draft stages', () => {
    for (const s of ['implement', 'release', 'advertise', 'sell']) expect(isStageGateStage(s)).toBe(false);
  });
});

describe('evaluateStageGate — design', () => {
  it('passes a structured plan', () => {
    expect(evaluateStageGate('design', PLAN).advance).toBe(true);
  });

  it('passes a plan that names a file even without a list', () => {
    const prose = `${'We will change the gate in src/lib/jobs.ts so it runs before the run is recorded. '.repeat(4)}`;
    expect(evaluateStageGate('design', prose).advance).toBe(true);
  });

  it('refuses a short stub', () => {
    const v = evaluateStageGate('design', "I'll look into it.");
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/too short/);
  });

  it('refuses a refusal', () => {
    const v = evaluateStageGate('design', `I cannot do this. ${'x'.repeat(MIN_REPORT_CHARS)}`);
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/refusal/);
  });

  it('refuses a long reply that is not a plan', () => {
    const v = evaluateStageGate('design', 'The design is fine and everything is understood. '.repeat(6));
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/not a plan/);
  });

  it('refuses empty output', () => {
    const v = evaluateStageGate('design', '   ');
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/no output/);
  });
});

describe('evaluateStageGate — build', () => {
  it('passes a report that names the files it changed', () => {
    expect(evaluateStageGate('build', BUILD).advance).toBe(true);
  });

  it('refuses a substantive report that names no file', () => {
    const v = evaluateStageGate('build', 'I built the thing and it works well. '.repeat(8));
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/names no file/);
  });

  it('refuses a placeholder on a short reply', () => {
    const v = evaluateStageGate('build', `TODO: build it. ${'x'.repeat(MIN_REPORT_CHARS)}`);
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/placeholder/);
  });
});

describe('evaluateStageGate — upgrade', () => {
  it('passes a command that printed PUSHED', () => {
    const v = evaluateStageGate('upgrade', '', {
      command: { ok: true, exitCode: 0, output: 'PUSHED abc1234 src/lib/jobs.ts +12/-2', blocked: false, blockedReason: null },
    });
    expect(v.advance).toBe(true);
  });

  it('passes a command that printed NOTHING-TO-PUSH', () => {
    const v = evaluateStageGate('upgrade', '', {
      command: { ok: true, exitCode: 0, output: 'NOTHING-TO-PUSH', blocked: false, blockedReason: null },
    });
    expect(v.advance).toBe(true);
  });

  it('refuses a command that exited 0 with no push record', () => {
    const v = evaluateStageGate('upgrade', '', {
      command: { ok: true, exitCode: 0, output: 'done', blocked: false, blockedReason: null },
    });
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/no push record/);
  });

  it('refuses a failed command', () => {
    const v = evaluateStageGate('upgrade', '', {
      command: { ok: false, exitCode: 1, output: 'fatal: not a git repository', blocked: false, blockedReason: null },
    });
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/failed \(exit 1\)/);
  });

  it('refuses a blocked command', () => {
    const v = evaluateStageGate('upgrade', '', {
      command: { ok: false, exitCode: null, output: '', blocked: true, blockedReason: 'not on the allowlist' },
    });
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/blocked/);
  });

  it('gates a prompt upgrade on carrying a version', () => {
    expect(evaluateStageGate('upgrade', `Upgraded to 4.1.0. ${'detail '.repeat(40)}`).advance).toBe(true);
    const v = evaluateStageGate('upgrade', `Upgraded everything nicely. ${'detail '.repeat(40)}`);
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/no version/);
  });
});

describe('evaluateStageGate — document', () => {
  it('passes a multi-line report', () => {
    expect(evaluateStageGate('document', DOC).advance).toBe(true);
  });

  it('refuses a single-line reply', () => {
    const v = evaluateStageGate('document', `Done. ${'x'.repeat(MIN_REPORT_CHARS)}`);
    expect(v.advance).toBe(false);
    if (!v.advance) expect(v.reason).toMatch(/single line/);
  });
});

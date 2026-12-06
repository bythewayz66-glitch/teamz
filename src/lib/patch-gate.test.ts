import { describe, expect, it } from 'vitest';
import {
  applyStagedPatch,
  countOccurrences,
  isBlockedPatchPath,
  isGatedStage,
  MIN_REPORT_CHARS,
  verifyStageOutput,
  verifyStagedPatch,
  type StagedPatch,
} from './patch-gate';

const JOB = 'job-dreamz-42';

function patch(over: Partial<StagedPatch> = {}): StagedPatch {
  return {
    jobId: JOB,
    file: 'src/features/notes.ts',
    oldText: 'export const LIMIT = 10;',
    newText: 'export const LIMIT = 25;',
    message: 'notes: raise page limit to 25',
    stagedAt: '2026-12-06T00:00:00.000Z',
    ...over,
  };
}

const FILE = 'export const LIMIT = 10;\nexport const NAME = "notes";\n';

describe('isBlockedPatchPath', () => {
  it('blocks workflow, secrets, requirements and env files', () => {
    for (const p of [
      '.github/workflows/ci.yml',
      'secrets/key.txt',
      'requirements.txt',
      'config/.env',
      '../escape.ts',
      '/abs/path.ts',
    ]) {
      expect(isBlockedPatchPath(p)).toBe(true);
    }
  });

  it('allows ordinary source files', () => {
    expect(isBlockedPatchPath('src/features/notes.ts')).toBe(false);
    expect(isBlockedPatchPath('docs/README.md')).toBe(false);
  });
});

describe('countOccurrences', () => {
  it('counts non-overlapping matches', () => {
    expect(countOccurrences('aaaa', 'aa')).toBe(2);
    expect(countOccurrences('abc', 'z')).toBe(0);
    expect(countOccurrences('abc', '')).toBe(0);
  });
});

describe('verifyStagedPatch', () => {
  it('accepts a real, applicable patch', () => {
    const r = verifyStagedPatch(JOB, patch(), FILE);
    expect(r.ok).toBe(true);
  });

  it('rejects a missing patch — the implement wall', () => {
    const r = verifyStagedPatch(JOB, null, FILE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no patch was staged/);
  });

  it('rejects a patch staged for a different job', () => {
    const r = verifyStagedPatch(JOB, patch({ jobId: 'job-other' }), FILE);
    expect(r.ok).toBe(false);
  });

  it('rejects a no-op patch', () => {
    const r = verifyStagedPatch(JOB, patch({ newText: 'export const LIMIT = 10;' }), FILE);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/changes nothing/);
  });

  it('rejects oldText that does not occur exactly once', () => {
    const twice = 'x\nx\n';
    const r = verifyStagedPatch(JOB, patch({ oldText: 'x', newText: 'y' }), twice);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/exactly once/);
  });

  it('rejects a patch against a file that does not exist', () => {
    const r = verifyStagedPatch(JOB, patch(), null);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/does not exist/);
  });

  it('rejects a blocked path', () => {
    const r = verifyStagedPatch(JOB, patch({ file: '.github/workflows/ci.yml' }), FILE);
    expect(r.ok).toBe(false);
  });

  it('rejects a patch with no commit message', () => {
    const r = verifyStagedPatch(JOB, patch({ message: '   ' }), FILE);
    expect(r.ok).toBe(false);
  });
});

describe('applyStagedPatch', () => {
  it('applies the change exactly once', () => {
    const out = applyStagedPatch(FILE, patch());
    expect(out).toContain('export const LIMIT = 25;');
    expect(out).not.toContain('export const LIMIT = 10;');
    expect(out).toContain('export const NAME = "notes";');
  });
});

/* ---------------------------------------------------------------------------
 * Stage gates — design / build / implement / upgrade / document
 * ------------------------------------------------------------------------- */

const LONG = 'x'.repeat(MIN_REPORT_CHARS + 50);

describe('isGatedStage', () => {
  it('gates the five prompt stages and not the draft stages', () => {
    for (const s of ['design', 'build', 'implement', 'upgrade', 'document']) {
      expect(isGatedStage(s)).toBe(true);
    }
    for (const s of ['release', 'advertise', 'sell', 'nonsense']) {
      expect(isGatedStage(s)).toBe(false);
    }
  });
});

describe('verifyStageOutput — implement', () => {
  it('accepts a valid staged patch', () => {
    const r = verifyStageOutput('implement', 'staged the fix', {
      jobId: JOB,
      patch: patch(),
      fileText: FILE,
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a summary with nothing staged — the implement wall', () => {
    const r = verifyStageOutput('implement', LONG, { jobId: JOB, patch: null, fileText: null });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no patch was staged/);
  });

  it('accepts an explicit NO-CHANGE with nothing staged', () => {
    const r = verifyStageOutput('implement', 'NO-CHANGE — the claim checks out', {
      jobId: JOB,
      patch: null,
      fileText: null,
    });
    expect(r.ok).toBe(true);
  });

  it('rejects NO-CHANGE when a patch is also staged', () => {
    const r = verifyStageOutput('implement', 'NO-CHANGE', {
      jobId: JOB,
      patch: patch(),
      fileText: FILE,
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/NO-CHANGE but a patch is staged/);
  });
});

describe('verifyStageOutput — design', () => {
  it('accepts a plan with a list', () => {
    const plan = `${LONG}\n\n- check docs/surface.json for the tool count\n- check the cartoon page for episode status`;
    expect(verifyStageOutput('design', plan, { jobId: JOB }).ok).toBe(true);
  });

  it('accepts a plan that names a file', () => {
    const plan = `${LONG} The proof lives in docs/surface.json.`;
    expect(verifyStageOutput('design', plan, { jobId: JOB }).ok).toBe(true);
  });

  it('rejects a stub', () => {
    const r = verifyStageOutput('design', 'I will look into it.', { jobId: JOB });
    expect(r.ok).toBe(false);
  });

  it('rejects prose with no file and no list', () => {
    const r = verifyStageOutput('design', LONG, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/not a plan/);
  });
});

describe('verifyStageOutput — build', () => {
  it('accepts a report that names a file', () => {
    const report = `${LONG}\nChanged src/lib/jobs.ts to add the gate.`;
    expect(verifyStageOutput('build', report, { jobId: JOB }).ok).toBe(true);
  });

  it('rejects a report that names no file', () => {
    const r = verifyStageOutput('build', LONG, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/names no file/);
  });
});

describe('verifyStageOutput — upgrade', () => {
  it('accepts a command stage that printed PUSHED', () => {
    const r = verifyStageOutput('upgrade', '', {
      jobId: JOB,
      kind: 'command',
      command: { ok: true, exitCode: 0, output: 'PUSHED abc1234 docs/x.md +1/-1 origin/main=abc1234', blocked: false, blockedReason: null },
    });
    expect(r.ok).toBe(true);
  });

  it('accepts NOTHING-TO-PUSH', () => {
    const r = verifyStageOutput('upgrade', '', {
      jobId: JOB,
      kind: 'command',
      command: { ok: true, exitCode: 0, output: 'NOTHING-TO-PUSH', blocked: false, blockedReason: null },
    });
    expect(r.ok).toBe(true);
  });

  it('rejects a command that exited 0 with no push record', () => {
    const r = verifyStageOutput('upgrade', '', {
      jobId: JOB,
      kind: 'command',
      command: { ok: true, exitCode: 0, output: 'done', blocked: false, blockedReason: null },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no push record/);
  });

  it('rejects a failed command', () => {
    const r = verifyStageOutput('upgrade', '', {
      jobId: JOB,
      kind: 'command',
      command: { ok: false, exitCode: 1, output: 'refused', blocked: false, blockedReason: null },
    });
    expect(r.ok).toBe(false);
  });

  it('rejects a blocked command', () => {
    const r = verifyStageOutput('upgrade', '', {
      jobId: JOB,
      kind: 'command',
      command: { ok: false, exitCode: null, output: '', blocked: true, blockedReason: 'not on allowlist' },
    });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/blocked/);
  });

  it('accepts a prompt upgrade report that carries a version', () => {
    const report = `${LONG}\nBumped VERSION to 4.0.1 and regenerated the manifest.`;
    expect(verifyStageOutput('upgrade', report, { jobId: JOB }).ok).toBe(true);
  });

  it('rejects a prompt upgrade report with no version', () => {
    const r = verifyStageOutput('upgrade', LONG, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/no version/);
  });
});

describe('verifyStageOutput — document', () => {
  it('accepts a multi-line report', () => {
    const report = `${LONG}\n\nSecond paragraph of the report.`;
    expect(verifyStageOutput('document', report, { jobId: JOB }).ok).toBe(true);
  });

  it('rejects a single-line report', () => {
    const r = verifyStageOutput('document', LONG, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/single line/);
  });

  it('rejects a refusal', () => {
    const r = verifyStageOutput('document', `I cannot complete this task. ${LONG}`, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/refusal/);
  });

  it('rejects a placeholder', () => {
    const r = verifyStageOutput('document', `TODO: write the report. ${'y'.repeat(300)}`, { jobId: JOB });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toMatch(/placeholder/);
  });
});

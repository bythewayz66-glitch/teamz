/**
 * End-to-end: a real staged patch file on disk, read through the real
 * filesystem, passes `verifyStagedPatch`.
 *
 * The unit tests in `patchStaging.test.ts` inject in-memory readers, which
 * proves the logic but not the wiring. This test writes an actual
 * `<patchDir>/<jobId>.json` the way `stage_patch` does, points the gate at
 * a real repo directory, and reads both back with `node:fs` — the same
 * shape the live runner uses. It is the regression guard for "the gate
 * works in theory but the file layout is wrong in practice".
 */
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluateImplementGate, verifyStagedPatch, type StagedPatch } from './patchStaging';

const JOB = 'job-disk-1';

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

function stage(patch: StagedPatch): void {
  mkdirSync(patchDir, { recursive: true });
  writeFileSync(join(patchDir, `${patch.jobId}.json`), JSON.stringify(patch), 'utf8');
}

function writeRepoFile(rel: string, body: string): void {
  const full = join(repoDir, rel);
  mkdirSync(join(full, '..'), { recursive: true });
  writeFileSync(full, body, 'utf8');
}

function verify() {
  return verifyStagedPatch({
    jobId: JOB,
    patchDir,
    readPatch: readOrNull,
    readRepoFile: (rel) => readOrNull(join(repoDir, rel)),
  });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'teamz-patch-'));
  patchDir = join(root, 'patches');
  repoDir = join(root, 'repo');
  mkdirSync(repoDir, { recursive: true });
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('verifyStagedPatch against a real patch file on disk', () => {
  it('passes a real staged patch that applies to a real repo file', () => {
    writeRepoFile(
      'src/lib/example.ts',
      ['export const a = 1;', 'export const b = 2;', ''].join('\n'),
    );
    stage({
      jobId: JOB,
      file: 'src/lib/example.ts',
      oldText: 'export const a = 1;',
      newText: 'export const a = 42;',
      message: 'bump a to 42',
      stagedAt: new Date().toISOString(),
    });

    const verdict = verify();
    expect(verdict.ok).toBe(true);
    if (verdict.ok) {
      expect(verdict.patch.file).toBe('src/lib/example.ts');
      expect(verdict.patch.newText).toBe('export const a = 42;');
      // 1 removed + 1 added, counted like git diff --numstat.
      expect(verdict.changedLines).toBe(2);
    }
  });

  it('advances the implement gate on that same real patch', () => {
    writeRepoFile('src/lib/example.ts', 'export const a = 1;\n');
    stage({
      jobId: JOB,
      file: 'src/lib/example.ts',
      oldText: 'export const a = 1;',
      newText: 'export const a = 2;',
      message: 'bump a to 2',
    });

    const gate = evaluateImplementGate({ jobId: JOB, reply: 'Done — staged the change.', verify });
    expect(gate.advance).toBe(true);
    if (gate.advance) expect(gate.patch?.file).toBe('src/lib/example.ts');
  });

  it('refuses when the patch file is absent on disk', () => {
    writeRepoFile('src/lib/example.ts', 'export const a = 1;\n');
    const verdict = verify();
    expect(verdict).toMatchObject({ ok: false, code: 'missing' });
  });

  it('refuses when the patch file on disk is not valid JSON', () => {
    mkdirSync(patchDir, { recursive: true });
    writeFileSync(join(patchDir, `${JOB}.json`), '{ not json', 'utf8');
    expect(verify()).toMatchObject({ ok: false, code: 'unreadable' });
  });

  it('refuses when oldText does not occur in the real repo file', () => {
    writeRepoFile('src/lib/example.ts', 'export const a = 1;\n');
    stage({
      jobId: JOB,
      file: 'src/lib/example.ts',
      oldText: 'export const a = 999;',
      newText: 'export const a = 2;',
      message: 'bump a',
    });
    expect(verify()).toMatchObject({ ok: false, code: 'old-text-not-found' });
  });

  it('refuses when oldText occurs twice in the real repo file', () => {
    writeRepoFile('src/lib/example.ts', 'const x = 1;\nconst x = 1;\n');
    stage({
      jobId: JOB,
      file: 'src/lib/example.ts',
      oldText: 'const x = 1;',
      newText: 'const x = 2;',
      message: 'bump x',
    });
    expect(verify()).toMatchObject({ ok: false, code: 'old-text-ambiguous' });
  });

  it('refuses a real patch that names a file not in the repo', () => {
    stage({
      jobId: JOB,
      file: 'src/lib/ghost.ts',
      oldText: 'a',
      newText: 'b',
      message: 'touch ghost',
    });
    expect(verify()).toMatchObject({ ok: false, code: 'bad-path' });
  });

  it('refuses a real patch that exceeds the 50-line added+removed cap', () => {
    const oldBlock = Array.from({ length: 30 }, (_, i) => `old-${i}`).join('\n');
    const newBlock = Array.from({ length: 30 }, (_, i) => `new-${i}`).join('\n');
    writeRepoFile('src/lib/example.ts', `${oldBlock}\n`);
    stage({
      jobId: JOB,
      file: 'src/lib/example.ts',
      oldText: oldBlock,
      newText: newBlock,
      message: 'replace block',
    });
    // 30 added + 30 removed = 60 > 50 — the push script would refuse this,
    // so the gate must refuse it too.
    expect(verify()).toMatchObject({ ok: false, code: 'too-many-lines' });
  });
});

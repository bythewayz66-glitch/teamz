import { describe, expect, it } from 'vitest';
import { checkContract, deriveContract, describeRule } from './outputContract';

describe('deriveContract', () => {
  it('derives a file rule from a named file', () => {
    const c = deriveContract('a patch to src/lib/jobs.ts');
    expect(c.rules).toContainEqual({ kind: 'mentions-file', path: 'src/lib/jobs.ts' });
  });

  it('derives a JSON rule when the expectation says JSON', () => {
    const c = deriveContract('a JSON report of the failures');
    expect(c.rules.some((r) => r.kind === 'has-json')).toBe(true);
  });

  it('derives a list rule when the expectation says list', () => {
    const c = deriveContract('a list of the failing tests');
    expect(c.rules.some((r) => r.kind === 'has-list')).toBe(true);
  });

  it('derives a min-lines rule from "at least N lines"', () => {
    const c = deriveContract('at least 5 lines of notes');
    expect(c.rules).toContainEqual({ kind: 'min-lines', n: 5 });
  });

  it('derives a code-block rule from "patch"', () => {
    const c = deriveContract('a patch for the bug');
    expect(c.rules.some((r) => r.kind === 'has-code-block')).toBe(true);
  });

  it('derives nothing from an expectation that names nothing checkable', () => {
    const c = deriveContract('do a good job');
    expect(c.rules).toEqual([]);
  });
});

describe('checkContract', () => {
  it('passes an empty contract — the honest answer', () => {
    const r = checkContract(deriveContract('do a good job'), 'done!');
    expect(r.ok).toBe(true);
    expect(r.reason).toContain('nothing checkable');
  });

  it('fails a reply that does not name the required file', () => {
    const r = checkContract(deriveContract('a change to src/lib/jobs.ts'), 'I fixed it.');
    expect(r.ok).toBe(false);
    expect(r.failed).toHaveLength(1);
  });

  it('passes a reply that names the file', () => {
    const r = checkContract(deriveContract('a change to src/lib/jobs.ts'), 'Changed src/lib/jobs.ts to add the guard.');
    expect(r.ok).toBe(true);
  });

  it('derives both a file rule and a code-block rule from "a patch to <file>"', () => {
    const c = deriveContract('a patch to src/lib/jobs.ts');
    expect(c.rules).toHaveLength(2);
    expect(c.rules.some((r) => r.kind === 'mentions-file')).toBe(true);
    expect(c.rules.some((r) => r.kind === 'has-code-block')).toBe(true);
  });

  it('fails a reply with no parseable JSON when JSON was asked for', () => {
    const r = checkContract(deriveContract('a JSON report'), 'all good');
    expect(r.ok).toBe(false);
  });

  it('passes a reply with parseable JSON', () => {
    const r = checkContract(deriveContract('a JSON report'), 'Here: {"failures": []}');
    expect(r.ok).toBe(true);
  });

  it('fails a reply with too few list items', () => {
    const r = checkContract(deriveContract('a list of the failing tests'), '- one test');
    expect(r.ok).toBe(false);
  });

  it('passes a reply with enough list items', () => {
    const r = checkContract(deriveContract('a list of the failing tests'), '- one test\n- two test');
    expect(r.ok).toBe(true);
  });

  it('fails a reply with too few non-empty lines', () => {
    const r = checkContract(deriveContract('at least 3 lines'), 'one line');
    expect(r.ok).toBe(false);
  });

  it('fails a reply with no fenced code block when a patch was asked for', () => {
    const r = checkContract(deriveContract('a patch'), 'I changed the file.');
    expect(r.ok).toBe(false);
  });

  it('passes a reply with a fenced code block', () => {
    const r = checkContract(deriveContract('a patch'), '```ts\nconst a = 1;\n```');
    expect(r.ok).toBe(true);
  });
});

describe('describeRule', () => {
  it('describes each rule kind', () => {
    expect(describeRule({ kind: 'mentions-file', path: 'a.ts' })).toContain('a.ts');
    expect(describeRule({ kind: 'min-lines', n: 3 })).toContain('3');
    expect(describeRule({ kind: 'has-list', minItems: 2 })).toContain('list');
    expect(describeRule({ kind: 'has-code-block' })).toContain('code block');
    expect(describeRule({ kind: 'has-json' })).toContain('JSON');
  });
});

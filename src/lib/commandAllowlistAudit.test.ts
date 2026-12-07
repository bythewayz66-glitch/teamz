import { describe, expect, it } from 'vitest';
import { auditAllowlist, narrowTo } from './commandAllowlistAudit';

describe('auditAllowlist', () => {
  it('passes a narrow, exact entry', () => {
    const a = auditAllowlist([['npm', 'test']]);
    expect(a.clean).toBe(true);
    expect(a.findings).toEqual([]);
  });

  it('flags a bare subcommand tool as wide', () => {
    const a = auditAllowlist([['npm']]);
    expect(a.clean).toBe(false);
    expect(a.findings[0].severity).toBe('wide');
    expect(a.findings[0].reason).toContain('every npm subcommand');
  });

  it('flags a destructive subcommand as dangerous', () => {
    const a = auditAllowlist([['npm', 'publish']]);
    expect(a.findings[0].severity).toBe('dangerous');
  });

  it('flags git push as dangerous', () => {
    expect(auditAllowlist([['git', 'push']]).findings[0].severity).toBe('dangerous');
  });

  it('flags a shell as dangerous because it permits everything', () => {
    const a = auditAllowlist([['bash', '-c', 'rm -rf /']]);
    expect(a.findings[0].severity).toBe('dangerous');
    expect(a.findings[0].reason).toContain('any command');
  });

  it('flags an empty entry', () => {
    expect(auditAllowlist([[]]).findings[0].severity).toBe('dangerous');
  });

  it('reports how many entries are wider than they look', () => {
    const a = auditAllowlist([['npm', 'test'], ['npm'], ['git', 'push']]);
    expect(a.reason).toContain('2 of 3');
  });

  it('is clean for an empty allowlist', () => {
    expect(auditAllowlist([]).clean).toBe(true);
  });
});

describe('narrowTo', () => {
  it('returns the exact argv, not a guess', () => {
    expect(narrowTo(['npm', 'test', '--', '--run'])).toEqual(['npm', 'test', '--', '--run']);
  });

  it('returns a copy, so the caller cannot mutate the source', () => {
    const src = ['npm', 'test'];
    const out = narrowTo(src);
    out.push('x');
    expect(src).toEqual(['npm', 'test']);
  });
});

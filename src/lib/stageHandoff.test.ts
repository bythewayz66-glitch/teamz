import { describe, expect, it } from 'vitest';
import { buildHandoff, HANDOFF } from './stageHandoff';

describe('buildHandoff', () => {
  it('returns an empty handoff for empty output', () => {
    const h = buildHandoff('design', '   ');
    expect(h.text).toBe('');
    expect(h.truncated).toBe(false);
  });

  it('prefers decision-bearing lines over the preamble', () => {
    const output = 'This is an introduction.\nWe decided to use a queue.\nThe file is src/lib/queue.ts.';
    const h = buildHandoff('design', output);
    expect(h.text).toContain('decided');
    expect(h.text).not.toContain('introduction');
  });

  it('falls back to the leading lines when nothing is decision-bearing', () => {
    const h = buildHandoff('design', 'alpha\nbeta\ngamma');
    expect(h.text).toContain('alpha');
  });

  it('caps the handoff at maxChars', () => {
    const output = Array.from({ length: 50 }, (_, i) => `we decided line ${i} ${'x'.repeat(100)}`).join('\n');
    const h = buildHandoff('design', output, { maxChars: 300 });
    expect(h.text.length).toBeLessThanOrEqual(300);
    expect(h.truncated).toBe(true);
  });

  it('caps the number of lines', () => {
    const output = Array.from({ length: 50 }, (_, i) => `we decided ${i}`).join('\n');
    const h = buildHandoff('design', output, { maxLines: 3 });
    expect(h.text.split('\n')).toHaveLength(3);
  });

  it('reports the source length so a reader knows it was cut', () => {
    const output = 'we decided a\nwe decided b';
    const h = buildHandoff('design', output, { maxLines: 1 });
    expect(h.sourceChars).toBe(output.length);
    expect(h.truncated).toBe(true);
  });

  it('is not truncated when the whole output fits', () => {
    const h = buildHandoff('design', 'we decided a');
    expect(h.truncated).toBe(false);
  });

  it('rejects a nonsense cap', () => {
    expect(() => buildHandoff('design', 'x', { maxChars: 0 })).toThrow();
    expect(() => buildHandoff('design', 'x', { maxLines: 0 })).toThrow();
  });

  it('exposes a sane default', () => {
    expect(HANDOFF.maxChars).toBeGreaterThan(0);
  });
});

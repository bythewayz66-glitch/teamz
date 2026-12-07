import { describe, expect, it } from 'vitest';
import { checkRunEvidence } from './runEvidence';

describe('checkRunEvidence', () => {
  it('accepts a prompt run with output', () => {
    const v = checkRunEvidence({ kind: 'prompt', status: 'ok', output: 'I did the work.' });
    expect(v.evidenced).toBe(true);
  });

  it('refuses a prompt run marked ok with no output', () => {
    const v = checkRunEvidence({ kind: 'prompt', status: 'ok', output: '   ' });
    expect(v.evidenced).toBe(false);
    expect(v.reason).toContain('nothing to show');
  });

  it('accepts a command run with exit code 0 even when stdout is empty', () => {
    const v = checkRunEvidence({ kind: 'command', status: 'ok', output: '', exitCode: 0 });
    expect(v.evidenced).toBe(true);
  });

  it('refuses a command run marked ok with no exit code', () => {
    const v = checkRunEvidence({ kind: 'command', status: 'ok', output: 'done' });
    expect(v.evidenced).toBe(false);
    expect(v.reason).toContain('no exit code');
  });

  it('refuses a command run marked ok with a non-zero exit code', () => {
    const v = checkRunEvidence({ kind: 'command', status: 'ok', output: '', exitCode: 1 });
    expect(v.evidenced).toBe(false);
    expect(v.reason).toContain('exit code 1');
  });

  it('does not judge a failed run — a failure is its own evidence', () => {
    const v = checkRunEvidence({ kind: 'prompt', status: 'failed', output: '' });
    expect(v.evidenced).toBe(true);
  });

  it('does not judge a blocked run', () => {
    expect(checkRunEvidence({ kind: 'prompt', status: 'blocked', output: '' }).evidenced).toBe(true);
  });
});

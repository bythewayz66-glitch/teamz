/**
 * The failure taxonomy.
 *
 * Pins Teamily.md's rule as code: a missing staged patch gets ONE send-back,
 * the second goes to Dreamz, and a lifecycle reason always outranks prose.
 */
import { describe, expect, it } from 'vitest';
import { classifyFailure, shouldRetry } from './failureTaxonomy';

describe('classifyFailure', () => {
  it('a dispatch timeout is retryable', () => {
    const v = classifyFailure({ stage: 'build', failureReason: 'dispatch-timeout' });
    expect(v.code).toBe('dispatch-timeout');
    expect(v.route).toBe('retry');
    expect(shouldRetry(v)).toBe(true);
  });

  it('an orphaned run is retryable', () => {
    const v = classifyFailure({ stage: 'build', failureReason: 'orphaned' });
    expect(v.code).toBe('orphaned');
    expect(shouldRetry(v)).toBe(true);
  });

  it('a lifecycle reason outranks a blocked reason', () => {
    const v = classifyFailure({
      stage: 'implement',
      failureReason: 'dispatch-timeout',
      blockedReason: 'no approval',
    });
    expect(v.code).toBe('dispatch-timeout');
  });

  it('an approval block routes to the Reviewer, never a retry', () => {
    const v = classifyFailure({ stage: 'release', blockedReason: 'gated stage has no live approval' });
    expect(v.code).toBe('approval-blocked');
    expect(v.route).toBe('reviewer');
    expect(shouldRetry(v)).toBe(false);
  });

  it('any other block goes to Dreamz', () => {
    const v = classifyFailure({ stage: 'build', blockedReason: 'file scope refused a bare dot' });
    expect(v.code).toBe('gate-refused');
    expect(v.route).toBe('dreamz');
  });

  it('a first missing patch gets one send-back', () => {
    const v = classifyFailure({ stage: 'implement', hasStagedPatch: false, priorSendBacks: 0 });
    expect(v.code).toBe('no-staged-patch');
    expect(v.route).toBe('retry');
    expect(shouldRetry(v)).toBe(true);
    expect(v.reason).toContain('one send-back');
  });

  it('a second missing patch goes to Dreamz — no second retry', () => {
    const v = classifyFailure({ stage: 'implement', hasStagedPatch: false, priorSendBacks: 1 });
    expect(v.code).toBe('no-staged-patch');
    expect(v.route).toBe('dreamz');
    expect(shouldRetry(v)).toBe(false);
    expect(v.reason).toContain('no-second-retry');
  });

  it('the same rule covers upgrade', () => {
    const v = classifyFailure({ stage: 'upgrade', hasStagedPatch: false, priorSendBacks: 1 });
    expect(v.route).toBe('dreamz');
  });

  it('a staged patch means the patch rule does not fire', () => {
    const v = classifyFailure({ stage: 'implement', hasStagedPatch: true, output: 'staged a patch' });
    expect(v.code).toBe('agent-error');
  });

  it('an empty reply is retryable once', () => {
    for (const output of ['', '   ', null, undefined, 'NO-CHANGE', 'n/a']) {
      const v = classifyFailure({ stage: 'design', output });
      expect(v.code).toBe('empty-output');
      expect(shouldRetry(v)).toBe(true);
    }
  });

  it('substantive output that still failed goes to Dreamz', () => {
    const v = classifyFailure({ stage: 'design', output: 'Here is a real design with checks.' });
    expect(v.code).toBe('agent-error');
    expect(v.route).toBe('dreamz');
    expect(shouldRetry(v)).toBe(false);
  });
});

import { describe, expect, it } from 'vitest';
import { checkDelegation, DELEGATION, grantDelegation, type Delegation } from './approvalDelegation';

const T0 = 1_700_000_000_000;
const HOUR = 3_600_000;

const delegation = (over: Partial<Delegation> = {}): Delegation => ({
  delegateAgentId: 'agent-principal-architect',
  grantedAt: T0,
  expiresAt: T0 + 2 * HOUR,
  stages: [],
  ...over,
});

describe('checkDelegation', () => {
  it('refuses when there is no delegation', () => {
    const r = checkDelegation({ delegation: null, stage: 'release', nowMs: T0, reviewerLastSeenAt: T0 - 2 * HOUR });
    expect(r.allowed).toBe(false);
  });

  it('allows a valid delegation after the Reviewer has been silent long enough', () => {
    const r = checkDelegation({ delegation: delegation(), stage: 'release', nowMs: T0 + HOUR, reviewerLastSeenAt: T0 - 2 * HOUR });
    expect(r.allowed).toBe(true);
    if (r.allowed) expect(r.delegateAgentId).toBe('agent-principal-architect');
  });

  it('refuses while the Reviewer is still active', () => {
    const r = checkDelegation({ delegation: delegation(), stage: 'release', nowMs: T0 + HOUR, reviewerLastSeenAt: T0 + HOUR - 60_000 });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('silence');
  });

  it('refuses an expired delegation', () => {
    const r = checkDelegation({ delegation: delegation(), stage: 'release', nowMs: T0 + 3 * HOUR, reviewerLastSeenAt: T0 - 5 * HOUR });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('expired');
  });

  it('refuses a stage the delegation does not cover', () => {
    const r = checkDelegation({ delegation: delegation({ stages: ['document'] }), stage: 'sell', nowMs: T0 + HOUR, reviewerLastSeenAt: T0 - 2 * HOUR });
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('does not cover');
  });

  it('covers every gated stage when the stage list is empty', () => {
    const r = checkDelegation({ delegation: delegation({ stages: [] }), stage: 'sell', nowMs: T0 + HOUR, reviewerLastSeenAt: T0 - 2 * HOUR });
    expect(r.allowed).toBe(true);
  });

  it('refuses a delegation to the Reviewer itself', () => {
    const r = checkDelegation({ delegation: delegation({ delegateAgentId: 'agent-reviewer' }), stage: 'release', nowMs: T0 + HOUR, reviewerLastSeenAt: T0 - 2 * HOUR });
    expect(r.allowed).toBe(false);
  });

  it('refuses when the Reviewer has never been seen', () => {
    const r = checkDelegation({ delegation: delegation(), stage: 'release', nowMs: T0 + HOUR, reviewerLastSeenAt: null });
    expect(r.allowed).toBe(false);
  });
});

describe('grantDelegation', () => {
  it('clamps a long delegation to the maximum', () => {
    const d = grantDelegation({ delegateAgentId: 'agent-a', nowMs: T0, durationMs: 100 * HOUR });
    expect(d.expiresAt - T0).toBe(DELEGATION.maxMs);
  });

  it('refuses a delegation to the Reviewer', () => {
    expect(() => grantDelegation({ delegateAgentId: 'agent-reviewer', nowMs: T0, durationMs: HOUR })).toThrow();
  });

  it('refuses a non-positive duration', () => {
    expect(() => grantDelegation({ delegateAgentId: 'agent-a', nowMs: T0, durationMs: 0 })).toThrow();
  });
});

import { describe, expect, it } from 'vitest';
import { actionsForStage, checkScope, type ScopedApproval } from './approvalScope';

const approval = (over: Partial<ScopedApproval> = {}): ScopedApproval => ({
  id: 'appr-1',
  jobId: 'job-a',
  stage: 'release',
  actions: ['release'],
  decidedAt: 1_700_000_000_000,
  ...over,
});

describe('checkScope', () => {
  it('allows a stage whose actions are all covered', () => {
    const r = checkScope(approval(), ['release']);
    expect(r.allowed).toBe(true);
    expect(r.uncovered).toEqual([]);
  });

  it('refuses an action the approval does not cover', () => {
    const r = checkScope(approval(), ['release', 'spend']);
    expect(r.allowed).toBe(false);
    expect(r.uncovered).toEqual(['spend']);
    expect(r.reason).toContain('own decision');
  });

  it('treats an approval that names no action as covering nothing', () => {
    const r = checkScope(approval({ actions: [] }), ['release']);
    expect(r.allowed).toBe(false);
    expect(r.reason).toContain('covers nothing');
  });

  it('allows a stage that wants nothing', () => {
    expect(checkScope(approval(), []).allowed).toBe(true);
  });
});

describe('actionsForStage', () => {
  it('maps release to the release action', () => {
    expect(actionsForStage({ stage: 'release' })).toEqual(['release']);
  });

  it('adds spend when the stage spends money', () => {
    expect(actionsForStage({ stage: 'release', spendsMoney: true })).toEqual(['release', 'spend']);
  });

  it('adds publish and delete from their flags', () => {
    expect(actionsForStage({ stage: 'document', publishesPublic: true, destructive: true })).toEqual(['publish', 'delete']);
  });

  it('returns nothing for a routine stage with no flags', () => {
    expect(actionsForStage({ stage: 'design' })).toEqual([]);
  });

  it('maps advertise and sell', () => {
    expect(actionsForStage({ stage: 'advertise' })).toEqual(['advertise']);
    expect(actionsForStage({ stage: 'sell' })).toEqual(['sell']);
  });
});

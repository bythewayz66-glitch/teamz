import { describe, expect, it } from 'vitest';
import {
  describeResyncPlan,
  needsHuman,
  planResync,
  type ResyncFacts,
} from './resyncPlan';

const LOCAL = '30c2123aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const REMOTE = '7b4534ebbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

const facts = (over: Partial<ResyncFacts> = {}): ResyncFacts => ({
  localHead: LOCAL,
  remoteHead: REMOTE,
  dirtyPaths: [],
  ...over,
});

describe('resyncPlan — the Nov 26 case', () => {
  it('a clean tree behind remote fast-forwards, with steps', () => {
    const plan = planResync(facts({ localIsAncestorOfRemote: true }));
    expect(plan.action).toBe('fast_forward');
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.steps.join(' ')).toContain('--ff-only');
    expect(plan.reason).toContain('30c2123');
    expect(plan.reason).toContain('7b4534eb');
    expect(needsHuman(plan)).toBe(false);
  });

  it('the plan names the target sha so the next tick can verify it', () => {
    const plan = planResync(facts({ localIsAncestorOfRemote: true }));
    expect(plan.steps.join(' ')).toContain('7b4534eb');
  });
});

describe('resyncPlan — every branch', () => {
  it('equal heads need nothing', () => {
    const plan = planResync(facts({ remoteHead: LOCAL }));
    expect(plan.action).toBe('none');
    expect(plan.steps).toEqual([]);
    expect(plan.reason).toContain('nothing to re-sync');
  });

  it('local ahead needs nothing — the push is the next step', () => {
    const plan = planResync(facts({ remoteIsAncestorOfLocal: true }));
    expect(plan.action).toBe('none');
    expect(plan.reason).toContain('ahead');
  });

  it('a dirty tree is manual and names the paths', () => {
    const plan = planResync(
      facts({
        dirtyPaths: ['src/lib/runner-lib.ts', 'docs/PUSH_PATH.md'],
        localIsAncestorOfRemote: true,
      }),
    );
    expect(plan.action).toBe('manual');
    expect(plan.blockingPaths).toEqual(['src/lib/runner-lib.ts', 'docs/PUSH_PATH.md']);
    expect(plan.reason).toContain('2 uncommitted path(s)');
    expect(needsHuman(plan)).toBe(true);
  });

  it('a dirty tree wins over a safe fast-forward — never move files under a patch', () => {
    const plan = planResync(facts({ dirtyPaths: ['a.ts'], localIsAncestorOfRemote: true }));
    expect(plan.action).toBe('manual');
  });

  it('diverged heads rebase', () => {
    const plan = planResync(
      facts({ localIsAncestorOfRemote: false, remoteIsAncestorOfLocal: false }),
    );
    expect(plan.action).toBe('rebase');
    expect(plan.steps.join(' ')).toContain('git rebase origin/main');
  });

  it('unchecked ancestry is manual, never a guessed fast-forward', () => {
    const plan = planResync(facts());
    expect(plan.action).toBe('manual');
    expect(plan.steps.join(' ')).toContain('merge-base --is-ancestor');
    expect(plan.reason).toContain('was not checked');
  });

  it('an unknown head is manual', () => {
    expect(planResync(facts({ localHead: '' })).action).toBe('manual');
    expect(planResync(facts({ remoteHead: '' })).action).toBe('manual');
  });
});

describe('resyncPlan — reporting', () => {
  it('describes a none plan in one line', () => {
    const line = describeResyncPlan(planResync(facts({ remoteHead: LOCAL })));
    expect(line.startsWith('re-sync: none')).toBe(true);
    expect(line).not.toContain('\n');
  });

  it('describes an action plan with numbered steps', () => {
    const text = describeResyncPlan(planResync(facts({ localIsAncestorOfRemote: true })));
    expect(text).toContain('re-sync: fast_forward');
    expect(text).toContain('1. git fetch origin main');
    expect(text).toContain('2. git merge --ff-only origin/main');
  });

  it('needsHuman is true only for manual', () => {
    expect(needsHuman(planResync(facts({ remoteHead: LOCAL })))).toBe(false);
    expect(needsHuman(planResync(facts({ localIsAncestorOfRemote: true })))).toBe(false);
    expect(needsHuman(planResync(facts({ dirtyPaths: ['x'] })))).toBe(true);
  });
});

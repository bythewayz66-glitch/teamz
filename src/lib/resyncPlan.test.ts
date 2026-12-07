import { describe, expect, it } from 'vitest';
import { describeResync, planResync } from './resyncPlan';

/**
 * The Nov 26, 2026 case, verbatim from `docs/PUSH_PATH.md`: `/opt/mem20` was
 * at `30c2123` while remote `main` had moved to `7b4534eb`, the tree was
 * clean, and the push refused "remote moved, re-sync first" on every retry.
 */
const NOV26_LOCAL = '30c2123';
const NOV26_REMOTE = '7b4534eb';

describe('planResync — the Nov 26 case', () => {
  it('returns fast_forward with non-empty steps', () => {
    const plan = planResync(NOV26_LOCAL, NOV26_REMOTE, [], true);
    expect(plan.action).toBe('fast_forward');
    expect(plan.steps.length).toBeGreaterThan(0);
    expect(plan.reason).toContain('ancestor');
    // The steps must be executable, not prose: a fetch, the ff-only merge,
    // and a verification that HEAD actually moved.
    expect(plan.steps.join('\n')).toContain('fetch origin main');
    expect(plan.steps.join('\n')).toContain('merge --ff-only origin/main');
    expect(plan.steps.join('\n')).toContain('rev-parse HEAD');
  });

  it('names both SHAs in the plan so the record is auditable', () => {
    const plan = planResync(NOV26_LOCAL, NOV26_REMOTE, [], true);
    expect(plan.reason).toContain(NOV26_LOCAL);
    expect(plan.reason).toContain(NOV26_REMOTE);
  });
});

describe('planResync — equal heads', () => {
  it('returns none with no steps', () => {
    const plan = planResync('abc123', 'abc123', [], true);
    expect(plan.action).toBe('none');
    expect(plan.steps).toEqual([]);
    expect(plan.reason).toContain('nothing to re-sync');
  });

  it('returns none even when the tree is dirty — there is nothing to do', () => {
    // A dirty tree with equal heads is not a re-sync problem; the push
    // preflight refuses it as `dirty_tree`. Planning a manual re-sync here
    // would send the agent to fix the wrong thing.
    const plan = planResync('abc123', 'abc123', ['a.md'], true);
    expect(plan.action).toBe('none');
  });
});

describe('planResync — dirty tree', () => {
  it('returns manual and names the paths', () => {
    const plan = planResync(NOV26_LOCAL, NOV26_REMOTE, ['src/a.ts', 'docs/b.md'], true);
    expect(plan.action).toBe('manual');
    expect(plan.dirtyPaths).toEqual(['src/a.ts', 'docs/b.md']);
    expect(plan.reason).toContain('dirty');
    expect(plan.steps.join('\n')).toContain('src/a.ts');
    expect(plan.steps.join('\n')).toContain('docs/b.md');
  });

  it('is manual even when a fast-forward would otherwise be safe', () => {
    // The ancestry answer says ff is possible, but a dirty tree means the
    // ff would either fail or carry unrelated work. Manual wins.
    const plan = planResync(NOV26_LOCAL, NOV26_REMOTE, ['x.ts'], true);
    expect(plan.action).toBe('manual');
  });

  it('ignores blank entries in the dirty list', () => {
    const plan = planResync(NOV26_LOCAL, NOV26_REMOTE, ['', '  ', 'real.ts'], true);
    expect(plan.action).toBe('manual');
    expect(plan.dirtyPaths).toEqual(['real.ts']);
  });
});

describe('planResync — diverged', () => {
  it('returns rebase when local is not an ancestor of remote', () => {
    const plan = planResync('local111', 'remote222', [], false);
    expect(plan.action).toBe('rebase');
    expect(plan.steps.join('\n')).toContain('rebase origin/main');
    expect(plan.reason).toContain('diverged');
  });
});

describe('planResync — missing inputs', () => {
  it('returns manual when either SHA is empty', () => {
    expect(planResync('', 'abc', [], true).action).toBe('manual');
    expect(planResync('abc', '', [], true).action).toBe('manual');
    expect(planResync('', '', [], true).steps).toEqual([]);
  });
});

describe('describeResync', () => {
  it('is one line naming the action', () => {
    expect(describeResync(planResync(NOV26_LOCAL, NOV26_REMOTE, [], true))).toContain('RESYNC fast_forward');
    expect(describeResync(planResync('a', 'a', [], true))).toContain('RESYNC none');
    expect(describeResync(planResync('a', 'b', ['x'], true))).toContain('RESYNC manual');
  });
});

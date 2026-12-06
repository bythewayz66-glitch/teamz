import { describe, expect, it } from 'vitest';
import {
  DISPATCH_DEADLINE_MS,
  buildDependencyGraph,
  unblocksWhenCleared,
  type GraphApproval,
  type GraphJob,
} from '../../scripts/job-dependency-graph-unblocker';

const T0 = 1_700_000_000_000;
const MIN = 60_000;

/** A minimal job in the shape the runner's state already has. */
function job(over: Partial<GraphJob> = {}): GraphJob {
  return {
    id: over.id ?? 'j1',
    name: over.name ?? 'job',
    status: over.status ?? 'active',
    currentStage: over.currentStage ?? 'design',
    dependsOn: over.dependsOn,
    runs: over.runs,
  };
}

function approval(over: Partial<GraphApproval> & { jobId: string; stage: string }): GraphApproval {
  return {
    id: over.id ?? 'ap-1',
    jobId: over.jobId,
    stage: over.stage,
    status: over.status ?? 'pending',
    consumedAt: over.consumedAt ?? null,
    expiredAt: over.expiredAt ?? null,
  };
}

const run = (over: Partial<{ id: string; stage: string; status: string; startedAt: number }> = {}) => ({
  id: over.id ?? 'run-1',
  stage: over.stage ?? 'design',
  status: over.status ?? 'dispatched',
  startedAt: over.startedAt ?? T0,
});

describe('buildDependencyGraph — no blockers', () => {
  it('reports an active job with no blocker as running', () => {
    const g = buildDependencyGraph([job({ id: 'j1' })], [], T0);
    expect(g.running).toEqual(['j1']);
    expect(g.blocked).toHaveLength(0);
    expect(g.line).toMatch(/No blocked jobs/);
  });

  it('counts done jobs separately and does not call them running', () => {
    const g = buildDependencyGraph([job({ id: 'j1', status: 'done' })], [], T0);
    expect(g.done).toEqual(['j1']);
    expect(g.running).toHaveLength(0);
  });
});

describe('buildDependencyGraph — approvals', () => {
  it('a parked job with no approval record is approval_pending and needs work', () => {
    const g = buildDependencyGraph([job({ id: 'j1', status: 'awaiting_approval' })], [], T0);
    expect(g.blocked[0].critical.kind).toBe('approval_pending');
    expect(g.blocked[0].critical.clearability).toBe('needs_work');
    expect(g.blocked[0].unblockableNow).toBe(false);
  });

  it('a denied approval is approval_denied and needs work', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', status: 'awaiting_approval' })],
      [approval({ jobId: 'j1', stage: 'design', status: 'denied' })],
      T0,
    );
    expect(g.blocked[0].critical.kind).toBe('approval_denied');
    expect(g.blocked[0].critical.clearability).toBe('needs_work');
  });

  it('an approved, unconsumed approval is approval_ready and auto', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', status: 'awaiting_approval' })],
      [approval({ jobId: 'j1', stage: 'design', status: 'approved' })],
      T0,
    );
    expect(g.blocked[0].critical.kind).toBe('approval_ready');
    expect(g.blocked[0].critical.clearability).toBe('auto');
    expect(g.blocked[0].unblockableNow).toBe(true);
  });

  it('a consumed approval is not a blocker (the job is past it)', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', status: 'active' })],
      [approval({ jobId: 'j1', stage: 'design', status: 'approved', consumedAt: T0 + MIN })],
      T0,
    );
    expect(g.blocked).toHaveLength(0);
    expect(g.running).toEqual(['j1']);
  });

  it('an expired approval is ignored, so the job reads as pending again', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', status: 'awaiting_approval' })],
      [approval({ jobId: 'j1', stage: 'design', status: 'approved', expiredAt: T0 + MIN })],
      T0,
    );
    expect(g.blocked[0].critical.kind).toBe('approval_pending');
  });

  it('the newest approval for a job+stage wins (a re-request supersedes a denial)', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', status: 'awaiting_approval' })],
      [
        approval({ id: 'ap-old', jobId: 'j1', stage: 'design', status: 'denied' }),
        approval({ id: 'ap-new', jobId: 'j1', stage: 'design', status: 'approved' }),
      ],
      T0,
    );
    expect(g.blocked[0].critical.kind).toBe('approval_ready');
    expect(g.blocked[0].critical.approvalId).toBe('ap-new');
  });
});

describe('buildDependencyGraph — dispatch and status', () => {
  it('a run dispatched past the deadline is dispatch_overdue and one_action', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', runs: [run({ startedAt: T0 })] })],
      [],
      T0 + DISPATCH_DEADLINE_MS + MIN,
    );
    expect(g.blocked[0].critical.kind).toBe('dispatch_overdue');
    expect(g.blocked[0].critical.clearability).toBe('one_action');
    expect(g.blocked[0].critical.runId).toBe('run-1');
  });

  it('a run dispatched inside the deadline is not overdue', () => {
    const g = buildDependencyGraph([job({ id: 'j1', runs: [run({ startedAt: T0 })] })], [], T0 + MIN);
    expect(g.blocked).toHaveLength(0);
  });

  it('a finished run is never overdue', () => {
    const g = buildDependencyGraph(
      [job({ id: 'j1', runs: [run({ status: 'done', startedAt: T0 })] })],
      [],
      T0 + DISPATCH_DEADLINE_MS * 10,
    );
    expect(g.blocked).toHaveLength(0);
  });

  it('a paused job is one_action', () => {
    const g = buildDependencyGraph([job({ id: 'j1', status: 'paused' })], [], T0);
    expect(g.blocked[0].critical.kind).toBe('paused');
    expect(g.blocked[0].critical.clearability).toBe('one_action');
    expect(g.blocked[0].unblockableNow).toBe(true);
  });

  it('a failed job needs work (the failure path, not a re-run)', () => {
    const g = buildDependencyGraph([job({ id: 'j1', status: 'failed' })], [], T0);
    expect(g.blocked[0].critical.kind).toBe('failed');
    expect(g.blocked[0].critical.clearability).toBe('needs_work');
    expect(g.blocked[0].critical.line).toMatch(/problem dream/);
  });
});

describe('buildDependencyGraph — declared dependencies', () => {
  it('a dependency that is not done blocks the dependent job', () => {
    const g = buildDependencyGraph(
      [job({ id: 'dep', name: 'dep', status: 'active' }), job({ id: 'j1', dependsOn: ['dep'] })],
      [],
      T0,
    );
    const entry = g.blocked.find((b) => b.jobId === 'j1')!;
    expect(entry.critical.kind).toBe('dependency_open');
    expect(entry.critical.dependsOn).toBe('dep');
    expect(g.edges).toEqual([{ from: 'j1', to: 'dep' }]);
  });

  it('a dependency that is done does not block', () => {
    const g = buildDependencyGraph(
      [job({ id: 'dep', status: 'done' }), job({ id: 'j1', dependsOn: ['dep'] })],
      [],
      T0,
    );
    expect(g.blocked).toHaveLength(0);
    expect(g.running).toContain('j1');
  });

  it('a missing dependency is dependency_missing and needs work', () => {
    const g = buildDependencyGraph([job({ id: 'j1', dependsOn: ['ghost'] })], [], T0);
    expect(g.blocked[0].critical.kind).toBe('dependency_missing');
    expect(g.blocked[0].critical.clearability).toBe('needs_work');
  });

  it('a job with both a dependency and a pause reports both, critical = the dependency', () => {
    const g = buildDependencyGraph(
      [job({ id: 'dep', status: 'active' }), job({ id: 'j1', status: 'paused', dependsOn: ['dep'] })],
      [],
      T0,
    );
    const entry = g.blocked.find((b) => b.jobId === 'j1')!;
    expect(entry.blockers.map((b) => b.kind).sort()).toEqual(['dependency_open', 'paused']);
    expect(entry.critical.kind).toBe('dependency_open');
    expect(entry.unblockableNow).toBe(false);
  });
});

describe('buildDependencyGraph — ordering and counts', () => {
  it('orders unblockable jobs before jobs that need work', () => {
    const g = buildDependencyGraph(
      [job({ id: 'needs', status: 'failed' }), job({ id: 'auto', status: 'paused' })],
      [],
      T0,
    );
    expect(g.blocked[0].jobId).toBe('auto');
    expect(g.blocked[1].jobId).toBe('needs');
  });

  it('counts every blocker kind', () => {
    const g = buildDependencyGraph(
      [job({ id: 'p', status: 'paused' }), job({ id: 'f', status: 'failed' })],
      [],
      T0,
    );
    expect(g.counts.paused).toBe(1);
    expect(g.counts.failed).toBe(1);
    expect(g.counts.approval_pending).toBe(0);
  });

  it('the summary line names how many can move now', () => {
    const g = buildDependencyGraph(
      [job({ id: 'p', status: 'paused' }), job({ id: 'f', status: 'failed' })],
      [],
      T0,
    );
    expect(g.line).toMatch(/2 blocked jobs/);
    expect(g.line).toMatch(/1 can move with no new work/);
  });
});

describe('unblocksWhenCleared', () => {
  it('names a dependent job that was waiting only on this one', () => {
    const g = buildDependencyGraph(
      [job({ id: 'dep', status: 'active' }), job({ id: 'j1', dependsOn: ['dep'] })],
      [],
      T0,
    );
    expect(unblocksWhenCleared(g, 'dep')).toEqual(['j1']);
  });

  it('does not name a dependent that has another open blocker', () => {
    const g = buildDependencyGraph(
      [job({ id: 'dep', status: 'active' }), job({ id: 'j1', status: 'paused', dependsOn: ['dep'] })],
      [],
      T0,
    );
    expect(unblocksWhenCleared(g, 'dep')).toEqual([]);
  });

  it('returns nothing for a job nothing depends on', () => {
    const g = buildDependencyGraph([job({ id: 'lonely' })], [], T0);
    expect(unblocksWhenCleared(g, 'lonely')).toEqual([]);
  });
});

import { describe, expect, it } from 'vitest';
import { applyHarvestActions, evaluateHarvest, type HarvestStateLike } from './harvestWatchdog';

const NOW = Date.parse('2026-12-17T19:21:00Z');
const H = 3600_000;

function dryState(): HarvestStateLike {
  // Regression fixture: the exact Dec 17 2026 dry-harvest shape.
  return {
    agents: [{ id: 'agent-orchestrator' }, { id: 'agent-supervisor-build' }],
    jobs: Array.from({ length: 158 }, (_, i) => ({
      id: `job-${i}`,
      status: 'paused',
      enabled: true,
      updatedAt: NOW - 10 * 24 * H,
    })),
    cronJobs: [{ id: 'cron-hound-atlas', enabled: true, lastRunAt: NOW - 4 * H }],
    supervisorQueue: [{ jobId: 'job-1', queuedAt: NOW - 13 * 24 * H }],
    unassignedNeeds: [{ jobId: 'job-2', at: new Date(NOW - 13 * 24 * H).toISOString() }],
  };
}

describe('harvest watchdog — dry harvest regression (Dec 17 2026)', () => {
  it('alerts harvest_dry when newest needz is older than the floor', () => {
    const a = evaluateHarvest(dryState(), NOW, { newestNeedzAtMs: NOW - 8 * H });
    expect(a.alerts.map((x) => x.kind)).toContain('harvest_dry');
  });

  it('alerts budget_exhausted_due_work instead of silently skipping', () => {
    const a = evaluateHarvest(dryState(), NOW, {
      newestNeedzAtMs: NOW,
      budgetUsed: 192,
      budgetCap: 190,
    });
    expect(a.alerts.map((x) => x.kind)).toContain('budget_exhausted_due_work');
  });

  it('auto-resumes paused jobs in a bounded batch, oldest first', () => {
    const s = dryState();
    const a = evaluateHarvest(s, NOW, { newestNeedzAtMs: NOW });
    expect(a.resumeJobIds).toHaveLength(8);
    expect(applyHarvestActions(s, a, NOW)).toBe(true);
    expect(s.jobs.filter((j) => j.status === 'active')).toHaveLength(8);
    expect(s.jobs.filter((j) => j.status === 'paused')).toHaveLength(150);
  });

  it('escalates no-fixer supervisor/unassigned items to fallback fixer', () => {
    const s = dryState();
    const a = evaluateHarvest(s, NOW, { newestNeedzAtMs: NOW });
    expect(a.escalations).toHaveLength(2);
    applyHarvestActions(s, a, NOW);
    expect(s.supervisorQueue[0].assignedTo).toBe('agent-supervisor-build');
    expect(s.unassignedNeeds[0].assignedTo).toBe('agent-supervisor-build');
    // Idempotent: second evaluation escalates nothing new.
    expect(evaluateHarvest(s, NOW, { newestNeedzAtMs: NOW }).escalations).toHaveLength(0);
  });

  it('healthy harvest produces no alerts', () => {
    const s: HarvestStateLike = {
      agents: [{ id: 'agent-orchestrator' }],
      jobs: [{ id: 'j', status: 'active', enabled: true, updatedAt: NOW }],
      cronJobs: [{ id: 'cron-hound-atlas', enabled: true, lastRunAt: NOW - H }],
      supervisorQueue: [],
      unassignedNeeds: [],
    };
    const a = evaluateHarvest(s, NOW, { newestNeedzAtMs: NOW - H, budgetUsed: 10, budgetCap: 5000 });
    expect(a.alerts).toHaveLength(0);
    expect(a.resumeJobIds).toHaveLength(0);
  });
});

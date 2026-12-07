import { describe, expect, it } from 'vitest';
import {
  ACTIVE_WINDOW_MS,
  DISPATCH_TIMEOUT_MS,
  attributeRuns,
  buildAgentActivity,
  buildLiveStats,
} from './liveStats';
import { RUNNER_PACING } from './metering';
import type { RunnerStateSummary } from '../api/runnerState';
import type { UsageDay } from './usageLedger';
import type { ApprovalRequest } from './governance';

const NOW = 1_800_000_000_000;
const MIN = 60_000;

function job(over: {
  id?: string;
  status?: string;
  enabled?: boolean;
  stages?: Array<{ stage: string; agentId: string }>;
  runs?: Array<{ stage?: string; status?: string; startedAt?: number }>;
}) {
  return {
    id: over.id ?? 'job-1',
    name: 'Job',
    schedule: { kind: 'manual' },
    enabled: over.enabled ?? true,
    status: over.status ?? 'active',
    currentStageIndex: 0,
    stages: over.stages ?? [{ stage: 'build', agentId: 'agent-a' }],
    runs: over.runs ?? [],
    lastRunAt: null,
  };
}

function snapshot(over: Partial<RunnerStateSummary> = {}): RunnerStateSummary {
  return {
    ok: true,
    jobs: [],
    triggers: [],
    cronJobs: [],
    approvals: [],
    agents: [
      { id: 'agent-a', name: 'A' },
      { id: 'agent-b', name: 'B' },
      { id: 'agent-c', name: 'C' },
    ],
    channelMessages: [],
    rateLimitRescues: [],
    fetchedAt: NOW,
    ...over,
  };
}

describe('DISPATCH_TIMEOUT_MS', () => {
  it('matches the runner pacing constant it mirrors', () => {
    expect(DISPATCH_TIMEOUT_MS).toBe(RUNNER_PACING.dispatchTimeoutMs);
  });
});

describe('attributeRuns', () => {
  it('attributes a run to the agent that owns its stage', () => {
    const runs = attributeRuns(
      snapshot({
        jobs: [
          job({
            stages: [
              { stage: 'design', agentId: 'agent-a' },
              { stage: 'build', agentId: 'agent-b' },
            ],
            runs: [
              { stage: 'design', status: 'ok', startedAt: NOW - MIN },
              { stage: 'build', status: 'failed', startedAt: NOW - 2 * MIN },
            ],
          }),
        ],
      }),
    );
    expect(runs).toEqual([
      { agentId: 'agent-a', startedAt: NOW - MIN, status: 'ok' },
      { agentId: 'agent-b', startedAt: NOW - 2 * MIN, status: 'failed' },
    ]);
  });

  it('drops a run whose stage has no agent rather than guessing one', () => {
    const runs = attributeRuns(
      snapshot({
        jobs: [job({ stages: [], runs: [{ stage: 'ghost', status: 'ok', startedAt: NOW }] })],
      }),
    );
    expect(runs).toEqual([]);
  });

  it('drops a run with no start time', () => {
    const runs = attributeRuns(
      snapshot({ jobs: [job({ runs: [{ stage: 'build', status: 'ok' }] })] }),
    );
    expect(runs).toEqual([]);
  });
});

describe('buildAgentActivity', () => {
  it('marks an agent with an open dispatch as busy', () => {
    const a = buildAgentActivity(
      snapshot({
        jobs: [job({ runs: [{ stage: 'build', status: 'dispatched', startedAt: NOW - MIN }] })],
      }),
      NOW,
    );
    expect(a.get('agent-a')!.status).toBe('busy');
    expect(a.get('agent-a')!.inFlight).toBe(1);
  });

  it('does not count a dispatch past the deadline as in flight', () => {
    const a = buildAgentActivity(
      snapshot({
        jobs: [
          job({
            runs: [
              { stage: 'build', status: 'dispatched', startedAt: NOW - DISPATCH_TIMEOUT_MS - MIN },
            ],
          }),
        ],
      }),
      NOW,
    );
    expect(a.get('agent-a')!.inFlight).toBe(0);
    // It still ran inside 24h, so it is active, not busy.
    expect(a.get('agent-a')!.status).toBe('online');
  });

  it('marks an agent that ran in the last 24h as online', () => {
    const a = buildAgentActivity(
      snapshot({
        jobs: [job({ runs: [{ stage: 'build', status: 'ok', startedAt: NOW - 2 * 3_600_000 }] })],
      }),
      NOW,
    );
    expect(a.get('agent-a')!.status).toBe('online');
    expect(a.get('agent-a')!.runs24h).toBe(1);
    expect(a.get('agent-a')!.ok24h).toBe(1);
  });

  it('marks an agent with no run in 24h as offline, not online', () => {
    const a = buildAgentActivity(
      snapshot({
        jobs: [
          job({ runs: [{ stage: 'build', status: 'ok', startedAt: NOW - ACTIVE_WINDOW_MS - MIN }] }),
        ],
      }),
      NOW,
    );
    expect(a.get('agent-a')!.status).toBe('offline');
    expect(a.get('agent-a')!.runs24h).toBe(0);
    // The older run is still the last run on record.
    expect(a.get('agent-a')!.lastRunAt).toBe(NOW - ACTIVE_WINDOW_MS - MIN);
  });

  it('gives every roster agent an entry, even one that never ran', () => {
    const a = buildAgentActivity(snapshot(), NOW);
    expect([...a.keys()].sort()).toEqual(['agent-a', 'agent-b', 'agent-c']);
    expect(a.get('agent-c')!.status).toBe('offline');
    expect(a.get('agent-c')!.lastRunAt).toBeNull();
  });

  it('returns an empty map for a null runner', () => {
    expect(buildAgentActivity(null, NOW).size).toBe(0);
  });
});

describe('buildLiveStats', () => {
  it('returns null when there is no runner snapshot', () => {
    expect(buildLiveStats(null, null, NOW)).toBeNull();
  });

  it('counts the fleet from the runner document', () => {
    const stats = buildLiveStats(
      snapshot({
        jobs: [
          job({
            id: 'j1',
            status: 'active',
            runs: [
              { stage: 'build', status: 'ok', startedAt: NOW - MIN },
              { stage: 'build', status: 'failed', startedAt: NOW - 2 * MIN },
              { stage: 'build', status: 'dispatched', startedAt: NOW - 3 * MIN },
            ],
          }),
          job({ id: 'j2', status: 'paused', stages: [{ stage: 'build', agentId: 'agent-b' }] }),
        ],
        cronJobs: [
          { id: 'c1', name: 'C1', schedule: '* * * * *', type: 'prompt', target: '', enabled: true, runs: [], lastRunAt: null },
          { id: 'c2', name: 'C2', schedule: '* * * * *', type: 'prompt', target: '', enabled: false, runs: [], lastRunAt: null },
        ],
        approvals: [
          { id: 'a1', jobId: 'j1', jobName: 'J1', stage: 'build', reason: '', requestedAt: NOW, status: 'pending', decidedAt: null, consumedAt: null },
          { id: 'a2', jobId: 'j1', jobName: 'J1', stage: 'build', reason: '', requestedAt: NOW, status: 'denied', decidedAt: null, consumedAt: null },
        ] as ApprovalRequest[],
        channelMessages: [
          { id: 'm1', channelId: 'conv-build-room', agentId: 'agent-a', agentName: 'A', kind: 'cron', text: 'x', ts: NOW },
        ],
        rateLimitRescues: [{ eventId: 'r1' }],
      }),
      null,
      NOW,
    )!;

    expect(stats.agents.total).toBe(3);
    expect(stats.agents.working).toBe(1);
    expect(stats.agents.active24h).toBe(1);
    expect(stats.agents.idle).toBe(2);
    expect(stats.jobs).toEqual({ total: 2, active: 1, paused: 1 });
    expect(stats.runs).toEqual({ onRecord: 3, ok: 1, failed: 1, inFlight: 1, last24h: 3 });
    expect(stats.cron).toEqual({ total: 2, enabled: 1 });
    expect(stats.approvals).toEqual({ pending: 1, total: 2 });
    expect(stats.messages).toBe(1);
    expect(stats.rescues).toBe(1);
    expect(stats.lastRunAt).toBe(NOW - MIN);
    expect(stats.usage).toBeNull();
  });

  it('sums today\'s tokens across agents when /usage answered', () => {
    const usage: UsageDay = {
      date: '2026-12-07',
      byAgent: {
        'agent-a': { calls: 3, promptTokens: 100, completionTokens: 20, totalTokens: 120 },
        'agent-b': { calls: 2, promptTokens: 50, completionTokens: 10, totalTokens: 60 },
      },
    };
    const stats = buildLiveStats(snapshot(), usage, NOW)!;
    expect(stats.usage).toEqual({ date: '2026-12-07', calls: 5, totalTokens: 180 });
  });

  it('reports no last run when nothing has ever run', () => {
    const stats = buildLiveStats(snapshot(), null, NOW)!;
    expect(stats.lastRunAt).toBeNull();
    expect(stats.runs.onRecord).toBe(0);
  });
});

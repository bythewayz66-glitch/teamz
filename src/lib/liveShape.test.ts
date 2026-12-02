import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Agent, WorkspaceState } from '../types';
import { seedState } from '../data/mock';
import { mergeRunnerAgents } from '../store/useWorkspace';
import { migrateToSessions } from './sessions';
import { buildAgentHome, buildRunRecord, type RunnerSnapshot } from './agentHome';
import { EMPTY_LEDGER } from './usageLedger';
import type { CronJob } from './scheduler';
import type { RunnerJobSummary } from '../api/runnerState';

// Sanitised snapshot of the live runner (jnet1, 2026-11-28): 106 agents,
// 163 jobs (161 interval), 22 cron entries. Run text, prompts, descriptions and job
// names are stripped; only structure, ids, schedules and run outcomes remain.
// Compact form (see docs/LIVE_SHAPE.md): t = capture time; a = agent ids; times are
// minutes before the capture; run status is o(k)/f(ailed)/d(ispatched); job status
// is the first two letters; a job's stages are either one agent index (the standard
// implement/upgrade/document trio) or an explicit [[stage, agentIndex], ...] list.
const raw = JSON.parse(readFileSync(join(__dirname, '__fixtures__/runner-live-2026-11-28.json'), 'utf-8'));
const NOW = Date.parse(raw.t);
const HOUR = 3_600_000;
const ago = (min: number | null) => (min === null ? null : NOW - min * 60_000);
const STATUS: Record<string, string> = { o: 'ok', f: 'failed', d: 'dispatched' };
const JOB_STATUS: Record<string, string> = { ac: 'active', aw: 'awaiting_approval', pa: 'paused', do: 'done' };
const agentIds: string[] = raw.a;
const fx = {
  fetchedAt: raw.t as string,
  agents: agentIds.map((id) => ({ id, name: id.replace(/^agent-/, '').replace(/-/g, ' '), model: 'deepseek-ai/DeepSeek-V4-Flash-0731', provider: 'deepinfra' })),
  jobs: raw.j.map((j: any[]) => ({
    id: `job-${j[0]}`,
    name: `job ${j[0]}`,
    schedule: j[1] === 'i' ? { kind: 'interval', everyMs: j[2] } : { kind: 'cron', expr: j[2] },
    enabled: Boolean(j[3]),
    status: JOB_STATUS[j[4]],
    currentStageIndex: j[5],
    stages: (typeof j[6] === 'number'
      ? ['implement', 'upgrade', 'document'].map((stage) => [stage, j[6]])
      : j[6]
    ).map(([stage, a]: [string, number]) => ({ stage, agentId: agentIds[a] })),
    runs: j[7].map(([stage, st, m]: [string, string, number]) => ({ stage, status: STATUS[st], startedAt: ago(m) })),
    lastRunAt: ago(j[8]),
  })),
  cronJobs: raw.c.map((c: any[]) => ({
    id: c[0], name: c[1], schedule: c[2], type: 'prompt', target: '', enabled: Boolean(c[3]),
    agentId: typeof c[4] === 'number' ? agentIds[c[4]] : c[4],
    lastRunAt: ago(c[5]),
    runs: c[6].map(([m, ok]: [number, number]) => ({ ts: ago(m) as number, ok: Boolean(ok) })),
  })),
};

const runner: RunnerSnapshot = {
  jobs: fx.jobs as RunnerJobSummary[],
  triggers: [],
  cronJobs: fx.cronJobs as CronJob[],
  agents: fx.agents,
  channelMessages: [],
  fetchedAt: NOW,
};
const merged = mergeRunnerAgents(
  structuredClone(seedState),
  fx.agents.map((a: { id: string; name: string; model: string; provider: string }) => ({ ...a, endpointUrl: 'http://127.0.0.1:8897/chat' })),
);
const state: WorkspaceState = migrateToSessions(merged, NOW);
const intervalOnly: RunnerSnapshot = { ...runner, cronJobs: [] };
const home = (id: string) =>
  buildAgentHome({ agent: state.agents.find((a) => a.id === id) as Agent, state, runner, local: null, ledger: EMPTY_LEDGER, rate: null, now: NOW });

describe('live runner shape (2026-11-28)', () => {
  it('fixture is the real shape', () => {
    expect(fx.agents).toHaveLength(106);
    expect(fx.jobs).toHaveLength(163);
  });

  it('never invents a next-run time for a job that has never run', () => {
    const never = (fx.jobs as RunnerJobSummary[]).find((j) => j.status === 'active' && j.runs.length === 0 && j.lastRunAt)!;
    const id = never.stages[0].agentId;
    const t = home(id).triggers.find((x) => x.id === `job:${never.id}`)!;
    expect(t.nextAt).toBeNull();
    expect(t.late).toBe(true);
    expect(t.note).toBe('waiting to run (never run)');
  });

  it('says how overdue a job is, not when it will run', () => {
    const overdue = (fx.jobs as RunnerJobSummary[]).find(
      (j) => j.status === 'active' && j.runs.length > 0 && j.lastRunAt && j.lastRunAt + (j.schedule.everyMs ?? 0) < NOW - 2 * HOUR,
    )!;
    const t = home(overdue.stages[0].agentId).triggers.find((x) => x.id === `job:${overdue.id}`)!;
    expect(t.nextAt).toBeNull();
    expect(t.note).toMatch(/^overdue by \d+ (minutes?|hours?|days?)$/);
  });

  it('no trigger in the live data promises a next run that is in the past or unfounded', () => {
    for (const a of fx.agents) {
      for (const t of home(a.id).triggers) {
        if (t.nextAt !== null) expect(t.nextAt).toBeGreaterThanOrEqual(NOW);
      }
    }
  });

  it('approval-gated and paused jobs are labelled, not scheduled', () => {
    const gated = (fx.jobs as RunnerJobSummary[]).find((j) => j.status === 'awaiting_approval')!;
    const t = home(gated.stages[0].agentId).triggers.find((x) => x.id === `job:${gated.id}`)!;
    expect(t.nextAt).toBeNull();
    expect(t.note).toBe('waiting for the Reviewer’s approval');
  });

  it('the warmth sentence for a never-run agent is honest', () => {
    const never = (fx.jobs as RunnerJobSummary[]).filter((j) => j.status === 'active' && j.runs.length === 0);
    // an agent whose only jobs are all never-run
    const byAgent = new Map<string, RunnerJobSummary[]>();
    for (const j of fx.jobs as RunnerJobSummary[]) for (const s of j.stages) byAgent.set(s.agentId, [...(byAgent.get(s.agentId) ?? []), j]);
    const only = [...byAgent].find(([, js]) => js.every((j) => never.includes(j)));
    expect(only).toBeDefined();
    const w = home(only![0]).warmth.next;
    expect(w).toContain('waiting to run (never run)');
    expect(w).toContain('no next run time is known');
    expect(w).not.toMatch(/\bin \d+ (minutes?|hours?)\b/);
  });

  it('run record counts interval-job runs: ok and failed, none estimated as skipped', () => {
    let withRuns = 0;
    for (const a of fx.agents) {
      const rec = buildRunRecord(a.id, intervalOnly, null, NOW);
      if (!rec) continue;
      expect(rec.skipped).toBe(0);
      expect(rec.planned).toBe(rec.ran + rec.failed);
      if (rec.planned > 0) withRuns += 1;
    }
    expect(withRuns).toBeGreaterThan(10);
  });

  it('matches a hand count for one agent', () => {
    const jobs = fx.jobs as RunnerJobSummary[];
    const id = 'agent-feedback-analyst';
    let ok = 0;
    let bad = 0;
    for (const j of jobs.filter((j) => j.schedule.kind === 'interval')) {
      for (const r of j.runs) {
        const st = j.stages.find((s) => s.stage === r.stage);
        if (st?.agentId !== id || (r.startedAt ?? 0) < NOW - 7 * 86_400_000) continue;
        if (r.status === 'ok') ok += 1;
        else if (r.status === 'failed' || r.status === 'blocked') bad += 1;
      }
    }
    const rec = buildRunRecord(id, intervalOnly, null, NOW)!;
    expect([rec.ran, rec.failed]).toEqual([ok, bad]);
    expect(rec.sentence).toBe(`Last 7 days: ${ok + bad} planned run${ok + bad === 1 ? '' : 's'}, ${ok} ran, 0 skipped, and ${bad} failed.`);
  });

  it('105 of 106 agents have something scheduled; agent-triage has nothing and says so', () => {
    const counts = fx.agents.map((a: { id: string }) => home(a.id).triggers.length);
    expect(counts.filter((n: number) => n > 0)).toHaveLength(105);
    expect(home('agent-triage').nextTrigger).toBeNull();
  });
});

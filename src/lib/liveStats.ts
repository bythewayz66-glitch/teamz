/**
 * liveStats - the numbers the UI shows about the runner, derived from the
 * runner's own document.
 *
 * Why this module exists: the sidebar used to print "16 agents · 16 live"
 * because `agentFromRunner` hardcoded `status: 'online'` for every agent in
 * the roster. That is not a stat, it is a constant - it said the same thing
 * whether the runner had just dispatched twelve jobs or had been dead for a
 * day. Jesse's ask was "show the actual live stats from the runner", so every
 * figure here is counted from `GET /runner-state` (and `GET /usage` for
 * tokens), and every figure that cannot be counted is `null` rather than 0.
 *
 * Pure: no fetch, no React, no DOM. `useOperations` owns the fetching and
 * `LiveStatsBar` renders the result.
 */

import type {
  RunnerAgentSummary,
  RunnerChannelMessage,
  RunnerJobSummary,
} from '../api/runnerState';
import type { ApprovalRequest } from './governance';
import type { CronJob } from './scheduler';
import type { UsageDay } from './usageLedger';

/**
 * The slice of a runner read the stats need. Both `RunnerStateSummary` (the
 * full fetch) and `RunnerSnapshot` (what `useOperations` keeps, which drops
 * approvals) satisfy it, so the bar can be built from either without the
 * caller having to widen its own type. `approvals` and `rateLimitRescues` are
 * optional: absent means "not carried by this snapshot", and the bar then
 * reports 0 for them rather than inventing a number.
 */
export interface LiveStatsInput {
  jobs: RunnerJobSummary[];
  cronJobs: CronJob[];
  agents: RunnerAgentSummary[];
  channelMessages: RunnerChannelMessage[];
  approvals?: ApprovalRequest[];
  rateLimitRescues?: unknown[];
  fetchedAt: number;
}

/**
 * A dispatch left open longer than this is not "working", it is orphaned.
 * Mirrors `RUNNER_PACING.dispatchTimeoutMs` in `lib/metering.ts` (Jesse,
 * Dec 4 2026: dispatch timeout 330s -> 600s, commit 997d03d). A test asserts
 * the two stay equal, so this copy cannot drift silently.
 */
export const DISPATCH_TIMEOUT_MS = 600_000;

/** "Recently active" window for an agent that is not working right now. */
export const ACTIVE_WINDOW_MS = 24 * 3_600_000;

export type AgentActivityStatus = 'busy' | 'online' | 'offline';

export interface AgentActivity {
  agentId: string;
  /** `busy` = a dispatch is open right now; `online` = ran in the last 24h; `offline` = neither. */
  status: AgentActivityStatus;
  /** Dispatches still open (status `dispatched`, inside the timeout). */
  inFlight: number;
  /** Newest run start for this agent, or null when it has never run. */
  lastRunAt: number | null;
  runs24h: number;
  ok24h: number;
  failed24h: number;
}

interface RunRecord {
  agentId: string;
  startedAt: number;
  status: string;
}

/**
 * Every run the runner still holds, attributed to the agent that owns the
 * stage. A run names its stage, not its agent, so the stage -> agent map on
 * the job is what attributes it - the same rule `buildFleetHealth` uses.
 * Runs with no resolvable agent are dropped rather than guessed at.
 */
export function attributeRuns(runner: LiveStatsInput | null): RunRecord[] {
  if (!runner) return [];
  const out: RunRecord[] = [];
  for (const job of runner.jobs) {
    const owner = new Map<string, string>();
    for (const s of job.stages ?? []) {
      if (s && typeof s.stage === 'string' && typeof s.agentId === 'string') owner.set(s.stage, s.agentId);
    }
    for (const run of job.runs ?? []) {
      if (typeof run.startedAt !== 'number') continue;
      const agentId = typeof run.stage === 'string' ? owner.get(run.stage) : undefined;
      if (!agentId) continue;
      out.push({ agentId, startedAt: run.startedAt, status: typeof run.status === 'string' ? run.status : '' });
    }
  }
  return out;
}

/**
 * Per-agent activity, keyed by agent id, for every agent in the roster.
 *
 * An agent in the roster but with no recorded run is `offline`: the runner
 * knows it exists, but nothing shows it doing anything. That is the honest
 * reading, and it is what stops the sidebar from claiming a fleet of 16 live
 * agents when 13 of them have not run in a day.
 */
export function buildAgentActivity(
  runner: LiveStatsInput | null,
  now: number,
): Map<string, AgentActivity> {
  const out = new Map<string, AgentActivity>();
  if (!runner) return out;
  for (const a of runner.agents) {
    if (!a || !a.id) continue;
    out.set(a.id, {
      agentId: a.id,
      status: 'offline',
      inFlight: 0,
      lastRunAt: null,
      runs24h: 0,
      ok24h: 0,
      failed24h: 0,
    });
  }
  for (const run of attributeRuns(runner)) {
    const rec = out.get(run.agentId);
    if (!rec) continue;
    if (rec.lastRunAt === null || run.startedAt > rec.lastRunAt) rec.lastRunAt = run.startedAt;
    if (now - run.startedAt <= ACTIVE_WINDOW_MS) {
      rec.runs24h += 1;
      if (run.status === 'ok') rec.ok24h += 1;
      else if (run.status === 'failed' || run.status === 'blocked') rec.failed24h += 1;
    }
    if (run.status === 'dispatched' && now - run.startedAt <= DISPATCH_TIMEOUT_MS) {
      rec.inFlight += 1;
    }
  }
  for (const rec of out.values()) {
    rec.status = rec.inFlight > 0 ? 'busy' : rec.runs24h > 0 ? 'online' : 'offline';
  }
  return out;
}

export interface LiveStats {
  agents: { total: number; working: number; active24h: number; idle: number };
  jobs: { total: number; active: number; paused: number };
  runs: { onRecord: number; ok: number; failed: number; inFlight: number; last24h: number };
  cron: { total: number; enabled: number };
  approvals: { pending: number; total: number };
  /** Recorded channel messages the runner still holds (it keeps the newest 200). */
  messages: number;
  /** Provider rate-limit rescues the runner recorded (newest 20). */
  rescues: number;
  /** Today's token totals from `GET /usage`; null when that endpoint did not answer. */
  usage: { date: string; calls: number; totalTokens: number } | null;
  /** Newest run start across the whole fleet, or null when nothing has run. */
  lastRunAt: number | null;
  /** When this snapshot was read. */
  fetchedAt: number;
}

/**
 * Count the fleet from one runner snapshot. `usage` is optional: a UI server
 * that does not proxy `/usage` yields `usage: null`, and the bar says so
 * instead of printing a zero that looks like "no tokens spent".
 */
export function buildLiveStats(
  runner: LiveStatsInput | null,
  usage: UsageDay | null,
  now: number,
): LiveStats | null {
  if (!runner) return null;

  const activity = buildAgentActivity(runner, now);
  let working = 0;
  let active24h = 0;
  for (const a of activity.values()) {
    if (a.status === 'busy') working += 1;
    if (a.runs24h > 0) active24h += 1;
  }

  let active = 0;
  let paused = 0;
  for (const j of runner.jobs) {
    if (j.status === 'paused' || j.enabled === false) paused += 1;
    else active += 1;
  }

  const runs = attributeRuns(runner);
  let ok = 0;
  let failed = 0;
  let inFlight = 0;
  let last24h = 0;
  let lastRunAt: number | null = null;
  for (const r of runs) {
    if (r.status === 'ok') ok += 1;
    else if (r.status === 'failed' || r.status === 'blocked') failed += 1;
    if (r.status === 'dispatched' && now - r.startedAt <= DISPATCH_TIMEOUT_MS) inFlight += 1;
    if (now - r.startedAt <= ACTIVE_WINDOW_MS) last24h += 1;
    if (lastRunAt === null || r.startedAt > lastRunAt) lastRunAt = r.startedAt;
  }

  let usageTotals: LiveStats['usage'] = null;
  if (usage) {
    let calls = 0;
    let totalTokens = 0;
    for (const b of Object.values(usage.byAgent)) {
      calls += b.calls;
      totalTokens += b.totalTokens;
    }
    usageTotals = { date: usage.date, calls, totalTokens };
  }

  return {
    agents: {
      total: activity.size,
      working,
      active24h,
      idle: activity.size - active24h,
    },
    jobs: { total: runner.jobs.length, active, paused },
    runs: { onRecord: runs.length, ok, failed, inFlight, last24h },
    cron: {
      total: runner.cronJobs.length,
      enabled: runner.cronJobs.filter((c) => c.enabled).length,
    },
    approvals: {
      pending: (runner.approvals ?? []).filter((a) => a.status === 'pending').length,
      total: (runner.approvals ?? []).length,
    },
    messages: runner.channelMessages.length,
    rescues: runner.rateLimitRescues?.length ?? 0,
    usage: usageTotals,
    lastRunAt,
    fetchedAt: runner.fetchedAt,
  };
}

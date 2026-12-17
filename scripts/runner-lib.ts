/**
 * Runner library — the headless half of the autonomy system.
 *
 * This is what `scripts/runner.ts` (the jnet1 service) drives, and it is
 * built on exactly the same DOM-free core as the in-tab runner:
 * `src/lib/scheduler.ts` (cron + triggers + tick), `src/lib/jobs.ts`
 * (product lifecycle), and `src/lib/governance.ts` (approval gates). The
 * two runners differ only in transport: the tab sends through the chat UI,
 * this one POSTs to agent endpoints and runs allowlisted commands itself.
 *
 * State lives in one JSON file (`RunnerState` below). The service reloads
 * it from disk before every tick and writes it back after, so the file is
 * the shared surface: a future status page can add jobs, and the next tick
 * picks them up. Approvals are decided by the Reviewer agent only — never
 * by editing the file, and never by anyone else. The browser tab keeps
 * its own copy in localStorage; the two are not yet synced, and the
 * server file is the authority for the 24/7 runner.
 *
 * Security rules, enforced here and not just documented:
 *  - Commands run only from a job's explicit allowlist (`isCommandAllowed`,
 *    exact argv match) and only via `spawn` with `shell: false` — there is
 *    no shell for an LLM reply to inject into, and a command that is not
 *    allowlisted is never spawned.
 *  - Commands never come from an LLM reply: a stage's command is fixed in
 *    the job definition when the job is created. An agent's reply can only
 *    become a stage's recorded output, never a command to run.
 *  - Gated stages (release / advertise / sell / spend / publish) never
 *    execute without a live approval record for that job + stage, checked
 *    by `canExecuteStage` inside `startStage` — the same gate as the tab.
 *  - This module never touches mem20 code. mem20 is the target repo the
 *    runner works on (a `workdir` + git commands), not a dependency.
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { writeFileDurableSync } from './durable-write';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import {
  completeStageRun,
  createJob,
  currentStage,
  deserializeJob,
  isCommandAllowed,
  isJobDue,
  parkForApproval,
  pauseJob,
  resumeJob,
  startStage,
  type JobStage,
  type ProductJob,
  type StagePlan,
  type StageRun,
  uid,
} from '../src/lib/jobs';
import {
  decideApprovalByDecider,
  findPendingApproval,
  decideApprovalByReviewer,
  isHighStakes,
  requestApproval,
  stageRequiresApproval,
  type ApprovalRequest,
  type GateFlags,
} from '../src/lib/governance';
import { SKILL_ALIASES } from './skill-aliases';
import { handleFor, parseMentions } from '../src/lib/mentions';
import type { Agent, AgentSkill } from '../src/types';
import {
  createCronJob,
  cronIntervalMinutes,
  recordCronRun,
  Schedule,
  tick as schedulerTick,
  type CronJob,
  type IntervalTrigger,
} from '../src/lib/scheduler';

/* ---------------------------------------------------------------------------
 * State file
 * ------------------------------------------------------------------------- */

/** One agent the runner can call: an HTTP endpoint, nothing more. */
export interface RunnerAgent {
  id: string;
  name: string;
  /** Agent HTTP endpoint, e.g. http://127.0.0.1:8001/chat. */
  endpointUrl: string;
  model?: string;
  /**
   * Keyless provider id from the provider registry (e.g. 'pollinations').
   * Absent means the endpoint's default provider. Set only by the
   * Provider Researcher write path, and only to validated keyless
   * providers — see docs/PROVIDER_RESEARCHER.md.
   */
  provider?: string;
  systemPrompt?: string;
  /**
   * Skills (teamz #24, Nov 28, 2026): {key, label, level} per agent,
   * assigned by scripts/assign-skills-permissions.mjs from
   * skills-catalog.json. The endpoint renders the top 6 by level into
   * the agent's system prompt.
   */
  skills?: AgentSkill[];
  /**
   * Permissions (teamz #24): the tool names this agent may call — an
   * allowlist the endpoint enforces. Absent or empty means unrestricted
   * (direct /chat callers and the UI loop, which predate permissions).
   * Every roster agent carries a non-empty list.
   */
  permissions?: string[];
  /**
   * Memory method (teamz #33, Nov 29, 2026): which of mem20's
   * storage/retrieval methods this agent uses for its own episodic
   * records — namespaces, ledger, self-model, semantic, graph,
   * simulated, or pinned — assigned per profile by
   * scripts/assign-skills-permissions.mjs. Absent or unknown means the
   * endpoint falls back to 'namespaces' (the #26 behavior).
   */
  memoryMethod?: string;
  /**
   * Per-agent tool-iteration budget for the agent endpoint (same knob as
   * mem20crewz Agent `max_iter`). Absent means the workspace default
   * (MAX_TOOL_ITERATIONS). Set only for agents Jesse explicitly raises —
   * the Orchestrator got 50 on Nov 28, 2026 because the 25 default kept
   * cutting its triage runs off mid-room-read.
   */
  maxIterations?: number;
  /**
   * Stated tool-iteration budget (Jesse, Dec 4, 2026): what the
   * endpoint tells the agent it has, in the system prompt. Absent means
   * the enforced budget (maxIterations). The implement agent is told 100
   * while its enforced limit is 500 — headroom to finish staging a
   * patch without dying at the limit, while still feeling pressure to
   * be economical.
   */
  statedMaxIterations?: number;
}

/**
 * One message delivered to a channel by the runner — the Build Room's
 * record of what the headless agents actually said. Cron replies,
 * Orchestrator assignments, mention dispatches and resends are recorded
 * here so they are visible in the UI via /runner-state, not just in logs.
 */
export interface ChannelMessage {
  id: string;
  channelId: string;
  agentId: string;
  agentName: string;
  /** 'cron' | 'orchestrator' | 'supervisor' | 'mention' | 'researcher' | 'resend' | 'gate' | 'triage' */
  kind: string;
  text: string;
  ts: number;
}

/**
 * A rate-limit event the agent endpoint recorded when an upstream call
 * was refused (402/429). The retained `prompt` is the original request
 * that failed, so the runner can resend it instead of losing it.
 */
export interface RateLimitEvent {
  id: string;
  ts: number;
  agentId: string;
  agentName: string;
  channelId: string;
  /** The original user prompt that hit the rate limit, retained verbatim. */
  prompt: string;
  provider: string;
  error: string;
}

/** The record of one rate-limit rescue: what woke, what moved, what resent. */
export interface RateLimitRescue {
  eventId: string;
  ts: number;
  agentId: string;
  fromProvider: string;
  /** Provider the agent is on after the rescue (may be unchanged). */
  toProvider: string;
  /** The original request was resent on the (new) provider. */
  resent: boolean;
  /** The resend returned a real reply. */
  resendCompleted: boolean;
  researcherReply: string;
  attempts: number;
}

/** Per-provider backoff for rate-limit rescues: stops the rescue loop from
 * spinning when a rescue dispatch itself hits a rate limit (402/429). The
 * runner will not dispatch the Provider Researcher for this provider again
 * until `nextAllowedTs`; the wait doubles on each consecutive failure. */
export interface RateLimitBackoff {
  /** Consecutive rescue attempts for this provider that failed with a rate limit. */
  consecutiveFailures: number;
  /** Epoch ms of the last failed rescue attempt for this provider. */
  lastFailedTs: number;
  /** Epoch ms before which no new rescue dispatch is attempted for this provider. */
  nextAllowedTs: number;
}

/**
 * The runner's whole world, in one JSON file. `jobs` are product-loop
 * jobs, `cronJobs` are scheduled prompt jobs, `triggers` are interval
 * prompts, `approvals` are the Reviewer's decisions. Agents are the address book
 * the runner POSTs to.
 */
export interface RunnerState {
  version: 1;
  agents: RunnerAgent[];
  jobs: ProductJob[];
  triggers: IntervalTrigger[];
  approvals: ApprovalRequest[];
  cronJobs: CronJob[];
  /** Build Room record of runner-delivered agent replies (newest kept). */
  channelMessages: ChannelMessage[];
  /** Rate-limit rescues, append-only (one record per event id). */
  rateLimitRescues: RateLimitRescue[];
  /** Per-provider rescue backoff (keyed by provider id). */
  rateLimitBackoff: Record<string, RateLimitBackoff>;
  /**
   * Stranded-agent sweep: epoch ms of the last sweep dispatch per agent
   * id. A stranded agent (no provider, or a provider the registry does
   * not know) is swept at most once per cooldown so a failed sweep does
   * not re-dispatch every tick.
   */
  strandedSweeps: Record<string, number>;
  /**
   * Parked-job triage recovery: epoch ms of the last recovery attempt
   * per job id. A job parked behind a denied approval gets its triage
   * re-run at most once per cooldown — its original triage reply may
   * have scrolled out of the room, and the recovery re-routes the
   * rework through the gates instead of waiting on the Orchestrator.
   */
  triageRecovery: Record<string, number>;
  /**
   * Needs the need router could not match to any agent (LLM-to-runtime
   * rewrite, Dec 3 2026): the need was still written to the needs inbox
   * for Dreamz, but no need-based job could be created. Recorded, never
   * silently dropped, visible in /runner-state.
   */
  unassignedNeeds: UnassignedNeed[];
  /**
   * Denied items no fixer could be found for (LLM-to-runtime rewrite,
   * Dec 3 2026): the denial router queues them here for a domain
   * supervisor (supervisors can assign by @mention) instead of
   * dropping them or re-sending them to the failed agent.
   */
  supervisorQueue: SupervisorQueueItem[];
  /**
   * Judgment-call meter (LLM-to-runtime rewrite, Dec 3 2026): epoch-ms
   * timestamps of Reviewer judgment dispatches, per reviewer agent id.
   * The 5/hour per reviewer quota (Jesse, Dec 3 2026) counts these
   * dispatches only — mechanical checks are free and unmetered.
   */
  judgmentCalls: Record<string, number[]>;
  /**
   * In-flight dispatch ledger (lossless-work bylaw, Dec 17, 2026): every
   * resumable prompt dispatch is recorded here and checkpointed BEFORE
   * the provider call, and removed only when its outcome is recorded.
   * A runner killed mid-dispatch leaves the entry on disk; the next
   * process re-dispatches it with the same idempotency key and
   * attempts+1 instead of the work vanishing (cron/trigger lastRunAt
   * was already advanced, so without this ledger a killed cron slot
   * was simply lost). Product stages are not ledgered here — their
   * 'dispatched' run record is the ledger, requeued by orphan reaping.
   */
  inFlightDispatches: InFlightDispatch[];
}

/** One prompt dispatch in flight, checkpointed before the provider call. */
export interface InFlightDispatch {
  /** Idempotency key, also sent to the agent endpoint. */
  key: string;
  /** 'cron' | 'trigger' | 'mention' | 'rescue' | 'sweep' | 'triage' | 'dispatch' */
  kind: string;
  /** Cron/trigger/event id this dispatch belongs to, when known. */
  refId?: string;
  agentId: string;
  channelId: string;
  /** The exact prompt sent (room context included), for resume. */
  prompt: string;
  startedAt: number;
  /** 1 on first dispatch, +1 per resume after an interruption. */
  attempts: number;
}

/** A need with no matching agent: written to the inbox for Dreamz, recorded here because no job could be created. */
export interface UnassignedNeed {
  need: string;
  source: string;
  at: string;
  jobId?: string;
  /** Why no agent matched (e.g. 'no skill match'). */
  reason: string;
}

/** A denied item queued for a domain supervisor when no fixer agent could be found. */
export interface SupervisorQueueItem {
  jobId: string;
  stage: string;
  reason: string;
  queuedAt: number;
  /** How many times this item has been denied (2 = terminal for the tick, waits for a new need/dream cycle). */
  attempts: number;
}

export function emptyRunnerState(): RunnerState {
  return { version: 1, agents: [], jobs: [], triggers: [], approvals: [], cronJobs: [], channelMessages: [], rateLimitRescues: [], rateLimitBackoff: {}, strandedSweeps: {}, triageRecovery: {}, unassignedNeeds: [], supervisorQueue: [], judgmentCalls: {}, inFlightDispatches: [] };
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

export interface LoadResult {
  state: RunnerState;
  warnings: string[];
}

/**
 * Load and validate a state file. Invalid entries are dropped with a
 * warning, never silently repaired; a missing file is an empty state, and
 * a malformed file is an error the caller must see.
 */
export function loadRunnerState(path: string): LoadResult {
  const warnings: string[] = [];
  if (!existsSync(path)) return { state: emptyRunnerState(), warnings };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf-8'));
  } catch (err) {
    throw new Error(`cannot parse runner state ${path}: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (!isRecord(parsed)) throw new Error(`runner state ${path} is not a JSON object`);
  const state = emptyRunnerState();
  for (const a of Array.isArray(parsed.agents) ? parsed.agents : []) {
    if (isRecord(a) && typeof a.id === 'string' && typeof a.name === 'string' && typeof a.endpointUrl === 'string') {
      state.agents.push({
        id: a.id,
        name: a.name,
        endpointUrl: a.endpointUrl,
        model: typeof a.model === 'string' ? a.model : undefined,
        provider: typeof a.provider === 'string' ? a.provider : undefined,
        systemPrompt: typeof a.systemPrompt === 'string' ? a.systemPrompt : undefined,
        skills: Array.isArray(a.skills)
          ? a.skills.filter(
              (s) =>
                isRecord(s) &&
                typeof s.key === 'string' &&
                typeof s.label === 'string' &&
                typeof s.level === 'number',
            )
          : undefined,
        permissions: Array.isArray(a.permissions) ? a.permissions.filter((p) => typeof p === 'string') : undefined,
        memoryMethod:
          typeof a.memoryMethod === 'string' &&
          ['namespaces', 'ledger', 'self-model', 'semantic', 'graph', 'simulated', 'pinned'].includes(a.memoryMethod)
            ? a.memoryMethod
            : undefined,
      });
    } else {
      warnings.push('dropped an agent entry without id, name, and endpointUrl');
    }
  }
  for (const rawJob of Array.isArray(parsed.jobs) ? parsed.jobs : []) {
    try {
      state.jobs.push(deserializeJob(rawJob));
    } catch (err) {
      warnings.push(`dropped an unreadable job: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const t of Array.isArray(parsed.triggers) ? parsed.triggers : []) {
    if (
      isRecord(t) && typeof t.id === 'string' && typeof t.channelId === 'string' &&
      typeof t.agentId === 'string' && typeof t.prompt === 'string' && typeof t.everyMs === 'number'
    ) {
      state.triggers.push(t as unknown as IntervalTrigger);
    } else {
      warnings.push('dropped a trigger entry with missing fields');
    }
  }
  for (const j of Array.isArray(parsed.cronJobs) ? parsed.cronJobs : []) {
    if (!isRecord(j) || typeof j.schedule !== 'string') {
      warnings.push('dropped a cron job entry without a schedule');
      continue;
    }
    try {
      new Schedule(j.schedule);
    } catch {
      warnings.push(`dropped a cron job with an invalid schedule: ${JSON.stringify(j.schedule)}`);
      continue;
    }
    state.cronJobs.push(j as unknown as CronJob);
  }
  for (const a of Array.isArray(parsed.approvals) ? parsed.approvals : []) {
    if (
      isRecord(a) && typeof a.id === 'string' && typeof a.jobId === 'string' &&
      typeof a.stage === 'string' &&
      (a.status === 'pending' || a.status === 'approved' || a.status === 'denied')
    ) {
      state.approvals.push(a as unknown as ApprovalRequest);
    } else {
      warnings.push('dropped an approval entry with missing fields');
    }
  }
  for (const m of Array.isArray(parsed.channelMessages) ? parsed.channelMessages : []) {
    if (
      isRecord(m) && typeof m.id === 'string' && typeof m.channelId === 'string' &&
      typeof m.agentId === 'string' && typeof m.text === 'string' && typeof m.ts === 'number'
    ) {
      state.channelMessages.push(m as unknown as ChannelMessage);
    } else {
      warnings.push('dropped a channel message entry with missing fields');
    }
  }
  for (const r of Array.isArray(parsed.rateLimitRescues) ? parsed.rateLimitRescues : []) {
    if (
      isRecord(r) && typeof r.eventId === 'string' && typeof r.agentId === 'string' &&
      typeof r.ts === 'number'
    ) {
      state.rateLimitRescues.push(r as unknown as RateLimitRescue);
    } else {
      warnings.push('dropped a rate-limit rescue entry with missing fields');
    }
  }
  for (const [provider, b] of Object.entries(isRecord(parsed.rateLimitBackoff) ? parsed.rateLimitBackoff : {})) {
    if (
      typeof provider === 'string' && isRecord(b) &&
      typeof b.consecutiveFailures === 'number' && typeof b.lastFailedTs === 'number' &&
      typeof b.nextAllowedTs === 'number'
    ) {
      state.rateLimitBackoff[provider] = b as unknown as RateLimitBackoff;
    } else {
      warnings.push(`dropped a rate-limit backoff entry with missing fields for provider ${provider}`);
    }
  }
  // Sweep/recovery records: plain agent-id (or job-id) → epoch-ms maps.
  // Missing on old state files is fine — they start empty.
  for (const [field, target] of [
    ['strandedSweeps', state.strandedSweeps],
    ['triageRecovery', state.triageRecovery],
  ] as const) {
    const raw = isRecord(parsed[field]) ? parsed[field] : {};
    for (const [key, ts] of Object.entries(raw)) {
      if (typeof key === 'string' && typeof ts === 'number') target[key] = ts;
    }
  }
  // Need-router records (Dec 3, 2026 rewrite): unassigned needs and the
  // supervisor queue. Missing on old state files is fine — they start empty.
  for (const raw of Array.isArray(parsed.unassignedNeeds) ? parsed.unassignedNeeds : []) {
    if (
      isRecord(raw) && typeof raw.need === 'string' && typeof raw.source === 'string' &&
      typeof raw.at === 'string' && typeof raw.reason === 'string'
    ) {
      state.unassignedNeeds.push({
        need: raw.need,
        source: raw.source,
        at: raw.at,
        ...(typeof raw.jobId === 'string' ? { jobId: raw.jobId } : {}),
        reason: raw.reason,
      });
    } else {
      warnings.push('dropped an unassigned-need entry with missing fields');
    }
  }
  for (const raw of Array.isArray(parsed.supervisorQueue) ? parsed.supervisorQueue : []) {
    if (
      isRecord(raw) && typeof raw.jobId === 'string' && typeof raw.stage === 'string' &&
      typeof raw.reason === 'string' && typeof raw.queuedAt === 'number' &&
      typeof raw.attempts === 'number'
    ) {
      state.supervisorQueue.push(raw as unknown as SupervisorQueueItem);
    } else {
      warnings.push('dropped a supervisor-queue entry with missing fields');
    }
  }
  if (isRecord(parsed.judgmentCalls)) {
    for (const [reviewerId, stamps] of Object.entries(parsed.judgmentCalls)) {
      if (Array.isArray(stamps) && stamps.every((t) => typeof t === 'number')) {
        state.judgmentCalls[reviewerId] = [...(stamps as number[])];
      } else {
        warnings.push(`dropped a judgment-call record with missing fields for reviewer ${reviewerId}`);
      }
    }
  }
  for (const raw of Array.isArray(parsed.inFlightDispatches) ? parsed.inFlightDispatches : []) {
    if (
      isRecord(raw) && typeof raw.key === 'string' && typeof raw.agentId === 'string' &&
      typeof raw.channelId === 'string' && typeof raw.prompt === 'string' &&
      typeof raw.startedAt === 'number'
    ) {
      state.inFlightDispatches.push({
        key: raw.key,
        kind: typeof raw.kind === 'string' ? raw.kind : 'dispatch',
        ...(typeof raw.refId === 'string' ? { refId: raw.refId } : {}),
        agentId: raw.agentId,
        channelId: raw.channelId,
        prompt: raw.prompt,
        startedAt: raw.startedAt,
        attempts: typeof raw.attempts === 'number' && raw.attempts >= 1 ? raw.attempts : 1,
      });
    } else {
      warnings.push('dropped an in-flight dispatch entry with missing fields');
    }
  }
  return { state, warnings };
}

/**
 * Write state atomically AND durably: unique temp file + fsync + rename +
 * directory fsync (see durable-write.ts). The old fixed `${path}.tmp`
 * name collided with the agent endpoint's writer of the same file, and
 * without fsync a power loss could resurrect a stale or empty state
 * even though every checkpoint "succeeded".
 */
export function saveRunnerState(path: string, state: RunnerState): void {
  writeFileDurableSync(path, JSON.stringify(state, null, 2) + '\n');
}

/**
 * Merge-save for overlapping ticks (Jesse, Dec 4 2026: "the round of jobs
 * starts 30 seconds later regardless of the status of the current one" /
 * "The machine should NEVER stop because of 1 job").
 *
 * Ticks now start every 30s whether the previous tick finished or not, so
 * a plain `saveRunnerState` of one tick's in-memory state would clobber
 * whatever a later tick already wrote (a job another tick started, a
 * 'dispatched' run it recorded). This merges ONLY what this tick changed,
 * computed by diffing `incoming` against `baseline` (the state as this
 * tick loaded it):
 * - jobs and approvals: upsert by id when new or changed vs baseline.
 *   Never delete — an item missing from `incoming` may be another tick's
 *   addition this tick never saw.
 * - channelMessages: append-only; add any incoming message whose id is
 *   not already on disk (idempotent).
 * - every other top-level key: take the incoming value only when it
 *   differs from baseline, else keep the disk value.
 * With no other tick writing, the merge is exactly a plain save. The
 * whole load-merge-save runs synchronously (no awaits) so it is atomic
 * within this process. On a disk-load failure it falls back to saving
 * `incoming` directly, so the tick's work is not lost.
 */
export function mergeRunnerState(path: string, incoming: RunnerState, baseline: RunnerState): void {
  let disk: RunnerState;
  try {
    disk = loadRunnerState(path).state;
  } catch {
    saveRunnerState(path, incoming);
    return;
  }
  const same = (a: unknown, b: unknown): boolean => JSON.stringify(a) === JSON.stringify(b);
  const upsertById = <T extends { id: string }>(diskList: T[], incomingList: T[], baselineList: T[]): T[] => {
    const baseById = new Map(baselineList.map((x) => [x.id, x]));
    const out = [...diskList];
    const idx = new Map(out.map((x, i) => [x.id, i]));
    for (const item of incomingList) {
      const base = baseById.get(item.id);
      // Unchanged vs this tick's baseline: this tick did not touch it —
      // keep whatever is on disk (another tick may have updated it).
      if (base !== undefined && same(item, base)) continue;
      if (idx.has(item.id)) out[idx.get(item.id)!] = item;
      else {
        idx.set(item.id, out.length);
        out.push(item);
      }
    }
    return out;
  };
  const merged: RunnerState = structuredClone(disk);
  merged.jobs = upsertById(disk.jobs, incoming.jobs, baseline.jobs);
  merged.approvals = upsertById(disk.approvals, incoming.approvals, baseline.approvals);
  const diskMsgIds = new Set(disk.channelMessages.map((m) => m.id));
  for (const m of incoming.channelMessages) {
    if (!diskMsgIds.has(m.id)) {
      merged.channelMessages.push(m);
      diskMsgIds.add(m.id);
    }
  }
  // In-flight ledger merge by key: whole-value replace would let one
  // tick's checkpoint erase another tick's in-flight entry (the exact
  // loss the ledger exists to prevent). Apply only this tick's delta
  // vs its baseline: removals delete, additions/updates upsert, and an
  // entry this tick never touched keeps its on-disk state.
  {
    const baseByKey = new Map((baseline.inFlightDispatches ?? []).map((e) => [e.key, e]));
    const incomingByKey = new Map((incoming.inFlightDispatches ?? []).map((e) => [e.key, e]));
    const out = new Map((disk.inFlightDispatches ?? []).map((e) => [e.key, e]));
    for (const key of baseByKey.keys()) {
      if (!incomingByKey.has(key)) out.delete(key);
    }
    for (const [key, entry] of incomingByKey) {
      const base = baseByKey.get(key);
      if (base === undefined || !same(entry, base)) out.set(key, entry);
    }
    merged.inFlightDispatches = [...out.values()];
  }
  for (const key of Object.keys(incoming) as (keyof RunnerState)[]) {
    if (key === 'jobs' || key === 'approvals' || key === 'channelMessages' || key === 'inFlightDispatches') continue;
    if (!same(incoming[key], baseline[key])) {
      (merged as unknown as Record<string, unknown>)[key] = incoming[key];
    }
  }
  saveRunnerState(path, merged);
}

/* ---------------------------------------------------------------------------
 * Prompt dispatch — the agent wire format, as documented in src/api/agents.ts
 * ------------------------------------------------------------------------- */

/**
 * The request body an agent endpoint expects: the agent's identity, the
 * message history (here: just this prompt, directed at this agent), and
 * the channel it belongs to. Same shape the browser sends.
 */
export function buildAgentRequest(
  agent: RunnerAgent,
  prompt: string,
  channelId: string,
  idempotencyKey?: string,
): unknown {
  return {
    // Lossless-work bylaw (Dec 17, 2026): the endpoint dedupes on this
    // key, so resuming a dispatch whose reply was lost with a killed
    // runner returns the stored reply instead of re-running tool side
    // effects. Absent for callers that predate the ledger.
    ...(idempotencyKey ? { idempotencyKey } : {}),
    agent: {
      id: agent.id,
      name: agent.name,
      model: agent.model ?? '',
      provider: agent.provider ?? '',
      systemPrompt: agent.systemPrompt ?? '',
      skills: agent.skills ?? [],
      permissions: agent.permissions ?? [],
      memoryMethod: agent.memoryMethod ?? 'namespaces',
      maxIterations: agent.maxIterations ?? null,
      statedMaxIterations: agent.statedMaxIterations ?? null,
    },
    messages: [{ role: 'user', content: prompt }],
    channel: { id: channelId, name: channelId, members: [] },
    directed: true,
  };
}

/** The Build Room channel — where the fleet works together and Jesse watches. */
export const BUILD_ROOM_CHANNEL_ID = 'conv-build-room';

/**
 * The recent messages of a channel, in the same compact shape the
 * endpoint's room_read tool returns for `what: "room"` — one line per
 * message, excerpted, most recent last. Pure: the runner already holds
 * these messages in state, so composing them into the prompt is
 * retrieval, not a re-read.
 */
export function roomContextBlock(
  channelMessages: Array<{ channelId?: string; kind?: string; agentName?: string; text?: string }>,
  channelId: string,
  maxMessages = 8,
): string {
  const recent = (Array.isArray(channelMessages) ? channelMessages : [])
    .filter((m) => m?.channelId === channelId)
    .slice(-maxMessages);
  if (recent.length === 0) return '';
  const excerpt = (text: string, n = 130): string => {
    const line = String(text ?? '').replace(/\s+/g, ' ').trim();
    return line.length > n ? `${line.slice(0, n)}…` : line;
  };
  return recent.map((m) => `[${m.kind ?? 'message'}] ${m.agentName ?? '?'}: ${excerpt(m.text ?? '')}`).join('\n');
}

/**
 * Context composition (teamz #30, Nov 29, 2026 — "the context
 * problem"): a Build Room dispatch starts with the room's recent
 * messages already in its prompt, so the agent does not spend its
 * first tool calls re-reading the room to learn what is happening.
 * The live log showed room_read as the fleet's #1 tool call (41
 * calls, one dispatch calling it four times in a row) — the agent
 * re-pays the briefing cost on every dispatch because it starts
 * cold. The block costs ~1k chars once in the prompt and saves a
 * tool turn that would re-send the whole ~12k-char transcript.
 *
 * Skipped when the prompt already carries its own context: product
 * stages (buildStagePrompt quotes upstream outputs + a "[runner
 * context:" line) and Reviewer prompts (stageReviewPrompt carries
 * reviewContext). The block is only the recent messages — denied
 * work and gate items still need room_read, and the block says so.
 */
export function withRoomContext(
  prompt: string,
  channelId: string,
  channelMessages: Array<{ channelId?: string; kind?: string; agentName?: string; text?: string }>,
): string {
  if (channelId !== BUILD_ROOM_CHANNEL_ID) return prompt;
  if (prompt.includes('[runner context:')) return prompt;
  if (prompt.startsWith('REVIEW REQUEST')) return prompt;
  const block = roomContextBlock(channelMessages, channelId);
  if (!block) return prompt;
  return (
    `${prompt}\n\n` +
    `Recent Build Room messages (as of this dispatch — use these instead of re-reading the room; ` +
    `for denied work and gate items, call room_read):\n${block}`
  );
}

/** Pull the reply text out of an agent's response, same shapes as `parseReply`. */
export function parseAgentReply(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object') {
    throw new Error('agent returned an empty or non-JSON response');
  }
  const p = payload as Record<string, unknown>;
  for (const key of ['reply', 'text', 'message', 'content', 'output']) {
    if (typeof p[key] === 'string') return p[key] as string;
  }
  const choice = (p.choices as Array<{ message?: { content?: unknown } }> | undefined)?.[0]?.message?.content;
  if (typeof choice === 'string') return choice;
  const delta = (p.delta as { content?: unknown } | undefined)?.content;
  if (typeof delta === 'string') return delta;
  if (Array.isArray(p.content)) {
    const textBlock = (p.content as Array<{ text?: unknown }>).find((b) => typeof b?.text === 'string');
    if (textBlock) return textBlock.text as string;
  }
  throw new Error('agent replied, but the response did not contain readable text');
}

export interface DispatchOptions {
  /** Per-request timeout in milliseconds (default 600s). */
  timeoutMs?: number;
  /** Idempotency key for this logical dispatch (see InFlightDispatch). */
  idempotencyKey?: string;
}

/** Default per-dispatch timeout: the agent loop runs up to ~10 min for a
 * design with tool calls (verified live Dec 4, 2026: Job #1's design was
 * still running at 301s when the fetch died). Jesse, Dec 4, 2026. */
export const DISPATCH_TIMEOUT_MS = 600_000;

/**
 * POST a JSON body and return the response status, content-type, and
 * body text. Uses node:http/https directly instead of fetch: Node's
 * fetch (undici) gives up waiting for response headers after 300s by
 * default, and the agent loop takes longer than that for a design — so
 * the dispatch died with "fetch failed" (UND_ERR_HEADERS_TIMEOUT) before
 * the runner's own timeout ever fired (verified live Dec 4, 2026: exact
 * replay of Job #1's design dispatch failed at 301,483ms with
 * HeadersTimeoutError). node:http has no built-in headers timeout, so
 * the only clock is the caller's AbortSignal — a slow dispatch now
 * fails with the clear "did not respond within Xs" message instead.
 * (Bundling undici was tried first and crashed the runner at startup:
 * esbuild cannot bundle undici's dynamic require of node:assert.)
 */
async function postJson(
  url: string,
  body: string,
  signal: AbortSignal,
): Promise<{ status: number; statusText: string; contentType: string; text: string }> {
  const parsed = new URL(url);
  const requestFn = parsed.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const req = requestFn(
      parsed,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
        },
        signal,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(chunk as Buffer));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            contentType: res.headers['content-type'] ?? '',
            text: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    req.end(body);
  });
}

/**
 * Send one prompt to one agent over HTTP and return its reply text.
 * Throws on network failure, timeout, non-2xx, or an unreadable reply —
 * the caller records the failure on the run, it never becomes a success.
 */
export async function dispatchPromptToAgent(
  agent: RunnerAgent,
  prompt: string,
  channelId: string,
  options: DispatchOptions = {},
): Promise<string> {
  const timeoutMs = options.timeoutMs ?? DISPATCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await postJson(
      agent.endpointUrl,
      JSON.stringify(buildAgentRequest(agent, prompt, channelId, options.idempotencyKey)),
      controller.signal,
    );
    if (res.status < 200 || res.status >= 300) {
      throw new Error(`${agent.name} replied ${res.status} ${res.statusText}${res.text ? ` — ${res.text.slice(0, 240)}` : ''}`);
    }
    if (res.contentType.includes('application/json')) {
      return parseAgentReply(JSON.parse(res.text));
    }
    const text = res.text.trim();
    if (!text) throw new Error(`${agent.name} returned an empty reply`);
    return text;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      throw new Error(`${agent.name} did not respond within ${timeoutMs / 1000}s`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

/* ---------------------------------------------------------------------------
 * Channel messages, Orchestrator mentions, Reviewer replies, automations
 * ------------------------------------------------------------------------- */

/**
 * Append a runner-delivered reply to the channel record.
 *
 * Triage and gate messages are PINNED: they are the work that still
 * needs assigning, and they must not scroll out of the record behind
 * cron chatter (observed Nov 27, 2026: the 200-message cap buried every
 * triage item, so room_read showed the Orchestrator nothing to assign
 * and denied jobs never moved). The newest 50 triage/gate messages are
 * always kept; other messages keep the newest 200.
 */
export function recordChannelMessage(
  state: RunnerState,
  message: Omit<ChannelMessage, 'id' | 'ts'> & { ts?: number },
): ChannelMessage {
  const full: ChannelMessage = {
    id: `msg-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    ts: message.ts ?? Date.now(),
    ...message,
    text: message.text.slice(0, 4000),
  };
  const next = [...state.channelMessages, full];
  // Keep the newest 50 triage/gate messages and the newest 200 others,
  // then merge back in chronological order. Ties on ts (same
  // millisecond, common in tests) keep their original insertion order.
  const indexed = next.map((m, i) => ({ m, i }));
  const pinned = indexed.filter(({ m }) => m.kind === 'triage' || m.kind === 'gate').slice(-50);
  const others = indexed.filter(({ m }) => m.kind !== 'triage' && m.kind !== 'gate').slice(-200);
  state.channelMessages = [...pinned, ...others]
    .sort((a, b) => a.m.ts - b.m.ts || a.i - b.i)
    .map(({ m }) => m);
  return full;
}

/** Max @-mention dispatches the Orchestrator may fan out in one run. */
export const MAX_ORCHESTRATOR_MENTIONS = 8;

/**
 * Who an Orchestrator reply @-mentions, resolved to runner agents.
 * Same parser as the UI (`src/lib/mentions.ts`: longest name wins, order
 * of first appearance), PLUS the id form (`@agent-qa-tester`): the
 * Orchestrator sees agents by id in the runner context and writes the
 * id as often as the display name, so both must resolve. Self-mentions
 * are dropped, unknown names never resolve, and the list is capped —
 * one level, no chaining.
 */
export function resolveMentionedAgents(
  reply: string,
  agents: RunnerAgent[],
  excludeId?: string,
): RunnerAgent[] {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const hits: Array<{ agent: RunnerAgent; pos: number }> = [];
  // Id form: @agent-qa-tester.
  for (const m of reply.matchAll(/@([A-Za-z][A-Za-z0-9_-]*)/g)) {
    const agent = byId.get(m[1]);
    if (agent && agent.id !== excludeId) hits.push({ agent, pos: m.index ?? 0 });
  }
  // Name / handle form, via the UI parser.
  const parsed = parseMentions(reply, agents as unknown as Agent[]);
  for (const hit of parsed) {
    const agent = byId.get(hit.id);
    if (!agent || agent.id === excludeId) continue;
    const re = new RegExp(`@(?:${escapeRe(agent.name)}|${escapeRe(handleFor(agent.name))})`, 'i');
    const mm = re.exec(reply);
    hits.push({ agent, pos: mm?.index ?? 0 });
  }
  hits.sort((a, b) => a.pos - b.pos);
  const seen = new Set<string>();
  const out: RunnerAgent[] = [];
  for (const hit of hits) {
    if (seen.has(hit.agent.id)) continue;
    seen.add(hit.agent.id);
    out.push(hit.agent);
    if (out.length >= MAX_ORCHESTRATOR_MENTIONS) break;
  }
  return out;
}

/**
 * Completed stage outputs of a job, as context for the Reviewer: the
 * Reviewer judges the actual work (e.g. the staged patch summary from
 * the implement stage), not just the gated stage's description. Capped
 * per stage so the request stays bounded; a job with nothing completed
 * yet returns ''.
 */
export function reviewContext(job: ProductJob): string {
  const blocks: string[] = [];
  for (const run of job.runs) {
    if (run.status === 'ok' && run.output) {
      blocks.push(
        `--- Output of the ${run.stage} stage (by ${run.agentId}) ---\n${run.output.slice(0, 1500)}`,
      );
    }
  }
  return blocks.join('\n\n');
}

/** The agent the Reviewer named to fix denied work, from a `FIX BY: @<agent-id>` clause in the verdict. */
export function parseFixByAgentId(text: string): string | undefined {
  const fixBy = /FIX BY:\s*@([A-Za-z][A-Za-z0-9_-]*)/i.exec(text);
  return fixBy?.[1];
}

/** The Reviewer's verdict, from a one-line `APPROVE: <reason>` / `DENY: <reason>` reply. */
export function parseReviewerReply(
  reply: string,
): { decision: 'approve' | 'deny'; reason: string; fixByAgentId?: string } | null {
  const fixByAgentId = parseFixByAgentId(reply);
  const approve = /^APPROVE[D]?:\s*(.+)$/im.exec(reply);
  if (approve) {
    return {
      decision: 'approve',
      reason: approve[1].trim().slice(0, 500),
      ...(fixByAgentId ? { fixByAgentId } : {}),
    };
  }
  const deny = /^DEN(?:Y|IED):\s*(.+)$/im.exec(reply);
  if (deny) {
    return {
      decision: 'deny',
      reason: deny[1].trim().slice(0, 500),
      ...(fixByAgentId ? { fixByAgentId } : {}),
    };
  }
  const denyBare = /^\s*DENY\b/im.exec(reply);
  if (denyBare) {
    return {
      decision: 'deny',
      reason: reply.trim().slice(0, 500),
      ...(fixByAgentId ? { fixByAgentId } : {}),
    };
  }
  return null;
}

/* ---------------------------------------------------------------------------
 * LLM-to-runtime rewrite (Jesse, Dec 3 2026) — the 4 runtimes.
 *
 * The Prompt Engineer, the Reviewer's mechanical work, the Triage Agent,
 * and the Orchestrator's room-read are deterministic code now, not LLM
 * agents. The LLM Reviewer stays as the judgment-only decider ("is this
 * patch GOOD?"), called rarely, only after every mechanical check
 * passes, quota-metered. No agent is deleted from the roster.
 * ------------------------------------------------------------------------- */

/** Where staged patch JSONs live (agent.mjs `stage_patch` writes them). */
export const DEFAULT_PATCH_DIR =
  process.env.PATCH_DIR ?? '/var/lib/teamz-runner/patches';
/** The repo patches apply against. */
export const DEFAULT_REPO_ROOT = '/opt/mem20';
/** Max lines a patch may change (same cap as push-mem20.py check 5). */
export const MAX_PATCH_LINES = 50;

/** Blocked patch paths — the same lists as `stage_patch` (agent.mjs) and push-mem20.py. */
const PATCH_BLOCKED_PREFIXES = ['.github/', '.git/'];
const PATCH_BLOCKED_NAMES = new Set(['requirements.txt']);
const PATCH_BLOCKED_SEGMENTS = new Set(['secrets', '.git']);
const PATCH_BLOCKED_SUFFIXES = ['.env'];

/** True when a repo-relative path is blocked (same rules as push-mem20.py `validate_rel_path`). */
export function isBlockedPatchPath(rel: string): boolean {
  if (!rel || rel.startsWith('/') || rel.includes('\0') || rel.includes('\\')) return true;
  const parts = rel.split('/');
  if (parts.some((p) => p === '..' || p === '')) return true;
  if (parts.some((p) => PATCH_BLOCKED_SEGMENTS.has(p))) return true;
  if (PATCH_BLOCKED_PREFIXES.some((pre) => rel.startsWith(pre))) return true;
  if (PATCH_BLOCKED_NAMES.has(parts[parts.length - 1])) return true;
  if (PATCH_BLOCKED_SUFFIXES.some((suf) => rel.endsWith(suf))) return true;
  return false;
}

/** A staged patch, as `stage_patch` writes it: one JSON per job in PATCH_DIR. */
export interface PatchFile {
  jobId: string;
  file: string;
  oldText: string;
  newText: string;
  message: string;
}

export interface PatchValidation {
  ok: boolean;
  reason?: string;
  file?: string;
  jobId?: string;
  linesChanged?: number;
  /** True when the patched file is code — a test-evidence check applies. */
  isCodePatch?: boolean;
}

/** True when a path is code (a test-evidence check applies to its patches). */
export function isCodePath(file: string): boolean {
  return /\.(ts|tsx|js|mjs|py)$/i.test(file);
}

/** Count lines in a text (a trailing newline does not add a line). */
function countLines(text: string): number {
  if (text === '') return 0;
  const lines = text.split('\n');
  return lines[lines.length - 1] === '' ? lines.length - 1 : lines.length;
}

/**
 * Validate one staged patch file against the push script's rules
 * (push-mem20.py checks 2 + 5): well-formed JSON, job id matches,
 * repo-relative path inside the repo and not blocked, one-line message,
 * `oldText` occurs exactly once in the target file, the in-memory diff
 * touches one file, changes at most 50 lines, and deletes nothing.
 * This is the shared implementation the gate uses; the push script
 * remains the authoritative check at push time.
 */
export function validatePatchFile(patchPath: string, repoRoot: string): PatchValidation {
  let raw: string;
  try {
    raw = readFileSync(patchPath, 'utf-8');
  } catch (err) {
    return { ok: false, reason: `cannot read patch ${patchPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  let patch: unknown;
  try {
    patch = JSON.parse(raw) as unknown;
  } catch (err) {
    return { ok: false, reason: `patch ${patchPath} is not valid JSON: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!isRecord(patch)) return { ok: false, reason: `patch ${patchPath} is not a JSON object` };
  const jobId = patch.jobId;
  if (typeof jobId !== 'string' || !/^job-[a-z0-9][a-z0-9-]*$/.test(jobId)) {
    return { ok: false, reason: `bad jobId in patch ${patchPath}: ${JSON.stringify(jobId)}` };
  }
  const file = patch.file;
  if (typeof file !== 'string' || isBlockedPatchPath(file)) {
    return { ok: false, reason: `bad or blocked path in patch for job ${jobId}: ${JSON.stringify(file)}` };
  }
  const oldText = patch.oldText;
  const newText = patch.newText;
  const message = patch.message;
  if (typeof oldText !== 'string' || !oldText || oldText.length > 2000) {
    return { ok: false, reason: `bad oldText in patch for job ${jobId} (must be 1-2000 chars)` };
  }
  if (typeof newText !== 'string' || !newText || newText.length > 5000) {
    return { ok: false, reason: `bad newText in patch for job ${jobId} (must be 1-5000 chars)` };
  }
  if (oldText === newText) {
    return { ok: false, reason: `patch for job ${jobId} changes nothing (oldText === newText) in ${file}` };
  }
  if (
    typeof message !== 'string' ||
    !message.trim() ||
    message.trim().length > 200 ||
    message.includes('\n')
  ) {
    return { ok: false, reason: `bad message in patch for job ${jobId} (must be one line, 1-200 chars)` };
  }
  const targetPath = join(repoRoot, file);
  let current: string;
  try {
    current = readFileSync(targetPath, 'utf-8');
  } catch {
    return { ok: false, reason: `patch for job ${jobId} targets ${file}, which does not exist in the repo` };
  }
  const occurrences = current.split(oldText).length - 1;
  if (occurrences !== 1) {
    return {
      ok: false,
      reason: `patch for job ${jobId}: oldText occurs ${occurrences} times in ${file} (must occur exactly once)`,
    };
  }
  const linesChanged = countLines(oldText) + countLines(newText);
  if (linesChanged > MAX_PATCH_LINES) {
    return {
      ok: false,
      reason: `patch for job ${jobId} changes ${linesChanged} lines in ${file}, cap is ${MAX_PATCH_LINES}`,
    };
  }
  return { ok: true, file, jobId, linesChanged, isCodePatch: isCodePath(file) };
}

/** True when a patch file exists for this job in the patch dir. */
export function patchExists(patchDir: string, jobId: string): boolean {
  return existsSync(join(patchDir, `${jobId}.json`));
}

/**
 * Marker carried in a run output / approval reason meaning "failed
 * because no patch was staged". The mechanical gate's denial reason
 * ("no patch staged for job ...") and the implement failure note below
 * both carry it, so one counter can count send-backs from either path.
 */
export const NO_PATCH_STAGED = 'no patch staged';

/**
 * Jesse's rule (Dec 4 2026): "They shouldn't pass implement if they
 * haven't implemented." An implement run that ends with no staged patch
 * file and no NO-CHANGE claim produced nothing — the upgrade gate would
 * deny it for having nothing to push, and the job would sit stuck at
 * upgrade. Fail the run here instead, with a reason that tells the next
 * attempt exactly what to do (stage a patch via stage_patch), so the
 * retry is not the same prompt failing the same way. A NO-CHANGE reply
 * excuses a missing patch: the agent verified there is genuinely
 * nothing to change, and the gate accepts that claim too. The failure
 * note is meant to be PREPENDED to the recorded output, so it survives
 * the 8000-char output cap and the retry prompt quotes it first.
 */
export function checkImplementPatch(
  jobId: string,
  stage: JobStage,
  reply: string,
  patchDir?: string,
): { ok: boolean; failureNote?: string } {
  if (stage !== 'implement') return { ok: true };
  if (/^NO-CHANGE\b/.test(reply.trim())) return { ok: true };
  if (patchExists(patchDir ?? DEFAULT_PATCH_DIR, jobId)) return { ok: true };
  return {
    ok: false,
    failureNote:
      `[implement FAILED: no patch staged — you must stage a patch via stage_patch (file, old text, new text, why) before completing implement. ` +
      `A chat reply on its own counts as nothing delivered. If there is genuinely nothing to change, reply NO-CHANGE.]`,
  };
}

/**
 * How many times this job has already been sent back for a missing
 * patch: failed implement runs that ended with no patch staged, plus
 * upgrade denials for a missing patch. One send-back only (Jesse,
 * Dec 4 2026): a job that still does not implement after its one
 * send-back goes all the way back to Dreamz, never around again.
 * Runs are cleared on a cycle reset, so the count is per cycle.
 */
export function missingPatchSendBacks(job: ProductJob, approvals: ApprovalRequest[]): number {
  const implFails = job.runs.filter(
    (r) => r.stage === 'implement' && r.status === 'failed' && (r.output ?? '').includes(NO_PATCH_STAGED),
  ).length;
  const deniedUpgrades = approvals.filter(
    (a) =>
      a.jobId === job.id &&
      a.stage === 'upgrade' &&
      a.status === 'denied' &&
      a.reason.includes(NO_PATCH_STAGED),
  ).length;
  return implFails + deniedUpgrades;
}

/** Test evidence for a patch, as recorded by a run-patch-tests command stage's output. */
export interface TestEvidence {
  status: 'pass' | 'fail' | 'missing';
  command?: string;
  output?: string;
}

/**
 * Find the newest test evidence for a job in its recorded runs: a
 * run-patch-tests command stage prints `TESTS PASS <jobId> <cmd>` or
 * `TESTS FAIL <jobId> <output>`. No such run means no evidence — the
 * gate denies code patches without it, it never assumes tests passed.
 */
export function findTestEvidence(job: ProductJob, jobId: string): TestEvidence {
  const runs = [...job.runs].sort((a, b) => b.startedAt - a.startedAt);
  for (const run of runs) {
    const output = run.output ?? '';
    const pass = new RegExp(`TESTS PASS ${jobId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).exec(output);
    if (pass) {
      const after = output.slice(pass.index + pass[0].length).trim().split('\n')[0] ?? '';
      return { status: 'pass', command: after, output: output.slice(-500) };
    }
    const fail = new RegExp(`TESTS FAIL ${jobId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).exec(output);
    if (fail) {
      return { status: 'fail', output: output.slice(-1000) };
    }
  }
  return { status: 'missing' };
}

export interface MechanicalCheck {
  name: string;
  ok: boolean;
  detail: string;
}

export interface MechanicalReviewItem {
  kind: 'assignment' | 'stage';
  jobId?: string;
  jobName?: string;
  stage?: JobStage | string;
  targetAgentId: string;
  brief: string;
  /** The stage reply, when a NO-CHANGE claim must be checked. */
  replyText?: string;
  flags?: GateFlags;
  highStakes?: boolean;
  /** True when the item is gated (a judgment call follows a pass). */
  gated?: boolean;
  /**
   * True when this gate must verify a staged patch. Only the push
   * stage (`upgrade`) consumes a patch, and only a stage whose output
   * claims one: a patch cannot exist before the work that makes it,
   * so a pre-execution review of any other stage does not check for
   * one. The push script remains the authoritative check at push time.
   */
  patchExpected?: boolean;
  /** Test evidence recorded for this job (a run-patch-tests run's output). */
  testEvidence?: TestEvidence;
}

export interface MechanicalReviewOpts {
  patchDir?: string;
  repoRoot?: string;
}

export interface MechanicalReviewResult {
  decision: 'pass' | 'deny';
  reason: string;
  fixByAgentId?: string;
  checks: MechanicalCheck[];
  /** True when a pass still needs a judgment call (gated / high-stakes / code patch). */
  needsJudgment: boolean;
}

/**
 * Runtime 1 — the mechanical review gate. Checks, in order; the first
 * failure denies, no LLM involved. A denial reason carries the check's
 * evidence (patch path checked, where `oldText` occurs, test command +
 * failing output) — a bare check name with no evidence is a bug — so
 * the denial router can turn each evidence line into a numbered fix
 * issue. Throws on I/O failure (unreadable patch dir): the caller
 * fails closed and never approves on it.
 */
export function mechanicalReview(
  item: MechanicalReviewItem,
  opts: MechanicalReviewOpts = {},
): MechanicalReviewResult {
  const checks: MechanicalCheck[] = [];
  const patchDir = opts.patchDir ?? DEFAULT_PATCH_DIR;
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const gated = item.gated ?? stageRequiresApproval(item.stage as JobStage, item.flags ?? {});
  const highStakes = item.highStakes ?? isHighStakes(item.stage as JobStage, item.flags ?? {});
  const deny = (reason: string): MechanicalReviewResult => ({
    decision: 'deny',
    reason,
    checks,
    needsJudgment: false,
  });

  // 1. Carve-outs: high-stakes words in an ungated item are refused,
  // not optimized. A gated item may carry them — that is what the gate is for.
  // The scan covers the assignment text only, NOT the standing-rules
  // block the compiler appends: rule 5 says "Spend your budget on the
  // work itself", and that boilerplate "Spend" is not the assignment
  // asking for spending — scanning it would deny every compiled brief.
  const carveOutText = item.brief.endsWith(BRIEF_STANDING_RULES)
    ? item.brief.slice(0, -BRIEF_STANDING_RULES.length)
    : item.brief;
  if (CARVE_OUT_WORDS.test(carveOutText) && !gated && !highStakes) {
    checks.push({
      name: 'carve-out',
      ok: false,
      detail: 'brief asks for high-stakes work (spend / publish / release / delete) in an ungated item',
    });
    return deny(
      'brief asks for high-stakes work (spending, publishing, releasing, deleting) in an ungated item — route it through a gated stage',
    );
  }
  checks.push({ name: 'carve-out', ok: true, detail: gated || highStakes ? 'gated item — carve-out words expected' : 'no high-stakes words' });

  // 2. Patch: only when one is expected at this gate.
  let validatedPatch: PatchValidation | undefined;
  if (item.patchExpected) {
    if (!item.jobId) {
      checks.push({ name: 'patch', ok: false, detail: 'patch expected but no job id was supplied to the gate' });
      return deny('patch expected but no job id was supplied to the gate — fail closed, never approve');
    }
    const patchPath = join(patchDir, `${item.jobId}.json`);
    // A NO-CHANGE claim excuses a MISSING patch only: the implement
    // stage verified there is genuinely nothing to change, so there is
    // nothing to push and the push script prints NOTHING-TO-PUSH. The
    // claim is the reply's first word — agents reply `NO-CHANGE:
    // <why>` with an explanation, not the bare word (the Nightly
    // implement stub replies 'NO-CHANGE: nothing verifiably wrong.').
    // If a patch IS staged, it is validated fully below whatever the
    // reply claims: a NO-CHANGE claim must never smuggle an
    // unvalidated patch past the gate.
    const noChangeClaim = item.replyText != null && /^NO-CHANGE\b/.test(item.replyText.trim());
    if (!existsSync(patchPath)) {
      if (noChangeClaim) {
        checks.push({ name: 'patch', ok: true, detail: 'NO-CHANGE reply — verified nothing to change, no patch required' });
      } else {
        checks.push({ name: 'patch', ok: false, detail: `no patch staged — checked ${patchPath}` });
        return deny(`no patch staged for job ${item.jobId} (checked ${patchPath})`);
      }
    } else {
      validatedPatch = validatePatchFile(patchPath, repoRoot);
      if (!validatedPatch.ok) {
        checks.push({ name: 'patch', ok: false, detail: validatedPatch.reason ?? 'patch invalid' });
        return deny(validatedPatch.reason ?? 'patch invalid');
      }
      checks.push({
        name: 'patch',
        ok: true,
        detail: `patch for job ${item.jobId} valid: ${validatedPatch.file}, ${validatedPatch.linesChanged} lines`,
      });
      // 3. Tests: a code patch with no test evidence is a mechanical
      // DENY, not a judgment call. The gate never shells out itself —
      // evidence comes from a run-patch-tests command stage's recorded
      // output (see findTestEvidence). Docs-only patches need no tests.
      if (validatedPatch.isCodePatch) {
        const evidence = item.testEvidence ?? { status: 'missing' as const };
        if (evidence.status === 'missing') {
          checks.push({ name: 'tests', ok: false, detail: `code patch ${validatedPatch.file} has no test evidence — run the test-runner script (scripts/run-patch-tests.py)` });
          return deny(
            `no test evidence for code patch ${validatedPatch.file} (job ${item.jobId}) — tests were never run; run the test-runner script before the gate can pass it`,
          );
        }
        if (evidence.status === 'fail') {
          checks.push({ name: 'tests', ok: false, detail: `tests failed: ${(evidence.output ?? '').slice(-500)}` });
          return deny(
            `tests failed for code patch ${validatedPatch.file} (job ${item.jobId}): ${(evidence.output ?? '').slice(-500)}`,
          );
        }
        checks.push({ name: 'tests', ok: true, detail: `tests passed: ${evidence.command ?? ''}` });
      } else {
        checks.push({ name: 'tests', ok: true, detail: 'docs-only patch — no tests required' });
      }
    }
  } else {
    checks.push({ name: 'patch', ok: true, detail: 'no patch expected at this gate (pre-execution review — the patch does not exist yet)' });
  }

  // 4. Gated flags, for the record: what still needs judgment.
  checks.push({
    name: 'gated',
    ok: true,
    detail: gated ? 'gated item' : highStakes ? 'high-stakes item' : 'routine item',
  });
  const needsJudgment = gated || highStakes || (validatedPatch?.isCodePatch ?? false);
  return {
    decision: 'pass',
    reason: needsJudgment
      ? 'mechanical checks passed — escalating to judgment'
      : 'mechanical checks passed — routine item, no judgment needed',
    checks,
    needsJudgment,
  };
}

/* ---------------------------------------------------------------------------
 * Runtime 4 — Brief Compiler (replaces the Prompt Engineer gate)
 * ------------------------------------------------------------------------- */

/**
 * Sanitize a draft the way the old optimizer-parse did: take the first
 * fenced code block when the draft wraps the assignment in one, strip
 * `NOTE:` / `OPTIMIZED PROMPT:` lines. Returns '' when nothing usable
 * is left.
 */
export function sanitizeBrief(text: string): string {
  const fenced = /```(?:[A-Za-z0-9_-]*)?\n([\s\S]*?)```/.exec(text);
  const body = fenced ? fenced[1] : text;
  const lines = body
    .split('\n')
    .filter((line) => !/^\s*NOTE:/i.test(line))
    .filter((line) => !/^\s*OPTIMIZED PROMPT:/i.test(line));
  return lines.join('\n').trim();
}

/** A repo-style file path mentioned in a draft (for the scope-split check). */
const FILE_MENTION_RE = /[\w./-]+\.(?:ts|tsx|js|mjs|py|md|json|html|css)\b/g;

/** Distinct file paths a draft names. */
export function briefFileMentions(draft: string): string[] {
  const found = draft.match(FILE_MENTION_RE) ?? [];
  return [...new Set(found)];
}

export interface BriefCompileOpts {
  /** The caller supplies the expected output (stage briefs already carry it). */
  expectedOutput?: string;
  /** True when the assignment is gated (carve-out words are allowed). */
  gated?: boolean;
  /** Stage briefs from buildStagePrompt carry no @mention; assignment drafts must. */
  requireMention?: boolean;
}

export interface BriefCompileResult {
  ok: boolean;
  /** One compiled brief per file, when the draft was split; one element normally. */
  briefs: string[];
  reason?: string;
}

/**
 * Validate a draft brief (well-formed check). Required fields: an
 * @mention of the target agent (assignment drafts only — stage briefs
 * from buildStagePrompt carry none), a task sentence (≥ 20 chars), an
 * explicit expected output (the draft must contain `Expected output:`
 * or the caller supplies it). A high-stakes ask in an ungated
 * assignment is refused, not optimized. Missing field → the reason
 * names the missing field so the source template can fix it.
 */
export function validateBrief(
  draft: string,
  target: RunnerAgent,
  opts: BriefCompileOpts = {},
): { ok: true } | { ok: false; reason: string } {
  const requireMention = opts.requireMention ?? true;
  const text = draft.trim();
  if (requireMention) {
    const mentionRe = new RegExp(`@(?:${target.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}|${target.id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')})`, 'i');
    if (!mentionRe.test(text)) {
      return { ok: false, reason: `brief missing @mention of @${target.name} (@${target.id})` };
    }
  }
  // The task sentence: the draft minus its @mention header, trimmed.
  const taskText = text.replace(/^.*@.*$/m, '').trim() || text;
  if (taskText.replace(/@\S+/g, '').trim().length < 20) {
    return { ok: false, reason: 'brief missing task (needs a task sentence of at least 20 characters)' };
  }
  if (!/expected output:/i.test(text) && !(opts.expectedOutput ?? '').trim()) {
    return { ok: false, reason: 'brief missing expected output (needs an "Expected output:" line or a caller-supplied expectedOutput)' };
  }
  if (!opts.gated && CARVE_OUT_WORDS.test(text)) {
    return { ok: false, reason: 'brief asks for high-stakes work (spending, publishing, releasing, deleting) in an ungated assignment' };
  }
  return { ok: true };
}

/**
 * Runtime 4 — compile a draft brief deterministically: validate,
 * sanitize, truncate to 2000 chars (the automation cap), append the
 * standing working-rules block verbatim. No paraphrase, no shortening
 * judgment, no new scope. A draft naming > 1 file splits into one
 * brief per file (the SMALL SCOPE rule, enforced by counting file
 * mentions, not by an LLM deciding what "small" means). A vague draft
 * is refused with the missing field named.
 */
export function compileBrief(
  draft: string,
  target: RunnerAgent,
  opts: BriefCompileOpts = {},
): BriefCompileResult {
  const check = validateBrief(draft, target, opts);
  if (!check.ok) return { ok: false, briefs: [], reason: check.reason };
  const sanitized = sanitizeBrief(draft);
  if (!sanitized) return { ok: false, briefs: [], reason: 'brief missing task (nothing left after sanitizing)' };
  const files = briefFileMentions(sanitized);
  const expectedLine =
    /expected output:/i.test(sanitized) || !opts.expectedOutput
      ? ''
      : `\nExpected output: ${opts.expectedOutput.trim()}`;
  const build = (body: string): string => {
    const core = `${body}${expectedLine}`.trim().slice(0, 2000);
    return `${core}\n\n${BRIEF_STANDING_RULES}`;
  };
  if (files.length <= 1) {
    return { ok: true, briefs: [build(sanitized)] };
  }
  // Split: one brief per file, each carrying the sentences that mention
  // that file plus the task sentence, so no brief spans two files.
  // (briefFileMentions, not FILE_MENTION_RE.test: the regex is global,
  // so .test() is stateful across sentences and misclassifies them.)
  const sentences = sanitized.split(/(?<=[.!?])\s+/);
  const taskSentence = sentences.find((s) => s.trim().length >= 20 && briefFileMentions(s).length === 0) ?? sentences[0] ?? '';
  const briefs = files.map((file) => {
    const fileSentences = sentences.filter((s) => s.includes(file));
    const body = [...new Set([taskSentence, ...fileSentences])].filter(Boolean).join(' ');
    return build(body || sanitized);
  });
  return { ok: true, briefs };
}

/* ---------------------------------------------------------------------------
 * Deterministic skill matching (Runtimes 2 + 3) — no LLM
 * ------------------------------------------------------------------------- */

/** Words that carry no matching signal in a need text. */
const NEED_STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'for', 'in', 'on', 'is', 'are', 'was', 'were',
  'be', 'been', 'with', 'without', 'from', 'by', 'at', 'it', 'its', 'this', 'that', 'these',
  'those', 'need', 'needs', 'needed', 'job', 'stage', 'work', 'please', 'should', 'must',
  'can', 'could', 'would', 'we', 'our', 'us', 'you', 'they', 'them', 'his', 'her', 'their',
  'as', 'if', 'then', 'than', 'so', 'do', 'does', 'did', 'not', 'no', 'yes', 'per', 'via',
  'into', 'over', 'under', 'after', 'before', 'when', 'while', 'more', 'most', 'less',
  'least', 'one', 'two', 'has', 'have', 'had', 'will', 'just', 'get', 'make', 'fix',
]);

/** Lowercase keywords of a need text, stopwords stripped, deduped in order. */
export function extractNeedKeywords(text: string): string[] {
  const out: string[] = [];
  for (const word of text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean)) {
    if (word.length < 3) continue;
    if (NEED_STOPWORDS.has(word)) continue;
    if (!out.includes(word)) out.push(word);
  }
  return out;
}

export interface AgentMatchContext {
  aliases?: Record<string, string>;
  excludeAgentIds?: Set<string>;
  /** The agent who owns the last ok run of the relevant stage scores +10. */
  priorOwnerAgentId?: string;
  /** Agent ids currently unavailable (stranded, backed off, dispatched). */
  unavailableAgentIds?: Set<string>;
  /** Last run start per agent id, for the least-recently-used tiebreak. */
  lastRunAtByAgent?: Map<string, number>;
}

export interface AgentMatch {
  agentId: string;
  score: number;
  matchedSkills: string[];
}

/**
 * Match a need to an agent by skill keys, deterministically: keyword-
 * extract the need text and intersect with `agent.skills[].key`
 * (keyword → skill key via the alias map for synonyms). Score = sum of
 * matched skill levels + 10 for prior-stage ownership. Availability is
 * a hard filter. Highest score wins; ties go to the least-recently-used
 * agent. Score 0 for every agent → null (an unassigned need, never a guess).
 */
export function matchAgentForNeed(
  needText: string,
  agents: RunnerAgent[],
  ctx: AgentMatchContext = {},
): AgentMatch | null {
  const aliases = ctx.aliases ?? SKILL_ALIASES;
  const keywords = extractNeedKeywords(needText);
  let best: AgentMatch | null = null;
  let bestLastRunAt = Number.POSITIVE_INFINITY;
  for (const agent of agents) {
    if (ctx.excludeAgentIds?.has(agent.id)) continue;
    if (ctx.unavailableAgentIds?.has(agent.id)) continue;
    let score = 0;
    const matched: string[] = [];
    const skillsByKey = new Map((agent.skills ?? []).map((s) => [s.key, s]));
    for (const keyword of keywords) {
      const skillKey = skillsByKey.has(keyword) ? keyword : aliases[keyword];
      if (!skillKey) continue;
      const skill = skillsByKey.get(skillKey);
      if (!skill || matched.includes(skillKey)) continue;
      score += skill.level;
      matched.push(skillKey);
    }
    if (ctx.priorOwnerAgentId === agent.id) score += 10;
    if (score <= 0) continue;
    const lastRunAt = ctx.lastRunAtByAgent?.get(agent.id) ?? 0;
    if (
      best === null ||
      score > best.score ||
      (score === best.score && lastRunAt < bestLastRunAt)
    ) {
      best = { agentId: agent.id, score, matchedSkills: matched };
      bestLastRunAt = lastRunAt;
    }
  }
  return best;
}

/**
 * Build the match context from live runner state: stranded agents
 * (no provider or a dead one), agents on a backed-off provider, and
 * agents already dispatched on a run this tick are unavailable; the
 * last-run map comes from the jobs' recorded runs.
 */
export function buildMatchContext(
  state: RunnerState,
  nowMs: number,
  opts: {
    excludeAgentIds?: Set<string>;
    priorOwnerAgentId?: string;
    providerIds?: Set<string>;
  } = {},
): AgentMatchContext {
  const unavailable = new Set<string>();
  for (const a of findStrandedAgents(state, opts.providerIds)) unavailable.add(a.id);
  for (const agent of state.agents) {
    const provider = agent.provider ?? '';
    const backoff = provider ? state.rateLimitBackoff[provider] : undefined;
    if (backoff && nowMs < backoff.nextAllowedTs) unavailable.add(agent.id);
  }
  const lastRunAtByAgent = new Map<string, number>();
  for (const job of state.jobs) {
    for (const run of job.runs) {
      if (run.status === 'dispatched') unavailable.add(run.agentId);
      const prev = lastRunAtByAgent.get(run.agentId) ?? 0;
      if (run.startedAt > prev) lastRunAtByAgent.set(run.agentId, run.startedAt);
    }
  }
  return {
    excludeAgentIds: opts.excludeAgentIds,
    priorOwnerAgentId: opts.priorOwnerAgentId,
    unavailableAgentIds: unavailable,
    lastRunAtByAgent,
  };
}

/* ---------------------------------------------------------------------------
 * Judgment-call quota meter (Jesse, Dec 3 2026 — 5/hour per reviewer)
 * ------------------------------------------------------------------------- */

/** Judgment calls allowed per reviewer per rolling hour. */
export const JUDGMENT_QUOTA_PER_HOUR = 5;
/** The rolling window for the judgment quota. */
export const JUDGMENT_QUOTA_WINDOW_MS = 60 * 60 * 1000;
/** The only reviewer agent id the runner dispatches today (see design §8 Q3). */
export const REVIEWER_AGENT_ID = 'agent-reviewer';

/** Judgment dispatches by this reviewer in the last hour (mechanical checks are NOT metered). */
export function countJudgmentCalls(state: RunnerState, reviewerId: string, nowMs: number): number {
  const stamps = state.judgmentCalls[reviewerId] ?? [];
  return stamps.filter((t) => t > nowMs - JUDGMENT_QUOTA_WINDOW_MS && t <= nowMs).length;
}

/** True when this reviewer has used its 5/hour judgment quota. */
export function isJudgmentQuotaExhausted(state: RunnerState, reviewerId: string, nowMs: number): boolean {
  return countJudgmentCalls(state, reviewerId, nowMs) >= JUDGMENT_QUOTA_PER_HOUR;
}

/** Record one judgment dispatch (call after the reply arrives — a failed dispatch made no call). */
export function recordJudgmentCall(state: RunnerState, reviewerId: string, nowMs: number): void {
  const stamps = [...(state.judgmentCalls[reviewerId] ?? []), nowMs].filter(
    (t) => t > nowMs - JUDGMENT_QUOTA_WINDOW_MS,
  );
  state.judgmentCalls[reviewerId] = stamps;
}

/** Audit cross-check: Reviewer decisions recorded in the approvals in the last hour. */
export function countJudgmentDecisions(approvals: ApprovalRequest[], nowMs: number): number {
  return approvals.filter(
    (a) =>
      a.decidedBy === 'reviewer' &&
      typeof a.decidedAt === 'number' &&
      a.decidedAt > nowMs - JUDGMENT_QUOTA_WINDOW_MS &&
      a.decidedAt <= nowMs,
  ).length;
}

/* ---------------------------------------------------------------------------
 * Jesse bypass (disabled until authenticated — R5)
 * ------------------------------------------------------------------------- */

/**
 * Master switch for the Jesse bypass. FALSE until the Jesse-authenticated
 * creation path exists (design §8 Q2): a bypass with no authentication
 * is a hole, not a feature. The flag and the bypass check ship in
 * place; nothing bypasses while this is false.
 */
export const JESSE_BYPASS_ENABLED = false;

/** True when this job is Jesse-initiated AND the bypass is enabled. */
export function shouldBypassReviewer(
  job: ProductJob,
  bypassEnabled: boolean = JESSE_BYPASS_ENABLED,
): boolean {
  return bypassEnabled && job.initiatedBy === 'jesse';
}

/* ---------------------------------------------------------------------------
 * Runtime 3 — Denial Router (replaces the Triage LLM)
 * ------------------------------------------------------------------------- */

export interface DenialInput {
  jobId: string;
  jobName?: string;
  /** The denied stage, or 'assignment' for an assignment-gate denial. */
  stage: string;
  reason: string;
  fixByAgentId?: string;
  failedAgentId: string | null;
  /** The stage plan, when there is one (job denials). Absent for assignment denials. */
  plan?: StagePlan;
  /** The original brief, when there is no stage plan (assignment denials). */
  originalBrief?: string;
}

export type DenialRoute =
  | { ok: true; agentId: string; prompt: string; source: 'fix-by' | 'match'; score: number; matchedSkills: string[] }
  | { ok: false; reason: string; queuedTo: 'supervisor' };

/** Split a denial reason into its numbered issues (one per sentence). */
export function splitReasonIntoIssues(reason: string): string[] {
  let text = reason;
  const marker = ' — Reviewer denied: ';
  const idx = text.lastIndexOf(marker);
  if (idx >= 0) text = text.slice(idx + marker.length);
  const gateMarker = ' — Mechanical gate denied: ';
  const gidx = text.lastIndexOf(gateMarker);
  if (gidx >= 0) text = text.slice(gidx + gateMarker.length);
  text = text.replace(/\s*—?\s*FIX BY:\s*@\S+/i, '').trim();
  if (!text) return [];
  return text.split(/(?<=[.!?])\s+/).map((s) => s.trim()).filter(Boolean);
}

/**
 * The corrected assignment, built from fields — never generated. The
 * denial reason becomes the numbered issue list the old triage prompt
 * asked the LLM to write; verification of the result is Runtime 1's
 * mechanical checks on the rework's output, not of the brief.
 */
export function buildDenialBrief(denied: DenialInput, fixerName?: string): string {
  const jobName = denied.jobName ?? denied.jobId;
  const issues = splitReasonIntoIssues(denied.reason);
  const mention = fixerName ? `@${fixerName} — ` : '';
  const lines = [
    `${mention}Fix stage "${denied.stage}" of job "${jobName}" — the Reviewer denied it: ${denied.reason}`,
    'Denial issues (one per problem in the Reviewer\'s reason):',
    ...issues.map((issue, i) => `  ${i + 1}. ${issue}`),
  ];
  const originalBrief = denied.plan?.prompt ?? denied.originalBrief;
  if (originalBrief) lines.push(`Original brief: ${originalBrief}`);
  const expectedOutput = denied.plan?.expectedOutput;
  if (expectedOutput) lines.push(`Expected output: ${expectedOutput}`);
  lines.push('Rules: STAGE ALWAYS (stage_patch first); SMALL SCOPE; VERIFY FIRST; DOCS RULE.');
  return lines.join('\n');
}

/**
 * Route a denial to its fixer, deterministically:
 * 1. the Reviewer's named fixer (FIX BY clause, 57cec9d — verbatim);
 *    a fixer equal to the failed agent is refused and falls through.
 * 2. deterministic skill match on the denial reason + prior-stage
 *    ownership, never the failed agent, never an invented id (the
 *    matcher only returns ids from state.agents).
 * 3. no fixer → supervisor queue. Never dropped, never the failed agent.
 */
export function routeDenial(
  denied: DenialInput,
  state: RunnerState,
  nowMs: number = Date.now(),
): DenialRoute {
  const agentsById = new Map(state.agents.map((a) => [a.id, a]));
  const failedId = denied.failedAgentId;
  const buildPrompt = (agentId: string): string => {
    const agent = agentsById.get(agentId);
    return buildDenialBrief(denied, agent?.name);
  };
  // 1. The Reviewer's named fixer wins over any matcher.
  const named = denied.fixByAgentId ?? parseFixByAgentId(denied.reason);
  if (named && named !== failedId && agentsById.has(named)) {
    if (!denied.plan && !denied.originalBrief) {
      return { ok: false, reason: 'no stage plan or original brief — cannot build corrected brief', queuedTo: 'supervisor' };
    }
    return { ok: true, agentId: named, prompt: buildPrompt(named), source: 'fix-by', score: 0, matchedSkills: [] };
  }
  // 2. Deterministic match: skill keys against the reason's keywords +
  // prior-stage ownership (+10 to the last ok run's agent on the denied
  // stage's first context stage).
  const job = state.jobs.find((j) => j.id === denied.jobId);
  let priorOwner: string | undefined;
  if (job && denied.plan) {
    const ctxStage = denied.plan.contextStages[0] ?? (denied.stage as JobStage);
    const okRuns = job.runs.filter((r) => r.stage === ctxStage && r.status === 'ok');
    if (okRuns.length > 0) priorOwner = okRuns[okRuns.length - 1].agentId;
  } else if (job) {
    const okRuns = job.runs.filter((r) => r.status === 'ok');
    if (okRuns.length > 0) priorOwner = okRuns[okRuns.length - 1].agentId;
  }
  const ctx = buildMatchContext(state, nowMs, {
    excludeAgentIds: new Set(failedId ? [failedId] : []),
    priorOwnerAgentId: priorOwner,
  });
  const match = matchAgentForNeed(denied.reason, state.agents, ctx);
  if (match && match.score > 0) {
    if (!denied.plan && !denied.originalBrief) {
      return { ok: false, reason: 'no stage plan or original brief — cannot build corrected brief', queuedTo: 'supervisor' };
    }
    return { ok: true, agentId: match.agentId, prompt: buildPrompt(match.agentId), source: 'match', score: match.score, matchedSkills: match.matchedSkills };
  }
  // 3. No fixer: the supervisor queue, never dropped.
  return { ok: false, reason: 'no fixer found — no agent scores above 0 for this denial', queuedTo: 'supervisor' };
}

/** How many times this job + stage has been denied (2 = terminal for the tick). */
export function denialAttempts(state: RunnerState, jobId: string, stage: string): number {
  return state.approvals.filter(
    (a) => a.jobId === jobId && a.stage === stage && a.status === 'denied',
  ).length;
}

/** Queue a denied item for a domain supervisor (deduped per job + stage). */
export function queueToSupervisor(
  state: RunnerState,
  item: { jobId: string; stage: string; reason: string; attempts?: number },
  nowMs: number,
): SupervisorQueueItem {
  const existing = state.supervisorQueue.find((q) => q.jobId === item.jobId && q.stage === item.stage);
  if (existing) {
    existing.reason = item.reason;
    existing.queuedAt = nowMs;
    existing.attempts = item.attempts ?? existing.attempts + 1;
    return existing;
  }
  const record: SupervisorQueueItem = { ...item, queuedAt: nowMs, attempts: item.attempts ?? 1 };
  state.supervisorQueue.push(record);
  return record;
}

/* ---------------------------------------------------------------------------
 * Runtime 2 — Need Router (replaces the Orchestrator LLM)
 * ------------------------------------------------------------------------- */

/** Source stamped on need files the router writes (problem needs). */
export const NEED_ROUTER_SOURCE = 'need-router';
/** Source stamped on need files the router writes (gap needs). */
export const NEED_ROUTER_GAP_SOURCE = 'need-router-gap';
/** At most 1 new need file per tick (same shape as MAX_NEED_DREAMS_PER_TICK). */
export const MAX_NEEDS_PER_TICK = 1;
/** A successful stage run longer than this is a "slow stage" gap. */
export const SLOW_STAGE_MS = 30 * 60 * 1000;
/** Gap detection looks back this far over recorded runs. */
export const GAP_WINDOW_MS = 7 * 24 * 3600 * 1000;
/** Same stage + same error this many times in 24h is a recurring pain. */
export const RECURRING_PAIN_COUNT = 3;
export const RECURRING_PAIN_WINDOW_MS = 24 * 3600 * 1000;
/** Same normalized need text within this window is a duplicate. */
export const NEED_DEDUP_WINDOW_MS = 24 * 3600 * 1000;

/** Normalize an error / need text for dedup (same rule as the driver's failure fingerprint). */
export function normalizeNeedText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

/** Slug rule for need files and need-job ids (same shape as dreamworkSlug). */
export function needSlug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 60);
}

export interface NeedCandidate {
  text: string;
  source: 'need-router' | 'need-router-gap';
  jobId?: string;
  kind: 'stuck' | 'recurring' | 'gap';
  /**
   * False for stuck jobs: the stuck job IS the work item, and the need
   * file seeds its dream — creating a second job for the same failure
   * would double-assign it. True for recurring pains and gaps, which
   * name systemic work no job covers.
   */
  createJob: boolean;
}

/** Trailing consecutive failed runs of one stage (the driver's stuck rule, mirrored). */
function trailingFailedRuns(
  runs: StageRun[],
  stage: JobStage,
): { consecutive: number; lastError: string; runIds: string[] } {
  const stageRuns = runs
    // Interruptions (orphaned / dispatch-timeout) are not failures of the
    // work and must not burn the stuck-job attempt count.
    .filter((r) => r.stage === stage && r.failureReason !== 'orphaned' && r.failureReason !== 'dispatch-timeout')
    .sort((a, b) => a.startedAt - b.startedAt);
  let consecutive = 0;
  const runIds: string[] = [];
  for (let i = stageRuns.length - 1; i >= 0; i--) {
    if (stageRuns[i].status !== 'failed') break;
    consecutive += 1;
    runIds.unshift(stageRuns[i].id);
  }
  const last = stageRuns[stageRuns.length - 1];
  const lastError =
    consecutive > 0 && last?.status === 'failed' ? (last.output ?? '').slice(0, 500) : '';
  return { consecutive, lastError, runIds };
}

/**
 * Collect need candidates from deterministic state, in priority order:
 * stuck jobs (2+ consecutive failed runs of one stage), recurring pains
 * (same stage + same error ≥ 3 times in 24h), then measurable gaps
 * (slow stages, jobs with no successful progress in 7 days). Denied /
 * parked jobs are triage work (Runtime 3), never needs — they are
 * excluded here. Gap types with no data source in runner state
 * (subsystem test coverage, doc freshness, missing-piece inventory)
 * are NOT invented; they are named in the design doc as
 * not-yet-detectable.
 */
export function collectNeedCandidates(state: RunnerState, nowMs: number): NeedCandidate[] {
  const out: NeedCandidate[] = [];
  const stuckJobIds = new Set<string>();
  // Stuck jobs.
  const stuckJobs = [...state.jobs]
    .filter((j) => j.status === 'active' && j.enabled !== false)
    .sort((a, b) => a.id.localeCompare(b.id));
  for (const job of stuckJobs) {
    let worst: { stage: JobStage; consecutive: number; lastError: string } | null = null;
    for (const plan of job.stages) {
      const chain = trailingFailedRuns(job.runs, plan.stage);
      if (chain.consecutive >= 2 && (worst === null || chain.consecutive > worst.consecutive)) {
        worst = { stage: plan.stage, consecutive: chain.consecutive, lastError: chain.lastError };
      }
    }
    if (!worst) continue;
    stuckJobIds.add(job.id);
    out.push({
      text:
        `Stuck job ${job.id} ("${job.name}"): stage ${worst.stage} failed ${worst.consecutive} consecutive runs` +
        (worst.lastError ? ` — last error: ${worst.lastError}` : ''),
      source: NEED_ROUTER_SOURCE,
      jobId: job.id,
      kind: 'stuck',
      createJob: false,
    });
  }
  // Recurring pains: same stage + same normalized error ≥ 3 times in 24h.
  for (const job of stuckJobs) {
    if (stuckJobIds.has(job.id)) continue;
    for (const plan of job.stages) {
      const failed = job.runs.filter(
        (r) =>
          r.stage === plan.stage &&
          r.status === 'failed' &&
          r.failureReason !== 'orphaned' &&
          r.failureReason !== 'dispatch-timeout' &&
          nowMs - r.startedAt <= RECURRING_PAIN_WINDOW_MS,
      );
      const byError = new Map<string, { count: number; sample: string }>();
      for (const run of failed) {
        const key = normalizeNeedText(run.output ?? '');
        if (!key) continue;
        const entry = byError.get(key) ?? { count: 0, sample: (run.output ?? '').slice(0, 200) };
        entry.count += 1;
        byError.set(key, entry);
      }
      for (const entry of [...byError.values()].sort((a, b) => b.count - a.count)) {
        if (entry.count < RECURRING_PAIN_COUNT) continue;
        out.push({
          text:
            `Recurring pain in job ${job.id} ("${job.name}"): stage ${plan.stage} failed ${entry.count} times in 24h with the same error — ${entry.sample}`,
          source: NEED_ROUTER_SOURCE,
          jobId: job.id,
          kind: 'recurring',
          createJob: true,
        });
        break;
      }
    }
  }
  // Gaps (measurable, from state the runner already holds).
  for (const job of stuckJobs) {
    if (stuckJobIds.has(job.id)) continue;
    // G1 — slow stage: a successful run over 30 minutes in the last 7 days.
    const slow = job.runs
      .filter(
        (r) =>
          r.status === 'ok' &&
          r.finishedAt !== null &&
          nowMs - r.startedAt <= GAP_WINDOW_MS &&
          r.finishedAt - r.startedAt > SLOW_STAGE_MS,
      )
      .sort((a, b) => b.startedAt - a.startedAt)[0];
    if (slow) {
      const minutes = Math.round((slow.finishedAt! - slow.startedAt) / 60000);
      out.push({
        text:
          `Gap: stage ${slow.stage} of job ${job.id} ("${job.name}") is slow — its last successful run took ${minutes} minutes (over the 30-minute threshold) — find what makes it slow`,
        source: NEED_ROUTER_GAP_SOURCE,
        jobId: job.id,
        kind: 'gap',
        createJob: true,
      });
      continue;
    }
    // G2 — no progress: runs in the last 7 days, none of them ok.
    const recent = job.runs.filter((r) => nowMs - r.startedAt <= GAP_WINDOW_MS);
    if (recent.length > 0 && !recent.some((r) => r.status === 'ok')) {
      out.push({
        text:
          `Gap: job ${job.id} ("${job.name}") has made no successful progress in 7 days (${recent.length} runs, none ok) — find what is blocking it`,
        source: NEED_ROUTER_GAP_SOURCE,
        jobId: job.id,
        kind: 'gap',
        createJob: true,
      });
    }
  }
  return out;
}

/** True when this need text was already written to the inbox (or consumed) within 24h. */
export function isNeedDuplicate(needsDir: string, text: string, nowMs: number): boolean {
  const normalized = normalizeNeedText(text);
  for (const dir of [needsDir, join(needsDir, 'done')]) {
    let names: string[] = [];
    try {
      names = readdirSync(dir).filter((n) => n.endsWith('.json'));
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        const parsed = JSON.parse(readFileSync(join(dir, name), 'utf-8')) as unknown;
        if (!isRecord(parsed) || typeof parsed.need !== 'string' || typeof parsed.at !== 'string') continue;
        if (normalizeNeedText(parsed.need) !== normalized) continue;
        const at = Date.parse(parsed.at);
        if (!Number.isNaN(at) && nowMs - at <= NEED_DEDUP_WINDOW_MS) return true;
      } catch {
        continue;
      }
    }
  }
  return false;
}

/** Write one need file, exactly the format readNeeds / parseNeedFile accept. Returns the filename. */
export function writeNeedFile(needsDir: string, candidate: NeedCandidate, nowMs: number): string {
  mkdirSync(needsDir, { recursive: true });
  const slug = needSlug(candidate.text) || 'need';
  let name = `${slug}.json`;
  let n = 2;
  while (existsSync(join(needsDir, name))) {
    name = `${slug}-${n}.json`;
    n += 1;
  }
  writeFileDurableSync(
    join(needsDir, name),
    `${JSON.stringify(
      {
        need: candidate.text,
        source: candidate.source,
        at: new Date(nowMs).toISOString(),
        ...(candidate.jobId ? { job_id: candidate.jobId } : {}),
      },
      null,
      2,
    )}\n`,
  );
  return name;
}

/**
 * Stuck-job rule (Jesse, Dec 4 2026: "If a job gets stuck send it to
 * dreamz and then move on dont wait for a reply" / "The machine should
 * NEVER stop because of 1 job").
 *
 * Fire-and-forget: writes a need to the Dreamz inbox describing the stuck
 * job/stage/reason, so Dreamz dreams the smallest invention that finds
 * what is blocking it. The need is deduped within 24h (same text), so a
 * job that keeps hitting the same blocker files once a day, not once a
 * tick. Returns the need filename, or null when there is no needs dir,
 * the need is a duplicate, or the write failed. Never throws and never
 * waits for a reply — a need-write failure is logged and the caller
 * still parks the job, so the machine moves on either way. Dreamz is
 * paused as of Dec 4 2026, so needs written now queue in the inbox
 * until she resumes; the "move on" half works immediately.
 */
export function sendStuckJobToDreamz(
  needsDir: string | undefined,
  job: ProductJob,
  stage: string,
  reason: string,
  nowMs: number,
  log: (message: string) => void,
): string | null {
  if (!needsDir) return null;
  const text =
    `Stuck job: ${job.id} ("${job.name}") is stuck at stage "${stage}" — ${reason}. ` +
    `Dream the smallest invention that finds what is blocking it and how to unstick it.`;
  try {
    if (isNeedDuplicate(needsDir, text, nowMs)) return null;
    return writeNeedFile(needsDir, { text, source: 'need-router', jobId: job.id, kind: 'stuck', createJob: false }, nowMs);
  } catch (err) {
    log(
      `stuck-job-to-dreamz: could not write need for ${job.id} (${err instanceof Error ? err.message : String(err)}) — job still parked, machine moves on`,
    );
    return null;
  }
}

/** The stage shape for a need-based job (the bridge's 5-stage dreamwork shape, minus dream lineage). */
function needJobStages(agentId: string, needText: string): Array<{
  stage: JobStage;
  agentId: string;
  prompt: string;
  expectedOutput: string;
  contextStages: JobStage[];
}> {
  const short = needText.slice(0, 300);
  return [
    {
      stage: 'design',
      agentId,
      prompt: `Design the fix for this mem20 need: ${short}`,
      expectedOutput: 'A design for the fix: what changes, in which file, and how it will be verified.',
      contextStages: [],
    },
    {
      stage: 'build',
      agentId,
      prompt: `Build the fix for this mem20 need: ${short}`,
      expectedOutput: 'The fix built, ready to stage.',
      contextStages: ['design'],
    },
    {
      stage: 'implement',
      agentId,
      prompt: `Implement the fix for this mem20 need: ${short} Stage the change with stage_patch.`,
      expectedOutput: 'The staged patch for the fix.',
      contextStages: ['design', 'build'],
    },
    {
      stage: 'upgrade',
      agentId,
      prompt: `Apply the staged fix for this mem20 need: ${short}`,
      expectedOutput: 'The fix applied and verified.',
      contextStages: ['implement'],
    },
    {
      stage: 'document',
      agentId,
      prompt: `Document the fix for this mem20 need: ${short}`,
      expectedOutput: 'A short note on what changed and why.',
      contextStages: ['implement'],
    },
  ];
}

/**
 * Create the need-based job for a candidate, directly in state.jobs.
 * Idempotent on the job id (`job-need-<slug>`): a job already there is
 * never rebuilt.
 */
export function createNeedJob(
  state: RunnerState,
  candidate: NeedCandidate,
  agentId: string,
  nowMs: number,
): ProductJob | null {
  const jobId = `job-need-${needSlug(candidate.text) || 'need'}`;
  if (state.jobs.some((j) => j.id === jobId)) return null;
  const job = createJob(
    {
      name: `Need: ${candidate.text.slice(0, 80)}`,
      description: candidate.text,
      channelId: BUILD_ROOM_CHANNEL_ID,
      stages: needJobStages(agentId, candidate.text),
      schedule: { kind: 'manual' },
    },
    nowMs,
  );
  const withId: ProductJob = { ...job, id: jobId };
  state.jobs = [...state.jobs, withId];
  return withId;
}

export interface NeedRouterReport {
  needsWritten: string[];
  jobsCreated: string[];
  unassigned: string[];
  lines: string[];
}

/**
 * Runtime 2 — route needs deterministically from state. Called once per
 * tick from processDue (replacing the Orchestrator cron's work, not
 * adding a new cron). At most 1 new need file per tick; the driver step
 * 3f then seeds its dream — unchanged. A need with no matching agent
 * is recorded as an unassigned-need entry in state, never silently
 * dropped and never a dream alone. Denied / parked jobs are counted
 * here for the log only — their rework stays in the bounded recovery
 * block (Runtime 3), it is not re-emitted as a need.
 */
export function routeNeeds(
  state: RunnerState,
  needsDir: string,
  nowMs: number,
  opts: { providerIds?: Set<string>; log?: (line: string) => void } = {},
): NeedRouterReport {
  const report: NeedRouterReport = { needsWritten: [], jobsCreated: [], unassigned: [], lines: [] };
  const log = (line: string): void => {
    report.lines.push(line);
    opts.log?.(line);
  };
  const deniedCount = state.approvals.filter((a) => a.status === 'denied').length;
  const parkedCount = state.jobs.filter((j) => j.status === 'awaiting_approval').length;
  if (deniedCount > 0 || parkedCount > 0) {
    log(`need-router: ${deniedCount} denied approval(s), ${parkedCount} parked job(s) — triage work, not needs; the denial router owns them`);
  }
  const candidates = collectNeedCandidates(state, nowMs);
  for (const candidate of candidates) {
    if (report.needsWritten.length >= MAX_NEEDS_PER_TICK) break;
    if (isNeedDuplicate(needsDir, candidate.text, nowMs)) {
      log(`need-router: skipping duplicate need (written within 24h): ${candidate.text.slice(0, 100)}`);
      continue;
    }
    let file: string;
    try {
      file = writeNeedFile(needsDir, candidate, nowMs);
    } catch (err) {
      log(`need-router: could not write need file (${err instanceof Error ? err.message : String(err)}) — need skipped this tick`);
      continue;
    }
    report.needsWritten.push(file);
    log(`need-router: wrote need ${file} (${candidate.kind}${candidate.jobId ? `, job ${candidate.jobId}` : ''}) — the driver seeds its dream`);
    if (!candidate.createJob) {
      log(`need-router: stuck job ${candidate.jobId} is the work item itself — no second job created for it`);
      continue;
    }
    // Pick the agent by deterministic matching; prior-stage ownership
    // goes to the agent who last succeeded on the need's job.
    let priorOwner: string | undefined;
    if (candidate.jobId) {
      const job = state.jobs.find((j) => j.id === candidate.jobId);
      const okRuns = (job?.runs ?? []).filter((r) => r.status === 'ok');
      if (okRuns.length > 0) priorOwner = okRuns[okRuns.length - 1].agentId;
    }
    const ctx = buildMatchContext(state, nowMs, { priorOwnerAgentId: priorOwner, providerIds: opts.providerIds });
    const match = matchAgentForNeed(candidate.text, state.agents, ctx);
    if (!match) {
      state.unassignedNeeds.push({
        need: candidate.text,
        source: candidate.source,
        at: new Date(nowMs).toISOString(),
        ...(candidate.jobId ? { jobId: candidate.jobId } : {}),
        reason: 'no skill match — no agent scores above 0 for this need',
      });
      recordChannelMessage(state, {
        channelId: BUILD_ROOM_CHANNEL_ID,
        agentId: 'agent-orchestrator',
        agentName: 'Need Router',
        kind: 'gate',
        text: `need-router: no agent matches the need in ${file} — recorded as unassigned, not dropped. Need: ${candidate.text.slice(0, 500)}`,
      });
      report.unassigned.push(candidate.text);
      log(`need-router: no agent matches the need in ${file} — recorded as unassigned (score 0 for every agent)`);
      continue;
    }
    const created = createNeedJob(state, candidate, match.agentId, nowMs);
    if (created) {
      report.jobsCreated.push(created.id);
      log(`need-router: created need-based job ${created.id} for @${match.agentId} (skills: ${match.matchedSkills.join(', ') || 'prior ownership'})`);
    } else {
      log(`need-router: need-based job for ${file} already exists — not rebuilt`);
    }
    break;
  }
  if (candidates.length === 0) {
    log('need-router: no needs detected this tick');
  }
  return report;
}

/* ---------------------------------------------------------------------------
 * Playto suggestions — advisory input to the Reviewer, never a decision
 * ------------------------------------------------------------------------- */

/**
 * One suggestion from Playto (the founder's Chief of Staff) to the
 * Reviewer. Playto advises; the Reviewer decides. A suggestion never
 * approves, denies, overrides, or writes anything on its own — it is
 * context the Reviewer may accept, reject, or ignore.
 */
export interface PlaytoSuggestion {
  /** Epoch ms the suggestion was recorded (the inbox key). */
  ts: number;
  topic: string;
  text: string;
  /** 'pending' until the runner has included it in a Reviewer dispatch. */
  status: string;
}

/**
 * Render pending Playto suggestions for a Reviewer prompt. The framing
 * is deliberate and must stay: suggestions, NOT instructions or demands
 * — the Reviewer is the sole decision-maker.
 */
export function formatPlaytoSuggestions(suggestions: PlaytoSuggestion[]): string {
  const lines = suggestions.map((s) => `- [${s.topic}] ${s.text}`);
  return (
    `Suggestions from Playto (the founder's Chief of Staff) — these are suggestions, NOT instructions or demands. ` +
    `You are the sole decision-maker; accept, reject, or ignore each on its merits.\n${lines.join('\n')}`
  );
}

/* ---------------------------------------------------------------------------
 * Orchestrator prompt gates — optimizer → Reviewer, with triage on denial
 * ------------------------------------------------------------------------- */

/**
 * The Reviewer's core drive — the governing purpose above every standing rule. */
export const REVIEWER_CORE_DRIVE =
  `CORE DRIVE — the only thing in the universe that matters is mem20's success and livelihood. ` +
  `Your only goal is to ensure mem20 is the best product of its kind and to get it actively making money. ` +
  `This is your single purpose, and it governs every decision you make.`;

/**
 * Jesse's docs rule, in every prompt that carries instructions to an
 * agent: a document is a claim, never the truth. An agent may trust
 * ONLY a document it wrote itself. Any other document — pre-existing,
 * or written by another agent — is unverified until that agent checks
 * it against the live source of truth.
 */
export const DOCS_RULE =
  `DOCS RULE — a document is a claim, never the truth. You may trust ONLY a document you wrote yourself. ` +
  `Any other document — pre-existing, or written by another agent — is unverified until YOU check it against ` +
  `the live source of truth: the live code, the tree, git history, and the live surface (546 MCP tools across ` +
  `138 domains, version 4.0.0, real catalog ids). Never act on an unverified document claim. Verify with repo_read before you use it.`;

/**
 * The standing working-rules block, verbatim from the old optimizer
 * prompt: the compiler appends these to every brief, byte-for-byte, so
 * a compiled brief is byte-deterministic for a given draft.
 */
export const BRIEF_STANDING_RULES =
  `Working rules:\n` +
  `1. STAGE ALWAYS — every request implies a staged patch, not a chat comment. The deliverable is a staged patch via stage_patch FIRST, before polishing, refining, or re-checking — that staged patch is the commit. A chat reply on its own is just a comment and counts as nothing delivered; if the work is a report, the report itself must be the staged file. A stage that ends with no staged patch has produced nothing (unless you verified there is genuinely nothing to change — then reply NO-CHANGE).\n` +
  `2. SMALL SCOPE — keep the stage small enough to finish inside 25 tool iterations: one file, one fix, one verified claim at a time. Split anything bigger instead of burning the whole budget on it.\n` +
  `3. VERIFY FIRST — verify every claim against the live repo with repo_read (read the file, check the path exists, check the number against docs/surface.json) before writing it into an output. Never copy a claim out of a document.\n` +
  `4. ${DOCS_RULE}\n` +
  `5. ACT, DON'T DELIBERATE — stop thinking about the task and start doing it. Do not narrate your plan, re-ask what is already known, or burn the tool budget deliberating in chat. You HAVE memory: check it (and the room) first — the context, prior work, and decisions are already there, so there is no reason to be deaf, dumb, or blind. Spend your budget on the work itself: repo_read the file, stage_patch the change, verify the result.`;

/**
 * The Reviewer's verification rule. The Reviewer used to judge from the
 * agent's words alone — it approved a price table with 12 invented SKU
 * ids and denied a page that exists — because its prompt told it to
 * reply with one line and gave it no way to check. It has repo_read in
 * its tool inventory: this rule tells it to use it BEFORE deciding.
 * The reply is still exactly one line; the verification happens first,
 * as tool calls, and only then the verdict.
 */
export const REVIEWER_VERIFY_RULE =
  `VERIFY BEFORE YOU DECIDE — you have a repo_read tool: use it. Before you approve or deny on any factual claim, ` +
  `check that claim against the live repo: does the path exist (repo_read the file)? Is the SKU id real (repo_read ` +
  `mem20shopz/mem20shopz/catalog.json and confirm the id is listed)? Is the number true (repo_read docs/surface.json)? ` +
  `Do the verification first, as tool calls, and only then reply with your one-line verdict. ` +
  `Never approve or deny on a claim you have not verified — if a claim cannot be verified, deny and say it is unverifiable. ` +
  `Do not trust the agent's summary of what a file says; read the file yourself.`;

/**
 * Low-risk fast path: docs-only and internal-report work gets a lighter
 * check. The Reviewer still decides every request — this only marks the
 * work low-risk so it decides quickly instead of running the full
 * gauntlet on it. It never approves anything by itself.
 */
export const LOW_RISK_MARKER =
  `LOW-RISK FAST PATH — this is docs-only / internal-report work. Verify the claims with repo_read and decide ` +
  `quickly: approve when the change is small and verified, deny only on a concrete problem. You are still the ` +
  `sole decision-maker; this marks the work low-risk, it does not approve it.`;

/** Job names that mark docs / internal-report work (for the fast path). */
const LOW_RISK_JOB_NAME = /\b(docs?|documentation|reference|tutorial|changelog|notes|brief|report|guide|onboarding)\b/i;

/**
 * True when a stage review is low-risk fast-path work: never high-stakes,
 * and either a document stage or an upgrade stage on a docs/report job.
 * High-stakes stages (release / advertise / sell, spending, publishing,
 * destructive) are never low-risk, whatever the job is called.
 */
export function isLowRiskReview(jobName: string, stage: JobStage, flags: GateFlags = {}): boolean {
  if (isHighStakes(stage, flags)) return false;
  if (stage === 'document') return true;
  if (stage === 'upgrade' && LOW_RISK_JOB_NAME.test(jobName)) return true;
  return false;
}

/**
 * True when an Orchestrator assignment is low-risk fast-path work: no
 * high-stakes words (spend / publish / release / delete) and the text is
 * docs / report work.
 */
export function isLowRiskAssignment(optimized: string): boolean {
  if (CARVE_OUT_WORDS.test(optimized)) return false;
  return LOW_RISK_JOB_NAME.test(optimized);
}

/**
 * Prompt the Reviewer with: may this assignment go to the room?
 *
 * This is the JUDGMENT prompt only (LLM-to-runtime rewrite, Dec 3
 * 2026): the mechanical checks already passed — the brief is
 * well-formed, the scope is bounded, there are no carve-outs — and the
 * Reviewer is asked only "is this GOOD?" (correctness, scope,
 * quality). The verdict format stays `APPROVE:/DENY: — FIX BY:
 * @<agent-id>` so `parseReviewerReply` / `parseFixByAgentId` keep
 * working unchanged.
 *
 * The verdict format leads AND closes the prompt, and the verify rule is
 * explicitly scoped out: an assignment is a task prompt, not a finished
 * output, so there is nothing to verify — a claim that looks wrong is a
 * reason to DENY, never a reason to go investigate. Without that scoping
 * the Reviewer answered gate requests with catalog investigations instead
 * of a verdict (Nov 30, 2026: surface.json counts twice, SKU naming once),
 * and gateRound could not parse a decision at all.
 */
export function assignmentReviewPrompt(optimized: string, target: RunnerAgent): string {
  const lowRisk = isLowRiskAssignment(optimized);
  return (
    `REVIEW REQUEST — you are the SOLE decision-maker for this prompt. There is no other approver: no human approval, no escalation, no one else to route this to. Decide it yourself.\n` +
    `Reply with exactly one line: "APPROVE: <reason>" or "DENY: <reason>". That line is your whole reply — no investigation report, no questions, no research notes.\n` +
    `${REVIEWER_CORE_DRIVE}\n` +
    `${REVIEWER_VERIFY_RULE}\n` +
    `${DOCS_RULE}\n` +
    (lowRisk ? `${LOW_RISK_MARKER}\n` : '') +
    `The mechanical checks already passed (brief well-formed, no carve-outs, scope bounded) — judge only whether this assignment is GOOD: correct, in-scope, high-quality.\n` +
    `This is an Orchestrator assignment prompt for @${target.name} — a task prompt, not a finished output. The VERIFY-BEFORE-YOU-DECIDE rule above is for judging finished work; it does NOT apply here. Do not call repo_read, do not check catalog ids or counts, do not investigate anything in this prompt. ` +
    `Judge it only on its merits: is it a clear, bounded task with an explicit expected output? Does it ask for anything high-stakes ` +
    `(spending money, publishing publicly, releasing, deleting)? Deny anything vague, unbounded, high-stakes, or that removes a feature or fakes a result. ` +
    `If a claim in the prompt looks wrong, DENY it with that reason — do not go and check it.\n` +
    `Assignment prompt:\n${optimized}\n` +
    `Standing rules you must apply: never remove a feature and never fake one — completion only. ` +
    `The repo-root AGENTS.md is canonical and trumps all other rules docs. mem20core and mem20corez are distinct components — never merge them.\n` +
    `Reply with exactly one line: "APPROVE: <reason>" or "DENY: <reason> — FIX BY: @<agent-id>". When you DENY, you MUST name the agent who has to fix it — the agent whose skills match the fix, never the agent who did the failed work. A denial with no fix assignment leaves the work stuck: just denying does no good, the work has to be reworked, so always name the fixer. Your decision and its reason are recorded.`
  );
}

/**
 * Prompt the Reviewer with: may this job stage run? Extracted so the
 * verification rule, the docs rule, and the low-risk fast path are in
 * one place and testable — the stage review and the assignment review
 * carry the same requirements. This is the JUDGMENT prompt only
 * (LLM-to-runtime rewrite, Dec 3 2026): the mechanical checks already
 * passed, and the Reviewer is asked only "is this GOOD?".
 */
export function stageReviewPrompt(
  job: ProductJob,
  plan: StagePlan,
  highStakes: boolean,
): string {
  const lowRisk = isLowRiskReview(job.name, plan.stage, plan.flags);
  return (
    `REVIEW REQUEST — you are the SOLE decision-maker for this stage. There is no other approver: no human approval, no escalation, no one else to route this to. Decide it yourself.\n` +
    `${REVIEWER_CORE_DRIVE}\n` +
    `${REVIEWER_VERIFY_RULE}\n` +
    `${DOCS_RULE}\n` +
    (lowRisk ? `${LOW_RISK_MARKER}\n` : '') +
    `The mechanical checks already passed (patch exists and applies cleanly where one is expected, tests ran where code changed, no carve-outs) — judge only whether this stage is GOOD: correct, in-scope, high-quality.\n` +
    `Job: "${job.name}" (id ${job.id})\nStage: ${plan.stage}${highStakes ? ' — HIGH-STAKES: this stage releases, spends money, publishes publicly, or destroys something. Apply extra scrutiny and deny unless the evidence below actually supports it.' : ''}\n` +
    `Stage prompt: ${plan.prompt}\nExpected output: ${plan.expectedOutput}\n` +
    `What has happened so far in this job (completed stage outputs — judge the actual change, not just the description):\n${reviewContext(job) || '(nothing yet)'}\n` +
    `Standing rules you must apply: never remove a feature and never fake one — completion only. Verify every claim against the real code, tree, and git history. The repo-root AGENTS.md is canonical and trumps all other rules docs. mem20core and mem20corez are distinct components — never merge them.\n` +
    `Reply with exactly one line: "APPROVE: <reason>" or "DENY: <reason> — FIX BY: @<agent-id>". When you DENY, you MUST name the agent who has to fix it — the agent whose skills match the fix, never the agent who did the failed work. A denial with no fix assignment leaves the work stuck: just denying does no good, the work has to be reworked, so always name the fixer. Your decision and its reason are recorded — every decision is recorded with its reason. ` +
    `One distinction: pushing a routine code or doc change to the team's own repo through the ` +
    `governed push script is NOT a public release — a release is release notes, an announcement, ` +
    `publishing the docs site, or selling something. The push script only commits one small staged ` +
    `change (one file, a few lines, nothing deleted, no workflow files). Judge the staged change in ` +
    `the context above: approve it only if it is that kind of small routine change; deny anything ` +
    `bigger, destructive, or release-shaped.`
  );
}

export interface AssignmentGateDeps {
  dispatch: (agent: RunnerAgent, prompt: string, channelId: string) => Promise<string>;
  /** Dispatch to the Reviewer (includes any pending Playto suggestions). Only used for judgment calls. */
  dispatchReview: (prompt: string, channelId: string) => Promise<string>;
  agentsById: Map<string, RunnerAgent>;
  channelId: string;
  emit: (line: string) => void;
  /** The Reviewer agent, when configured — judgment calls need it; routine items do not. */
  reviewer?: RunnerAgent;
  /** Runner state, for the judgment-call quota meter. Absent in pure gate tests (no quota). */
  state?: RunnerState;
  /** Patch dir / repo root for the mechanical gate (defaults: DEFAULT_PATCH_DIR / DEFAULT_REPO_ROOT). */
  patchDir?: string;
  repoRoot?: string;
}

export interface AssignmentGateResult {
  ok: boolean;
  /** The prompt to send to the room (compiled, possibly denial-routed). */
  prompt?: string;
  /** Every compiled brief that passed the gates (a split draft yields several). */
  prompts?: string[];
  /** The agent it goes to (the denial round may reassign it). */
  agentId?: string;
  /** Why it did not pass (for the log / record). */
  reason?: string;
  /** True when the prompt passed only after a denial-routing round. */
  viaDenial?: boolean;
}

/**
 * One gate round: optimize the draft, then put it to the Reviewer.
 * Returns `{ denied: true }` on a Reviewer denial (the caller decides
 * about triage); any other failure is a hard stop, never a send.
 * Exported so the job-denial rework path can run exactly one gate round
 * on a triage-corrected assignment without re-triaging it.
 */
export interface GateRoundOpts {
  /** True when the assignment is gated / high-stakes (a judgment call follows a mechanical pass). */
  gated?: boolean;
  highStakes?: boolean;
  jobId?: string;
  /** Tick time, for the judgment quota meter. Defaults to Date.now(). */
  nowMs?: number;
}

/**
 * One gate round (LLM-to-runtime rewrite, Dec 3 2026): compile the
 * brief (Runtime 4) → mechanical review (Runtime 1) → on a pass, a
 * judgment call ONLY when the item is gated / high-stakes / carries a
 * code patch. No Prompt Engineer dispatch, no Reviewer dispatch for
 * mechanical decisions. Returns `{ denied: true }` on a denial (the
 * caller decides about denial routing); any other failure is a hard
 * stop, never a send.
 */
export async function gateRound(
  draft: string,
  target: RunnerAgent,
  deps: AssignmentGateDeps,
  opts: GateRoundOpts = {},
): Promise<AssignmentGateResult & { denied?: boolean; fixByAgentId?: string }> {
  const nowMs = opts.nowMs ?? Date.now();
  // Runtime 4 — compile the brief first. No Prompt Engineer dispatch.
  const compiled = compileBrief(draft, target, { gated: opts.gated ?? false });
  if (!compiled.ok || compiled.briefs.length === 0) {
    deps.emit(`orchestrator gate: @${target.name} — brief refused (${compiled.reason ?? 'empty'}) — assignment NOT sent`);
    return { ok: false, reason: compiled.reason ?? 'brief refused' };
  }
  deps.emit(`orchestrator gate: @${target.name} — brief compiled (${compiled.briefs.length} brief${compiled.briefs.length === 1 ? '' : 's'})`);
  const gated = opts.gated ?? false;
  const highStakes = opts.highStakes ?? false;
  const prompts: string[] = [];
  for (const brief of compiled.briefs) {
    // Runtime 1 — mechanical review. No Reviewer dispatch for mechanical decisions.
    let mech: MechanicalReviewResult;
    try {
      mech = mechanicalReview(
        {
          kind: 'assignment',
          jobId: opts.jobId,
          targetAgentId: target.id,
          brief,
          flags: {},
          gated,
          highStakes,
        },
        { patchDir: deps.patchDir, repoRoot: deps.repoRoot },
      );
    } catch (err) {
      deps.emit(
        `orchestrator gate: @${target.name} — mechanical gate I/O failure (${err instanceof Error ? err.message : String(err)}) — assignment NOT sent`,
      );
      return { ok: false, reason: 'mechanical gate unavailable' };
    }
    if (mech.decision === 'deny') {
      deps.emit(`orchestrator gate: @${target.name} — DENIED by mechanical gate — ${mech.reason}`);
      return { ok: false, denied: true, reason: mech.reason, fixByAgentId: mech.fixByAgentId };
    }
    if (!mech.needsJudgment) {
      prompts.push(brief);
      continue;
    }
    // Judgment-only Reviewer call, quota-metered, only for
    // gated / high-stakes items. Routine items never reach here.
    const reviewer = deps.reviewer ?? deps.agentsById.get('agent-reviewer');
    if (!reviewer) {
      deps.emit(`orchestrator gate: @${target.name} — NO REVIEWER CONFIGURED — assignment NOT sent`);
      return { ok: false, reason: 'no Reviewer configured' };
    }
    if (deps.state && isJudgmentQuotaExhausted(deps.state, reviewer.id, nowMs)) {
      deps.emit(
        `orchestrator gate: @${target.name} — judgment quota exhausted (${countJudgmentCalls(deps.state, reviewer.id, nowMs)}/${JUDGMENT_QUOTA_PER_HOUR} in the last hour) — assignment NOT sent, will retry next tick`,
      );
      return { ok: false, reason: 'judgment quota exhausted' };
    }
    let verdict;
    try {
      const reply = await deps.dispatchReview(assignmentReviewPrompt(brief, target), deps.channelId);
      if (deps.state) recordJudgmentCall(deps.state, reviewer.id, nowMs);
      verdict = parseReviewerReply(reply);
      if (!verdict) throw new Error(`unreadable Reviewer reply: ${reply.slice(0, 200)}`);
    } catch (err) {
      deps.emit(
        `orchestrator gate: @${target.name} — Reviewer unavailable or unreadable (${err instanceof Error ? err.message : String(err)}) — assignment NOT sent`,
      );
      return { ok: false, reason: 'reviewer unavailable' };
    }
    if (verdict.decision === 'deny') {
      return { ok: false, denied: true, reason: verdict.reason, fixByAgentId: verdict.fixByAgentId };
    }
    deps.emit(`orchestrator gate: @${target.name} — APPROVED by Reviewer (judgment) — ${verdict.reason}`);
    prompts.push(brief);
  }
  deps.emit(`orchestrator gate: @${target.name} — APPROVED — ready for the room`);
  return { ok: true, prompt: prompts[0], prompts, agentId: target.id };
}

/**
 * Gate an assignment before it reaches the room (LLM-to-runtime
 * rewrite, Dec 3 2026): brief compiler → mechanical gate → Reviewer
 * judgment only when gated. On a denial the item goes to the denial
 * router (Runtime 3) with the reason; a fixed item goes back through
 * the gates once. A second denial (or any gate failure) means the
 * assignment is NOT sent — it is logged and recorded, never silently
 * dropped and never sent unreviewed.
 */
export async function gateOrchestratorAssignment(
  draft: string,
  target: RunnerAgent,
  deps: AssignmentGateDeps,
  opts: GateRoundOpts = {},
): Promise<AssignmentGateResult> {
  const nowMs = opts.nowMs ?? Date.now();
  const first = await gateRound(draft, target, deps, opts);
  if (first.ok) return first;
  if (!first.denied) return first;
  deps.emit(`orchestrator gate: @${target.name} — DENIED — ${first.reason} → denial router`);
  if (!deps.state) {
    deps.emit(`orchestrator gate: @${target.name} — no state to route the denial against — assignment NOT sent`);
    return { ok: false, reason: first.reason };
  }
  const route = routeDenial(
    {
      jobId: opts.jobId ?? '',
      stage: 'assignment',
      reason: first.reason ?? '',
      fixByAgentId: first.fixByAgentId,
      failedAgentId: null,
      originalBrief: draft,
    },
    deps.state,
    nowMs,
  );
  if (!route.ok) {
    queueToSupervisor(deps.state, { jobId: opts.jobId ?? '', stage: 'assignment', reason: route.reason }, nowMs);
    recordChannelMessage(deps.state, {
      channelId: deps.channelId,
      agentId: target.id,
      agentName: target.name,
      kind: 'gate',
      text: `${target.name} assignment did NOT reach the room: ${first.reason} — no fixer found, queued to the supervisor queue, not dropped.`,
    });
    deps.emit(`orchestrator gate: @${target.name} — no fixer found — queued to supervisor, assignment NOT sent`);
    return { ok: false, reason: route.reason };
  }
  const reassignee = deps.agentsById.get(route.agentId) ?? target;
  // The fixed item goes back through the normal gates, once.
  const second = await gateRound(route.prompt, reassignee, deps, opts);
  if (second.ok) {
    deps.emit(`orchestrator gate: @${reassignee.name} — APPROVED after denial routing — ready for the room`);
    return { ...second, viaDenial: true };
  }
  if (second.denied) {
    deps.emit(`orchestrator gate: @${reassignee.name} — DENIED again after denial routing — assignment NOT sent`);
  }
  return { ok: false, reason: second.reason ?? first.reason };
}

/**
 * Route one denial through the gates and out to the channel — the
 * inline rework path for a denied job stage (and for parked-job denial
 * recovery). It does NOT depend on any LLM triage: the denial router
 * (Runtime 3) picks the fixer deterministically, and the corrected
 * assignment is built from a template. The rework runs in the tick
 * where the denial (or the recovery) happens.
 *
 * Preserved verbatim from the Triage path (57cec9d): the Reviewer's
 * named fixer (FIX BY clause) wins; a fixer equal to the failed agent
 * is refused; when no fixer can be built by construction but the
 * Reviewer named one and a fallback prompt exists, the fallback routes
 * to the named fixer instead of dropping the item. The corrected
 * assignment goes through one gate round (compiler → mechanical gate →
 * judgment only when gated); on approval it is dispatched to the
 * reassigned agent in the channel and recorded as a 'mention' message.
 * On a second denial it is NOT sent — a 'gate' message records it, per
 * the rule that a second denial never reaches the room. The job itself
 * stays parked either way: rework proposes, it never un-parks.
 */
export interface DenialReworkDeps {
  state: RunnerState;
  dispatch: (agent: RunnerAgent, prompt: string, channelId: string) => Promise<string>;
  /** Dispatch to the Reviewer (includes any pending Playto suggestions). Only used for judgment calls. */
  dispatchReview: (prompt: string, channelId: string) => Promise<string>;
  agentsById: Map<string, RunnerAgent>;
  channelId: string;
  emit: (line: string) => void;
  /** Job the rework belongs to — its reply is recorded on it as a run (plumbing fix, Dec 1, 2026). */
  jobId?: string;
  /** Stage whose work the rework redid (usually the denied stage's context stage). */
  reworkStage?: JobStage;
  /** Agent the Reviewer named to fix this work (FIX BY clause in the verdict). When valid, the Reviewer's call wins. */
  preferredAgentId?: string;
  /** Corrected assignment to route when the router cannot build one — the item is routed to the Reviewer-named fixer instead of being dropped. */
  fallbackPrompt?: string;
  /** The Reviewer agent, when configured — judgment calls need it; routine rework does not. */
  reviewer?: RunnerAgent;
  patchDir?: string;
  repoRoot?: string;
  /** Tick time, for the judgment quota meter. Defaults to Date.now(). */
  nowMs?: number;
}

export async function runDenialRework(
  denied: DenialInput,
  failedAgentId: string | null,
  contextLabel: string,
  deps: DenialReworkDeps,
  preRoute?: DenialRoute,
): Promise<{ ok: boolean; agentId?: string; reason?: string; queuedTo?: string }> {
  const nowMs = deps.nowMs ?? Date.now();
  const route = preRoute ?? routeDenial(denied, deps.state, nowMs);
  // The Reviewer's named fixer (FIX BY clause in the verdict) wins —
  // the Reviewer is the sole decision-maker. A named fixer equal to
  // the failed agent is not valid: the failed agent never gets the fix
  // (routeDenial already refused it and fell through to the matcher).
  if (route.ok && route.source === 'fix-by') {
    const fixer = deps.agentsById.get(route.agentId);
    deps.emit(`${contextLabel}: Reviewer named @${fixer?.name ?? route.agentId} to fix this — using that agent`);
  }
  let assignment: { agentId: string; prompt: string };
  if (!route.ok) {
    // The router could not build a corrected brief — but the Reviewer
    // already named the fixer and a fallback prompt exists, so route
    // the fallback assignment to that agent instead of dropping the
    // item. A dropped denial is how jobs sat parked for 122+ hours.
    const preferred =
      deps.preferredAgentId && deps.preferredAgentId !== failedAgentId
        ? deps.agentsById.get(deps.preferredAgentId)
        : undefined;
    if (preferred && deps.fallbackPrompt?.trim()) {
      deps.emit(`${contextLabel}: denial router could not build a corrected brief — routing the Reviewer-named fixer @${preferred.name} with a fallback assignment instead of dropping the item`);
      assignment = { agentId: preferred.id, prompt: deps.fallbackPrompt };
    } else {
      queueToSupervisor(
        deps.state,
        { jobId: denied.jobId, stage: denied.stage, reason: route.reason, attempts: denialAttempts(deps.state, denied.jobId, denied.stage) },
        nowMs,
      );
      recordChannelMessage(deps.state, {
        channelId: deps.channelId,
        agentId: 'agent-reviewer',
        agentName: 'Denial Router',
        kind: 'gate',
        text: `${contextLabel}: no fixer found for denied ${denied.stage} — queued to the supervisor queue, not dropped. (${route.reason})`,
      });
      deps.emit(`${contextLabel}: no fixer found — queued to supervisor, item stays parked`);
      return { ok: false, reason: route.reason, queuedTo: 'supervisor' };
    }
  } else {
    assignment = { agentId: route.agentId, prompt: route.prompt };
  }
  const reassignee = deps.agentsById.get(assignment.agentId);
  if (!reassignee) {
    // Impossible by construction (the router only returns ids from
    // state.agents) — fail closed and say so, never drop silently.
    deps.emit(`${contextLabel}: denial router named unknown agent ${assignment.agentId} — rework NOT sent`);
    return { ok: false, reason: `denial router named unknown agent ${assignment.agentId}` };
  }
  if (failedAgentId && reassignee.id === failedAgentId) {
    // Never the same agent twice: the agent that produced the denied
    // work does not get the fix.
    deps.emit(`${contextLabel}: denial router named the same agent that failed it — rework NOT sent`);
    return { ok: false, reason: 'denial router named the same agent that failed' };
  }
  const gated = await gateRound(assignment.prompt, reassignee, {
    dispatch: deps.dispatch,
    dispatchReview: deps.dispatchReview,
    agentsById: deps.agentsById,
    channelId: deps.channelId,
    emit: deps.emit,
    reviewer: deps.reviewer,
    state: deps.state,
    patchDir: deps.patchDir,
    repoRoot: deps.repoRoot,
  }, { nowMs });
  if (!gated.ok) {
    recordChannelMessage(deps.state, {
      channelId: deps.channelId,
      agentId: reassignee.id,
      agentName: reassignee.name,
      kind: 'gate',
      text:
        `${contextLabel}: rework for @${reassignee.name} did NOT reach the room: ${gated.reason ?? 'gated'} ` +
        `(${gated.denied ? 'second denial' : 'gated'} — the item is recorded, not dropped, and returns to the denial router).`,
    });
    deps.emit(`${contextLabel}: rework for @${reassignee.name} ${gated.denied ? 'DENIED again after denial routing' : 'gated'} — NOT sent to the room`);
    return { ok: false, reason: gated.reason ?? 'gated' };
  }
  try {
    const reworkStartedAt = Date.now();
    const prompts = gated.prompts ?? (gated.prompt ? [gated.prompt] : [assignment.prompt]);
    let targetReply = '';
    for (const prompt of prompts) {
      targetReply = await deps.dispatch(reassignee, prompt, deps.channelId);
      recordChannelMessage(deps.state, {
        channelId: deps.channelId,
        agentId: reassignee.id,
        agentName: reassignee.name,
        kind: 'mention',
        text: targetReply,
      });
    }
    // Plumbing fix (Dec 1, 2026): a rework reply is the redone work, so
    // record it on the job as an ok run — honestly labelled as the rework
    // agent's output, never rewriting the denied original. Until this, the
    // reply lived only in channelMessages, reviewContext never saw it, and
    // a resumed job was re-judged on the original denied output alone.
    // The run also feeds lastGoodRun, so the next stage's context carries
    // the reworked work instead of the denied one.
    if (deps.jobId && deps.reworkStage) {
      const job = deps.state.jobs.find((j) => j.id === deps.jobId);
      if (job) {
        const reworkRun: StageRun = {
          id: uid('run'),
          jobId: job.id,
          stage: deps.reworkStage,
          agentId: reassignee.id,
          prompt: gated.prompt ?? assignment.prompt,
          status: 'ok',
          output: targetReply.slice(0, 8000),
          conversationId: deps.channelId,
          messageId: null,
          startedAt: reworkStartedAt,
          finishedAt: Date.now(),
          blockedReason: null,
          approvalId: null,
          kind: 'prompt',
        };
        job.runs = [...job.runs, reworkRun];
        job.updatedAt = Date.now();
      }
    }
    deps.emit(`${contextLabel}: rework dispatched to @${reassignee.name} — ${targetReply.slice(0, 120)}`);
    return { ok: true, agentId: reassignee.id, reason: targetReply };
  } catch (err) {
    deps.emit(`${contextLabel}: rework dispatch to @${reassignee.name} FAILED (${err instanceof Error ? err.message : String(err)})`);
    return { ok: false, reason: err instanceof Error ? err.message : String(err) };
  }
}

/** A proposed automation, as the Orchestrator (or the endpoint) submits it. */
export interface AutomationProposal {
  name: string;
  schedule: string;
  agentId: string;
  channelId: string;
  target: string;
}

/** Words that mark a proposal as spending, publishing, or destructive. */
const CARVE_OUT_WORDS =
  /\b(spend|spending|pay|payment|purchase|buy|charge|publish|public|release|deploy|delete|destroy|remove|wipe|drop)\b/i;

/**
 * Validate a proposed automation the way POST /automations does (the
 * endpoint duplicates these rules in plain JS — keep them in sync).
 * Returns the refusal reason; `carveOut` marks a high-stakes proposal
 * (spending / publishing / releasing / deleting) — refused outright,
 * never auto-approved, never turned into an automation.
 */
export function validateAutomationProposal(
  input: AutomationProposal,
  agents: RunnerAgent[],
): { ok: true } | { ok: false; reason: string; carveOut: boolean } {
  const name = (input.name ?? '').trim();
  if (!name) return { ok: false, reason: 'an automation needs a name', carveOut: false };
  try {
    new Schedule(input.schedule ?? '');
  } catch {
    return { ok: false, reason: `invalid cron schedule: ${JSON.stringify(input.schedule)}`, carveOut: false };
  }
  if (!agents.some((a) => a.id === input.agentId)) {
    return { ok: false, reason: `unknown agent ${input.agentId}`, carveOut: false };
  }
  if (input.channelId !== 'conv-build-room') {
    return { ok: false, reason: 'automations run only in conv-build-room', carveOut: false };
  }
  const target = (input.target ?? '').trim();
  if (!target) return { ok: false, reason: 'an automation needs a target prompt', carveOut: false };
  if (target.length > 2000) {
    return { ok: false, reason: 'target prompt is too long (max 2000 chars)', carveOut: false };
  }
  if (CARVE_OUT_WORDS.test(`${name} ${target}`)) {
    return {
      ok: false,
      reason: 'refused: the proposal spends money, publishes publicly, releases, or deletes — automations may not do that; only a Reviewer-approved job stage may',
      carveOut: true,
    };
  }
  return { ok: true };
}

/** Build the CronJob for a validated proposal (throws when invalid). */
export function createAutomationFromProposal(input: AutomationProposal, agents: RunnerAgent[]): CronJob {
  const check = validateAutomationProposal(input, agents);
  if (!check.ok) throw new Error(`invalid automation proposal: ${check.reason}`);
  return createCronJob({
    name: input.name.trim(),
    schedule: input.schedule.trim(),
    type: 'prompt',
    target: input.target.trim(),
    agentId: input.agentId,
    channelId: input.channelId,
  });
}

/* ---------------------------------------------------------------------------
 * Command execution — allowlist + argv + timeout, no shell, ever
 * ------------------------------------------------------------------------- */

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  /** Captured stdout + stderr, truncated. Empty when blocked. */
  output: string;
  timedOut: boolean;
  /** True when the command was refused without spawning anything. */
  blocked: boolean;
  blockedReason: string | null;
}

export interface ExecuteOptions {
  /** Kill the command after this long (default 120s, matching the Python source). */
  timeoutMs?: number;
  /** Cap on captured output in characters (default 8000). */
  maxOutputChars?: number;
}

/**
 * Execute one allowlisted command in a job's working directory.
 *
 * The guard runs twice: `isCommandAllowed` (exact argv match against the
 * job's allowlist) and `spawn` with `shell: false`, so argv is passed
 * literally to the executable — a `;`, `|`, or `$()` in an argument is
 * data, never a second command. A refused command returns a blocked
 * result; nothing is spawned, nothing is faked as a run.
 */
export function executeAllowedCommand(
  job: ProductJob,
  argv: string[],
  options: ExecuteOptions = {},
): Promise<CommandResult> {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const maxChars = options.maxOutputChars ?? 8000;
  if (!isCommandAllowed(job, argv)) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      output: '',
      timedOut: false,
      blocked: true,
      blockedReason: `command ${JSON.stringify(argv)} is not on job "${job.name}"'s allowlist`,
    });
  }
  return new Promise((resolve) => {
    const cap = (s: string) => (s.length > maxChars ? s.slice(0, maxChars) + `\n…[output truncated at ${maxChars} chars]` : s);
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (result: CommandResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0], argv.slice(1), {
        cwd: job.workdir || process.cwd(),
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
      });
    } catch (err) {
      // spawn() throws synchronously for an invalid argv (e.g. empty command).
      finish({
        ok: false,
        exitCode: null,
        output: `spawn failed: ${err instanceof Error ? err.message : String(err)}`,
        timedOut: false,
        blocked: false,
        blockedReason: null,
      });
      return;
    }
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        exitCode: null,
        output: cap(stdout + stderr),
        timedOut: true,
        blocked: false,
        blockedReason: null,
      });
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => {
      stdout += d.toString('utf-8');
    });
    child.stderr?.on('data', (d: Buffer) => {
      stderr += d.toString('utf-8');
    });
    child.on('error', (err: Error) => {
      clearTimeout(timer);
      finish({
        ok: false,
        exitCode: null,
        output: cap(`${stdout}${stderr}`) || `spawn failed: ${err.message}`,
        timedOut: false,
        blocked: false,
        blockedReason: null,
      });
    });
    child.on('close', (code: number | null) => {
      clearTimeout(timer);
      finish({
        ok: code === 0,
        exitCode: code,
        output: cap(`${stdout}${stderr}`),
        timedOut: false,
        blocked: false,
        blockedReason: null,
      });
    });
  });
}

/* ---------------------------------------------------------------------------
 * processDue — one tick of the headless runner
 * ------------------------------------------------------------------------- */

/** Metadata processDue attaches to one dispatch for the in-flight ledger. */
export interface DispatchMeta {
  /** Idempotency key; generated when absent. Reused verbatim on resume. */
  idempotencyKey?: string;
  /** Ledger kind ('cron', 'trigger', 'mention', 'product', 'reviewer', ...). */
  kind?: string;
  refId?: string;
  /**
   * Record in the in-flight ledger so a killed runner's dispatch is
   * resumed by the next process (default true). Product stages and
   * Reviewer verdicts opt out: the stage run record / transient park
   * already requeues them, and a ledger resume could only post the
   * reply to the room without its caller context.
   */
  resumable?: boolean;
  /** Resume of an existing ledger entry (same key, attempts+1). */
  resumeEntry?: InFlightDispatch;
}

/**
 * The pre-dispatch checkpoint did not land, so the dispatch was REFUSED
 * before reaching the provider: dispatching uncheckpointed work is how
 * a kill loses it. Callers must not record this as a work failure — the
 * work never ran and stays due / dispatched for the next tick.
 */
export class CheckpointError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CheckpointError';
  }
}

export interface RunnerDeps {
  dispatchPrompt: (
    agent: RunnerAgent,
    prompt: string,
    channelId: string,
    meta?: DispatchMeta,
  ) => Promise<string>;
  executeCommand: (job: ProductJob, argv: string[]) => Promise<CommandResult>;
  log: (message: string) => void;
  /**
   * Unhandled rate-limit events the agent endpoint recorded (the runner
   * polls this on its own tick — never a tight loop). Empty when the
   * caller has none; the rescue runs on the tick that sees the event.
   */
  rateLimitEvents?: () => Promise<RateLimitEvent[]>;
  /** Mark events handled after a rescue attempt (success or exhausted). */
  acknowledgeRateLimitEvents?: (ids: string[]) => Promise<void>;
  /**
   * Pending suggestions from Playto (the founder's Chief of Staff) for
   * the Reviewer. Advisory only — a suggestion never approves, denies,
   * or changes anything on its own; the Reviewer may accept, reject, or
   * ignore each on its merits. Empty when the caller has none.
   */
  playtoSuggestions?: () => Promise<PlaytoSuggestion[]>;
  /** Mark suggestions delivered after they were included in a Reviewer dispatch. */
  acknowledgePlaytoSuggestions?: (keys: number[]) => Promise<void>;
  /**
   * Re-read the agent address book from disk — the Provider
   * Researcher's tools may have reassigned an agent in state.json while
   * this tick was running, and a resend must use the NEW assignment.
   */
  reloadAgents?: () => Promise<RunnerAgent[]>;
  /**
   * Called before executing a gated command stage (one with a live
   * approval), with the in-memory state. The live runner persists the
   * state here so a privileged helper the command invokes — the governed
   * push script — can verify the approval on disk instead of trusting
   * that it was approved. Only called for gated stages; a failure refuses
   * the stage (it retries on a later tick, approval unconsumed).
   */
  onBeforeCommand?: (state: RunnerState) => Promise<void>;
  /**
   * Called after every dispatch completes — and after each dispatch's
   * outcome is recorded — with the tick's in-progress state. The live
   * runner persists the state here (a checkpoint save), so a tick that
   * dies mid-way loses at most the single dispatch in flight: every
   * completed dispatch is already on disk. Without this the state was
   * saved only at tick end, so a killed tick lost all of its dispatches
   * and the next tick re-fired work that had already happened (stale
   * cron/job lastRunAt, lost run records — the Nov 28, 2026 lost-tick
   * problem). Optional; best-effort — a failure is logged and never
   * breaks the tick. The callback must not mutate the state.
   */
  onCheckpoint?: (state: RunnerState) => void | Promise<void>;
  /**
   * Called with each human-readable line processDue produces, as it is
   * produced. The live runner hands completed-job lines to the Slack
   * poster here, so a tick killed mid-flight (a restart) still posts
   * the work it already finished instead of losing it with the tick.
   * Optional; fire-and-forget — a failure must never break the tick.
   * The callback decides which lines are worth acting on; runner-lib
   * itself stays free of any notification logic (and of Node-only
   * imports, so the in-tab runner still bundles).
   */
  onJobUpdate?: (line: string) => void;
  /**
   * Minimum milliseconds between the END of one dispatch and the START
   * of the next on the SAME slot (default 0 — tests). The live runner
   * passes 900_000 (15 min — Nov 27, 2026 fleet slowdown, was 50_000):
   * the gap is the fleet's master throttle and applies PER SLOT across
   * ticks (see the module-level slot pool): with 1 slot open the fleet
   * runs at ~1 dispatch per 16 minutes whatever the tick interval or
   * the per-tick caps say, ~2 while a backlog has opened the second
   * slot. Waiting BETWEEN dispatches — outside any
   * dispatch's 330s budget — also keeps every dispatch's model call
   * inside its 330s (the original reason for the gap, observed live
   * Nov 26, 2026). The tick gets longer; the service skips ticks
   * while one is still running (see scripts/runner.ts).
   */
  minDispatchGapMs?: number;
  /**
   * Maximum product jobs started per tick. The effective cap is the
   * active dispatch-slot count (see assessDispatchSlots): 6 always
   * (Dec 4, 2026, Jesse: 6 slots, BASE = MAX = 6) — a value passed
   * here above the active slots is clamped in processDue, so jobs
   * started per tick never exceed slots open (default
   * DEFAULT_MAX_JOBS_PER_TICK = 1; was 1 under the Nov 27, 2026
   * fleet slowdown, 6 before that, briefly 3 on Nov 28, 2026 before
   * Jesse rejected 3 slots the same day, then back to 6 on Dec 4,
   * 2026). A tick that starts
   * every due product job takes hours — with ~160 active jobs the 30s tick interval is
   * skipped while one is in flight, so the Orchestrator (15-min) and
   * hourly crons miss their 1-minute windows and never fire (observed
   * live Nov 26, 2026: hourly last ran 17:00, Orchestrator 18:45).
   * Capping the product work per tick bounds the tick, so crons are
   * checked often and fire on schedule (via the catch-up due check in
   * lib/scheduler.ts). Due jobs that are not started stay due and
   * drain on later ticks — nothing is dropped. The cap counts jobs
   * started (a job that turns out to be blocked without dispatching
   * still counts: it is the conservative bound that keeps the tick
   * short). Parked / awaiting-approval jobs cost no dispatch and are
   * unaffected by the cap. The started jobs run concurrently — one per
   * dispatch slot (see MAX_DISPATCH_SLOTS) — so the cap is also the
   * concurrency of the product-job section.
   */
  maxJobsPerTick?: number;
  /**
   * Provider ids in the agent endpoint's registry (from providers.json
   * on the server). The stranded-agent sweep uses it to tell a live
   * provider from a dead one; without it the sweep only catches agents
   * with no provider at all. The live runner passes the registry ids;
   * the in-tab runner has none, so it sweeps the no-provider case only.
   */
  providerIds?: string[];
  /**
   * Needs inbox dir for the need router (routeNeeds, LLM-to-runtime
   * rewrite Dec 3 2026). Absent → the router is skipped this tick
   * (tests and the in-tab runner). Live runner:
   * '/opt/mem20/store/loop/needs'.
   */
  needsDir?: string;
  /** Patch dir the mechanical gate reads (default DEFAULT_PATCH_DIR). */
  patchDir?: string;
  /** Repo root patches apply against (default DEFAULT_REPO_ROOT; a job's workdir wins). */
  repoRoot?: string;
}

export interface ProcessDueResult {
  state: RunnerState;
  /** Human-readable lines of what this tick did, for the log. */
  fired: string[];
}

/**
 * Dispatch slots (Jesse, Dec 4, 2026 ~19:08 MST: "i want 20 slots" —
 * raised from 6; the fleet is down to 17 agents after the Dec 4 cull,
 * from 107, so the runner runs TWENTY dispatches at a time now;
 * previously 6, Jesse Dec 4, 2026, and before that 1 normally with a
 * 2nd under backlog, Jesse Nov 28, 2026, when the fleet was 107 and 3
 * slots would have tripled call volume). Each slot carries its own
 * inter-dispatch gap (see RunnerDeps.minDispatchGapMs), so the
 * per-slot rate-limit protection is unchanged. The pool lives at
 * module scope so the gap survives across ticks in the long-lived
 * runner (a restart resets it; the first dispatches after a restart
 * are immediate). Ticks never overlap (tick guard in
 * scripts/runner.ts), so the pool only ever arbitrates within one
 * tick — no cross-tick locking, and no slot is ever held across a
 * tick boundary: a dispatch holds its slot for its whole call and
 * frees it in `finally`, so a failed, timed-out, or killed run never
 * leaks its slot.
 */
/** Dispatch slots in normal operation (Jesse, Dec 4, 2026: 20). */
export const BASE_DISPATCH_SLOTS = 20;
/** Dreamwork jobs (built from the dreamer's own inventions) dispatch
 * before any other product job — Jesse, Dec 3, 2026: dreamz first in
 * line. The driver's front-insert does not hold (the runner's
 * checkpoint re-persists jobs in dispatch order), so the product loop
 * itself takes dreamwork jobs first. Twin of the same constant in
 * scripts/loop-driver.ts. */
export const DREAMWORK_JOB_PREFIX = 'job-dreamwork-';
/** Absolute ceiling of the slot pool — 20 slots (Jesse, Dec 4, 2026). */
export const MAX_DISPATCH_SLOTS = 20;
/**
 * Heavy-hours threshold: this many product jobs due at tick start
 * opens the second slot (see assessDispatchSlots).
 */
export const HEAVY_BACKLOG_JOBS = 2;

interface DispatchSlot {
  busy: boolean;
  /** Epoch ms the slot's last dispatch ended (0 = never used). */
  lastEndedAtMs: number;
}

const dispatchSlots: DispatchSlot[] = Array.from({ length: MAX_DISPATCH_SLOTS }, () => ({
  busy: false,
  lastEndedAtMs: 0,
}));

/** Slots the pool may hand out this tick — 6 (Jesse, Dec 4, 2026). */
let activeDispatchSlots = BASE_DISPATCH_SLOTS;

/** How many dispatch slots are open right now (6). */
export function getActiveDispatchSlots(): number {
  return activeDispatchSlots;
}

/**
 * Product jobs that need a dispatch right now: due, with a stage to
 * run, and no run currently dispatched. This is the same gating the
 * product-job section applies (see processDue), so the count is the
 * work one slot cannot take this tick — parked jobs behind a pending
 * or denied approval count too, because the section counts them
 * against its per-tick cap as well.
 */
export function countDueProductJobs(state: RunnerState, now: Date): number {
  let due = 0;
  for (const job of state.jobs) {
    if (!isJobDue(job, now)) continue;
    if (job.runs.some((r) => r.status === 'dispatched')) continue;
    if (!currentStage(job)) continue;
    due += 1;
  }
  return due;
}

/**
 * Heavy hours are a backlog, not a clock: at tick start, if at least
 * HEAVY_BACKLOG_JOBS product jobs are due, the pool opens to
 * MAX_DISPATCH_SLOTS; otherwise it sits at BASE_DISPATCH_SLOTS. Dec 4,
 * 2026 (Jesse: 6 slots): BASE = MAX = 6, so the pool is always 6 and
 * the assessment is a no-op — kept so a future BASE/MAX change
 * re-enables the open/close behaviour without touching this code.
 * Pure (reads state only); processDue applies the result.
 */
export function assessDispatchSlots(state: RunnerState, now: Date): number {
  return countDueProductJobs(state, now) >= HEAVY_BACKLOG_JOBS ? MAX_DISPATCH_SLOTS : BASE_DISPATCH_SLOTS;
}

/** Waiters parked until a slot is released. */
let slotWaiters: Array<() => void> = [];

/**
 * Take a dispatch slot, waiting for one to be free and for its gap to
 * expire. Prefers a slot whose gap already expired (immediate start);
 * otherwise waits for the earliest gap to expire, then re-checks (another
 * acquirer may have taken it meanwhile). When every slot is busy, parks
 * until a release wakes it. The check-and-claim in each loop pass runs
 * synchronously, so no wakeup is ever missed.
 */
async function acquireDispatchSlot(
  minGapMs: number,
  log: (message: string) => void,
  agentName: string,
): Promise<number> {
  for (;;) {
    const now = Date.now();
    let bestWait = Number.POSITIVE_INFINITY;
    // Only the open slots arbitrate — a closed second slot is never
    // handed out, however stale its gap is.
    for (let i = 0; i < activeDispatchSlots; i++) {
      const slot = dispatchSlots[i];
      if (slot.busy) continue;
      const wait = minGapMs > 0 ? minGapMs - (now - slot.lastEndedAtMs) : 0;
      if (wait <= 0) {
        slot.busy = true;
        return i;
      }
      if (wait < bestWait) bestWait = wait;
    }
    if (bestWait !== Number.POSITIVE_INFINITY) {
      // A slot is free but still inside its gap — wait for the earliest
      // gap to expire, then re-check.
      log(`spacing: waiting ${Math.ceil(bestWait / 1000)}s for a dispatch slot before dispatch to ${agentName}`);
      await new Promise((resolve) => setTimeout(resolve, bestWait));
      continue;
    }
    // Every open slot is busy — wait until one is released.
    log(`spacing: all ${activeDispatchSlots} dispatch slots busy, waiting for one before dispatch to ${agentName}`);
    await new Promise<void>((resolve) => {
      slotWaiters.push(resolve);
    });
  }
}

/** Free a slot, stamping the end of its dispatch for the next gap. */
function releaseDispatchSlot(index: number): void {
  const slot = dispatchSlots[index];
  slot.busy = false;
  slot.lastEndedAtMs = Date.now();
  const waiters = slotWaiters;
  slotWaiters = [];
  for (const resolve of waiters) resolve();
}

/** Reset the cross-tick dispatch throttle (tests only). */
export function resetDispatchThrottle(): void {
  for (const slot of dispatchSlots) {
    slot.busy = false;
    slot.lastEndedAtMs = 0;
  }
  activeDispatchSlots = BASE_DISPATCH_SLOTS;
  const waiters = slotWaiters;
  slotWaiters = [];
  for (const resolve of waiters) resolve();
}

/**
 * Rescue backoff: when a rescue dispatch itself hits a rate limit (402/429),
 * the next rescue for that provider waits at least this long, doubling on
 * each consecutive failure up to the cap. Without it the loop spins — a
 * rescue dispatch every ~50s, each 402ing and recording a new event, which
 * re-triggers the loop. The rescue is NOT disabled: a genuine rate limit
 * still wakes the Researcher, just no more often than the backoff allows.
 */
export const RESCUE_BACKOFF_BASE_MS = 30 * 60 * 1000; // 30 minutes
export const RESCUE_BACKOFF_MAX_MS = 4 * 60 * 60 * 1000; // 4 hours
export const RESCUE_BACKOFF_MAX_FAILURES = 8; // cap on consecutive failures tracked

/** Delay before the next rescue attempt for a provider, doubling per failure. */
export function rescueBackoffDelayMs(consecutiveFailures: number): number {
  const exp = Math.max(0, Math.min(consecutiveFailures - 1, 10));
  return Math.min(RESCUE_BACKOFF_BASE_MS * 2 ** exp, RESCUE_BACKOFF_MAX_MS);
}

/**
 * Stranded-agent sweep — the gap rescue never covered. Rescue only
 * reacts to rate-limit events, and an agent with no provider (or a
 * provider the registry does not know) never makes a call on its own
 * provider, so it never 429s and never triggers a rescue: it fails
 * silently, forever. Observed Nov 27, 2026: 9 agents had no provider
 * at all. This sweep catches agents that cannot run, not just agents
 * that fail loudly. It runs once per tick (bounded by the cooldown in
 * `strandedSweeps`), and hands the stranded list to the Provider
 * Researcher, who reassigns each one with reassign_agent.
 */
/** Stranded-agent sweep: at most 3 agents per sweep dispatch (one
 * dispatch per tick at most, however many agents it names — the cap
 * counts agents, not dispatches, so it does not throttle the fleet
 * and is left alone by the Nov 27 slowdown). */
export const MAX_STRANDED_PER_TICK = 3; // agents per sweep dispatch
export const STRANDED_SWEEP_COOLDOWN_MS = 24 * 60 * 60 * 1000; // 24h per agent

/** Parked-job triage recovery: at most 1 recovery attempt per tick
 * (was 2 — Nov 27, 2026 fleet slowdown). */
export const MAX_TRIAGE_RECOVERIES_PER_TICK = 1;
/** Parked-job triage recovery: at most once per job per cooldown. */
export const TRIAGE_RECOVERY_COOLDOWN_MS = 6 * 60 * 60 * 1000; // 6h

/**
 * Agents that cannot run: no provider set, or a provider id the
 * registry does not know (a dead provider). Without `providerIds` the
 * sweep only catches the no-provider case.
 */
export function findStrandedAgents(
  state: RunnerState,
  providerIds?: Set<string>,
): RunnerAgent[] {
  return state.agents.filter((a) => {
    const p = (a.provider ?? '').trim();
    if (!p) return true;
    if (providerIds && !providerIds.has(p)) return true;
    return false;
  });
}

/**
 * Maximum rate-limit rescues attempted per tick (default when the caller
 * does not pass one — processDue always uses this). The rescue section
 * runs before the product jobs in a tick, and the events file had grown
 * to 155 unhandled events (mostly stale freeai/ovh ones) — processing
 * them all, newest-last, with a 50s gap per dispatch, blocked the tick
 * for hours and the recent Kilo 429s at the end of the file were never
 * reached. Capped and newest-first, the urgent recent events are
 * handled promptly and the stale ones are skipped cheaply (see below).
 * Nov 27, 2026 fleet slowdown: 5 → 2. Each attempt is a Researcher
 * wake plus a resend, so this bounds rescue dispatches per tick.
 */
export const MAX_RESCUE_EVENTS_PER_TICK = 2;

/** Default product jobs started per tick (see RunnerDeps.maxJobsPerTick).
 * The normal default is 1 — the 1-slot pace Jesse ordered Nov 28, 2026
 * (3 slots were rejected the same day: they would triple call volume).
 * The effective cap each tick is the active slot count (1 normally, 2
 * while a backlog is due), so a caller-passed cap above the active
 * slots is clamped in processDue. Due jobs stay due and drain on later
 * ticks; nothing is dropped. */
export const DEFAULT_MAX_JOBS_PER_TICK = 1;

/**
 * Cron jobs: at most 2 prompt-cron dispatches per tick (was uncapped —
 * Nov 27, 2026 fleet slowdown). Crons are ~94% of all dispatches
 * (49 hourly crons); without a cap one catch-up tick fires the whole
 * hourly batch at once. Due crons stay due (catch-up) and drain on
 * later ticks — the most-frequent-first sort still puts the
 * Orchestrator ahead of the hourly batch, so it gets one of the two
 * slots whenever it is due. Refused/skipped crons (command type, no
 * agent) do not count against the cap.
 */
export const MAX_CRONS_PER_TICK = 2;

/**
 * Crons currently dispatching, across overlapping ticks (Dec 17, 2026
 * opportunity-hound storm): ticks start every 30s whether the previous
 * tick finished or not, and a cron's lastRunAt only reaches disk at the
 * checkpoint AFTER its dispatch — so while one hunt ran for minutes,
 * every new tick saw the cron still due and dispatched it again (4+
 * identical hunts sharing one rate-limited provider queue). A cron in
 * this set is skipped by later ticks until its dispatch settles.
 */
const cronsInFlight = new Set<string>();
export function cronInFlight(id: string): boolean {
  return cronsInFlight.has(id);
}

/**
 * In-flight ledger keys this process is dispatching right now, and keys
 * it already settled. Ticks overlap: a later tick loading state from
 * disk can see a ledger entry whose dispatch is still running in an
 * earlier tick (active), or whose outcome was recorded but whose entry
 * removal has not checkpointed yet (settled). Neither is an orphan —
 * only an entry in neither set belongs to a dead process and resumes.
 * The settled set is bounded FIFO; keys are unique per logical dispatch.
 */
const activeDispatchKeys = new Set<string>();
const settledDispatchKeys = new Set<string>();
const MAX_SETTLED_KEYS = 2000;
function settleDispatchKey(key: string): void {
  settledDispatchKeys.add(key);
  if (settledDispatchKeys.size > MAX_SETTLED_KEYS) {
    const oldest = settledDispatchKeys.values().next().value;
    if (oldest !== undefined) settledDispatchKeys.delete(oldest);
  }
}
/** Cap on resumes of one ledger entry before it is parked visibly. */
export const MAX_DISPATCH_ATTEMPTS = 5;

/**
 * Orchestrator mention fan-out: at most 2 mentioned agents assigned
 * per Orchestrator run per tick (was up to 8 — Nov 27, 2026 fleet
 * slowdown). Each mention costs up to 3 gated dispatches (Prompt
 * Engineer + Reviewer + target); an 8-mention run would otherwise
 * hold the tick for hours at the 15-minute dispatch gap. The
 * unassigned mentions stay in the Orchestrator's recorded reply in
 * the room, so the next Orchestrator run can pick them up — nothing
 * is dropped.
 */
export const MAX_ORCHESTRATOR_MENTIONS_PER_TICK = 2;

/** Agents whose @mentions in a cron reply assign work (Jesse, Dec 3
 * 2026 — the assigning agents: the five domain supervisors and the
 * zcorps-orchestrator for the creative domain). The Orchestrator was
 * removed here by the LLM-to-runtime rewrite (Dec 3, 2026): its 15-min
 * cron no longer dispatches, so it has no reply to fan out — the need
 * router does its work now. Before this, the mention fan-out was
 * hardcoded to the Orchestrator alone, so a supervisor's assignment
 * was never parsed — the supervisor layer was unwired. The per-tick
 * mention cap applies per assigning agent (each has its own cron job). */
export const ASSIGNING_AGENT_IDS: ReadonlySet<string> = new Set([
  'agent-supervisor-build',
  'agent-supervisor-quality',
  'agent-supervisor-language',
  'agent-supervisor-growth',
  'agent-supervisor-platform',
  'agent-zcorps-orchestrator',
]);

/** Channel-message kind for an assigning agent's cron reply. */
export function assigningAgentKind(agentId: string): 'orchestrator' | 'supervisor' | 'cron' {
  if (agentId === 'agent-orchestrator') return 'orchestrator';
  if (ASSIGNING_AGENT_IDS.has(agentId)) return 'supervisor';
  return 'cron';
}

/** True when an error is a rate-limit failure (402/429 / FREE_LIMIT). */
export function isRateLimitError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err);
  return /402|429|rate|limit|FREE_LIMIT/i.test(msg);
}

/**
 * One tick: find due triggers, cron jobs, and product-job stages, and act
 * on them. This is the headless twin of the in-tab tick in
 * `store/useAutonomy.ts` — same `tick()` primitive, same governance gate,
 * same stage lifecycle — with two transport differences: prompt stages go
 * to agent endpoints over HTTP, and command stages actually execute (the
 * tab can only note that it cannot).
 *
 * A failure in one item is recorded on that item and logged; it never
 * aborts the rest of the tick.
 */
/**
 * Which half of the tick to run. Two loops (Jesse, Dec 4 2026: "Make 2
 * ticks one for supervisors and crons and 1 for jobs"): the coordination
 * loop runs the need router, crons, rescue, recovery and sweep, and the
 * product loop runs only the product jobs — each on its own 30s interval,
 * never waiting behind the other. Omitted runs both halves in order (the
 * old single-tick behaviour, kept for tests and the in-tab runner).
 */
export type TickHalf = 'coordination' | 'product';

export async function processDue(
  input: RunnerState,
  now: Date,
  deps: RunnerDeps,
  opts: { only?: TickHalf } = {},
): Promise<ProcessDueResult> {
  const only = opts.only;
  const state: RunnerState = structuredClone(input);
  const nowMs = now.getTime();
  const fired: string[] = [];
  /**
   * Record a tick line and hand it to the poster's callback as it is
   * produced. The callback (live runner: Slack) decides which lines
   * are worth acting on. Posting as work completes — rather than
   * batching at the end of the tick — means a tick killed mid-flight
   * by a restart still reports the work it already finished.
   */
  const emit = (line: string): void => {
    fired.push(line);
    try {
      deps.onJobUpdate?.(line);
    } catch {
      // A poster failure never breaks the tick.
    }
  };
  /**
   * Checkpoint: hand the tick's in-progress state to the caller (the
   * live runner saves it to disk) so a tick killed mid-way loses at
   * most the dispatch in flight. Best-effort by design — a checkpoint
   * failure is logged and never breaks the tick; the tick-end save in
   * the runner is still the final backstop.
   */
  const checkpoint = async (): Promise<void> => {
    if (!deps.onCheckpoint) return;
    try {
      await deps.onCheckpoint(state);
    } catch (err) {
      deps.log(`checkpoint save FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  /**
   * Pre-dispatch checkpoint (lossless-work bylaw, Dec 17, 2026): the
   * in-flight ledger entry — and every state change that led to this
   * dispatch (cron/trigger lastRunAt, the 'dispatched' stage run) — must
   * be ON DISK before the provider is called, or a kill mid-dispatch
   * loses the work with no record it ever started. Unlike the
   * best-effort outcome checkpoint, a failure here REFUSES the dispatch
   * (CheckpointError): uncheckpointed work is never sent.
   */
  const checkpointStrict = async (): Promise<void> => {
    if (!deps.onCheckpoint) return;
    try {
      await deps.onCheckpoint(state);
    } catch (err) {
      throw new CheckpointError(
        `pre-dispatch checkpoint failed, dispatch refused before provider call: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  };
  const agentById = new Map(state.agents.map((a) => [a.id, a]));

  // Heavy hours are a backlog, not a clock: assess the due product
  // work at tick start and open the second slot only while at least
  // HEAVY_BACKLOG_JOBS jobs are due (Jesse, Nov 28, 2026 — 1 slot,
  // second only under backlog). The pool closes back to 1 as soon as
  // the backlog drains below the threshold, so steady-state call
  // volume stays at the 1-slot level. Set before the first dispatch.
  // Ticks overlap now (Jesse, Dec 4 2026), so a slot CAN be busy at a
  // tick boundary — shrinking the pool only ever withholds idle slots
  // (acquireDispatchSlot hands out non-busy ones), never strands a
  // running dispatch.
  const dueProductJobs = countDueProductJobs(state, now);
  const nextSlots = assessDispatchSlots(state, now);
  if (nextSlots !== activeDispatchSlots) {
    activeDispatchSlots = nextSlots;
    if (nextSlots > BASE_DISPATCH_SLOTS) {
      deps.log(`heavy backlog: ${dueProductJobs} product jobs due — opening to ${nextSlots} dispatch slots for this tick`);
    } else {
      deps.log(`backlog drained: ${dueProductJobs} product job(s) due — back to ${nextSlots} dispatch slot(s)`);
    }
  }

  // Coordination half (Loop A) — skipped by the product loop.
  if (only !== 'product') {
  // Need router (LLM-to-runtime rewrite, Dec 3 2026): the Orchestrator's
  // 15-min room-read is replaced by deterministic routing from state.
  // Runs once per tick, before the product loop; writes at most one need
  // file (the loop driver seeds its dream, step 3f — unchanged) and
  // creates at most one need-based job. Skipped when no needsDir is
  // configured (tests and the in-tab runner). A router failure never
  // breaks the tick — needs are skipped, nothing is dropped.
  if (deps.needsDir) {
    try {
      const report = routeNeeds(state, deps.needsDir, nowMs, {
        providerIds: deps.providerIds ? new Set(deps.providerIds) : undefined,
        log: deps.log,
      });
      for (const line of report.lines) emit(line);
    } catch (err) {
      emit(`need-router FAILED (${err instanceof Error ? err.message : String(err)}) — needs skipped this tick, nothing dropped`);
    }
  }
  } // end coordination half (need router)

  // Slot-spaced dispatch: every prompt in this tick goes through here,
  // so the wait between dispatches happens OUTSIDE any dispatch's 330s
  // budget (see RunnerDeps.minDispatchGapMs). A dispatch holds one of
  // the open slots for its whole call (module-level pool, Nov 28, 2026
  // — Jesse: 1 slot, second only under backlog): the gap is PER SLOT
  // across ticks, so a tick that starts right after the previous one
  // still waits the full gap before reusing a slot — but a dispatch on
  // a free slot starts immediately, so up to 2 dispatches run
  // concurrently while a backlog is due. The gap — not the tick
  // interval or the per-tick caps — still sets the fleet's dispatch
  // rate, ~1 per gap normally, ~2 under backlog. The slot is freed in
  // `finally`, so a failed, timed-out, or killed dispatch never leaks
  // its slot, and the run that hit the limit is recorded as failed by
  // the caller. The end-time stamp is written on every release but
  // only matters when a gap is configured (gap-0 callers — tests, the
  // in-tab runner — never wait on it).
  const minGapMs = deps.minDispatchGapMs ?? 0;
  const dispatch = async (
    agent: RunnerAgent,
    prompt: string,
    channelId: string,
    meta: DispatchMeta = {},
  ): Promise<string> => {
    const slot = await acquireDispatchSlot(minGapMs, deps.log, agent.name);
    // Context composition (teamz #30): a Build Room dispatch carries
    // the room's recent messages in its prompt — retrieval from state
    // the runner already holds, not a re-read the agent pays for.
    // A resume replays the exact prompt that was checkpointed, room
    // context included, under the same idempotency key.
    const sentPrompt = meta.resumeEntry
      ? meta.resumeEntry.prompt
      : withRoomContext(prompt, channelId, state.channelMessages);
    const key = meta.resumeEntry?.key ?? meta.idempotencyKey ?? uid('dispatch');
    const resumable = meta.resumable !== false;
    if (resumable) {
      const entry: InFlightDispatch = meta.resumeEntry
        ? { ...meta.resumeEntry, attempts: meta.resumeEntry.attempts + 1, startedAt: Date.now() }
        : {
            key,
            kind: meta.kind ?? 'dispatch',
            ...(meta.refId ? { refId: meta.refId } : {}),
            agentId: agent.id,
            channelId,
            prompt: sentPrompt,
            startedAt: Date.now(),
            attempts: 1,
          };
      state.inFlightDispatches = [
        ...(state.inFlightDispatches ?? []).filter((e) => e.key !== key),
        entry,
      ];
    }
    activeDispatchKeys.add(key);
    try {
      // Checkpoint BEFORE the provider call, strictly: the ledger entry
      // and the state changes behind this dispatch must survive a kill
      // during the call. A failed checkpoint refuses the dispatch.
      await checkpointStrict();
      return await deps.dispatchPrompt(agent, sentPrompt, channelId, { ...meta, idempotencyKey: key });
    } finally {
      activeDispatchKeys.delete(key);
      settleDispatchKey(key);
      if (resumable) {
        // Remove the ledger entry in memory only. The removal reaches
        // disk at the caller's outcome checkpoint, together with the
        // outcome record — checkpointing the removal here, before the
        // caller records the reply, would lose a completed dispatch
        // killed in between. If that checkpoint never lands, the entry
        // resumes under the same idempotency key and the endpoint
        // returns its stored reply instead of re-running side effects.
        state.inFlightDispatches = (state.inFlightDispatches ?? []).filter((e) => e.key !== key);
      }
      releaseDispatchSlot(slot);
    }
  };

  // Resume orphaned ledger entries (lossless-work bylaw, Dec 17, 2026):
  // entries this process neither dispatched nor settled belong to a
  // process that died mid-dispatch. Re-dispatch each under its original
  // idempotency key with attempts+1 and record the reply in its
  // channel, so the work completes instead of vanishing. Runs before
  // new work in both tick halves; the active-key claim (synchronous,
  // before any await) stops overlapping ticks resuming the same entry.
  {
    const orphans = (state.inFlightDispatches ?? []).filter(
      (e) => !activeDispatchKeys.has(e.key) && !settledDispatchKeys.has(e.key),
    );
    for (const entry of orphans) {
      if (activeDispatchKeys.has(entry.key) || settledDispatchKeys.has(entry.key)) continue;
      const agent = agentById.get(entry.agentId);
      if (!agent || entry.attempts >= MAX_DISPATCH_ATTEMPTS) {
        const reason = !agent
          ? `agent ${entry.agentId} no longer exists`
          : `attempt cap (${MAX_DISPATCH_ATTEMPTS}) reached after repeated interruptions`;
        state.inFlightDispatches = (state.inFlightDispatches ?? []).filter((e) => e.key !== entry.key);
        settleDispatchKey(entry.key);
        recordChannelMessage(state, {
          channelId: entry.channelId,
          agentId: entry.agentId,
          agentName: agent?.name ?? entry.agentId,
          kind: 'gate',
          text: `Interrupted ${entry.kind} dispatch could not resume: ${reason}. Original prompt: ${entry.prompt.slice(0, 500)}`,
        });
        emit(`resume ${entry.kind} dispatch ${entry.key}: PARKED — ${reason}`);
        await checkpoint();
        continue;
      }
      emit(
        `resume ${entry.kind} dispatch ${entry.key} → ${agent.name}: attempt ${entry.attempts + 1} (previous runner died mid-dispatch)`,
      );
      try {
        const reply = await dispatch(agent, entry.prompt, entry.channelId, {
          kind: entry.kind,
          refId: entry.refId,
          resumeEntry: entry,
        });
        recordChannelMessage(state, {
          channelId: entry.channelId,
          agentId: agent.id,
          agentName: agent.name,
          kind: 'resend',
          text: reply,
        });
        if (entry.kind === 'cron' && entry.refId) {
          state.cronJobs = state.cronJobs.map((j) =>
            j.id === entry.refId
              ? recordCronRun(j, { ts: Date.now(), ok: true, detail: `resumed after interruption: ${reply.slice(0, 160)}` })
              : j,
          );
        }
        emit(`resume ${entry.kind} dispatch ${entry.key}: ok — ${reply.slice(0, 120)}`);
      } catch (err) {
        if (err instanceof CheckpointError) {
          // Never reached the provider: the entry stays for a later
          // tick (dispatch() removed it in memory; put it back).
          state.inFlightDispatches = [
            ...(state.inFlightDispatches ?? []).filter((e) => e.key !== entry.key),
            entry,
          ];
          settledDispatchKeys.delete(entry.key);
          emit(`resume ${entry.kind} dispatch ${entry.key}: checkpoint failed, kept for next tick`);
        } else {
          recordChannelMessage(state, {
            channelId: entry.channelId,
            agentId: agent.id,
            agentName: agent.name,
            kind: 'gate',
            text: `Resumed ${entry.kind} dispatch FAILED: ${err instanceof Error ? err.message : String(err)}. Original prompt: ${entry.prompt.slice(0, 500)}`,
          });
          emit(`resume ${entry.kind} dispatch ${entry.key}: FAILED ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      await checkpoint();
    }
  }

  // Playto suggestions (advisory only): pending suggestions from the
  // founder's Chief of Staff ride along on Reviewer dispatches, framed
  // as suggestions — never instructions, never a decision. Fetched once
  // per tick; marked delivered only after a Reviewer dispatch actually
  // carried them. A failed Reviewer dispatch leaves them pending, and
  // the surrounding flow proceeds exactly as if there were none.
  let pendingSuggestions: PlaytoSuggestion[] | null = null;
  const getPendingSuggestions = async (): Promise<PlaytoSuggestion[]> => {
    if (pendingSuggestions !== null) return pendingSuggestions;
    try {
      pendingSuggestions = deps.playtoSuggestions
        ? (await deps.playtoSuggestions()).filter((s) => s.status === 'pending')
        : [];
    } catch {
      pendingSuggestions = [];
    }
    return pendingSuggestions;
  };
  const dispatchToReviewer = async (
    reviewer: RunnerAgent,
    prompt: string,
    channelId: string,
  ): Promise<string> => {
    const pending = await getPendingSuggestions();
    const fullPrompt =
      pending.length > 0 ? `${prompt}\n\n${formatPlaytoSuggestions(pending)}` : prompt;
    const reply = await dispatch(reviewer, fullPrompt, channelId, { kind: 'reviewer', resumable: false });
    if (pending.length > 0 && deps.acknowledgePlaytoSuggestions) {
      try {
        await deps.acknowledgePlaytoSuggestions(pending.map((s) => s.ts));
        pendingSuggestions = [];
      } catch {
        // Best-effort: stays pending and will be re-included next time.
      }
    }
    return reply;
  };

  // Coordination half (Loop A) — crons, rescue, recovery, sweep.
  if (only !== 'product') {
  const { dueJobs: dueJobsUnsorted, dueTriggers } = schedulerTick(now, state.cronJobs, state.triggers);
  // Due crons fire most-frequent-first: the Orchestrator (every 15 min)
  // is the coordinator for everything else, so it must not wait behind
  // a whole hour of hourly crons when a catch-up tick makes them all due
  // at once. Ties keep their state order (stable sort). Uncomputable
  // intervals go last rather than breaking the tick.
  const dueJobs = [...dueJobsUnsorted].sort((a, b) => {
    const ia = cronIntervalMinutes(a.schedule, now);
    const ib = cronIntervalMinutes(b.schedule, now);
    if (ia === null && ib === null) return 0;
    if (ia === null) return 1;
    if (ib === null) return -1;
    return ia - ib;
  });

  for (const trigger of dueTriggers) {
    const agent = agentById.get(trigger.agentId);
    state.triggers = state.triggers.map((t) =>
      t.id === trigger.id ? { ...t, lastRunAt: nowMs } : t,
    );
    if (!agent) {
      emit(`trigger ${trigger.id}: unknown agent ${trigger.agentId}, skipped`);
      continue;
    }
    try {
      const reply = await dispatch(agent, trigger.prompt, trigger.channelId, { kind: 'trigger', refId: trigger.id });
      emit(`trigger → ${agent.name} in ${trigger.channelId}: ${reply.slice(0, 120)}`);
    } catch (err) {
      if (err instanceof CheckpointError) {
        // Never reached the provider: restore lastRunAt so the trigger
        // stays due instead of burning its slot on a disk failure.
        state.triggers = state.triggers.map((t) =>
          t.id === trigger.id ? { ...t, lastRunAt: trigger.lastRunAt } : t,
        );
        emit(`trigger → ${agent.name}: REFUSED (checkpoint failed) — stays due`);
      } else {
        emit(`trigger → ${agent.name}: FAILED ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    // The trigger's lastRunAt is already on disk (checkpoint in
    // `dispatch`); this saves the outcome line with it.
    await checkpoint();
  }

  // Per-tick cron cap (Nov 27, 2026 fleet slowdown — MAX_CRONS_PER_TICK):
  // a catch-up tick can make dozens of hourly crons due at once, and
  // without a cap it fires the whole batch. Only prompt crons that
  // would actually dispatch count, and only those stop the loop — a
  // refused or skipped cron is still marked and never blocks the tick.
  // Crons past the cap are NOT marked run, so they stay due (catch-up)
  // and drain on later ticks; nothing is dropped.
  let cronsDispatched = 0;
  for (const cron of dueJobs) {
    // The Orchestrator 15-min cron is RETIRED from the dispatch path
    // (LLM-to-runtime rewrite, Dec 3 2026): the need router (routeNeeds,
    // run at the top of this tick) does its work now. The cron entry
    // stays for one week in log-only mode — it is marked run and
    // recorded, never dispatched — and it posts NOTHING to the room: the
    // retirement is recorded in the cron run history and the runner log
    // only. (It used to post a "cron retired" gate message to the room
    // on every firing; the agents complained, Dec 4 2026, and the room
    // post was removed.) The entry can be deleted once the router has
    // proven itself. It does not count against the per-tick cron cap:
    // it dispatches nothing.
    if (cron.agentId === 'agent-orchestrator') {
      const retired = recordCronRun(
        { ...cron, lastRunAt: nowMs },
        { ts: nowMs, ok: true, detail: 'retired: needs routed by the need router (routeNeeds), no Orchestrator dispatch' },
      );
      state.cronJobs = state.cronJobs.map((j) => (j.id === cron.id ? retired : j));
      emit(`cron ${cron.name}: retired — needs routed by the need router, no Orchestrator dispatch`);
      continue;
    }
    const cronAgent = cron.agentId ? agentById.get(cron.agentId) : undefined;
    const wouldDispatch = cron.type !== 'command' && cronAgent && cron.channelId;
    if (wouldDispatch && cronsInFlight.has(cron.id)) {
      emit(`cron ${cron.name}: already dispatching in an overlapping tick — skipped`);
      continue;
    }
    if (wouldDispatch && cronsDispatched >= MAX_CRONS_PER_TICK) break;
    state.cronJobs = state.cronJobs.map((j) =>
      j.id === cron.id ? { ...j, lastRunAt: nowMs } : j,
    );
    if (cron.type === 'command') {
      // Cron jobs carry no allowlist, so there is no safe way to run them.
      // Refuse honestly; a command belongs in a product-job stage.
      const updated = recordCronRun(
        { ...cron, lastRunAt: nowMs },
        { ts: nowMs, ok: false, detail: 'command cron jobs are refused: no per-job allowlist — use a product-job command stage' },
      );
      state.cronJobs = state.cronJobs.map((j) => (j.id === cron.id ? updated : j));
      emit(`cron ${cron.name}: command refused (no allowlist)`);
      continue;
    }
    const agent = cron.agentId ? agentById.get(cron.agentId) : undefined;
    if (!agent || !cron.channelId) {
      const updated = recordCronRun(
        { ...cron, lastRunAt: nowMs },
        { ts: nowMs, ok: false, detail: 'no agent/channel for this prompt job' },
      );
      state.cronJobs = state.cronJobs.map((j) => (j.id === cron.id ? updated : j));
      emit(`cron ${cron.name}: no agent/channel, skipped`);
      continue;
    }
    cronsInFlight.add(cron.id);
    try {
      cronsDispatched += 1;
      const reply = await dispatch(agent, cron.target, cron.channelId, { kind: 'cron', refId: cron.id });
      const updated = recordCronRun(
        { ...cron, lastRunAt: nowMs },
        { ts: nowMs, ok: true, detail: reply.slice(0, 200) },
      );
      state.cronJobs = state.cronJobs.map((j) => (j.id === cron.id ? updated : j));
      recordChannelMessage(state, {
        channelId: cron.channelId,
        agentId: agent.id,
        agentName: agent.name,
        kind: assigningAgentKind(cron.agentId ?? ''),
        text: reply,
      });
      emit(`cron ${cron.name} → ${agent.name}: ${reply.slice(0, 120)}`);
      // Assigning-agent mention flow: the Orchestrator and the domain
      // supervisors assign work by @mentioning agents in their reply.
      // Dispatch each mentioned agent once, one level only (max 8) —
      // the same bounds as the UI's mention flow (depth 4, max 8
      // replies) in runner form.
      //
      // No assignment reaches the room without passing the gates:
      // the brief compiler validates the draft, the mechanical gate
      // checks it, and the Reviewer judges it only when it is gated —
      // and only then does it go out. A denial sends the item to the
      // denial router with the reason; a fixed item goes back through
      // the gates once. A second denial (or any gate failure) means the
      // assignment is NOT sent — it is logged and recorded as a 'gate'
      // message, never silently dropped and never sent unreviewed.
      if (cron.agentId !== undefined && ASSIGNING_AGENT_IDS.has(cron.agentId)) {
        const mentioned = resolveMentionedAgents(reply, state.agents, agent.id);
        // Mention fan-out cap (Nov 27, 2026 fleet slowdown —
        // MAX_ORCHESTRATOR_MENTIONS_PER_TICK): each mention costs up
        // to 3 gated dispatches, so an 8-mention run would hold the
        // tick for hours at the 15-minute dispatch gap. Mentions past
        // the cap are NOT assigned this tick and NOT dropped — the
        // assigning agent's reply is already recorded in the room, so
        // the next run can pick them up.
        let mentionsHandled = 0;
        for (const target of mentioned) {
          if (mentionsHandled >= MAX_ORCHESTRATOR_MENTIONS_PER_TICK) {
            emit(
              `${agent.name}: @${target.name} not assigned this tick — mention cap (${MAX_ORCHESTRATOR_MENTIONS_PER_TICK}) reached; the assignment stays in the room for the next ${agent.name} run`,
            );
            continue;
          }
          mentionsHandled += 1;
          const draft =
            `Assignment from @${agent.name} in the Build Room (conv-build-room):\n\n${reply}\n\n` +
            `Do the part addressed to you (@${target.name}) and reply with the completed output. Keep it to one reply.\n` +
            // The brief compiler (Runtime 4) requires an explicit
            // expected output — a supervisor assignment without one is
            // refused, not sent vague.
            `Expected output: the completed output for the part addressed to you.`;
          const gated = await gateOrchestratorAssignment(draft, target, {
            dispatch,
            dispatchReview: (prompt, channelId) =>
              dispatchToReviewer(agentById.get('agent-reviewer')!, prompt, channelId),
            agentsById: agentById,
            channelId: cron.channelId,
            emit,
            state,
            reviewer: agentById.get('agent-reviewer'),
            patchDir: deps.patchDir,
            repoRoot: deps.repoRoot,
          }, { nowMs });
          if (!gated.ok) {
            recordChannelMessage(state, {
              channelId: cron.channelId,
              agentId: agent.id,
              agentName: agent.name,
              kind: 'gate',
              text:
                `${agent.name} assignment for @${target.name} did NOT reach the room: ${gated.reason ?? 'gated'}` +
                `${gated.viaDenial ? ' (after a denial-routing round)' : ''}. ` +
                `The item was not dropped — it returns to the denial router's supervisor queue.`,
            });
            continue;
          }
          const finalTarget = gated.agentId ? (agentById.get(gated.agentId) ?? target) : target;
          for (const prompt of gated.prompts ?? [gated.prompt ?? draft]) {
            try {
              const targetReply = await dispatch(finalTarget, prompt, cron.channelId, { kind: 'mention', refId: cron.id });
              recordChannelMessage(state, {
                channelId: cron.channelId,
                agentId: finalTarget.id,
                agentName: finalTarget.name,
                kind: 'mention',
                text: targetReply,
              });
              emit(`${agent.name} → @${finalTarget.name}: ${targetReply.slice(0, 120)}`);
            } catch (err) {
              emit(`${agent.name} → @${finalTarget.name}: dispatch FAILED (${err instanceof Error ? err.message : String(err)})`);
            }
          }
          continue;
        }
        if (mentioned.length === 0) {
          emit(`${agent.name}: no @mentions in reply — nothing assigned this run`);
        }
      }
      // Checkpoint the cron's completed run (record + channel message)
      // so a tick killed before the next dispatch keeps it.
      await checkpoint();
    } catch (err) {
      if (err instanceof CheckpointError) {
        // Never reached the provider: restore lastRunAt so the cron
        // stays due instead of burning its slot on a disk failure.
        state.cronJobs = state.cronJobs.map((j) =>
          j.id === cron.id ? { ...j, lastRunAt: cron.lastRunAt } : j,
        );
        emit(`cron ${cron.name}: REFUSED (checkpoint failed) — stays due`);
      } else {
        const updated = recordCronRun(
          { ...cron, lastRunAt: nowMs },
          { ts: nowMs, ok: false, detail: err instanceof Error ? err.message : String(err) },
        );
        state.cronJobs = state.cronJobs.map((j) => (j.id === cron.id ? updated : j));
        emit(`cron ${cron.name}: FAILED ${err instanceof Error ? err.message : String(err)}`);
      }
      await checkpoint();
    } finally {
      cronsInFlight.delete(cron.id);
    }
  }

  // Rate-limit rescue (event-driven, on the runner's own tick — never a
  // tight loop). The endpoint records a 402/429 as an event with the
  // failed request retained; the tick that sees it wakes the Provider
  // Researcher, lets it provision/reassign via its tools, then resends
  // the original request on the (possibly new) provider so the failed
  // request is not lost. An event with a completed rescue, or 3 failed
  // attempts, is not retried — the failure stays on the record. When a
  // rescue dispatch itself hits a rate limit, the provider backs off
  // exponentially (30m → 4h cap) instead of retrying on the next tick;
  // the loop is quiet, not disabled.
  if (deps.rateLimitEvents) {
    let events: RateLimitEvent[] = [];
    try {
      events = await deps.rateLimitEvents();
    } catch (err) {
      emit(`rate-limit check FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Newest first, capped per tick: the urgent recent events (a Kilo
    // 429 tonight) are handled promptly instead of waiting behind a
    // backlog of stale ones, and the rescue section can never block
    // the tick for hours. Stale events are skipped cheaply and do not
    // count against the cap (see the stale check below).
    events = [...events].sort((a, b) => b.ts - a.ts);
    let rescuesAttempted = 0;
    // Providers already logged as backing off this tick (one line per provider).
    const backedOffProviders = new Set<string>();
    for (const event of events) {
      if (rescuesAttempted >= MAX_RESCUE_EVENTS_PER_TICK) break;
      const prior = state.rateLimitRescues.find((r) => r.eventId === event.id);
      if (prior && (prior.resendCompleted || prior.attempts >= 3)) continue;
      // Stale event: the agent has already been reassigned off the
      // provider that 429'd (its current provider differs from the
      // event's), so the rescue already happened by another path and
      // the retained request is the job loop's to retry, not this
      // loop's to resend. Acknowledge it and skip — no Researcher
      // wake, no resend. This is what clears a dead provider's
      // backlog (e.g. freeai, emptied Nov 26, 2026: every one of its
      // events is stale because no agent is on freeai any more).
      const currentAgent = agentById.get(event.agentId);
      const currentProvider = currentAgent?.provider;
      if (currentProvider && currentProvider !== event.provider) {
        if (deps.acknowledgeRateLimitEvents) {
          try {
            await deps.acknowledgeRateLimitEvents([event.id]);
          } catch {
            // Best-effort: it will be skipped again next tick.
          }
        }
        emit(
          `rate-limit rescue: event ${event.id} is stale — @${event.agentName} already moved from ${event.provider} to ${currentProvider}; acknowledged, skipping`,
        );
        continue;
      }
      // Backoff: if the last rescue for this provider failed with a rate
      // limit, do not dispatch again until the cooldown expires. This is
      // what stops the loop spinning when the rescue itself 402s.
      const backoff = state.rateLimitBackoff[event.provider];
      if (backoff && nowMs < backoff.nextAllowedTs) {
        if (!backedOffProviders.has(event.provider)) {
          backedOffProviders.add(event.provider);
          emit(
            `rate-limit rescue: backing off for provider "${event.provider}" — next attempt ${new Date(backoff.nextAllowedTs).toISOString()} (${backoff.consecutiveFailures} consecutive failures)`,
          );
        }
        continue;
      }
      // Counted against the per-tick cap: one rescue attempt (Researcher
      // wake + resend) per event, whether it succeeds or fails.
      rescuesAttempted += 1;
      // True when this rescue attempt itself hits a rate limit (the
      // Researcher dispatch 402/429s, or the resend 402/429s).
      let rescueRateLimited = false;
      const researcher = agentById.get('agent-provider-researcher');
      const failedAgent = agentById.get(event.agentId);
      let researcherReply = 'no Provider Researcher agent configured';
      if (researcher) {
        // Providers already programmed (from the agents in state) and
        // which are currently rate-limited (backed off). The Researcher
        // checks these FIRST — it does not need a brand-new provider
        // every time; moving the work to an existing healthy provider
        // is the right move, and only if every programmed provider is
        // rate-limited should it search for a new one.
        const programmedProviders = [
          ...new Set(state.agents.map((a) => a.provider).filter((p): p is string => Boolean(p))),
        ];
        const healthyProviders = programmedProviders.filter((p) => {
          const b = state.rateLimitBackoff[p];
          return !b || nowMs >= b.nextAllowedTs;
        });
        const limitedProviders = programmedProviders.filter((p) => {
          const b = state.rateLimitBackoff[p];
          return b && nowMs < b.nextAllowedTs;
        });
        const providerStatus =
          `Already-programmed providers: ${programmedProviders.join(', ') || 'none'}. ` +
          `Healthy right now (not rate-limited): ${healthyProviders.join(', ') || 'none'}. ` +
          `Rate-limited right now: ${limitedProviders.join(', ') || 'none'}.`;
        const wakePrompt =
          `RATE-LIMIT RESCUE — wake up. Agent @${event.agentName} hit a rate limit on provider ` +
          `"${event.provider}" in channel ${event.channelId} (${event.error}). ` +
          `${providerStatus} ` +
          `FIRST: check the already-programmed providers above for one that is healthy (not rate-limited) and reassign @${event.agentName} to it with reassign_agent (record the change with the reason "rate limit"). ` +
          `ONLY if every already-programmed provider is rate-limited should you search for a brand-new keyless provider, validate it with a live test call, provision it with add_provider, and reassign to it. ` +
          `If no provider (existing or new) is available, say so plainly — do not invent one. The runner will resend the agent's original request after you reply. ` +
          `Then return to standby.`;
        try {
          researcherReply = await dispatch(researcher, wakePrompt, event.channelId);
          recordChannelMessage(state, {
            channelId: event.channelId,
            agentId: researcher.id,
            agentName: researcher.name,
            kind: 'researcher',
            text: researcherReply,
          });
        } catch (err) {
          researcherReply = `Researcher dispatch failed: ${err instanceof Error ? err.message : String(err)}`;
          if (isRateLimitError(err)) rescueRateLimited = true;
        }
      }
      // The Researcher's tools may have reassigned the agent in
      // state.json on disk; re-read so the resend uses the new provider.
      let resendAgent = failedAgent;
      if (deps.reloadAgents) {
        try {
          const fresh = await deps.reloadAgents();
          const updated = fresh.find((a) => a.id === event.agentId);
          if (updated) {
            resendAgent = updated;
            state.agents = state.agents.map((a) => (a.id === updated.id ? updated : a));
            agentById.set(updated.id, updated);
          }
        } catch (err) {
          emit(`rate-limit rescue: could not reload agents — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      let resent = false;
      let resendCompleted = false;
      if (resendAgent) {
        try {
          const resendReply = await dispatch(resendAgent, event.prompt, event.channelId);
          resent = true;
          resendCompleted = true;
          recordChannelMessage(state, {
            channelId: event.channelId,
            agentId: resendAgent.id,
            agentName: resendAgent.name,
            kind: 'resend',
            text: resendReply,
          });
          emit(`rate-limit rescue: resent @${resendAgent.name}'s request on ${resendAgent.provider ?? 'default provider'} — completed`);
        } catch (err) {
          resent = true;
          if (isRateLimitError(err)) rescueRateLimited = true;
          emit(`rate-limit rescue: resend FAILED — ${err instanceof Error ? err.message : String(err)}`);
        }
      } else {
        emit(`rate-limit rescue: unknown agent ${event.agentId}, cannot resend`);
      }
      const rescue: RateLimitRescue = {
        eventId: event.id,
        ts: nowMs,
        agentId: event.agentId,
        fromProvider: event.provider,
        toProvider: resendAgent?.provider ?? event.provider,
        resent,
        resendCompleted,
        researcherReply: researcherReply.slice(0, 500),
        attempts: (prior?.attempts ?? 0) + 1,
      };
      state.rateLimitRescues = [
        ...state.rateLimitRescues.filter((r) => r.eventId !== event.id),
        rescue,
      ];
      // Backoff update: a completed resend means the provider is healthy
      // again, so clear its backoff. A rescue that itself hit a rate limit
      // pushes the provider's next-allowed time out exponentially (30m, 1h,
      // 2h, 4h cap). A failure for a non-rate-limit reason leaves the
      // backoff alone — the per-event 3-attempt cap still applies.
      if (resendCompleted) {
        if (state.rateLimitBackoff[event.provider]) {
          delete state.rateLimitBackoff[event.provider];
        }
      } else if (rescueRateLimited) {
        const prev = state.rateLimitBackoff[event.provider];
        const consecutive = Math.min((prev?.consecutiveFailures ?? 0) + 1, RESCUE_BACKOFF_MAX_FAILURES);
        const delay = rescueBackoffDelayMs(consecutive);
        state.rateLimitBackoff[event.provider] = {
          consecutiveFailures: consecutive,
          lastFailedTs: nowMs,
          nextAllowedTs: nowMs + delay,
        };
        emit(
          `rate-limit rescue: provider "${event.provider}" rate-limited again — backing off ${Math.round(delay / 60000)} min (failure ${consecutive})`,
        );
      }
      if (deps.acknowledgeRateLimitEvents && (resendCompleted || rescue.attempts >= 3)) {
        try {
          await deps.acknowledgeRateLimitEvents([event.id]);
        } catch (err) {
          emit(`rate-limit rescue: acknowledge FAILED — ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Checkpoint the rescue record (attempt count, backoff update)
      // before the next event is attempted.
      await checkpoint();
    }
  }

  // Parked-job denial recovery — the deny→rework loop's safety net.
  // A job parked behind a denied approval needs its rework routed. If
  // the denial stands (or the recovery was starved — Gemini 429s
  // killed the old triage runs ~16 times on Nov 27) the job never
  // moves. This recovery routes the rework inline through the denial
  // router (Runtime 3) — it does NOT wait on any LLM triage. Bounded:
  // at most 1 recovery per tick, and at most once per job per 6h, so a
  // job the Reviewer keeps denying does not spin the loop every tick.
  // After 2 denials of the same stage the job stays parked and waits
  // for a new need/dream cycle.
  {
    let recoveries = 0;
    for (const job of state.jobs) {
      if (recoveries >= MAX_TRIAGE_RECOVERIES_PER_TICK) break;
      if (job.status !== 'awaiting_approval') continue;
      const plan = currentStage(job);
      if (!plan) continue;
      const denied = state.approvals.find(
        (a) => a.jobId === job.id && a.stage === plan.stage && a.status === 'denied',
      );
      if (!denied) continue;
      const lastAttempt = state.triageRecovery[job.id] ?? 0;
      if (nowMs - lastAttempt < TRIAGE_RECOVERY_COOLDOWN_MS) continue;
      if (denialAttempts(state, job.id, plan.stage) >= 2) {
        emit(`job ${job.name} / ${plan.stage}: denied twice — recovery skipped, waits for a new need/dream cycle`);
        continue;
      }
      state.triageRecovery[job.id] = nowMs;
      recoveries += 1;
      try {
        // A denial recorded after the FIX BY change names its fixer in
        // the reason — the recovery routes the rework to that agent
        // instead of asking the router to pick again.
        const fixBy = parseFixByAgentId(denied.reason);
        await runDenialRework(
          {
            jobId: job.id,
            jobName: job.name,
            stage: plan.stage,
            reason: denied.reason,
            fixByAgentId: fixBy ?? undefined,
            failedAgentId: plan.agentId,
            plan,
          },
          plan.agentId,
          `job ${job.name} / ${plan.stage} (recovery)`,
          {
            state,
            dispatch,
            dispatchReview: (prompt, channelId) =>
              dispatchToReviewer(agentById.get('agent-reviewer')!, prompt, channelId),
            agentsById: agentById,
            channelId: job.channelId,
            emit,
            jobId: job.id,
            reworkStage: plan.contextStages[0] ?? plan.stage,
            preferredAgentId: fixBy,
            fallbackPrompt:
              `Fix stage "${plan.stage}" of job "${job.name}" — the Reviewer denied it: ${denied.reason}\nOriginal brief: ${plan.prompt}\nExpected output: ${plan.expectedOutput}`,
            reviewer: agentById.get('agent-reviewer'),
            patchDir: deps.patchDir,
            repoRoot: deps.repoRoot,
            nowMs,
          },
        );
      } catch (err) {
        emit(
          `job ${job.name} / ${plan.stage}: denial recovery FAILED (${err instanceof Error ? err.message : String(err)}) — denial stands, job parked`,
        );
      }
      await checkpoint();
    }
  }

  // Stranded-agent sweep — rescue's blind spot. Rescue only reacts to
  // rate-limit events; an agent with no provider (or a dead provider)
  // never calls, never 429s, and never triggers a rescue. Once per tick
  // this sweep finds such agents and dispatches the Provider Researcher
  // (max 3 agents per dispatch, once per agent per 24h) to reassign
  // each one to a healthy provider with reassign_agent. Skipped when
  // the Researcher itself is stranded — it cannot fix others while it
  // cannot run — and when there is no Researcher configured.
  {
    const knownProviders = deps.providerIds ? new Set(deps.providerIds) : undefined;
    const stranded = findStrandedAgents(state, knownProviders).filter(
      (a) => nowMs - (state.strandedSweeps[a.id] ?? 0) >= STRANDED_SWEEP_COOLDOWN_MS,
    );
    if (stranded.length > 0) {
      const researcher = agentById.get('agent-provider-researcher');
      const batch = stranded.slice(0, MAX_STRANDED_PER_TICK);
      if (!researcher) {
        emit(`stranded sweep: ${stranded.length} stranded agent(s) found but NO PROVIDER RESEARCHER CONFIGURED — cannot fix`);
      } else if (!researcher.provider) {
        emit(`stranded sweep: ${stranded.length} stranded agent(s) found but the Provider Researcher itself has no provider — cannot fix`);
      } else {
        for (const a of batch) state.strandedSweeps[a.id] = nowMs;
        const healthyProviders = [...new Set(state.agents.map((a) => a.provider).filter((p): p is string => Boolean(p)))]
          .filter((p) => !(state.rateLimitBackoff[p] && state.rateLimitBackoff[p].nextAllowedTs > nowMs));
        const list = batch
          .map((a) => `@${a.name} (${a.id}) — provider: ${a.provider ? `"${a.provider}" (not in the registry)` : 'none'}, model: ${a.model ?? 'none'}`)
          .join('\n');
        try {
          const reply = await dispatch(
            researcher,
            `STRANDED-AGENT SWEEP — these agents cannot run: they have no provider, or a provider the registry does not know. ` +
              `They never make a call, so they never rate-limit and never trigger rescue; that is why they were missed.\n` +
              `${list}\n` +
              `Reassign EACH one to a healthy provider with reassign_agent (healthy providers right now: ${healthyProviders.join(', ') || 'none known'}). ` +
              `Prefer pollinations, blockrun-free, or grexlabs — never assign a provider that is backed off or known dead (kilo returns empty content; gemini is quota-exhausted). ` +
              `If a provider cannot be fixed, say so plainly for each agent. ${DOCS_RULE}`,
            'conv-build-room',
          );
          recordChannelMessage(state, {
            channelId: 'conv-build-room',
            agentId: researcher.id,
            agentName: researcher.name,
            kind: 'researcher',
            text: `Stranded-agent sweep (${batch.length} agent${batch.length === 1 ? '' : 's'}): ${reply.slice(0, 2000)}`,
          });
          emit(`stranded sweep: Provider Researcher replied — ${reply.slice(0, 120)}`);
        } catch (err) {
          emit(`stranded sweep FAILED (${err instanceof Error ? err.message : String(err)})`);
        }
        await checkpoint();
      }
    }
  }
  } // end coordination half (crons, rescue, recovery, sweep)

  // Product half (Loop B) — skipped by the coordination loop, so product
  // jobs never wait behind supervisors or crons.
  if (only !== 'coordination') {
  // Product jobs. Capped per tick (see RunnerDeps.maxJobsPerTick): a tick
  // that starts every due product job takes hours. The cap bounds the
  // product loop's own iteration; the coordination loop runs on its own
  // 30s interval (two loops, Jesse Dec 4 2026), so a long product
  // iteration no longer makes the Orchestrator / hourly crons miss
  // their windows. Due jobs not started stay due and
  // drain on later ticks — nothing is dropped. The cap counts jobs
  // started (a job that turns out to be blocked without dispatching
  // still counts: it is the conservative bound that keeps the tick
  // short). Parked / awaiting-approval jobs cost no dispatch and are
  // unaffected by the cap. The gathered jobs run concurrently below
  // (runOneProductJob, one per dispatch slot). The effective cap never
  // exceeds the open slots (see the tick-start assessment above): a
  // caller-passed cap above the active slots is clamped, so jobs
  // started per tick never exceed slots open.
  const maxJobsPerTick = Math.min(deps.maxJobsPerTick ?? activeDispatchSlots, activeDispatchSlots);
  let jobsStarted = 0;
  const dueToStart: ProductJob[] = [];
  // Dreamwork first (Jesse, Dec 3, 2026): dreamwork jobs dispatch
  // before any other product job, whatever their position in the file.
  // Within each group, further along first (Jesse, Dec 4, 2026 — the
  // queue backlog: all 87 dreamwork jobs due at once, 6 slots per tick,
  // so a job at build/implement sat buried behind dozens of design-stage
  // jobs and never got a slot). A higher currentStageIndex means closer
  // to live, so it goes first. File order is the tiebreak (stable sort).
  // The mundane jobs behind them stay due and drain on later ticks —
  // nothing is dropped, they are only pushed back.
  const orderedJobs = [...state.jobs].sort((a, b) => {
    const ad = a.id.startsWith(DREAMWORK_JOB_PREFIX) ? 0 : 1;
    const bd = b.id.startsWith(DREAMWORK_JOB_PREFIX) ? 0 : 1;
    if (ad !== bd) return ad - bd;
    if (b.currentStageIndex !== a.currentStageIndex) return b.currentStageIndex - a.currentStageIndex;
    return 0;
  });
  for (let job of orderedJobs) {
    // Jesse's rule (Dec 4 2026): a job parked at upgrade behind a "no
    // patch staged" denial is stuck — the gate already decided it has
    // nothing to push, and a denial is terminal until resumed by hand,
    // so it would sit there until the denial expires (12h) instead of
    // ever reaching the gate again. The deny branch rewinds a FRESH
    // denial in the same tick, but a job denied before this fix shipped
    // is already parked, so the rewind has to find it here. One
    // send-back only: a first no-patch denial goes back to implement;
    // a job that already had its send-back goes all the way back to
    // Dreamz (parked, need written, machine moves on).
    const parkedPlan = currentStage(job);
    if (job.status === 'awaiting_approval' && parkedPlan?.stage === 'upgrade') {
      const sendBacks = missingPatchSendBacks(job, state.approvals);
      const deniedNoPatch = state.approvals.some(
        (a) =>
          a.jobId === job.id &&
          a.stage === 'upgrade' &&
          a.status === 'denied' &&
          a.reason.includes(NO_PATCH_STAGED),
      );
      if (deniedNoPatch && sendBacks === 1) {
        const implementIdx = job.stages.findIndex((s) => s.stage === 'implement');
        if (implementIdx >= 0) {
          job = { ...job, currentStageIndex: implementIdx, status: 'active', lastRunAt: 0, updatedAt: nowMs };
          state.jobs = state.jobs.map((j) => (j.id === job.id ? job : j));
          emit(
            `job ${job.name} / upgrade: no patch staged — sent back to implement (one send-back; a second miss goes to Dreamz)`,
          );
        }
      } else if (deniedNoPatch && sendBacks >= 2) {
        const file = sendStuckJobToDreamz(
          deps.needsDir,
          job,
          'upgrade',
          'upgrade denied for no patch staged after its one send-back',
          nowMs,
          deps.log,
        );
        job = pauseJob(job, nowMs);
        state.jobs = state.jobs.map((j) => (j.id === job.id ? job : j));
        emit(
          `job ${job.name} / upgrade: no patch staged after its one send-back — sent all the way back to Dreamz${file ? ` (need ${file})` : ''} — parked, machine moves on`,
        );
      }
    }
    // A parked job whose current stage has no pending approval and no
    // denied approval was parked transiently — the Reviewer was
    // unreachable, unreadable, or not configured, and no approval record
    // was filed, so nothing is actually awaiting a decision. Resume it
    // here so this tick retries the Reviewer. A job parked behind a
    // pending or denied approval stays parked: a denial is terminal
    // until the job is resumed by hand, and a pending request is never
    // asked twice.
    if (
      job.status === 'awaiting_approval' &&
      parkedPlan &&
      !state.approvals.some(
        (a) =>
          a.jobId === job.id &&
          a.stage === parkedPlan.stage &&
          (a.status === 'pending' || a.status === 'denied'),
      )
    ) {
      job = resumeJob(job, nowMs);
      state.jobs = state.jobs.map((j) => (j.id === job.id ? job : j));
    }
    if (!isJobDue(job, now)) continue;
    if (job.runs.some((r) => r.status === 'dispatched')) continue;
    const plan = currentStage(job);
    if (!plan) continue;
    if (jobsStarted >= maxJobsPerTick) {
      // Per-tick product cap reached — the remaining due jobs stay due
      // and drain on later ticks. The tick ends here so crons are
      // checked again promptly instead of after hours of product work.
      break;
    }
    jobsStarted += 1;
    dueToStart.push(job);
  }
  // Run the gathered jobs concurrently — up to one per dispatch slot
  // (see the slot pool above). Each job's execution is self-contained:
  // it only ever rewrites its own entry in state.jobs, and every
  // shared read (approvals, jobs) happens fresh at each synchronous
  // step, so concurrent executions cannot clobber each other. A throw
  // inside one job must never kill the others (allSettled) — a failed
  // job is recorded as failed and retried on a later tick, like a
  // failed sequential run before it.
  await Promise.allSettled(
    dueToStart.map(async (job) => {
      await runOneProductJob(job);
      // Checkpoint the job's finished stage (run record, approval
      // consumption, stage advance) before the next tick's work.
      await checkpoint();
    }),
  );
  } // end product half

  // One due product job's stage, from gate check to recorded run.
  // Defined here (not hoisted out of processDue) because it closes over
  // the tick's dispatch, emit, agent map, and in-memory state.
  async function runOneProductJob(job: ProductJob): Promise<void> {
    const plan = currentStage(job);
    if (!plan) return;
    // Stuck-job rule (Jesse, Dec 4 2026): a job that cannot proceed at a
    // stage goes to Dreamz and the machine moves on. Writes the need
    // (fire-and-forget, never waits for a reply) and parks the job
    // 'paused' — never auto-resumed, so it cannot tight-loop — then the
    // tick continues to the next job.
    const parkStuck = (stageJob: ProductJob, stage: string, reason: string): void => {
      const file = sendStuckJobToDreamz(deps.needsDir, stageJob, stage, reason, nowMs, deps.log);
      state.jobs = state.jobs.map((j) => (j.id === stageJob.id ? pauseJob(stageJob, nowMs) : j));
      emit(
        `job ${stageJob.name} / ${stage}: STUCK — parked, machine moves on${file ? ` (need sent to Dreamz: ${file})` : ''}`,
      );
    };
    let started = startStage(job, state.approvals, nowMs);
    if (!started.ok) {
      const blockedReason = started.reason;
      if (!started.needsApproval) {
        emit(`job ${job.name}: stage not started — ${blockedReason}`);
        return;
      }
      if (findPendingApproval(state.approvals, job.id, plan.stage)) {
        state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
        emit(`job ${job.name} / ${plan.stage}: still awaiting approval`);
        return;
      }
      // Gated stage (LLM-to-runtime rewrite, Dec 3 2026): the
      // mechanical gate runs FIRST — patch exists and applies cleanly
      // where one is expected, tests ran where code changed, no
      // carve-outs. A mechanical denial is recorded like a Reviewer
      // denial (decidedBy 'mechanical-gate') and routed to the denial
      // router; the Reviewer is never called for it. On a mechanical
      // pass, a Jesse-initiated job bypasses the Reviewer judgment
      // call (bypass ships DISABLED — see JESSE_BYPASS_ENABLED);
      // otherwise the Reviewer judges the actual work, quota-metered,
      // and is the SOLE judgment decider. There is no human approval
      // path anywhere in this flow.
      const highStakes = isHighStakes(plan.stage, plan.flags);
      const patchExpected = plan.stage === 'upgrade';
      const testEvidence = patchExpected ? findTestEvidence(job, job.id) : undefined;
      // The previous stage's reply is what a NO-CHANGE claim lives in:
      // the implement stage replies `NO-CHANGE: <why>` when it verified
      // there is genuinely nothing to change, and the upgrade gate must
      // see that claim (without it, a no-change Nightly cycle would be
      // denied for having no patch — the very case the push script
      // handles as NOTHING-TO-PUSH).
      const lastOkRun = [...job.runs].reverse().find((r) => r.status === 'ok');
      let mech: MechanicalReviewResult;
      try {
        mech = mechanicalReview(
          {
            kind: 'stage',
            jobId: job.id,
            jobName: job.name,
            stage: plan.stage,
            targetAgentId: plan.agentId,
            brief: plan.prompt,
            flags: plan.flags ?? {},
            gated: true,
            highStakes,
            patchExpected,
            testEvidence,
            replyText: lastOkRun?.output ?? undefined,
          },
          { patchDir: deps.patchDir, repoRoot: job.workdir || deps.repoRoot },
        );
      } catch (err) {
        // Mechanical gate I/O failure: park WITHOUT filing an approval
        // request, so a later tick retries (see the transient-park
        // resume at the top of the job loop). Never silently approve.
        state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
        emit(
          `job ${job.name} / ${plan.stage}: mechanical gate I/O failure (${err instanceof Error ? err.message : String(err)}) — job parked, will retry on a later tick`,
        );
        return;
      }
      const req = requestApproval(
        job.id,
        job.name,
        plan.stage,
        `Stage "${plan.stage}" of "${job.name}" needs a decision: ${blockedReason}`,
        nowMs,
        job.initiatedBy,
      );
      if (mech.decision === 'deny') {
        // Pre-route the denial so the recorded reason can name its
        // fixer (FIX BY), like a Reviewer denial does. The reason is
        // recorded once and never amended afterwards.
        const preRoute = routeDenial(
          {
            jobId: job.id,
            jobName: job.name,
            stage: plan.stage,
            reason: mech.reason ?? 'mechanical gate denied',
            fixByAgentId: mech.fixByAgentId,
            failedAgentId: plan.agentId,
            plan,
          },
          state,
          nowMs,
        );
        const recordedReason = preRoute.ok
          ? `${mech.reason} — FIX BY: @${preRoute.agentId}`
          : (mech.reason ?? 'mechanical gate denied');
        state.approvals = [
          ...state.approvals,
          decideApprovalByDecider(req, 'denied', recordedReason, 'mechanical-gate', nowMs),
        ];
        state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
        emit(`job ${job.name} / ${plan.stage}: DENIED by mechanical gate — ${mech.reason}`);
        // Jesse's rule (Dec 4 2026): a "no patch staged" denial means
        // the implement stage passed without implementing — the job has
        // nothing to push, so send it back to implement to do the work,
        // instead of parking it at upgrade behind a denial that can
        // never be fixed from there. ONE send-back only: if the job
        // already had its send-back (a prior missing-patch failure or
        // denial), it goes all the way back to Dreamz instead of
        // around again. The denial record stays (audit trail, and it
        // is what the send-back count above reads) — the rewind sets
        // the job active at implement, so the record cannot park it.
        if (plan.stage === 'upgrade' && (mech.reason ?? '').startsWith('no patch staged for job')) {
          // The denial just recorded counts as one send-back already,
          // so subtract it to get the PRIOR count.
          const priorSendBacks = missingPatchSendBacks(job, state.approvals) - 1;
          if (priorSendBacks >= 1 || denialAttempts(state, job.id, plan.stage) >= 2) {
            emit(
              `job ${job.name} / ${plan.stage}: no patch staged after its one send-back — sent all the way back to Dreamz`,
            );
            parkStuck(
              job,
              plan.stage,
              `upgrade denied for no patch staged after its one send-back: ${mech.reason ?? 'mechanical gate denied'}`,
            );
            return;
          }
          const implementIdx = job.stages.findIndex((s) => s.stage === 'implement');
          if (implementIdx >= 0) {
            const rewound: ProductJob = {
              ...job,
              currentStageIndex: implementIdx,
              status: 'active',
              lastRunAt: 0,
              updatedAt: nowMs,
            };
            state.jobs = state.jobs.map((j) => (j.id === job.id ? rewound : j));
            emit(
              `job ${job.name} / ${plan.stage}: no patch staged — sent back to implement (one send-back; a second miss goes to Dreamz)`,
            );
            return;
          }
          // No implement stage to rewind to — fall through to the
          // normal denial flow below.
        }
        if (denialAttempts(state, job.id, plan.stage) >= 2) {
          emit(`job ${job.name} / ${plan.stage}: denied twice — parked, waits for a new need/dream cycle`);
          const deniedFile = sendStuckJobToDreamz(
            deps.needsDir,
            job,
            plan.stage,
            `denied twice by mechanical gate: ${mech.reason ?? 'mechanical gate denied'}`,
            nowMs,
            deps.log,
          );
          emit(
            `job ${job.name} / ${plan.stage}: STUCK (denied twice) — sent to Dreamz${deniedFile ? ` (need ${deniedFile})` : ''}`,
          );
          return;
        }
        try {
          await runDenialRework(
            {
              jobId: job.id,
              jobName: job.name,
              stage: plan.stage,
              reason: mech.reason ?? 'mechanical gate denied',
              fixByAgentId: mech.fixByAgentId,
              failedAgentId: plan.agentId,
              plan,
            },
            plan.agentId,
            `job ${job.name} / ${plan.stage}`,
            {
              state,
              dispatch,
              dispatchReview: (prompt, channelId) =>
                dispatchToReviewer(agentById.get('agent-reviewer')!, prompt, channelId),
              agentsById: agentById,
              channelId: job.channelId,
              emit,
              jobId: job.id,
              reworkStage: plan.contextStages[0] ?? plan.stage,
              preferredAgentId: mech.fixByAgentId,
              fallbackPrompt:
                `Fix stage "${plan.stage}" of job "${job.name}" — the mechanical gate denied it: ${mech.reason}\nOriginal brief: ${plan.prompt}\nExpected output: ${plan.expectedOutput}`,
              reviewer: agentById.get('agent-reviewer'),
              patchDir: deps.patchDir,
              repoRoot: job.workdir || deps.repoRoot,
              nowMs,
            },
            preRoute.ok ? preRoute : undefined,
          );
        } catch (err) {
          emit(
            `job ${job.name} / ${plan.stage}: denial rework FAILED (${err instanceof Error ? err.message : String(err)}) — denial stands, job parked`,
          );
        }
        return;
      }
      // Mechanical pass. Jesse-initiated work bypasses the Reviewer
      // judgment call (disabled until authenticated — the flag is false
      // in production, so this branch is inert until then).
      if (shouldBypassReviewer(job)) {
        state.approvals = [
          ...state.approvals,
          decideApprovalByDecider(req, 'approved', 'Jesse-initiated — judgment bypassed (mechanical checks passed)', 'jesse-bypass', nowMs),
        ];
        emit(`job ${job.name} / ${plan.stage}: APPROVED by Jesse bypass (mechanical checks passed) — no Reviewer call`);
        const retry = startStage(job, state.approvals, nowMs);
        if (!retry.ok) {
          state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
          emit(`job ${job.name} / ${plan.stage}: still blocked after Jesse bypass — ${retry.reason}`);
          return;
        }
        started = retry;
      } else {
        const reviewer = agentById.get('agent-reviewer');
        if (!reviewer) {
          // Config error, not a decision: park the job and say so plainly.
          // No approval request is filed — there is nobody else to ask.
          // The job is retried on a later tick (see the transient-park
          // resume at the top of the job loop) once a Reviewer is configured.
          state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
          emit(
            `job ${job.name} / ${plan.stage}: NO REVIEWER CONFIGURED — a gated stage cannot be decided without the Reviewer agent; job parked (config error, no approval filed)`,
          );
          return;
        }
        if (isJudgmentQuotaExhausted(state, reviewer.id, nowMs)) {
          // Quota: park WITHOUT filing, so a later tick retries the
          // Reviewer. Never auto-approve, never route elsewhere.
          state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
          emit(
            `job ${job.name} / ${plan.stage}: judgment quota exhausted (${countJudgmentCalls(state, reviewer.id, nowMs)}/${JUDGMENT_QUOTA_PER_HOUR} in the last hour) — job parked, will retry the Reviewer on a later tick`,
          );
          return;
        }
        try {
          const reviewerPrompt = stageReviewPrompt(job, plan, highStakes);
          const reply = await dispatchToReviewer(reviewer, reviewerPrompt, job.channelId);
          recordJudgmentCall(state, reviewer.id, nowMs);
          const verdict = parseReviewerReply(reply);
          if (!verdict) {
            throw new Error(`unreadable Reviewer reply: ${reply.slice(0, 200)}`);
          }
          if (verdict.decision === 'deny') {
            state.approvals = [
              ...state.approvals,
              decideApprovalByReviewer(req, 'denied', verdict.reason, nowMs),
            ];
            state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
            emit(`job ${job.name} / ${plan.stage}: DENIED by Reviewer — ${verdict.reason}`);
            // Denied work goes to the denial router — never silently
            // dropped. The rework is routed inline through the gates
            // in THIS tick. The job itself stays parked; a denied
            // stage never re-runs on its own.
            if (denialAttempts(state, job.id, plan.stage) >= 2) {
              emit(`job ${job.name} / ${plan.stage}: denied twice — parked, waits for a new need/dream cycle`);
              const deniedFile = sendStuckJobToDreamz(
                deps.needsDir,
                job,
                plan.stage,
                `denied twice by Reviewer: ${verdict.reason}`,
                nowMs,
                deps.log,
              );
              emit(
                `job ${job.name} / ${plan.stage}: STUCK (denied twice) — sent to Dreamz${deniedFile ? ` (need ${deniedFile})` : ''}`,
              );
              return;
            }
            try {
              await runDenialRework(
                {
                  jobId: job.id,
                  jobName: job.name,
                  stage: plan.stage,
                  reason: verdict.reason,
                  fixByAgentId: verdict.fixByAgentId,
                  failedAgentId: plan.agentId,
                  plan,
                },
                plan.agentId,
                `job ${job.name} / ${plan.stage}`,
                {
                  state,
                  dispatch,
                  dispatchReview: (prompt, channelId) =>
                    dispatchToReviewer(agentById.get('agent-reviewer')!, prompt, channelId),
                  agentsById: agentById,
                  channelId: job.channelId,
                  emit,
                  jobId: job.id,
                  reworkStage: plan.contextStages[0] ?? plan.stage,
                  // The Reviewer's verdict names the fixer (FIX BY clause) —
                  // the rework goes to that agent, and if the router cannot
                  // build a corrected brief the fallback assignment still
                  // routes there instead of dropping the denial.
                  preferredAgentId: verdict.fixByAgentId,
                  fallbackPrompt:
                    `Fix stage "${plan.stage}" of job "${job.name}" — the Reviewer denied it: ${verdict.reason}\nOriginal brief: ${plan.prompt}\nExpected output: ${plan.expectedOutput}`,
                  reviewer: agentById.get('agent-reviewer'),
                  patchDir: deps.patchDir,
                  repoRoot: job.workdir || deps.repoRoot,
                  nowMs,
                },
              );
            } catch (err) {
              emit(
                `job ${job.name} / ${plan.stage}: denial rework FAILED (${err instanceof Error ? err.message : String(err)}) — denial stands, job parked`,
              );
            }
            return;
          }
          state.approvals = [
            ...state.approvals,
            decideApprovalByReviewer(req, 'approved', verdict.reason, nowMs),
          ];
          emit(`job ${job.name} / ${plan.stage}: APPROVED by Reviewer — ${verdict.reason}`);
          const retry = startStage(job, state.approvals, nowMs);
          if (!retry.ok) {
            state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
            emit(`job ${job.name} / ${plan.stage}: still blocked after Reviewer approval — ${retry.reason}`);
            return;
          }
          started = retry;
        } catch (err) {
          // Reviewer unreachable or reply unreadable: park WITHOUT filing
          // an approval request, so a later tick retries the Reviewer (see
          // the transient-park resume at the top of the job loop). Never
          // silently approve, and never fall back to anyone else — there is
          // nobody else to fall back to.
          state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
          emit(
            `job ${job.name} / ${plan.stage}: Reviewer unavailable or unreadable (${err instanceof Error ? err.message : String(err)}) — job parked, will retry the Reviewer on a later tick`,
          );
          return;
        }
      }
    }
    // Record the dispatched run first, so a crash mid-stage cannot lose it.
    state.jobs = state.jobs.map((j) => (j.id === job.id ? started.job : j));
    // Checkpoint the 'dispatched' run before the stage itself runs: a
    // tick killed during a long command or a slow prompt dispatch must
    // not lose the fact that this stage started.
    await checkpoint();
    if (started.run.kind === 'command' && plan.command) {
      // Gated command stage: persist state first, so a privileged helper
      // the command invokes can verify the live approval on disk. A
      // persist failure refuses the stage — it retries on a later tick
      // with the approval unconsumed.
      if (started.run.approvalId && deps.onBeforeCommand) {
        try {
          await deps.onBeforeCommand(state);
        } catch (err) {
          const { job: nextJob } = completeStageRun(
            started.job,
            started.run.id,
            `refused: could not persist state before gated command — ${err instanceof Error ? err.message : String(err)}`,
            false,
            state.approvals,
            Date.now(),
          );
          state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
          emit(`job ${job.name} / ${plan.stage}: command REFUSED (state persist failed)`);
          return;
        }
      }
      const result = await deps.executeCommand(job, plan.command.argv);
      if (result.blocked) {
        const { job: nextJob, approvals: nextApprovals } = completeStageRun(
          started.job,
          started.run.id,
          result.blockedReason ?? 'command blocked',
          false,
          state.approvals,
          Date.now(),
        );
        state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
        state.approvals = nextApprovals;
        emit(`job ${job.name} / ${plan.stage}: command BLOCKED — ${result.blockedReason}`);
        return;
      }
      const output = result.timedOut
        ? `${result.output}\n[command timed out]`
        : result.output || `(exit ${result.exitCode}, no output)`;
      const { job: nextJob, approvals: nextApprovals, reset } = completeStageRun(
        started.job,
        started.run.id,
        output,
        result.ok,
        state.approvals,
        Date.now(),
      );
      state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
      state.approvals = nextApprovals;
      emit(
        `job ${job.name} / ${plan.stage}: command ${result.ok ? 'ok' : 'failed'} (exit ${result.exitCode})`,
      );
      if (!result.ok) {
        parkStuck(
          nextJob,
          plan.stage,
          `command failed (exit ${result.exitCode})${result.timedOut ? ' — timed out' : ''}: ${output.slice(0, 200)}`,
        );
      }
      if (reset) {
        emit(
          `job ${job.name}: cycle ${nextJob.cyclesCompleted} complete — auto-reset to stage 0, next run on schedule`,
        );
      }
      return;
    }
    const agent = agentById.get(started.run.agentId);
    if (!agent) {
      const { job: nextJob } = completeStageRun(
        started.job,
        started.run.id,
        `unknown agent ${started.run.agentId}`,
        false,
        state.approvals,
        Date.now(),
      );
      state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
      emit(`job ${job.name} / ${plan.stage}: unknown agent ${started.run.agentId}, run failed`);
      parkStuck(nextJob, plan.stage, `unknown agent ${started.run.agentId} — no agent record to dispatch to`);
      return;
    }
    try {
      const reply = await dispatch(agent, started.run.prompt, job.channelId, {
        kind: 'product',
        refId: job.id,
        resumable: false,
        idempotencyKey: started.run.idempotencyKey ?? started.run.id,
      });
      // Jesse's rule (Dec 4 2026): a job must not pass implement
      // without implementing. Check the staged patch BEFORE recording
      // the run ok — an implement reply with no patch file (and no
      // NO-CHANGE claim) is a failed run, and the failure note is
      // prepended so it survives the output cap and the retry prompt
      // quotes it first. One send-back only: a second missing-patch
      // failure goes all the way back to Dreamz, never around again.
      const priorSendBacks = missingPatchSendBacks(job, state.approvals);
      const implCheck = checkImplementPatch(job.id, plan.stage, reply, deps.patchDir);
      const runOk = implCheck.ok;
      const runOutput = runOk ? reply : `${implCheck.failureNote}\n${reply}`;
      const { job: nextJob, approvals: nextApprovals, reset } = completeStageRun(
        started.job,
        started.run.id,
        runOutput,
        runOk,
        state.approvals,
        Date.now(),
      );
      state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
      state.approvals = nextApprovals;
      if (!runOk) {
        emit(`job ${job.name} / ${plan.stage} → ${agent.name}: FAILED — no patch staged`);
        if (priorSendBacks >= 1) {
          emit(
            `job ${job.name} / ${plan.stage}: no patch staged after its one send-back — sent all the way back to Dreamz`,
          );
          parkStuck(nextJob, plan.stage, 'implement produced no patch after its one send-back');
        }
        return;
      }
      emit(`job ${job.name} / ${plan.stage} → ${agent.name}: ${reply.slice(0, 120)}`);
      if (reset) {
        emit(
          `job ${job.name}: cycle ${nextJob.cyclesCompleted} complete — auto-reset to stage 0, next run on schedule`,
        );
      }
    } catch (err) {
      if (err instanceof CheckpointError) {
        // Never reached the provider: leave the run 'dispatched' so
        // orphan reaping requeues it (attempt preserved) once the disk
        // is back, instead of recording a failure and parking the job.
        emit(`job ${job.name} / ${plan.stage}: REFUSED (checkpoint failed) — run left dispatched for requeue`);
        return;
      }
      const { job: nextJob } = completeStageRun(
        started.job,
        started.run.id,
        err instanceof Error ? err.message : String(err),
        false,
        state.approvals,
        Date.now(),
      );
      state.jobs = state.jobs.map((j) => (j.id === job.id ? nextJob : j));
      emit(`job ${job.name} / ${plan.stage}: FAILED ${err instanceof Error ? err.message : String(err)}`);
      parkStuck(nextJob, plan.stage, `dispatch failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const line of fired) deps.log(line);
  return { state, fired };
}

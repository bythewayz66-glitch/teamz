/**
 * runnerState — read-only view of the headless server runner on jnet1.
 *
 * The Teamz UI's own Jobs panel is driven by the in-tab runner, whose
 * state lives in localStorage on this device. The 24/7 runner on jnet1
 * keeps its state in /var/lib/teamz-runner/state.json instead, and the
 * UI cannot see it — that is why Jesse asked "where's all the mem20
 * automations". The teamz-agent service (port 8897) exposes that state
 * read-only at GET /runner-state; this module fetches it.
 *
 * The fetch goes through the UI server's same-origin proxy
 * (/teamz/api/runner-state -> 127.0.0.1:8897/runner-state), because a
 * browser on the public internet cannot reach the runner's port
 * directly — the tunnel only carries the UI itself, so the old
 * https://<host>:8897 fetch failed on every poll and the UI fell back
 * to its 36-agent demo seed. The direct :8897 URL is kept only as a
 * fallback for local dev, where the UI server has no proxy. No writes:
 * the panel shows the runner's jobs, it never changes them.
 */

import type { CronJob } from '../lib/scheduler';
import type { ApprovalRequest, ApprovalStatus } from '../lib/governance';
import type { JobStage } from '../lib/jobs';

export interface RunnerJobSummary {
  id: string;
  name: string;
  description?: string;
  schedule: { kind: string; expr?: string; everyMs?: number };
  enabled: boolean;
  status: string;
  currentStageIndex: number;
  stages: Array<{ stage: string; agentId: string; humanInput?: boolean }>;
  runs: Array<{
    id?: string;
    stage?: string;
    status?: string;
    startedAt?: number;
    output?: string;
  }>;
  lastRunAt: number | null;
  workdir?: string;
  channelId?: string;
}

export interface RunnerAgentSummary {
  id: string;
  name: string;
  model?: string;
  provider?: string;
  endpointUrl?: string;
  /** First sentence of the agent's instructions; absent on older endpoints. */
  role?: string;
}

/**
 * One recorded runner dispatch in a channel. The runner keeps the newest
 * 200 in state.json; the endpoint exposes the last 20. These are the
 * messages the Build Room's local workspace never sees — the UI merges
 * them into the room (dedupe by id) so Jesse can watch the agents
 * actually working.
 */
export interface RunnerChannelMessage {
  id: string;
  channelId: string;
  agentId: string;
  agentName: string;
  kind: string;
  text: string;
  ts: number;
}

export interface RunnerStateSummary {
  ok: boolean;
  jobs: RunnerJobSummary[];
  triggers: unknown[];
  cronJobs: CronJob[];
  /** The server runner's approval queue, normalised to ApprovalRequests. */
  approvals: ApprovalRequest[];
  agents: RunnerAgentSummary[];
  channelMessages: RunnerChannelMessage[];
  fetchedAt: number;
}

/** Same-origin proxy on the UI server (deploy/serve_teamz.py). */
export function runnerStateUrl(): string {
  const origin = window.location.origin;
  if (typeof origin === 'string' && origin !== '' && origin !== 'null') {
    return `${origin}/teamz/api/runner-state`;
  }
  return runnerStateDirectUrl();
}

/** Direct runner URL, for local dev where the UI server has no proxy. */
export function runnerStateDirectUrl(): string {
  const host = window.location.hostname || '127.0.0.1';
  const proto = window.location.protocol === 'https:' ? 'https:' : 'http:';
  return `${proto}//${host}:8897/runner-state`;
}

/**
 * Fetch one URL as JSON. Null on any failure — non-OK status, a
 * non-JSON body (the dev server answers unknown paths with the SPA
 * HTML), or a network error — so the caller can try the next URL.
 */
async function fetchJson(url: string): Promise<unknown | null> {
  try {
    const res = await fetch(url, { headers: { Accept: 'application/json' } });
    if (!res.ok) return null;
    const type = res.headers.get('content-type') || '';
    if (!type.includes('application/json')) return null;
    return (await res.json()) as unknown;
  } catch {
    return null;
  }
}

/**
 * The endpoint returns the runner's cron jobs raw, so normalise them
 * defensively: only objects with a string id, name and schedule become
 * CronJobs; anything else is dropped rather than rendered half-formed.
 */
function normalizeCronJob(raw: unknown): CronJob | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (typeof r.id !== 'string' || typeof r.name !== 'string' || typeof r.schedule !== 'string') {
    return null;
  }
  const runs = Array.isArray(r.runs)
    ? r.runs
        .filter(
          (x): x is Record<string, unknown> =>
            x !== null && typeof x === 'object' && typeof (x as Record<string, unknown>).ts === 'number',
        )
        .map((x) => ({
          ts: x.ts as number,
          ok: x.ok === true,
          detail: typeof x.detail === 'string' ? x.detail : undefined,
        }))
    : [];
  return {
    id: r.id,
    name: r.name,
    schedule: r.schedule,
    type: r.type === 'command' ? 'command' : 'prompt',
    target: typeof r.target === 'string' ? r.target : '',
    profile: typeof r.profile === 'string' ? r.profile : undefined,
    enabled: r.enabled === true,
    agentId: typeof r.agentId === 'string' ? r.agentId : undefined,
    channelId: typeof r.channelId === 'string' ? r.channelId : undefined,
    lastRunAt: typeof r.lastRunAt === 'number' ? r.lastRunAt : null,
    runs,
  };
}

function normalizeChannelMessage(raw: unknown): RunnerChannelMessage | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    typeof r.channelId !== 'string' ||
    typeof r.text !== 'string' ||
    typeof r.ts !== 'number'
  ) {
    return null;
  }
  return {
    id: r.id,
    channelId: r.channelId,
    agentId: typeof r.agentId === 'string' ? r.agentId : '',
    agentName: typeof r.agentName === 'string' ? r.agentName : '',
    kind: typeof r.kind === 'string' ? r.kind : '',
    text: r.text,
    ts: r.ts,
  };
}

const APPROVAL_STATUSES: readonly ApprovalStatus[] = ['pending', 'approved', 'denied'];

/**
 * The server's approval records carry the same fields as the UI's
 * ApprovalRequest. Normalise defensively: anything without a string
 * id/job/stage or a known status is dropped rather than rendered
 * half-formed. A missing requestedAt must never hide a waiting
 * approval, so it defaults to 0 (sorts first).
 */
function normalizeApproval(raw: unknown): ApprovalRequest | null {
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (
    typeof r.id !== 'string' ||
    typeof r.jobId !== 'string' ||
    typeof r.jobName !== 'string' ||
    typeof r.stage !== 'string' ||
    typeof r.status !== 'string' ||
    !(APPROVAL_STATUSES as readonly string[]).includes(r.status)
  ) {
    return null;
  }
  const numOrNull = (v: unknown): number | null => (typeof v === 'number' ? v : null);
  return {
    id: r.id,
    jobId: r.jobId,
    jobName: r.jobName,
    stage: r.stage as JobStage,
    reason: typeof r.reason === 'string' ? r.reason : '',
    requestedAt: typeof r.requestedAt === 'number' ? r.requestedAt : 0,
    status: r.status as ApprovalStatus,
    decidedAt: numOrNull(r.decidedAt),
    consumedAt: numOrNull(r.consumedAt),
    ...(r.decidedBy === 'reviewer' ? { decidedBy: 'reviewer' as const } : {}),
    ...(typeof r.expiredAt === 'number' ? { expiredAt: r.expiredAt } : {}),
  };
}

export async function fetchRunnerState(): Promise<RunnerStateSummary> {
  const data =
    (await fetchJson(runnerStateUrl())) ?? (await fetchJson(runnerStateDirectUrl()));
  if (data === null) {
    throw new Error('runner-state unreachable');
  }
  const runner =
    data !== null && typeof data === 'object'
      ? ((data as Record<string, unknown>).runner ?? {})
      : {};
  const r = runner as Record<string, unknown>;
  return {
    ok: (data as Record<string, unknown>).ok === true,
    jobs: Array.isArray(r.jobs) ? (r.jobs as RunnerJobSummary[]) : [],
    triggers: Array.isArray(r.triggers) ? r.triggers : [],
    cronJobs: Array.isArray(r.cronJobs)
      ? r.cronJobs
          .map(normalizeCronJob)
          .filter((j): j is CronJob => j !== null)
      : [],
    approvals: Array.isArray(r.approvals)
      ? r.approvals
          .map(normalizeApproval)
          .filter((a): a is ApprovalRequest => a !== null)
      : [],
    agents: Array.isArray(r.agents) ? (r.agents as RunnerAgentSummary[]) : [],
    channelMessages: Array.isArray(r.channelMessages)
      ? r.channelMessages
          .map(normalizeChannelMessage)
          .filter((m): m is RunnerChannelMessage => m !== null)
      : [],
    fetchedAt: Date.now(),
  };
}

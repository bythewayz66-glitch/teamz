/**
 * Harvest watchdog (Jesse, Dec 17 2026 — "Fix harvest" + prevention:
 * "fix must prevent future occurrence").
 *
 * Failure it prevents: Teamz needz harvest went dry silently. The daily
 * dispatch budget (190, sized for the old Pollinations anonymous tier)
 * was spent by 09:31 MST, every tick after skipped, opportunity hounds
 * stopped producing needz (newest 04:53), all 158 jobs sat paused
 * (stuck-to-Dreamz parks are never auto-resumed), 2 unassigned needs
 * (Dec 4/7) and 6 supervisor-queue items waited on a skill match that
 * scored 0 for every agent. Nothing alerted; the fleet looked "up".
 *
 * Laws encoded here:
 * - Minimum-speed floor: enabled hounds must produce needz at least
 *   every HARVEST_FLOOR_MS; below floor = harvest_dry alert.
 * - Budget exhaustion with due work is an alert, never a silent skip.
 * - Paused jobs older than PAUSED_RESUME_AGE_MS auto-resume in bounded
 *   batches (lossless: status flip only, history untouched).
 * - Supervisor-queue / unassigned items with no skill-matched fixer
 *   escalate to a named fallback fixer instead of waiting forever.
 */

export const HARVEST_FLOOR_MS = 3 * 60 * 60 * 1000;
export const PAUSED_RESUME_AGE_MS = 24 * 60 * 60 * 1000;
export const PAUSED_RESUME_BATCH = 8;
export const NO_FIXER_ESCALATE_AGE_MS = 60 * 60 * 1000;
export const FALLBACK_FIXER_IDS = ['agent-supervisor-build', 'agent-orchestrator'];

export interface HarvestJobLike {
  id: string;
  status: string;
  enabled?: boolean;
  updatedAt: number;
  lastRunAt?: number | null;
}
export interface HarvestCronLike {
  id: string;
  enabled: boolean;
  lastRunAt?: number | null;
}
export interface HarvestQueueLike {
  jobId?: string;
  queuedAt?: number;
  at?: string;
  assignedTo?: string;
  escalatedAt?: number;
}
export interface HarvestStateLike {
  agents: { id: string }[];
  jobs: HarvestJobLike[];
  cronJobs: HarvestCronLike[];
  supervisorQueue: HarvestQueueLike[];
  unassignedNeeds: HarvestQueueLike[];
}

export interface HarvestAlert {
  kind: 'harvest_dry' | 'budget_exhausted_due_work' | 'paused_backlog' | 'no_fixer_escalated';
  line: string;
  fields: Record<string, unknown>;
}
export interface HarvestActions {
  alerts: HarvestAlert[];
  /** Job ids to flip paused -> active this tick. */
  resumeJobIds: string[];
  /** Queue items escalated to the fallback fixer this tick. */
  escalations: { queue: 'supervisor' | 'unassigned'; jobId?: string; assignedTo: string }[];
}

export function evaluateHarvest(
  state: HarvestStateLike,
  nowMs: number,
  opts: {
    newestNeedzAtMs?: number | null;
    budgetUsed?: number;
    budgetCap?: number;
  } = {},
): HarvestActions {
  const alerts: HarvestAlert[] = [];
  const hounds = state.cronJobs.filter((c) => c.enabled && c.id.startsWith('cron-hound-'));
  const newestNeedz = opts.newestNeedzAtMs ?? null;
  if (hounds.length > 0 && (newestNeedz === null || nowMs - newestNeedz > HARVEST_FLOOR_MS)) {
    alerts.push({
      kind: 'harvest_dry',
      line: `harvest watchdog: needz production below minimum-speed floor — newest needz ${newestNeedz === null ? 'never' : `${Math.round((nowMs - newestNeedz) / 60000)} min ago`}, floor ${HARVEST_FLOOR_MS / 3600000}h, ${hounds.length} hounds enabled`,
      fields: { newestNeedzAtMs: newestNeedz, floorMs: HARVEST_FLOOR_MS, hounds: hounds.length },
    });
  }

  const dueWork =
    state.jobs.filter((j) => j.status === 'active' && j.enabled !== false).length +
    hounds.length;
  if (
    opts.budgetCap !== undefined &&
    opts.budgetUsed !== undefined &&
    opts.budgetUsed >= opts.budgetCap &&
    dueWork > 0
  ) {
    alerts.push({
      kind: 'budget_exhausted_due_work',
      line: `harvest watchdog: daily dispatch budget exhausted (${opts.budgetUsed}/${opts.budgetCap}) with ${dueWork} due work sources — harvest will go dry; raise TEAMZ_DAILY_DISPATCH_CAP`,
      fields: { used: opts.budgetUsed, cap: opts.budgetCap, dueWork },
    });
  }

  const pausedOld = state.jobs
    .filter((j) => j.status === 'paused' && j.enabled !== false && nowMs - j.updatedAt > PAUSED_RESUME_AGE_MS)
    .sort((a, b) => a.updatedAt - b.updatedAt);
  const resumeJobIds = pausedOld.slice(0, PAUSED_RESUME_BATCH).map((j) => j.id);
  if (pausedOld.length > 0) {
    alerts.push({
      kind: 'paused_backlog',
      line: `harvest watchdog: ${pausedOld.length} jobs paused >24h — auto-resuming ${resumeJobIds.length} this tick (batch ${PAUSED_RESUME_BATCH})`,
      fields: { pausedOld: pausedOld.length, resuming: resumeJobIds.length },
    });
  }

  const fallback = FALLBACK_FIXER_IDS.find((id) => state.agents.some((a) => a.id === id));
  const escalations: HarvestActions['escalations'] = [];
  if (fallback) {
    for (const [queue, items] of [
      ['supervisor', state.supervisorQueue],
      ['unassigned', state.unassignedNeeds],
    ] as const) {
      for (const item of items) {
        if (item.assignedTo) continue;
        const since = item.queuedAt ?? (item.at ? Date.parse(item.at) : NaN);
        if (!Number.isFinite(since) || nowMs - since <= NO_FIXER_ESCALATE_AGE_MS) continue;
        escalations.push({ queue, jobId: item.jobId, assignedTo: fallback });
      }
    }
    if (escalations.length > 0) {
      alerts.push({
        kind: 'no_fixer_escalated',
        line: `harvest watchdog: ${escalations.length} no-fixer queue item(s) escalated to fallback fixer ${fallback}`,
        fields: { escalated: escalations.length, assignedTo: fallback },
      });
    }
  }

  return { alerts, resumeJobIds, escalations };
}

/** Apply watchdog actions to state in place. Returns true if mutated. */
export function applyHarvestActions(
  state: HarvestStateLike & { jobs: (HarvestJobLike & { status: string })[] },
  actions: HarvestActions,
  nowMs: number,
): boolean {
  let mutated = false;
  const resume = new Set(actions.resumeJobIds);
  for (const job of state.jobs) {
    if (resume.has(job.id) && job.status === 'paused') {
      job.status = 'active';
      job.updatedAt = nowMs;
      job.lastRunAt = 0;
      mutated = true;
    }
  }
  for (const esc of actions.escalations) {
    const items = esc.queue === 'supervisor' ? state.supervisorQueue : state.unassignedNeeds;
    const item = items.find((i) => i.jobId === esc.jobId && !i.assignedTo);
    if (item) {
      item.assignedTo = esc.assignedTo;
      item.escalatedAt = nowMs;
      mutated = true;
    }
  }
  return mutated;
}

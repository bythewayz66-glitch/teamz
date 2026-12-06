/**
 * Job dependency graph unblocker — Dreamz invention
 * `job-dependency-graph-unblocker` (Batch 2, dream-20261204-034502-690f35).
 *
 * The problem it answers: a fleet of jobs where some are stuck looks like a
 * flat list of "not running". It is not flat. Each stuck job is waiting on a
 * *specific* thing — a Reviewer decision, a dependency job that has not
 * finished, a dispatch that outlived its deadline, a manual pause — and the
 * things are not equally clearable. A denied approval needs a new dream; an
 * approved-but-unconsumed approval needs nothing but the next tick; a
 * dependency that is already `done` needs the dependent job's own status
 * reset. Treating all of them as "blocked" is why the fleet sat at zero
 * cycles: nobody could see which blockers were one action away from gone.
 *
 * This module builds that graph from state the runner already records and
 * returns, per blocked job, the blocker and whether it is clearable now.
 *
 * **Scope of this first slice (stated plainly):** it is a pure read-only
 * analysis. It does not mutate state, does not dispatch, and is not wired
 * into the runner tick. It answers "what is blocking what, and what would
 * unblock it" — the decision the runner (or a supervisor) then acts on.
 *
 * It takes *structural* inputs rather than importing the job model, so it
 * can be adopted without changing `ProductJob`: any object with these fields
 * works, and the runner's own state satisfies them.
 */

/** The runner's dispatch deadline: a run still `dispatched` past this is hung. */
export const DISPATCH_DEADLINE_MS = 330_000;

/** What a job is waiting on. */
export type BlockerKind =
  /** A gated stage with a pending approval request — the Reviewer has not decided. */
  | 'approval_pending'
  /** A gated stage whose approval was denied — needs a fix, then a new request. */
  | 'approval_denied'
  /** An approval exists and is approved but not yet consumed — the next tick clears it. */
  | 'approval_ready'
  /** A run still `dispatched` past the deadline — the process that held it is gone. */
  | 'dispatch_overdue'
  /** The job is paused by hand. */
  | 'paused'
  /** The job failed and needs attention (a new dream, per the failure path). */
  | 'failed'
  /** A declared dependency job is not `done`. */
  | 'dependency_open'
  /** A declared dependency job does not exist in the state. */
  | 'dependency_missing';

/** Whether the blocker can be cleared without new work. */
export type Clearability =
  /** The next tick clears it with no human or agent action. */
  | 'auto'
  /** One recorded action clears it (resume, reap, consume). */
  | 'one_action'
  /** It needs new work — a fix, a new dream, or a decision. */
  | 'needs_work';

/** The minimum a job must expose for the graph. `ProductJob` satisfies it. */
export interface GraphJob {
  id: string;
  name: string;
  status: string;
  /** The stage the job is currently on, if it has one. */
  currentStage?: string | null;
  /** Job ids this job waits on. */
  dependsOn?: string[];
  /** Runs the job has started; only `dispatched` ones matter here. */
  runs?: Array<{ id: string; stage: string; status: string; startedAt: number }>;
}

/** The minimum an approval must expose. `ApprovalRequest` satisfies it. */
export interface GraphApproval {
  id: string;
  jobId: string;
  stage: string;
  status: string;
  consumedAt: number | null;
  expiredAt?: number | null;
}

export interface Blocker {
  kind: BlockerKind;
  /** The job this blocker belongs to. */
  jobId: string;
  /** The job's current stage, when the blocker is stage-scoped. */
  stage?: string;
  /** The approval request id, when the blocker is an approval. */
  approvalId?: string;
  /** The dependency job id, when the blocker is a dependency. */
  dependsOn?: string;
  /** The hung run id, when the blocker is an overdue dispatch. */
  runId?: string;
  clearability: Clearability;
  /** Plain words: what is wrong and what clears it. */
  line: string;
}

export interface BlockedJob {
  jobId: string;
  jobName: string;
  status: string;
  /** Every blocker on this job, most-clearable first. */
  blockers: Blocker[];
  /** The single blocker that must clear first (the least clearable one). */
  critical: Blocker;
  /** True when every blocker is `auto` or `one_action` — the job can move this tick. */
  unblockableNow: boolean;
}

export interface DependencyGraph {
  /** Every blocked job, ordered by how close it is to moving. */
  blocked: BlockedJob[];
  /** Jobs that are not blocked and not done. */
  running: string[];
  /** Declared edges: jobId → the job ids it depends on. */
  edges: Array<{ from: string; to: string }>;
  /** Jobs that are `done` — a dependency on one of these is satisfied. */
  done: string[];
  /** Counts by blocker kind. */
  counts: Record<BlockerKind, number>;
  /** Plain-words summary; never claims more than the state proves. */
  line: string;
}

const CLEAR_ORDER: Record<Clearability, number> = { auto: 0, one_action: 1, needs_work: 2 };

/** A run still `dispatched` past the deadline, if any. */
function overdueRun(job: GraphJob, nowMs: number): { id: string; stage: string; startedAt: number } | null {
  for (const run of job.runs ?? []) {
    if (run.status !== 'dispatched') continue;
    if (nowMs - run.startedAt > DISPATCH_DEADLINE_MS) return run;
  }
  return null;
}

/** The live approval for a job + stage, if one exists. */
function approvalFor(
  approvals: GraphApproval[],
  jobId: string,
  stage: string,
): GraphApproval | undefined {
  // Newest first: a re-request after a denial supersedes the old record.
  for (let i = approvals.length - 1; i >= 0; i--) {
    const a = approvals[i];
    if (a.jobId === jobId && a.stage === stage && !a.expiredAt) return a;
  }
  return undefined;
}

/**
 * Build the dependency graph and the per-job blocker list.
 *
 * Pure: reads the jobs, the approvals and a clock. Never mutates, never
 * dispatches. A job with no blocker is `running`; a job with any blocker is
 * `blocked`, and its `critical` blocker is the least clearable one — the one
 * that has to go first.
 */
export function buildDependencyGraph(
  jobs: GraphJob[],
  approvals: GraphApproval[],
  nowMs: number,
): DependencyGraph {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const done = jobs.filter((j) => j.status === 'done').map((j) => j.id);
  const doneSet = new Set(done);
  const edges: Array<{ from: string; to: string }> = [];
  const blocked: BlockedJob[] = [];
  const running: string[] = [];
  const counts: Record<BlockerKind, number> = {
    approval_pending: 0,
    approval_denied: 0,
    approval_ready: 0,
    dispatch_overdue: 0,
    paused: 0,
    failed: 0,
    dependency_open: 0,
    dependency_missing: 0,
  };

  for (const job of jobs) {
    const blockers: Blocker[] = [];
    const stage = job.currentStage ?? null;

    // Declared dependencies first: a job whose dependency is not done cannot
    // move whatever its own status says.
    for (const dep of job.dependsOn ?? []) {
      edges.push({ from: job.id, to: dep });
      if (!byId.has(dep)) {
        blockers.push({
          kind: 'dependency_missing',
          jobId: job.id,
          dependsOn: dep,
          clearability: 'needs_work',
          line: `depends on "${dep}", which is not in the runner state — the dependency was deleted or never created`,
        });
      } else if (!doneSet.has(dep)) {
        const depJob = byId.get(dep)!;
        blockers.push({
          kind: 'dependency_open',
          jobId: job.id,
          dependsOn: dep,
          clearability: 'needs_work',
          line: `depends on "${depJob.name}" (${depJob.status}), which is not done`,
        });
      }
    }

    // The job's own recorded state.
    if (job.status === 'paused') {
      blockers.push({
        kind: 'paused',
        jobId: job.id,
        clearability: 'one_action',
        line: 'paused by hand — resume it to let the next tick fire its stage',
      });
    } else if (job.status === 'failed') {
      blockers.push({
        kind: 'failed',
        jobId: job.id,
        clearability: 'needs_work',
        line: 'failed and needs attention — per the failure path this goes back to Dreamz as a problem dream, not a re-run',
      });
    } else if (job.status === 'awaiting_approval' && stage) {
      const approval = approvalFor(approvals, job.id, stage);
      if (!approval) {
        blockers.push({
          kind: 'approval_pending',
          jobId: job.id,
          stage,
          clearability: 'needs_work',
          line: `parked on "${stage}" with no live approval record — the Reviewer has not been asked yet`,
        });
      } else if (approval.status === 'denied') {
        blockers.push({
          kind: 'approval_denied',
          jobId: job.id,
          stage,
          approvalId: approval.id,
          clearability: 'needs_work',
          line: `"${stage}" was denied — fix the work and request again, or send it back to Dreamz`,
        });
      } else if (approval.status === 'approved' && approval.consumedAt === null) {
        blockers.push({
          kind: 'approval_ready',
          jobId: job.id,
          stage,
          approvalId: approval.id,
          clearability: 'auto',
          line: `"${stage}" is approved and unconsumed — the next tick starts it with no action`,
        });
      } else {
        blockers.push({
          kind: 'approval_pending',
          jobId: job.id,
          stage,
          approvalId: approval.id,
          clearability: 'needs_work',
          line: `"${stage}" is waiting on the Reviewer's decision`,
        });
      }
    }

    const hung = overdueRun(job, nowMs);
    if (hung) {
      blockers.push({
        kind: 'dispatch_overdue',
        jobId: job.id,
        stage: hung.stage,
        runId: hung.id,
        clearability: 'one_action',
        line: `run ${hung.id} on "${hung.stage}" has been dispatched for ${Math.round((nowMs - hung.startedAt) / 60_000)} min (deadline ${DISPATCH_DEADLINE_MS / 60_000} min) — the process that held it is gone; reap it`,
      });
    }

    if (blockers.length === 0) {
      // A done job is finished, not running: it is counted in `done` only.
      if (job.status !== 'done') running.push(job.id);
      continue;
    }
    for (const b of blockers) counts[b.kind] += 1;
    const sorted = [...blockers].sort((a, b) => CLEAR_ORDER[a.clearability] - CLEAR_ORDER[b.clearability]);
    const critical = [...blockers].sort((a, b) => CLEAR_ORDER[b.clearability] - CLEAR_ORDER[a.clearability])[0];
    blocked.push({
      jobId: job.id,
      jobName: job.name,
      status: job.status,
      blockers: sorted,
      critical,
      unblockableNow: blockers.every((b) => b.clearability !== 'needs_work'),
    });
  }

  // Most-clearable first: a job one action from moving is the best next move.
  blocked.sort((a, b) => {
    if (a.unblockableNow !== b.unblockableNow) return a.unblockableNow ? -1 : 1;
    return CLEAR_ORDER[a.critical.clearability] - CLEAR_ORDER[b.critical.clearability];
  });

  const nowCount = blocked.filter((b) => b.unblockableNow).length;
  const line =
    blocked.length === 0
      ? `No blocked jobs — ${running.length} job${running.length === 1 ? '' : 's'} running, ${done.length} done.`
      : `${blocked.length} blocked job${blocked.length === 1 ? '' : 's'}: ${nowCount} can move with no new work, ` +
        `${blocked.length - nowCount} need a fix or a decision. ${running.length} running, ${done.length} done.`;

  return { blocked, running, edges, done, counts, line };
}

/**
 * The jobs that would move if one specific blocker were cleared — the
 * "unblock" half of the name. Given a job id whose blocker is about to be
 * cleared, return the jobs that were waiting on it (declared dependents) and
 * would then have no remaining `dependency_open` blocker.
 *
 * This is what makes the graph useful rather than a list: clearing one job
 * can free several, and this says which.
 */
export function unblocksWhenCleared(graph: DependencyGraph, jobId: string): string[] {
  const dependents = graph.edges.filter((e) => e.to === jobId).map((e) => e.from);
  const out: string[] = [];
  for (const dep of dependents) {
    const entry = graph.blocked.find((b) => b.jobId === dep);
    if (!entry) continue;
    // Only count it as freed when the dependency was its *only* open blocker.
    const otherOpen = entry.blockers.filter(
      (b) => !(b.kind === 'dependency_open' && b.dependsOn === jobId),
    );
    if (otherOpen.length === 0) out.push(dep);
  }
  return out;
}

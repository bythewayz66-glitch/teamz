/**
 * One runner tick with the rhythm rules applied (Phase 0, part 2).
 *
 * `processDueWithRhythm` wraps `processDue` without editing it: it applies the
 * rules in runner-rhythm.ts to the state before the tick, orders the jobs
 * fairly, and wraps the dispatch so a provider's out-of-credits refusal is a
 * failed run. The live runner calls this instead of `processDue`.
 */

import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
  assessDispatchSlots,
  countDueProductJobs,
  DISPATCH_TIMEOUT_MS,
  loadRunnerState,
  processDue,
  RESCUE_BACKOFF_MAX_MS,
  saveRunnerState,
  sendStuckJobToDreamz,
  type ProcessDueResult,
  type RateLimitEvent,
  type RunnerDeps,
  type RunnerState,
  type TickHalf,
} from './runner-lib';
import { currentStage, parkForApproval, pauseJob, resumeJob } from '../src/lib/jobs';
import { decideApprovalByMechanicalGate, requestApproval } from '../src/lib/governance';
import { checkStagedPatch, type PatchTestEvidence } from '../src/lib/patchGate';
import { expireDispatchedRuns } from './job-lifecycle';
import { canReask } from '../src/lib/approvalReaskCap';
import { classifyFailure, type FailureVerdict } from '../src/lib/failureTaxonomy';
import { quotaState, type JudgmentRecord } from '../src/lib/reviewerQuota';
import { checkIntake } from '../src/lib/jobIntake';
import {
  assertNotCreditRefusal,
  creditExhaustedProviders,
  estimateDrainMs,
  expireStaleApprovals,
  expireStaleBackoff,
  markOutOfCredits,
  pickJobsToStart,
  reapOrphanedRuns,
  reportStaleParkedJobs,
  type RhythmEvent,
} from './runner-rhythm';

/** RunnerDeps plus the hook the live runner uses to put rhythm events in the telemetry log. */
export type TickDeps = RunnerDeps & {
  onRhythmEvent?: (type: string, fields: Record<string, unknown>) => void;
  /**
   * Where staged patches live. Defaults to `PATCH_DIR` (the directory the
   * staging endpoint writes and the governed push script reads). Injectable
   * so a test can point the gate at a temp dir instead of the live one.
   */
  patchDir?: string;
  /** Where `run-patch-tests.py` writes evidence. Defaults to `PATCH_TEST_EVIDENCE_DIR`. */
  patchEvidenceDir?: string;
  /**
   * Budget gate (Batch 5 `budgetGate`), consulted before every dispatch.
   * Returns null when no approved budget applies to the agent. The live
   * runner supplies it from the metering ledger; every other caller omits
   * it, so an absent gate never blocks anything.
   */
  budgetGate?: (agentId: string, nowMs: number) => { allowed: boolean; reason: string } | null;
};

/** Parked-job reports already made by this process (see reportStaleParkedJobs). */
const parkedNoted = new Map<string, number>();

/**
 * Runner boot: nothing can be in flight in a process that just started, so
 * every run still `dispatched` on disk is an orphan of the previous process.
 * Fail them and save, so the jobs they were holding run on the first tick.
 */
export function reapOrphansOnDisk(path: string, nowMs: number): RhythmEvent[] {
  const { state } = loadRunnerState(path);
  const events = reapOrphanedRuns(state, nowMs, 0);
  if (events.length > 0) saveRunnerState(path, state);
  return events;
}

/**
 * Read the test evidence `run-patch-tests.py` wrote for a job, if any.
 *
 * The evidence file is `<evidenceDir>/<jobId>.json` and carries the SHA-256 of
 * the exact patch it was produced against. A missing or unreadable file is
 * `null` — the gate then denies a code patch with `missing-test-evidence`,
 * which is the safe default (deny rather than spend a Reviewer judgment on an
 * unverified code patch). A malformed file is also `null`, never a pass.
 */
export function readPatchTestEvidence(
  evidenceDir: string,
  jobId: string,
): PatchTestEvidence | null {
  const path = join(evidenceDir, `${jobId}.json`);
  if (!existsSync(path)) return null;
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as Partial<PatchTestEvidence>;
    if (typeof raw.jobId !== 'string' || typeof raw.passed !== 'boolean') return null;
    return {
      jobId: raw.jobId,
      passed: raw.passed,
      summary: typeof raw.summary === 'string' ? raw.summary : undefined,
      patchSha256: typeof raw.patchSha256 === 'string' ? raw.patchSha256 : undefined,
      ranAt: typeof raw.ranAt === 'number' ? raw.ranAt : undefined,
    };
  } catch {
    return null;
  }
}

/**
 * Parse a patch's `stagedAt` (an ISO string, as `stage_patch` writes it) into
 * epoch ms. Anything unparseable is `undefined`, which the gate treats as
 * "unknown" and does not use to reject evidence — the hash check still binds
 * the evidence to the exact patch, so an unknown stage time never loosens it.
 */
export function parseStagedAt(value: unknown): number | undefined {
  if (typeof value !== 'string' || !value) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : undefined;
}

/**
 * The mechanical patch gate, applied to the state BEFORE `processDue` runs.
 *
 * `Teamily.md` §6 documents this gate: for the push (`upgrade`) stage it
 * checks the staged patch exists, is well-formed, applies cleanly (`oldText`
 * exactly once, ≤ 50 lines, no blocked path), and — for code — carries test
 * evidence; a mechanical denial is recorded with `decidedBy:
 * 'mechanical-gate'` and never reaches the Reviewer. The behaviour was
 * documented but the code was not in the repo, so every malformed or
 * unverifiable patch still cost a Reviewer dispatch — the scarcest resource
 * in the loop (5 judgments per reviewer per rolling hour).
 *
 * Running it here, as a pre-tick sweep, keeps `processDue` untouched: a job
 * whose staged patch fails the gate is denied and parked before the tick can
 * dispatch its Reviewer, so the Reviewer never sees a patch that cannot even
 * be applied. A job with no staged patch is left alone (the push stage then
 * proceeds as before and the Reviewer sees NOTHING-TO-PUSH). The gate never
 * approves anything: a patch that passes still goes to the Reviewer.
 *
 * Returns one line per denial, for the tick log.
 */
export function applyPatchGate(
  state: RunnerState,
  patchDir: string,
  nowMs: number,
  evidenceDir: string = process.env.PATCH_TEST_EVIDENCE_DIR ?? '/var/lib/teamz-runner/patch-tests',
): string[] {
  const lines: string[] = [];
  for (const job of state.jobs) {
    const plan = currentStage(job);
    if (!plan || plan.stage !== 'upgrade') continue;
    if (job.status !== 'active' && job.status !== 'awaiting_approval') continue;
    const patchPath = join(patchDir, `${job.id}.json`);
    if (!existsSync(patchPath)) continue;
    let patch: unknown;
    let patchBytes: Buffer;
    try {
      patchBytes = readFileSync(patchPath);
      patch = JSON.parse(patchBytes.toString('utf-8'));
    } catch (err) {
      // A corrupt patch is loud, never silently skipped (push-mem20.py's rule).
      lines.push(
        `job ${job.name} / upgrade: mechanical gate could not read ${patchPath} — ${err instanceof Error ? err.message : String(err)}`,
      );
      continue;
    }
    // Read the target file from the job's workdir; unreadable → null, which
    // the gate reports as `file-unreadable` (a denial the agent can act on).
    let fileContents: string | null = null;
    const rel = (patch as { file?: unknown })?.file;
    if (job.workdir && typeof rel === 'string' && rel && !rel.startsWith('/') && !rel.includes('..')) {
      try {
        fileContents = readFileSync(join(job.workdir, rel), 'utf-8');
      } catch {
        fileContents = null;
      }
    }
    const gate = checkStagedPatch(patch, fileContents, {
      // Bind the evidence to THIS patch: a passing run for an earlier patch
      // must never let a later, broken one through.
      patchSha256: createHash('sha256').update(patchBytes).digest('hex'),
      stagedAt: parseStagedAt((patch as { stagedAt?: unknown })?.stagedAt),
      testEvidence: readPatchTestEvidence(evidenceDir, job.id),
    });
    if (gate.ok) continue;
    const req = requestApproval(
      job.id,
      job.name,
      plan.stage,
      `Stage "${plan.stage}" of "${job.name}" needs a decision: staged patch failed the mechanical gate`,
      nowMs,
    );
    state.approvals = [...state.approvals, decideApprovalByMechanicalGate(req, gate.reason, nowMs)];
    state.jobs = state.jobs.map((j) => (j.id === job.id ? parkForApproval(j, nowMs) : j));
    lines.push(`job ${job.name} / upgrade: DENIED by mechanical gate — ${gate.reason}`);
  }
  return lines;
}

export async function processDueWithRhythm(
  input: RunnerState,
  now: Date,
  deps: TickDeps,
  opts: { only?: TickHalf } = {},
): Promise<ProcessDueResult> {
  const nowMs = now.getTime();
  const state: RunnerState = structuredClone(input);
  const events: RhythmEvent[] = [];

  /**
   * Batch 5 gates, run before the tick so they change what the tick can do
   * rather than describing it afterwards.
   *
   * `jobIntake` — one job per real need: a job whose normalised name,
   * channel and stage chain match an earlier job created inside the window
   * is reported here, so a duplicate is visible in the log and the
   * telemetry instead of silently doubling Reviewer load, slots and burn.
   * It reports; it does not pause, because pausing work a human created is
   * not a decision this wrapper gets to make.
   *
   * `reviewerQuota` — the 5/hour meter: when the Reviewer's quota is spent,
   * the tick is told the exact moment a slot frees instead of asking again
   * and burning the dispatch on a refusal.
   */
  const intakeSeen: string[] = [];
  for (const job of state.jobs) {
    const intake = checkIntake(
      {
        name: job.name,
        channelId: job.channelId,
        stages: job.stages.map((s) => ({ stage: s.stage, agentId: s.agentId })),
      },
      state.jobs
        .filter((j) => j.id !== job.id && j.createdAt < job.createdAt)
        .map((j) => ({
          id: j.id,
          name: j.name,
          channelId: j.channelId,
          stages: j.stages.map((s) => ({ stage: s.stage, agentId: s.agentId })),
          createdAt: j.createdAt,
        })),
      nowMs,
    );
    if (intake.duplicate) intakeSeen.push(`job ${job.name} (${job.id}) — ${intake.reason}`);
  }
  if (intakeSeen.length > 0) {
    events.push({
      type: 'job_intake_duplicate',
      line: `intake: ${intakeSeen.length} job(s) duplicate an earlier job inside the window — ${intakeSeen[0]}`,
      fields: { count: intakeSeen.length, duplicates: intakeSeen.slice(0, 10) },
    });
  }
  const reviewerRecords: JudgmentRecord[] = [];
  for (const [reviewerId, stamps] of Object.entries(state.judgmentCalls)) {
    for (const at of stamps) reviewerRecords.push({ reviewerId, at });
  }
  for (const reviewerId of Object.keys(state.judgmentCalls)) {
    const q = quotaState(reviewerRecords, reviewerId, nowMs);
    if (!q.allowed) {
      events.push({
        type: 'reviewer_quota',
        line: `reviewer ${reviewerId}: ${q.reason} — next slot ${new Date(q.nextSlotAt ?? nowMs).toISOString()}`,
        fields: { reviewerId, used: q.used, cap: q.cap, nextSlotAt: q.nextSlotAt },
      });
    }
  }

  const reaped = reapOrphanedRuns(state, nowMs);
  events.push(...reaped);
  // The dispatch-timeout rule (job-lifecycle-timeout primitive): a run whose
  // process is alive but whose agent never answered is not an orphan — it
  // blew its budget and must fail at the job's own timeout (default 30 min),
  // not wait for the 2 h orphan backstop. Runs with no startedAt are left
  // alone, never failed on missing evidence.
  events.push(...expireDispatchedRuns(state, nowMs));
  // Stuck-job rule (Jesse, Dec 4 2026): an orphaned run is a stuck job —
  // send it to Dreamz and move on. The reaped run is already failed, so
  // the stage would retry on the next tick; park the job 'paused' instead
  // (never auto-resumed) so it cannot tight-loop, and let Dreamz dream
  // about the blocker. Fire-and-forget: the need write never blocks the
  // tick and never waits for a reply.
  for (const e of reaped) {
    const job = state.jobs.find((j) => j.id === e.fields.jobId);
    if (!job) continue;
    const stage = String(e.fields.stage ?? '');
    const file = sendStuckJobToDreamz(
      deps.needsDir,
      job,
      stage,
      `orphaned run reaped after ${String(e.fields.ageMin ?? '?')} min — the runner that started it is gone`,
      nowMs,
      deps.log,
    );
    state.jobs = state.jobs.map((j) => (j.id === job.id ? pauseJob(job, nowMs) : j));
    events.push({
      type: 'stuck_to_dreamz',
      line: `job ${job.name} / ${stage}: STUCK (orphaned run) — sent to Dreamz${file ? ` (need ${file})` : ''} — parked, machine moves on`,
      fields: { jobId: job.id, stage },
    });
  }
  const expired = expireStaleApprovals(state, nowMs);
  events.push(...expired);
  // processDue resumes a transiently parked job (no pending or denied request
  // for its stage) but counts an expired request as still pending. Apply the
  // same rule here with expired requests ignored, so a job parked behind a
  // request that expired, now or on an earlier tick, asks the Reviewer again.
  //
  // Approval re-ask cap (Batch 5 `approvalReaskCap`): that re-ask is a
  // livelock for a stage nobody answers — expire → re-ask → expire, each
  // cycle spending a Reviewer judgment out of the 5/hour quota. Past the cap
  // the job is NOT resumed; it stays parked and the reason names the moment a
  // slot frees, so the caller escalates instead of retrying blind.
  for (const job of state.jobs) {
    const plan = currentStage(job);
    if (!plan || job.status !== 'awaiting_approval') continue;
    const blocked = state.approvals.some(
      (a) => a.jobId === job.id && a.stage === plan.stage && !a.expiredAt && (a.status === 'pending' || a.status === 'denied'),
    );
    if (blocked) continue;
    const reask = canReask(state.approvals, job.id, plan.stage, nowMs);
    if (!reask.allowed) {
      events.push({
        type: 'approval_reask_capped',
        line: `job ${job.name} / ${plan.stage}: ${reask.reason}`,
        fields: { jobId: job.id, stage: plan.stage, reasks: reask.reasks, nextEligibleAt: reask.nextEligibleAt },
      });
      continue;
    }
    state.jobs = state.jobs.map((j) => (j.id === job.id ? resumeJob(j, nowMs) : j));
  }
  events.push(...reportStaleParkedJobs(state, nowMs, parkedNoted));
  // The mechanical patch gate (Teamily.md §6): deny a malformed or
  // unverifiable staged patch before the tick can spend a Reviewer dispatch
  // on it. Runs on the state, before processDue, so the Reviewer never sees
  // a patch that cannot be applied. PATCH_DIR is the same directory the
  // staging endpoint writes and the governed push script reads.
  for (const line of applyPatchGate(
    state,
    deps.patchDir ?? process.env.PATCH_DIR ?? '/var/lib/teamz-runner/patches',
    nowMs,
    deps.patchEvidenceDir ?? process.env.PATCH_TEST_EVIDENCE_DIR ?? '/var/lib/teamz-runner/patch-tests',
  )) {
    deps.log(line);
  }
  for (const provider of expireStaleBackoff(state.rateLimitBackoff, nowMs, RESCUE_BACKOFF_MAX_MS)) {
    deps.log(`rate-limit rescue: backoff for "${provider}" was quiet past its window — cleared`);
  }
  for (const e of events) {
    deps.log(e.line);
    try {
      deps.onRhythmEvent?.(e.type, e.fields);
    } catch {
      // Telemetry never breaks the tick.
    }
  }

  const due = countDueProductJobs(state, now);
  if (due > 0 && deps.onRhythmEvent) {
    const drainMs = estimateDrainMs(due, assessDispatchSlots(state, now), deps.minDispatchGapMs ?? 0, DISPATCH_TIMEOUT_MS / 2);
    try {
      deps.onRhythmEvent('backlog', { due, drainHours: Math.round((drainMs / 3600000) * 10) / 10 });
    } catch {
      // Telemetry never breaks the tick.
    }
  }

  // processDue starts the first due jobs in array order. Order the array
  // fairly for the tick, then put it back so the file's order never churns.
  const originalOrder = state.jobs.map((j) => j.id);
  state.jobs = pickJobsToStart(state.jobs, state.jobs.length);

  let seenEvents: RateLimitEvent[] = [];
  const { onRhythmEvent: _telemetryOnly, ...runnerDeps } = deps;
  void _telemetryOnly;
  const wrapped: RunnerDeps = {
    ...runnerDeps,
    rateLimitEvents: deps.rateLimitEvents
      ? async () => {
          seenEvents = await deps.rateLimitEvents!();
          return seenEvents;
        }
      : undefined,
    dispatchPrompt: async (agent, prompt, channelId, meta) => {
      let sent = prompt;
      if (agent.id === 'agent-provider-researcher' && prompt.startsWith('RATE-LIMIT RESCUE')) {
        sent = markOutOfCredits(prompt, creditExhaustedProviders(seenEvents, nowMs));
      }
      // Budget gate (Batch 5 `budgetGate`): a limit that actually blocks.
      // Consulted before the dispatch reaches the endpoint, so an agent over
      // an approved budget is refused here instead of showing up as an
      // overage in the health view afterwards. The refusal throws, which the
      // tick records as a failed run — the same path as any dispatch error.
      const budget = deps.budgetGate?.(agent.id, Date.now()) ?? null;
      if (budget && !budget.allowed) {
        throw new Error(`budget gate refused dispatch to ${agent.name}: ${budget.reason}`);
      }
      const reply = await deps.dispatchPrompt(agent, sent, channelId, meta);
      assertNotCreditRefusal(agent.name, reply);
      return reply;
    },
  };
  const out = await processDue(state, now, wrapped, opts);

  const byId = new Map(out.state.jobs.map((j) => [j.id, j]));
  const restored = originalOrder.map((id) => byId.get(id)).filter((j): j is NonNullable<typeof j> => Boolean(j));
  for (const j of out.state.jobs) if (!originalOrder.includes(j.id)) restored.push(j);
  out.state.jobs = restored;

  /**
   * Failure taxonomy (Batch 5 `failureTaxonomy`) — after the tick, every run
   * this tick failed gets a stable code and a route, emitted as telemetry.
   * "Retry it, or send it to Dreamz?" stops being a question answered by
   * reading English in the log: `route: 'dreamz'` is a row an operator can
   * count, and a `retryable: false` failure is one that must not loop.
   */
  const before = new Map<string, string>();
  for (const j of input.jobs) for (const r of j.runs) before.set(r.id, r.status);
  const classified: Array<{ jobId: string; stage: string } & FailureVerdict> = [];
  for (const j of out.state.jobs) {
    for (const r of j.runs) {
      if (r.status !== 'failed') continue;
      if (before.get(r.id) === 'failed') continue;
      const verdict = classifyFailure({
        stage: r.stage,
        failureReason: r.failureReason,
        output: r.output,
      });
      classified.push({ jobId: j.id, stage: r.stage, ...verdict });
      try {
        deps.onRhythmEvent?.('failure_classified', {
          jobId: j.id,
          stage: r.stage,
          code: verdict.code,
          retryable: verdict.retryable,
          route: verdict.route,
        });
      } catch {
        // Telemetry never breaks the tick.
      }
    }
  }
  if (classified.length > 0) {
    events.push({
      type: 'failure_classified',
      line:
        `failure taxonomy: ${classified.length} new failure(s) — ` +
        classified.map((c) => `${c.stage}:${c.code}→${c.route}`).join(', '),
      fields: { count: classified.length, verdicts: classified.slice(0, 10) },
    });
  }
  return { ...out, fired: [...events.map((e) => e.line), ...out.fired] };
}

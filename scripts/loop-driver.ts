/**
 * Loop driver — the state machine for the looped pipeline.
 *
 * Stages, in order, one cycle per invention:
 *   dreamz → teamz → reviewer → github → jnet1 → slack → feedback
 * (`feedback` is the return to dreamz: it seeds the next dream from
 * what just went live, closing the loop.)
 *
 * How it runs: one tick per invocation, driven by cron every 5 minutes
 * on jnet1 (node /opt/teamz-runner/loop-driver.mjs --once). A tick is
 * idempotent: a stage never runs twice for the same invention —
 * completion is recorded in the state file first, and a later tick
 * skips done stages. Concurrent ticks are refused by a pid lock file.
 *
 * Stage ownership (three parallel workers, Dec 2, 2026):
 * - dreamz → teamz → reviewer → github → jnet1 are executed by the
 *   other pipeline pieces. This driver does NOT re-do them. It advances
 *   them from their handoff artifact: a deploy record dropped in the
 *   deploys directory by the deploy step. Intake marks those five
 *   stages done with the record itself as the evidence (SHA + live URL),
 *   so the ledger says what the record claims and where it came from.
 *   Intake also live-verifies the record's live URL right away: a
 *   landing that does not verify is a jnet1 doesn't-work-live failure.
 * - slack is executed by the DAILY DIGEST job (scripts/loop-digest.ts,
 *   19:00 America/Denver): the digest names the cycle, posts once to
 *   #mem20updates, and marks the cycle's slack stage done. This tick
 *   never posts per release — Jesse does not want to be in the loop at
 *   each stage.
 * - feedback is executed by THIS driver: it creates the feedback dream
 *   (loop-feedback.ts, control plane POST /api/dreams) once the digest
 *   has covered the cycle.
 *
 * State lives on jnet1 with the loop, not in a git checkout:
 *   /opt/mem20/store/loop/state/state.json   — the ledger (this file)
 *   /opt/mem20/store/loop/deploys/     — deploy records (*.json)
 *   /opt/mem20/store/loop/failures/    — failure records (*.json)
 *   /opt/mem20/store/loop/digests/     — digest drafts + sent records
 * State is written atomically (temp file + rename) so a killed tick
 * never leaves a half-written ledger.
 *
 * --- FAILURE PATH (Jesse's rule, Dec 2, 2026; contract: the
 * dreamworks-team job spec, section 5) ---
 * When an invention doesn't work, do NOT blind-troubleshoot it. Send
 * the problem back to dreamz: the failure becomes a dream seed (what
 * the invention is, what failed, the error or behaviour), the dreamer
 * dreams the fix, and the fix flows back through the loop as new work
 * (a new invention → a new job with a new id; the failed job is never
 * reopened, never re-run, never edited back to active).
 *
 * On any failure the driver:
 *   1. records the failure evidence (invention, stage, error/behaviour)
 *      in the loop state;
 *   2. creates a problem-dream via POST /api/dreams with a seed carrying
 *      the invention + what failed + the error/behaviour
 *      (loop-feedback.ts: buildProblemDreamSeed / createProblemDream);
 *   3. marks the cycle `awaiting-fix-dream` and never retries the failed
 *      stage — no blind retry, no auto-debug;
 *   4. enforces the job side: the failed job is set to status `failed`
 *      in the Teamz runner state, and a finished one-off job is set
 *      `enabled: false` so the auto-reset rule (commit 2ca413b) cannot
 *      re-cycle it. Enforcement is one batched stop/backup/edit/restart
 *      of the runner per tick, only when something needs changing.
 * The driver never loops on the same failure: each failure is
 * fingerprinted (stage + normalized error/behaviour) and a fingerprint
 * handled once is skipped on every later tick — including when the
 * problem-dream POST itself failed, so a dead control plane cannot spin
 * the loop. A cycle already parked `awaiting-fix-dream` takes no further
 * failure action: one problem dream per cycle; new failures belong to
 * the fix cycle, not the dead one.
 *
 * --- FAILURE TAXONOMY: what counts as a failure at each stage ---
 * Absence of a record is NEVER a failure: runner ticks are slow and a
 * stage that hasn't reported yet is pending, not failed. Only an
 * explicit failure outcome counts. No timeouts are invented by the
 * driver.
 *   dreamz   — the run that should yield the invention fails, the
 *              lineage is hollow, or dream verify fails.
 *   teamz    — the 5-stage chain (design → build → implement → upgrade
 *              → document) fails as a whole: an agent stage command
 *              exits non-zero, a job run reports failure, a test
 *              failure in build/implement, or the document stage
 *              reports acceptance not met. Triggers: a PROBLEM-DREAM
 *              report from a stage agent, or 2+ consecutive failed runs
 *              of the same stage (the runner's uncapped retry is now
 *              blind troubleshooting, and the driver intervenes).
 *   reviewer — the Reviewer verdict is DENIED, with reasons. "Still
 *              awaiting approval" is NOT a failure — it is pending. A
 *              denial goes to TRIAGE REWORK (a different agent, one gate
 *              round), never to the problem-dream path: triage assumes
 *              the invention is good and the assignment was wrong.
 *              The driver records denials and leaves them to triage.
 *   github   — merge conflicts, a push rejected, a merge API error, or
 *              the push step exiting non-zero. (The upgrade stage's
 *              governed push lives here, not under teamz.)
 *   jnet1    — the deploy script exits non-zero, a service restart
 *              fails, or the deployed artifact fails its md5 check.
 *              "Doesn't-work-live" is a jnet1 failure too: the deploy
 *              claimed success but live verification fails.
 *   slack    — the daily digest post fails (webhook missing, unreachable,
 *              or non-2xx). Recorded on the digest entry, not as a
 *              cycle failure: the cycles stay undigested for tomorrow's
 *              digest. No problem dream for a missed briefing.
 *   feedback — POST /api/dreams answers non-2xx or returns no dream_id.
 *
 * --- FAILURE DETECTION: what the driver can and cannot see ---
 * `FAILURE_DETECTION` below maps every stage to its detector. Three
 * detectors exist:
 *   failure-record — a typed JSON record written into the failures
 *     directory by the stage owner (runner/bridge for teamz, deploy
 *     step for github/jnet1/dreamz).
 *   problem-dream-report — a PROBLEM-DREAM report in a stage run's
 *     recorded output (state.json jobs[].runs[].output, first line the
 *     marker `PROBLEM-DREAM: <inventionId>`, then the JSON block of
 *     spec section 5.4). The driver reads the live runner state for
 *     these every tick. Do not rely on channel messages: prompt-stage
 *     replies are recorded as run outputs, not channel rows.
 *   driver-direct — the driver observes the outcome itself because it
 *     makes the call: live verification (GET the deploy record's
 *     live_url at intake; non-2xx, timeout, or a missing live_marker
 *     counts as doesn't-work-live), the feedback/problem dream POST
 *     result, and counting consecutive failed runs in the runner state.
 *     Non-http(s) live URLs are skipped with a note — the driver cannot
 *     verify what it cannot fetch.
 * Stages the driver CANNOT reliably detect alone: dreamz, and the
 * deploy half of jnet1. Why: those run in other systems and the driver
 * has no typed read of their outcomes. The runner-state endpoint does
 * expose per-run stage statuses, but a run's status is the runner's own
 * bookkeeping, its output is free text, and the job-to-invention
 * mapping lives with the bridge worker — so for those stages the driver
 * consumes failure records and PROBLEM-DREAM reports and says so,
 * rather than pretending to watch. Trigger 3 (document stage reports
 * acceptance not met) is enforced only when the document stage files a
 * PROBLEM-DREAM report: free-prose acceptance-not-met without the
 * marker is not machine-detectable, and the driver does not guess at it.
 *
 * --- DECISION ROUTING (Jesse's rule, Dec 2, 2026) ---
 * When a job/stage surfaces a decision, it goes to the Reviewer
 * through the loop's Reviewer stage (the existing approval/Reviewer
 * flow), not to Jesse. That includes the ce 4.0 decisions D1 (self-model
 * defer), D2 (#13 per-module scope-outs), D3 (numpy-only vector backend):
 * they are the Reviewer's call when Teamz reaches them. A decision is
 * NOT a failure: it never becomes a problem dream, never parks a cycle,
 * and never appears in the daily digest as an open question for Jesse.
 * The digest carries meaningful improvements + tomorrow's plan + master
 * decisions only — master decisions being decisions already settled,
 * never questions. Concretely, a job parked `awaiting_approval` is the
 * Reviewer's queue: the driver records the routing (decisions_routed,
 * one entry per job) and leaves the job alone.
 * Dreamz decisions go further (Jesse, Dec 2, 2026 — his last decision
 * on the dreamz system): Jesse makes NO MORE decisions about dreamz.
 * They resolve internally — by the Reviewer (DREAMZ_DECISIONS:
 * reviewer_decides) or by the system's own rules
 * (system_rules_decide) — and are never brought to Jesse. The driver
 * never parks a dreamz decision awaiting Jesse, never creates an
 * approval card or question for him about dreamz, and never routes one
 * to the digest. Pending items awaiting his yes are NOT re-asked: the
 * pocket-library test dream (dream-20261202-051205-4bdc2f) stays unrun,
 * queued behind the grounded reprogram. The driver never touches an
 * existing dream at all — it only creates new ones.
 *
 * --- JOB ENFORCEMENT (the driver is the enforcement point) ---
 * `failed` is terminal in the runner code: startStage refuses it
 * ("failed and needs attention"), isJobDue excludes it (status must be
 * `active`), resumeJob only handles `awaiting_approval`/`paused` — and
 * nothing in the runner ever sets it. So the driver sets it, by the
 * stop/backup/edit/restart state procedure: stop teamz-runner, back
 * up /var/lib/teamz-runner/state.json, edit the job, restart, verify
 * the edit stuck. The same procedure sets `enabled: false` on a
 * finished one-off job (schedule interval 60000, status done): the
 * auto-reset rule would otherwise re-cycle it a minute later. The
 * driver enforces ONLY jobs attributable to a loop cycle (by job id,
 * or by the canonical description "Build the dream invention <id>:");
 * it never touches the other 160+ jobs. Enforcements are batched: one
 * stop/edit/restart per tick, only when something needs changing. An
 * enforcement that fails to apply stays in `pending_enforcements` and
 * is retried next tick; a job that re-cycles after being disabled is
 * surfaced as an error, never silently re-disabled mid-cycle.
 *
 * Usage:
 *   node loop-driver.mjs --once [--state-dir DIR] [--deploys-dir DIR]
 *     [--failures-dir DIR] [--needs-dir DIR] [--dreams-dir DIR]
 *     [--control-plane URL]
 *     [--runner-state URL] [--skip-runner-state] [--dry-run]
 * `--dry-run` prints what a tick would do and writes nothing, posts
 * nothing, creates no dream, and edits no runner state.
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { parseDeployRecord, type DeployRecord } from './loop-records';
import {
  buildProblemDreamSeed,
  createFeedbackDream,
  createNeedDream,
  createProblemDream,
  getDreamIterations,
  getIdleStats,
  parseNeedFile,
  startDreamRun,
  stuckJobToProblemFailure,
  type DreamRun,
  type Mem20Need,
  type ProblemFailure,
} from './loop-feedback';

export const LOOP_STAGES = [
  'dreamz',
  'teamz',
  'reviewer',
  'github',
  'jnet1',
  'slack',
  'feedback',
] as const;

export type LoopStage = (typeof LOOP_STAGES)[number];

/** Stages the driver tick executes itself (slack is executed by the digest job). */
export const DRIVER_STAGES: LoopStage[] = ['feedback'];

export type StageStatus = 'pending' | 'done' | 'failed';

export interface StageEntry {
  status: StageStatus;
  /** ISO timestamp of the last transition, or null when never attempted. */
  at: string | null;
  /** What happened: evidence, error, or the artifact that advanced it. */
  detail: string;
}

export type CycleStatus = 'open' | 'awaiting-fix-dream' | 'complete';

/** A decision the driver routed to the Reviewer (audit trail, one entry per job). */
export interface RoutedDecision {
  job_id: string;
  at: string;
  note: string;
}

/**
 * Decision routing (Jesse, Dec 2, 2026): a decision surfaced by a
 * job/stage goes to the Reviewer through the loop's Reviewer stage,
 * never to Jesse. Decisions are not failures and never appear in the
 * daily digest as open questions.
 */
export const DECISION_ROUTING = {
  route: 'reviewer',
  via: 'the loop Reviewer stage (the existing approval/Reviewer flow)',
  never: 'jesse',
  decisions_are_not_failures: true,
  digest_rule: 'the daily digest never carries decisions as open questions for Jesse',
} as const;

/**
 * Dreamz decisions (Jesse, Dec 2, 2026 — his last decision on the
 * dreamz system): Jesse makes NO MORE decisions about dreamz. Every
 * dreamz decision resolves internally — by the Reviewer or by the
 * system's own rules — and is never brought to Jesse. The driver never
 * parks a dreamz decision awaiting Jesse, never creates an approval
 * card or question for him about dreamz, and never routes a dreamz
 * decision to the digest as an open question. The digest stays
 * informational only.
 *
 * Who decides what:
 * - The Reviewer decides: whether an invention is accepted for building
 *   (the invention→job bridge gates on Reviewer approval); scope and
 *   architecture calls that change what gets built — ce 4.0 D1 (the
 *   self-model/affective/procedural defer), D2 (the #13 per-module
 *   scope-outs), D3 (the numpy-only vector backend); whether a failed
 *   invention's fix is good enough to re-enter the loop.
 * - The system's own rules decide: dream scheduling and cadence (idle
 *   turns, the dream lock); seed selection (the grounded-dreamer corpus
 *   rules); scoring thresholds (fidelity/omission acceptance in the
 *   engine); hollow-lineage refusal (the engine refuses to promote a
 *   hollow dream); which series/corpus the dreamer reads.
 * - Jesse decides: nothing about dreamz anymore. His only touchpoint is
 *   the daily briefing, informational only.
 *
 * Pending dreamz items that were awaiting his yes are NOT re-asked. The
 * pocket-library test dream (dream-20261202-051205-4bdc2f) stays as it
 * is — unrun, queued behind the grounded reprogram — and is never
 * re-asked. The driver never edits or asks about a pre-existing dream,
 * and never re-asks one. It creates new dreams (feedback, problem,
 * stuck-job, need) via POST /api/dreams — and it starts RUNS only for
 * the dreams it created itself (loop-feedback.ts: startDreamRun),
 * because a created-but-never-run dream sits at 0 iterations forever:
 * idle dreaming creates its own dreams and never picks up unrun ones.
 * Run-starting queues behind the single-run lock and never preempts a
 * live run.
 *
 * --- ORCHESTRATOR-SEEDS-DREAMZ (Jesse, Dec 3, 2026) ---
 * "have the orchestrator seed some of her dreams with mem20 needs or
 * jobs he cant get through, let mem20 be part of the loop." Dreamz is
 * the loop's problem-solver for stuck work, not just an idea generator.
 *
 * Design: the LOOP DRIVER seeds, not the Orchestrator directly. The
 * Orchestrator has no dream tool, fetch_url refuses localhost, and a
 * shell+curl seed from him would be an LLM judgment call with no dedup,
 * no rate limit, and no audit trail. The driver already has every
 * detector and the control-plane client, deterministically. The
 * Orchestrator stays triage owner + dreamwork oversight (already named
 * in dreamwork jobs) and writes mem20 needs to the needs inbox; the
 * driver seeds them. Two sources, both dream-only:
 *   1. STUCK JOBS (step 3e): active + enabled jobs in no loop cycle
 *      with 2+ consecutive failed runs of the same stage (the loop's
 *      existing trigger-2 shape). The stuck job is NOT marked failed —
 *      it stays active, triage keeps its path, and the dream's fix
 *      returns as a new invention → a new job. Fingerprint dedup per
 *      job (stage + normalized last error); re-seed only on a NEW
 *      fingerprint. At most 1 new stuck-job dream per tick.
 *   2. MEM20 NEEDS (step 3f): JSON files in
 *      /opt/mem20/store/loop/needs/ — {"need", "source", "at",
 *      "job_id"?} — written by the Orchestrator (his live system prompt
 *      carries the rule; shell runs as teamz, the dir is group-writable
 *      by teamz). Malformed files are left in place and reported, never
 *      seeded. At most 1 need dream per tick, oldest first; a seeded
 *      need moves to needs/done/ with the dream_id recorded.
 * Runs (step 4b): at most 1 run started per tick, only when idle-stats
 * shows no active run, 2 iterations. The same queue picks up pending
 * feedback dreams (a cycle's feedback_dream_id with <2 iterations).
 * The two Dec 2 feedback dreams (4e6faa, eb4b1b) predate the
 * feedback_dream_id field and are started by hand, not by the driver.
 * The 128 active "(future)" v4.0-era jobs with no run in 24h+ are
 * queued, NOT stuck — they are never seeded. Awaiting-approval jobs
 * (incl. the 4 denied-upgrade jobs) are triage rework, never dreams.
 *
 * --- DREAMWORK JOBS FIRST IN LINE (Jesse, Dec 3, 2026) ---
 * "Her inventions should be being put first in line." Before this,
 * dreamwork jobs were created by hand through the bridge CLI
 * (scripts/dream-bridge/dream_bridge.py) — nothing created them
 * automatically, so the 37 inventions the dreamer dreamed on her own
 * on Dec 3 sat unbuilt while the runner worked the backlog. Now the
 * driver creates them: step 3g scans the dream store
 * (/opt/mem20/store/dreams/<dream-id>/lineage.json) for inventions with no
 * Teamz job yet (dedup is the job id, job-dreamwork-<slug>), builds
 * the job record with the bridge (the single source of truth for the
 * job shape — the driver never duplicates it), and front-inserts it
 * behind the election ballots through the step-5 enforcement window
 * (one stop/edit/restart per tick). Scope, per Jesse Dec 3, 2026:
 * ONLY the dreamer's own inventions auto-create — the 12 dreams Jesse
 * hand-seeded (JESSE_SEEDED_DREAM_IDS) are skipped by id, because no
 * lineage field separates them from own-invention dreams (seed_source
 * is null for Jesse-seeded dreams and {} for both the Jesse-seeded
 * polyglot dream and the own-invention problem dreams, verified live).
 * Grounded, idle, and loop-feedback problem dreams still flow through. At most 1 new dreamwork job per
 * tick, oldest dream first — the same rate limit shape as the stuck
 * and need seeding. The insert index is recomputed from the freshly
 * read runner state at apply time (first job that is not a ballot
 * job), so a ballot that moved mid-tick cannot misplace the insert.
 * The driver never touches a ballot job: inserts go after the leading
 * ballot block and never edit, move, disable, or delete one.
 */
export const DREAMZ_DECISIONS = {
  reviewer_decides: [
    'whether an invention is accepted for building',
    'ce 4.0 D1: self-model/affective/procedural defer',
    'ce 4.0 D2: #13 per-module scope-outs',
    'ce 4.0 D3: numpy-only vector backend',
    'whether a failed invention fix is good enough to re-enter the loop',
  ],
  system_rules_decide: [
    'dream scheduling and cadence (idle turns, the dream lock)',
    'seed selection (grounded-dreamer corpus rules)',
    'scoring thresholds (fidelity/omission acceptance)',
    'hollow-lineage refusal',
    'which series/corpus the dreamer reads',
  ],
  jesse_decides: [] as string[],
  never_reask: ['dream-20261202-051205-4bdc2f'],
} as const;

/** Failure evidence as recorded on a parked cycle. */
export interface CycleFailure {
  stage: LoopStage;
  /** Team sub-stage when the failure came from the 5-stage chain (design/build/implement/upgrade/document). */
  sub_stage: string | null;
  error: string;
  behaviour: string;
  evidence: string[];
  reported_at: string;
  /** stage + normalized error/behaviour; handled once, never re-handled. */
  fingerprint: string;
  /** Problem dream created for this failure; null when that POST failed. */
  problem_dream_id: string | null;
}

export interface Cycle {
  record_id: string;
  invention_id: string;
  /** Dream the invention came from, when known. */
  dream_id: string | null;
  title: string;
  live_url: string;
  live_marker: string | null;
  /** Teamz job id that built this invention, when known. */
  job_id: string | null;
  /** Problem dream this cycle's landing fixes, when it is fix work. */
  fixes_problem_dream_id: string | null;
  /** ISO timestamp when the landing was live-verified, or null when not yet verified. */
  live_verified_at: string | null;
  /** ISO timestamp when a finished one-off job was set enabled:false, or null. */
  one_off_disabled_at: string | null;
  /** Reviewer-denial fingerprints routed to triage (logged once, no problem dream). */
  triage_noted: string[];
  /** Decisions routed to the Reviewer for this cycle (audit trail). */
  decisions_routed: RoutedDecision[];
  /** Full deploy record this cycle came from; null for shell cycles built from a failure record. */
  record: DeployRecord | null;
  status: CycleStatus;
  stages: Record<LoopStage, StageEntry>;
  failure: CycleFailure | null;
  problem_dream_id: string | null;
  /** Feedback dream this cycle created, or null when none yet. */
  feedback_dream_id: string | null;
  handled_fingerprints: string[];
  /** ISO timestamp when feedback completed, or null while the cycle is open. */
  completed_at: string | null;
}

/** One digest run, as recorded in the ledger. */
export interface DigestRecord {
  date: string;
  posted_at: string;
  posted: boolean;
  cycle_ids: string[];
  error: string | null;
}

/** A runner-state edit waiting to be applied (retried next tick on failure). */
export interface PendingEnforcement {
  job_id: string;
  status?: 'failed';
  enabled?: boolean;
  reason: string;
  first_seen: string;
}

/** One stuck-job seed the driver created: dedup + audit trail, keyed by job id. */
export interface StuckSeed {
  job_id: string;
  stage: string;
  consecutive: number;
  /** stage + normalized last error; a new fingerprint re-seeds. */
  fingerprint: string;
  dream_id: string;
  seeded_at: string;
}

/** A driver-seeded dream waiting for (or in) a run. */
export interface PendingDreamRun {
  dream_id: string;
  /** What seeded it: a stuck job, a mem20 need, or a cycle's feedback dream. */
  kind: 'stuck-job' | 'need' | 'feedback';
  job_id: string | null;
  seeded_at: string;
  started_at: string | null;
  run_job_id: string | null;
  status: 'pending' | 'running' | 'done' | 'skipped';
  /** Why skipped, when the control plane refused the start. */
  note: string;
}

export interface TickSummary {
  at: string;
  records_seen: number;
  cycles_new: number;
  failures_handled: number;
  problem_dreams_created: number;
  problem_reports_seen: number;
  jobs_failed: number;
  jobs_disabled: number;
  notified: number;
  feedback_created: number;
  /** Stuck jobs detected this tick (step 3e). */
  stuck_jobs_seen: number;
  /** New stuck-job dreams seeded this tick (cap 1). */
  stuck_dreams_seeded: number;
  /** New need dreams seeded this tick (cap 1). */
  need_dreams_seeded: number;
  /** Dream runs started this tick (cap 1). */
  dream_runs_started: number;
  /** Pending runs that reached 2 committed iterations this tick. */
  dream_runs_completed: number;
  /** New dreamwork jobs created this tick (step 3g, cap 1). */
  dreamwork_jobs_created: number;
  errors: string[];
}

/** One dreamwork job the driver created: audit trail, keyed by job id. */
export interface DreamworkCreated {
  job_id: string;
  dream_id: string;
  invention: string;
  created_at: string;
}

export interface LoopState {
  version: 1;
  cycles: Record<string, Cycle>;
  digests: DigestRecord[];
  pending_enforcements: PendingEnforcement[];
  /** Ticks since runner enforcements were last applied (batching — see step 5). */
  enforcement_ticks_since_apply: number;
  /** Stuck-job seeds, keyed by job id (dedup + audit trail). */
  stuck_seeds: Record<string, StuckSeed>;
  /** Driver-seeded dreams waiting for (or in) a run. */
  pending_dream_runs: PendingDreamRun[];
  /** Dreamwork jobs the driver created (step 3g), keyed by job id. */
  dreamwork_created: Record<string, DreamworkCreated>;
  last_tick: TickSummary | null;
}

export const DEFAULT_STATE_DIR = '/opt/mem20/store/loop/state';
export const DEFAULT_DEPLOYS_DIR = '/opt/mem20/store/loop/deploys';
export const DEFAULT_FAILURES_DIR = '/opt/mem20/store/loop/failures';
export const DEFAULT_CONTROL_PLANE = 'http://127.0.0.1:8890';
export const DEFAULT_NEEDS_DIR = '/opt/mem20/store/loop/needs';
/** The dream store the step-3g scan reads (lineage.json per dream). */
export const DEFAULT_DREAMS_DIR = '/opt/mem20/store/dreams';
/** The bridge CLI, the single source of truth for the dreamwork job shape. */
export const DEFAULT_BRIDGE_PATH = '/opt/teamz-runner/dream_bridge.py';
/** Election ballot jobs: dreamwork inserts always land behind these. */
export const BALLOT_JOB_PREFIX = 'job-elect-panel-';
/** Dreamwork jobs, built by the bridge from a dream invention. */
export const DREAMWORK_JOB_PREFIX = 'job-dreamwork-';

/**
 * Dreams Jesse hand-seeded (Dec 1–2, 2026) — the 12 dreams whose
 * inventions he typed himself. Step 3g never auto-creates jobs for
 * these (Jesse, Dec 3, 2026): only the dreamer's OWN inventions
 * auto-create. The two Jesse-seeded jobs the driver already created
 * (Microsale Unit-Economics Gate, Purchase Proof and Refund Desk)
 * stay as-is; this set only gates future auto-creation.
 *
 * Why an explicit id list and not a lineage-field heuristic: there is
 * no field that separates Jesse-seeded dreams from own-invention
 * dreams. Verified live Dec 3, 2026 against /opt/mem20/store/dreams:
 * seed_source is null for the Jesse-seeded first/video dreams AND
 * {} for both the Jesse-seeded polyglot dream and the own-invention
 * problem dreams, and kind is "active" for both — so "skip a
 * non-empty seed_source" would skip nothing Jesse-seeded and would
 * wrongly skip the grounded dreams instead. This list is the same
 * source of truth the dreamer-own-invention watch uses.
 */
export const JESSE_SEEDED_DREAM_IDS: ReadonlySet<string> = new Set([
  'dream-20261201-193348-b0e1ff',
  'dream-20261201-204008-7b7ac8',
  'dream-20261202-051205-4bdc2f',
  'dream-20261202-174828-9c8ad6',
  'dream-20261202-175331-25671f',
  'dream-20261202-182236-81868b',
  'dream-20261202-182107-03dab0',
  'dream-20261202-182107-b8902a',
  'dream-20261202-182107-34df26',
  'dream-20261202-182107-9a472a',
  'dream-20261202-182107-97d297',
  'dream-20261202-182107-9772cb',
]);

/** Consecutive failed runs of one stage that make a job "stuck" (trigger-2 shape). */
export const STUCK_CONSECUTIVE_RUNS = 2;
/** New stuck-job dreams seeded per tick. */
export const MAX_STUCK_DREAMS_PER_TICK = 1;
/** New need dreams seeded per tick. */
export const MAX_NEED_DREAMS_PER_TICK = 1;
/** New dreamwork jobs created per tick (step 3g). */
export const MAX_DREAMWORK_JOBS_PER_TICK = 1;
/** Runner enforcements are batched across ticks: the runner is stopped
 * for every apply, and a stop mid-tick kills in-flight dispatches
 * (the ballot/dreamwork starvation — a restart on nearly every 5-min
 * tick meant no dispatch ever survived a tick). Edits are applied at
 * most once per batch window, or sooner when the edit threshold is hit. */
export const ENFORCEMENT_BATCH_TICKS = 6;
export const ENFORCEMENT_BATCH_MAX_EDITS = 10;
/** Dream runs started per tick. */
export const MAX_DREAM_RUNS_STARTED_PER_TICK = 1;
/** Iterations per driver-started run (a 2-iteration run takes ~70 min). */
export const DREAM_RUN_ITERATIONS = 2;
/** A running run older than this with <2 committed iterations is re-queued. */
export const DREAM_RUN_RETRY_AFTER_MS = 2 * 60 * 60 * 1000;
export const DEFAULT_RUNNER_STATE_URL = 'http://127.0.0.1:8897/runner-state';
export const RUNNER_STATE_PATH = '/var/lib/teamz-runner/state.json';
export const RUNNER_SERVICE = 'teamz-runner';

/**
 * Per-stage failure detection. Every stage has an entry — a test locks
 * that in, so a stage can never silently lack a failure path.
 */
export const FAILURE_DETECTION: Record<
  LoopStage,
  { counts_as: string; detected_by: 'failure-record' | 'problem-dream-report' | 'driver-direct' | 'both' }
> = {
  dreamz: {
    counts_as: 'run fails, lineage hollow, or dream verify fails',
    detected_by: 'failure-record',
  },
  teamz: {
    counts_as:
      '5-stage chain fails as a whole (design/build/implement/upgrade/document); PROBLEM-DREAM report, or 2+ consecutive failed runs of the same stage, or document reports acceptance not met via a report',
    detected_by: 'both',
  },
  reviewer: {
    counts_as:
      'Reviewer verdict DENIED with reasons — routed to TRIAGE REWORK, never the problem-dream path (awaiting approval is pending, not failure)',
    detected_by: 'failure-record',
  },
  github: {
    counts_as: 'merge conflict, push rejected, merge API error, push step non-zero (incl. the upgrade stage governed push)',
    detected_by: 'both',
  },
  jnet1: {
    counts_as: 'deploy script non-zero, service restart fails, md5 mismatch, or live verification fails',
    detected_by: 'both',
  },
  slack: {
    counts_as: 'daily digest post fails (webhook missing, unreachable, or non-2xx) — recorded on the digest entry, cycles stay undigested',
    detected_by: 'driver-direct',
  },
  feedback: {
    counts_as: 'POST /api/dreams non-2xx or no dream_id returned',
    detected_by: 'driver-direct',
  },
};

/** The Dreamworks 5-stage chain (spec section 3.2). */
export const TEAM_SUB_STAGES = ['design', 'build', 'implement', 'upgrade', 'document'] as const;

export type TeamSubStage = (typeof TEAM_SUB_STAGES)[number];

/** Map a team sub-stage to the loop stage its failure parks. */
export function subStageToLoopStage(subStage: string): LoopStage {
  // The upgrade stage runs the governed push: a failure there is a github failure.
  if (subStage === 'upgrade') return 'github';
  return 'teamz';
}

/** A typed failure report, written by a stage owner into the failures dir. */
export interface FailureRecord {
  record_id: string;
  invention_id: string;
  stage: LoopStage;
  title: string;
  /** The error text; empty string when the failure is behaviour-only. */
  error: string;
  /** Observed wrong behaviour; empty string when the failure is error-only. */
  behaviour: string;
  evidence: string[];
  reported_at: string;
  dream_id: string | null;
}

export function emptyState(): LoopState {
  return {
    version: 1,
    cycles: {},
    digests: [],
    pending_enforcements: [],
    enforcement_ticks_since_apply: 0,
    stuck_seeds: {},
    pending_dream_runs: [],
    dreamwork_created: {},
    last_tick: null,
  };
}

function pendingStage(): StageEntry {
  return { status: 'pending', at: null, detail: '' };
}

function doneStage(at: string, detail: string): StageEntry {
  return { status: 'done', at, detail };
}

function failedStage(at: string, detail: string): StageEntry {
  return { status: 'failed', at, detail };
}

/** Validate an unknown JSON value as a FailureRecord. Throws on the first bad field. */
export function parseFailureRecord(value: unknown): FailureRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('failure record must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  for (const field of ['record_id', 'invention_id', 'title', 'reported_at']) {
    if (typeof record[field] !== 'string' || (record[field] as string).trim() === '') {
      throw new Error(`failure record field ${field} must be a non-empty string`);
    }
  }
  if (typeof record['stage'] !== 'string' || !(LOOP_STAGES as readonly string[]).includes(record['stage'])) {
    throw new Error(`failure record field stage must be one of ${LOOP_STAGES.join(', ')}`);
  }
  for (const field of ['error', 'behaviour']) {
    if (typeof record[field] !== 'string') {
      throw new Error(`failure record field ${field} must be a string`);
    }
  }
  if (
    (record['error'] as string).trim() === '' &&
    (record['behaviour'] as string).trim() === ''
  ) {
    throw new Error('failure record needs at least one of error or behaviour');
  }
  if (!Array.isArray(record['evidence'])) {
    throw new Error('failure record field evidence must be an array of strings');
  }
  for (const line of record['evidence']) {
    if (typeof line !== 'string') {
      throw new Error('failure record field evidence must be an array of strings');
    }
  }
  if (Number.isNaN(Date.parse(record['reported_at'] as string))) {
    throw new Error('failure record field reported_at must be an ISO timestamp');
  }
  if (
    record['dream_id'] !== undefined &&
    record['dream_id'] !== null &&
    (typeof record['dream_id'] !== 'string' || (record['dream_id'] as string).trim() === '')
  ) {
    throw new Error('failure record field dream_id must be a string or null');
  }
  return {
    record_id: (record['record_id'] as string).trim(),
    invention_id: (record['invention_id'] as string).trim(),
    stage: record['stage'] as LoopStage,
    title: (record['title'] as string).trim(),
    error: (record['error'] as string).trim(),
    behaviour: (record['behaviour'] as string).trim(),
    evidence: (record['evidence'] as string[]).map((line) => line.trim()).filter(Boolean),
    reported_at: (record['reported_at'] as string).trim(),
    dream_id:
      record['dream_id'] === undefined || record['dream_id'] === null
        ? null
        : (record['dream_id'] as string).trim(),
  };
}

/** Normalize an error/behaviour string for fingerprinting: case, spacing, length. */
export function normalizeFailureText(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim().slice(0, 200);
}

/** Fingerprint of a failure: stage + normalized error (or behaviour when error-only). */
export function failureFingerprint(stage: LoopStage, error: string, behaviour: string): string {
  const text = error.trim() !== '' ? error : behaviour;
  return `${stage}::${normalizeFailureText(text)}`;
}

export function newCycle(record: DeployRecord, at: string): Cycle {
  const upstreamDetail =
    `deploy record ${record.record_id}: ${record.repo}@${record.sha.slice(0, 12)} (${record.branch}), live at ${record.live_url}`;
  const stages = {} as Record<LoopStage, StageEntry>;
  for (const stage of LOOP_STAGES) {
    stages[stage] =
      stage === 'slack' || stage === 'feedback'
        ? pendingStage()
        : doneStage(at, upstreamDetail);
  }
  return {
    record_id: record.record_id,
    invention_id: record.invention_id,
    dream_id: record.dream_id,
    title: record.title,
    live_url: record.live_url,
    live_marker: record.live_marker,
    job_id: record.job_id,
    fixes_problem_dream_id: record.fixes_problem_dream_id,
    live_verified_at: null,
    one_off_disabled_at: null,
    triage_noted: [],
    decisions_routed: [],
    record,
    status: 'open',
    stages,
    failure: null,
    problem_dream_id: null,
    feedback_dream_id: null,
    handled_fingerprints: [],
    completed_at: null,
  };
}

/** Shell cycle for a failure that arrived with no deploy record. */
export function newShellCycle(
  record: { record_id: string; invention_id: string; dream_id: string | null; title: string },
  jobId: string | null,
): Cycle {
  const stages = {} as Record<LoopStage, StageEntry>;
  for (const stage of LOOP_STAGES) {
    stages[stage] = pendingStage();
  }
  return {
    record_id: record.record_id,
    invention_id: record.invention_id,
    dream_id: record.dream_id,
    title: record.title,
    live_url: '',
    live_marker: null,
    job_id: jobId,
    fixes_problem_dream_id: null,
    live_verified_at: null,
    one_off_disabled_at: null,
    triage_noted: [],
    decisions_routed: [],
    record: null,
    status: 'open',
    stages,
    failure: null,
    problem_dream_id: null,
    feedback_dream_id: null,
    handled_fingerprints: [],
    completed_at: null,
  };
}

export function loadState(stateDir: string): LoopState {
  const path = join(stateDir, 'state.json');
  if (!existsSync(path)) return emptyState();
  const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
  if (
    typeof parsed !== 'object' ||
    parsed === null ||
    (parsed as Record<string, unknown>)['version'] !== 1 ||
    typeof (parsed as Record<string, unknown>)['cycles'] !== 'object'
  ) {
    throw new Error(`loop state at ${path} is not a version-1 ledger`);
  }
  const state = parsed as LoopState;
  if (!Array.isArray(state.digests)) state.digests = [];
  if (!Array.isArray(state.pending_enforcements)) state.pending_enforcements = [];
  if (typeof state.enforcement_ticks_since_apply !== 'number') {
    state.enforcement_ticks_since_apply = 0;
  }
  if (typeof state.stuck_seeds !== 'object' || state.stuck_seeds === null) {
    state.stuck_seeds = {};
  }
  if (!Array.isArray(state.pending_dream_runs)) state.pending_dream_runs = [];
  if (typeof state.dreamwork_created !== 'object' || state.dreamwork_created === null) {
    state.dreamwork_created = {};
  }
  // Backfill the feedback_dream_id field on cycles written before it existed.
  for (const cycle of Object.values(state.cycles)) {
    if (cycle.feedback_dream_id === undefined) cycle.feedback_dream_id = null;
  }
  return state;
}

/** Atomic write: temp file in the same directory, then rename. */
export function saveState(stateDir: string, state: LoopState): void {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'state.json');
  const tmp = join(stateDir, `.state.json.tmp.${process.pid}`);
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf-8');
  renameSync(tmp, path);
}

function readJsonDir<T>(
  dir: string,
  parse: (value: unknown) => T,
  errors: string[],
  kind: string,
): T[] {
  if (!existsSync(dir)) return [];
  const out: T[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (!name.endsWith('.json')) continue;
    const path = join(dir, name);
    try {
      out.push(parse(JSON.parse(readFileSync(path, 'utf-8')) as unknown));
    } catch (err) {
      errors.push(
        `${kind} ${name}: ${err instanceof Error ? err.message : String(err)} — skipped, file kept`,
      );
    }
  }
  return out;
}

export interface LiveCheck {
  ok: boolean;
  detail: string;
}

type FetchFn = typeof fetch;

/** GET a live URL and, when a marker is given, require it in the body. */
export async function verifyLive(
  url: string,
  marker: string | null,
  fetchFn: FetchFn = fetch,
): Promise<LiveCheck> {
  if (!/^https?:\/\//.test(url)) {
    return { ok: true, detail: `live URL ${url} is not http(s) — verification skipped` };
  }
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: 'GET',
      signal: AbortSignal.timeout(10_000),
    });
  } catch (err) {
    return {
      ok: false,
      detail: `live verification failed: GET ${url} threw ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!response.ok) {
    return {
      ok: false,
      detail: `live verification failed: GET ${url} returned HTTP ${response.status}`,
    };
  }
  if (marker) {
    const body = await response.text().catch(() => '');
    if (!body.includes(marker)) {
      return {
        ok: false,
        detail: `live verification failed: ${url} returned HTTP ${response.status} but the live marker ${JSON.stringify(marker)} is absent`,
      };
    }
  }
  return { ok: true, detail: `live verification ok: GET ${url} returned HTTP ${response.status}` };
}

// --- PROBLEM-DREAM reports (spec section 5.4) --------------------------------

export interface ProblemDreamReport {
  kind: 'problem-dream';
  jobId: string;
  failedJobId: string;
  inventionId: string;
  invention: string;
  failedStage: TeamSubStage;
  failedAgentId: string;
  runIds: string[];
  whatFailed: string;
  error: string;
  evidence: string[];
  tried: string[];
  suspectedCause: string | null;
  acceptance: string;
  stoppedAt: number;
}

/** Extract the first JSON object in text (string-aware brace matching). */
export function extractJsonObject(text: string): string | null {
  const start = text.indexOf('{');
  if (start < 0) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}

/**
 * Parse a PROBLEM-DREAM report from a stage run's recorded output.
 * Returns null when the output carries no marker line. Throws when the
 * marker is present but the JSON block is missing or invalid — a
 * malformed report is an error, never a silent skip.
 */
export function parseProblemDreamReport(output: string): ProblemDreamReport | null {
  const lines = output.split('\n');
  const markerIndex = lines.findIndex((line) => line.startsWith('PROBLEM-DREAM:'));
  if (markerIndex < 0) return null;
  const rest = lines.slice(markerIndex + 1).join('\n');
  const jsonText = extractJsonObject(rest);
  if (jsonText === null) {
    throw new Error('PROBLEM-DREAM marker present but no JSON block follows it');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonText) as unknown;
  } catch (err) {
    throw new Error(
      `PROBLEM-DREAM JSON block is invalid: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('PROBLEM-DREAM JSON block must be an object');
  }
  const report = parsed as Record<string, unknown>;
  if (report['kind'] !== 'problem-dream') {
    throw new Error('PROBLEM-DREAM JSON block kind must be "problem-dream"');
  }
  for (const field of ['jobId', 'inventionId', 'invention', 'failedStage', 'whatFailed', 'error', 'acceptance']) {
    if (typeof report[field] !== 'string' || (report[field] as string).trim() === '') {
      throw new Error(`PROBLEM-DREAM report field ${field} must be a non-empty string`);
    }
  }
  if (!(TEAM_SUB_STAGES as readonly string[]).includes(report['failedStage'] as string)) {
    throw new Error(
      `PROBLEM-DREAM report failedStage must be one of ${TEAM_SUB_STAGES.join(', ')}`,
    );
  }
  for (const field of ['evidence', 'tried', 'runIds']) {
    if (!Array.isArray(report[field])) {
      throw new Error(`PROBLEM-DREAM report field ${field} must be an array`);
    }
    for (const item of report[field] as unknown[]) {
      if (typeof item !== 'string') {
        throw new Error(`PROBLEM-DREAM report field ${field} must be an array of strings`);
      }
    }
  }
  if (typeof report['stoppedAt'] !== 'number') {
    throw new Error('PROBLEM-DREAM report field stoppedAt must be an epoch-ms number');
  }
  if (
    report['suspectedCause'] !== null &&
    report['suspectedCause'] !== undefined &&
    typeof report['suspectedCause'] !== 'string'
  ) {
    throw new Error('PROBLEM-DREAM report field suspectedCause must be a string or null');
  }
  return {
    kind: 'problem-dream',
    jobId: (report['jobId'] as string).trim(),
    failedJobId: typeof report['failedJobId'] === 'string' ? (report['failedJobId'] as string).trim() : (report['jobId'] as string).trim(),
    inventionId: (report['inventionId'] as string).trim(),
    invention: (report['invention'] as string).trim(),
    failedStage: report['failedStage'] as TeamSubStage,
    failedAgentId: typeof report['failedAgentId'] === 'string' ? (report['failedAgentId'] as string).trim() : '',
    runIds: (report['runIds'] as string[]).map((s) => s.trim()).filter(Boolean),
    whatFailed: (report['whatFailed'] as string).trim(),
    error: (report['error'] as string).trim(),
    evidence: (report['evidence'] as string[]).map((s) => s.trim()).filter(Boolean),
    tried: (report['tried'] as string[]).map((s) => s.trim()).filter(Boolean),
    suspectedCause:
      report['suspectedCause'] === undefined || report['suspectedCause'] === null
        ? null
        : (report['suspectedCause'] as string).trim(),
    acceptance: (report['acceptance'] as string).trim(),
    stoppedAt: report['stoppedAt'] as number,
  };
}

// --- Runner state (read for detection, edited for enforcement) ----------------

export interface RunnerRun {
  id: string;
  jobId: string;
  stage: string;
  agentId: string;
  status: 'dispatched' | 'ok' | 'failed' | 'blocked';
  output: string;
  startedAt: number;
  finishedAt: number | null;
}

export interface RunnerJob {
  id: string;
  name: string;
  description: string;
  status: string;
  enabled: boolean;
  schedule: { kind: string; everyMs?: number };
  currentStageIndex: number;
  stages: Array<{ stage: string; agentId: string }>;
  runs: RunnerRun[];
  cyclesCompleted: number;
  lastResetAt: number | null;
}

export interface RunnerStateData {
  jobs: RunnerJob[];
}

/** Read the live runner state (read-only; never edits). Throws on a bad response. */
export async function fetchRunnerState(
  url: string,
  fetchFn: FetchFn = fetch,
): Promise<RunnerStateData> {
  const response = await fetchFn(url, {
    method: 'GET',
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) {
    throw new Error(`runner-state GET failed — HTTP ${response.status}`);
  }
  const data = (await response.json()) as Record<string, unknown>;
  const runner = data['runner'] as Record<string, unknown> | undefined;
  if (!runner || !Array.isArray(runner['jobs'])) {
    throw new Error('runner-state response has no runner.jobs array');
  }
  return { jobs: runner['jobs'] as RunnerJob[] };
}

/**
 * Count consecutive failed runs of one stage on one job: walk the
 * stage's runs newest-first while they are `failed`. An `ok`, `blocked`,
 * or `dispatched` run breaks the chain. Returns 0 when the stage's
 * latest run is not failed.
 */
export function countConsecutiveFailedRuns(runs: RunnerRun[], stage: string): number {
  const stageRuns = runs
    .filter((run) => run.stage === stage)
    .sort((a, b) => a.startedAt - b.startedAt);
  let count = 0;
  for (let i = stageRuns.length - 1; i >= 0; i -= 1) {
    if (stageRuns[i].status === 'failed') {
      count += 1;
    } else {
      break;
    }
  }
  return count;
}

/** Find the loop cycle a runner job belongs to: by job id, else by the canonical description. */
export function findCycleForJob(state: LoopState, job: RunnerJob): Cycle | undefined {
  for (const cycle of Object.values(state.cycles)) {
    if (cycle.job_id !== null && cycle.job_id === job.id) return cycle;
  }
  const match = /Build the dream invention ([A-Za-z0-9_-]+):/.exec(job.description ?? '');
  if (match) {
    for (const cycle of Object.values(state.cycles)) {
      if (cycle.invention_id === match[1]) return cycle;
    }
  }
  return undefined;
}

/** One stuck job, as detected from live runner state. */
export interface StuckJobFinding {
  job: RunnerJob;
  /** The stage with the consecutive failures. */
  stage: string;
  /** Consecutive failed runs of that stage. */
  consecutive: number;
  /** Verbatim output of the last failed run, truncated to 500 chars. */
  lastError: string;
  /** Ids of the consecutive failed runs, oldest first. */
  runIds: string[];
}

/**
 * Detect stuck jobs: active + enabled, in NO loop cycle, with 2+
 * consecutive failed runs of the same stage. Jobs in a loop cycle are
 * the cycle's business (trigger 2 there). Awaiting-approval jobs —
 * including the denied-upgrade jobs — are triage rework, never stuck.
 * Active jobs with no recent run (the "(future)" v4.0-era backlog) are
 * queued, not stuck: their latest run is not failed, so they never
 * match. Sorted by job id so the one-per-tick cap picks deterministically.
 */
export function detectStuckJobs(jobs: RunnerJob[], state: LoopState): StuckJobFinding[] {
  const out: StuckJobFinding[] = [];
  for (const job of jobs) {
    if (job.status !== 'active' || job.enabled !== true) continue;
    if (findCycleForJob(state, job) !== undefined) continue;
    let best: { stage: string; consecutive: number } | null = null;
    for (const subStage of TEAM_SUB_STAGES) {
      const n = countConsecutiveFailedRuns(job.runs ?? [], subStage);
      if (n >= STUCK_CONSECUTIVE_RUNS && (best === null || n > best.consecutive)) {
        best = { stage: subStage, consecutive: n };
      }
    }
    if (best === null) continue;
    const failedRuns = (job.runs ?? [])
      .filter((run) => run.stage === best.stage && run.status === 'failed')
      .sort((a, b) => a.startedAt - b.startedAt)
      .slice(-best.consecutive);
    const last = failedRuns[failedRuns.length - 1];
    out.push({
      job,
      stage: best.stage,
      consecutive: best.consecutive,
      lastError: (last?.output ?? '').slice(0, 500),
      runIds: failedRuns.map((run) => run.id),
    });
  }
  return out.sort((a, b) => a.job.id.localeCompare(b.job.id));
}

/** One validated need file from the needs inbox, with its filename. */
export interface NeedSeedRecord {
  need: Mem20Need;
  /** Basename of the file in the needs inbox. */
  file: string;
}

/**
 * Read the needs inbox: all *.json files, validated, oldest first
 * (by `at`, then filename). Malformed files are reported as errors
 * and left in place — never seeded, never deleted. A missing inbox
 * is empty, not an error.
 */
export function readNeeds(needsDir: string): { needs: NeedSeedRecord[]; errors: string[] } {
  const errors: string[] = [];
  if (!existsSync(needsDir)) return { needs: [], errors };
  const needs: NeedSeedRecord[] = [];
  for (const name of readdirSync(needsDir).sort()) {
    if (!name.endsWith('.json')) continue;
    const path = join(needsDir, name);
    try {
      const parsed = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
      needs.push({ need: parseNeedFile(parsed), file: name });
    } catch (err) {
      errors.push(
        `need ${name}: ${err instanceof Error ? err.message : String(err)} — skipped, file kept`,
      );
    }
  }
  needs.sort((a, b) => a.need.at.localeCompare(b.need.at) || a.file.localeCompare(b.file));
  return { needs, errors };
}

/**
 * Consume a seeded need: move the file to needs/done/ with the dream
 * it seeded recorded on it, so the inbox never re-seeds it and the
 * audit trail survives.
 */
export function consumeNeedFile(
  needsDir: string,
  record: NeedSeedRecord,
  dreamId: string,
): void {
  const doneDir = join(needsDir, 'done');
  mkdirSync(doneDir, { recursive: true });
  const donePath = join(doneDir, record.file);
  writeFileSync(
    donePath,
    `${JSON.stringify({ ...record.need, dream_id: dreamId }, null, 2)}\n`,
    'utf-8',
  );
  rmSync(join(needsDir, record.file), { force: true });
}

// --- Dreamwork jobs first in line (step 3g) ---------------------------------

/**
 * Slug rule shared with the bridge (dream_bridge.py slugify):
 * lowercase, strip every non-alphanumeric. "Tool-iteration trace
 * forensics" and "deepinfra_jitter_circuit_breaker" both slug cleanly;
 * two inventions that slug to the same id are the same job id and the
 * second is never created (dedup is the job id in live runner state).
 */
export function dreamworkSlug(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

/** job-dreamwork-<slug>; the bridge's fix jobs use job-dreamwork-fix-<slug>. */
export function dreamworkJobId(name: string): string {
  return `${DREAMWORK_JOB_PREFIX}${dreamworkSlug(name)}`;
}

/**
 * Index right after the leading contiguous ballot block: the first job
 * whose id is not a ballot job (0 when the queue does not lead with
 * ballots, jobs.length when the whole queue is ballots). Ballots that
 * drifted elsewhere in the queue are never moved by an insert — the
 * insert only ever lands behind the leading block.
 */
export function frontInsertIndex(jobs: Array<{ id: string }>): number {
  let i = 0;
  while (i < jobs.length && jobs[i].id.startsWith(BALLOT_JOB_PREFIX)) i += 1;
  return i;
}

export interface UnjobbedInvention {
  dreamId: string;
  lineagePath: string;
  name: string;
  description: string;
}

/**
 * Scan the dream store for inventions with no Teamz job yet, oldest
 * dream first. Dream ids encode creation time, so sorting the
 * directory names sorts the dreams. A lineage that cannot be read or
 * parsed is skipped quietly (a missing file is not a dream dir; a
 * malformed one is usually a mid-write — it reads cleanly next tick).
 * Only an unreadable dreams directory is reported in `errors`.
 * Hollow lineages are skipped (the dream's run died; its inventions
 * are uncommitted — the hollow-lineage refusal rule).
 * An invention counts as jobbed when either the plain job id or the
 * fix-job id exists in the runner snapshot.
 */
export function findUnjobbedInventions(
  dreamsDir: string,
  jobs: RunnerJob[],
  errors: string[] = [],
): UnjobbedInvention[] {
  const existing = new Set(jobs.map((job) => job.id));
  let entries: string[];
  try {
    entries = readdirSync(dreamsDir).sort();
  } catch (err) {
    errors.push(
      `dream store unreadable at ${dreamsDir}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return [];
  }
  const found: UnjobbedInvention[] = [];
  for (const dreamId of entries) {
    // Jesse-seeded dreams never auto-create (Jesse, Dec 3, 2026):
    // only the dreamer's own inventions flow into Teamz on their own.
    // Grounded, idle, and loop-feedback problem dreams are NOT in
    // this set and still flow through. Jobs already created from a
    // Jesse-seeded dream stay as-is — this gates creation, not the
    // jobs themselves.
    if (JESSE_SEEDED_DREAM_IDS.has(dreamId)) continue;
    const lineagePath = join(dreamsDir, dreamId, 'lineage.json');
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(readFileSync(lineagePath, 'utf-8')) as Record<string, unknown>;
    } catch {
      continue; // Not a dream dir, or a lineage mid-write — skip quietly.
    }
    if (parsed['hollow'] === true) continue;
    const inventions = parsed['inventions'];
    if (typeof inventions !== 'object' || inventions === null) continue;
    const list = (inventions as Record<string, unknown>)['entries'];
    if (!Array.isArray(list)) continue;
    for (const entry of list) {
      if (typeof entry !== 'object' || entry === null) continue;
      const name = (entry as Record<string, unknown>)['name'];
      if (typeof name !== 'string' || !name.trim()) continue;
      const jobId = dreamworkJobId(name);
      if (existing.has(jobId)) continue;
      if (existing.has(`job-dreamwork-fix-${dreamworkSlug(name)}`)) continue;
      const description = (entry as Record<string, unknown>)['description'];
      found.push({
        dreamId,
        lineagePath,
        name: name.trim(),
        description: typeof description === 'string' ? description : '',
      });
    }
  }
  return found;
}

/**
 * Build a dreamwork job record for one invention via the bridge
 * (`build` prints the job JSON and touches no state) — the bridge is
 * the single source of truth for the job shape, so the driver never
 * duplicates its 5-stage prompts. Injectable for tests.
 */
export async function buildDreamworkJob(
  lineagePath: string,
  invention: string,
  bridgePath: string = DEFAULT_BRIDGE_PATH,
): Promise<Record<string, unknown>> {
  const out = await execFileAsync(
    'python3',
    [bridgePath, 'build', '--lineage', lineagePath, '--invention', invention],
    { timeout: 60_000 },
  );
  const parsed = JSON.parse(out.stdout) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(
      `bridge build for ${invention} returned no job object`,
    );
  }
  return parsed as Record<string, unknown>;
}

// --- Runner-state enforcement (stop/backup/edit/restart) ----------------------

export interface RunnerEdit {
  jobId: string;
  status?: 'failed';
  enabled?: boolean;
  /**
   * Insert a brand-new job record instead of editing an existing one.
   * The job is front-inserted behind the leading ballot block (the
   * index is recomputed from the freshly read runner state at apply
   * time, never trusted from the tick-start snapshot). dreamId +
   * invention are the audit trail, carried into
   * state.dreamwork_created once the insert applies.
   */
  insert?: {
    job: Record<string, unknown>;
    dreamId: string;
    invention: string;
  };
}

export interface EnforcementResult {
  applied: RunnerEdit[];
  backupPath: string | null;
  detail: string;
  /** True when the apply was deferred without stopping the runner
   * (dispatches in flight). The caller must not reset its batch
   * counter on a deferral — the next tick retries at once. */
  deferred?: boolean;
}

/** A dispatch is in flight while its run is recorded as `dispatched`
 * and younger than the dispatch deadline (the same 320_000 ms the
 * runner uses in runner-lib.ts). Older dispatched runs are dead — the
 * runner has already timed them out — and do not block a restart. */
export const DISPATCH_DEADLINE_MS = 320_000;

export function countInflightDispatches(stateText: string, nowMs: number = Date.now()): number {
  let parsed: { jobs?: Array<{ runs?: Array<{ status?: string; startedAt?: number }> }> };
  try {
    parsed = JSON.parse(stateText);
  } catch {
    return 0;
  }
  if (!Array.isArray(parsed.jobs)) return 0;
  let count = 0;
  for (const job of parsed.jobs) {
    for (const run of job.runs ?? []) {
      if (
        run.status === 'dispatched' &&
        typeof run.startedAt === 'number' &&
        nowMs - run.startedAt < DISPATCH_DEADLINE_MS
      ) {
        count += 1;
      }
    }
  }
  return count;
}

const execFileAsync = promisify(execFile);

export interface EnforcerOptions {
  statePath?: string;
  service?: string;
  /** Runs a command; defaults to execFile with a 60s timeout. Injectable for tests. */
  execFn?: (command: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;
  /** Reads the state file; defaults to the real file. Injectable for tests. */
  readState?: () => string;
  /** Writes the state file; defaults to the real file. Injectable for tests. */
  writeState?: (text: string) => void;
  /** Copies the state file to a backup path; defaults to a real copy. Injectable for tests. */
  backupState?: (backupPath: string) => void;
  /** Counts dispatches currently in flight; defaults to reading the
   * runner state for young dispatched runs. Injectable for tests. */
  inflightDispatchesFn?: () => number;
  log?: (message: string) => void;
}

/**
 * Apply runner-state edits by the stop/backup/edit/restart procedure:
 * stop the runner, back state up, edit the jobs, restart, verify the
 * edit stuck in the file. The restart runs in a finally block: a
 * failed edit must never leave the runner stopped. Throws on any
 * failure; the caller keeps the edits pending for the next tick.
 */
export async function applyRunnerEdits(
  edits: RunnerEdit[],
  options: EnforcerOptions = {},
): Promise<EnforcementResult> {
  if (edits.length === 0) return { applied: [], backupPath: null, detail: 'nothing to enforce' };
  const statePath = options.statePath ?? RUNNER_STATE_PATH;
  const service = options.service ?? RUNNER_SERVICE;
  const log = options.log ?? (() => {});
  const execFn =
    options.execFn ??
    (async (command: string, args: string[]) => {
      const out = await execFileAsync(command, args, { timeout: 60_000 });
      return { stdout: out.stdout as string, stderr: out.stderr as string };
    });
  const readState = options.readState ?? (() => readFileSync(statePath, 'utf-8'));
  // Atomic write (tmp + rename) so the runner never reads a partial
  // file: the runner reloads state from disk on its next tick, so no
  // restart is needed for edits to take effect.
  const writeState =
    options.writeState ??
    ((text: string) => {
      const tmp = `${statePath}.tmp-${process.pid}-${Date.now()}`;
      writeFileSync(tmp, text, 'utf-8');
      renameSync(tmp, statePath);
    });
  const backupPath = `${statePath}.bak-${Date.now()}`;
  const backupState =
    options.backupState ?? ((path: string) => copyFileSync(statePath, path));

  // Never reset a working runner (Jesse, Dec 3, 2026): a stop
  // mid-dispatch kills the in-flight work. If any dispatch is in
  // flight, defer the whole apply — the edits stay pending and the
  // next tick retries. A read failure here is not a deferral: the
  // edit below surfaces the real error.
  let inflight = 0;
  try {
    inflight = options.inflightDispatchesFn
      ? options.inflightDispatchesFn()
      : countInflightDispatches(readState());
  } catch {
    inflight = 0;
  }
  if (inflight > 0) {
    const detail = `deferred — ${inflight} dispatch(es) in flight; runner not stopped, edits stay pending`;
    log(`loop-driver: ${detail}`);
    return { applied: [], backupPath: null, detail, deferred: true };
  }

  // NO RESTART (Jesse, Dec 4, 2026 — "remove the restarts"): the
  // runner reloads state from disk on its next tick, so edits take
  // effect without stopping it. Stopping/restarting the runner reset
  // the tick and starved the product loop. The write above is atomic
  // (tmp + rename), so the runner can never read a partial file.
  log(`loop-driver: applying ${edits.length} runner edit(s) without restart`);
  backupState(backupPath);
  const parsed = JSON.parse(readState()) as { jobs: Array<Record<string, unknown>> };
  if (!Array.isArray(parsed.jobs)) {
    throw new Error(`runner state at ${statePath} has no jobs array`);
  }
  const applied: RunnerEdit[] = [];
  for (const edit of edits) {
    if (edit.insert !== undefined) {
      const job = edit.insert.job;
      const id = typeof job['id'] === 'string' ? job['id'] : '';
      if (!id) {
        throw new Error('insert edit has no job id');
      }
      if (id !== edit.jobId) {
        throw new Error(`insert edit jobId ${edit.jobId} does not match job id ${id}`);
      }
      if (parsed.jobs.some((candidate) => candidate['id'] === id)) {
        throw new Error(`runner state already has job ${id} — refusing to insert a duplicate`);
      }
      // Index is recomputed from the freshly read state, never
      // trusted from the tick-start snapshot: a ballot that moved
      // mid-tick cannot misplace the insert.
      const index = frontInsertIndex(
        parsed.jobs as Array<{ id: string }>,
      );
      parsed.jobs.splice(index, 0, job);
      applied.push(edit);
      continue;
    }
    const job = parsed.jobs.find((candidate) => candidate['id'] === edit.jobId);
    if (!job) {
      throw new Error(`runner state has no job ${edit.jobId}`);
    }
    if (edit.status !== undefined) job['status'] = edit.status;
    if (edit.enabled !== undefined) job['enabled'] = edit.enabled;
    job['updatedAt'] = Date.now();
    applied.push(edit);
  }
  writeState(`${JSON.stringify(parsed, null, 2)}\n`);
  log(`loop-driver: wrote ${applied.length} edit(s) to ${statePath} (backup ${backupPath}) — no restart`);
  return { applied, backupPath, detail: `applied ${applied.length} edit(s)` };
}

/** Verify edits stuck by re-reading the state file (the runner reloads from disk). */
export function verifyRunnerEdits(
  edits: RunnerEdit[],
  readState: () => string,
): { ok: boolean; detail: string } {
  let parsed: { jobs: Array<Record<string, unknown>> };
  try {
    parsed = JSON.parse(readState()) as { jobs: Array<Record<string, unknown>> };
  } catch (err) {
    return { ok: false, detail: `cannot re-read runner state: ${err instanceof Error ? err.message : String(err)}` };
  }
  if (!Array.isArray(parsed.jobs)) {
    return { ok: false, detail: 'runner state has no jobs array' };
  }
  for (const edit of edits) {
    const job = parsed.jobs.find((candidate) => candidate['id'] === edit.jobId);
    if (!job) return { ok: false, detail: `job ${edit.jobId} missing after edit` };
    if (edit.insert !== undefined) {
      // An insert only promises the job is present: placement is
      // enforced by applyRunnerEdits (index recomputed from the
      // freshly read state), not re-derived here.
      continue;
    }
    if (edit.status !== undefined && job['status'] !== edit.status) {
      return { ok: false, detail: `job ${edit.jobId} status is ${String(job['status'])}, not ${edit.status}` };
    }
    if (edit.enabled !== undefined && job['enabled'] !== edit.enabled) {
      return { ok: false, detail: `job ${edit.jobId} enabled is ${String(job['enabled'])}, not ${edit.enabled}` };
    }
  }
  return { ok: true, detail: `verified ${edits.length} edit(s) in runner state` };
}

export interface TickOptions {
  stateDir: string;
  deploysDir: string;
  failuresDir: string;
  /** The Orchestrator's mem20-needs inbox (needs/*.json). */
  needsDir: string;
  /** The dream store the step-3g scan reads; defaults to DEFAULT_DREAMS_DIR. */
  dreamsDir?: string;
  controlPlane: string;
  runnerStateUrl: string | null;
  dryRun: boolean;
  log: (message: string) => void;
  createFeedbackDreamFn?: (record: DeployRecord) => Promise<{ dream_id: string }>;
  createProblemDreamFn?: (failure: ProblemFailure) => Promise<{ dream_id: string }>;
  createNeedDreamFn?: (need: Mem20Need) => Promise<{ dream_id: string }>;
  startDreamRunFn?: (dreamId: string, iterations: number) => Promise<DreamRun>;
  idleStatsFn?: () => Promise<{ active_run: string | null }>;
  dreamIterationsFn?: (dreamId: string) => Promise<number>;
  liveCheckFn?: (url: string, marker: string | null) => Promise<LiveCheck>;
  fetchRunnerStateFn?: () => Promise<RunnerStateData>;
  applyEditsFn?: (edits: RunnerEdit[]) => Promise<EnforcementResult>;
  /** Runner-enforcement batch window in ticks; defaults to ENFORCEMENT_BATCH_TICKS. */
  enforcementBatchTicks?: number;
  /** Apply enforcements sooner when this many edits are queued; defaults to ENFORCEMENT_BATCH_MAX_EDITS. */
  enforcementBatchMaxEdits?: number;
  /** Builds a dreamwork job record via the bridge; defaults to the bridge CLI. */
  buildDreamworkJobFn?: (
    lineagePath: string,
    invention: string,
  ) => Promise<Record<string, unknown>>;
}

export interface TickResult {
  state: LoopState;
  summary: TickSummary;
}

/**
 * Handle one failure for a cycle: record the evidence, create the
 * problem dream, park the cycle awaiting-fix-dream. The failed stage is
 * never retried. If the problem-dream POST itself fails, the failure is
 * still recorded (with a null problem dream) and the fingerprint is
 * still marked handled, so the next tick does not loop on it.
 * Enforcement (setting the job failed) is collected by the caller, not
 * applied here: enforcements are batched once per tick.
 */
async function handleFailure(
  cycle: Cycle,
  problem: ProblemFailure,
  reportedAt: string,
  options: TickOptions,
  summary: TickSummary,
): Promise<void> {
  const fingerprint = failureFingerprint(problem.stage as LoopStage, problem.error, problem.behaviour);
  const loopStage = problem.stage as LoopStage;
  cycle.stages[loopStage] = failedStage(
    reportedAt,
    `failed: ${problem.error || problem.behaviour}`,
  );
  let problemDreamId: string | null = null;
  if (options.dryRun) {
    options.log(
      `[dry-run] would create problem dream for ${cycle.record_id} (${loopStage}): ${buildProblemDreamSeed(problem).split('\n')[0]}`,
    );
  } else {
    try {
      const created = options.createProblemDreamFn
        ? await options.createProblemDreamFn(problem)
        : await createProblemDream(problem, { controlPlane: options.controlPlane });
      problemDreamId = created.dream_id;
      summary.problem_dreams_created += 1;
    } catch (err) {
      const message = `problem-dream POST failed for ${cycle.record_id}: ${err instanceof Error ? err.message : String(err)}`;
      summary.errors.push(message);
      options.log(`loop-driver: ${message}`);
    }
  }
  cycle.failure = {
    stage: loopStage,
    sub_stage: problem.failedSubStage ?? null,
    error: problem.error,
    behaviour: problem.behaviour,
    evidence: problem.evidence,
    reported_at: reportedAt,
    fingerprint,
    problem_dream_id: problemDreamId,
  };
  cycle.problem_dream_id = problemDreamId;
  cycle.handled_fingerprints.push(fingerprint);
  cycle.status = 'awaiting-fix-dream';
  summary.failures_handled += 1;
  options.log(
    `loop-driver: ${cycle.record_id} failed at ${loopStage} — problem dream ${problemDreamId ?? '(POST failed, none created)'}; cycle parked awaiting-fix-dream`,
  );
}

function problemFromFailureRecord(record: FailureRecord): ProblemFailure {
  return {
    record_id: record.record_id,
    invention_id: record.invention_id,
    dream_id: record.dream_id,
    title: record.title,
    stage: record.stage,
    error: record.error,
    behaviour: record.behaviour,
    evidence: record.evidence,
  };
}

function problemFromReport(report: ProblemDreamReport, cycle: Cycle): ProblemFailure {
  return {
    record_id: cycle.record_id,
    invention_id: report.inventionId,
    dream_id: cycle.dream_id,
    title: report.invention,
    stage: subStageToLoopStage(report.failedStage),
    error: report.error,
    behaviour: report.whatFailed,
    evidence: [
      ...report.evidence,
      `failed agent: ${report.failedAgentId}`,
      `runs: ${report.runIds.join(', ')}`,
    ],
    failedSubStage: report.failedStage,
    failedAgentId: report.failedAgentId,
    whatFailed: report.whatFailed,
    tried: report.tried,
    suspectedCause: report.suspectedCause,
    acceptance: report.acceptance,
    jobId: report.jobId,
  };
}

/** One tick: intake records, enforce the runner, advance open cycles. Idempotent. */
export async function tick(options: TickOptions): Promise<TickResult> {
  const now = new Date().toISOString();
  const state = loadState(options.stateDir);
  const summary: TickSummary = {
    at: now,
    records_seen: 0,
    cycles_new: 0,
    failures_handled: 0,
    problem_dreams_created: 0,
    problem_reports_seen: 0,
    jobs_failed: 0,
    jobs_disabled: 0,
    notified: 0,
    feedback_created: 0,
    stuck_jobs_seen: 0,
    stuck_dreams_seeded: 0,
    need_dreams_seeded: 0,
    dream_runs_started: 0,
    dream_runs_completed: 0,
    dreamwork_jobs_created: 0,
    errors: [],
  };
  const enforcements: RunnerEdit[] = [];
  // Dreamwork inserts collected by step 3g, applied by the step-5
  // enforcement window alongside the edits (one stop/edit/restart).
  const dreamworkInserts: RunnerEdit[] = [];
  const collectEnforcement = (edit: RunnerEdit, reason: string): void => {
    const existing = enforcements.find((candidate) => candidate.jobId === edit.jobId);
    if (existing) {
      if (edit.status !== undefined) existing.status = edit.status;
      if (edit.enabled !== undefined) existing.enabled = edit.enabled;
    } else {
      enforcements.push({ ...edit });
    }
    const pending = state.pending_enforcements.find((candidate) => candidate.job_id === edit.jobId);
    if (pending) {
      if (edit.status !== undefined) pending.status = edit.status;
      if (edit.enabled !== undefined) pending.enabled = edit.enabled;
    } else {
      state.pending_enforcements.push({
        job_id: edit.jobId,
        status: edit.status,
        enabled: edit.enabled,
        reason,
        first_seen: now,
      });
    }
  };

  // 1. Intake deploy records (success handoff from the deploy step) and live-verify each.
  const deploys = readJsonDir(options.deploysDir, parseDeployRecord, summary.errors, 'deploy record');
  summary.records_seen = deploys.length;
  for (const record of deploys) {
    if (state.cycles[record.record_id]) continue;
    const cycle = newCycle(record, now);
    state.cycles[record.record_id] = cycle;
    summary.cycles_new += 1;
    options.log(`loop-driver: new cycle ${record.record_id} (${record.title})`);
    if (options.dryRun) {
      options.log(`[dry-run] would live-verify ${record.live_url}`);
      continue;
    }
    const live = options.liveCheckFn
      ? await options.liveCheckFn(record.live_url, record.live_marker)
      : await verifyLive(record.live_url, record.live_marker);
    options.log(`loop-driver: ${record.record_id} ${live.detail}`);
    if (!live.ok) {
      await handleFailure(
        cycle,
        {
          record_id: cycle.record_id,
          invention_id: cycle.invention_id,
          dream_id: cycle.dream_id,
          title: cycle.title,
          stage: 'jnet1',
          error: live.detail,
          behaviour: "doesn't-work-live: the deploy claimed success but live verification failed",
          evidence: [live.detail],
          jobId: cycle.job_id ?? undefined,
        },
        now,
        options,
        summary,
      );
      if (cycle.job_id) {
        collectEnforcement({ jobId: cycle.job_id, status: 'failed' }, 'live verification failed');
      }
    } else {
      cycle.live_verified_at = now;
    }
  }

  // 2. Intake failure records (typed reports from stage owners).
  const failures = readJsonDir(options.failuresDir, parseFailureRecord, summary.errors, 'failure record');
  for (const failure of failures) {
    let cycle = state.cycles[failure.record_id];
    if (!cycle) {
      cycle = newShellCycle(failure, null);
      state.cycles[failure.record_id] = cycle;
      summary.cycles_new += 1;
      options.log(`loop-driver: shell cycle ${failure.record_id} from failure record (no deploy record)`);
    }
    const fingerprint = failureFingerprint(failure.stage, failure.error, failure.behaviour);
    // A Reviewer denial is triage rework, never the problem-dream path.
    if (failure.stage === 'reviewer') {
      if (!cycle.triage_noted.includes(fingerprint)) {
        cycle.triage_noted.push(fingerprint);
        options.log(
          `loop-driver: ${failure.record_id} Reviewer denial noted for triage rework — no problem dream`,
        );
      }
      continue;
    }
    if (cycle.handled_fingerprints.includes(fingerprint)) {
      continue;
    }
    if (cycle.status !== 'open') {
      continue;
    }
    await handleFailure(cycle, problemFromFailureRecord(failure), failure.reported_at, options, summary);
    if (cycle.job_id) {
      collectEnforcement({ jobId: cycle.job_id, status: 'failed' }, `failure record at ${failure.stage}`);
    }
  }

  // 3. Read the live runner state: PROBLEM-DREAM reports, consecutive
  // failures (trigger 2), and finished one-off jobs (auto-reset hazard).
  // Runs when a runner-state URL is configured or a fetcher is injected
  // (tests inject a fetcher with the URL left null).
  if (options.runnerStateUrl !== null || options.fetchRunnerStateFn !== undefined) {
    let runner: RunnerStateData | null = null;
    try {
      runner = options.fetchRunnerStateFn
        ? await options.fetchRunnerStateFn()
        : await fetchRunnerState(options.runnerStateUrl as string);
    } catch (err) {
      const message = `runner-state read failed: ${err instanceof Error ? err.message : String(err)} — report/trigger enforcement skipped this tick`;
      summary.errors.push(message);
      options.log(`loop-driver: ${message}`);
    }
    if (runner) {
      for (const job of runner.jobs) {
        // 3. Decisions route to the Reviewer, never to Jesse. A job parked
        // awaiting_approval is the Reviewer's queue: record the routing
        // once and leave the job alone — no problem dream, no enforcement.
        if (job.status === 'awaiting_approval') {
          const awaiting = findCycleForJob(state, job);
          if (
            awaiting &&
            !awaiting.decisions_routed.some((entry) => entry.job_id === job.id)
          ) {
            awaiting.decisions_routed.push({
              job_id: job.id,
              at: now,
              note: 'awaiting Reviewer verdict — routed to the Reviewer stage, not to Jesse',
            });
            options.log(
              `loop-driver: job ${job.id} awaiting Reviewer verdict — left with the Reviewer`,
            );
          }
        }

        // 3a. PROBLEM-DREAM reports in recorded run outputs.
        for (const run of job.runs ?? []) {
          let report: ProblemDreamReport | null = null;
          try {
            report = parseProblemDreamReport(run.output ?? '');
          } catch (err) {
            summary.errors.push(
              `malformed PROBLEM-DREAM report in job ${job.id} run ${run.id}: ${err instanceof Error ? err.message : String(err)}`,
            );
            continue;
          }
          if (!report) continue;
          summary.problem_reports_seen += 1;
          const loopStage = subStageToLoopStage(report.failedStage);
          const fingerprint = failureFingerprint(loopStage, report.error, report.whatFailed);
          let cycle = findCycleForJob(state, job);
          if (!cycle) {
            cycle = newShellCycle(
              {
                record_id: report.inventionId,
                invention_id: report.inventionId,
                dream_id: null,
                title: report.invention,
              },
              report.jobId,
            );
            state.cycles[report.inventionId] = cycle;
            summary.cycles_new += 1;
            options.log(`loop-driver: shell cycle ${report.inventionId} from PROBLEM-DREAM report (no deploy record)`);
          }
          if (cycle.job_id === null) cycle.job_id = report.jobId;
          if (cycle.handled_fingerprints.includes(fingerprint)) continue;
          if (cycle.status !== 'open') continue;
          await handleFailure(
            cycle,
            problemFromReport(report, cycle),
            new Date(report.stoppedAt).toISOString(),
            options,
            summary,
          );
          collectEnforcement({ jobId: report.jobId, status: 'failed' }, 'PROBLEM-DREAM report');
        }

        // 3b. Trigger 2: 2+ consecutive failed runs of the same stage.
        const cycle = findCycleForJob(state, job);
        if (cycle && cycle.status === 'open') {
          for (const subStage of TEAM_SUB_STAGES) {
            const consecutive = countConsecutiveFailedRuns(job.runs ?? [], subStage);
            if (consecutive < 2) continue;
            const failedRuns = (job.runs ?? [])
              .filter((run) => run.stage === subStage && run.status === 'failed')
              .sort((a, b) => a.startedAt - b.startedAt)
              .slice(-consecutive);
            const last = failedRuns[failedRuns.length - 1];
            const fingerprint = failureFingerprint(
              'teamz',
              `stage ${subStage} failed ${consecutive} consecutive runs`,
              '',
            );
            if (cycle.handled_fingerprints.includes(fingerprint)) continue;
            await handleFailure(
              cycle,
              {
                record_id: cycle.record_id,
                invention_id: cycle.invention_id,
                dream_id: cycle.dream_id,
                title: cycle.title,
                stage: 'teamz',
                error: (last?.output ?? '').slice(0, 500),
                behaviour: `stage ${subStage} failed ${consecutive} consecutive runs on job ${job.id} — the runner's uncapped retry is now blind troubleshooting`,
                evidence: failedRuns.map((run) => `run ${run.id} (${subStage}): failed`),
                failedSubStage: subStage as TeamSubStage,
                jobId: job.id,
              },
              now,
              options,
              summary,
            );
            collectEnforcement({ jobId: job.id, status: 'failed' }, '2+ consecutive failed runs');
            break;
          }
        }

        // 3c. Finished one-off job still enabled: disable before it re-cycles.
        const mapped = findCycleForJob(state, job);
        if (
          mapped &&
          job.schedule?.kind === 'interval' &&
          job.schedule?.everyMs === 60000 &&
          job.status === 'done' &&
          job.enabled === true
        ) {
          collectEnforcement({ jobId: job.id, enabled: false }, 'finished one-off job (auto-reset hazard)');
          options.log(`loop-driver: job ${job.id} finished one-off, still enabled — will disable`);
        }

        // 3d. A job disabled as a finished one-off that is active again has re-cycled: surface, never silently re-disable.
        if (
          mapped &&
          mapped.one_off_disabled_at !== null &&
          job.status === 'active'
        ) {
          const message = `job ${job.id} re-cycled after being disabled at ${mapped.one_off_disabled_at} — needs attention, not auto-fixed`;
          if (!summary.errors.includes(message)) summary.errors.push(message);
          options.log(`loop-driver: ${message}`);
        }
      }

      // 3e. Stuck jobs outside any loop cycle: the fleet cannot get
      // through them (2+ consecutive failed runs of one stage). Seed at
      // most one stuck-job dream per tick. The job is NOT marked failed
      // — it stays active, triage keeps its path, and the dream's fix
      // returns as a new invention → a new job. Fingerprint dedup: a
      // job re-seeds only on a NEW fingerprint (a new last error).
      const stuck = detectStuckJobs(runner.jobs, state);
      summary.stuck_jobs_seen = stuck.length;
      for (const finding of stuck) {
        const fingerprint = failureFingerprint('teamz', finding.lastError, '');
        const seen = state.stuck_seeds[finding.job.id];
        if (seen && seen.fingerprint === fingerprint) continue;
        if (summary.stuck_dreams_seeded >= MAX_STUCK_DREAMS_PER_TICK) break;
        const problem = stuckJobToProblemFailure({
          jobId: finding.job.id,
          jobName: finding.job.name,
          stage: finding.stage,
          consecutive: finding.consecutive,
          lastError: finding.lastError,
          runIds: finding.runIds,
          brief: (finding.job.description ?? '').slice(0, 1000),
        });
        if (options.dryRun) {
          options.log(
            `[dry-run] would seed stuck-job dream for ${finding.job.id} (${finding.stage} x${finding.consecutive})`,
          );
          break;
        }
        try {
          const created = options.createProblemDreamFn
            ? await options.createProblemDreamFn(problem)
            : await createProblemDream(problem, { controlPlane: options.controlPlane });
          state.stuck_seeds[finding.job.id] = {
            job_id: finding.job.id,
            stage: finding.stage,
            consecutive: finding.consecutive,
            fingerprint,
            dream_id: created.dream_id,
            seeded_at: now,
          };
          state.pending_dream_runs.push({
            dream_id: created.dream_id,
            kind: 'stuck-job',
            job_id: finding.job.id,
            seeded_at: now,
            started_at: null,
            run_job_id: null,
            status: 'pending',
            note: '',
          });
          summary.stuck_dreams_seeded += 1;
          options.log(
            `loop-driver: stuck job ${finding.job.id} (${finding.stage} x${finding.consecutive}) — dream ${created.dream_id}`,
          );
        } catch (err) {
          const message = `stuck-job dream POST failed for ${finding.job.id}: ${err instanceof Error ? err.message : String(err)}`;
          summary.errors.push(message);
          options.log(`loop-driver: ${message}`);
        }
        break; // one new stuck-job seed per tick
      }

    // 3g. Dream inventions with no Teamz job yet (Jesse, Dec 3, 2026):
    // her inventions go FIRST in line. At most one new dreamwork job
    // per tick, oldest dream first, front-inserted behind the election
    // ballots by the step-5 enforcement window. The job record is built
    // by the bridge (the single source of truth for the job shape); the
    // driver only inserts it. Dedup is the job id in live runner state,
    // so a job already there is never rebuilt. This step lives inside
    // the runner-state block (before the needs step 3f in code order)
    // because it needs the runner snapshot; a tick whose runner-state
    // read failed skips it entirely rather than guessing from a stale
    // snapshot.
    {
      const scanErrors: string[] = [];
      // `runner` is non-null here (this block runs inside `if (runner)`),
      // but TS resets `let` narrowing across the awaits in step 3e, so
      // the optional chain is for the type checker only.
      const unjobbed = findUnjobbedInventions(
        options.dreamsDir ?? DEFAULT_DREAMS_DIR,
        runner?.jobs ?? [],
        scanErrors,
      );
      for (const error of scanErrors) summary.errors.push(error);
      const next = unjobbed[0];
      if (next && dreamworkInserts.length < MAX_DREAMWORK_JOBS_PER_TICK) {
        if (options.dryRun) {
          options.log(
            `[dry-run] would create dreamwork job for ${next.name} from ${next.dreamId}`,
          );
        } else {
          try {
            const buildFn =
              options.buildDreamworkJobFn ??
              ((lineagePath: string, invention: string) =>
                buildDreamworkJob(lineagePath, invention));
            const job = await buildFn(next.lineagePath, next.name);
            const jobId = typeof job['id'] === 'string' ? job['id'] : '';
            if (jobId !== dreamworkJobId(next.name)) {
              throw new Error(
                `bridge built job ${jobId || '(no id)'} for ${next.name}, expected ${dreamworkJobId(next.name)}`,
              );
            }
            dreamworkInserts.push({
              jobId,
              insert: { job, dreamId: next.dreamId, invention: next.name },
            });
            options.log(
              `loop-driver: dreamwork job ${jobId} for ${next.name} (${next.dreamId}) — queued for front-insert`,
            );
          } catch (err) {
            const message = `dreamwork job build failed for ${next.name} (${next.dreamId}): ${err instanceof Error ? err.message : String(err)}`;
            summary.errors.push(message);
            options.log(`loop-driver: ${message}`);
          }
        }
      }
    }
    }
  }

  // 3f. mem20 needs the Orchestrator wrote to the needs inbox
  // (needs/*.json). At most one per tick, oldest first. A seeded need
  // moves to needs/done/ with the dream recorded; a malformed file is
  // reported and left in place, never seeded.
  const { needs, errors: needErrors } = readNeeds(options.needsDir);
  for (const error of needErrors) summary.errors.push(error);
  for (const item of needs) {
    if (summary.need_dreams_seeded >= MAX_NEED_DREAMS_PER_TICK) break;
    if (options.dryRun) {
      options.log(`[dry-run] would seed need dream from ${item.file}`);
      break;
    }
    try {
      const created = options.createNeedDreamFn
        ? await options.createNeedDreamFn(item.need)
        : await createNeedDream(item.need, { controlPlane: options.controlPlane });
      consumeNeedFile(options.needsDir, item, created.dream_id);
      state.pending_dream_runs.push({
        dream_id: created.dream_id,
        kind: 'need',
        job_id: item.need.job_id ?? null,
        seeded_at: now,
        started_at: null,
        run_job_id: null,
        status: 'pending',
        note: '',
      });
      summary.need_dreams_seeded += 1;
      options.log(`loop-driver: need ${item.file} — dream ${created.dream_id}`);
    } catch (err) {
      const message = `need dream POST failed for ${item.file}: ${err instanceof Error ? err.message : String(err)}`;
      summary.errors.push(message);
      options.log(`loop-driver: ${message}`);
    }
    break; // one need per tick
  }

  // 4. Advance open cycles through the driver-owned stage (feedback).
  // The slack stage is completed by the daily digest job, never here.
  for (const cycle of Object.values(state.cycles)) {
    if (cycle.status !== 'open') continue;
    if (!cycle.record) continue;
    if (cycle.stages.slack.status !== 'done') continue;
    if (cycle.stages.feedback.status === 'pending') {
      if (options.dryRun) {
        options.log(`[dry-run] would create feedback dream for ${cycle.record_id}`);
        continue;
      }
      try {
        const created = options.createFeedbackDreamFn
          ? await options.createFeedbackDreamFn(cycle.record)
          : await createFeedbackDream(cycle.record, { controlPlane: options.controlPlane });
        cycle.stages.feedback = doneStage(now, `feedback dream ${created.dream_id}`);
        cycle.feedback_dream_id = created.dream_id;
        cycle.status = 'complete';
        cycle.completed_at = now;
        summary.feedback_created += 1;
        options.log(`loop-driver: ${cycle.record_id} complete — feedback dream ${created.dream_id}`);
      } catch (err) {
        await handleFailure(
          cycle,
          {
            record_id: cycle.record_id,
            invention_id: cycle.invention_id,
            dream_id: cycle.dream_id,
            title: cycle.title,
            stage: 'feedback',
            error: `POST /api/dreams failed: ${err instanceof Error ? err.message : String(err)}`,
            behaviour: '',
            evidence: [],
          },
          now,
          options,
          summary,
        );
      }
    }
  }

  // 4b. Start runs for driver-seeded dreams (stuck-job, need, and
  // pending feedback dreams). Seeding without running is proven dead:
  // both Dec 2 feedback dreams sit at 0 iterations, because idle
  // dreaming creates its own dreams and never picks up unrun ones. At
  // most one run per tick, only when idle-stats shows no active run.
  // The control plane enforces the lock (409 when held), so a raced
  // start fails safe — never force past a live run.
  {
    const pendingRuns = state.pending_dream_runs.filter(
      (run) => run.status === 'pending' || run.status === 'running',
    );
    const hasCompleteFeedback = Object.values(state.cycles).some(
      (cycle) => cycle.status === 'complete' && cycle.feedback_dream_id !== null,
    );
    if (pendingRuns.length > 0 || hasCompleteFeedback) {
      if (options.dryRun) {
        const next = pendingRuns
          .filter((run) => run.status === 'pending')
          .sort((a, b) => a.seeded_at.localeCompare(b.seeded_at))[0];
        if (next) {
          options.log(`[dry-run] would start a run for dream ${next.dream_id} (${next.kind})`);
        }
      } else {
        const iterationsFn =
          options.dreamIterationsFn ??
          ((dreamId: string) =>
            getDreamIterations(dreamId, { controlPlane: options.controlPlane }));
        // Enqueue pending feedback dreams: complete cycles whose
        // feedback dream has <2 committed iterations and no run queued.
        for (const cycle of Object.values(state.cycles)) {
          if (cycle.status !== 'complete' || cycle.feedback_dream_id === null) continue;
          if (
            state.pending_dream_runs.some((run) => run.dream_id === cycle.feedback_dream_id)
          ) {
            continue;
          }
          try {
            const iterations = await iterationsFn(cycle.feedback_dream_id);
            if (iterations < DREAM_RUN_ITERATIONS) {
              state.pending_dream_runs.push({
                dream_id: cycle.feedback_dream_id,
                kind: 'feedback',
                job_id: cycle.job_id,
                seeded_at: cycle.completed_at ?? now,
                started_at: null,
                run_job_id: null,
                status: 'pending',
                note: '',
              });
              options.log(
                `loop-driver: feedback dream ${cycle.feedback_dream_id} queued for a run (${iterations} iterations so far)`,
              );
            }
          } catch (err) {
            const message = `chain read failed for feedback dream ${cycle.feedback_dream_id}: ${err instanceof Error ? err.message : String(err)}`;
            summary.errors.push(message);
            options.log(`loop-driver: ${message}`);
          }
        }
        // Refresh running runs: done at 2 iterations; stale (older
        // than the retry window, still <2) re-queues.
        for (const run of state.pending_dream_runs) {
          if (run.status !== 'running') continue;
          try {
            const iterations = await iterationsFn(run.dream_id);
            if (iterations >= DREAM_RUN_ITERATIONS) {
              run.status = 'done';
              summary.dream_runs_completed += 1;
              options.log(
                `loop-driver: run for ${run.dream_id} done (${iterations} iterations)`,
              );
            } else if (
              run.started_at !== null &&
              Date.now() - Date.parse(run.started_at) > DREAM_RUN_RETRY_AFTER_MS
            ) {
              run.status = 'pending';
              run.started_at = null;
              run.run_job_id = null;
              run.note = 'run exceeded the 2h retry window with <2 iterations — re-queued';
              options.log(`loop-driver: run for ${run.dream_id} stale, re-queued`);
            }
          } catch (err) {
            const message = `chain read failed for run ${run.dream_id}: ${err instanceof Error ? err.message : String(err)}`;
            summary.errors.push(message);
            options.log(`loop-driver: ${message}`);
          }
        }
        // Start one pending run, oldest first, when the lock is free.
        if (summary.dream_runs_started < MAX_DREAM_RUNS_STARTED_PER_TICK) {
          const next = state.pending_dream_runs
            .filter((run) => run.status === 'pending')
            .sort((a, b) => a.seeded_at.localeCompare(b.seeded_at))[0];
          if (next) {
            const idleStatsFn =
              options.idleStatsFn ?? (() => getIdleStats({ controlPlane: options.controlPlane }));
            try {
              const stats = await idleStatsFn();
              if (stats.active_run !== null) {
                options.log(
                  `loop-driver: dream lock held by ${stats.active_run} — no run started this tick`,
                );
              } else {
                const startFn =
                  options.startDreamRunFn ??
                  ((dreamId: string, iterations: number) =>
                    startDreamRun(dreamId, iterations, {
                      controlPlane: options.controlPlane,
                    }));
                try {
                  const run = await startFn(next.dream_id, DREAM_RUN_ITERATIONS);
                  next.status = 'running';
                  next.started_at = now;
                  next.run_job_id = run.job_id;
                  summary.dream_runs_started += 1;
                  options.log(
                    `loop-driver: started run ${run.job_id} for dream ${next.dream_id} (2 iterations)`,
                  );
                } catch (err) {
                  const message = `run start failed for ${next.dream_id}: ${err instanceof Error ? err.message : String(err)}`;
                  // A lock-held / already-in-flight refusal is "try
                  // later": leave it pending. Anything else (hollow,
                  // done, no such dream) is terminal for this dream.
                  if (/lock|already in flight|in flight/i.test(message)) {
                    options.log(`loop-driver: ${message} — left pending`);
                  } else {
                    next.status = 'skipped';
                    next.note = message;
                    summary.errors.push(message);
                    options.log(`loop-driver: ${message}`);
                  }
                }
              }
            } catch (err) {
              const message = `idle-stats read failed: ${err instanceof Error ? err.message : String(err)} — no run started this tick`;
              summary.errors.push(message);
              options.log(`loop-driver: ${message}`);
            }
          }
        }
      }
    }
  }

  // 5. Apply batched runner enforcements (one stop/edit/restart per batch window).
  // Dreamwork inserts ride the same window: they were collected by
  // step 3g and are applied here, never in their own stop/restart.
  // The runner is stopped for every apply, and a stop mid-tick kills
  // in-flight dispatches — the ballot/dreamwork starvation (a restart
  // on nearly every 5-min tick meant no dispatch ever survived a tick).
  // So edits queue across ticks and are applied at most once per
  // ENFORCEMENT_BATCH_TICKS ticks (30 min), or sooner when
  // ENFORCEMENT_BATCH_MAX_EDITS edits are queued. A quiet stretch
  // resets the wait: the counter keeps counting while no edits exist,
  // so the next edit after a quiet period applies on its first tick.
  // A deferred dreamwork insert is rebuilt by step 3g on the next tick
  // (dedup is the job id in live runner state), so nothing is lost.
  const pending = state.pending_enforcements;
  const edits: RunnerEdit[] = pending.map((item) => ({
    jobId: item.job_id,
    ...(item.status !== undefined ? { status: item.status } : {}),
    ...(item.enabled !== undefined ? { enabled: item.enabled } : {}),
  }));
  const allEdits = [...edits, ...dreamworkInserts];
  const batchTicks = options.enforcementBatchTicks ?? ENFORCEMENT_BATCH_TICKS;
  const batchMax = options.enforcementBatchMaxEdits ?? ENFORCEMENT_BATCH_MAX_EDITS;
  const ticksSinceApply = (state.enforcement_ticks_since_apply ?? 0) + 1;
  state.enforcement_ticks_since_apply = ticksSinceApply;
  const batchDue =
    allEdits.length > 0 &&
    (ticksSinceApply >= batchTicks || allEdits.length >= batchMax);
  if (allEdits.length > 0 && !batchDue) {
    options.log(
      `loop-driver: deferring ${allEdits.length} runner edit(s) — batch window tick ${ticksSinceApply}/${batchTicks}`,
    );
  }
  if (batchDue) {
    if (options.dryRun) {
      for (const edit of edits) {
        options.log(
          `[dry-run] would enforce runner edit: job ${edit.jobId} ${edit.status ? `status=${edit.status} ` : ''}${edit.enabled !== undefined ? `enabled=${edit.enabled}` : ''}`,
        );
      }
      for (const edit of dreamworkInserts) {
        options.log(
          `[dry-run] would insert dreamwork job ${edit.jobId} behind the ballots`,
        );
      }
    } else {
      try {
        const result = options.applyEditsFn
          ? await options.applyEditsFn(allEdits)
          : await applyRunnerEdits(allEdits);
        for (const edit of result.applied) {
          state.pending_enforcements = state.pending_enforcements.filter(
            (item) => item.job_id !== edit.jobId,
          );
          if (edit.status === 'failed') summary.jobs_failed += 1;
          if (edit.enabled === false) {
            summary.jobs_disabled += 1;
            const mapped = Object.values(state.cycles).find((c) => c.job_id === edit.jobId);
            if (mapped) mapped.one_off_disabled_at = now;
          }
          if (edit.insert !== undefined) {
            state.dreamwork_created[edit.jobId] = {
              job_id: edit.jobId,
              dream_id: edit.insert.dreamId,
              invention: edit.insert.invention,
              created_at: now,
            };
            summary.dreamwork_jobs_created += 1;
            options.log(`loop-driver: dreamwork job ${edit.jobId} created and front-inserted`);
          }
        }
        if (result.deferred) {
          options.log(`loop-driver: enforcement deferred — ${result.detail}`);
        } else {
          options.log(`loop-driver: enforcement applied — ${result.detail}`);
        }
        // Batch window resets only on a successful apply: a failed
        // apply leaves the counter past the window, so the next tick
        // retries at once instead of deferring for another window. A
        // deferral (dispatches in flight) likewise leaves the counter
        // past the window — the next tick retries at once.
        if (!result.deferred) {
          state.enforcement_ticks_since_apply = 0;
        }
      } catch (err) {
        const message = `runner enforcement failed (edits stay pending): ${err instanceof Error ? err.message : String(err)}`;
        summary.errors.push(message);
        options.log(`loop-driver: ${message}`);
      }
    }
  }

  state.last_tick = summary;
  if (!options.dryRun) saveState(options.stateDir, state);
  return { state, summary };
}

/** Pid lock: refuse a concurrent tick, steal a stale one (dead pid). */
export function acquireLock(stateDir: string): boolean {
  mkdirSync(stateDir, { recursive: true });
  const path = join(stateDir, 'driver.lock');
  if (existsSync(path)) {
    const pid = Number.parseInt(readFileSync(path, 'utf-8').trim(), 10);
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        // Dead pid — stale lock, fall through and steal it.
      }
    }
  }
  writeFileSync(path, `${process.pid}\n`, 'utf-8');
  return true;
}

export function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Wait for the pid lock, polling until it frees or the timeout elapses.
 * The daily digest MUST use this, never acquireLock: the digest runs once
 * a day at 19:00, which is also a driver-tick minute (every 5 minutes),
 * so an immediate exit on contention would miss the briefing every day.
 * The driver tick keeps the immediate acquireLock — it runs every 5
 * minutes, so skipping one contested tick is harmless.
 */
export function acquireLockWait(
  stateDir: string,
  timeoutMs: number,
  log: (message: string) => void = () => {},
): boolean {
  const startedAt = Date.now();
  for (;;) {
    if (acquireLock(stateDir)) return true;
    if (Date.now() - startedAt >= timeoutMs) {
      log(`loop-driver: lock still held after ${timeoutMs}ms — giving up`);
      return false;
    }
    sleepSync(2000);
  }
}

export function releaseLock(stateDir: string): void {
  try {
    rmSync(join(stateDir, 'driver.lock'), { force: true });
  } catch {
    // Lock release is best-effort; a stale lock is stolen next tick.
  }
}

function argValue(argv: string[], flag: string): string | undefined {
  const index = argv.indexOf(flag);
  return index >= 0 && index + 1 < argv.length ? argv[index + 1] : undefined;
}

function parseArgs(argv: string[]): TickOptions {
  return {
    stateDir: argValue(argv, '--state-dir') ?? DEFAULT_STATE_DIR,
    deploysDir: argValue(argv, '--deploys-dir') ?? DEFAULT_DEPLOYS_DIR,
    failuresDir: argValue(argv, '--failures-dir') ?? DEFAULT_FAILURES_DIR,
    needsDir: argValue(argv, '--needs-dir') ?? DEFAULT_NEEDS_DIR,
    dreamsDir: argValue(argv, '--dreams-dir') ?? DEFAULT_DREAMS_DIR,
    controlPlane: argValue(argv, '--control-plane') ?? DEFAULT_CONTROL_PLANE,
    runnerStateUrl: argv.includes('--skip-runner-state')
      ? null
      : (argValue(argv, '--runner-state') ?? DEFAULT_RUNNER_STATE_URL),
    dryRun: argv.includes('--dry-run'),
    log: (message: string) => console.log(message),
  };
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (!argv.includes('--once')) {
    console.log(
      'loop-driver: pass --once to run one tick (cron re-invokes every 5 minutes)',
    );
    return 2;
  }
  const options = parseArgs(argv);
  if (!acquireLock(options.stateDir)) {
    console.log('loop-driver: another tick is running — exiting');
    return 0;
  }
  try {
    const { summary } = await tick(options);
    console.log(
      `loop-driver: tick done — ${summary.cycles_new} new, ${summary.problem_reports_seen} problem reports, ` +
        `${summary.failures_handled} failures handled, ${summary.problem_dreams_created} problem dreams, ` +
        `${summary.jobs_failed} jobs failed, ${summary.jobs_disabled} jobs disabled, ` +
        `${summary.feedback_created} feedback dreams, ${summary.stuck_jobs_seen} stuck jobs seen, ` +
        `${summary.stuck_dreams_seeded} stuck dreams seeded, ${summary.need_dreams_seeded} need dreams seeded, ` +
        `${summary.dream_runs_started} runs started, ${summary.dream_runs_completed} runs completed, ` +
        `${summary.dreamwork_jobs_created} dreamwork jobs created, ` +
        `${summary.errors.length} errors`,
    );
    return 0;
  } catch (err) {
    console.error(
      `loop-driver: tick failed — ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  } finally {
    releaseLock(options.stateDir);
  }
}

const isMain = process.argv[1] !== undefined && process.argv[1].endsWith('loop-driver.mjs');
if (isMain) {
  process.exitCode = await main();
}

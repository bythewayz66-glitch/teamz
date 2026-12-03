/**
 * Loop feedback — the step that closes the loop back to dreamz.
 *
 * After Slack notifies, the loop returns to dreamz: the next cycle's
 * dream is seeded from what just went live. This module builds that
 * seed from a deploy record and creates the dream through the mem20
 * control plane on jnet1 (mem20controlz, 127.0.0.1:8890).
 *
 * Control-plane contract, verified Dec 2, 2026 against the deployed
 * service (`/api/health` → `{"status":"ok","service":"mem20-control"}`)
 * and the checked-in route (`POST /api/dreams`, body `{seed, kind}`):
 * - `POST /api/dreams` with `{"seed": "...", "kind": "active"}` creates
 *   a lineage and returns `{dream_id, kind, state_path, ...}`.
 * - Creating a dream costs nothing: no model is called until it is run.
 *   This module never starts a run — it only creates the record.
 * - The seed is capped at 4000 characters by the control plane; the
 *   builder truncates evidence lines to stay under that cap.
 * - From jnet1 localhost the API answers without a token (verified:
 *   `GET /api/dreams` returned the live dream list). The driver runs
 *   on jnet1, so it calls the loopback address directly.
 *
 * The seed always names its source deploy record, so the next dream is
 * traceable back to the exact landing it builds on.
 */

import type { DeployRecord } from './loop-records';

/** Control-plane seed limit (enforced by POST /api/dreams). */
export const MAX_SEED_CHARS = 4000;

export const CONTROL_PLANE_DEFAULT = 'http://127.0.0.1:8890';

/**
 * Form the next dream's seed from a deploy record: what landed, where
 * it lives, what it proved — and the ask: dream the next step that
 * builds on it instead of repeating it.
 */
export function buildFeedbackSeed(record: DeployRecord): string {
  const lines = [
    `Loop feedback from a live deploy: ${record.title}`,
    '',
    `What just went live: ${record.repo}@${record.sha.slice(0, 12)} (${record.branch}), landed ${record.landed_at}.`,
    `Live evidence: ${record.live_url}`,
  ];
  if (record.dream_id) {
    lines.push(`It implements invention ${record.invention_id} from dream ${record.dream_id}.`);
  } else {
    lines.push(`Source: pipeline landing ${record.record_id} (invention ${record.invention_id}).`);
  }
  for (const line of record.evidence.slice(0, 3)) {
    lines.push(`Evidence: ${line}`);
  }
  lines.push(
    '',
    'Dream the next step: what should this unlock, extend, or fix next, building on what just landed rather than repeating it? One concrete invention, grounded in the live system above.',
  );
  const seed = lines.join('\n');
  if (seed.length <= MAX_SEED_CHARS) return seed;
  return `${seed.slice(0, MAX_SEED_CHARS - 3)}...`;
}

export interface CreatedDream {
  dream_id: string;
  kind: string;
  state_path: string;
}

/** A failure, as the loop driver hands it to the dreamer. */
export interface ProblemFailure {
  record_id: string;
  invention_id: string;
  dream_id: string | null;
  title: string;
  /** Stage that failed, e.g. "teamz", "reviewer", "jnet1". */
  stage: string;
  /** Error text; empty when the failure is behaviour-only. */
  error: string;
  /** Observed wrong behaviour; empty when the failure is error-only. */
  behaviour: string;
  evidence: string[];
  /** Team sub-stage from a PROBLEM-DREAM report (design/build/implement/upgrade/document). */
  failedSubStage?: string;
  /** Agent that reported the failure, when known. */
  failedAgentId?: string;
  /** The acceptance criterion or behaviour that failed, as a checkable claim. */
  whatFailed?: string;
  /** What was already attempted in-stage — so the dreamer does not re-propose it. */
  tried?: string[];
  /** The reporter's best hypothesis, explicitly a hypothesis, or null when there is none. */
  suspectedCause?: string | null;
  /** The acceptance criteria the invention was judged against. */
  acceptance?: string;
  /** Teamz job id that was building this invention, when known. */
  jobId?: string;
}

/**
 * Form a problem dream's seed from a failure: what the invention is,
 * what failed, the error or behaviour. The dreamer dreams the fix —
 * not the original invention again.
 */
export function buildProblemDreamSeed(failure: ProblemFailure): string {
  const lines = [
    `Problem dream: ${failure.title} failed at ${failure.stage}${failure.failedSubStage ? ` (${failure.failedSubStage})` : ''} — dream the fix.`,
    '',
    `What the invention is: ${failure.title} (invention ${failure.invention_id}${failure.dream_id ? `, from dream ${failure.dream_id}` : ''}).`,
    `What failed: ${failure.whatFailed ?? (failure.behaviour !== '' ? failure.behaviour : `stage ${failure.stage}`)} (loop cycle ${failure.record_id}${failure.jobId ? `, job ${failure.jobId}` : ''}).`,
    `Error: ${failure.error !== '' ? failure.error : 'none reported'}.`,
    `Observed behaviour: ${failure.behaviour !== '' ? failure.behaviour : 'none reported'}.`,
  ];
  for (const line of failure.evidence.slice(0, 3)) {
    lines.push(`Evidence: ${line}`);
  }
  if (failure.tried && failure.tried.length > 0) {
    lines.push(`Already tried (do not re-propose): ${failure.tried.slice(0, 3).join('; ')}.`);
  }
  if (failure.suspectedCause !== undefined && failure.suspectedCause !== null && failure.suspectedCause !== '') {
    lines.push(`Hypothesis, not a finding: ${failure.suspectedCause}`);
  }
  if (failure.acceptance) {
    lines.push(`Acceptance criteria: ${failure.acceptance}`);
  }
  lines.push(
    '',
    'Dream the fix: find the root cause and the smallest change that makes this work, grounded in the live system. Do not re-dream the original invention — fix what broke.',
  );
  const seed = lines.join('\n');
  if (seed.length <= MAX_SEED_CHARS) return seed;
  return `${seed.slice(0, MAX_SEED_CHARS - 3)}...`;
}

type FetchFn = typeof fetch;

/**
 * Create a dream from an explicit seed. The shared POST behind the
 * feedback / problem / need creators: POST /api/dreams with
 * {seed, kind: 'active'}. Throws on a non-2xx response or a response
 * without a dream_id. Never starts a run — creation alone costs
 * nothing and calls no model.
 */
export async function createDream(
  seed: string,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<CreatedDream> {
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(`${base}/api/dreams`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ seed, kind: 'active' }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `control plane POST /api/dreams failed — HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data['dream_id'] !== 'string' || data['dream_id'].trim() === '') {
    throw new Error('control plane POST /api/dreams returned no dream_id');
  }
  return {
    dream_id: data['dream_id'] as string,
    kind: typeof data['kind'] === 'string' ? data['kind'] : 'active',
    state_path: typeof data['state_path'] === 'string' ? data['state_path'] : '',
  };
}

/**
 * Create the feedback dream on the control plane. Returns the created
 * dream. Throws on a non-2xx response or a response without a dream_id.
 * Never starts a run — creation alone costs nothing and calls no model.
 */
export async function createFeedbackDream(
  record: DeployRecord,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<CreatedDream> {
  return createDream(buildFeedbackSeed(record), options);
}

/**
 * Create a problem dream for a failure. Same endpoint and contract as
 * the feedback dream; only the seed differs. Never starts a run.
 */
export async function createProblemDream(
  failure: ProblemFailure,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<CreatedDream> {
  return createDream(buildProblemDreamSeed(failure), options);
}

/** A stuck Teamz job, as the loop driver hands it to the dreamer. */
export interface StuckJob {
  jobId: string;
  jobName: string;
  /** Team sub-stage with the consecutive failures (design/build/implement/upgrade/document). */
  stage: string;
  /** Consecutive failed runs of that stage. */
  consecutive: number;
  /** Verbatim output of the last failed run (truncated by the caller). */
  lastError: string;
  /** Ids of the consecutive failed runs, oldest first. */
  runIds: string[];
  /** The job's brief, truncated — the acceptance context for the dream. */
  brief: string;
}

/**
 * Turn a stuck job into the ProblemFailure the problem-dream seed is
 * built from. The seed carries what the job is, what failed (stage +
 * consecutive count), the verbatim last error, the failed run ids as
 * evidence, the runs as "already tried", and the job's brief as the
 * acceptance context. The suspected cause stays null: never invent one.
 */
export function stuckJobToProblemFailure(job: StuckJob): ProblemFailure {
  return {
    record_id: `stuck-${job.jobId}`,
    invention_id: job.jobId,
    dream_id: null,
    title: `Stuck job ${job.jobId}: ${job.jobName}`,
    stage: 'teamz',
    error: job.lastError,
    behaviour: `stage ${job.stage} failed ${job.consecutive} consecutive runs on job ${job.jobId} — the fleet cannot get through it`,
    evidence: job.runIds.map((id) => `run ${id} (${job.stage}): failed`),
    failedSubStage: job.stage,
    whatFailed: `stage ${job.stage} failed ${job.consecutive} consecutive runs`,
    tried: job.runIds.map((id) => `run ${id} (${job.stage})`),
    suspectedCause: null,
    acceptance: job.brief,
    jobId: job.jobId,
  };
}

/** A mem20 need, as the Orchestrator writes it to the needs inbox. */
export interface Mem20Need {
  /** One concrete need, stated as a need. */
  need: string;
  /** Who wrote it, e.g. 'agent-orchestrator'. */
  source: string;
  /** ISO timestamp when it was written. */
  at: string;
  /** Teamz job the need relates to, when there is one. */
  job_id?: string;
}

/**
 * Validate an unknown JSON value as a mem20 need file. Throws on the
 * first bad field. The need text must fit the control-plane seed cap;
 * the driver truncates the built seed as a second guard.
 */
export function parseNeedFile(value: unknown): Mem20Need {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('need file must be a JSON object');
  }
  const need = value as Record<string, unknown>;
  if (typeof need['need'] !== 'string' || (need['need'] as string).trim() === '') {
    throw new Error('need file field need must be a non-empty string');
  }
  if ((need['need'] as string).length > MAX_SEED_CHARS) {
    throw new Error(`need file field need must fit ${MAX_SEED_CHARS} characters`);
  }
  if (typeof need['source'] !== 'string' || (need['source'] as string).trim() === '') {
    throw new Error('need file field source must be a non-empty string');
  }
  if (typeof need['at'] !== 'string' || Number.isNaN(Date.parse(need['at'] as string))) {
    throw new Error('need file field at must be an ISO timestamp');
  }
  if (
    need['job_id'] !== undefined &&
    need['job_id'] !== null &&
    (typeof need['job_id'] !== 'string' || (need['job_id'] as string).trim() === '')
  ) {
    throw new Error('need file field job_id must be a string or null');
  }
  return {
    need: (need['need'] as string).trim(),
    source: (need['source'] as string).trim(),
    at: (need['at'] as string).trim(),
    ...(typeof need['job_id'] === 'string' && (need['job_id'] as string).trim() !== ''
      ? { job_id: (need['job_id'] as string).trim() }
      : {}),
  };
}

/**
 * Form a need dream's seed: the need stated as a need, who raised it
 * and when, and the ask — the smallest invention that meets it,
 * grounded in the live system, not a re-dream of an existing tool.
 */
export function buildNeedDreamSeed(need: Mem20Need): string {
  const lines = [
    `mem20 need, raised by ${need.source} (${need.at}):`,
    '',
    need.need,
  ];
  if (need.job_id) {
    lines.push(`Related Teamz job: ${need.job_id}.`);
  }
  lines.push(
    '',
    'Dream the smallest invention that meets this need, grounded in the live mem20 system. One concrete invention: what it is, the smallest real version, and what it must not break. Do not re-dream an existing tool — check what the estate already has first.',
  );
  const seed = lines.join('\n');
  if (seed.length <= MAX_SEED_CHARS) return seed;
  return `${seed.slice(0, MAX_SEED_CHARS - 3)}...`;
}

/**
 * Create a need dream on the control plane. Same endpoint and contract
 * as the feedback/problem dreams; only the seed differs. Never starts
 * a run.
 */
export async function createNeedDream(
  need: Mem20Need,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<CreatedDream> {
  return createDream(buildNeedDreamSeed(need), options);
}

// --- Run control -----------------------------------------------------------

/** A dream run job, as the control plane reports it. */
export interface DreamRun {
  job_id: string;
  dream_id: string;
  status: string;
}

/**
 * Start a dream run: POST /api/dreams/runs {dream_id, iterations}.
 * Returns the run job to poll — the run itself takes minutes, and a
 * 2-iteration run takes on the order of an hour. Throws on a non-2xx
 * response; a 409 carries the engine's refusal (lock held by another
 * run, hollow lineage, already done, or a run for this dream already
 * in flight). Callers must check the lock is free first (getIdleStats)
 * and treat a 409 as "try later", never as a reason to force a run.
 */
export async function startDreamRun(
  dreamId: string,
  iterations: number,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<DreamRun> {
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(`${base}/api/dreams/runs`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ dream_id: dreamId, iterations }),
  });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `control plane POST /api/dreams/runs failed — HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data['job_id'] !== 'string' || data['job_id'].trim() === '') {
    throw new Error('control plane POST /api/dreams/runs returned no job_id');
  }
  return {
    job_id: data['job_id'] as string,
    dream_id: typeof data['dream_id'] === 'string' ? data['dream_id'] : dreamId,
    status: typeof data['status'] === 'string' ? data['status'] : 'running',
  };
}

/**
 * Read the idle stats: who holds the run lock right now, if anyone.
 * The driver checks this before starting a run — a non-null active_run
 * means wait, never force. NOTE the live shape: active_run is an
 * OBJECT ({dream_id, token, since, pid, ...}) when a run holds the
 * lock, not a string — a truthy object counts as busy, and the
 * dream_id is the readable form. (Verified live Dec 3, 2026: an
 * idle-dreaming run held the lock as an object; a string-only check
 * would have read it as free.)
 */
export async function getIdleStats(options: {
  controlPlane?: string;
  fetchFn?: FetchFn;
} = {}): Promise<{ active_run: string | null }> {
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(`${base}/api/dreams/idle-stats`, { method: 'GET' });
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `control plane GET /api/dreams/idle-stats failed — HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  const active = data['active_run'];
  if (active === null || active === undefined) return { active_run: null };
  if (typeof active === 'string') {
    return { active_run: active.trim() !== '' ? active : null };
  }
  if (typeof active === 'object') {
    const dreamId = (active as Record<string, unknown>)['dream_id'];
    if (typeof dreamId === 'string' && dreamId.trim() !== '') return { active_run: dreamId };
    return { active_run: JSON.stringify(active).slice(0, 120) };
  }
  return { active_run: null };
}

/**
 * How many iterations a dream has committed, via the chain endpoint.
 * The driver uses this to tell a pending run is done (2 committed
 * iterations) without reading lineage files.
 */
export async function getDreamIterations(
  dreamId: string,
  options: {
    controlPlane?: string;
    fetchFn?: FetchFn;
  } = {},
): Promise<number> {
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const response = await fetchFn(
    `${base}/api/dreams/${encodeURIComponent(dreamId)}/chain`,
    { method: 'GET' },
  );
  if (!response.ok) {
    const body = await response.text().catch(() => '');
    throw new Error(
      `control plane GET /api/dreams/${dreamId}/chain failed — HTTP ${response.status}${body ? `: ${body.slice(0, 200)}` : ''}`,
    );
  }
  const data = (await response.json()) as Record<string, unknown>;
  if (typeof data['iterations'] !== 'number') {
    throw new Error(`control plane chain for ${dreamId} returned no iterations count`);
  }
  return data['iterations'] as number;
}

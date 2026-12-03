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
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const seed = buildFeedbackSeed(record);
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
  const base = (options.controlPlane ?? CONTROL_PLANE_DEFAULT).replace(/\/$/, '');
  const fetchFn = options.fetchFn ?? fetch;
  const seed = buildProblemDreamSeed(failure);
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

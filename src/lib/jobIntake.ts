/**
 * Job intake deduplicator — one job per real need, not one per mention.
 *
 * Teamily.md records the failure this prevents: the retired Orchestrator's
 * 15-minute triage cron posted 97 identical gate messages into the Build Room
 * before the call was removed. The same shape is still open on the *creation*
 * side — nothing stops two agents (or the same agent on two ticks) from
 * filing the same job twice, and a duplicate job is not a harmless extra row:
 * it doubles the Reviewer load, the dispatch slots and the budget burn for one
 * unit of work.
 *
 * Dedupe today exists only for stuck-job dreams (`loop-driver` fingerprints a
 * need by last error). This module is the intake-side equivalent: a stable
 * fingerprint of what a job *is*, and a window in which an identical job is
 * refused with a pointer to the one that already exists.
 *
 * Pure and DOM-free. It never creates or edits a job; it answers a question
 * the caller asks before creating one.
 */

import type { JobStage } from './jobs';

/** How long an identical job blocks a new one. */
export const INTAKE = {
  windowMs: 24 * 60 * 60 * 1000,
} as const;

/** The minimum a job must expose for a fingerprint. */
export interface IntakeCandidate {
  id: string;
  name: string;
  channelId: string;
  stages: Array<{ stage: JobStage; agentId: string }>;
  createdAt: number;
}

/**
 * Normalise one text field: lowercase, strip punctuation, collapse runs of
 * whitespace. "Ship  Release!" and "ship release" must fingerprint the same,
 * or the dedupe is defeated by a stray capital.
 */
export function normalizeText(s: string): string {
  return s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim()
    .replace(/\s+/g, ' ');
}

/**
 * A stable fingerprint of a job's identity: its normalised name, its channel,
 * and its stage chain in order (stage + owner). Deliberately excludes the
 * prompt text — two jobs that do the same stages with the same owners in the
 * same channel are the same job, however the prompt was worded.
 */
export function jobFingerprint(job: {
  name: string;
  channelId: string;
  stages: Array<{ stage: JobStage; agentId: string }>;
}): string {
  const chain = job.stages.map((s) => `${s.stage}:${s.agentId}`).join('>');
  return `${normalizeText(job.name)}|${job.channelId}|${chain}`;
}

export interface IntakeDecision {
  /** True when an identical job already exists inside the window. */
  duplicate: boolean;
  fingerprint: string;
  /** The job that already covers this need, when there is one. */
  existing: { id: string; name: string; createdAt: number } | null;
  reason: string;
}

/**
 * Decide whether a candidate job is a duplicate of one already on the books.
 *
 * Only jobs created inside the window count: an old, finished job of the same
 * shape is history, and re-running that work later is legitimate. The newest
 * match wins, so the pointer names the job a human would actually look at.
 */
export function checkIntake(
  candidate: { name: string; channelId: string; stages: Array<{ stage: JobStage; agentId: string }> },
  existing: IntakeCandidate[],
  nowMs: number,
  windowMs: number = INTAKE.windowMs,
): IntakeDecision {
  const fingerprint = jobFingerprint(candidate);
  const since = nowMs - windowMs;
  const matches = existing
    .filter((j) => j.createdAt > since && jobFingerprint(j) === fingerprint)
    .sort((a, b) => b.createdAt - a.createdAt);
  const hit = matches[0];
  if (!hit) {
    return { duplicate: false, fingerprint, existing: null, reason: 'no identical job in the intake window' };
  }
  return {
    duplicate: true,
    fingerprint,
    existing: { id: hit.id, name: hit.name, createdAt: hit.createdAt },
    reason: `an identical job already exists: "${hit.name}" (${hit.id}) — extend that one instead of filing a second`,
  };
}

/**
 * Loop records — the handoff artifacts the loop driver consumes.
 *
 * A deploy record is the deploy step's proof that something went live
 * (SHA, repo, live URL, evidence). A failure record is a stage owner's
 * typed report that an invention failed. Both are plain JSON files
 * dropped in the loop directories on jnet1; the driver never invents
 * them, it only reads them.
 *
 * Deploy records live in /opt/mem20/store/loop/deploys/, failure
 * records in /opt/mem20/store/loop/failures/. Files are kept as audit
 * and never deleted by the driver.
 */

/** What went live. Written by the deploy step; read by the loop driver. */
export interface DeployRecord {
  /** Stable id for this landing, e.g. "loop-pipeline-v1". */
  record_id: string;
  /** Invention this landing implements, e.g. a dream invention id. */
  invention_id: string;
  /** Dream the invention came from, when known; null for pipeline landings. */
  dream_id: string | null;
  /** One-line human title of what went live. */
  title: string;
  /** Full git SHA that went live. */
  sha: string;
  /** Repo that went live, e.g. "bythewayz66-glitch/teamz". */
  repo: string;
  /** Branch that went live. */
  branch: string;
  /** Live URL proving it: commit URL, deployed page, or control-plane link. */
  live_url: string;
  /** Extra evidence lines or URLs (verification output, log lines). */
  evidence: string[];
  /** ISO timestamp of the landing. */
  landed_at: string;
  /** Optional string the live page must contain for live verification; null skips the marker check. */
  live_marker: string | null;
  /** Problem dream this landing fixes, when it is fix work from a failure cycle. */
  fixes_problem_dream_id: string | null;
  /** Previous cycle this landing continues, when known. */
  parent_record_id: string | null;
  /** Teamz job id that built this invention, when known (used for job enforcement). */
  job_id: string | null;
}

const REQUIRED_STRING_FIELDS: Array<keyof DeployRecord> = [
  'record_id',
  'invention_id',
  'title',
  'sha',
  'repo',
  'branch',
  'live_url',
  'landed_at',
];

/** Validate an unknown JSON value as a DeployRecord. Throws on the first bad field. */
export function parseDeployRecord(value: unknown): DeployRecord {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('deploy record must be a JSON object');
  }
  const record = value as Record<string, unknown>;
  for (const field of REQUIRED_STRING_FIELDS) {
    const fieldValue = record[field];
    if (typeof fieldValue !== 'string' || fieldValue.trim() === '') {
      throw new Error(`deploy record field ${field} must be a non-empty string`);
    }
  }
  if (
    record['dream_id'] !== null &&
    (typeof record['dream_id'] !== 'string' || record['dream_id'].trim() === '')
  ) {
    throw new Error('deploy record field dream_id must be a string or null');
  }
  if (!Array.isArray(record['evidence'])) {
    throw new Error('deploy record field evidence must be an array of strings');
  }
  for (const line of record['evidence']) {
    if (typeof line !== 'string') {
      throw new Error('deploy record field evidence must be an array of strings');
    }
  }
  if (Number.isNaN(Date.parse(record['landed_at'] as string))) {
    throw new Error('deploy record field landed_at must be an ISO timestamp');
  }
  const optional = (field: string): string | null => {
    const fieldValue = record[field];
    if (fieldValue === undefined || fieldValue === null) return null;
    if (typeof fieldValue !== 'string' || fieldValue.trim() === '') {
      throw new Error(`deploy record field ${field} must be a string or null`);
    }
    return fieldValue.trim();
  };
  const parsed: DeployRecord = {
    record_id: (record['record_id'] as string).trim(),
    invention_id: (record['invention_id'] as string).trim(),
    dream_id: (record['dream_id'] as string | null) === null ? null : (record['dream_id'] as string).trim(),
    title: (record['title'] as string).trim(),
    sha: (record['sha'] as string).trim(),
    repo: (record['repo'] as string).trim(),
    branch: (record['branch'] as string).trim(),
    live_url: (record['live_url'] as string).trim(),
    evidence: (record['evidence'] as string[]).map((line) => line.trim()).filter(Boolean),
    landed_at: (record['landed_at'] as string).trim(),
    live_marker: optional('live_marker'),
    fixes_problem_dream_id: optional('fixes_problem_dream_id'),
    parent_record_id: optional('parent_record_id'),
    job_id: optional('job_id'),
  };
  return parsed;
}

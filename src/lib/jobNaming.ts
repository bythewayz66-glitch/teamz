/**
 * Job naming — two jobs with the same name are two jobs.
 *
 * Gap. `lib/jobs.ts` `createJob` requires a non-empty name and nothing else.
 * `lib/jobIntake.ts` (Batch 5) fingerprints a job to catch a duplicate filing,
 * but the fingerprint is a hash: a human looking at the job list sees two
 * "Ship the release" rows and cannot tell which is which. The duplicate is
 * caught mechanically and still confusing to read.
 *
 * This module makes a job's display name unique and stable: the first keeps
 * its name, later ones get a suffix, and the suffix is positional so it does
 * not change when the list is re-sorted.
 */

export interface NamedJob {
  id: string;
  name: string;
}

export interface UniqueName {
  id: string;
  /** The name to display. */
  displayName: string;
  /** True when a suffix was added. */
  disambiguated: boolean;
}

/**
 * Give every job a unique display name. The earliest job (by position in the
 * input, which the caller supplies in creation order) keeps the plain name;
 * each later collision gets ` (2)`, ` (3)` … in that order. The suffix is
 * positional, not id-derived, because a positional suffix is what a reader
 * expects — "the second one" — and the input order is stable.
 */
export function uniqueNames(jobs: NamedJob[]): UniqueName[] {
  const counts = new Map<string, number>();
  return jobs.map((j) => {
    const base = j.name.trim() || '(unnamed job)';
    const n = (counts.get(base) ?? 0) + 1;
    counts.set(base, n);
    return {
      id: j.id,
      displayName: n === 1 ? base : `${base} (${n})`,
      disambiguated: n > 1,
    };
  });
}

/** The display name for one job, given the jobs that came before it. */
export function displayNameFor(job: NamedJob, earlier: NamedJob[]): string {
  const same = earlier.filter((e) => (e.name.trim() || '(unnamed job)') === (job.name.trim() || '(unnamed job)')).length;
  const base = job.name.trim() || '(unnamed job)';
  return same === 0 ? base : `${base} (${same + 1})`;
}

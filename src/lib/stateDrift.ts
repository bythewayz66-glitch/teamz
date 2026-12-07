/**
 * State drift — the runner's memory and its disk disagree.
 *
 * Gap. `scripts/runner-lib.ts` keeps `RunnerState` in memory and writes it to
 * `state.json`; `loadRunnerState` reads it back at boot. Nothing compares the
 * two while the runner is up. If a write fails (disk full, permissions, a
 * killed process mid-write) the in-memory state keeps advancing while the
 * file stays behind, and the next restart silently rewinds every job to the
 * last successful write — re-running stages that already completed.
 *
 * This module compares a snapshot of what memory believes with what disk
 * holds and reports the divergence in the terms that matter: which jobs moved,
 * and in which direction. It never repairs anything; a repair is a decision.
 */

export interface JobFingerprint {
  id: string;
  currentStageIndex: number;
  status: string;
  runCount: number;
  updatedAt: number;
}

export type DriftKind = 'memory-ahead' | 'disk-ahead' | 'missing-on-disk' | 'missing-in-memory';

export interface JobDrift {
  jobId: string;
  kind: DriftKind;
  memory: JobFingerprint | null;
  disk: JobFingerprint | null;
  reason: string;
}

export interface DriftReport {
  drifted: JobDrift[];
  /** True when memory and disk agree on every job. */
  inSync: boolean;
  reason: string;
}

/**
 * Compare two snapshots. "Ahead" is decided by `updatedAt` first, then by
 * `runCount`, then by stage index — the same order the runner advances them,
 * so a job that gained a run is ahead even if its stage did not move.
 */
export function detectDrift(memory: JobFingerprint[], disk: JobFingerprint[]): DriftReport {
  const mem = new Map(memory.map((j) => [j.id, j]));
  const dsk = new Map(disk.map((j) => [j.id, j]));
  const drifted: JobDrift[] = [];

  for (const [id, m] of mem) {
    const d = dsk.get(id);
    if (!d) {
      drifted.push({ jobId: id, kind: 'missing-on-disk', memory: m, disk: null, reason: 'The job exists in memory but was never written to disk.' });
      continue;
    }
    if (m.updatedAt === d.updatedAt && m.runCount === d.runCount && m.currentStageIndex === d.currentStageIndex) continue;
    const memoryAhead =
      m.updatedAt > d.updatedAt ||
      (m.updatedAt === d.updatedAt && m.runCount > d.runCount) ||
      (m.updatedAt === d.updatedAt && m.runCount === d.runCount && m.currentStageIndex > d.currentStageIndex);
    drifted.push({
      jobId: id,
      kind: memoryAhead ? 'memory-ahead' : 'disk-ahead',
      memory: m,
      disk: d,
      reason: memoryAhead
        ? `Memory is at stage ${m.currentStageIndex} with ${m.runCount} runs; disk is at stage ${d.currentStageIndex} with ${d.runCount}. A restart would rewind this job.`
        : `Disk is at stage ${d.currentStageIndex} with ${d.runCount} runs; memory is behind at stage ${m.currentStageIndex}.`,
    });
  }
  for (const [id, d] of dsk) {
    if (!mem.has(id)) {
      drifted.push({ jobId: id, kind: 'missing-in-memory', memory: null, disk: d, reason: 'The job is on disk but not in memory; it will not run until the next load.' });
    }
  }

  const inSync = drifted.length === 0;
  return {
    drifted,
    inSync,
    reason: inSync
      ? `Memory and disk agree on all ${memory.length} job${memory.length === 1 ? '' : 's'}.`
      : `${drifted.length} job${drifted.length === 1 ? '' : 's'} disagree between memory and disk.`,
  };
}

/** The jobs a restart would rewind — the ones worth saving before anything else. */
export function rewindRisk(report: DriftReport): string[] {
  return report.drifted.filter((d) => d.kind === 'memory-ahead' || d.kind === 'missing-on-disk').map((d) => d.jobId);
}

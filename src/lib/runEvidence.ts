/**
 * Run evidence — a stage run that says it passed, with nothing to show.
 *
 * Gap. `lib/jobs.ts` `StageRun` records `output` and `status`. A run marked
 * `ok` with an empty or one-word output is accepted, and `lib/stageGate.ts`
 * catches the empty case only for the stages it gates. For a command stage the
 * output is the command's stdout, which can be empty on success — so "empty"
 * is not the same as "nothing happened", and the two are currently
 * indistinguishable in the record.
 *
 * This module asks a narrower question than the gate: does this run carry the
 * evidence its kind requires? A prompt stage needs words; a command stage
 * needs an exit code. It never re-judges quality.
 */

export type RunKind = 'prompt' | 'command';

export interface RunEvidenceInput {
  kind: RunKind;
  status: string;
  output: string;
  /** For a command stage: the exit code, when the runner captured one. */
  exitCode?: number | null;
}

export interface EvidenceVerdict {
  /** True when the run carries the evidence its kind requires. */
  evidenced: boolean;
  reason: string;
}

/**
 * A prompt run needs non-whitespace output. A command run needs an exit code
 * of 0 — its stdout may legitimately be empty, so output is not the evidence.
 * A run that is not `ok` is not judged here: a failure is its own evidence.
 */
export function checkRunEvidence(run: RunEvidenceInput): EvidenceVerdict {
  if (run.status !== 'ok') {
    return { evidenced: true, reason: `The run is ${run.status}, so there is no success to evidence.` };
  }
  if (run.kind === 'command') {
    if (run.exitCode === undefined || run.exitCode === null) {
      return { evidenced: false, reason: 'A command run marked ok has no exit code recorded, so success cannot be shown.' };
    }
    if (run.exitCode !== 0) {
      return { evidenced: false, reason: `A command run marked ok recorded exit code ${run.exitCode}.` };
    }
    return { evidenced: true, reason: 'The command exited 0.' };
  }
  if (!run.output.trim()) {
    return { evidenced: false, reason: 'A prompt run marked ok has no output, so there is nothing to show for it.' };
  }
  return { evidenced: true, reason: `The prompt run produced ${run.output.trim().length} characters of output.` };
}

/**
 * Stage skip guard — a stage that "passed" without doing anything.
 *
 * Gap. `lib/jobs.ts` `completeStageRun` advances the stage when the run is
 * marked ok. `lib/stageGate.ts` refuses an empty reply, but a reply of
 * "NO-CHANGE" is a legitimate pass for the implement stage and a silent
 * no-op everywhere else. A design stage that answers NO-CHANGE has designed
 * nothing; a document stage that answers NO-CHANGE has written nothing. The
 * job then advances to the next stage with an empty handoff, and the failure
 * surfaces three stages later as "the build has no design".
 *
 * This module decides whether a stage's output is a real deliverable for that
 * stage, and names the stages where NO-CHANGE is honest.
 */

export const NO_CHANGE_STAGES = ['implement'] as const;

export interface SkipVerdict {
  /** May the stage advance? */
  advance: boolean;
  /** True when the output is a no-op that this stage may not claim. */
  skipped: boolean;
  reason: string;
}

const NO_CHANGE_RE = /^\s*(?:NO[- ]?CHANGE|no changes? (?:needed|required)|nothing to change)\b/i;

/**
 * `stage` is the lifecycle stage; `output` is the reply. A stage outside
 * `NO_CHANGE_STAGES` that answers NO-CHANGE is refused, because the stage's
 * whole purpose is to produce something.
 */
export function guardStageSkip(input: {
  stage: string;
  output: string;
  /** Minimum non-empty lines a substantive reply needs. */
  minLines?: number;
}): SkipVerdict {
  const minLines = input.minLines ?? 2;
  const text = input.output.trim();
  if (!text) return { advance: false, skipped: true, reason: 'The stage produced no output at all.' };

  const declaresNoChange = NO_CHANGE_RE.test(text);
  const mayNoChange = (NO_CHANGE_STAGES as readonly string[]).includes(input.stage);
  if (declaresNoChange && !mayNoChange) {
    return {
      advance: false,
      skipped: true,
      reason: `The ${input.stage} stage answered NO-CHANGE, but only ${NO_CHANGE_STAGES.join(', ')} may legitimately have nothing to change.`,
    };
  }
  if (declaresNoChange && mayNoChange) {
    return { advance: true, skipped: false, reason: `The ${input.stage} stage verified there is nothing to change.` };
  }
  const lines = text.split('\n').filter((l) => l.trim()).length;
  if (lines < minLines) {
    return {
      advance: false,
      skipped: true,
      reason: `The ${input.stage} stage produced ${lines} non-empty line${lines === 1 ? '' : 's'}; a deliverable needs at least ${minLines}.`,
    };
  }
  return { advance: true, skipped: false, reason: `The ${input.stage} stage produced a ${lines}-line deliverable.` };
}

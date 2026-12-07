/**
 * Stage handoff contract — the next stage reads a summary, not the work.
 *
 * Gap. `lib/jobs.ts` `buildStagePrompt` pastes the previous stage's output
 * into the next prompt, sliced at 1500 chars. A 1500-char slice of a long
 * report is the *beginning* of it, which is usually the preamble — so the
 * build stage receives the design stage's introduction and none of its
 * decisions. The slice is a truncation, not a summary, and nothing marks the
 * difference.
 *
 * This module builds a handoff that is honest about what it is: the stage's
 * own stated decisions and artefacts, extracted from its output, plus an
 * explicit note when the full text was longer. It does not summarise with a
 * model; it selects the lines that carry decisions.
 */

export interface Handoff {
  stage: string;
  /** The lines selected as the handoff. */
  text: string;
  /** True when the source was longer than the handoff. */
  truncated: boolean;
  /** Characters in the source output. */
  sourceChars: number;
  reason: string;
}

export const HANDOFF = {
  /** The handoff never exceeds this. */
  maxChars: 1_200,
  /** At most this many decision lines. */
  maxLines: 12,
} as const;

/** Lines that carry a decision, an artefact or a constraint. */
const SIGNAL_RE = /\b(decided|decision|chose|chosen|will|must|shall|created|added|changed|removed|file|path|endpoint|schema|interface|contract|constraint|because|therefore|so that)\b/i;

/**
 * Select the handoff. Decision-bearing lines come first, in their original
 * order; if there are none, the first lines are used, because a stage that
 * stated no decision still said something. Either way the result is capped and
 * `truncated` says whether anything was left out.
 */
export function buildHandoff(stage: string, output: string, opts: { maxChars?: number; maxLines?: number } = {}): Handoff {
  const maxChars = opts.maxChars ?? HANDOFF.maxChars;
  const maxLines = opts.maxLines ?? HANDOFF.maxLines;
  if (!(maxChars > 0)) throw new Error('maxChars must be positive');
  if (!Number.isInteger(maxLines) || maxLines < 1) throw new Error('maxLines must be a positive integer');

  const source = output.trim();
  if (!source) return { stage, text: '', truncated: false, sourceChars: 0, reason: 'The stage produced no output to hand off.' };

  const lines = source.split('\n').map((l) => l.trim()).filter(Boolean);
  const signal = lines.filter((l) => SIGNAL_RE.test(l));
  const chosen = (signal.length > 0 ? signal : lines).slice(0, maxLines);

  let text = '';
  for (const line of chosen) {
    const next = text ? `${text}\n${line}` : line;
    if (next.length > maxChars) break;
    text = next;
  }
  if (!text) text = chosen[0].slice(0, maxChars);

  const truncated = text.length < source.length;
  return {
    stage,
    text,
    truncated,
    sourceChars: source.length,
    reason: truncated
      ? `Handoff is ${text.length} of ${source.length} chars, selected from ${signal.length > 0 ? 'decision-bearing' : 'leading'} lines.`
      : `Handoff carries the whole ${source.length}-char output.`,
  };
}

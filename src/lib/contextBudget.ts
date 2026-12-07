/**
 * Context budget — fit the upstream stage outputs into a bounded prompt.
 *
 * Gap. `lib/jobs.ts` `buildStagePrompt` slices each context block at 1500
 * chars and the retry feedback at 1000, but there is no cap on the total. A
 * job with seven upstream stages therefore pastes up to 10,500 chars of
 * context plus the prompt, the standing rule and the runner line — and the
 * provider's context limit is discovered by the request failing, not by the
 * prompt being built.
 *
 * This module decides which blocks fit and which are dropped, and says so.
 * The rule: the stage immediately before the current one is always kept (it
 * is the handoff), then the most recent remaining stages, oldest dropped
 * first. A dropped block is reported, never silently omitted.
 */

export interface ContextBlock {
  stage: string;
  text: string;
  /** Epoch ms the block's run finished; used to order equally-ranked blocks. */
  finishedAt: number;
}

export interface FittedBlock {
  stage: string;
  text: string;
  /** True when this block was cut to fit. */
  truncated: boolean;
}

export interface FittedContext {
  blocks: FittedBlock[];
  /** Stages whose block did not fit at all. */
  dropped: string[];
  usedChars: number;
  reason: string;
}

export const CONTEXT_BUDGET = {
  /** Total characters the context section may use. */
  maxChars: 6_000,
  /** No single block may exceed this, even when there is room. */
  perBlockChars: 1_500,
} as const;

/**
 * `blocks` are in lifecycle order (oldest stage first). `currentStage` is the
 * stage being built, so the block immediately before it is the handoff.
 */
export function fitContext(
  blocks: ContextBlock[],
  opts: { maxChars?: number; perBlockChars?: number; currentStage?: string } = {},
): FittedContext {
  const maxChars = opts.maxChars ?? CONTEXT_BUDGET.maxChars;
  const perBlockChars = opts.perBlockChars ?? CONTEXT_BUDGET.perBlockChars;
  if (!(maxChars > 0)) throw new Error('maxChars must be positive');
  if (!(perBlockChars > 0)) throw new Error('perBlockChars must be positive');

  const ordered = [...blocks].sort((a, b) => a.finishedAt - b.finishedAt);
  const handoff = ordered.length > 0 ? ordered[ordered.length - 1] : null;
  // Newest first, so the blocks closest to the current stage win the budget.
  const candidates = [...ordered].reverse();

  const kept: FittedBlock[] = [];
  const dropped: string[] = [];
  let used = 0;

  for (const block of candidates) {
    const isHandoff = handoff !== null && block.stage === handoff.stage;
    const room = maxChars - used;
    if (room <= 0) {
      dropped.push(block.stage);
      continue;
    }
    const limit = Math.min(perBlockChars, room);
    if (block.text.length <= limit) {
      kept.push({ stage: block.stage, text: block.text, truncated: false });
      used += block.text.length;
      continue;
    }
    // The handoff is always kept, cut to whatever room is left; anything else
    // that does not fit whole is dropped rather than half-quoted.
    if (isHandoff) {
      kept.push({ stage: block.stage, text: block.text.slice(0, limit), truncated: true });
      used += limit;
    } else {
      dropped.push(block.stage);
    }
  }

  // Restore lifecycle order for the prompt.
  kept.sort((a, b) => ordered.findIndex((o) => o.stage === a.stage) - ordered.findIndex((o) => o.stage === b.stage));
  const reason =
    dropped.length === 0
      ? `All ${kept.length} context block${kept.length === 1 ? '' : 's'} fit in ${used} of ${maxChars} chars.`
      : `${kept.length} block${kept.length === 1 ? '' : 's'} kept in ${used} of ${maxChars} chars; dropped ${dropped.join(', ')}.`;
  return { blocks: kept, dropped, usedChars: used, reason };
}

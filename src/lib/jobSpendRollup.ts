/**
 * Job cost attribution — which job spent the money.
 *
 * Gap. `lib/usageLedger.ts` records usage per agent per day, and
 * `lib/metering.ts` reports it per agent and per provider. Neither records
 * which *job* the spend belonged to. When a fleet budget is exceeded, the
 * question "which job ate it" cannot be answered from the ledger — the agent
 * is known, the job is not, and an agent runs many jobs.
 *
 * Note the distinction from the Principal Architect's `costAttribution`
 * (`docs/INVENTIONS_BATCH6.md` §7): that one splits a *fleet* total across
 * agents. This one rolls a job's own runs up into a job total and names the
 * stage that spent the most, which is the question a budget overrun asks.
 *
 * This module is pure arithmetic over records the runner already has; it
 * never estimates a missing number.
 */

export interface RunUsage {
  jobId: string;
  stage: string;
  agentId: string;
  tokens: number;
  calls: number;
  /** Epoch ms the run finished. */
  at: number;
}

export interface JobCost {
  jobId: string;
  tokens: number;
  calls: number;
  runs: number;
  /** The stage that spent the most tokens, or null when nothing was spent. */
  topStage: string | null;
  reason: string;
}

/**
 * Roll usage up per job. A run with a non-finite or negative count is rejected
 * rather than silently treated as zero — a bad record should be visible, not
 * absorbed.
 */
export function attributeJobCost(usage: RunUsage[]): JobCost[] {
  const byJob = new Map<string, { tokens: number; calls: number; runs: number; stages: Map<string, number> }>();
  for (const u of usage) {
    if (!Number.isFinite(u.tokens) || u.tokens < 0) throw new Error(`run for ${u.jobId} has an invalid token count`);
    if (!Number.isFinite(u.calls) || u.calls < 0) throw new Error(`run for ${u.jobId} has an invalid call count`);
    const entry = byJob.get(u.jobId) ?? { tokens: 0, calls: 0, runs: 0, stages: new Map<string, number>() };
    entry.tokens += u.tokens;
    entry.calls += u.calls;
    entry.runs += 1;
    entry.stages.set(u.stage, (entry.stages.get(u.stage) ?? 0) + u.tokens);
    byJob.set(u.jobId, entry);
  }
  return [...byJob.entries()]
    .map(([jobId, e]): JobCost => {
      let topStage: string | null = null;
      let topTokens = -1;
      for (const [stage, tokens] of e.stages) {
        if (tokens > topTokens) {
          topTokens = tokens;
          topStage = stage;
        }
      }
      return {
        jobId,
        tokens: e.tokens,
        calls: e.calls,
        runs: e.runs,
        topStage,
        reason:
          e.tokens === 0
            ? `${e.runs} run${e.runs === 1 ? '' : 's'} recorded no token use.`
            : `${e.tokens} tokens over ${e.runs} run${e.runs === 1 ? '' : 's'}; the ${topStage} stage spent the most.`,
      };
    })
    .sort((a, b) => b.tokens - a.tokens);
}

/** The jobs that together account for at least `share` of total tokens. */
export function topSpenders(costs: JobCost[], share: number): JobCost[] {
  if (!(share > 0 && share <= 1)) throw new Error('share must be in (0, 1]');
  const total = costs.reduce((s, c) => s + c.tokens, 0);
  if (total === 0) return [];
  const out: JobCost[] = [];
  let running = 0;
  for (const c of costs) {
    out.push(c);
    running += c.tokens;
    if (running / total >= share) break;
  }
  return out;
}

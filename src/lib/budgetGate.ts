/**
 * Budget dispatch gate — turns a metered budget into a decision at dispatch.
 *
 * `lib/metering.ts` can already *evaluate* budgets (`evaluateBudgets`) and
 * label them ok / near / over / unknown, but nothing on the dispatch path
 * consumes that answer: a job whose agent is over its approved limit still
 * gets dispatched, and the overage is only visible afterwards in the health
 * view. A limit that never blocks anything is a report, not a limit.
 *
 * This module is the missing consumer: a pure function that answers "may this
 * agent be dispatched right now, under the budgets that are actually
 * approved?" — and, when it cannot know, says so instead of guessing.
 *
 * The honesty rule from `metering.ts` carries over unchanged: a dollar budget
 * with no cost rate is `unknown`, never zero and never "fine". An unknown
 * budget does not block (blocking on a missing price list would stop the
 * fleet for a bookkeeping gap) but it is reported as unknown so the caller
 * can surface it rather than silently pass.
 */

import { sumBuckets, usageDollars, type CostRate, type UsageBucket, type UsageLedger } from './usageLedger';

export type BudgetUnit = 'tokens' | 'calls' | 'dollars';
export type BudgetPeriod = 'day' | 'week';

/** The subset of a budget this gate needs. Mirrors `metering.BudgetProposal`. */
export interface BudgetLimit {
  id: string;
  scope: { kind: 'fleet' } | { kind: 'agent'; agentId: string };
  period: BudgetPeriod;
  unit: BudgetUnit;
  limit: number;
  /** Only an `approved` budget binds. A proposal is a question, not a limit. */
  status: 'proposed' | 'approved' | 'rejected';
}

export type BudgetGateState = 'ok' | 'near' | 'over' | 'unknown' | 'no-limit';

export interface BudgetGateResult {
  allowed: boolean;
  state: BudgetGateState;
  /** The binding budget, when one applies. */
  budgetId: string | null;
  used: number | null;
  limit: number | null;
  fraction: number | null;
  reason: string;
}

/** A budget is "near" at this fraction of its approved limit (mirrors metering). */
export const BUDGET_NEAR_FRACTION = 0.8;

const ZERO: UsageBucket = { calls: 0, promptTokens: 0, completionTokens: 0, totalTokens: 0 };

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** The UTC days a period covers, ending today. Mirrors `metering.periodDays`. */
function periodDays(period: BudgetPeriod, nowMs: number): string[] {
  if (period === 'day') return [utcDay(nowMs)];
  const days: string[] = [];
  for (let i = 6; i >= 0; i -= 1) days.push(utcDay(nowMs - i * 86_400_000));
  return days;
}

function add(a: UsageBucket, b: UsageBucket): UsageBucket {
  return {
    calls: a.calls + b.calls,
    promptTokens: a.promptTokens + b.promptTokens,
    completionTokens: a.completionTokens + b.completionTokens,
    totalTokens: a.totalTokens + b.totalTokens,
  };
}

/** The measured amount a budget is counted in, or null when it cannot be known. */
function measured(b: BudgetLimit, bucket: UsageBucket, rate: CostRate | null): number | null {
  if (b.unit === 'calls') return bucket.calls;
  if (b.unit === 'tokens') return bucket.totalTokens;
  return usageDollars(bucket, rate);
}

/**
 * Decide whether `agentId` may be dispatched now.
 *
 * The tightest approved budget that applies to the agent (its own, or the
 * fleet's) decides. `over` blocks; `near` allows with a warning; `unknown`
 * allows but says why it could not be measured; no approved budget at all is
 * `no-limit` and allows — an unapproved proposal never binds.
 */
export function gateDispatch(input: {
  agentId: string;
  budgets: BudgetLimit[];
  ledger: UsageLedger;
  rate: CostRate | null;
  nowMs: number;
}): BudgetGateResult {
  const { agentId, budgets, ledger, rate, nowMs } = input;
  const applicable = budgets.filter(
    (b) => b.status === 'approved' && (b.scope.kind === 'fleet' || b.scope.agentId === agentId),
  );
  if (applicable.length === 0) {
    return {
      allowed: true,
      state: 'no-limit',
      budgetId: null,
      used: null,
      limit: null,
      fraction: null,
      reason: 'no approved budget applies to this agent — dispatch is not budget-limited',
    };
  }

  let worst: BudgetGateResult | null = null;
  for (const b of applicable) {
    let bucket = ZERO;
    for (const date of periodDays(b.period, nowMs)) {
      const day = ledger.days[date];
      if (!day) continue;
      for (const [id, x] of Object.entries(day)) {
        if (b.scope.kind === 'fleet' || b.scope.agentId === id) bucket = add(bucket, x);
      }
    }
    const used = measured(b, bucket, rate);
    if (used === null) {
      const unknown: BudgetGateResult = {
        allowed: true,
        state: 'unknown',
        budgetId: b.id,
        used: null,
        limit: b.limit,
        fraction: null,
        reason: `budget ${b.id} is in dollars and no cost rate is set — usage cannot be measured, so it does not block`,
      };
      if (!worst || worst.state === 'ok' || worst.state === 'near') worst = unknown;
      continue;
    }
    const fraction = used / b.limit;
    const state: BudgetGateState = fraction >= 1 ? 'over' : fraction >= BUDGET_NEAR_FRACTION ? 'near' : 'ok';
    const row: BudgetGateResult = {
      allowed: state !== 'over',
      state,
      budgetId: b.id,
      used,
      limit: b.limit,
      fraction,
      reason:
        state === 'over'
          ? `budget ${b.id} is spent: ${used.toFixed(2)} of ${b.limit} ${b.unit} this ${b.period} — dispatch refused`
          : state === 'near'
            ? `budget ${b.id} is near its limit: ${used.toFixed(2)} of ${b.limit} ${b.unit} this ${b.period}`
            : `budget ${b.id} is within its limit: ${used.toFixed(2)} of ${b.limit} ${b.unit} this ${b.period}`,
    };
    if (!worst || rank(row.state) > rank(worst.state)) worst = row;
  }
  return worst!;
}

function rank(s: BudgetGateState): number {
  switch (s) {
    case 'over':
      return 4;
    case 'near':
      return 3;
    case 'unknown':
      return 2;
    case 'ok':
      return 1;
    default:
      return 0;
  }
}

/** Convenience: the total measured usage for one agent over a period, for the UI. */
export function agentPeriodUsage(
  ledger: UsageLedger,
  agentId: string,
  period: BudgetPeriod,
  nowMs: number,
): UsageBucket {
  const buckets: UsageBucket[] = [];
  for (const date of periodDays(period, nowMs)) {
    const day = ledger.days[date];
    if (!day) continue;
    const x = day[agentId];
    if (x) buckets.push(x);
  }
  return sumBuckets(buckets);
}

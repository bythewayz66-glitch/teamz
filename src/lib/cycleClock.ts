/**
 * Cycle clock — how often a recurring job can actually complete a cycle.
 *
 * `docs/RHYTHM.md` ends with an open question it deliberately did not decide:
 *
 *   "`startStage` stamps `lastRunAt` when a stage starts, and an interval or
 *    cron job is due again only after its interval or next slot. So a
 *    recurring job with N stages needs N intervals to finish one cycle: a
 *    3-stage hourly job completes a cycle in 3 h at the very best. Together
 *    with about 4 dispatches an hour, that is a likely reason 'no job has
 *    ever completed a cycle'."
 *
 * That is the whole defect in one sentence: the schedule paces *stages*, but
 * the thing an operator cares about is *cycles*. A 3-stage hourly job is
 * configured as "hourly" and delivers every third hour, so the fleet looks
 * busy and produces a third of what the schedule promises.
 *
 * This module makes the difference arithmetic instead of prose. Two rules:
 *
 *   interval rule (today)  — every stage waits a full interval, so a cycle
 *                            costs `stages * interval`.
 *   chained rule (proposed) — a stage that finishes hands straight to the
 *                            next one, and the *cycle* is rate-limited by a
 *                            floor instead of each stage being rate-limited
 *                            by the interval.
 *
 * The chained rule is not "run everything constantly". It keeps a floor
 * (`minCycleMs`) and a per-stage wall-time budget (`stageBudgetMs`), so the
 * cycle length is `max(minCycleMs, stages * stageBudgetMs)` — a number the
 * Reviewer can read, change, and re-derive. Nothing here reads a clock or a
 * file: every function is pure over its arguments, so the 8-vs-20 claim is a
 * test, not an observation.
 */

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Every threshold, named, so a spot-check can recompute the answer by hand.
 * These are choices, not constants of nature — the Reviewer changes them.
 */
export const CYCLE = {
  /**
   * Wall time one stage is assumed to occupy, including its share of the
   * dispatch queue. The dispatch budget is 330 s (`docs/RHYTHM.md`); a stage
   * also waits for a slot, so 24 min is a deliberately generous per-stage
   * figure — a cycle that beats it is a bonus, not a requirement.
   */
  stageBudgetMs: 24 * MINUTE_MS,
  /** A recurring job never cycles faster than this, whatever its stage count. */
  minCycleMs: 1 * HOUR_MS,
} as const;

/** The two numbers a job's schedule actually implies. */
export interface CyclePlan {
  /** How many stages one full cycle runs. */
  stages: number;
  /** The job's configured interval, in ms (cron jobs pass their slot spacing). */
  intervalMs: number;
}

function assertPlan(plan: CyclePlan): void {
  if (!Number.isInteger(plan.stages) || plan.stages < 1) {
    throw new Error('a cycle needs at least one stage');
  }
  if (!Number.isFinite(plan.intervalMs) || plan.intervalMs <= 0) {
    throw new Error('the interval must be a positive number of ms');
  }
}

/**
 * Length of one cycle under today's rule: each stage waits its own interval,
 * so the cycle costs `stages * interval`. This is the number `RHYTHM.md`
 * describes and the reason a "hourly" 3-stage job is really 3-hourly.
 */
export function cycleLengthIntervalRule(plan: CyclePlan): number {
  assertPlan(plan);
  return plan.stages * plan.intervalMs;
}

/** Full cycles a day under today's rule. */
export function cyclesPerDayIntervalRule(plan: CyclePlan): number {
  return Math.floor(DAY_MS / cycleLengthIntervalRule(plan));
}

/**
 * The shortest a cycle may be under the chained rule: the larger of the
 * per-cycle floor and the time the stages themselves need.
 */
export function cycleFloorMs(
  stages: number,
  stageBudgetMs: number = CYCLE.stageBudgetMs,
  minCycleMs: number = CYCLE.minCycleMs,
): number {
  if (!Number.isInteger(stages) || stages < 1) {
    throw new Error('a cycle needs at least one stage');
  }
  if (!Number.isFinite(stageBudgetMs) || stageBudgetMs <= 0) {
    throw new Error('the stage budget must be a positive number of ms');
  }
  if (!Number.isFinite(minCycleMs) || minCycleMs <= 0) {
    throw new Error('the cycle floor must be a positive number of ms');
  }
  return Math.max(minCycleMs, stages * stageBudgetMs);
}

/**
 * Length of one cycle under the chained rule. The interval no longer paces
 * stages; it only decides when the *next cycle* may begin, and the floor
 * bounds that.
 */
export function cycleLengthChained(
  plan: CyclePlan,
  stageBudgetMs: number = CYCLE.stageBudgetMs,
  minCycleMs: number = CYCLE.minCycleMs,
): number {
  assertPlan(plan);
  return cycleFloorMs(plan.stages, stageBudgetMs, minCycleMs);
}

/** Full cycles a day under the chained rule. */
export function cyclesPerDayChained(
  plan: CyclePlan,
  stageBudgetMs: number = CYCLE.stageBudgetMs,
  minCycleMs: number = CYCLE.minCycleMs,
): number {
  return Math.floor(DAY_MS / cycleLengthChained(plan, stageBudgetMs, minCycleMs));
}

/**
 * The comparison an operator actually wants: how many cycles a day the
 * schedule promises versus how many it delivers, and the multiple between
 * them. `gain` is `chained / interval`, rounded to two places.
 */
export interface CycleComparison {
  stages: number;
  intervalMs: number;
  intervalRule: { cycleMs: number; cyclesPerDay: number };
  chainedRule: { cycleMs: number; cyclesPerDay: number };
  /** How many more cycles a day the chained rule yields. */
  extraCyclesPerDay: number;
  /** `chained / interval`, or null when the interval rule yields zero. */
  gain: number | null;
}

export function compareCycleRules(
  plan: CyclePlan,
  stageBudgetMs: number = CYCLE.stageBudgetMs,
  minCycleMs: number = CYCLE.minCycleMs,
): CycleComparison {
  const intervalCycleMs = cycleLengthIntervalRule(plan);
  const chainedCycleMs = cycleLengthChained(plan, stageBudgetMs, minCycleMs);
  const intervalCycles = Math.floor(DAY_MS / intervalCycleMs);
  const chainedCycles = Math.floor(DAY_MS / chainedCycleMs);
  return {
    stages: plan.stages,
    intervalMs: plan.intervalMs,
    intervalRule: { cycleMs: intervalCycleMs, cyclesPerDay: intervalCycles },
    chainedRule: { cycleMs: chainedCycleMs, cyclesPerDay: chainedCycles },
    extraCyclesPerDay: chainedCycles - intervalCycles,
    gain: intervalCycles === 0 ? null : Math.round((chainedCycles / intervalCycles) * 100) / 100,
  };
}

/**
 * Where a job is inside its current cycle. The runner already has these
 * facts on `ProductJob` (`currentStageIndex`, `lastRunAt`, `runs`); this is
 * the minimal shape the clock needs, so a test can build one by hand.
 */
export interface CycleClockState {
  /** Epoch ms the current cycle's first stage started, or null before it began. */
  cycleStartedAt: number | null;
  /** Epoch ms the most recent stage of this cycle finished, or null. */
  lastStageCompletedAt: number | null;
  /** Stages of this cycle already finished. */
  stagesDone: number;
}

/**
 * When the next stage of this cycle may start.
 *
 * Under the chained rule a finished stage hands straight over, so the answer
 * is "now" — except at the cycle boundary, where the floor applies. That is
 * the whole change: the wait moves from *between stages* to *between cycles*.
 */
export function nextStageDueAt(
  state: CycleClockState,
  plan: CyclePlan,
  stageBudgetMs: number = CYCLE.stageBudgetMs,
  minCycleMs: number = CYCLE.minCycleMs,
): number {
  assertPlan(plan);
  if (state.cycleStartedAt === null) return 0;
  if (state.stagesDone < plan.stages) {
    // Mid-cycle: the next stage is due as soon as the last one finished.
    return state.lastStageCompletedAt ?? state.cycleStartedAt;
  }
  // Cycle complete: the next one may not start before the floor has elapsed.
  const floorAt = state.cycleStartedAt + cycleFloorMs(plan.stages, stageBudgetMs, minCycleMs);
  return Math.max(state.lastStageCompletedAt ?? floorAt, floorAt);
}

/**
 * Is this cycle overdue? A cycle that has been open longer than the interval
 * rule says it should take is the observable symptom `RHYTHM.md` describes —
 * the job is not slow, it is being paced stage by stage.
 */
export function isCycleStalled(
  state: CycleClockState,
  plan: CyclePlan,
  nowMs: number,
): boolean {
  assertPlan(plan);
  if (state.cycleStartedAt === null) return false;
  if (state.stagesDone >= plan.stages) return false;
  return nowMs - state.cycleStartedAt > cycleLengthIntervalRule(plan);
}

/** One line for the tick log, so a cycle reset is visible without a query. */
export function describeCycle(plan: CyclePlan, stageBudgetMs?: number, minCycleMs?: number): string {
  const c = compareCycleRules(plan, stageBudgetMs, minCycleMs);
  return (
    `${plan.stages}-stage job at ${Math.round(plan.intervalMs / MINUTE_MS)} min: ` +
    `interval rule ${c.intervalRule.cyclesPerDay}/day ` +
    `(${Math.round(c.intervalRule.cycleMs / MINUTE_MS)} min/cycle), ` +
    `chained rule ${c.chainedRule.cyclesPerDay}/day ` +
    `(${Math.round(c.chainedRule.cycleMs / MINUTE_MS)} min/cycle)`
  );
}

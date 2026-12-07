/**
 * Agent cooldown — stop dispatching to an agent that keeps failing.
 *
 * Gap. `retryBackoff` spaces out one job + stage. It does nothing about the
 * fleet-wide case: an agent whose endpoint is down fails every job it owns,
 * and each of those jobs retries on its own schedule, so the same dead
 * endpoint is hit by every job at once. Nothing in the runner notices that
 * the *agent* is the common factor.
 *
 * This module counts an agent's recent failures across all jobs and puts the
 * agent on a cooldown once they cross a threshold, so the fleet stops paying
 * for a known-bad endpoint while the rest of the work continues.
 */

export const COOLDOWN = {
  /** Failures inside the window that trip the cooldown. */
  failuresToTrip: 3,
  /** The window those failures are counted in. */
  windowMs: 30 * 60 * 1000,
  /** First cooldown length; doubles on each further trip. */
  baseMs: 15 * 60 * 1000,
  /** The cooldown never grows past this. */
  capMs: 6 * 60 * 60 * 1000,
} as const;

export interface CooldownState {
  cooling: boolean;
  /** Epoch ms the cooldown ends, or null when the agent is not cooling. */
  until: number | null;
  /** Failures counted inside the window. */
  failures: number;
  reason: string;
}

/**
 * `failureTimes` are the epoch ms of the agent's failed runs, newest or oldest
 * order — the function sorts. `trips` is how many times this agent has already
 * been cooled down, which is what makes the cooldown grow.
 */
export function cooldownState(input: {
  failureTimes: number[];
  nowMs: number;
  trips?: number;
  failuresToTrip?: number;
  windowMs?: number;
  baseMs?: number;
  capMs?: number;
}): CooldownState {
  const failuresToTrip = input.failuresToTrip ?? COOLDOWN.failuresToTrip;
  const windowMs = input.windowMs ?? COOLDOWN.windowMs;
  const baseMs = input.baseMs ?? COOLDOWN.baseMs;
  const capMs = input.capMs ?? COOLDOWN.capMs;
  const trips = input.trips ?? 0;
  if (!Number.isFinite(input.nowMs)) throw new Error('nowMs must be a finite timestamp');
  if (!Number.isInteger(failuresToTrip) || failuresToTrip < 1) throw new Error('failuresToTrip must be a positive integer');
  if (!(windowMs > 0)) throw new Error('windowMs must be positive');
  if (!(baseMs > 0) || !(capMs >= baseMs)) throw new Error('baseMs must be positive and capMs at least baseMs');
  if (!Number.isInteger(trips) || trips < 0) throw new Error('trips must be a non-negative integer');

  const since = input.nowMs - windowMs;
  const failures = input.failureTimes.filter((t) => Number.isFinite(t) && t >= since && t <= input.nowMs).length;
  if (failures < failuresToTrip) {
    return {
      cooling: false,
      until: null,
      failures,
      reason: `${failures} failure${failures === 1 ? '' : 's'} in the last ${Math.round(windowMs / 60000)} min, under the ${failuresToTrip} that trip a cooldown.`,
    };
  }
  const length = Math.min(capMs, baseMs * 2 ** trips);
  const until = input.nowMs + length;
  return {
    cooling: true,
    until,
    failures,
    reason: `${failures} failures in the last ${Math.round(windowMs / 60000)} min; cooling down for ${Math.round(length / 60000)} min.`,
  };
}

/** May this agent be dispatched to at `nowMs`? */
export function mayDispatch(state: CooldownState, nowMs: number): boolean {
  return !state.cooling || state.until === null || nowMs >= state.until;
}

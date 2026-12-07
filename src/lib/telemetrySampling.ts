/**
 * Telemetry sampling — the log is either complete or it is not.
 *
 * Gap. `scripts/runner-telemetry.ts` writes an event per rhythm rule and per
 * dispatch. At fleet scale that is thousands of lines a day, and the log is
 * read by a human. Nothing samples it, so the useful events are buried; and
 * nothing marks a sampled log as sampled, so a reader cannot tell a quiet
 * period from a dropped one.
 *
 * This module decides which events to keep, and — the part that matters —
 * records the count of what it dropped, so a sampled log is never mistaken for
 * a complete one.
 */

export type EventSeverity = 'error' | 'warn' | 'info' | 'debug';

export interface TelemetryEvent {
  type: string;
  severity: EventSeverity;
  at: number;
}

export interface SamplingPolicy {
  /** Keep every event at or above this severity, always. */
  alwaysKeep: EventSeverity;
  /** Keep one in `infoEvery` info events. */
  infoEvery: number;
  /** Keep one in `debugEvery` debug events. */
  debugEvery: number;
}

export const SAMPLING: SamplingPolicy = { alwaysKeep: 'warn', infoEvery: 10, debugEvery: 100 };

const RANK: Record<EventSeverity, number> = { error: 0, warn: 1, info: 2, debug: 3 };

export interface SampledLog {
  kept: TelemetryEvent[];
  /** How many events were dropped, by severity. */
  dropped: Record<EventSeverity, number>;
  /** True when anything was dropped — the log is not complete. */
  sampled: boolean;
  reason: string;
}

/**
 * Sample a batch. Errors and warnings are never dropped; info and debug are
 * kept on a fixed stride so the sample is reproducible from the input alone.
 */
export function sampleEvents(events: TelemetryEvent[], policy: SamplingPolicy = SAMPLING): SampledLog {
  if (!Number.isInteger(policy.infoEvery) || policy.infoEvery < 1) throw new Error('infoEvery must be a positive integer');
  if (!Number.isInteger(policy.debugEvery) || policy.debugEvery < 1) throw new Error('debugEvery must be a positive integer');

  const kept: TelemetryEvent[] = [];
  const dropped: Record<EventSeverity, number> = { error: 0, warn: 0, info: 0, debug: 0 };
  let infoSeen = 0;
  let debugSeen = 0;

  for (const e of events) {
    if (RANK[e.severity] <= RANK[policy.alwaysKeep]) {
      kept.push(e);
      continue;
    }
    if (e.severity === 'info') {
      infoSeen += 1;
      if (infoSeen % policy.infoEvery === 0) kept.push(e);
      else dropped.info += 1;
      continue;
    }
    debugSeen += 1;
    if (debugSeen % policy.debugEvery === 0) kept.push(e);
    else dropped.debug += 1;
  }

  const totalDropped = dropped.error + dropped.warn + dropped.info + dropped.debug;
  const sampled = totalDropped > 0;
  return {
    kept,
    dropped,
    sampled,
    reason: sampled
      ? `Kept ${kept.length} of ${events.length} events; dropped ${dropped.info} info and ${dropped.debug} debug. This log is sampled, not complete.`
      : `Kept all ${events.length} events.`,
  };
}

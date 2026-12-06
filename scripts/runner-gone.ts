/**
 * Runner gone / runner back — the lifecycle hook that makes a dead runner
 * visible instead of silent.
 *
 * Dreamz invention `runner-gone-event-hook` (Batch 1). The runner already
 * records `boot`, `shutdown`, `lost_tick` and `run_reaped`, but nothing in
 * the event log says "the runner is not running right now". A dead runner
 * is therefore indistinguishable from a quiet one: the fleet-health view
 * sees no new events and cannot tell whether that means "nothing to do" or
 * "nobody is doing anything".
 *
 * This module closes that gap with two events and one contract:
 *
 *   runner_gone  — the runner stopped (graceful stop, or an out-of-band
 *                  probe found the service inactive / the state file quiet).
 *   runner_back  — a runner started and found an unanswered `runner_gone`,
 *                  so it reports how long the fleet was down.
 *
 * The contract: whoever can see the runner from outside (the mem20ops
 * `runner-sweep` watchdog, a systemd `ExecStopPost`, an operator) appends a
 * `runner_gone` line to the same JSONL event log the runner writes. The
 * runner consumes it at boot and answers with `runner_back`. Nothing here
 * needs a new file, a new service, or a schema change: it is the existing
 * telemetry log, read and written with the existing shape.
 *
 * Everything except `appendRunnerGone` is pure (no I/O, no clock) so each
 * rule is proved by a deterministic test.
 */

import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/** Why the runner is taken to be gone. */
export type RunnerGoneReason =
  /** The process stopped on SIGTERM/SIGINT (a deploy, a restart, an operator). */
  | 'service_stopped'
  /** An out-of-band probe read systemd's ActiveState and it was not active. */
  | 'service_inactive'
  /** An out-of-band probe saw the state file stop moving for too long. */
  | 'state_quiet'
  /** Boot found dispatched runs left behind by a previous process. */
  | 'boot_reap';

export const RUNNER_GONE_REASONS: readonly RunnerGoneReason[] = [
  'service_stopped',
  'service_inactive',
  'state_quiet',
  'boot_reap',
];

/** The runner ticks every 30 s and checkpoint-saves after each dispatch. */
export const TICK_INTERVAL_MS = 30_000;

/**
 * 20 missed ticks with no state write means the process is not ticking.
 * Deliberately generous: a single dispatch may hold a tick for up to
 * DISPATCH_TIMEOUT_MS (10 min), and the tick guard skips ticks while one is
 * running, so a shorter window would false-positive on a slow dispatch.
 */
export const STATE_QUIET_MS = 10 * 60_000;

/** A signal that the runner is gone, with the evidence that produced it. */
export interface RunnerGoneSignal {
  reason: RunnerGoneReason;
  /** Epoch ms the runner is taken to have gone. */
  since: number;
  /** How long the state file had been quiet, when that is the evidence. */
  quietMs?: number;
  /** systemd's ActiveState, when the probe could read it. */
  serviceState?: string;
}

/** What an out-of-band probe can see about the runner. */
export interface RunnerProbe {
  /** systemd ActiveState (`active`, `inactive`, `failed`, ...), or null when unreadable. */
  serviceState: string | null;
  /** Epoch ms of the state file's last write, or null when the file is missing. */
  stateMtimeMs: number | null;
}

/** An event in the shape the runner's telemetry log already uses. */
export interface RunnerGoneEvent {
  type: 'runner_gone' | 'runner_back';
  /** Plain-words line for the tick log. */
  line: string;
  /** Structured fields for the telemetry log. */
  fields: Record<string, unknown>;
}

/** systemd states in which the unit is up or on its way up. */
const LIVE_SERVICE_STATES = new Set(['active', 'activating', 'reloading']);

/**
 * Decide whether a probe's view of the runner means it is gone.
 *
 * An inactive unit is conclusive whatever the state file says: nothing can
 * be in flight in a process that is not running (the same reasoning as the
 * runner's own boot reaper, which uses min age 0). A quiet state file is
 * only evidence when the service state is unknown — if systemd says the
 * unit is active, a quiet file is a slow tick, not a dead runner.
 */
export function detectRunnerGone(
  probe: RunnerProbe,
  nowMs: number,
  quietMs: number = STATE_QUIET_MS,
): RunnerGoneSignal | null {
  const serviceState = probe.serviceState;
  const quiet = probe.stateMtimeMs === null ? null : nowMs - probe.stateMtimeMs;

  if (serviceState !== null && !LIVE_SERVICE_STATES.has(serviceState)) {
    return {
      reason: 'service_inactive',
      since: probe.stateMtimeMs ?? nowMs,
      quietMs: quiet === null ? undefined : Math.max(0, quiet),
      serviceState,
    };
  }

  if (serviceState === null && quiet !== null && quiet >= quietMs) {
    return {
      reason: 'state_quiet',
      since: probe.stateMtimeMs as number,
      quietMs: quiet,
    };
  }

  return null;
}

/** "45 s" / "12 min" / "3 h 7 min" — a downtime a human can read at a glance. */
export function describeDowntime(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${Math.round(safe / 1000)} s`;
  if (safe < 3_600_000) return `${Math.round(safe / 60_000)} min`;
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.round((safe % 3_600_000) / 60_000);
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/** The `runner_gone` event for a signal. */
export function runnerGoneEvent(signal: RunnerGoneSignal): RunnerGoneEvent {
  const why =
    signal.reason === 'service_stopped'
      ? 'the service stopped'
      : signal.reason === 'service_inactive'
        ? `systemd reports the unit ${signal.serviceState ?? 'inactive'}`
        : signal.reason === 'state_quiet'
          ? `the state file had not moved for ${describeDowntime(signal.quietMs ?? 0)}`
          : 'a previous process left dispatched runs behind';
  return {
    type: 'runner_gone',
    line: `runner gone (${signal.reason}): ${why} — no tick runs until it is restarted`,
    fields: {
      reason: signal.reason,
      since: new Date(signal.since).toISOString(),
      quietMin: signal.quietMs === undefined ? undefined : Math.round(signal.quietMs / 60_000),
      serviceState: signal.serviceState,
    },
  };
}

/** The `runner_back` event answering an unanswered `runner_gone`. */
export function runnerBackEvent(gone: { since: number; reason: string }, nowMs: number): RunnerGoneEvent {
  const downMs = Math.max(0, nowMs - gone.since);
  return {
    type: 'runner_back',
    line: `runner back after ${describeDowntime(downMs)} down (gone: ${gone.reason})`,
    fields: {
      downMs,
      downMin: Math.round(downMs / 60_000),
      downSince: new Date(gone.since).toISOString(),
      goneReason: gone.reason,
    },
  };
}

/** An unanswered `runner_gone` found in the event log. */
export interface GoneRecord {
  since: number;
  reason: string;
}

/**
 * The last `runner_gone` in the log that nothing has answered yet.
 *
 * `boot` clears it as well as `runner_back`: a boot that did not report the
 * downtime (an older runner, or a log written by hand) still means the
 * process is up, so the next boot must not claim a downtime that started
 * before it.
 */
export function findRunnerGone(lines: string[]): GoneRecord | null {
  let gone: GoneRecord | null = null;
  for (const line of lines) {
    if (!line.trim()) continue;
    let event: { event?: string; ts?: string; reason?: string; since?: string };
    try {
      event = JSON.parse(line) as typeof event;
    } catch {
      continue;
    }
    if (event.event === 'runner_gone') {
      const parsed = Date.parse(String(event.since ?? event.ts ?? ''));
      gone = {
        since: Number.isFinite(parsed) ? parsed : Date.now(),
        reason: String(event.reason ?? 'unknown'),
      };
    } else if (event.event === 'runner_back' || event.event === 'boot') {
      gone = null;
    }
  }
  return gone;
}

/**
 * Append a `runner_gone` line to the event log — the write side of the
 * contract, for an out-of-band watchdog (`runner.mjs --emit-gone`) or a
 * systemd `ExecStopPost`. Throws on a write failure: a watchdog that cannot
 * record the outage must say so, not fail silently.
 */
export function appendRunnerGone(path: string, signal: RunnerGoneSignal): RunnerGoneEvent {
  const event = runnerGoneEvent(signal);
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(
    path,
    JSON.stringify({ ts: new Date().toISOString(), event: event.type, ...event.fields }) + '\n',
    'utf-8',
  );
  return event;
}

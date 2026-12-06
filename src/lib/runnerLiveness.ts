/**
 * Runner liveness — read `runner_gone` / `runner_back` out of the runner's
 * event log and say, in one word, whether the fleet is running right now.
 *
 * The runner writes an append-only JSONL log (`runner-events.jsonl`, path
 * from `RUNNER_EVENTS_PATH`, default next to the runner log). Since the
 * `runner-gone-event-hook` invention it also writes two liveness events:
 *
 *   runner_gone  — the runner stopped (graceful stop, a crash caught by
 *                  systemd's ExecStopPost, or the 5-minute probe finding the
 *                  unit inactive / the state file quiet).
 *   runner_back  — a runner started and found an unanswered `runner_gone`,
 *                  so it reports how long the fleet was down.
 *
 * `boot` also clears an unanswered `runner_gone` (see `findRunnerGone` in
 * `scripts/runner-gone.ts`), so a boot that did not report the downtime
 * never makes the next boot claim a stale one.
 *
 * This module is pure and DOM-free: it takes the log lines and a clock and
 * returns a verdict. It never reads a file and never invents a number — a
 * log with no liveness events is `unknown`, not `running` and not zero.
 */

/** What the log says about the runner right now. */
export type LivenessState = 'running' | 'gone' | 'unknown';

/**
 * `runner_gone` / `runner_back` events as the UI server returns them
 * (GET /teamz/api/liveness → `events`). `ok: false` means the event log could
 * not be read (missing, unreadable) — that is not the same as "no outages",
 * and the panel must not show zero.
 */
export interface RunnerLivenessPayload {
  ok: boolean;
  path?: string;
  error?: string;
  events: Array<{
    type: 'runner_gone' | 'runner_back';
    at: string | null;
    reason?: string;
    since?: string;
    quietMin?: number;
    serviceState?: string;
    downMs?: number;
    goneReason?: string;
  }>;
}

export interface LivenessEvent {
  /** `runner_gone` or `runner_back`. */
  type: 'runner_gone' | 'runner_back';
  /** Epoch ms the event was written. */
  at: number;
  /** `runner_gone`: why the runner is taken to be gone. */
  reason?: string;
  /** `runner_gone`: epoch ms the runner is taken to have gone. */
  since?: number;
  /** `runner_gone`: how long the state file had been quiet, in minutes. */
  quietMin?: number;
  /** `runner_gone`: systemd's ActiveState, when the probe could read it. */
  serviceState?: string;
  /** `runner_back`: how long the fleet was down, in ms. */
  downMs?: number;
  /** `runner_back`: the reason of the `runner_gone` it answers. */
  goneReason?: string;
}

export interface RunnerLiveness {
  state: LivenessState;
  /** Epoch ms the current state began: the `runner_gone` since, or the last `runner_back`. */
  since: number | null;
  /** The newest `runner_gone` in the log, or null. */
  lastGone: LivenessEvent | null;
  /** The newest `runner_back` in the log, or null. */
  lastBack: LivenessEvent | null;
  /** How many `runner_gone` events the log holds. */
  goneCount: number;
  /** How many `runner_back` events the log holds. */
  backCount: number;
  /** How long the runner has been down (state `gone`), or null. */
  downMs: number | null;
  /** Plain-words line for the panel; never claims more than the log proves. */
  line: string;
}

/** Parse one JSONL line into a liveness event, or null when it is not one. */
export function parseLivenessLine(line: string): LivenessEvent | null {
  if (!line.trim()) return null;
  let raw: Record<string, unknown>;
  try {
    raw = JSON.parse(line) as Record<string, unknown>;
  } catch {
    return null;
  }
  const type = raw.event;
  if (type !== 'runner_gone' && type !== 'runner_back') return null;
  const at = Date.parse(String(raw.ts ?? ''));
  const num = (v: unknown): number | undefined =>
    typeof v === 'number' && Number.isFinite(v) ? v : undefined;
  const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
  const sinceRaw = Date.parse(String(raw.since ?? ''));
  return {
    type,
    at: Number.isFinite(at) ? at : 0,
    reason: str(raw.reason),
    since: Number.isFinite(sinceRaw) ? sinceRaw : undefined,
    quietMin: num(raw.quietMin),
    serviceState: str(raw.serviceState),
    downMs: num(raw.downMs),
    goneReason: str(raw.goneReason),
  };
}

/** Every liveness event in the log, oldest first. */
export function parseLivenessEvents(lines: string[]): LivenessEvent[] {
  const out: LivenessEvent[] = [];
  for (const line of lines) {
    const e = parseLivenessLine(line);
    if (e) out.push(e);
  }
  return out;
}

/** "45 s" / "12 min" / "3 h 7 min" — the same shape the runner's own events use. */
export function describeDown(ms: number): string {
  const safe = Math.max(0, ms);
  if (safe < 60_000) return `${Math.round(safe / 1000)} s`;
  if (safe < 3_600_000) return `${Math.round(safe / 60_000)} min`;
  const hours = Math.floor(safe / 3_600_000);
  const minutes = Math.round((safe % 3_600_000) / 60_000);
  return minutes === 0 ? `${hours} h` : `${hours} h ${minutes} min`;
}

/**
 * The verdict from the log.
 *
 * The rule mirrors `findRunnerGone`: walk the log in order; a `runner_gone`
 * opens an outage, a `runner_back` or a `boot` closes it. Whatever is open
 * at the end is the current state. A log with neither event is `unknown` —
 * an older runner that never wrote them, or a log that has not been read
 * yet — and the panel must say "no data", never "running".
 */
export function buildRunnerLiveness(lines: string[], nowMs: number): RunnerLiveness {
  let open: LivenessEvent | null = null;
  let lastGone: LivenessEvent | null = null;
  let lastBack: LivenessEvent | null = null;
  let goneCount = 0;
  let backCount = 0;
  let sawBoot = false;

  for (const line of lines) {
    if (!line.trim()) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (raw.event === 'boot') {
      sawBoot = true;
      open = null;
      continue;
    }
    const e = parseLivenessLine(line);
    if (!e) continue;
    if (e.type === 'runner_gone') {
      goneCount += 1;
      lastGone = e;
      open = e;
    } else {
      backCount += 1;
      lastBack = e;
      open = null;
    }
  }

  if (open) {
    const since = open.since ?? open.at;
    const downMs = Math.max(0, nowMs - since);
    const why = open.reason ? ` (${open.reason})` : '';
    return {
      state: 'gone',
      since,
      lastGone,
      lastBack,
      goneCount,
      backCount,
      downMs,
      line: `Runner is down${why} — down for ${describeDown(downMs)}. No tick runs until it is restarted.`,
    };
  }

  if (lastBack) {
    return {
      state: 'running',
      since: lastBack.at,
      lastGone,
      lastBack,
      goneCount,
      backCount,
      downMs: null,
      line: `Runner is up — back after ${describeDown(lastBack.downMs ?? 0)} down.`,
    };
  }

  if (sawBoot) {
    return {
      state: 'running',
      since: null,
      lastGone,
      lastBack,
      goneCount,
      backCount,
      downMs: null,
      line: 'Runner is up — a boot is recorded and no outage is open.',
    };
  }

  return {
    state: 'unknown',
    since: null,
    lastGone,
    lastBack,
    goneCount,
    backCount,
    downMs: null,
    line: 'No liveness events in the log — cannot say whether the runner is up. Not the same as zero.',
  };
}

/**
 * The newest `runner_gone` / `runner_back` events, for the read-only
 * endpoint's payload. Bounded so a long log never bloats the response:
 * the panel only needs the tail to decide the current state, and the counts
 * come from the same tail (a lower bound, labelled as such).
 */
export function livenessTail(lines: string[], limit = 50): LivenessEvent[] {
  const all = parseLivenessEvents(lines);
  return all.slice(-Math.max(1, limit));
}

/**
 * Turn the endpoint's payload into log lines, so the same pure rules decide
 * the verdict whether the events came from a file or from the endpoint.
 * A payload that could not be read yields no lines — the caller must check
 * `ok` first and say "no data" rather than "running".
 */
export function payloadToLines(payload: RunnerLivenessPayload | undefined): string[] {
  if (!payload || !payload.ok) return [];
  return payload.events.map((e) =>
    JSON.stringify({
      ts: e.at ?? undefined,
      event: e.type,
      reason: e.reason,
      since: e.since,
      quietMin: e.quietMin,
      serviceState: e.serviceState,
      downMs: e.downMs,
      goneReason: e.goneReason,
    }),
  );
}

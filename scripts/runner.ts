/**
 * teamz-runner — the 24/7 headless autonomy runner.
 *
 * Runs on jnet1 under systemd (see deploy/teamz-runner.service). It shares
 * the scheduler / jobs / governance core with the in-tab runner and drives
 * it from a JSON state file instead of the browser:
 *
 *   node scripts/runner.ts --state /var/lib/teamz-runner/state.json \
 *     --log /var/log/teamz-runner/runner.log
 *
 * Flags:
 *   --state <path>     state file (default: ./runner-state.json)
 *   --log <path>       log file, in addition to stdout (default: ./runner.log)
 *   --interval <sec>   seconds between ticks (default: 30)
 *   --once             run a single tick and exit (smoke tests, cron use)
 *   --product-only     run JUST the product loop once (Loop B: due
 *                      product jobs, up to the slot limit) and exit —
 *                      no coordination loop, no 30s timers. The manual
 *                      way to force a product-loop tick (Jesse, Dec 4
 *                      2026: "if not then build one").
 *
 * The loop reloads the state file before every tick and saves it after,
 * so approvals and jobs added to the file (by a future status page) take
 * effect on the next tick. A gated stage with no approval is never
 * executed — the runner files an approval request in the state file and
 * parks the job until the Reviewer approves it there.
 *
 * This service never installs anything, never touches credentials, and
 * never runs a command that is not on a job's explicit allowlist.
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  dispatchPromptToAgent,
  executeAllowedCommand,
  loadRunnerState,
  mergeRunnerState,
  type RateLimitEvent,
  type RunnerState,
  type TickHalf,
} from './runner-lib';
import { postJobUpdate } from './slack-poster';
import { processDueWithRhythm, reapOrphansOnDisk } from './runner-tick';
import { assertNotCreditRefusal } from './runner-rhythm';
import {
  findLostTick,
  makeTelemetry,
  readEventLines,
  stallReasons,
  type Telemetry,
} from './runner-telemetry';

interface CliOptions {
  statePath: string;
  logPath: string;
  intervalMs: number;
  once: boolean;
  productOnly: boolean;
}

function parseArgs(argv: string[]): CliOptions {
  const opts: CliOptions = {
    statePath: './runner-state.json',
    logPath: './runner.log',
    intervalMs: 30_000,
    once: false,
    productOnly: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = argv[i + 1];
    if (arg === '--state' && next) {
      opts.statePath = next;
      i++;
    } else if (arg === '--log' && next) {
      opts.logPath = next;
      i++;
    } else if (arg === '--interval' && next) {
      const secs = Number(next);
      if (!Number.isFinite(secs) || secs < 5) {
        throw new Error('--interval must be at least 5 seconds');
      }
      opts.intervalMs = Math.floor(secs * 1000);
      i++;
    } else if (arg === '--once') {
      opts.once = true;
    } else if (arg === '--product-only') {
      opts.productOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/runner.ts [--state <path>] [--log <path>] [--interval <sec>] [--once] [--product-only]',
      );
      process.exit(0);
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }
  return opts;
}

function makeLogger(logPath: string): (message: string) => void {
  try {
    mkdirSync(dirname(logPath), { recursive: true });
  } catch {
    // Logging to stdout still works when the log directory cannot be made.
  }
  return (message: string) => {
    const line = `${new Date().toISOString()} ${message}`;
    console.log(line);
    try {
      appendFileSync(logPath, line + '\n', 'utf-8');
    } catch (err) {
      console.error(`[teamz-runner] could not write to log file ${logPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
}

/** Live tick/dispatch bookkeeping the telemetry events and the stall watchdog share. */
interface TickContext {
  telemetry: Telemetry;
  dispatchSeq: number;
  inFlight: Map<number, { agent: string; startedAtMs: number }>;
  lastCompletionMs: number | null;
  lastWarningsKey: string;
  lastBacklogKey: string;
}

/**
 * Per-loop bookkeeping (Jesse, Dec 4 2026: two loops — one for supervisors
 * and crons, one for jobs — each on its own 30s interval, never blocking
 * the other). Each loop has its own tick counter and open-tick flag, so a
 * long product dispatch in one loop never confuses the other loop's
 * tick_start/tick_end telemetry or the stall watchdog. The dispatch slot
 * pool and the in-flight map stay shared (TickContext) — the 6-slot limit
 * and the 30s gap are enforced across both loops.
 */
interface LoopState {
  half: TickHalf;
  tick: number;
  tickOpened: boolean;
  tickStartedAtMs: number | null;
}

async function runOneTick(
  statePath: string,
  log: (message: string) => void,
  ctx: TickContext,
  loop: LoopState,
): Promise<{ state: RunnerState; fired: string[] } | null> {
  loop.tick += 1;
  loop.tickOpened = false;
  loop.tickStartedAtMs = null;
  const openTick = (state: { agents: unknown[]; jobs: unknown[]; cronJobs: unknown[] }): void => {
    if (loop.tickOpened) return;
    loop.tickOpened = true;
    loop.tickStartedAtMs = Date.now();
    ctx.telemetry.emit('tick_start', {
      tick: loop.tick,
      loop: loop.half,
      agents: state.agents.length,
      jobs: state.jobs.length,
      cronJobs: state.cronJobs.length,
    });
  };
  let loaded;
  try {
    loaded = loadRunnerState(statePath);
  } catch (err) {
    log(`ERROR loading state file ${statePath}: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
  for (const warning of loaded.warnings) log(`WARN ${warning}`);
  const warningsKey = loaded.warnings.join('\n');
  if (warningsKey !== ctx.lastWarningsKey) {
    ctx.lastWarningsKey = warningsKey;
    ctx.telemetry.emit('state_warnings', { count: loaded.warnings.length, warnings: loaded.warnings.slice(0, 20) });
  }
  // Baseline for overlapping-tick merge saves (Jesse, Dec 4 2026): ticks
  // start every 30s whether the previous tick finished or not, so every
  // save in this tick merges only what THIS tick changed against the
  // state as loaded here — a later tick's work is never clobbered.
  // Snapshot as a deep copy: processDue clones the state, so this stays
  // pristine while the tick mutates its own copy.
  const baseline: RunnerState = JSON.parse(JSON.stringify(loaded.state));
  const { state, fired } = await processDueWithRhythm(loaded.state, new Date(), {
    // Provider ids from the agent endpoint's registry, for the
    // stranded-agent sweep (an agent whose provider is not in the
    // registry cannot run, even though it never rate-limits). Missing
    // or unreadable registry: the sweep still catches agents with no
    // provider at all.
    providerIds: loadProviderIds(),
    // Needs inbox for the need router (LLM-to-runtime rewrite, Dec 3
    // 2026): routeNeeds writes at most one need file per tick here;
    // the loop driver seeds its dream (step 3f). Patch dir / repo root
    // stay at the mechanical gate's defaults (PATCH_DIR env or
    // /var/lib/teamz-runner/patches, /opt/mem20).
    needsDir: '/opt/mem20/store/loop/needs',
    dispatchPrompt: async (agent, prompt, channelId) => {
      openTick(loaded.state);
      const id = (ctx.dispatchSeq += 1);
      const startedAtMs = Date.now();
      ctx.inFlight.set(id, { agent: agent.id, startedAtMs });
      ctx.telemetry.emit('dispatch_start', { tick: loop.tick, dispatch: id, agent: agent.id, channel: channelId });
      try {
        const reply = await dispatchPromptToAgent(agent, prompt, channelId);
        assertNotCreditRefusal(agent.name, reply);
        ctx.lastCompletionMs = Date.now();
        ctx.telemetry.emit('dispatch_end', {
          tick: loop.tick, dispatch: id, agent: agent.id, ok: true,
          ms: ctx.lastCompletionMs - startedAtMs, replyChars: reply.length,
        });
        return reply;
      } catch (err) {
        ctx.telemetry.emit('dispatch_end', {
          tick: loop.tick, dispatch: id, agent: agent.id, ok: false,
          ms: Date.now() - startedAtMs, error: (err instanceof Error ? err.message : String(err)).slice(0, 200),
        });
        throw err;
      } finally {
        ctx.inFlight.delete(id);
      }
    },
    executeCommand: (job, argv) => executeAllowedCommand(job, argv),
    log: (message) => log(`  ${message}`),
    rateLimitEvents: async () => readRateLimitEvents(),
    acknowledgeRateLimitEvents: async (ids) => acknowledgeRateLimitEvents(ids),
    // Playto suggestions (advisory only): the founder's Chief of Staff
    // appends suggestions to the inbox file (see
    // /usr/local/bin/suggest-to-reviewer); pending ones ride along on
    // Reviewer dispatches, framed as suggestions, and are marked
    // delivered once carried. A suggestion never decides anything.
    playtoSuggestions: async () => readPlaytoSuggestions(),
    acknowledgePlaytoSuggestions: async (keys) => acknowledgePlaytoSuggestions(keys),
    // Before a gated command stage runs, persist the state (with the live
    // approval) so the governed push script can verify the approval on
    // disk. The tick's normal save-after still happens. Merge, not
    // overwrite: another tick may have written since this tick loaded.
    onBeforeCommand: async (s) => {
      mergeRunnerState(statePath, s, baseline);
      log('  state persisted before gated command stage (approval on disk for the push script)');
    },
    // Checkpoint save after each dispatch (Nov 28, 2026 — the lost-tick
    // fix): state.json is no longer saved only at tick end, so a tick
    // killed mid-way loses at most the single dispatch in flight.
    // Best-effort: a failed checkpoint is logged + reported, never
    // fatal — the tick-end save below is still the final backstop.
    // Merge, not overwrite (Jesse, Dec 4 2026): ticks overlap now, so a
    // checkpoint must not clobber what a later tick already wrote.
    onCheckpoint: async (s) => {
      try {
        mergeRunnerState(statePath, s, baseline);
      } catch (err) {
        log(`  checkpoint save FAILED: ${err instanceof Error ? err.message : String(err)}`);
        ctx.telemetry.emit('state_save_failed', { tick: loop.tick });
      }
    },
    reloadAgents: async () => {
      try {
        return loadRunnerState(statePath).state.agents;
      } catch {
        return loaded.state.agents;
      }
    },
    // 30 seconds between dispatches on the same slot (see
    // RunnerDeps.minDispatchGapMs): Jesse changed the gap Dec 3, 2026
    // from 15 min to 3 min ("change the 15 minute delay to 3 mins") to
    // unstick the fleet, then from 3 min to 30s ("Change 3 minutes to 30
    // seconds") because the runner was up but not moving product work —
    // the 73 dreamwork jobs sat with 0 runs. The gap is the master
    // throttle and applies PER SLOT across ticks. The 429 watch (cron
    // dispatch-gap-429-watch, every 15 min) backs off to 7 min if real
    // DeepInfra 429s hit 10/hour. Every agent and job — Reviewer,
    // triage, rescue included — flows through the same dispatch and
    // slows at the same pace; nothing is exempt, nothing is stopped.
    // (The gap's original job still holds: waiting BETWEEN dispatches
    // keeps every dispatch's model call inside its 330s budget.) Ticks
    // overlap now (Jesse, Dec 4 2026), so a long tick no longer delays
    // the next one — the slot pool arbitrates across ticks instead.
    minDispatchGapMs: 30_000,
    // Rhythm-rule events (orphan reaped, approval expired, backlog drain
    // estimate) go to the telemetry log; the backlog line only when it changes.
    onRhythmEvent: (type, fields) => {
      if (type === 'backlog') {
        const key = `${fields.due}/${fields.drainHours}`;
        if (key === ctx.lastBacklogKey) return;
        ctx.lastBacklogKey = key;
      }
      ctx.telemetry.emit(type, { tick: loop.tick, ...fields });
    },
    // Post each completed unit of agent work to #mem20updates as it
    // finishes (see scripts/slack-poster.ts). Fire-and-forget: the
    // poster never throws and a failed post never breaks the tick, and
    // posting per completion (not batched at end of tick) means a tick
    // killed mid-flight by a restart still reports the work it did.
    onJobUpdate: (line) => {
      ctx.telemetry.emit('job_update', { tick: loop.tick, line: line.slice(0, 300) });
      void postJobUpdate(line, log);
    },
  }, { only: loop.half });
  if (fired.length > 0) {
    try {
      // Merge, not overwrite (Jesse, Dec 4 2026): ticks overlap now.
      mergeRunnerState(statePath, state, baseline);
    } catch (err) {
      log(`ERROR saving state file ${statePath}: ${err instanceof Error ? err.message : String(err)}`);
      ctx.telemetry.emit('state_save_failed', { tick: loop.tick });
      return { state, fired };
    }
  }
  if (loop.tickOpened) {
    ctx.telemetry.emit('tick_end', {
      tick: loop.tick,
      loop: loop.half,
      ms: Date.now() - (loop.tickStartedAtMs ?? Date.now()),
      fired: fired.length,
      saved: fired.length > 0,
    });
    loop.tickStartedAtMs = null;
  }
  return { state, fired };
}

/* ---------------------------------------------------------------------------
 * Provider registry — the agent endpoint's providers.json, read for the
 * stranded-agent sweep. The file is `{ providers: [{ id, ... }] }`.
 * ------------------------------------------------------------------------- */

/** Provider ids from the agent endpoint's registry, or undefined when it cannot be read. */
function loadProviderIds(): string[] | undefined {
  const path = process.env.PROVIDERS_JSON_PATH ?? '/var/lib/teamz-agent/providers.json';
  try {
    const raw = JSON.parse(readFileSync(path, 'utf-8')) as unknown;
    const list = (raw as { providers?: unknown }).providers;
    if (!Array.isArray(list)) return undefined;
    const ids = list
      .map((p) => (p as { id?: unknown }).id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return ids.length > 0 ? ids : undefined;
  } catch {
    return undefined;
  }
}

/* ---------------------------------------------------------------------------
 * Rate-limit events — the endpoint appends one JSON line per refused
 * upstream call (see scripts/agent-endpoint/agent.mjs). The runner reads
 * them on its own tick (never a tight loop) and hands them to processDue,
 * which wakes the Provider Researcher and resends the retained request.
 * Handled ids live in a separate file so the event log stays append-only.
 * ------------------------------------------------------------------------- */

const RATE_LIMIT_EVENTS_PATH =
  process.env.RATE_LIMIT_EVENTS_PATH ?? '/var/lib/teamz-agent/rate-limit-events.jsonl';
const RATE_LIMIT_HANDLED_PATH =
  process.env.RATE_LIMIT_HANDLED_PATH ?? '/var/lib/teamz-agent/rate-limit-handled.json';

function readHandledEventIds(): Set<string> {
  try {
    if (!existsSync(RATE_LIMIT_HANDLED_PATH)) return new Set();
    const parsed: unknown = JSON.parse(readFileSync(RATE_LIMIT_HANDLED_PATH, 'utf-8'));
    return new Set(Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : []);
  } catch {
    return new Set();
  }
}

function readRateLimitEvents(): RateLimitEvent[] {
  try {
    if (!existsSync(RATE_LIMIT_EVENTS_PATH)) return [];
    const handled = readHandledEventIds();
    const events: RateLimitEvent[] = [];
    for (const line of readFileSync(RATE_LIMIT_EVENTS_PATH, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = JSON.parse(line) as Partial<RateLimitEvent>;
        if (typeof e.id === 'string' && typeof e.agentId === 'string' && typeof e.prompt === 'string' && !handled.has(e.id)) {
          events.push(e as RateLimitEvent);
        }
      } catch {
        // A corrupt line is skipped, never fatal to the tick.
      }
    }
    return events;
  } catch {
    return [];
  }
}

function acknowledgeRateLimitEvents(ids: string[]): void {
  const handled = readHandledEventIds();
  for (const id of ids) handled.add(id);
  try {
    mkdirSync(dirname(RATE_LIMIT_HANDLED_PATH), { recursive: true });
    const tmp = `${RATE_LIMIT_HANDLED_PATH}.tmp`;
    writeFileSync(tmp, JSON.stringify([...handled], null, 2) + '\n', 'utf-8');
    renameSync(tmp, RATE_LIMIT_HANDLED_PATH);
  } catch {
    // A failed ack only means the event may be seen again; processDue
    // de-dupes by its rescue records, so this is safe.
  }
}

/* ---------------------------------------------------------------------------
 * Playto suggestions — the inbox file Playto appends to, and the runner
 * reads. One JSON object per line: {ts, topic, text, status}. A
 * suggestion is 'pending' until the runner has included it in a
 * Reviewer dispatch, then 'delivered'. Suggestions are advisory only:
 * the Reviewer may accept, reject, or ignore each on its merits, and a
 * suggestion never approves, denies, or changes anything by itself.
 * ------------------------------------------------------------------------- */

const PLAYTO_SUGGESTIONS_PATH =
  process.env.PLAYTO_SUGGESTIONS_PATH ?? '/var/lib/teamz-runner/playto-suggestions.jsonl';

interface PlaytoSuggestionLine {
  ts: number;
  topic: string;
  text: string;
  status: string;
}

function readPlaytoSuggestions(): PlaytoSuggestionLine[] {
  try {
    if (!existsSync(PLAYTO_SUGGESTIONS_PATH)) return [];
    const out: PlaytoSuggestionLine[] = [];
    for (const line of readFileSync(PLAYTO_SUGGESTIONS_PATH, 'utf-8').split('\n')) {
      if (!line.trim()) continue;
      try {
        const s = JSON.parse(line) as Partial<PlaytoSuggestionLine>;
        if (typeof s.ts === 'number' && typeof s.topic === 'string' && typeof s.text === 'string') {
          out.push({ ts: s.ts, topic: s.topic, text: s.text, status: typeof s.status === 'string' ? s.status : 'pending' });
        }
      } catch {
        // A corrupt line is skipped, never fatal to the tick.
      }
    }
    return out;
  } catch {
    return [];
  }
}

function acknowledgePlaytoSuggestions(keys: number[]): void {
  try {
    if (!existsSync(PLAYTO_SUGGESTIONS_PATH)) return;
    const lines = readFileSync(PLAYTO_SUGGESTIONS_PATH, 'utf-8').split('\n');
    const wanted = new Set(keys);
    let changed = false;
    const next = lines.map((line) => {
      if (!line.trim()) return line;
      try {
        const s = JSON.parse(line) as Partial<PlaytoSuggestionLine>;
        if (typeof s.ts === 'number' && wanted.has(s.ts) && s.status !== 'delivered') {
          changed = true;
          return JSON.stringify({ ...s, status: 'delivered' });
        }
      } catch {
        // Corrupt lines pass through untouched.
      }
      return line;
    });
    if (!changed) return;
    const tmp = `${PLAYTO_SUGGESTIONS_PATH}.tmp`;
    writeFileSync(tmp, next.join('\n'), 'utf-8');
    renameSync(tmp, PLAYTO_SUGGESTIONS_PATH);
  } catch {
    // A failed ack only means the suggestion stays pending and will be
    // re-included on a later Reviewer dispatch; it is never fatal.
  }
}

async function main(): Promise<number> {
  let opts: CliOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[teamz-runner] ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  const log = makeLogger(opts.logPath);
  const eventsPath = process.env.RUNNER_EVENTS_PATH ?? join(dirname(opts.logPath), 'runner-events.jsonl');
  const lost = findLostTick(readEventLines(eventsPath));
  const telemetry = makeTelemetry(eventsPath, (m) => console.error(`[teamz-runner] ${m}`));
  const bootMs = Date.now();
  const ctx: TickContext = {
    telemetry,
    dispatchSeq: 0,
    inFlight: new Map(),
    lastCompletionMs: null,
    lastWarningsKey: '',
    lastBacklogKey: '',
  };
  // Two loops (Jesse, Dec 4 2026: "Make 2 ticks one for supervisors and
  // crons and 1 for jobs"). Each has its own 30s interval and its own
  // tick counter; neither ever waits behind the other. They share the
  // dispatch slot pool (ctx) and merge every state save, so the 6-slot
  // limit, the 30s gap and the no-clobber rule hold across both loops.
  const coordLoop: LoopState = { half: 'coordination', tick: 0, tickOpened: false, tickStartedAtMs: null };
  const productLoop: LoopState = { half: 'product', tick: 0, tickOpened: false, tickStartedAtMs: null };
  if (lost) {
    log(
      `WARN previous tick #${lost.tick} (started ${lost.startedAt}) never finished: ` +
        `${lost.completedDispatches} completed and ${lost.failedDispatches} failed dispatches were recorded in its events — ` +
        `state is checkpointed after each dispatch, so a lost tick should lose at most the dispatch in flight; ` +
        `if completed dispatches are missing from state.json, the checkpoint save is failing (see state_save_failed events)`,
    );
    telemetry.emit('lost_tick', { ...lost });
  }
  try {
    for (const e of reapOrphansOnDisk(opts.statePath, bootMs)) {
      log(`  ${e.line}`);
      telemetry.emit(e.type, e.fields);
    }
  } catch (err) {
    log(`WARN boot orphan sweep skipped: ${err instanceof Error ? err.message : String(err)}`);
  }
  telemetry.emit('boot', { statePath: opts.statePath, intervalSec: opts.intervalMs / 1000, once: opts.once });
  log(
    `teamz-runner starting (state=${opts.statePath}, interval=${opts.intervalMs / 1000}s, once=${opts.once})`,
  );

  // --product-only (Jesse, Dec 4 2026): the manual product-loop trigger.
  // Runs JUST the product loop once (Loop B) and exits — no coordination
  // loop, no 30s timers. Works standalone with the service stopped: it
  // loads state, dispatches due product jobs (up to the slot limit,
  // same 'dispatched' guard as the loop itself), saves, and exits 0.
  if (opts.productOnly) {
    log('product-only: running the product loop once (no coordination loop, no timers)');
    const product = await runOneTick(opts.statePath, log, ctx, productLoop);
    if (product === null) {
      log('product-only: could not load state; nothing dispatched');
      return 1;
    }
    const dispatched = product.fired.filter((line) => line.startsWith('job '));
    log(`product-only: product loop done — ${dispatched.length} job line(s), state saved`);
    for (const line of dispatched) log(`product-only: ${line}`);
    return 0;
  }

  // Timers start FIRST (Jesse, Dec 4 2026 — overlapping must work from
  // boot, not after the startup ticks). The startup ticks below are long
  // (supervisors/crons take minutes), and if the timers only started
  // after them, the product loop would wait behind the coordination tick
  // at every boot — exactly the stall this split exists to kill. So the
  // 30s timers are armed now: each loop fires on its own schedule
  // whether the other loop (or its own previous iteration) finished.
  // Overlapping is safe: (a) the dispatch slot pool is process-global,
  // so the 6-slot limit and the 30s gap hold across both loops, (b) a
  // run is checkpointed as 'dispatched' before its stage runs, so a
  // later iteration never re-dispatches it, and (c) every state save
  // merges against the iteration's baseline, so no iteration clobbers
  // another's work. Cron dedupe (lastRunAt per minute) is the backstop
  // for cron jobs, not the mechanism. --once skips the timers entirely.
  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    log('teamz-runner stopping (signal received)');
    telemetry.emit('shutdown', { inFlightDispatches: ctx.inFlight.size, tickOpen: coordLoop.tickOpened || productLoop.tickOpened });
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  const runLoop = (loop: LoopState) => {
    void runOneTick(opts.statePath, log, ctx, loop).catch((err) => {
      log(`ERROR in ${loop.half} tick: ${err instanceof Error ? err.message : String(err)}`);
    });
  };
  const coordTimer = opts.once ? null : setInterval(() => runLoop(coordLoop), opts.intervalMs);
  const productTimer = opts.once ? null : setInterval(() => runLoop(productLoop), opts.intervalMs);
  void coordTimer;
  void productTimer;

  const first = await runOneTick(opts.statePath, log, ctx, coordLoop);
  if (first === null) {
    log('first tick could not load state; will retry on the next tick');
    if (opts.once) return 1;
  } else {
    log(
      `state loaded: ${first.state.agents.length} agents, ${first.state.jobs.length} jobs, ${first.state.cronJobs.length} cron jobs, ${first.state.triggers.length} triggers, ${first.state.approvals.filter((a) => a.status === 'pending').length} pending approvals`,
    );
    // The product loop also runs once at startup, so --once still does
    // the full work (coordination first, then product, each on its own
    // state load so the product loop sees the coordination loop's saves).
    await runOneTick(opts.statePath, log, ctx, productLoop);
  }
  if (opts.once) return 0;
  // Stall watchdog: report a stall once when it starts and once when it
  // clears, so the log shows how long the rhythm was actually stuck.
  let activeStalls = new Set<string>();
  const watchdog = setInterval(() => {
    // A stall is whichever loop has the oldest still-open tick — either
    // loop stalling is a stall, so watch the earliest of the two.
    const openTicks = [coordLoop.tickStartedAtMs, productLoop.tickStartedAtMs].filter(
      (t): t is number => t !== null,
    );
    const now = stallReasons({
      nowMs: Date.now(),
      bootMs,
      inFlight: [...ctx.inFlight.values()],
      tickStartedAtMs: openTicks.length > 0 ? Math.min(...openTicks) : null,
      lastCompletionMs: ctx.lastCompletionMs,
    });
    const next = new Set(now);
    for (const r of next) {
      if (!activeStalls.has(r)) {
        log(`WARN stall: ${r}`);
        telemetry.emit('stall', { reason: r });
      }
    }
    for (const r of activeStalls) {
      if (!next.has(r)) telemetry.emit('stall_cleared', { reason: r });
    }
    activeStalls = next;
  }, 60_000);
  // The interval keeps the process alive; the signal handlers below resolve
  // the wait, which clears it and lets main() return.
  await new Promise<void>((resolve) => {
    process.on('SIGINT', resolve);
    process.on('SIGTERM', resolve);
  });
  if (coordTimer) clearInterval(coordTimer);
  if (productTimer) clearInterval(productTimer);
  clearInterval(watchdog);
  log('teamz-runner stopped');
  return 0;
}

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error(`[teamz-runner] fatal: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  });

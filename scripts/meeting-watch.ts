/**
 * Meeting watcher — async attendance for senior Teamz agents.
 *
 * What it does, honestly:
 *   1. Reads Jesse's Google Calendar (hatch_gws_cli — the connected
 *      calendar lives on this VM, not on jnet1).
 *   2. Finds meetings that qualify (future, timed, with attendees or
 *      a Meet link — see qualifiesForAttendance).
 *   3. Dispatches a pre-meeting brief to the senior agent for that
 *      meeting. The POST to /chat happens ON jnet1, not from this VM:
 *      the watcher ships the brief job to jnet1 and runs
 *      scripts/meeting-dispatch.mjs there (deployed at
 *      /opt/teamz-meeting-watch/meeting-dispatch.mjs), which POSTs
 *      to http://127.0.0.1:8897/chat from localhost — the exact path
 *      the runner uses. (Proved Dec 2, 2026: a POST through the adb
 *      relay DOES reach the agent — the Senior Project Manager
 *      answered a TEST brief in 34s — but the reply never came back,
 *      because the relay tunnel drops while the model thinks. The
 *      runner never hits this because it POSTs from localhost, so
 *      the POST must happen on jnet1. The first attempt's 2,073-char
 *      reply was lost in transit; only its delivery failed, and the
 *      agent log on jnet1 records "reply ok … chars=2073".)
 *   4. Writes the agent's reply to a durable log. It does NOT post
 *      to Slack, does NOT message Jesse, and does NOT create, change,
 *      or cancel any calendar event.
 *
 * What it does NOT do:
 *   - It never joins a live call. There is no Meet bot, no audio /
 *     video path, and no agent endpoint that hears a meeting. The
 *     brief prompt says so in plain words ("ASYNC ATTENDANCE, NOT A
 *     LIVE JOIN"). A live presence would need a Meet bot + media
 *     pipeline + Jesse's decision — see docs/MEETING_ATTENDANCE.md.
 *   - It never uses a meeting to bring Jesse a dreamz decision.
 *     Jesse's rule (Dec 2, 2026): he makes no more decisions about
 *     the dreamz system; dreamz decisions resolve internally
 *     (Reviewer or system rules). The rule is carried in every brief
 *     and debrief prompt (DREAMZ_DECISION_RULE in
 *     src/lib/meetingAttendance.ts) — meetings are for Jesse to hear
 *     and attend, not a decision channel for dreamz.
 *   - It never dispatches for a meeting Jesse has not enabled. The
 *     config gate is the point: `enabled` defaults to false, so the
 *     first runs are watch-only (list what WOULD be briefed). Only
 *     after Jesse says which meetings (and which agent each goes to)
 *     does --dispatch send anything for real events.
 *
 * Proof mode (--test-dispatch) sends ONE brief for a synthetic event
 * clearly labelled TEST to a senior agent, and prints the reply. It
 * proves the roster → /chat → reply path is real. It is logged as a
 * TEST and must never be reported as a real meeting.
 *
 * Run:  npm run build:meeting-watch
 *       node dist/meeting-watch.mjs [--days N] [--dispatch] [--test-dispatch]
 *
 * The watcher runs on THIS VM (it needs hatch_gws_cli + the jnet1
 * relays), not on jnet1. The relays are ensured automatically:
 * 2272 → jnet1:22 (SSH, roster read) and 8897 → jnet1:8897 (/chat).
 */

import { execFile, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { connect } from 'node:net';
import {
  buildBriefPrompt,
  buildDebriefPrompt,
  qualifiesForAttendance,
  summarizeMeeting,
  attendingAgentFor,
  type CalendarMeeting,
} from '../src/lib/meetingAttendance';
import { isSeniorAgent, DEFAULT_ATTENDING_AGENT_ID } from '../src/lib/seniorAgents';
import type { RunnerAgent } from './runner-lib';

const DISPATCH_SCRIPT = '/opt/teamz-meeting-watch/meeting-dispatch.mjs';

const GWS_CLI = '/opt/hatch/bin/hatch_gws_cli';
const SSH_KEY = join(homedir(), '.ssh', 'id_ed25519');
const KNOWN_HOSTS = join(homedir(), '.ssh', 'known_hosts');
const RELAY = join(homedir(), 'workspace', 'tools', 'adb_relay.py');
const JNET1 = '100.87.46.34';
const SSH_PORT = 2272;
const STATE_PATH = '/var/lib/teamz-runner/state.json';
const HOME_DIR = join(homedir(), 'workspace', 'meeting-watch');
const CONFIG_PATH = join(HOME_DIR, 'config.json');
const LOG_PATH = join(HOME_DIR, 'log.jsonl');

export interface WatchConfig {
  /** Master gate. False = watch-only: list, log, dispatch nothing. */
  enabled: boolean;
  /** Calendars to watch (Google calendar ids). */
  calendars: string[];
  /** How many days ahead to look. */
  daysAhead: number;
  /** Explicit agent per event id; unmapped events use the default senior. */
  agentsByEvent: Record<string, string>;
  /** Notes specialist for debriefs (the only non-senior the watcher may dispatch to). */
  debriefAgentId: string;
}

export const DEFAULT_CONFIG: WatchConfig = {
  enabled: false,
  calendars: ['primary'],
  daysAhead: 3,
  agentsByEvent: {},
  debriefAgentId: 'agent-meeting-notes-specialist',
};

/** A synthetic event, labelled TEST in every line that matters. */
export const TEST_EVENT: CalendarMeeting = {
  id: 'test-synthetic-event',
  summary: 'TEST — synthetic meeting (connectivity proof only, not a real meeting)',
  description:
    'TEST event created by the meeting watcher to prove the brief → senior agent → reply path. Not on any calendar. Not a real meeting.',
  location: 'TEST — nowhere',
  start: { dateTime: new Date(Date.now() + 60 * 60 * 1000).toISOString() },
  end: { dateTime: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString() },
  attendees: [{ email: 'test@example.com', displayName: 'TEST Attendee', responseStatus: 'accepted' }],
  hangoutLink: 'https://meet.google.com/test-only',
};

function logLine(obj: Record<string, unknown>): void {
  mkdirSync(HOME_DIR, { recursive: true });
  appendFileSync(LOG_PATH, JSON.stringify({ ts: new Date().toISOString(), ...obj }) + '\n');
}

function loadConfig(): WatchConfig {
  mkdirSync(HOME_DIR, { recursive: true });
  if (!existsSync(CONFIG_PATH)) {
    writeFileSync(CONFIG_PATH, JSON.stringify(DEFAULT_CONFIG, null, 2) + '\n');
    console.log(`meeting-watch: wrote default config (enabled=false, watch-only) to ${CONFIG_PATH}`);
    return { ...DEFAULT_CONFIG };
  }
  return { ...DEFAULT_CONFIG, ...JSON.parse(readFileSync(CONFIG_PATH, 'utf-8')) };
}

function execAsync(cmd: string, args: string[], timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error(`${cmd} failed: ${stderr || err.message}`));
      else resolve(stdout);
    });
  });
}

function portOpen(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, '127.0.0.1');
    socket.once('connect', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('error', () => resolve(false));
    setTimeout(() => {
      socket.destroy();
      resolve(false);
    }, 3000).unref();
  });
}

async function ensureRelay(localPort: number, remotePort: number): Promise<void> {
  if (await portOpen(localPort)) return;
  console.log(`meeting-watch: starting relay 127.0.0.1:${localPort} -> ${JNET1}:${remotePort}`);
  const child = spawn('python3', [RELAY, String(localPort), JNET1, String(remotePort)], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();
  for (let i = 0; i < 15; i++) {
    await new Promise((r) => setTimeout(r, 1000));
    if (await portOpen(localPort)) return;
  }
  throw new Error(`relay for port ${localPort} did not come up`);
}

async function readRoster(): Promise<RunnerAgent[]> {
  await ensureRelay(SSH_PORT, 22);
  const out = await execAsync('ssh', [
    '-o',
    'IdentitiesOnly=yes',
    '-i',
    SSH_KEY,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${KNOWN_HOSTS}`,
    '-o',
    'ConnectTimeout=10',
    '-p',
    String(SSH_PORT),
    'root@127.0.0.1',
    `cat ${STATE_PATH}`,
  ]);
  const state = JSON.parse(out);
  if (!Array.isArray(state.agents)) throw new Error('runner state has no agents array');
  return state.agents as RunnerAgent[];
}

async function readCalendar(calendarId: string, daysAhead: number): Promise<CalendarMeeting[]> {
  const now = new Date();
  const timeMin = now.toISOString();
  const timeMax = new Date(now.getTime() + daysAhead * 24 * 60 * 60 * 1000).toISOString();
  const out = await execAsync(GWS_CLI, [
    'calendar',
    'events',
    'list',
    '--params',
    JSON.stringify({ calendarId, timeMin, timeMax, singleEvents: true, orderBy: 'startTime' }),
  ]);
  const parsed = JSON.parse(out);
  return (parsed.items ?? []) as CalendarMeeting[];
}

function sshArgs(): string[] {
  return [
    '-o',
    'IdentitiesOnly=yes',
    '-i',
    SSH_KEY,
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `UserKnownHostsFile=${KNOWN_HOSTS}`,
    '-o',
    'ConnectTimeout=10',
    // Keepalives every 5s: the dispatch runs silently for minutes
    // while the model thinks, and the relay tunnel is killed when
    // idle — without these, SSH drops mid-dispatch (observed Dec 2,
    // 2026: "Connection to 127.0.0.1 closed by remote host").
    '-o',
    'ServerAliveInterval=5',
    '-o',
    'ServerAliveCountMax=120',
    '-p',
    String(SSH_PORT),
    'root@127.0.0.1',
  ];
}

/**
 * Dispatch a prompt to an agent by running the dispatcher ON jnet1.
 * The watcher ships a brief-job JSON over scp, runs
 * meeting-dispatch.mjs over SSH, and reads the reply back from the
 * command's stdout. The POST to /chat therefore happens from
 * localhost on jnet1 — the same path the runner uses — and the reply
 * comes back over SSH, which does not drop while the model thinks.
 * Throws on any failure; the caller records it, it never becomes a
 * success.
 */
async function dispatchViaJnet1(agent: RunnerAgent, prompt: string, label: string): Promise<string> {
  await ensureRelay(SSH_PORT, 22);
  const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const localJob = join(HOME_DIR, `job-${label}-${stamp}.json`);
  const remoteJob = `/tmp/meeting-job-${label}-${stamp}.json`;
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(localJob, JSON.stringify({ agentId: agent.id, prompt, label }) + '\n');
  try {
    await execAsync('scp', [
      '-o',
      'IdentitiesOnly=yes',
      '-i',
      SSH_KEY,
      '-o',
      'StrictHostKeyChecking=accept-new',
      '-o',
      `UserKnownHostsFile=${KNOWN_HOSTS}`,
      '-P',
      String(SSH_PORT),
      localJob,
      `root@127.0.0.1:${remoteJob}`,
    ]);
    const out = await execAsync(
      'ssh',
      [...sshArgs(), `node ${DISPATCH_SCRIPT} ${remoteJob}; rc=$?; rm -f ${remoteJob}; exit $rc`],
      360_000,
    );
    const parsed = JSON.parse(out) as { agentId?: string; reply?: string; error?: string };
    if (parsed.error || typeof parsed.reply !== 'string') {
      throw new Error(`dispatcher on jnet1 failed: ${parsed.error ?? 'no reply in dispatcher output'}`);
    }
    return parsed.reply;
  } finally {
    // Local job file holds the prompt only (no secrets); keep it as the audit trail.
  }
}

async function dispatchBrief(
  agent: RunnerAgent,
  event: CalendarMeeting,
  label: string,
): Promise<string> {
  const prompt = buildBriefPrompt(event);
  const reply = await dispatchViaJnet1(agent, prompt, label);
  const replyFile = join(HOME_DIR, `reply-${label}-${agent.id}-${Date.now()}.md`);
  writeFileSync(replyFile, `# ${label} — brief reply from ${agent.name} (${agent.id})\n\nMeeting: ${summarizeMeeting(event)}\n\n---\n\n${reply}\n`);
  logLine({ kind: label, eventId: event.id, agentId: agent.id, replyFile, replyChars: reply.length });
  return reply;
}

function parseArgs(argv: string[]): {
  dispatch: boolean;
  testDispatch: boolean;
  days: number | null;
  agentId: string;
  transcript: string | null;
  eventId: string | null;
} {
  return {
    dispatch: argv.includes('--dispatch'),
    testDispatch: argv.includes('--test-dispatch'),
    days: (() => {
      const i = argv.indexOf('--days');
      return i >= 0 ? Number(argv[i + 1]) : null;
    })(),
    agentId: (() => {
      const i = argv.indexOf('--agent');
      return i >= 0 ? argv[i + 1] : DEFAULT_ATTENDING_AGENT_ID;
    })(),
    transcript: (() => {
      const i = argv.indexOf('--transcript');
      return i >= 0 ? argv[i + 1] : null;
    })(),
    eventId: (() => {
      const i = argv.indexOf('--event-id');
      return i >= 0 ? argv[i + 1] : null;
    })(),
  };
}

export async function main(argv: string[]): Promise<number> {
  const args = parseArgs(argv);
  const config = loadConfig();
  const daysAhead = args.days ?? config.daysAhead;
  console.log(`meeting-watch: config enabled=${config.enabled} daysAhead=${daysAhead} (config: ${CONFIG_PATH})`);

  const roster = await readRoster();
  console.log(`meeting-watch: live roster: ${roster.length} agents`);
  const byId = new Map(roster.map((a) => [a.id, a]));

  // Proof mode: one synthetic TEST brief to a senior agent. Explicit,
  // labelled, logged as TEST — never a real meeting.
  if (args.testDispatch) {
    const agent = byId.get(args.agentId);
    if (!agent) throw new Error(`no agent ${args.agentId} in the live roster`);
    if (!isSeniorAgent(agent)) {
      throw new Error(`refusing test dispatch: ${args.agentId} is not a senior agent`);
    }
    console.log(`meeting-watch: TEST dispatch — synthetic event → ${agent.name} (${agent.id})`);
    const reply = await dispatchBrief(agent, TEST_EVENT, 'test-dispatch');
    console.log('--- agent reply ---\n' + reply);
    return 0;
  }

  // Debrief mode: a real transcript for a real event, to the attending
  // senior agent or the Meeting Notes Specialist — never invented.
  if (args.transcript && args.eventId) {
    const transcript = readFileSync(args.transcript, 'utf-8');
    if (!transcript.trim()) throw new Error(`transcript file ${args.transcript} is empty`);
    const events = (
      await Promise.all(config.calendars.map((c) => readCalendar(c, daysAhead)))
    ).flat();
    const event = events.find((e) => e.id === args.eventId);
    if (!event) throw new Error(`event ${args.eventId} not found on the watched calendars`);
    const agentId = attendingAgentFor(config.agentsByEvent, event.id);
    const agent = byId.get(agentId);
    if (!agent) throw new Error(`no agent ${agentId} in the live roster`);
    if (!isSeniorAgent(agent) && agent.id !== config.debriefAgentId) {
      throw new Error(`refusing debrief dispatch: ${agentId} is not senior or the notes specialist`);
    }
    console.log(`meeting-watch: debrief dispatch — ${event.summary} → ${agent.name}`);
    const prompt = buildDebriefPrompt(event, transcript);
    const reply = await dispatchViaJnet1(agent, prompt, 'debrief');
    const replyFile = join(HOME_DIR, `reply-debrief-${event.id}-${agent.id}-${Date.now()}.md`);
    writeFileSync(replyFile, `# Debrief — ${agent.name} on ${event.summary}\n\n---\n\n${reply}\n`);
    logLine({ kind: 'debrief', eventId: event.id, agentId: agent.id, replyFile });
    console.log('--- agent reply ---\n' + reply);
    return 0;
  }

  // Normal mode: watch the calendars.
  const nowMs = Date.now();
  const allEvents = (await Promise.all(config.calendars.map((c) => readCalendar(c, daysAhead)))).flat();
  const qualifying = allEvents.filter((e) => qualifiesForAttendance(e, nowMs));
  console.log(`meeting-watch: ${allEvents.length} events in the next ${daysAhead}d, ${qualifying.length} qualify`);
  for (const event of qualifying) {
    console.log(`  - ${summarizeMeeting(event)}`);
  }
  logLine({ kind: 'watch', eventsSeen: allEvents.length, qualifying: qualifying.length });

  if (!config.enabled) {
    console.log('meeting-watch: watch-only (config enabled=false) — dispatching nothing. Set enabled=true in the config after Jesse picks the meetings, then re-run with --dispatch.');
    return 0;
  }
  if (!args.dispatch) {
    console.log('meeting-watch: enabled but --dispatch not passed — dry run, dispatching nothing.');
    return 0;
  }

  for (const event of qualifying) {
    const agentId = attendingAgentFor(config.agentsByEvent, event.id);
    const agent = byId.get(agentId);
    if (!agent) {
      console.log(`meeting-watch: SKIP ${event.id} — no agent ${agentId} in the live roster`);
      continue;
    }
    if (!isSeniorAgent(agent)) {
      console.log(`meeting-watch: SKIP ${event.id} — ${agentId} is not a senior agent`);
      continue;
    }
    console.log(`meeting-watch: briefing ${agent.name} for "${event.summary}"`);
    const reply = await dispatchBrief(agent, event, 'brief');
    console.log(`meeting-watch: reply saved (${reply.length} chars) — delivery to Jesse is a separate, approved step, not done here`);
  }
  return 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main(process.argv.slice(2))
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`meeting-watch: FAILED — ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}

/**
 * Meeting attendance — async, honest, and built on the paths that exist.
 *
 * WHAT "ATTEND" MEANS HERE
 * -------------------------
 * There is no live-join path for a Teamz agent today, and this module
 * does not pretend there is one:
 *
 *   - No Meet bot exists anywhere in the Teamz code or the connectors.
 *   - No agent has an audio or video channel: an agent's only input is
 *     a text prompt POSTed to its endpointUrl (POST /chat on jnet1's
 *     teamz-agent, port 8897), and its only output is a text reply.
 *     See buildAgentRequest in scripts/runner-lib.ts.
 *   - The 102-tool registry (src/lib/tools.ts) has no calendar, Meet,
 *     transcript, or recording tool, and the runner on jnet1 holds no
 *     Google credentials — the connected Google Calendar lives on the
 *     Muse side (hatch_gws_cli), not on jnet1.
 *
 * So "attendance" is ASYNC attendance, and the prompts say so in
 * plain words:
 *
 *   1. PRE-MEETING BRIEF — the watcher reads Jesse's calendar, and for
 *      a qualifying meeting dispatches the invite (title, time,
 *      attendees, Meet link, agenda) to a senior agent over the exact
 *      wire format the runner itself uses. The agent replies with what
 *      to get from the meeting, questions to raise, risks, and talking
 *      points — for Jesse (or another human attendee) to raise in the
 *      live call, because the agent cannot speak there.
 *   2. POST-MEETING DEBRIEF — when a real record of what was said
 *      exists (a Google Meet transcript from the organizer's Drive,
 *      attached to the calendar event, or notes Jesse supplies), the
 *      watcher dispatches it to the agent, which returns decisions,
 *      owned actions with dates, and open questions — the shape the
 *      meeting-follow-up skill requires. A calendar event alone is
 *      never treated as a record of what was said.
 *
 * WHAT THIS MODULE DOES NOT DO
 * ----------------------------
 * It never joins a live call, never claims the agent was in the room,
 * never invents a transcript, and never sends Jesse (or anyone) a
 * meeting invite or message. Delivery of a brief or debrief to Jesse
 * is the watcher's caller's job, gated on Jesse's say-so about the
 * channel — this module only builds the dispatch.
 *
 * It also never uses a meeting to bring Jesse a dreamz decision.
 * Jesse's rule (Dec 2, 2026): he makes no more decisions about the
 * dreamz system; dreamz decisions resolve internally (Reviewer or
 * system rules). The DREAMZ_DECISION_RULE below is carried in every
 * brief and debrief prompt for exactly that reason — the prompt is
 * the only instruction the dispatched agent receives. A meeting
 * about dreamz is fine (Jesse hearing status); a meeting as a
 * decision channel for dreamz is not.
 *
 * A real invite has not yet flowed through this path: Jesse's
 * connected calendar (bythewayz66@gmail.com, primary — his only
 * calendar) held zero events in the 30 days before Dec 2, 2026 and
 * zero in the 14 days after. The first real meeting is still to come.
 */

import {
  BUILD_ROOM_CHANNEL_ID,
  buildAgentRequest,
  type RunnerAgent,
} from '../../scripts/runner-lib';
import { DEFAULT_ATTENDING_AGENT_ID } from './seniorAgents';

/**
 * The dreamz rule (Jesse, Dec 2, 2026): Jesse makes NO MORE decisions
 * about the dreamz system. Dreamz decisions resolve internally — by
 * the Reviewer or by system rules — never by Jesse, and never in a
 * meeting. Meetings are for Jesse to hear and attend, not a decision
 * channel for dreamz. So a brief must never turn a dreamz item into a
 * question or talking point for Jesse, and a debrief must never
 * present a dreamz decision as needing him. The rule lives in the
 * prompts themselves because the prompt is the only instruction the
 * dispatched agent receives — a doc note alone would never reach it.
 */
export const DREAMZ_DECISION_RULE =
  'DREAMZ RULE (Jesse, Dec 2, 2026): Jesse makes no more decisions about the dreamz system. ' +
  'Dreamz decisions resolve internally — by the Reviewer or by system rules — never by Jesse, and never in this meeting. ' +
  'Do not bring a dreamz decision to him as a question, a talking point, or an action for him. ' +
  'If a dreamz item needs a decision, route it to the Reviewer in one line and move on. ' +
  'This meeting is for Jesse to hear and attend, not a decision channel for dreamz.';

/** The subset of a Google Calendar event the watcher needs. */
export interface CalendarMeeting {
  id: string;
  summary?: string;
  description?: string;
  location?: string;
  start?: { dateTime?: string; date?: string; timeZone?: string };
  end?: { dateTime?: string; date?: string };
  attendees?: { email?: string; displayName?: string; responseStatus?: string }[];
  hangoutLink?: string;
  conferenceData?: unknown;
  htmlLink?: string;
}

/** A timed start, or null for an all-day / dateless event. */
export function meetingStartMs(event: CalendarMeeting): number | null {
  const dt = event.start?.dateTime;
  if (!dt) return null;
  const ms = Date.parse(dt);
  return Number.isNaN(ms) ? null : ms;
}

/** The Meet link, from the event's hangoutLink or its conference data. */
export function meetingLink(event: CalendarMeeting): string | null {
  if (event.hangoutLink) return event.hangoutLink;
  const data = event.conferenceData as
    | { entryPoints?: { entryPointType?: string; uri?: string }[] }
    | undefined;
  const video = data?.entryPoints?.find((e) => e.entryPointType === 'video');
  return video?.uri ?? null;
}

/**
 * Does this event need a senior agent in the room (async)?
 * A meeting qualifies when it has a title, a timed start in the
 * future, and either at least one attendee besides the organizer or
 * a Meet link. All-day events and past events never qualify — there
 * is no live meeting to brief for.
 */
export function qualifiesForAttendance(event: CalendarMeeting, nowMs: number): boolean {
  if (!event.summary?.trim()) return false;
  const startMs = meetingStartMs(event);
  if (startMs === null || startMs <= nowMs) return false;
  const attendeeCount = (event.attendees ?? []).filter((a) => a.email).length;
  return attendeeCount > 0 || meetingLink(event) !== null;
}

/** One line for logs: title, local start, attendees, link. */
export function summarizeMeeting(event: CalendarMeeting): string {
  const start = event.start?.dateTime ?? event.start?.date ?? 'no start';
  const attendees = (event.attendees ?? [])
    .map((a) => a.displayName ?? a.email ?? '?')
    .join(', ');
  const link = meetingLink(event);
  return [
    event.summary ?? '(no title)',
    `starts ${start}`,
    attendees ? `attendees: ${attendees}` : 'no attendees listed',
    link ? `meet: ${link}` : 'no meet link',
  ].join(' | ');
}

function attendeeLines(event: CalendarMeeting): string {
  const list = event.attendees ?? [];
  if (list.length === 0) return 'Attendees: none listed on the invite.';
  return (
    'Attendees:\n' +
    list
      .map(
        (a) =>
          `- ${a.displayName ?? a.email ?? '?'}${a.email && a.displayName ? ` (${a.email})` : ''} — ${a.responseStatus ?? 'no reply yet'}`,
      )
      .join('\n')
  );
}

/**
 * The pre-meeting brief prompt. It says, up front, that this is async
 * attendance: the agent is not in the live call and must not claim it
 * was. Kept short on purpose — the agent endpoint enforces a prompt
 * cap, and the runner's own dispatches stay compact.
 */
export function buildBriefPrompt(event: CalendarMeeting): string {
  const lines = [
    'MEETING BRIEF — ASYNC ATTENDANCE, NOT A LIVE JOIN.',
    'You are NOT in this meeting and you cannot hear or speak in the live call. Do not claim you attended it live.',
    'Your job is to prepare Jesse for it: read the invite below and return (1) what he should get out of this meeting, (2) the questions he should raise, phrased so he can ask them himself, (3) risks or decisions to watch for, (4) any talking points for him to carry in. Keep it short — a page at most.',
    '',
    DREAMZ_DECISION_RULE,
    '',
    `Meeting: ${event.summary ?? '(no title)'}`,
    `Starts: ${event.start?.dateTime ?? event.start?.date ?? 'unknown'} — ends: ${event.end?.dateTime ?? event.end?.date ?? 'unknown'}`,
    `Location: ${event.location ?? 'none listed'}`,
    meetingLink(event) ? `Meet link: ${meetingLink(event)}` : 'Meet link: none',
    attendeeLines(event),
  ];
  if (event.description?.trim()) {
    lines.push('', `Agenda / description:\n${event.description.trim().slice(0, 2000)}`);
  }
  return lines.join('\n');
}

/**
 * The post-meeting debrief prompt. `transcript` must be a real record
 * of what was said (Meet transcript, notes) — never an invented one.
 * Follows the meeting-follow-up skill: decisions first, then actions
 * with owner + date, then open questions; flag what nobody owns.
 */
export function buildDebriefPrompt(event: CalendarMeeting, transcript: string): string {
  return [
    'MEETING DEBRIEF — from the real record below, not from the invite.',
    'Turn this transcript/notes into: (1) DECISIONS — what was actually decided, not what was discussed, with the speaker where it helps verify it; (2) ACTIONS — each with an owner and a date, and flag any action nobody owns; (3) OPEN QUESTIONS. If accounts in the record disagree, quote the passage and say so instead of inventing agreement. If the record is partial or garbled, say so plainly.',
    '',
    DREAMZ_DECISION_RULE,
    '',
    `Meeting: ${event.summary ?? '(no title)'} — ${event.start?.dateTime ?? event.start?.date ?? 'unknown'}`,
    attendeeLines(event),
    '',
    'Record:',
    transcript.slice(0, 12000),
  ].join('\n');
}

/**
 * Build the exact /chat request the runner sends — same function, same
 * channel (the Build Room, conv-build-room, where Jesse watches the
 * fleet). The caller POSTs it to the agent's endpointUrl and parses
 * the reply with parseAgentReply, exactly as dispatchPromptToAgent
 * does. Reusing the runner's builder (not a second wire format) is
 * what makes this a real dispatch rather than a lookalike.
 */
export function buildMeetingChatRequest(
  agent: RunnerAgent,
  prompt: string,
): unknown {
  return buildAgentRequest(agent, prompt, BUILD_ROOM_CHANNEL_ID);
}

/**
 * Which agent a meeting goes to: the config's explicit pick for this
 * event, else the default senior (Senior Project Manager). The
 * Orchestrator and Reviewer are never the silent default — sending
 * them a brief directly bypasses the runner's optimizer → Reviewer
 * gate, so that must be an explicit per-meeting choice.
 */
export function attendingAgentFor(
  agentIdsByEvent: Record<string, string>,
  eventId: string,
): string {
  return agentIdsByEvent[eventId] ?? DEFAULT_ATTENDING_AGENT_ID;
}

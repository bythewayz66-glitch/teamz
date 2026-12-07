/**
 * liveWorkspace - build the UI's workspace from the LIVE runner, not from
 * `data/mock.ts`.
 *
 * Why this module exists: the Teamz UI used to boot from a hand-written seed
 * (`seedState` in `data/mock.ts`) - four invented agents (Scout, Atlas, Pixel,
 * Sage) and a scripted Build Room conversation. The 24/7 runner on jnet1 was
 * merged in afterwards, so the first paint was always staged data and the
 * screen only became real after a poll. That is what "the frontend looks
 * staged" meant.
 *
 * Now the workspace is derived from `GET /runner-state` (the runner's own
 * `state.json`, read-only) and `GET /health` (the agent service). Nothing here
 * invents an agent, a message, a job or a number: every field comes from the
 * runner document. When the runner is unreachable the UI says so and shows
 * nothing rather than a demo cast.
 *
 * Pure: no fetch, no React, no DOM. `useWorkspace` owns the fetching.
 */

import type { Agent, AgentSkill, Conversation, Message, WorkspaceState } from '../types';
import type { RunnerAgentSummary, RunnerChannelMessage, RunnerStateSummary } from '../api/runnerState';
import { buildAgentActivity, type AgentActivity } from './liveStats';

/** The one channel the runner actually writes into. */
export const BUILD_ROOM_ID = 'conv-build-room';
export const BUILD_ROOM_NAME = 'Build Room';

/** Stable accent palette - index chosen by a hash of the agent id, never random. */
const ACCENTS = [
  '#7c9cff', '#5fd4a4', '#f0a4c8', '#f5c56b', '#a78bfa',
  '#4fd1c5', '#fb923c', '#f87171', '#60a5fa', '#c084fc',
];

const EMOJI = [
  '\ud83d\udef0\ufe0f', '\ud83d\udee0\ufe0f', '\ud83c\udfa8', '\ud83d\udcdd', '\ud83e\udde0', '\u26a1', '\ud83e\uddea', '\ud83d\udcca', '\ud83e\udd89', '\ud83d\udc19',
  '\ud83c\udf31', '\ud83d\udd2e', '\ud83e\udded', '\ud83c\udfaf', '\ud83d\udcac', '\ud83e\udde9', '\ud83d\ude80', '\ud83d\udd75\ufe0f', '\ud83d\udcda', '\u2699\ufe0f',
];

/** Deterministic small hash so an agent keeps the same tint across reloads. */
function hash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) | 0;
  return Math.abs(h);
}

/**
 * The runner's agents point at its own loopback endpoint
 * (`http://127.0.0.1:8897/chat`), which a browser on another device cannot
 * reach. Rewrite a loopback host to the host this UI was loaded from; any
 * other host is left exactly as the runner reported it.
 */
export function browserEndpointUrl(serverUrl: string): string {
  if (!serverUrl) return '';
  try {
    const u = new URL(serverUrl);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1') {
      u.hostname = window.location.hostname || '127.0.0.1';
    }
    return u.toString();
  } catch {
    return serverUrl;
  }
}

/**
 * One runner agent -> one UI Agent.
 *
 * `systemPrompt` and `skills` come from the runner's own state (the endpoint
 * carries them since the settings-drawer fix). An agent whose record has no
 * prompt reports an empty one - the drawer says so rather than inventing
 * instructions for a live agent.
 *
 * `status` is NOT a constant. It used to be hardcoded `'online'`, which made
 * the sidebar print "16 agents \u00b7 16 live" for a fleet where most agents had
 * not run in a day. It now comes from the runner's own run records via
 * `buildAgentActivity`: busy while a dispatch is open, online if it ran in the
 * last 24h, offline otherwise. With no activity map (a caller that has not
 * built one) the agent is `offline`, never a claimed `online`.
 */
export function agentFromRunner(
  s: RunnerAgentSummary,
  now: number,
  activity?: Map<string, AgentActivity>,
): Agent {
  const id = s.id;
  const h = hash(id);
  const act = activity?.get(id);
  return {
    id,
    name: s.name || id,
    emoji: EMOJI[h % EMOJI.length],
    accent: ACCENTS[h % ACCENTS.length],
    status: act ? act.status : 'offline',
    endpointUrl: browserEndpointUrl(s.endpointUrl ?? ''),
    model: s.model || '',
    systemPrompt: s.systemPrompt ?? '',
    skills: skillsFromRunner(s.skills),
    ...(s.role ? { role: s.role } : {}),
    ...(s.provider ? { provider: s.provider } : {}),
    createdAt: now,
  };
}

/**
 * Runner skill keys -> the UI's AgentSkill shape. The runner stores bare keys
 * (`react`, `research`); the UI wants a label and a level. The label is the
 * key with its dashes turned into spaces and its first letter capitalised -
 * derived, never invented - and the level is a flat 4 because the runner
 * records no depth. An empty or missing list stays empty.
 */
export function skillsFromRunner(keys: string[] | undefined): AgentSkill[] {
  if (!Array.isArray(keys)) return [];
  return keys
    .filter((k): k is string => typeof k === 'string' && k.trim() !== '')
    .map((key) => {
      const raw = key.split('.').pop() ?? key;
      const label = raw.replace(/[-_]/g, ' ');
      return {
        key,
        label: label.charAt(0).toUpperCase() + label.slice(1),
        level: 4,
      };
    });
}

/** One runner channel message -> one UI Message. */
export function messageFromRunner(m: RunnerChannelMessage): Message {
  return {
    id: m.id,
    conversationId: m.channelId || BUILD_ROOM_ID,
    authorType: 'agent',
    authorId: m.agentId || undefined,
    text: m.text,
    createdAt: m.ts,
    status: 'sent',
  };
}

/**
 * Build the whole workspace from one runner snapshot.
 *
 * - Agents: exactly the runner's roster (16 on jnet1 at the last check).
 * - Conversations: the Build Room, holding every live agent, plus nothing
 *   else. Direct chats are created on demand by `openDirectChat`, so the
 *   sidebar is not padded with 16 empty DMs.
 * - Messages: the runner's recorded channel messages, oldest first.
 *
 * Returns null when the snapshot carries no agents - an empty roster is not
 * a workspace, and rendering one would look like a broken app rather than an
 * unreachable runner.
 */
export function buildLiveWorkspace(runner: RunnerStateSummary, now: number): WorkspaceState | null {
  const activity = buildAgentActivity(runner, now);
  const agents = runner.agents
    .filter((a) => a && a.id)
    .map((a) => agentFromRunner(a, now, activity));
  if (agents.length === 0) return null;

  const messages: Record<string, Message[]> = { [BUILD_ROOM_ID]: [] };
  for (const m of runner.channelMessages) {
    const msg = messageFromRunner(m);
    const key = msg.conversationId;
    (messages[key] ??= []).push(msg);
  }
  for (const key of Object.keys(messages)) {
    messages[key].sort((a, b) => a.createdAt - b.createdAt);
  }

  const room: Conversation = {
    id: BUILD_ROOM_ID,
    kind: 'channel',
    name: BUILD_ROOM_NAME,
    agentIds: agents.map((a) => a.id),
    topic: 'Live runner room - every message here was recorded by the 24/7 runner',
    createdAt: now,
    session: {
      kind: 'room',
      status: 'active',
      retention: { mode: 'forever' },
      updatedAt: now,
    },
  };

  return {
    agents,
    conversations: [room],
    messages,
    filters: {},
    activeConversationId: BUILD_ROOM_ID,
  };
}

/**
 * True when a stored workspace is the old hand-written demo cast rather than
 * live data. Used once, on upgrade, to replace a browser's stale seed with
 * the live roster instead of leaving the fake agents on screen forever.
 *
 * The seed's four agents are the tell: they exist in `data/mock.ts` and can
 * never come from the runner (the runner's ids are all `agent-<role>`).
 */
const SEED_AGENT_IDS = ['agent-scout', 'agent-pixel', 'agent-sage'];

export function isSeedWorkspace(state: WorkspaceState): boolean {
  if (!state.agents || state.agents.length === 0) return true;
  return state.agents.some((a) => SEED_AGENT_IDS.includes(a.id));
}

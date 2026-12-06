/**
 * ============================================================================
 *  teamz API layer — the ONLY place that talks to your agents.
 * ============================================================================
 *
 *  Everything in the UI goes through the two functions at the bottom:
 *
 *    sendToAgent(agent, history, options)  -> Promise<string>
 *    pingAgent(agent)                      -> Promise<{ ok, latencyMs }>
 *
 *  Provider is chosen at runtime in Workspace & API settings:
 *
 *    pollinations (default) — real LLM replies from Pollinations.ai, see
 *                             `pollinations.ts`.
 *
 *    custom                 — POSTs to `agent.endpointUrl`, exactly as described in
 *                             README → "Connecting your own server".
 *
 *    mock                   — no network at all; canned replies, labelled.
 *
 *  To adapt this to your own server, you normally only need to edit
 *  `buildRequest()` and `parseReply()` (both clearly marked below). Nothing
 *  else in the app knows how your backend works.
 */

import type { Agent, Message } from '../types';
import { getSettings, type Provider } from './settings';
import {
  buildPollinationsRequest,
  callPollinations,
  hasKey,
  resolveModel,
} from './pollinations';
import { enabledToolNames } from '../lib/tools';
import {
  buildToolSystemPrompt,
  runToolLoop,
  MAX_TOOL_ITERATIONS,
  type LoopStep,
} from '../lib/toolLoop';

/**
 * Which transport replies. Chosen at runtime in Workspace & API settings
 * (persisted in localStorage); the build-time default is Pollinations.
 *
 *   pollinations — real LLM replies from Pollinations.ai (default)
 *   custom       — POST to each agent's own `endpointUrl` (old "live" mode)
 *   mock         — canned offline replies, clearly labelled as such
 */
export type ApiMode = Provider;

export function currentMode(): ApiMode {
  return getSettings().provider;
}

/** What a caller can send along with the message history. */
export interface SendOptions {
  /** Id of the conversation, so servers can keep per-channel memory. */
  conversationId: string;
  /** Name of the channel/direct chat (handy for logging server-side). */
  conversationName: string;
  /** Display names of the other agents in a channel — useful for routing. */
  otherAgents?: { id: string; name: string }[];
  /**
   * True when this agent was addressed with an `@mention` rather than
   * broadcasting to the whole room. Servers can use it to skip the
   * "should I answer?" deliberation entirely. Set for agents the user
   * mentioned directly and for agents another agent's reply mentioned.
   */
  directed?: boolean;
  /**
   * Name of the agent whose reply @-mentioned this one, when the mention
   * came from another agent rather than the user. Absent on user mentions
   * and broadcasts.
   */
  mentionedBy?: string;
  /** Abort a slow request (e.g. user switched conversations). */
  signal?: AbortSignal;
  /** `direct` or `channel` — shapes the system prompt. */
  conversationKind?: 'direct' | 'channel';
  /** Channel topic, if any. */
  topic?: string;
  /** Called with the full text so far while a reply streams in. */
  onDelta?: (fullText: string) => void;
}

/* ---------------------------------------------------------------------------
 * Wire format. This is the contract your server should implement — or you can
 * change it here and keep the UI untouched.
 * ------------------------------------------------------------------------- */

export interface AgentRequest {
  agent: {
    id: string;
    name: string;
    model: string;
    systemPrompt: string;
  };
  /** Oldest → newest, including the user's just-sent message. */
  messages: { role: 'user' | 'assistant'; content: string; authorName?: string }[];
  channel: {
    id: string;
    name: string;
    members: { id: string; name: string }[];
  };
  /** Present only on directed (@mention) messages. */
  directed?: boolean;
  /** Name of the agent whose reply @-mentioned this one, if any. */
  mentionedBy?: string;
}

/** Character budget kept for the message history sent to an agent. */
export const HISTORY_CHAR_BUDGET = 12000;

/**
 * Keep the most recent messages whose cumulative character count stays
 * within `HISTORY_CHAR_BUDGET`, always retaining at least the last turn.
 * Returns a new array (does not mutate input).
 */
export function windowHistory(history: Message[], budget: number = HISTORY_CHAR_BUDGET): Message[] {
  if (history.length === 0) return [];
  // Walk backwards, accumulating character cost until the budget is spent.
  const kept: Message[] = [];
  let used = 0;
  for (let i = history.length - 1; i >= 0; i--) {
    const cost = (history[i].text ?? '').length + 32;
    if (kept.length > 0 && used + cost > budget) break;
    kept.unshift(history[i]);
    used += cost;
  }
  if (kept.length === 0) kept.push(history[history.length - 1]);
  return kept;
}
/* ---------------------------------------------------------------------------
 * MARKER 1 — build the request body sent to your server.
 * ------------------------------------------------------------------------- */
export function buildRequest(
  agent: Agent,
  history: Message[],
  agentsById: Map<string, Agent>,
  options: SendOptions,
): AgentRequest {
  return {
    agent: {
      id: agent.id,
      name: agent.name,
      model: agent.model,
      systemPrompt: agent.systemPrompt,
    },
    messages: windowHistory(history).map((m) => ({
      role: m.authorType === 'user' ? 'user' : 'assistant',
      content: m.text,
      authorName:
        m.authorType === 'agent' && m.authorId
          ? agentsById.get(m.authorId)?.name
          : undefined,
    })),
    channel: {
      id: options.conversationId,
      name: options.conversationName,
      members: (options.otherAgents ?? []).map((a) => ({ id: a.id, name: a.name })),
    },
    ...(options.directed ? { directed: true } : {}),
    ...(options.mentionedBy ? { mentionedBy: options.mentionedBy } : {}),
  };
}

/* ---------------------------------------------------------------------------
 * MARKER 2 — pull the reply text out of whatever your server returns.
 *
 * The three shapes below cover most implementations. Add yours at the top.
 * ------------------------------------------------------------------------- */
export function parseReply(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  if (!payload || typeof payload !== 'object') {
    throw new Error('Agent returned an empty or non-JSON response');
  }
  const p = payload as Record<string, any>;

  // 1. { reply: "..." }  /  { text: "..." }  /  { message: "..." }
  for (const key of ['reply', 'text', 'message', 'content', 'output']) {
    if (typeof p[key] === 'string') return p[key];
  }
  // 2. OpenAI-compatible: { choices: [{ message: { content } }] }
  const choice = p.choices?.[0]?.message?.content;
  if (typeof choice === 'string') return choice;
  // 3. OpenAI streaming-ish single chunk: { delta: { content } }
  if (typeof p.delta?.content === 'string') return p.delta.content;
  // 4. Anthropic-compatible: { content: [{ type: "text", text }] }
  if (Array.isArray(p.content)) {
    const textBlock = p.content.find((b: any) => typeof b?.text === 'string');
    if (textBlock) return textBlock.text;
  }

  console.warn('[teamz] parseReply: could not extract reply from payload', payload);
  throw new Error('The agent replied, but the response did not contain readable text.');
}

/* ---------------------------------------------------------------------------
 * Live transport
 * ------------------------------------------------------------------------- */
async function callLive(
  agent: Agent,
  request: AgentRequest,
  options: SendOptions,
): Promise<string> {
  const endpoint = agent.endpointUrl?.trim();
  if (!endpoint) {
    throw new Error(`${agent.name} has no endpoint URL. Open its settings and add one.`);
  }

  const TIMEOUT_MS = 20000;
  const MAX_ATTEMPTS = 3;

  // Combine caller signal with an internal timeout.
  const makeSignal = (timeoutMs: number) => {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(new DOMException('Timed out', 'AbortError')), timeoutMs);
    if (options.signal) {
      if (options.signal.aborted) ctrl.abort(options.signal.reason);
      options.signal.addEventListener('abort', () => ctrl.abort(options.signal!.reason), { once: true });
    }
    return { signal: ctrl.signal, clear: () => clearTimeout(timer) };
  };

  let lastError: Error | null = null;
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const { signal, clear } = makeSignal(TIMEOUT_MS);
    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        signal,
      });
      clear();

      if (!res.ok) {
        const detail = await res.text().catch(() => '');
        const err = new Error(
          `${agent.name} replied ${res.status} ${res.statusText}${detail ? ` — ${detail.slice(0, 240)}` : ''}`,
        );
        // Retry only on server-side / transient failures.
        if (res.status >= 500 && res.status < 600 && attempt < MAX_ATTEMPTS) {
          lastError = err;
          await new Promise((r) => setTimeout(r, 300 * attempt + Math.random() * 200));
          continue;
        }
        throw err;
      }

      const contentType = res.headers.get('content-type') ?? '';
      if (contentType.includes('application/json')) {
        return parseReply(await res.json());
      }
      // Fall back to plain text bodies.
      return (await res.text()).trim() || '…';
    } catch (err) {
      clear();
      if (err instanceof DOMException && err.name === 'AbortError') {
        // Distinguish caller-abort from timeout: if caller signal aborted, propagate.
        if (options.signal?.aborted) throw err;
        lastError = new Error(`${agent.name} did not respond within ${TIMEOUT_MS / 1000}s.`);
      } else {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
      if (attempt < MAX_ATTEMPTS) {
        await new Promise((r) => setTimeout(r, 300 * attempt + Math.random() * 200));
        continue;
      }
    }
  }
  throw lastError ?? new Error(`${agent.name} request failed.`);
}

/* ---------------------------------------------------------------------------
 * Mock transport — deterministic-ish persona replies, no network.
 * ------------------------------------------------------------------------- */
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const MOCK_REPLIES: Record<string, string[]> = {
  Scout: [
    'Pulled three sources on that. The short version: the claim holds, but only for the narrower case — two of the three papers scope it to single-agent loops.\n\nWant the contradiction written up, or just the cite list?',
    'Best primary source I found is the project’s own design doc, not the blog posts summarising it. Blog posts disagree with each other; the doc doesn’t.',
    'Searched, filtered, and ranked by recency. Nothing on this after the 2025 rewrite — assume the older material is stale.',
  ],
  Atlas: [
    'Cleanest change here is a single module boundary: keep the transport in `api/`, keep components dumb, and let the store own the merge. Anything else and you end up threading callbacks through three layers.\n\n```ts\nexport async function sendToAgent(a: Agent, history: Message[]) {\n  const req = buildRequest(a, history);\n  const res = await fetch(a.endpointUrl, {\n    method: "POST",\n    headers: { "content-type": "application/json" },\n    body: JSON.stringify(req),\n  });\n  return parseReply(await res.json());\n}\n```\n\nTrade-off: you lose streaming for now. Fine at this size.',
    'Two bugs are likely here and both are boring: an effect that re-runs on every render because a dependency is an array literal, and a message list keyed by index. Neither shows up until you have real latency.',
  ],
  Pixel: [
    'Spacing is the whole trick. Use one scale — 4 / 8 / 12 / 16 / 24 — and never hand-pick a value between steps. The app will instantly look like a product instead of a prototype.',
    'Your bubbles are too round and too tall. `18px` radius, `14px / 20px` padding for one-liners, and let multi-line bubbles drop to `10px` on the outer corner. It reads as chat instead of as cards.',
    'Add the empty state before the happy path. A channel with no members is the most common first-run screen and right now it’s just… blank.',
  ],
  Sage: [
    'Tightened it. Cut 30% of the words, kept every claim:\n\n> A workspace for agents you host yourself. Sidebar for the roster, one pane for the thread, settings inline. Runs with mock data on first launch; point it at your servers when you’re ready.',
    'One idea per paragraph and lead with the verb. “Configure the endpoint” beats “The endpoint can be configured”.',
  ],
  _default: [
    'Got it — working through that now. I’ll come back with the short version plus the one decision you need to make.',
    'Noted. Here’s my read: the hard part isn’t the happy path, it’s what happens when an agent times out mid-channel. Want me to handle that case first?',
    'Read, considered, and I disagree with one assumption — but it’s fixable. Say the word and I’ll spell it out.',
  ],
};

const pick = <T,>(arr: T[]): T => arr[Math.floor(Math.random() * arr.length)];

async function callMock(agent: Agent, options: SendOptions): Promise<string> {
  // Simulate realistic latency; offline agents take noticeably longer.
  await sleep(500 + Math.random() * 900 + (agent.status === 'offline' ? 900 : 0));
  if (options.signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const pool = MOCK_REPLIES[agent.name] ?? MOCK_REPLIES._default;
  let reply = pick(pool);

  // Agents created from a template answer in-character: they name the skills
  // they are applying, which are derived from the template, never random.
  const topSkills = (agent.skills ?? [])
    .slice()
    .sort((a, b) => b.level - a.level)
    .slice(0, 2)
    .map((s) => s.label);

  if (agent.origin && topSkills.length > 0) {
    reply = `Coming at this as ${agent.origin.role.toLowerCase()} \u2014 ${topSkills.join(
      ' and ',
    )}.\n\n${reply}`;
  }

  if (options.directed) {
    reply = `Thanks for the direct ask.\n\n${reply}`;
  }

  if (agent.status === 'offline') {
    return `\u26a0\ufe0f _${agent.name} looks offline in this mock run \u2014 a real endpoint would fail here._\n\n${reply}`;
  }
  return reply;
}

/* ---------------------------------------------------------------------------
 * Tool-using replies — strict-JSON action contract, no provider
 * function-calling needed. See `src/lib/toolLoop.ts` for the loop.
 *
 * Each iteration rebuilds the request from the chat history plus the loop
 * transcript so far (the model's earlier JSON actions as `assistant`
 * turns, tool observations as `user` turns), with the system prompt
 * swapped for the tool prompt. Tool turns are non-streaming: the model
 * must return a complete JSON action before anything is executed.
 * Tool use is visible while it happens: every tool step is pushed through
 * `onDelta` as a transient "running …" status, so the reply bubble shows
 * the work instead of sitting blank.
 * ------------------------------------------------------------------------- */

/** Rebuild the loop transcript as Message objects the transports accept. */
function loopHistory(base: Message[], priorActions: string[], observations: string[]): Message[] {
  const out = [...base];
  for (let i = 0; i < priorActions.length; i++) {
    out.push({
      id: `tool-action-${i}`,
      conversationId: base[0]?.conversationId ?? 'tool-loop',
      authorType: 'agent',
      text: priorActions[i],
      createdAt: Date.now(),
      status: 'sent',
    });
    if (i < observations.length) {
      out.push({
        id: `tool-obs-${i}`,
        conversationId: base[0]?.conversationId ?? 'tool-loop',
        authorType: 'user',
        text: observations[i],
        createdAt: Date.now(),
        status: 'sent',
      });
    }
  }
  return out;
}

async function sendWithTools(
  agent: Agent,
  history: Message[],
  agentsById: Map<string, Agent>,
  options: SendOptions,
  toolNames: string[],
): Promise<string> {
  const settings = getSettings();
  const systemPrompt = buildToolSystemPrompt(agent, toolNames, MAX_TOOL_ITERATIONS);
  const ctx = {
    conversationKind: options.conversationKind ?? (options.otherAgents?.length ? 'channel' : 'direct'),
    conversationName: options.conversationName,
    topic: options.topic,
    otherAgents: options.otherAgents,
    directed: options.directed,
  };

  const propose = async (observations: string[], priorActions: string[]): Promise<string> => {
    const loopMessages = loopHistory(history, priorActions, observations);
    if (settings.provider === 'custom') {
      const toolAgent = { ...agent, systemPrompt };
      return callLive(agent, buildRequest(toolAgent, loopMessages, agentsById, options), {
        ...options,
        signal: options.signal,
      });
    }
    // Pollinations (default): same request builder, tool system prompt
    // swapped in, non-streaming so each turn returns one complete action.
    const request = buildPollinationsRequest(agent, loopMessages, agentsById, ctx, {
      ...settings,
      stream: false,
    });
    request.body.messages[0] = { role: 'system', content: systemPrompt };
    return callPollinations(request, { signal: options.signal });
  };

  const onStep = (step: LoopStep) => {
    if (step.action === 'tool') {
      options.onDelta?.(`\u{1F527} Running ${step.tool}…`);
    }
  };

  const result = await runToolLoop(propose, {
    maxIterations: MAX_TOOL_ITERATIONS,
    onStep,
    signal: options.signal,
  });
  options.onDelta?.(result.text);
  return result.text;
}

/* ---------------------------------------------------------------------------
 * Public API used by the UI
 * ------------------------------------------------------------------------- */

export async function sendToAgent(
  agent: Agent,
  history: Message[],
  agentsById: Map<string, Agent>,
  options: SendOptions,
): Promise<string> {
  const settings = getSettings();
  // Agents with tools enabled take the tool loop on the two transports
  // that return real model text. Mock mode and tool-less agents are
  // untouched: the strict-JSON contract never fires for them.
  const toolNames = enabledToolNames(agent.enabledTools);
  if (toolNames.length > 0 && (settings.provider === 'pollinations' || settings.provider === 'custom')) {
    return sendWithTools(agent, history, agentsById, options, toolNames);
  }
  if (settings.provider === 'pollinations') {
    const request = buildPollinationsRequest(
      agent,
      history,
      agentsById,
      {
        conversationKind: options.conversationKind ?? (options.otherAgents?.length ? 'channel' : 'direct'),
        conversationName: options.conversationName,
        topic: options.topic,
        otherAgents: options.otherAgents,
        directed: options.directed,
        mentionedByAgent: options.mentionedBy,
      },
      settings,
    );
    return callPollinations(request, { signal: options.signal, onDelta: options.onDelta });
  }
  if (settings.provider === 'custom') {
    return callLive(agent, buildRequest(agent, history, agentsById, options), options);
  }
  return `_[mock reply — switch to Pollinations in Workspace & API for real answers]_\n\n${await callMock(agent, options)}`;
}

/** Lightweight reachability check used by the settings panel's "Test" button. */
export async function pingAgent(agent: Agent): Promise<{ ok: boolean; latencyMs: number; message: string }> {
  const started = performance.now();
  const settings = getSettings();
  if (settings.provider === 'pollinations') {
    try {
      const request = buildPollinationsRequest(
        agent,
        [{ id: 'ping', conversationId: 'ping', authorType: 'user', text: 'Reply with the single word: pong', createdAt: Date.now(), status: 'sent' }],
        new Map(),
        { conversationKind: 'direct', conversationName: 'ping' },
        { ...settings, stream: false },
      );
      const reply = await callPollinations(request);
      return {
        ok: true,
        latencyMs: Math.round(performance.now() - started),
        message: `Pollinations ${hasKey(settings) ? '(API key)' : '(anonymous)'} · ${resolveModel(settings)} replied “${reply.trim().slice(0, 40)}”`,
      };
    } catch (err) {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        message: err instanceof Error ? err.message : 'Request failed',
      };
    }
  }
  if (settings.provider === 'mock') {
    await sleep(320);
    return {
      ok: agent.status !== 'offline',
      latencyMs: Math.round(performance.now() - started),
      message:
        agent.status === 'offline'
          ? 'Mock mode: this agent is marked offline.'
          : 'Mock mode — always reachable. Switch provider in Workspace & API to test a real endpoint.',
    };
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(agent.endpointUrl, { method: 'GET', signal: controller.signal });
    clearTimeout(timer);
    return {
      ok: res.ok,
      latencyMs: Math.round(performance.now() - started),
      message: res.ok ? `Reachable (${res.status})` : `Responded ${res.status}`,
    };
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return {
        ok: false,
        latencyMs: Math.round(performance.now() - started),
        message: 'Timed out after 8s.',
      };
    }
    const msg = err instanceof Error ? err.message : 'Request failed';
    const isNetwork =
      err instanceof TypeError || /failed to fetch/i.test(msg) || /networkerror/i.test(msg);
    return {
      ok: false,
      latencyMs: Math.round(performance.now() - started),
      message: isNetwork
        ? 'Could not reach the endpoint (network error or CORS). Check the URL and CORS headers.'
        : msg,
    };
  }
}

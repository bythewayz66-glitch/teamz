import { describe, expect, it } from 'vitest';
import {
  BUILD_ROOM_ID,
  agentFromRunner,
  buildLiveWorkspace,
  isSeedWorkspace,
  messageFromRunner,
} from './liveWorkspace';
import type { RunnerStateSummary } from '../api/runnerState';
import { seedState } from '../data/mock';

const NOW = 1_800_000_000_000;

function snapshot(over: Partial<RunnerStateSummary> = {}): RunnerStateSummary {
  return {
    ok: true,
    jobs: [],
    triggers: [],
    cronJobs: [],
    approvals: [],
    agents: [
      { id: 'agent-qa-tester', name: 'QA Tester', model: 'deepseek-ai/DeepSeek-V4-Flash-0731', provider: 'deepinfra', endpointUrl: 'http://127.0.0.1:8897/chat' },
      { id: 'agent-atlas', name: 'Atlas', model: 'qwen2.5-coder:32b', provider: 'deepinfra', endpointUrl: 'http://127.0.0.1:8897/chat' },
    ],
    channelMessages: [
      { id: 'msg-b', channelId: BUILD_ROOM_ID, agentId: 'agent-atlas', agentName: 'Atlas', kind: 'cron', text: 'second', ts: NOW - 1000 },
      { id: 'msg-a', channelId: BUILD_ROOM_ID, agentId: 'agent-qa-tester', agentName: 'QA Tester', kind: 'supervisor', text: 'first', ts: NOW - 5000 },
    ],
    fetchedAt: NOW,
    ...over,
  };
}

describe('buildLiveWorkspace', () => {
  it('builds the roster from the runner, not from the demo seed', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    expect(ws.agents.map((a) => a.id)).toEqual(['agent-qa-tester', 'agent-atlas']);
    // None of the hand-written demo agents survive.
    expect(ws.agents.some((a) => a.id === 'agent-scout')).toBe(false);
    expect(ws.agents.some((a) => a.id === 'agent-pixel')).toBe(false);
  });

  it('carries the runner provider through to the agent', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    expect(ws.agents[0].provider).toBe('deepinfra');
  });

  it('never invents a system prompt for a live agent', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    for (const a of ws.agents) expect(a.systemPrompt).toBe('');
  });

  it('creates exactly one conversation — the Build Room — holding every agent', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    expect(ws.conversations).toHaveLength(1);
    const room = ws.conversations[0];
    expect(room.id).toBe(BUILD_ROOM_ID);
    expect(room.kind).toBe('channel');
    expect(room.agentIds).toEqual(['agent-qa-tester', 'agent-atlas']);
    expect(ws.activeConversationId).toBe(BUILD_ROOM_ID);
  });

  it('orders recorded messages oldest first', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    expect(ws.messages[BUILD_ROOM_ID].map((m) => m.id)).toEqual(['msg-a', 'msg-b']);
  });

  it('returns null for an empty roster rather than an empty-looking app', () => {
    expect(buildLiveWorkspace(snapshot({ agents: [] }), NOW)).toBeNull();
  });

  it('is deterministic: the same agent keeps the same tint across builds', () => {
    const a = buildLiveWorkspace(snapshot(), NOW)!.agents[0];
    const b = buildLiveWorkspace(snapshot(), NOW + 60_000)!.agents[0];
    expect(a.accent).toBe(b.accent);
    expect(a.emoji).toBe(b.emoji);
  });
});

describe('agentFromRunner', () => {
  it('rewrites a loopback endpoint to the host the UI was loaded from', () => {
    // The module reads `window.location.hostname`; this suite runs in the
    // node environment, so provide the one field it needs.
    const realWindow = (globalThis as Record<string, unknown>).window;
    (globalThis as Record<string, unknown>).window = { location: { hostname: 'teamz.mem20.com' } };
    try {
      const agent = agentFromRunner(
        { id: 'agent-x', name: 'X', model: 'm', endpointUrl: 'http://127.0.0.1:8897/chat' },
        NOW,
      );
      expect(agent.endpointUrl).toBe('http://teamz.mem20.com:8897/chat');
    } finally {
      (globalThis as Record<string, unknown>).window = realWindow;
    }
  });

  it('leaves a non-loopback endpoint exactly as reported', () => {
    const agent = agentFromRunner(
      { id: 'agent-y', name: 'Y', model: 'm', endpointUrl: 'https://agents.example.com/chat' },
      NOW,
    );
    expect(agent.endpointUrl).toBe('https://agents.example.com/chat');
  });
});

describe('messageFromRunner', () => {
  it('maps a runner message to a sent agent message', () => {
    const m = messageFromRunner({
      id: 'msg-1',
      channelId: BUILD_ROOM_ID,
      agentId: 'agent-atlas',
      agentName: 'Atlas',
      kind: 'cron',
      text: 'hello',
      ts: NOW,
    });
    expect(m).toMatchObject({
      id: 'msg-1',
      conversationId: BUILD_ROOM_ID,
      authorType: 'agent',
      authorId: 'agent-atlas',
      text: 'hello',
      createdAt: NOW,
      status: 'sent',
    });
  });
});

describe('isSeedWorkspace', () => {
  it('recognises the old hand-written demo cast', () => {
    expect(isSeedWorkspace(seedState)).toBe(true);
  });

  it('treats a live roster as live', () => {
    const ws = buildLiveWorkspace(snapshot(), NOW)!;
    expect(isSeedWorkspace(ws)).toBe(false);
  });

  it('treats an empty workspace as needing a rebuild', () => {
    expect(isSeedWorkspace({ agents: [], conversations: [], messages: {}, filters: {}, activeConversationId: null })).toBe(true);
  });
});

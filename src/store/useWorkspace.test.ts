import { describe, expect, it } from 'vitest';
import { mergeRunnerAgents } from './useWorkspace';
import { seedState } from '../data/mock';
import type { RunnerAgentSummary } from '../api/runnerState';

// The Build Room must hold the whole live fleet, not just the 35 seed
// agents. Jesse found the Orchestrator assigning work there that nobody
// could see, and had to join all 106 agents by hand (Nov 28, 2026).
describe('mergeRunnerAgents — Build Room holds the whole live fleet', () => {
  it('adds runner agents that are missing from the Build Room', () => {
    const prev = structuredClone(seedState);
    const room = prev.conversations.find((c) => c.id === 'conv-build-room');
    expect(room).toBeDefined();
    const before = room!.agentIds.length;
    expect(before).toBeLessThan(106);

    // One agent already in the room (Atlas, a seed agent) and two that are
    // only in the runner state (a product agent + a new one). endpointUrl
    // is given so the merge never reads window.location (node test env).
    const serverAgents: RunnerAgentSummary[] = [
      { id: 'agent-atlas', name: 'Atlas', model: 'deepseek-ai/DeepSeek-V4-Flash-0731', endpointUrl: 'http://127.0.0.1:8897/chat' },
      { id: 'agent-feedback-analyst', name: 'Feedback Analyst', model: 'deepseek-ai/DeepSeek-V4-Flash-0731', endpointUrl: 'http://127.0.0.1:8897/chat' },
      { id: 'agent-data-quality-engineer', name: 'Data Quality Engineer', model: 'deepseek-ai/DeepSeek-V4-Flash-0731', endpointUrl: 'http://127.0.0.1:8897/chat' },
    ];
    const next = mergeRunnerAgents(prev, serverAgents);
    const nextRoom = next.conversations.find((c) => c.id === 'conv-build-room');
    expect(nextRoom).toBeDefined();
    expect(nextRoom!.agentIds).toContain('agent-feedback-analyst');
    expect(nextRoom!.agentIds).toContain('agent-data-quality-engineer');
    expect(nextRoom!.agentIds.length).toBe(before + 2);
    // The new agents are also in the agent list.
    expect(next.agents.map((a) => a.id)).toContain('agent-feedback-analyst');
    expect(next.agents.map((a) => a.id)).toContain('agent-data-quality-engineer');
  });

  it('does not duplicate agents already in the room', () => {
    const prev = structuredClone(seedState);
    const room = prev.conversations.find((c) => c.id === 'conv-build-room')!;
    const serverAgents: RunnerAgentSummary[] = room.agentIds.slice(0, 3).map((id) => ({
      id,
      name: id,
      model: 'deepseek-ai/DeepSeek-V4-Flash-0731',
      endpointUrl: 'http://127.0.0.1:8897/chat',
    }));
    const next = mergeRunnerAgents(prev, serverAgents);
    const nextRoom = next.conversations.find((c) => c.id === 'conv-build-room')!;
    expect(nextRoom.agentIds.length).toBe(room.agentIds.length);
    expect(new Set(nextRoom.agentIds).size).toBe(nextRoom.agentIds.length);
  });
});

// The sidebar's "N agents · N working · N active 24h" line reads agent.status.
// Before this, mergeRunnerAgents never touched status, so the counts froze at
// whatever the first load produced and a newly-seen agent read `offline`
// until a reload. These pin the activity map through the merge.
describe('mergeRunnerAgents — status comes from the runner activity map', () => {
  const act = (id: string, status: 'busy' | 'online' | 'offline') => ({
    agentId: id,
    status,
    inFlight: status === 'busy' ? 1 : 0,
    lastRunAt: status === 'offline' ? null : 1_000,
    runs24h: status === 'offline' ? 0 : 1,
    ok24h: status === 'offline' ? 0 : 1,
    failed24h: 0,
  });

  it('overwrites a stale status with the runner\'s reading', () => {
    const prev = structuredClone(seedState);
    // Seed: scout online, pixel busy, sage offline.
    const activity = new Map([
      ['agent-scout', act('agent-scout', 'busy')],
      ['agent-pixel', act('agent-pixel', 'offline')],
      ['agent-sage', act('agent-sage', 'online')],
    ]);
    const serverAgents: RunnerAgentSummary[] = [
      { id: 'agent-scout', name: 'Scout', endpointUrl: 'http://127.0.0.1:8897/chat' },
      { id: 'agent-pixel', name: 'Pixel', endpointUrl: 'http://127.0.0.1:8897/chat' },
      { id: 'agent-sage', name: 'Sage', endpointUrl: 'http://127.0.0.1:8897/chat' },
    ];
    const next = mergeRunnerAgents(prev, serverAgents, activity);
    const byId = new Map(next.agents.map((a) => [a.id, a]));
    expect(byId.get('agent-scout')!.status).toBe('busy');
    expect(byId.get('agent-pixel')!.status).toBe('offline');
    expect(byId.get('agent-sage')!.status).toBe('online');
  });

  it('gives a newly-seen agent its real status, not a default', () => {
    const prev = structuredClone(seedState);
    const activity = new Map([['agent-newcomer', act('agent-newcomer', 'busy')]]);
    const next = mergeRunnerAgents(
      prev,
      [{ id: 'agent-newcomer', name: 'Newcomer', endpointUrl: 'http://127.0.0.1:8897/chat' }],
      activity,
    );
    expect(next.agents.find((a) => a.id === 'agent-newcomer')!.status).toBe('busy');
  });

  it('leaves status alone when no activity map is supplied', () => {
    const prev = structuredClone(seedState);
    const before = prev.agents.find((a) => a.id === 'agent-scout')!.status;
    const next = mergeRunnerAgents(prev, [
      { id: 'agent-scout', name: 'Scout', endpointUrl: 'http://127.0.0.1:8897/chat' },
    ]);
    expect(next.agents.find((a) => a.id === 'agent-scout')!.status).toBe(before);
  });
});

import { describe, expect, it } from 'vitest';
import { allocateSlots, SLOTS, type SlotDemand } from './dispatchSlots';

const d = (over: Partial<SlotDemand> = {}): SlotDemand => ({ agentId: 'agent-a', due: 1, running: 0, ...over });

describe('allocateSlots', () => {
  it('gives a single agent its due work up to the per-agent max', () => {
    const plan = allocateSlots({ freeSlots: 5, demands: [d({ due: 5 })] });
    expect(plan.allocations[0].granted).toBe(SLOTS.perAgentMax);
  });

  it('serves a starved agent before a busy one', () => {
    const plan = allocateSlots({
      freeSlots: 1,
      demands: [d({ agentId: 'busy', running: 2, due: 3 }), d({ agentId: 'starved', running: 0, due: 1 })],
    });
    expect(plan.allocations.find((x) => x.agentId === 'starved')!.granted).toBe(1);
  });

  it('does not grant to an agent already at its max', () => {
    const plan = allocateSlots({ freeSlots: 3, demands: [d({ running: SLOTS.perAgentMax, due: 2 })] });
    expect(plan.allocations[0].granted).toBe(0);
  });

  it('uses the second pass so slots are not wasted across agents', () => {
    const plan = allocateSlots({
      freeSlots: 4,
      demands: [d({ agentId: 'a', due: 4 }), d({ agentId: 'b', due: 4 })],
    });
    expect(plan.allocations.reduce((s, x) => s + x.granted, 0)).toBe(4);
    expect(plan.unfilled).toBe(0);
  });

  it('keeps the per-agent cap hard even when slots are free', () => {
    const plan = allocateSlots({ freeSlots: 5, demands: [d({ due: 5 })] });
    expect(plan.allocations[0].granted).toBe(SLOTS.perAgentMax);
    expect(plan.unfilled).toBe(5 - SLOTS.perAgentMax);
  });

  it('reports slots it could not fill', () => {
    const plan = allocateSlots({ freeSlots: 5, demands: [d({ due: 1 })] });
    expect(plan.unfilled).toBe(4);
    expect(plan.reason).toContain('no due work');
  });

  it('never grants more than the due count', () => {
    const plan = allocateSlots({ freeSlots: 10, demands: [d({ due: 1 })] });
    expect(plan.allocations[0].granted).toBe(1);
  });

  it('handles no demands', () => {
    const plan = allocateSlots({ freeSlots: 3, demands: [] });
    expect(plan.allocations).toEqual([]);
    expect(plan.unfilled).toBe(3);
  });

  it('rejects a negative slot count', () => {
    expect(() => allocateSlots({ freeSlots: -1, demands: [] })).toThrow();
  });
});

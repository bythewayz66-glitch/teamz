/**
 * Dispatch slot fairness — one agent cannot take every slot.
 *
 * Gap. `scripts/runner-lib.ts` `assessDispatchSlots` counts free slots, and
 * `pickJobsToStart` fills them in order. Nothing stops one agent from owning
 * every due job, so a single fast agent can occupy all slots while a slow one
 * never gets a turn — and the slow one's jobs age out. The fleet has a
 * concurrency limit but no per-agent share of it.
 *
 * This module allocates the free slots across agents so no agent takes more
 * than its share, and reports the slots it could not fill rather than leaving
 * them silently idle.
 */

export interface SlotDemand {
  agentId: string;
  /** Due jobs this agent could run right now. */
  due: number;
  /** Jobs of this agent already running. */
  running: number;
}

export interface SlotAllocation {
  agentId: string;
  granted: number;
  reason: string;
}

export interface SlotPlan {
  allocations: SlotAllocation[];
  /** Slots left over after every agent got its share. */
  unfilled: number;
  reason: string;
}

export const SLOTS = {
  /** No agent may hold more than this many concurrent runs. */
  perAgentMax: 2,
} as const;

/**
 * Allocate `freeSlots` across `demands`. Each agent first gets up to its
 * per-agent maximum, in order of how many jobs it already has running (least
 * first, so a starved agent is served before a busy one). A second pass hands
 * out anything left, so slots are not wasted when only one agent has work.
 */
export function allocateSlots(input: {
  freeSlots: number;
  demands: SlotDemand[];
  perAgentMax?: number;
}): SlotPlan {
  const perAgentMax = input.perAgentMax ?? SLOTS.perAgentMax;
  if (!Number.isInteger(input.freeSlots) || input.freeSlots < 0) throw new Error('freeSlots must be a non-negative integer');
  if (!Number.isInteger(perAgentMax) || perAgentMax < 1) throw new Error('perAgentMax must be a positive integer');

  let left = input.freeSlots;
  const granted = new Map<string, number>();
  const ordered = [...input.demands].sort((a, b) => a.running - b.running || a.agentId.localeCompare(b.agentId));

  for (const d of ordered) {
    if (left <= 0) break;
    const room = Math.max(0, perAgentMax - d.running);
    const take = Math.min(room, d.due, left);
    if (take > 0) {
      granted.set(d.agentId, take);
      left -= take;
    }
  }
  // Second pass: anything still free goes to agents that still have due work,
  // but the per-agent maximum is a hard cap — the second pass must not defeat
  // it, or one agent takes the whole fleet's concurrency.
  for (const d of ordered) {
    if (left <= 0) break;
    const already = granted.get(d.agentId) ?? 0;
    const room = Math.max(0, perAgentMax - d.running - already);
    const remainingDue = d.due - already;
    if (remainingDue <= 0 || room <= 0) continue;
    const take = Math.min(remainingDue, room, left);
    granted.set(d.agentId, already + take);
    left -= take;
  }

  const allocations: SlotAllocation[] = ordered.map((d) => {
    const g = granted.get(d.agentId) ?? 0;
    return {
      agentId: d.agentId,
      granted: g,
      reason:
        g === 0
          ? d.due === 0
            ? 'No due work.'
            : `No slot: ${d.running} already running and ${left} free.`
          : `${g} of ${d.due} due job${d.due === 1 ? '' : 's'} granted.`,
    };
  });

  return {
    allocations,
    unfilled: left,
    reason:
      left > 0
        ? `${input.freeSlots - left} of ${input.freeSlots} slots filled; ${left} left with no due work to take them.`
        : `All ${input.freeSlots} slots filled.`,
  };
}

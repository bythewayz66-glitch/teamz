/**
 * Senior agents — the high-rank set that may attend meetings.
 *
 * Pinned from the real code and the live runner state (Dec 2, 2026):
 *   - Teamz repo at 55419d3.
 *   - Live state /var/lib/teamz-runner/state.json on jnet1: 107 agents,
 *     163 jobs. Runner agents carry NO role or seniority field — their
 *     keys are endpointUrl, id, memoryMethod, model, name, permissions,
 *     provider, skills, systemPrompt. Rank is therefore DERIVED, never
 *     read off a stored field.
 *
 * Three independent derivations agree on the same small set:
 *
 *  1. Hardcoded loop roles. The Orchestrator and the Reviewer are not
 *     ordinary agents: scripts/runner-lib.ts hardcodes their ids
 *     ('agent-orchestrator', 'agent-reviewer') at every dispatch site,
 *     src/lib/governance.ts makes the Reviewer the SOLE approver of
 *     every gated stage (release / advertise / sell, spending,
 *     publishing, destructive), and src/lib/agentHome.ts identifies
 *     the Reviewer by id alone. They are roles the code addresses by
 *     id, not ranks an agent earns.
 *
 *  2. Seniority from the name. src/data/templates/seniority.ts derives
 *     seniorityOf(name) from a name prefix (Senior/Lead/Principal/
 *     Staff/Head of/Director/Chief/VP …). Applied to the 107 live
 *     names, exactly ONE agent is above mid: Senior Project Manager
 *     (senior). There is no live Lead or Principal, and no live "Head
 *     of …" / "Chief …" / "Director …". ("CEO Assistant" does not
 *     match — the prefix list has "chief ", not "CEO".)
 *
 *  3. Privilege from the permission set. Two permissions exist nowhere
 *     else in the fleet: `reassign_agent` and `add_provider`, held only
 *     by the Orchestrator and the Keymaster. `stage_patch` + `shell`
 *     (the power to change code and run commands) is held by 49 of
 *     107 — too broad to mean senior on its own, so it is not used as
 *     a seniority signal here.
 *
 * The functional leads round out the set: Triage (triage 5,
 * orchestration 4 — the gate the Orchestrator triages through), the
 * CEO Assistant (project-mgmt 5, orchestration 4, stage_patch+shell),
 * and the Z Corps Orchestrator (its own orchestrator role for the
 * Z Corps line; DREAM_ENROLLABLE in src/lib/dream.ts alongside the
 * Orchestrator and Reviewer).
 *
 * The pinned set is therefore 7 of 107:
 *   agent-orchestrator, agent-reviewer, agent-senior-project-manager,
 *   agent-triage, agent-keymaster, agent-ceo-assistant,
 *   agent-zcorps-orchestrator.
 *
 * `isSeniorAgent` recomputes the call from a live agent record, so a
 * future fleet change (a new Senior/Lead name, a new holder of the
 * privileged permissions) is picked up without editing this file; the
 * pinned ids are the explicit backstop for the functional roles, whose
 * seniority is a job in the loop rather than a name prefix.
 */

import { seniorityOf } from '../data/templates/seniority';

/** The Orchestrator — the loop's lead, addressed by id in runner-lib. */
export const ORCHESTRATOR_AGENT_ID = 'agent-orchestrator';

/** The Reviewer — sole approver of every gated stage (governance.ts). */
export const REVIEWER_AGENT_ID = 'agent-reviewer';

/** Loop roles, hardcoded by id in scripts/runner-lib.ts. */
export const LOOP_ROLE_AGENT_IDS: readonly string[] = [
  ORCHESTRATOR_AGENT_ID,
  REVIEWER_AGENT_ID,
];

/**
 * Functional seniors: senior by the job they do in the loop, not by a
 * name prefix. Each entry says why — the reason is part of the pin.
 */
export const FUNCTIONAL_SENIOR_AGENTS: readonly {
  id: string;
  reason: string;
}[] = [
  {
    id: 'agent-senior-project-manager',
    reason: 'only live agent with a senior name prefix (seniorityOf = senior)',
  },
  {
    id: 'agent-triage',
    reason: 'triage gate: triage skill 5, orchestration 4; triages what the Orchestrator assigns',
  },
  {
    id: 'agent-keymaster',
    reason: 'holds the fleet-privileged permissions reassign_agent + add_provider (only the Orchestrator shares them)',
  },
  {
    id: 'agent-ceo-assistant',
    reason: 'project-mgmt 5, orchestration 4, stage_patch + shell — the founder-facing lead',
  },
  {
    id: 'agent-zcorps-orchestrator',
    reason: 'orchestrator for the Z Corps line; DREAM_ENROLLABLE alongside the Orchestrator and Reviewer',
  },
];

/** The pinned high-rank set: loop roles + functional seniors. */
export const SENIOR_AGENT_IDS: readonly string[] = [
  ...LOOP_ROLE_AGENT_IDS,
  ...FUNCTIONAL_SENIOR_AGENTS.map((a) => a.id),
];

/**
 * Permissions held by no more than two agents in the live fleet, and
 * only by the loop's most privileged roles. A holder is senior by
 * privilege even if its name carries no senior prefix.
 */
export const PRIVILEGED_PERMISSIONS: readonly string[] = [
  'reassign_agent',
  'add_provider',
];

/**
 * The default agent a meeting brief goes to when Jesse names no one:
 * the Senior Project Manager — the only seniority-derived senior in
 * the live fleet, with no runner-side dispatch gate of its own. (The
 * Orchestrator's runner dispatches pass through the prompt-optimizer
 * → Reviewer gate in runner-lib; a meeting brief sent to the
 * Orchestrator directly is the same wire format, but it bypasses
 * that gate, so it must be an explicit per-meeting choice, never
 * the silent default.)
 */
export const DEFAULT_ATTENDING_AGENT_ID = 'agent-senior-project-manager';

/** The smallest shape of a runner agent this module needs. */
export interface SeniorityCandidate {
  id: string;
  name: string;
  permissions?: readonly string[];
}

/** Why an agent counts as senior. Empty when it does not. */
export function seniorAgentReasons(agent: SeniorityCandidate): string[] {
  const reasons: string[] = [];
  if (LOOP_ROLE_AGENT_IDS.includes(agent.id)) {
    reasons.push(
      agent.id === ORCHESTRATOR_AGENT_ID
        ? 'loop role: the Orchestrator (hardcoded id in runner-lib)'
        : 'loop role: the Reviewer (sole approver, governance.ts)',
    );
  }
  const level = seniorityOf(agent.name);
  if (level === 'senior' || level === 'lead' || level === 'principal') {
    reasons.push(`name seniority: ${level} (seniorityOf)`);
  }
  const held = (agent.permissions ?? []).filter((p) =>
    PRIVILEGED_PERMISSIONS.includes(p),
  );
  if (held.length > 0) {
    reasons.push(`privileged permissions: ${held.join(', ')}`);
  }
  const functional = FUNCTIONAL_SENIOR_AGENTS.find((a) => a.id === agent.id);
  if (functional && !reasons.some((r) => r.startsWith('name seniority'))) {
    reasons.push(`functional senior: ${functional.reason}`);
  } else if (functional) {
    // Keep the functional reason too — it is a second, independent basis.
    reasons.push(`functional senior: ${functional.reason}`);
  }
  return [...new Set(reasons)];
}

/** True when the agent is in the high-rank set, by any derivation. */
export function isSeniorAgent(agent: SeniorityCandidate): boolean {
  return seniorAgentReasons(agent).length > 0;
}

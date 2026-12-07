import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ATTENDING_AGENT_ID,
  FUNCTIONAL_SENIOR_AGENTS,
  LOOP_ROLE_AGENT_IDS,
  SENIOR_AGENT_IDS,
  isSeniorAgent,
  seniorAgentReasons,
} from './seniorAgents';

describe('SENIOR_AGENT_IDS — the pinned high-rank set', () => {
  it('is exactly the 7 agents pinned from code + live state', () => {
    expect([...SENIOR_AGENT_IDS].sort()).toEqual(
      [
        'agent-orchestrator',
        'agent-reviewer',
        'agent-senior-project-manager',
        'agent-triage',
        'agent-keymaster',
        'agent-ceo-assistant',
        'agent-zcorps-orchestrator',
      ].sort(),
    );
  });

  it('loop roles are the Orchestrator and the Reviewer, by hardcoded id', () => {
    expect(LOOP_ROLE_AGENT_IDS).toEqual(['agent-orchestrator', 'agent-reviewer']);
  });

  it('every functional senior carries a stated reason', () => {
    expect(FUNCTIONAL_SENIOR_AGENTS.length).toBe(5);
    for (const a of FUNCTIONAL_SENIOR_AGENTS) {
      expect(a.reason.length).toBeGreaterThan(10);
    }
  });

  it('the default attending agent is the Senior Project Manager', () => {
    expect(DEFAULT_ATTENDING_AGENT_ID).toBe('agent-senior-project-manager');
    expect(SENIOR_AGENT_IDS).toContain(DEFAULT_ATTENDING_AGENT_ID);
  });
});

describe('isSeniorAgent — derived from a live agent record', () => {
  it('the Orchestrator and Reviewer are senior by loop role', () => {
    expect(isSeniorAgent({ id: 'agent-orchestrator', name: 'Orchestrator' })).toBe(true);
    expect(isSeniorAgent({ id: 'agent-reviewer', name: 'Reviewer' })).toBe(true);
  });

  it('a Senior/Lead/Principal name is senior even with an unknown id', () => {
    expect(isSeniorAgent({ id: 'agent-new', name: 'Senior Backend Engineer' })).toBe(true);
    expect(isSeniorAgent({ id: 'agent-new', name: 'Lead Designer' })).toBe(true);
    expect(isSeniorAgent({ id: 'agent-new', name: 'Principal Scientist' })).toBe(true);
  });

  it('a plain mid name with base permissions is not senior', () => {
    expect(
      isSeniorAgent({
        id: 'agent-qa-tester',
        name: 'QA Tester',
        permissions: ['wikipedia', 'web_search', 'fetch_url', 'repo_read'],
      }),
    ).toBe(false);
  });

  it('holding a privileged permission makes an agent senior', () => {
    expect(
      isSeniorAgent({
        id: 'agent-new',
        name: 'Someone New',
        permissions: ['reassign_agent'],
      }),
    ).toBe(true);
  });

  it('stage_patch + shell alone do not make an agent senior (49 of 107 hold them)', () => {
    expect(
      isSeniorAgent({
        id: 'agent-frontend-developer',
        name: 'Frontend Developer',
        permissions: ['stage_patch', 'shell'],
      }),
    ).toBe(false);
  });

  it('reasons name the basis, so the call is auditable', () => {
    const reasons = seniorAgentReasons({
      id: 'agent-keymaster',
      name: 'Keymaster',
      permissions: ['reassign_agent', 'add_provider'],
    });
    expect(reasons.join(' ')).toContain('reassign_agent');
    expect(seniorAgentReasons({ id: 'agent-qa-tester', name: 'QA Tester' })).toEqual([]);
  });
});

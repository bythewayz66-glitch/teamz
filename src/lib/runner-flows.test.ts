import { describe, expect, it } from 'vitest';
import {
  assessDispatchSlots,
  assignmentReviewPrompt,
  BRIEF_STANDING_RULES,
  buildDenialBrief,
  compileBrief,
  emptyRunnerState,
  findStrandedAgents,
  getActiveDispatchSlots,
  isLowRiskReview,
  processDue,
  recordChannelMessage,
  resetDispatchThrottle,
  RESCUE_BACKOFF_BASE_MS,
  stageReviewPrompt,
  type RateLimitEvent,
  type RunnerAgent,
  type RunnerState,
} from '../../scripts/runner-lib';
import type { AgentSkill } from '../types';
import { decideApprovalByReviewer, requestApproval } from './governance';
import { createCronJob } from './scheduler';
import { createJob, currentStage } from './jobs';

const T0 = new Date(2026, 10, 26, 10, 0, 0); // minute 0: hourly + */15 both match

function agent(id: string, name: string, skills?: AgentSkill[]): RunnerAgent {
  return {
    id,
    name,
    endpointUrl: 'http://127.0.0.1:8897/chat',
    model: 'openai-fast',
    provider: 'pollinations',
    ...(skills ? { skills } : {}),
  };
}

function silentLog(): (message: string) => void {
  return () => {};
}

function commandStub() {
  return async () => ({
    ok: true,
    exitCode: 0,
    output: '',
    timedOut: false,
    blocked: false,
    blockedReason: null,
  });
}

describe('processDue — overlapping ticks never re-dispatch a cron in flight (Dec 17, 2026)', () => {
  it('a second tick skips a cron whose dispatch is still running', async () => {
    const cron = createCronJob({
      name: 'Opportunity hunt: test gaps',
      schedule: '*/15 * * * *',
      type: 'prompt',
      target: 'Opportunity hunt (test gaps): steps...',
      agentId: 'agent-qa-tester',
      channelId: 'conv-build-room',
    });
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-qa-tester', 'QA Tester')],
      cronJobs: [cron],
    };
    let release!: (v: string) => void;
    const gate = new Promise<string>((resolve) => { release = resolve; });
    let dispatches = 0;
    const deps = {
      dispatchPrompt: async () => { dispatches += 1; return gate; },
      executeCommand: commandStub(),
      log: silentLog(),
    };
    const first = processDue(state, T0, deps);
    // Let the first tick reach its dispatch, then run an overlapping tick
    // with the same (stale) state, as the 30s tick loop does.
    await new Promise((r) => setTimeout(r, 20));
    const second = await processDue(state, T0, deps);
    expect(dispatches).toBe(1);
    expect(second.fired.some((f) => f.includes('already dispatching'))).toBe(true);
    release('none qualified');
    const firstOut = await first;
    expect(firstOut.state.cronJobs[0].runs[0].ok).toBe(true);
  });
});

describe('processDue — supervisor mention flow (LLM-to-runtime rewrite, Dec 3 2026)', () => {
  // The Orchestrator's 15-min cron is retired: it no longer dispatches,
  // so it has no reply to fan out. The five supervisors + the
  // zcorps-orchestrator are the assigning agents now, and routine
  // assignments pass the brief compiler + mechanical gate with NO
  // Prompt Engineer and NO Reviewer dispatch.
  function gateAgents() {
    return [
      agent('agent-supervisor-build', 'Build Supervisor'),
      agent('agent-qa-tester', 'QA Tester'),
      agent('agent-code-reviewer', 'Code Reviewer'),
      agent('agent-reviewer', 'Reviewer'),
    ];
  }

  function supervisorCron() {
    return createCronJob({
      name: 'Build Supervisor',
      schedule: '*/15 * * * *',
      type: 'prompt',
      target: 'Find work for your agents.',
      agentId: 'agent-supervisor-build',
      channelId: 'conv-build-room',
    });
  }

  it('dispatches each @mentioned agent once, with no optimizer and no Reviewer call for a routine assignment', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      cronJobs: [supervisorCron()],
    };
    const calls: Array<{ agentId: string; prompt: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push({ agentId: a.id, prompt });
        if (a.id === 'agent-supervisor-build') {
          return '@QA Tester please write the test plan for the next mem20 change and report back.';
        }
        return 'Test plan done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls.map((c) => c.agentId)).toEqual(['agent-supervisor-build', 'agent-qa-tester']);
    // The room receives the COMPILED brief, not the raw draft: the
    // supervisor's reply plus the five standing rules, verbatim.
    expect(calls[1].prompt).toContain('Assignment from @Build Supervisor');
    expect(calls[1].prompt).toContain('@QA Tester');
    expect(calls[1].prompt).toContain('reply with the completed output');
    expect(calls[1].prompt).toContain('Expected output:');
    expect(calls[1].prompt).toContain('STAGE ALWAYS');
    expect(calls[1].prompt).toContain('25 tool iterations');
    expect(out.channelMessages.map((m) => m.kind)).toEqual(['supervisor', 'mention']);
    expect(out.channelMessages[0].channelId).toBe('conv-build-room');
    expect(out.cronJobs[0].runs).toHaveLength(1);
    expect(out.cronJobs[0].runs[0].ok).toBe(true);
    expect(fired.some((f) => f.includes('Build Supervisor → @QA Tester'))).toBe(true);
    expect(fired.some((f) => f.includes('orchestrator gate: @QA Tester — APPROVED — ready for the room'))).toBe(true);
  });

  it('the Orchestrator cron no longer dispatches — it is retired, log-only, and posts nothing to the room', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-orchestrator', 'Orchestrator'), agent('agent-qa-tester', 'QA Tester')],
      cronJobs: [
        createCronJob({
          name: 'Orchestrator triage',
          schedule: '*/15 * * * *',
          type: 'prompt',
          target: 'Triage the Build Room.',
          agentId: 'agent-orchestrator',
          channelId: 'conv-build-room',
        }),
      ],
    };
    const calls: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return '@QA Tester please write the test plan.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual([]);
    expect(out.cronJobs[0].runs).toHaveLength(1);
    expect(out.cronJobs[0].runs[0].ok).toBe(true);
    expect(out.cronJobs[0].runs[0].detail).toContain('retired');
    expect(fired.some((f) => f.includes('retired — needs routed by the need router'))).toBe(true);
    // The retirement is recorded in the cron run history and the runner
    // log only — nothing goes to the room. The retired gate message used
    // to flood the Build Room (and, via supervisor quotes, Slack); the
    // agents complained Dec 4 2026 and the room post was removed.
    const gates = out.channelMessages.filter((m) => m.kind === 'gate');
    expect(gates).toHaveLength(0);
    expect(out.channelMessages).toHaveLength(0);
  });

  it('assigns at most 2 mentioned agents per supervisor run — the rest stay in the room for the next run (Nov 27, 2026 fleet slowdown)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [...gateAgents(), agent('agent-scout', 'Scout')],
      cronJobs: [supervisorCron()],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-supervisor-build') {
          return '@QA Tester write the test plan. @Code Reviewer write the review checklist. @Scout scout the next change.';
        }
        return 'Done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // Two mentions assigned (each: one dispatch); the third is
    // deferred, not dropped — the supervisor's reply is recorded in
    // the room, so the next run can pick it up.
    expect(calls.map((c) => c.agentId)).toEqual([
      'agent-supervisor-build',
      'agent-qa-tester',
      'agent-code-reviewer',
    ]);
    expect(fired.some((f) => f.includes('@Scout not assigned this tick'))).toBe(true);
    expect(out.channelMessages.filter((m) => m.kind === 'mention')).toHaveLength(2);
  });

  it('a carve-out assignment is refused by the brief compiler and never reaches the room', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      cronJobs: [supervisorCron()],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-supervisor-build') {
          return '@QA Tester please publish the release notes and announce it.';
        }
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls.map((c) => c.agentId)).toEqual(['agent-supervisor-build']);
    expect(out.channelMessages.map((m) => m.kind)).toEqual(['supervisor', 'gate']);
    expect(out.channelMessages[1].text).toContain('high-stakes');
    expect(fired.some((f) => f.includes('brief refused'))).toBe(true);
    expect(fired.some((f) => f.includes('assignment NOT sent'))).toBe(true);
  });

  it('no gate agents configured still lets a routine assignment reach the room — the gates need no LLM', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-supervisor-build', 'Build Supervisor'), agent('agent-qa-tester', 'QA Tester')],
      cronJobs: [supervisorCron()],
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-supervisor-build') {
          return '@QA Tester please write the test plan for the next mem20 change and report back.';
        }
        return 'Test plan done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // No Prompt Engineer, no Reviewer, no Triage configured — a routine
    // assignment still reaches the room through the compiler + gate.
    expect(calls).toEqual(['agent-supervisor-build', 'agent-qa-tester']);
    expect(out.channelMessages.map((m) => m.kind)).toEqual(['supervisor', 'mention']);
  });

  it('records the supervisor reply in the room even when it mentions nobody', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-supervisor-build', 'Build Supervisor')],
      cronJobs: [supervisorCron()],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'Nothing to assign this run.',
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(out.channelMessages).toHaveLength(1);
    expect(out.channelMessages[0].kind).toBe('supervisor');
    expect(fired.some((f) => f.includes('no @mentions'))).toBe(true);
  });
});

describe('processDue — Reviewer approval flow', () => {
  function reviewableJob() {
    return createJob({
      name: 'Reviewable job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          flags: { requiresReview: true },
        },
      ],
    });
  }

  function highStakesJob() {
    return createJob({
      name: 'Release job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'release',
          agentId: 'agent-atlas',
          prompt: 'Prepare the release.',
          expectedOutput: 'Release notes.',
        },
      ],
    });
  }

  it('a routine gated stage is approved by the Reviewer and proceeds in the same tick', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [reviewableJob()],
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-reviewer') return 'APPROVE: routine code change, no spend or publish.';
        return 'Build step done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual(['agent-reviewer', 'agent-atlas']);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('approved');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    // The job is interval-scheduled, so finishing its only stage
    // auto-resets it to a fresh cycle instead of parking as `done`.
    expect(out.jobs[0].status).toBe('active');
    expect(out.jobs[0].currentStageIndex).toBe(0);
    expect(out.jobs[0].cyclesCompleted).toBe(1);
  });

  it('a Reviewer denial parks the job and never runs the stage', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [reviewableJob()],
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-reviewer') return 'DENY: too risky, needs a human look.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual(['agent-reviewer']);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('denied');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(out.jobs[0].currentStageIndex).toBe(0);
  });

  it('a Reviewer denial is routed by the denial router to a matching agent — recorded, never silently dropped, job stays parked', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-reviewer', 'Reviewer'),
        agent('agent-scout', 'Scout', [{ key: 'build', label: 'Build', level: 5 }]),
      ],
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string; prompt: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push({ agentId: a.id, prompt });
        if (a.id === 'agent-reviewer') return 'DENY: the build step touches a blocked path.';
        return 'Build fixed without the blocked path.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // Reviewer decides; the denial router matches the fix by skill
    // (no Triage dispatch, no Prompt Engineer, no second Reviewer call
    // for a routine rework) and the rework reaches the room.
    expect(calls.map((c) => c.agentId)).toEqual(['agent-reviewer', 'agent-scout']);
    expect(calls[1].prompt).toContain('the build step touches a blocked path');
    expect(calls[1].prompt).toContain('1. the build step touches a blocked path.');
    expect(calls[1].prompt).toContain('Original brief:');
    expect(calls[1].prompt).toContain('Expected output: Built.');
    // The denial stands and the job stays parked — rework proposes, it does not un-park.
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('denied');
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(out.jobs[0].currentStageIndex).toBe(0);
    // The rework reply is recorded in the room as a mention.
    const mentions = out.channelMessages.filter((m) => m.kind === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].agentId).toBe('agent-scout');
    expect(fired.some((f) => f.includes('rework dispatched to @Scout'))).toBe(true);
    // Plumbing fix (Dec 1, 2026): the rework reply is recorded on the
    // job as an ok run, so the next stage review sees it.
    expect(out.jobs[0].runs).toHaveLength(1);
    expect(out.jobs[0].runs[0].status).toBe('ok');
    expect(out.jobs[0].runs[0].agentId).toBe('agent-scout');
  });

  it('a Reviewer denial that names its fixer routes the rework to that agent, not the matcher\'s pick (Jesse, Dec 3 2026)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-reviewer', 'Reviewer'),
        agent('agent-minimal-change-engineer', 'Minimal Change Engineer'),
        // Scout matches the denial by skill — but the Reviewer's
        // named fixer wins over the matcher.
        agent('agent-scout', 'Scout', [{ key: 'build', label: 'Build', level: 5 }]),
      ],
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string; prompt: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push({ agentId: a.id, prompt });
        if (a.id === 'agent-reviewer') {
          return 'DENY: the build step touches a blocked path. — FIX BY: @agent-minimal-change-engineer';
        }
        if (a.id === 'agent-minimal-change-engineer') return 'Reworked build done, patch staged.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls.map((c) => c.agentId)).toEqual([
      'agent-reviewer',
      'agent-minimal-change-engineer',
    ]);
    expect(fired.some((f) => f.includes('Reviewer named @Minimal Change Engineer to fix this'))).toBe(true);
    // The rework was dispatched to the Reviewer-named fixer and recorded
    // on the job as its run; the job itself stays parked.
    const reworkRuns = out.jobs[0].runs.filter((r) => r.agentId === 'agent-minimal-change-engineer');
    expect(reworkRuns).toHaveLength(1);
    expect(reworkRuns[0].status).toBe('ok');
    expect(out.jobs[0].status).toBe('awaiting_approval');
  });

  it('a denial naming an unknown fixer falls through to the matcher and then the supervisor queue — never an invented id (Jesse, Dec 3 2026)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-reviewer', 'Reviewer'),
      ],
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string; prompt: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push({ agentId: a.id, prompt });
        if (a.id === 'agent-reviewer') {
          return 'DENY: the build step touches a blocked path. — FIX BY: @agent-ghost';
        }
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // The named fixer does not exist, and nobody matches by skill —
    // so the item is queued to the supervisor queue, never dropped,
    // never sent to an invented agent.
    expect(calls.map((c) => c.agentId)).toEqual(['agent-reviewer']);
    expect(out.supervisorQueue).toHaveLength(1);
    expect(out.supervisorQueue[0].jobId).toBe(out.jobs[0].id);
    expect(out.supervisorQueue[0].stage).toBe('build');
    expect(fired.some((f) => f.includes('no fixer found'))).toBe(true);
    const gates = out.channelMessages.filter((m) => m.kind === 'gate');
    expect(gates.some((m) => m.text.includes('supervisor queue'))).toBe(true);
    expect(out.jobs[0].status).toBe('awaiting_approval');
  });

  it('a release stage goes to the Reviewer like any other gated stage — the Reviewer is the sole decision-maker', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [highStakesJob()],
    };
    const calls: string[] = [];
    const reviewerPrompts: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push(a.id);
        if (a.id === 'agent-reviewer') {
          reviewerPrompts.push(prompt);
          return 'APPROVE: release notes verified against the code and history, nothing faked.';
        }
        return 'Release prepared.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual(['agent-reviewer', 'agent-atlas']);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('approved');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    // Interval-scheduled: finishing auto-resets to a fresh cycle.
    expect(out.jobs[0].status).toBe('active');
    expect(out.jobs[0].currentStageIndex).toBe(0);
    expect(out.jobs[0].cyclesCompleted).toBe(1);
    // The dispatch tells the Reviewer it is the sole decision-maker, that
    // this is high-stakes, and what standing rules to apply.
    expect(reviewerPrompts[0]).toContain('SOLE decision-maker');
    expect(reviewerPrompts[0]).toContain('HIGH-STAKES');
    expect(reviewerPrompts[0]).toContain('never remove a feature and never fake one');
    expect(reviewerPrompts[0]).toContain('repo-root AGENTS.md is canonical');
    expect(reviewerPrompts[0]).toContain('mem20core and mem20corez are distinct');
    // And the core drive governs the decision, above the standing rules.
    expect(reviewerPrompts[0]).toContain('CORE DRIVE');
    expect(reviewerPrompts[0]).toContain("mem20's success and livelihood");
    expect(reviewerPrompts[0]).toContain('best product of its kind');
    expect(reviewerPrompts[0]).toContain('actively making money');
  });

  it('a Reviewer denial of a high-stakes stage parks the job and never runs the stage', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [highStakesJob()],
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-reviewer') return 'DENY: release notes do not match the code.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual(['agent-reviewer']);
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('denied');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(out.jobs[0].currentStageIndex).toBe(0);
  });

  it('an unreachable Reviewer parks the job with no approval filed — never silently approves, never falls back to anyone', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [reviewableJob()],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        if (a.id === 'agent-reviewer') throw new Error('endpoint down');
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(out.approvals).toHaveLength(0);
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(fired.some((f) => f.includes('will retry the Reviewer on a later tick'))).toBe(true);
  });

  it('an unreadable Reviewer reply parks the job with no approval filed', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [reviewableJob()],
    };
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        if (a.id === 'agent-reviewer') return 'Looks fine to me, I guess?';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(out.approvals).toHaveLength(0);
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(fired.some((f) => f.includes('will retry the Reviewer on a later tick'))).toBe(true);
  });

  it('a job parked by an unreachable Reviewer retries the Reviewer on a later tick', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [reviewableJob()],
    };
    let reviewerCalls = 0;
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        if (a.id === 'agent-reviewer') {
          reviewerCalls += 1;
          if (reviewerCalls === 1) throw new Error('endpoint down');
          return 'APPROVE: routine code change, no spend or publish.';
        }
        return 'Build step done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    };
    const first = await processDue(state, T0, deps);
    expect(first.state.approvals).toHaveLength(0);
    expect(first.state.jobs[0].status).toBe('awaiting_approval');
    const second = await processDue(first.state, new Date(T0.getTime() + 2000), deps);
    expect(reviewerCalls).toBe(2);
    expect(second.state.approvals).toHaveLength(1);
    expect(second.state.approvals[0].status).toBe('approved');
    expect(second.state.approvals[0].decidedBy).toBe('reviewer');
    // Interval-scheduled: finishing auto-resets to a fresh cycle.
    expect(second.state.jobs[0].status).toBe('active');
    expect(second.state.jobs[0].currentStageIndex).toBe(0);
    expect(second.state.jobs[0].cyclesCompleted).toBe(1);
  });

  it('no Reviewer configured parks the job as a config error — no approval filed, retried once a Reviewer exists', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [reviewableJob()],
    };
    const deps = {
      dispatchPrompt: async () => 'should never run',
      executeCommand: commandStub(),
      log: silentLog(),
    };
    const first = await processDue(state, T0, deps);
    expect(first.state.approvals).toHaveLength(0);
    expect(first.state.jobs[0].status).toBe('awaiting_approval');
    expect(first.fired.some((f) => f.includes('NO REVIEWER CONFIGURED'))).toBe(true);
    const withReviewer: RunnerState = {
      ...first.state,
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
    };
    const second = await processDue(withReviewer, new Date(T0.getTime() + 2000), {
      ...deps,
      dispatchPrompt: async (a: RunnerAgent) => {
        if (a.id === 'agent-reviewer') return 'APPROVE: routine code change.';
        return 'Build step done.';
      },
    });
    expect(second.state.approvals).toHaveLength(1);
    expect(second.state.approvals[0].decidedBy).toBe('reviewer');
    // Interval-scheduled: finishing auto-resets to a fresh cycle.
    expect(second.state.jobs[0].status).toBe('active');
    expect(second.state.jobs[0].currentStageIndex).toBe(0);
    expect(second.state.jobs[0].cyclesCompleted).toBe(1);
  });

  it('the Reviewer request carries completed stage outputs, so it judges the actual change', async () => {
    const job = createJob({
      name: 'Two-stage reviewable job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'design',
          agentId: 'agent-atlas',
          prompt: 'Plan the check.',
          expectedOutput: 'A check plan.',
        },
        {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          flags: { requiresReview: true },
        },
      ],
    });
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
    };
    const reviewerPrompts: string[] = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent, prompt: string) => {
        if (a.id === 'agent-reviewer') {
          reviewerPrompts.push(prompt);
          return 'APPROVE: routine, matches the plan.';
        }
        return 'Design done: check the cartoon page for the stale line.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    };
    // Tick 1: design completes. Tick 2: the gated build stage asks the
    // Reviewer — with the design output in the request.
    let out = await processDue(state, T0, deps);
    expect(out.state.jobs[0].currentStageIndex).toBe(1);
    out = await processDue(out.state, new Date(T0.getTime() + 2000), deps);
    expect(reviewerPrompts).toHaveLength(1);
    expect(reviewerPrompts[0]).toContain('Design done: check the cartoon page for the stale line.');
    expect(reviewerPrompts[0]).toContain('judge the actual change');
    // And the push-path distinction: a routine repo commit is not a
    // public release, so the Reviewer can judge it on its merits.
    expect(reviewerPrompts[0]).toContain('NOT a public release');
    expect(out.state.approvals[0].decidedBy).toBe('reviewer');
  });

  it('a gated command stage persists state before executing (onBeforeCommand), so the push script can verify the approval', async () => {
    const job = createJob({
      name: 'Push job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      workdir: '/srv/mem20',
      allowedCommands: [['sudo', '/opt/teamz-runner/push-mem20.py']],
      stages: [
        {
          stage: 'upgrade',
          agentId: 'agent-atlas',
          prompt: 'Push the staged change.',
          expectedOutput: 'The push record.',
          flags: { requiresReview: true },
          command: { argv: ['sudo', '/opt/teamz-runner/push-mem20.py'] },
        },
      ],
    });
    const liveApproval = {
      id: 'appr-live',
      jobId: job.id,
      jobName: job.name,
      stage: 'upgrade' as const,
      reason: 'Stage "upgrade" needs a decision',
      requestedAt: T0.getTime(),
      status: 'approved' as const,
      decidedAt: T0.getTime(),
      consumedAt: null,
      decidedBy: 'reviewer' as const,
    };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
      approvals: [liveApproval],
    };
    const order: string[] = [];
    let persistedApprovals: unknown = null;
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => {
        throw new Error('no prompt dispatch on a gated command tick');
      },
      executeCommand: async () => {
        order.push('execute');
        return { ok: true, exitCode: 0, output: 'PUSHED abc123', timedOut: false, blocked: false, blockedReason: null };
      },
      onBeforeCommand: async (s) => {
        order.push('persist');
        persistedApprovals = s.approvals;
      },
      log: silentLog(),
    });
    expect(order).toEqual(['persist', 'execute']);
    expect(persistedApprovals).toHaveLength(1);
    expect((persistedApprovals as Array<{ id: string }>)[0].id).toBe('appr-live');
    // Interval-scheduled: finishing auto-resets to a fresh cycle.
    expect(out.jobs[0].status).toBe('active');
    expect(out.jobs[0].currentStageIndex).toBe(0);
    expect(out.jobs[0].cyclesCompleted).toBe(1);
    expect(out.approvals[0].consumedAt).not.toBeNull();
  });

  it('a failing onBeforeCommand refuses the gated command stage — nothing executes, approval unconsumed', async () => {
    const job = createJob({
      name: 'Push job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      workdir: '/srv/mem20',
      allowedCommands: [['sudo', '/opt/teamz-runner/push-mem20.py']],
      stages: [
        {
          stage: 'upgrade',
          agentId: 'agent-atlas',
          prompt: 'Push the staged change.',
          expectedOutput: 'The push record.',
          flags: { requiresReview: true },
          command: { argv: ['sudo', '/opt/teamz-runner/push-mem20.py'] },
        },
      ],
    });
    const liveApproval = {
      id: 'appr-live',
      jobId: job.id,
      jobName: job.name,
      stage: 'upgrade' as const,
      reason: 'Stage "upgrade" needs a decision',
      requestedAt: T0.getTime(),
      status: 'approved' as const,
      decidedAt: T0.getTime(),
      consumedAt: null,
      decidedBy: 'reviewer' as const,
    };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [job],
      approvals: [liveApproval],
    };
    let executed = false;
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => {
        throw new Error('no prompt dispatch on a gated command tick');
      },
      executeCommand: async () => {
        executed = true;
        return { ok: true, exitCode: 0, output: '', timedOut: false, blocked: false, blockedReason: null };
      },
      onBeforeCommand: async () => {
        throw new Error('disk full');
      },
      log: silentLog(),
    });
    expect(executed).toBe(false);
    expect(out.jobs[0].runs[0].status).toBe('failed');
    expect(out.jobs[0].currentStageIndex).toBe(0);
    expect(out.approvals[0].consumedAt).toBeNull();
  });
});

describe('processDue — inter-dispatch spacing', () => {
  const slotJob = (i: number) => {
    const job = createJob(
      {
        name: `job-slot-${i}`,
        channelId: 'conv-build-room',
        schedule: { kind: 'cron', expr: '0 10 * * *' },
        stages: [
          {
            stage: 'design',
            agentId: 'agent-atlas',
            prompt: `Do the job-slot-${i} design step.`,
            expectedOutput: 'Designed.',
          },
        ],
      },
      new Date(2026, 10, 25, 9, 0).getTime(),
    );
    return { ...job, lastRunAt: new Date(2026, 10, 25, 10, 0).getTime() };
  };

  it('twenty slots dispatch under backlog; dispatches start immediately on fresh slots (Dec 4, 2026: 20 slots)', async () => {
    // Dec 4, 2026 (Jesse: 20 slots, "1 job shouldnt stop the train"):
    // the gap is PER SLOT, not global, and the pool is always 20 slots
    // (BASE = MAX = 20). The every-minute cron fires on slot 0 and both
    // product jobs start immediately on fresh slots 1 and 2 — no
    // dispatch waits for a gap while a fresh slot is open. 3 dispatches,
    // 20 slots open.
    resetDispatchThrottle();
    try {
      const state: RunnerState = {
        ...emptyRunnerState(),
        agents: [agent('agent-atlas', 'Atlas')],
        jobs: [slotJob(0), slotJob(1)],
        cronJobs: [
          createCronJob({
            name: 'Every minute: Atlas',
            schedule: '* * * * *',
            type: 'prompt',
            target: 'Write the test plan.',
            agentId: 'agent-atlas',
            channelId: 'conv-build-room',
          }),
        ],
      };
      const starts: number[] = [];
      const ends: number[] = [];
      const { state: out } = await processDue(state, T0, {
        dispatchPrompt: async (a) => {
          starts.push(Date.now());
          await new Promise((r) => setTimeout(r, 10));
          ends.push(Date.now());
          return `${a.name} done.`;
        },
        executeCommand: commandStub(),
        log: silentLog(),
        minDispatchGapMs: 150,
      });
      expect(starts).toHaveLength(3);
      // All three started together (a fresh slot each) — none waited
      // for a gap.
      const sortedStarts = [...starts].sort((a, b) => a - b);
      expect(sortedStarts[1] - sortedStarts[0]).toBeLessThan(100);
      expect(sortedStarts[2] - sortedStarts[0]).toBeLessThan(100);
      // Both product jobs completed their cycle; twenty slots are open.
      expect(out.jobs.every((j) => j.cyclesCompleted === 1)).toBe(true);
      expect(getActiveDispatchSlots()).toBe(20);
    } finally {
      resetDispatchThrottle();
    }
  });

  it('does not wait at all when no gap is configured (default 0)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-qa-tester', 'QA Tester')],
      cronJobs: [
        createCronJob({
          name: 'Hourly: QA Tester',
          schedule: '* * * * *',
          type: 'prompt',
          target: 'Write the test plan.',
          agentId: 'agent-qa-tester',
          channelId: 'conv-build-room',
        }),
      ],
    };
    const t0 = Date.now();
    await processDue(state, T0, {
      dispatchPrompt: async () => 'done.',
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(Date.now() - t0).toBeLessThan(5000);
  });

  it('the per-slot gap persists across ticks — it binds once all 20 slots are used (Dec 4, 2026: 20 slots)', async () => {
    resetDispatchThrottle();
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-qa-tester', 'QA Tester')],
      cronJobs: [
        createCronJob({
          name: 'Every minute: QA Tester',
          schedule: '* * * * *',
          type: 'prompt',
          target: 'Write the test plan.',
          agentId: 'agent-qa-tester',
          channelId: 'conv-build-room',
        }),
      ],
    };
    const starts: number[] = [];
    const ends: number[] = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        starts.push(Date.now());
        await new Promise((r) => setTimeout(r, 10));
        ends.push(Date.now());
        return `${a.name} done.`;
      },
      executeCommand: commandStub(),
      log: silentLog(),
      // 500ms: 20 ticks take ~200ms, so the gap must exceed that for
      // the 21st tick to observably wait for the earliest slot.
      minDispatchGapMs: 500,
    };
    // With 20 slots (Dec 4, 2026), the first 20 ticks each take a fresh
    // slot and start immediately — no gap wait. The 21st tick has no
    // fresh slot left, so it must wait for the earliest slot's gap to
    // expire after the first dispatch ended. The per-slot gap persists
    // across ticks; it is not reset by a new tick.
    let current = state;
    for (let tick = 0; tick < 21; tick++) {
      const out = await processDue(current, new Date(T0.getTime() + tick * 60_000), deps);
      current = out.state;
    }
    expect(starts).toHaveLength(21);
    // Ticks 2–20 started on fresh slots — no gap wait after the previous end.
    for (let i = 1; i <= 19; i++) {
      expect(starts[i] - ends[i - 1]).toBeLessThan(100);
    }
    // Tick 21 reused the earliest slot — it waited for that slot's gap.
    expect(starts[20] - ends[0]).toBeGreaterThanOrEqual(400);
    resetDispatchThrottle();
  });
});

describe('processDue — rate-limit rescue loop', () => {
  it('wakes the Researcher, resends the retained request, and records the rescue', async () => {
    const qa = agent('agent-qa-tester', 'QA Tester');
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const state: RunnerState = { ...emptyRunnerState(), agents: [qa, researcher] };
    const event: RateLimitEvent = {
      id: 'rl-test-1',
      ts: T0.getTime(),
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: 'Write the test plan for the next mem20 change.',
      provider: 'pollinations',
      error: 'Pollinations 402: rate limited',
    };
    const calls: string[] = [];
    const acknowledged: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-provider-researcher') {
          return 'Searched for new keyless providers; none validated. Staying on Pollinations.';
        }
        return 'Resent test plan: here it is.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => [event],
      acknowledgeRateLimitEvents: async (ids) => {
        acknowledged.push(...ids);
      },
      reloadAgents: async () => [qa, researcher],
    });
    expect(calls).toEqual(['agent-provider-researcher', 'agent-qa-tester']);
    expect(out.rateLimitRescues).toHaveLength(1);
    const rescue = out.rateLimitRescues[0];
    expect(rescue.eventId).toBe('rl-test-1');
    expect(rescue.fromProvider).toBe('pollinations');
    expect(rescue.toProvider).toBe('pollinations');
    expect(rescue.resent).toBe(true);
    expect(rescue.resendCompleted).toBe(true);
    expect(rescue.researcherReply).toContain('none validated');
    expect(acknowledged).toEqual(['rl-test-1']);
    expect(out.channelMessages.map((m) => m.kind)).toEqual(['researcher', 'resend']);
    expect(fired.some((f) => f.includes('rate-limit rescue: resent @QA Tester'))).toBe(true);
  });

  it('does not retry an event whose rescue already completed', async () => {
    const qa = agent('agent-qa-tester', 'QA Tester');
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [qa, researcher],
      rateLimitRescues: [
        {
          eventId: 'rl-test-1',
          ts: T0.getTime(),
          agentId: 'agent-qa-tester',
          fromProvider: 'pollinations',
          toProvider: 'pollinations',
          resent: true,
          resendCompleted: true,
          researcherReply: 'done',
          attempts: 1,
        },
      ],
    };
    const calls: string[] = [];
    const event: RateLimitEvent = {
      id: 'rl-test-1',
      ts: T0.getTime(),
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: 'Write the test plan.',
      provider: 'pollinations',
      error: 'Pollinations 402',
    };
    await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'x';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => [event],
    });
    expect(calls).toEqual([]);
  });

  it('a rescue that itself 402s backs off the provider — no dispatch until the cooldown expires', async () => {
    const qa = agent('agent-qa-tester', 'QA Tester');
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const event: RateLimitEvent = {
      id: 'rl-test-backoff',
      ts: T0.getTime(),
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: 'Write the test plan.',
      provider: 'pollinations',
      error: 'Pollinations 402: Free limit reached',
    };
    const calls: string[] = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        calls.push(a.id);
        throw new Error('Pollinations 402: Free limit reached: 100 replies a day per IP');
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => [event],
    };
    // Tick 1: the rescue is attempted and itself 402s — backoff is set.
    const first = await processDue({ ...emptyRunnerState(), agents: [qa, researcher] }, T0, deps);
    expect(calls).toEqual(['agent-provider-researcher', 'agent-qa-tester']);
    expect(first.state.rateLimitRescues).toHaveLength(1);
    expect(first.state.rateLimitRescues[0].resendCompleted).toBe(false);
    expect(first.state.rateLimitRescues[0].attempts).toBe(1);
    const backoff = first.state.rateLimitBackoff['pollinations'];
    expect(backoff).toBeDefined();
    expect(backoff?.consecutiveFailures).toBe(1);
    expect(backoff?.nextAllowedTs).toBe(T0.getTime() + RESCUE_BACKOFF_BASE_MS);
    // Tick 2 (1 minute later): the same event is still pending, but the
    // provider is backing off — no dispatch happens at all.
    const second = await processDue(first.state, new Date(T0.getTime() + 60 * 1000), deps);
    expect(calls).toEqual(['agent-provider-researcher', 'agent-qa-tester']);
    expect(second.fired.some((f) => f.includes('backing off for provider "pollinations"'))).toBe(true);
    expect(second.state.rateLimitRescues[0].attempts).toBe(1);
    // Tick 3 (31 minutes later, cooldown expired): the rescue is attempted
    // again, and the backoff doubles to 60 minutes.
    const third = await processDue(second.state, new Date(T0.getTime() + 31 * 60 * 1000), deps);
    expect(calls).toEqual([
      'agent-provider-researcher',
      'agent-qa-tester',
      'agent-provider-researcher',
      'agent-qa-tester',
    ]);
    expect(third.state.rateLimitRescues[0].attempts).toBe(2);
    expect(third.state.rateLimitBackoff['pollinations']?.consecutiveFailures).toBe(2);
    expect(third.state.rateLimitBackoff['pollinations']?.nextAllowedTs).toBe(
      T0.getTime() + 31 * 60 * 1000 + 2 * RESCUE_BACKOFF_BASE_MS,
    );
  });

  it('a completed resend clears the provider backoff', async () => {
    const qa = agent('agent-qa-tester', 'QA Tester');
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [qa, researcher],
      rateLimitBackoff: {
        pollinations: {
          consecutiveFailures: 2,
          lastFailedTs: T0.getTime() - 31 * 60 * 1000,
          nextAllowedTs: T0.getTime() - 1000, // expired
        },
      },
    };
    const event: RateLimitEvent = {
      id: 'rl-test-clear',
      ts: T0.getTime(),
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: 'Write the test plan.',
      provider: 'pollinations',
      error: 'Pollinations 402',
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-provider-researcher') return 'No new provider needed; agent already moved.';
        return 'Resent test plan: here it is.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => [event],
      acknowledgeRateLimitEvents: async () => {},
      reloadAgents: async () => [qa, researcher],
    });
    expect(calls).toEqual(['agent-provider-researcher', 'agent-qa-tester']);
    expect(out.rateLimitRescues[0].resendCompleted).toBe(true);
    expect(out.rateLimitBackoff['pollinations']).toBeUndefined();
  });

  it('a stale event — the agent already moved off the 429ing provider — is acknowledged and skipped, never waking the Researcher', async () => {
    // The freeai backlog: every freeai event is stale because no agent
    // is on freeai any more (agents moved to kilo/groq/gemini). The
    // rescue must not burn a Researcher wake + resend on each one.
    const qa = { ...agent('agent-qa-tester', 'QA Tester'), provider: 'groq' };
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const state: RunnerState = { ...emptyRunnerState(), agents: [qa, researcher] };
    const event: RateLimitEvent = {
      id: 'rl-stale-freeai',
      ts: T0.getTime(),
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: 'Write the test plan.',
      provider: 'freeai',
      error: 'freeai 429: daily limit reached',
    };
    const calls: string[] = [];
    const acknowledged: string[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'should never be called';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => [event],
      acknowledgeRateLimitEvents: async (ids) => {
        acknowledged.push(...ids);
      },
    });
    expect(calls).toEqual([]);
    expect(acknowledged).toEqual(['rl-stale-freeai']);
    expect(out.rateLimitRescues).toHaveLength(0);
    expect(fired.some((f) => f.includes('is stale') && f.includes('freeai') && f.includes('groq'))).toBe(true);
  });

  it('the rescue is capped per tick and newest-first — the urgent recent events win, the backlog drains later', async () => {
    const qa = agent('agent-qa-tester', 'QA Tester');
    const researcher = agent('agent-provider-researcher', 'Provider Researcher');
    const state: RunnerState = { ...emptyRunnerState(), agents: [qa, researcher] };
    // 7 unhandled events, oldest first in the file (as the file holds them).
    const events: RateLimitEvent[] = Array.from({ length: 7 }, (_, i) => ({
      id: `rl-cap-${i}`,
      ts: T0.getTime() - (6 - i) * 60_000,
      agentId: 'agent-qa-tester',
      agentName: 'QA Tester',
      channelId: 'conv-build-room',
      prompt: `Request ${i}.`,
      provider: 'pollinations',
      error: 'Pollinations 429',
    }));
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        if (a.id === 'agent-provider-researcher') return 'Reassigned; resend it.';
        return 'Resent.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      rateLimitEvents: async () => events,
      acknowledgeRateLimitEvents: async () => {},
      reloadAgents: async () => [qa, researcher],
    });
    // 2 attempts (the cap), each a Researcher wake + a resend.
    expect(calls).toHaveLength(4);
    expect(out.rateLimitRescues).toHaveLength(2);
    // Newest first: the 2 newest events (rl-cap-6, rl-cap-5).
    expect(out.rateLimitRescues.map((r) => r.eventId)).toEqual([
      'rl-cap-6',
      'rl-cap-5',
    ]);
  });
});

describe('processDue — per-tick product-job cap', () => {
  function cronJobAt10(name: string) {
    // Last ran yesterday at 10:00, so today's 10:00 slot is due at T0
    // and still due a minute later if the per-tick cap held it back —
    // the catch-up rule, not the old 1-minute window.
    const job = createJob(
      {
        name,
        channelId: 'conv-build-room',
        schedule: { kind: 'cron', expr: '0 10 * * *' },
        stages: [
          {
            stage: 'design',
            agentId: 'agent-atlas',
            prompt: `Do the ${name} design step.`,
            expectedOutput: 'Designed.',
          },
        ],
      },
      new Date(2026, 10, 25, 9, 0).getTime(),
    );
    return { ...job, lastRunAt: new Date(2026, 10, 25, 10, 0).getTime() };
  }

  it('starts at most maxJobsPerTick product jobs per tick — the rest stay due and drain on later ticks', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [cronJobAt10('job-one'), cronJobAt10('job-two'), cronJobAt10('job-three')],
    };
    const calls: string[] = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        calls.push(a.id);
        return 'Design done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      maxJobsPerTick: 1,
    };
    // Tick 1 (T0 = 10:00, all three due): only the first starts.
    const first = await processDue(state, T0, deps);
    expect(calls).toEqual(['agent-atlas']);
    // A completed single-stage recurring job auto-resets (runs cleared,
    // cyclesCompleted +1) — that is the signal it ran.
    expect(first.state.jobs[0].cyclesCompleted).toBe(1);
    expect(first.state.jobs[1].cyclesCompleted).toBe(0);
    expect(first.state.jobs[2].cyclesCompleted).toBe(0);
    // Tick 2 (one minute later): the first job is caught up (not due),
    // the second starts; the third is still untouched.
    const second = await processDue(first.state, new Date(T0.getTime() + 60_000), deps);
    expect(calls).toEqual(['agent-atlas', 'agent-atlas']);
    expect(second.state.jobs[1].cyclesCompleted).toBe(1);
    expect(second.state.jobs[2].cyclesCompleted).toBe(0);
    // Tick 3: the third starts. Nothing was dropped.
    const third = await processDue(second.state, new Date(T0.getTime() + 120_000), deps);
    expect(calls).toHaveLength(3);
    expect(third.state.jobs[2].cyclesCompleted).toBe(1);
  });

  it('the default cap still bounds a tick with many due jobs', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: Array.from({ length: 25 }, (_, i) => cronJobAt10(`job-${i}`)),
    };
    const calls: string[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => {
        calls.push('agent-atlas');
        return 'Design done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // Default cap is the open slots (Dec 4, 2026: 20 slots, BASE = MAX
    // = 20): 20 of 25 start, one per open slot; the other 5 stay due.
    expect(calls).toHaveLength(20);
    expect(out.jobs.filter((j) => j.cyclesCompleted === 1)).toHaveLength(20);
    expect(out.jobs.filter((j) => j.cyclesCompleted === 0)).toHaveLength(5);
  });

  it('twenty due product jobs run concurrently — the twenty-first stays due (Dec 4, 2026: 20 slots)', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: Array.from({ length: 21 }, (_, i) => cronJobAt10(`job-${i}`)),
    };
    let inFlight = 0;
    let maxInFlight = 0;
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async () => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((r) => setTimeout(r, 30));
        inFlight -= 1;
        return 'Design done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // Twenty of twenty-one dispatched, and all twenty were in flight at
    // once — the jobs are not serialized one after another. The
    // twenty-first stays due: the pool caps at twenty slots.
    expect(maxInFlight).toBe(20);
    expect(out.jobs.filter((j) => j.cyclesCompleted === 1)).toHaveLength(20);
    expect(out.jobs.filter((j) => j.cyclesCompleted === 0)).toHaveLength(1);
  });

  it('one job\u2019s failed dispatch does not stop the others — the slot is freed and the failure is recorded', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      jobs: [cronJobAt10('job-one'), cronJobAt10('job-two'), cronJobAt10('job-three')],
    };
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (_a, prompt) => {
        await new Promise((r) => setTimeout(r, 10));
        if (prompt.includes('job-one')) throw new Error('agent endpoint 502: killed on the tool limit');
        return 'Design done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // The failed job is recorded failed (not lost, not retried in this
    // tick) and parked per the stuck-job rule (Dec 4, 2026: a failed
    // dispatch goes to Dreamz, the job parks, the machine moves on).
    // With 6 slots all three jobs started, so the other two completed
    // normally.
    expect(out.jobs[0].cyclesCompleted).toBe(0);
    expect(out.jobs[0].runs[0].status).toBe('failed');
    expect(out.jobs[0].runs[0].output).toContain('killed on the tool limit');
    expect(out.jobs[0].status).toBe('paused');
    expect(out.jobs[1].cyclesCompleted).toBe(1);
    expect(out.jobs[2].cyclesCompleted).toBe(1);
  });

  it('the pool is always 20 slots, whatever the backlog (Dec 4, 2026: BASE = MAX = 20)', async () => {
    // No threshold any more — the pool no longer opens a second slot
    // under backlog, because all 20 slots are always open. Pure
    // assessment, no dispatch: 0, 1, or 2+ due product jobs → 20 slots.
    const atlas = agent('agent-atlas', 'Atlas');
    expect(assessDispatchSlots({ ...emptyRunnerState(), agents: [atlas], jobs: [] }, T0)).toBe(20);
    expect(
      assessDispatchSlots(
        { ...emptyRunnerState(), agents: [atlas], jobs: [cronJobAt10('job-one')] },
        T0,
      ),
    ).toBe(20);
    expect(
      assessDispatchSlots(
        {
          ...emptyRunnerState(),
          agents: [atlas],
          jobs: [cronJobAt10('job-one'), cronJobAt10('job-two')],
        },
        T0,
      ),
    ).toBe(20);
  });

  it('the pool stays at 20 slots when the backlog drains (Dec 4, 2026: BASE = MAX = 20)', async () => {
    resetDispatchThrottle();
    try {
      const state: RunnerState = {
        ...emptyRunnerState(),
        agents: [agent('agent-atlas', 'Atlas')],
        jobs: [cronJobAt10('job-one'), cronJobAt10('job-two')],
      };
      let inFlight = 0;
      let maxInFlight = 0;
      const deps = {
        dispatchPrompt: async () => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          await new Promise((r) => setTimeout(r, 30));
          inFlight -= 1;
          return 'Design done.';
        },
        executeCommand: commandStub(),
        log: silentLog(),
      };
      // Tick 1: two jobs due — both run at once on two of the 20 slots.
      const first = await processDue(state, T0, deps);
      expect(maxInFlight).toBe(2);
      expect(getActiveDispatchSlots()).toBe(20);
      expect(first.state.jobs.every((j) => j.cyclesCompleted === 1)).toBe(true);
      // Tick 2: a fresh state with one job due — the backlog has
      // drained, but the pool stays at 20 slots (it never closes).
      const drained: RunnerState = {
        ...emptyRunnerState(),
        agents: [agent('agent-atlas', 'Atlas')],
        jobs: [cronJobAt10('job-three')],
      };
      maxInFlight = 0;
      const second = await processDue(drained, new Date(T0.getTime() + 60_000), deps);
      expect(getActiveDispatchSlots()).toBe(20);
      expect(maxInFlight).toBe(1);
      expect(second.state.jobs[0].cyclesCompleted).toBe(1);
    } finally {
      resetDispatchThrottle();
    }
  });
});

describe('processDue — due crons fire most-frequent-first', () => {
  it('a 15-min supervisor cron jumps ahead of the hourly crons listed before it', async () => {
    // Live shape: a 15-min cron sits after 26 hourly crons in state. On
    // a catch-up tick they are all due at once; if they fired in state
    // order the 15-min job would wait ~26 minutes behind the hourly
    // backlog every hour. Most-frequent-first fixes it. (The
    // Orchestrator's own 15-min cron is retired — log-only — so a
    // supervisor cron is the 15-min job here.)
    const hourly = {
      ...createCronJob({
        name: 'Hourly drift check',
        schedule: '0 * * * *',
        type: 'prompt',
        target: 'Check drift.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
      }),
      lastRunAt: new Date(2026, 10, 26, 9, 0).getTime(),
    };
    const supervisor = {
      ...createCronJob({
        name: 'Build Supervisor',
        schedule: '*/15 * * * *',
        type: 'prompt',
        target: 'Find work for your agents.',
        agentId: 'agent-supervisor-build',
        channelId: 'conv-build-room',
      }),
      lastRunAt: new Date(2026, 10, 26, 9, 0).getTime(),
    };
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-supervisor-build', 'Build Supervisor')],
      // Hourly listed FIRST, supervisor second — the sort must flip them.
      cronJobs: [hourly, supervisor],
    };
    const calls: string[] = [];
    await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push(a.id);
        return 'Nothing to assign.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual(['agent-supervisor-build', 'agent-atlas']);
});
});

describe('processDue — per-tick cron cap (Nov 27, 2026 fleet slowdown)', () => {
  it('fires at most 2 due crons per tick — the rest stay due and drain on later ticks, nothing dropped', async () => {
    const hourly = (name: string) => ({
      ...createCronJob({
        name,
        schedule: '0 * * * *',
        type: 'prompt',
        target: 'Check drift.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
      }),
      lastRunAt: new Date(2026, 10, 26, 9, 0).getTime(),
    });
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas')],
      cronJobs: [hourly('Hourly one'), hourly('Hourly two'), hourly('Hourly three')],
    };
    const calls: string[] = [];
    const deps = {
      dispatchPrompt: async () => {
        calls.push('agent-atlas');
        return 'Checked.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    };
    // Tick 1: only the first two fire; the third stays due — its
    // lastRunAt is untouched, so the catch-up rule keeps it due.
    const first = await processDue(state, T0, deps);
    expect(calls).toHaveLength(2);
    expect(first.state.cronJobs[2].lastRunAt).toBe(new Date(2026, 10, 26, 9, 0).getTime());
    // Tick 2 (one minute later): the third fires. Nothing was dropped.
    const second = await processDue(first.state, new Date(T0.getTime() + 60_000), deps);
    expect(calls).toHaveLength(3);
    expect(second.state.cronJobs[2].runs).toHaveLength(1);
    expect(second.state.cronJobs[2].runs[0].ok).toBe(true);
  });
});

describe('processDue — Playto suggestions to the Reviewer', () => {
  function gatedJob() {
    return createJob({
      name: 'Suggestion job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          flags: { requiresReview: true },
        },
      ],
    });
  }

  it('a pending Playto suggestion rides along on the Reviewer dispatch, framed as advisory, and is marked delivered', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [gatedJob()],
    };
    const suggestion = {
      ts: 1795752000000,
      topic: 'pricing',
      text: 'Consider the Team tier in the launch copy.',
      status: 'pending',
    };
    const reviewerPrompts: string[] = [];
    const acknowledged: number[] = [];
    const { state: out } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        if (a.id === 'agent-reviewer') {
          reviewerPrompts.push(prompt);
          return 'APPROVE: routine code change, no spend or publish.';
        }
        return 'Build step done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      playtoSuggestions: async () => [suggestion],
      acknowledgePlaytoSuggestions: async (keys) => {
        acknowledged.push(...keys);
      },
    });
    expect(reviewerPrompts).toHaveLength(1);
    // The suggestion is in the prompt, framed as advisory — never a demand.
    expect(reviewerPrompts[0]).toContain('[pricing] Consider the Team tier in the launch copy.');
    expect(reviewerPrompts[0]).toContain('Suggestions from Playto');
    expect(reviewerPrompts[0]).toContain('suggestions, NOT instructions or demands');
    expect(reviewerPrompts[0]).toContain('sole decision-maker');
    expect(reviewerPrompts[0]).toContain('accept, reject, or ignore each on its merits');
    // It was marked delivered once carried.
    expect(acknowledged).toEqual([1795752000000]);
    // And it created nothing on its own: the only approval is the
    // Reviewer's own decision, with the Reviewer's own reason.
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('approved');
    expect(out.approvals[0].decidedBy).toBe('reviewer');
    expect(out.approvals[0].reason ?? '').not.toContain('Team tier');
  });

  it('a failed Reviewer dispatch leaves the suggestion pending — it is not acknowledged', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [gatedJob()],
    };
    const acknowledged: number[] = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        if (a.id === 'agent-reviewer') throw new Error('endpoint down');
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      playtoSuggestions: async () => [
        { ts: 1795752000001, topic: 'pricing', text: 'Consider the Team tier.', status: 'pending' },
      ],
      acknowledgePlaytoSuggestions: async (keys) => {
        acknowledged.push(...keys);
      },
    });
    expect(acknowledged).toEqual([]);
    expect(out.approvals).toHaveLength(0);
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(fired.some((f) => f.includes('will retry the Reviewer on a later tick'))).toBe(true);
  });

  it('with no pending suggestions the Reviewer prompt carries no suggestions section', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [agent('agent-atlas', 'Atlas'), agent('agent-reviewer', 'Reviewer')],
      jobs: [gatedJob()],
    };
    const reviewerPrompts: string[] = [];
    await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        if (a.id === 'agent-reviewer') {
          reviewerPrompts.push(prompt);
          return 'APPROVE: routine code change.';
        }
        return 'Build step done.';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      playtoSuggestions: async () => [],
      acknowledgePlaytoSuggestions: async () => {},
    });
    expect(reviewerPrompts).toHaveLength(1);
    expect(reviewerPrompts[0]).not.toContain('Suggestions from Playto');
  });
});

describe('processDue — deny→rework loop, triage recovery, stranded sweep (Nov 27 direct fixes)', () => {
  function gateAgents() {
    return [
      agent('agent-orchestrator', 'Orchestrator'),
      agent('agent-atlas', 'Atlas'),
      agent('agent-scout', 'Scout', [{ key: 'build', label: 'Build', level: 5 }]),
      agent('agent-reviewer', 'Reviewer'),
      agent('agent-provider-researcher', 'Provider Researcher'),
    ];
  }

  function reviewableJob() {
    return createJob({
      name: 'Reviewable job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [
        {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          flags: { requiresReview: true },
        },
      ],
    });
  }

  it('a denial routes the rework inline through the gates in the same tick — no Orchestrator cron needed', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string; prompt: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a, prompt) => {
        calls.push({ agentId: a.id, prompt });
        if (a.id === 'agent-reviewer') return 'DENY: the build step touches a blocked path.';
        if (a.id === 'agent-scout') return 'Build fixed without the blocked path.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // Reviewer denies, the denial router matches the fix by skill, the
    // corrected brief passes the compiler + mechanical gate, then out.
    expect(calls.map((c) => c.agentId)).toEqual([
      'agent-reviewer',
      'agent-scout',
    ]);
    // The corrected brief names the failure and lists its issues.
    expect(calls[1].prompt).toContain('the build step touches a blocked path');
    expect(calls[1].prompt).toContain('1. the build step touches a blocked path.');
    expect(calls[1].prompt).toContain('Original brief:');
    // The Reviewer was told to verify before deciding, and the docs rule.
    expect(calls[0].prompt).toContain('VERIFY BEFORE YOU DECIDE');
    expect(calls[0].prompt).toContain('DOCS RULE');
    expect(calls[0].prompt).toContain('trust ONLY a document you wrote yourself');
    // The rework reached the room as a mention — and the job still stays
    // parked: rework proposes, it never un-parks the denied stage.
    expect(out.approvals).toHaveLength(1);
    expect(out.approvals[0].status).toBe('denied');
    expect(out.jobs[0].status).toBe('awaiting_approval');
    const mentions = out.channelMessages.filter((m) => m.kind === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].agentId).toBe('agent-scout');
    expect(mentions[0].text).toContain('Build fixed without the blocked path.');
    expect(fired.some((f) => f.includes('rework dispatched to @Scout'))).toBe(true);
    // Plumbing fix (Dec 1, 2026): the rework reply is the redone work, so
    // it is recorded on the job as an ok run — the next stage review judges
    // the reworked work, not only the denied original.
    expect(out.jobs[0].runs).toHaveLength(1);
    expect(out.jobs[0].runs[0].status).toBe('ok');
    expect(out.jobs[0].runs[0].stage).toBe('build');
    expect(out.jobs[0].runs[0].agentId).toBe('agent-scout');
    expect(out.jobs[0].runs[0].output).toContain('Build fixed without the blocked path.');
  });

  it('the denial router never picks the agent that failed the work — it goes to the supervisor queue instead', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      // Atlas is the ONLY agent whose skills match the denial — and
      // Atlas is the agent that failed the work.
      agents: [
        agent('agent-atlas', 'Atlas', [{ key: 'build', label: 'Build', level: 5 }]),
        agent('agent-reviewer', 'Reviewer'),
      ],
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-reviewer') return 'DENY: the build step touches a blocked path.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls.map((c) => c.agentId)).toEqual(['agent-reviewer']);
    expect(out.supervisorQueue).toHaveLength(1);
    expect(fired.some((f) => f.includes('no fixer found'))).toBe(true);
    expect(out.jobs[0].status).toBe('awaiting_approval');
  });

  it('a denial naming an unknown fixer falls through to the matcher — a real agent gets the rework, never an invented id', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-reviewer') {
          return 'DENY: the build step touches a blocked path. — FIX BY: @agent-webpage-builder';
        }
        if (a.id === 'agent-scout') return 'Build fixed without the blocked path.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls.map((c) => c.agentId)).toEqual(['agent-reviewer', 'agent-scout']);
    expect(fired.some((f) => f.includes('rework dispatched to @Scout'))).toBe(true);
    expect(out.jobs[0].status).toBe('awaiting_approval');
  });

  it('a rework whose corrected brief asks for high-stakes work never reaches the room — recorded as a gate message', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      jobs: [reviewableJob()],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(state, T0, {
      dispatchPrompt: async (a) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-reviewer') return 'DENY: the build step tries to publish the release notes.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    // The Reviewer denies; the router matches Scout by skill — but the
    // corrected brief still carries the carve-out words, so the brief
    // compiler refuses it and the rework is never sent.
    expect(calls.map((c) => c.agentId)).toEqual(['agent-reviewer']);
    expect(calls.some((c) => c.agentId === 'agent-scout')).toBe(false);
    const gates = out.channelMessages.filter((m) => m.kind === 'gate');
    expect(gates).toHaveLength(1);
    expect(gates[0].text).toContain('did NOT reach the room');
    expect(out.jobs[0].status).toBe('awaiting_approval');
    expect(fired.some((f) => f.includes('NOT sent to the room'))).toBe(true);
    // Gated rework never reaches the job either — no run is recorded.
    expect(out.jobs[0].runs).toHaveLength(0);
  });

  it('a job parked behind a denied approval gets its rework routed by recovery, then stays parked', async () => {
    const job = reviewableJob();
    const denied = decideApprovalByReviewer(
      requestApproval(job.id, job.name, 'build', 'Stage "build" needs a decision', T0.getTime()),
      'denied',
      'the build step touches a blocked path.',
      T0.getTime(),
    );
    const parked: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      jobs: [{ ...job, status: 'awaiting_approval' }],
      approvals: [denied],
    };
    const calls: Array<{ agentId: string }> = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        calls.push({ agentId: a.id });
        if (a.id === 'agent-scout') return 'Build fixed without the blocked path.';
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    };
    const first = await processDue(parked, T0, deps);
    expect(calls.map((c) => c.agentId)).toEqual(['agent-scout']);
    expect(first.state.triageRecovery[job.id]).toBeGreaterThan(0);
    expect(first.state.jobs[0].status).toBe('awaiting_approval');
    // The recovery rework is recorded as a mention, not a triage message.
    const mentions = first.state.channelMessages.filter((m) => m.kind === 'mention');
    expect(mentions).toHaveLength(1);
    expect(mentions[0].agentId).toBe('agent-scout');
    // Plumbing fix (Dec 1, 2026): the recovery rework reply is recorded
    // on the job as an ok run, so the next stage review sees it.
    expect(first.state.jobs[0].runs).toHaveLength(1);
    expect(first.state.jobs[0].runs[0].status).toBe('ok');
    expect(first.state.jobs[0].runs[0].stage).toBe('build');
    expect(first.state.jobs[0].runs[0].agentId).toBe('agent-scout');
    expect(first.state.jobs[0].runs[0].output).toContain('Build fixed without the blocked path.');
    // Second tick: the 6h cooldown means no re-run.
    const second = await processDue(first.state, new Date(T0.getTime() + 2000), deps);
    expect(calls.map((c) => c.agentId)).toEqual(['agent-scout']);
    expect(second.state.jobs[0].status).toBe('awaiting_approval');
  });

  it('a job denied twice is skipped by recovery — it waits for a new need/dream cycle', async () => {
    const job = reviewableJob();
    const denied1 = decideApprovalByReviewer(
      requestApproval(job.id, job.name, 'build', 'Stage "build" needs a decision', T0.getTime()),
      'denied',
      'the build step touches a blocked path.',
      T0.getTime(),
    );
    const denied2 = decideApprovalByReviewer(
      requestApproval(job.id, job.name, 'build', 'Stage "build" needs a decision', T0.getTime() + 1000),
      'denied',
      'the build step still touches a blocked path.',
      T0.getTime() + 1000,
    );
    const parked: RunnerState = {
      ...emptyRunnerState(),
      agents: gateAgents(),
      jobs: [{ ...job, status: 'awaiting_approval' }],
      approvals: [denied1, denied2],
    };
    const calls: Array<{ agentId: string }> = [];
    const { state: out, fired } = await processDue(parked, T0, {
      dispatchPrompt: async (a: RunnerAgent) => {
        calls.push({ agentId: a.id });
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
    });
    expect(calls).toEqual([]);
    expect(fired.some((f) => f.includes('denied twice — recovery skipped'))).toBe(true);
    expect(out.jobs[0].status).toBe('awaiting_approval');
  });

  it('findStrandedAgents catches no-provider and dead-provider agents, not healthy ones', () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        agent('agent-atlas', 'Atlas'),
        agent('agent-scout', 'Scout'),
        agent('agent-pixel', 'Pixel'),
      ],
    };
    // Atlas: no provider. Scout: provider the registry does not know.
    // Pixel: a live provider.
    state.agents[0].provider = undefined;
    state.agents[1].provider = 'kilo-dead';
    state.agents[2].provider = 'pollinations';
    const found = findStrandedAgents(state, new Set(['pollinations', 'gemini', 'groq']));
    expect(found.map((a) => a.id)).toEqual(['agent-atlas', 'agent-scout']);
    // Without a registry the sweep still catches the no-provider case.
    expect(findStrandedAgents(state).map((a) => a.id)).toEqual(['agent-atlas']);
  });

  it('the stranded sweep dispatches the Provider Researcher once per agent per day', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        { ...agent('agent-provider-researcher', 'Provider Researcher'), provider: 'pollinations' },
        { ...agent('agent-atlas', 'Atlas'), provider: undefined },
        { ...agent('agent-scout', 'Scout'), provider: 'kilo-dead' },
        { ...agent('agent-pixel', 'Pixel'), provider: 'pollinations' },
      ],
    };
    let researcherCalls = 0;
    const deps = {
      dispatchPrompt: async (a: RunnerAgent, prompt: string) => {
        if (a.id === 'agent-provider-researcher') {
          researcherCalls += 1;
          expect(prompt).toContain('STRANDED-AGENT SWEEP');
          expect(prompt).toContain('Atlas');
          expect(prompt).toContain('Scout');
          expect(prompt).not.toContain('Pixel');
          return 'Reassigned Atlas to pollinations and Scout to blockrun-free.';
        }
        return 'should never run';
      },
      executeCommand: commandStub(),
      log: silentLog(),
      providerIds: ['pollinations', 'gemini', 'groq', 'blockrun-free'],
    };
    const first = await processDue(state, T0, deps);
    expect(researcherCalls).toBe(1);
    expect(Object.keys(first.state.strandedSweeps).sort()).toEqual(['agent-atlas', 'agent-scout']);
    const researcherMsgs = first.state.channelMessages.filter((m) => m.kind === 'researcher');
    expect(researcherMsgs).toHaveLength(1);
    // Second tick: the 24h cooldown means no re-dispatch.
    await processDue(first.state, new Date(T0.getTime() + 2000), deps);
    expect(researcherCalls).toBe(1);
  });

  it('the stranded sweep is skipped when the Provider Researcher itself cannot run', async () => {
    const state: RunnerState = {
      ...emptyRunnerState(),
      agents: [
        { ...agent('agent-provider-researcher', 'Provider Researcher'), provider: undefined },
        { ...agent('agent-atlas', 'Atlas'), provider: undefined },
      ],
    };
    const { fired } = await processDue(state, T0, {
      dispatchPrompt: async () => 'should never run',
      executeCommand: commandStub(),
      log: silentLog(),
      providerIds: ['pollinations'],
    });
    expect(fired.some((f) => f.includes('Provider Researcher itself has no provider'))).toBe(true);
  });

  it('triage and gate messages are pinned — cron chatter cannot bury them', () => {
    const state = emptyRunnerState();
    for (let i = 0; i < 210; i++) {
      recordChannelMessage(state, {
        channelId: 'conv-build-room',
        agentId: 'agent-ceo-assistant',
        agentName: 'CEO Assistant',
        kind: 'mention',
        text: `CEO priorities ${i}`,
      });
    }
    const pinned = recordChannelMessage(state, {
      channelId: 'conv-build-room',
      agentId: 'agent-triage',
      agentName: 'Triage Agent',
      kind: 'triage',
      text: 'Triage for denied build of "Reviewable job"',
    });
    for (let i = 0; i < 250; i++) {
      recordChannelMessage(state, {
        channelId: 'conv-build-room',
        agentId: 'agent-meeting-notes-specialist',
        agentName: 'Meeting Notes Specialist',
        kind: 'mention',
        text: `Meeting notes triage ${i}`,
      });
    }
    expect(state.channelMessages.some((m) => m.id === pinned.id)).toBe(true);
    expect(state.channelMessages.filter((m) => m.kind === 'triage')).toHaveLength(1);
    expect(state.channelMessages.length).toBeLessThanOrEqual(250);
  });

  it('low-risk fast path: docs work gets the marker, high-stakes work never does', () => {
    expect(isLowRiskReview('Documentation reference', 'document')).toBe(true);
    expect(isLowRiskReview('Docs guide', 'upgrade')).toBe(true);
    expect(isLowRiskReview('Release job', 'release')).toBe(false);
    expect(isLowRiskReview('Docs guide', 'upgrade', { spendsMoney: true })).toBe(false);
    expect(isLowRiskReview('Build job', 'build')).toBe(false);

    const docJob = createJob({
      name: 'Documentation reference',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [{ stage: 'document', agentId: 'agent-atlas', prompt: 'Write the doc.', expectedOutput: 'A doc.' }],
    });
    const docPrompt = stageReviewPrompt(docJob, currentStage(docJob)!, false);
    expect(docPrompt).toContain('LOW-RISK FAST PATH');
    expect(docPrompt).toContain('VERIFY BEFORE YOU DECIDE');
    expect(docPrompt).toContain('DOCS RULE');

    const releaseJob = createJob({
      name: 'Release job',
      channelId: 'conv-build-room',
      schedule: { kind: 'interval', everyMs: 1000 },
      stages: [{ stage: 'release', agentId: 'agent-atlas', prompt: 'Prepare the release.', expectedOutput: 'Release notes.' }],
    });
    const releasePrompt = stageReviewPrompt(releaseJob, currentStage(releaseJob)!, true);
    expect(releasePrompt).not.toContain('LOW-RISK FAST PATH');
    expect(releasePrompt).toContain('HIGH-STAKES');
    expect(releasePrompt).toContain('VERIFY BEFORE YOU DECIDE');
  });

  it('the brief compiler carries the working rules: stage always, small scope, verify, docs rule, act', () => {
    // The five standing rules live verbatim in BRIEF_STANDING_RULES
    // (the old optimizer prompt's rules, byte-for-byte) and the
    // compiler appends them to every brief.
    expect(BRIEF_STANDING_RULES).toContain('STAGE ALWAYS');
    expect(BRIEF_STANDING_RULES).toContain('staged patch, not a chat comment');
    expect(BRIEF_STANDING_RULES).toContain('25 tool iterations');
    expect(BRIEF_STANDING_RULES).toContain('VERIFY FIRST');
    expect(BRIEF_STANDING_RULES).toContain('DOCS RULE');
    expect(BRIEF_STANDING_RULES).toContain('trust ONLY a document you wrote yourself');
    expect(BRIEF_STANDING_RULES).toContain("ACT, DON'T DELIBERATE");
    expect(BRIEF_STANDING_RULES).toContain('deaf, dumb, or blind');

    const target = agent('agent-atlas', 'Atlas');
    const compiled = compileBrief(
      '@Atlas Draft the build plan for the next mem20 change, with exact steps.\nExpected output: a build plan.',
      target,
    );
    expect(compiled.ok).toBe(true);
    expect(compiled.briefs).toHaveLength(1);
    expect(compiled.briefs[0]).toContain('STAGE ALWAYS');
    expect(compiled.briefs[0]).toContain('25 tool iterations');
    expect(compiled.briefs[0]).toContain('VERIFY FIRST');
    expect(compiled.briefs[0]).toContain('DOCS RULE');
    expect(compiled.briefs[0]).toContain("ACT, DON'T DELIBERATE");

    const review = assignmentReviewPrompt('Update the docs reference page.', target);
    expect(review).toContain('VERIFY BEFORE YOU DECIDE');
    expect(review).toContain('DOCS RULE');
    expect(review).toContain('LOW-RISK FAST PATH');
    // The verdict format leads the prompt, and the verify rule is scoped
    // out for assignment reviews (a task prompt is not a finished output):
    // the Reviewer must decide, never go investigate the prompt's claims.
    expect(review).toContain('That line is your whole reply');
    expect(review).toContain('does NOT apply here');
    expect(review).toContain('Do not call repo_read');
    expect(review).toContain('DENY it with that reason');
    expect(review).not.toContain('Verify every claim against the real code');

    const highStakesReview = assignmentReviewPrompt('Spend $100 on ads and publish the announcement.', target);
    expect(highStakesReview).not.toContain('LOW-RISK FAST PATH');

    // The denial brief is built from a template, not an LLM: the
    // numbered issues, the original brief, the expected output, and
    // the rules are all in it, byte-deterministic.
    const denial = buildDenialBrief(
      {
        jobId: 'job-1',
        jobName: 'Reviewable job',
        stage: 'build',
        reason: 'the build step touches a blocked path.',
        failedAgentId: 'agent-atlas',
        plan: {
          stage: 'build',
          agentId: 'agent-atlas',
          prompt: 'Do the routine build step.',
          expectedOutput: 'Built.',
          contextStages: [],
          humanInput: false,
        },
      },
      'Minimal Change Engineer',
    );
    expect(denial).toContain('@Minimal Change Engineer');
    expect(denial).toContain('Fix stage "build" of job "Reviewable job"');
    expect(denial).toContain('the Reviewer denied it');
    expect(denial).toContain('1. the build step touches a blocked path.');
    expect(denial).toContain('Original brief: Do the routine build step.');
    expect(denial).toContain('Expected output: Built.');
    expect(denial).toContain('Rules: STAGE ALWAYS');
  });
});

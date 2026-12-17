import { describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import http from 'node:http';
import { AddressInfo } from 'node:net';
import {
  buildAgentRequest,
  DISPATCH_TIMEOUT_MS,
  dispatchPromptToAgent,
  emptyRunnerState,
  executeAllowedCommand,
  loadRunnerState,
  mergeRunnerState,
  parseAgentReply,
  processDue,
  roomContextBlock,
  saveRunnerState,
  sendStuckJobToDreamz,
  withRoomContext,
  type CommandResult,
  type RunnerAgent,
  type RunnerState,
} from '../../scripts/runner-lib';
import { createJob, repoCheckTemplate, type ProductJob } from './jobs';
import { type ApprovalRequest } from './governance';

const T0 = 1_700_000_000_000;

function cmdJob(overrides: Partial<ProductJob> = {}): ProductJob {
  return createJob({
    name: 'cmd job',
    channelId: 'conv-build-room',
    workdir: process.cwd(),
    allowedCommands: [
      ['node', '--version'],
      ['echo', 'a; echo pwned'],
      ['node', '-e', 'setTimeout(()=>{},30000)'],
    ],
    stages: [
      {
        stage: 'implement',
        agentId: 'agent-atlas',
        prompt: 'Check the version.',
        expectedOutput: 'The node version.',
        command: { argv: ['node', '--version'] },
      },
    ],
    ...overrides,
  });
}

describe('executeAllowedCommand — the real executor', () => {
  it('runs an allowlisted command and captures its output', async () => {
    const job = cmdJob();
    const result = await executeAllowedCommand(job, ['node', '--version']);
    expect(result.ok).toBe(true);
    expect(result.blocked).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.output).toMatch(/^v\d+\.\d+\.\d+/);
  });

  it('refuses a command that is not on the allowlist — nothing is spawned', async () => {
    const job = cmdJob();
    const result = await executeAllowedCommand(job, ['node', '-e', 'console.log("pwned")']);
    expect(result.ok).toBe(false);
    expect(result.blocked).toBe(true);
    expect(result.blockedReason).toMatch(/not on job "cmd job"'s allowlist/);
    expect(result.output).toBe('');
    expect(result.exitCode).toBeNull();
  });

  it('passes argv literally — shell metacharacters are data, not commands', async () => {
    const job = cmdJob();
    const result = await executeAllowedCommand(job, ['echo', 'a; echo pwned']);
    expect(result.ok).toBe(true);
    // If a shell had run this, the output would be two lines ("a" and "pwned").
    // argv passing prints the argument verbatim, on one line.
    expect(result.output.trim()).toBe('a; echo pwned');
  });

  it('times out a hung command and reports it', async () => {
    const job = cmdJob();
    const result = await executeAllowedCommand(job, ['node', '-e', 'setTimeout(()=>{},30000)'], {
      timeoutMs: 500,
    });
    expect(result.ok).toBe(false);
    expect(result.timedOut).toBe(true);
    expect(result.blocked).toBe(false);
  });

  it('reports a failing command with its output and exit code', async () => {
    const job = createJob({
      name: 'fail job',
      channelId: 'c',
      workdir: process.cwd(),
      allowedCommands: [['node', '-e', 'console.error("boom"); process.exit(3)']],
      stages: [
        {
          stage: 'implement',
          agentId: 'a',
          prompt: 'p',
          expectedOutput: 'e',
          command: { argv: ['node', '-e', 'console.error("boom"); process.exit(3)'] },
        },
      ],
    });
    const result = await executeAllowedCommand(job, ['node', '-e', 'console.error("boom"); process.exit(3)']);
    expect(result.ok).toBe(false);
    expect(result.exitCode).toBe(3);
    expect(result.output).toContain('boom');
  });
});

describe('dispatchPromptToAgent — the HTTP transport', () => {
  it('defaults the dispatch timeout to 600s (Jesse, Dec 4 2026 — the runner aborts, not fetch’s 300s headers timeout)', () => {
    expect(DISPATCH_TIMEOUT_MS).toBe(600_000);
  });

  it('parses every reply shape the browser accepts', () => {
    expect(parseAgentReply('plain')).toBe('plain');
    expect(parseAgentReply({ reply: 'r' })).toBe('r');
    expect(parseAgentReply({ text: 't' })).toBe('t');
    expect(parseAgentReply({ choices: [{ message: { content: 'c' } }] })).toBe('c');
    expect(parseAgentReply({ delta: { content: 'd' } })).toBe('d');
    expect(parseAgentReply({ content: [{ type: 'text', text: 'b' }] })).toBe('b');
    expect(() => parseAgentReply({})).toThrow(/did not contain readable text/);
    expect(() => parseAgentReply(null)).toThrow();
  });

  it('POSTs the documented wire format and returns the reply', async () => {
    const { url, lastBody, close } = await startEchoServer();
    try {
      const agent: RunnerAgent = {
        id: 'agent-atlas',
        name: 'Atlas',
        endpointUrl: url,
        model: 'test',
        systemPrompt: 'Be Atlas.',
      };
      const reply = await dispatchPromptToAgent(agent, 'Hello', 'conv-build-room');
      expect(reply).toBe('Atlas here. You said: "Hello".');
      const body = lastBody() as {
        agent: { name: string };
        messages: Array<{ content: string }>;
        directed: boolean;
      };
      expect(body.agent.name).toBe('Atlas');
      expect(body.messages[0].content).toBe('Hello');
      expect(body.directed).toBe(true);
    } finally {
      close();
    }
  });
});

/** Minimal local HTTP server for the dispatch test (no test-framework server). */
function startEchoServer(): Promise<{
  url: string;
  lastBody: () => unknown;
  close: () => void;
}> {
  let lastBody: unknown = null;
  const server = http.createServer((req, res) => {
    let data = '';
    req.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf-8');
    });
    req.on('end', () => {
      try {
        lastBody = JSON.parse(data || '{}');
      } catch {
        lastBody = data;
      }
      const body = lastBody as { messages?: Array<{ content?: string }> };
      const msgs = body.messages ?? [];
      const last = msgs.length > 0 ? msgs[msgs.length - 1]?.content ?? '' : '';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ reply: `Atlas here. You said: "${last}".` }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      resolve({
        url: `http://127.0.0.1:${port}/chat`,
        lastBody: () => lastBody,
        close: () => server.close(),
      });
    });
  });
}

describe('processDue — one headless tick', () => {
  function baseState(job: ProductJob, approvals: ApprovalRequest[] = []): RunnerState {
    const state = emptyRunnerState();
    state.agents = [
      { id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' },
    ];
    state.jobs = [job];
    state.approvals = approvals;
    return state;
  }

  function intervalJob(): ProductJob {
    return createJob({
      name: 'interval job',
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-atlas', prompt: 'Design it.', expectedOutput: 'A design.' },
        { stage: 'build', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.', contextStages: ['design'] },
      ],
      schedule: { kind: 'interval', everyMs: 60_000 },
    });
  }

  it('dispatches a due prompt stage and records the reply as its output', async () => {
    const calls: Array<{ agent: string; prompt: string }> = [];
    const { state } = await processDue(baseState(intervalJob()), new Date(T0), {
      dispatchPrompt: async (agent, prompt) => {
        calls.push({ agent: agent.name, prompt });
        return 'The design: three modules.';
      },
      executeCommand: async () => {
        throw new Error('should not execute for a prompt stage');
      },
      log: () => {},
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].agent).toBe('Atlas');
    expect(calls[0].prompt).toContain('Design it.');
    const job = state.jobs[0];
    expect(job.runs).toHaveLength(1);
    expect(job.runs[0].status).toBe('ok');
    expect(job.runs[0].output).toBe('The design: three modules.');
    expect(job.currentStageIndex).toBe(1);
  });

  it('a dreamwork job dispatches before a mundane job, whatever their file order', async () => {
    const mundane = intervalJob();
    const dreamwork = createJob({
      name: 'dreamwork test thing',
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-atlas', prompt: 'Dreamwork design.', expectedOutput: 'A dreamwork design.' },
      ],
      schedule: { kind: 'interval', everyMs: 60_000 },
    });
    dreamwork.id = 'job-dreamwork-test-thing';
    const state = baseState(mundane);
    state.jobs = [mundane, dreamwork];
    const calls: string[] = [];
    const { state: out } = await processDue(state, new Date(T0), {
      // One slot on purpose: with two open, both jobs would start and
      // the test could not tell which went first.
      maxJobsPerTick: 1,
      dispatchPrompt: async (agent, prompt) => {
        calls.push(`${agent.id}|${prompt}`);
        return 'The dreamwork design: one module.';
      },
      executeCommand: async () => {
        throw new Error('should not execute for a prompt stage');
      },
      log: () => {},
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Dreamwork design.');
    // A one-stage recurring job auto-resets on completion, so its run
    // history is cleared — the completed run survives in
    // lastCompletedRun and the cycle counter advances. The mundane job
    // never started.
    const started = out.jobs.find((j) => j.id === 'job-dreamwork-test-thing');
    expect(started?.cyclesCompleted).toBe(1);
    expect(started?.lastCompletedRun).toBeTruthy();
    expect(started?.runs).toHaveLength(0);
    const waiting = out.jobs.find((j) => j.id === mundane.id);
    expect(waiting?.runs).toHaveLength(0);
    expect(waiting?.cyclesCompleted).toBe(0);
  });

  it('further along first (Jesse, Dec 4 2026): a stage-1 dreamwork job is picked before stage-0 dreamwork jobs', async () => {
    // The queue backlog: all 87 dreamwork jobs due at once, 6 slots per
    // tick, so a job at build sat buried behind dozens of design-stage
    // jobs and never got a slot. Within dreamwork, higher
    // currentStageIndex goes first (closer to live); dreamwork still
    // beats mundane at any stage.
    function twoStage(id: string, atStage: 0 | 1): ProductJob {
      const job = createJob({
        name: id,
        channelId: 'conv-build-room',
        stages: [
          { stage: 'design', agentId: 'agent-atlas', prompt: `${id} design.`, expectedOutput: 'A design.' },
          { stage: 'build', agentId: 'agent-atlas', prompt: `${id} build.`, expectedOutput: 'A build.', contextStages: ['design'] },
        ],
        schedule: { kind: 'interval', everyMs: 60_000 },
      });
      job.id = id;
      if (atStage === 1) {
        job.currentStageIndex = 1;
        job.runs = [{
          id: 'run-design', jobId: id, stage: 'design', agentId: 'agent-atlas',
          prompt: `${id} design.`, status: 'ok', output: 'The design.',
          conversationId: 'conv-build-room', messageId: null,
          startedAt: T0 - 60_000, finishedAt: T0 - 30_000,
          blockedReason: null, approvalId: null, kind: 'prompt',
        }];
      }
      return job;
    }
    // File order deliberately puts the mundane stage-1 job first and
    // the dreamwork stage-1 job last — the sort, not the file, decides.
    const state = baseState(twoStage('job-mundane-late', 1));
    state.jobs = [
      twoStage('job-mundane-late', 1),
      twoStage('job-dreamwork-early', 0),
      twoStage('job-dreamwork-late', 1),
    ];
    const calls: string[] = [];
    const { state: out } = await processDue(state, new Date(T0), {
      // One slot on purpose: only the first job in the sorted order starts.
      maxJobsPerTick: 1,
      dispatchPrompt: async (_agent, prompt) => {
        calls.push(prompt);
        return 'done.';
      },
      executeCommand: async () => {
        throw new Error('should not execute for a prompt stage');
      },
      log: () => {},
    });
    // The stage-1 dreamwork job won the only slot: dreamwork beats
    // mundane (even a stage-1 mundane job listed first), and within
    // dreamwork stage 1 beats stage 0. The winner completed its cycle
    // (a 2-stage job finishing build auto-resets, clearing runs into
    // lastCompletedRun); the losers never started.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('job-dreamwork-late build.');
    const late = out.jobs.find((j) => j.id === 'job-dreamwork-late');
    expect(late?.cyclesCompleted).toBe(1);
    expect(late?.lastCompletedRun).toBeTruthy();
    expect(out.jobs.find((j) => j.id === 'job-dreamwork-early')?.cyclesCompleted).toBe(0);
    expect(out.jobs.find((j) => j.id === 'job-dreamwork-early')?.runs).toHaveLength(0);
    expect(out.jobs.find((j) => j.id === 'job-mundane-late')?.cyclesCompleted).toBe(0);
    expect(out.jobs.find((j) => j.id === 'job-mundane-late')?.runs).toHaveLength(1);
  });

  it('a gated stage asks the Reviewer and dispatches nothing to the worker until it is approved', async () => {
    const job = createJob({
      name: 'gated job',
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-atlas', prompt: 'p', expectedOutput: 'e' },
        { stage: 'release', agentId: 'agent-atlas', prompt: 'p', expectedOutput: 'e' },
      ],
      schedule: { kind: 'interval', everyMs: 60_000 },
    });
    const calls: string[] = [];
    const deps = {
      dispatchPrompt: async (agent: RunnerAgent) => {
        calls.push(agent.id);
        if (agent.id === 'agent-reviewer') return 'APPROVE: release notes verified.';
        return 'done';
      },
      executeCommand: async (): Promise<CommandResult> => {
        throw new Error('no commands here');
      },
      log: () => {},
    };
    // First tick: design runs.
    let out = await processDue(baseState(job), new Date(T0), deps);
    expect(calls).toHaveLength(1);
    // Second tick (after the interval): release is gated and no Reviewer
    // is configured — nothing is dispatched, no approval request is
    // filed, and the job parks as a config error.
    out = await processDue(out.state, new Date(T0 + 61_000), deps);
    expect(calls).toHaveLength(1);
    expect(out.state.approvals).toHaveLength(0);
    expect(out.state.jobs[0].status).toBe('awaiting_approval');
    expect(out.state.jobs[0].runs).toHaveLength(1);
    expect(out.fired.some((f) => f.includes('NO REVIEWER CONFIGURED'))).toBe(true);
    // Third tick with a Reviewer configured: the Reviewer approves, the
    // release runs, and the approval is consumed.
    const withReviewer: RunnerState = {
      ...out.state,
      agents: [
        ...out.state.agents,
        { id: 'agent-reviewer', name: 'Reviewer', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' },
      ],
    };
    out = await processDue(withReviewer, new Date(T0 + 123_000), deps);
    expect(calls).toEqual(['agent-atlas', 'agent-reviewer', 'agent-atlas']);
    // Interval-scheduled: finishing auto-resets to a fresh cycle.
    expect(out.state.jobs[0].status).toBe('active');
    expect(out.state.jobs[0].currentStageIndex).toBe(0);
    expect(out.state.jobs[0].cyclesCompleted).toBe(1);
    expect(out.state.approvals).toHaveLength(1);
    expect(out.state.approvals[0].status).toBe('approved');
    expect(out.state.approvals[0].decidedBy).toBe('reviewer');
    expect(out.state.approvals[0].consumedAt).not.toBeNull();
  });

  it('runs the Nightly chain end to end: design → implement → Reviewer-approved push → document', async () => {
    const job = repoCheckTemplate({
      channelId: 'conv-build-room',
      agentId: 'agent-atlas',
      workdir: process.cwd(),
      schedule: { kind: 'interval', everyMs: 60_000 },
    });
    const state = baseState(job);
    state.agents.push({
      id: 'agent-reviewer',
      name: 'Reviewer',
      endpointUrl: 'http://127.0.0.1:9/chat',
      model: 'test',
      systemPrompt: '',
    });
    const executed: string[][] = [];
    const deps = {
      dispatchPrompt: async (a: RunnerAgent) => {
        if (a.id === 'agent-reviewer') return 'APPROVE: no patch staged, nothing to push — safe.';
        return 'NO-CHANGE: nothing verifiably wrong.';
      },
      executeCommand: async (_j: ProductJob, argv: string[]): Promise<CommandResult> => {
        executed.push(argv);
        return {
          ok: true,
          exitCode: 0,
          output: 'NOTHING-TO-PUSH: no staged patch',
          timedOut: false,
          blocked: false,
          blockedReason: null,
        };
      },
      log: () => {},
    };
    // Tick 1: design (prompt). Tick 2: implement (prompt, NO-CHANGE).
    let out = await processDue(state, new Date(T0), deps);
    expect(out.state.jobs[0].currentStageIndex).toBe(1);
    out = await processDue(out.state, new Date(T0 + 61_000), deps);
    expect(out.state.jobs[0].currentStageIndex).toBe(2);
    expect(out.state.jobs[0].runs[1].output).toContain('NO-CHANGE');
    // Tick 3: the push stage is gated — the Reviewer approves in the same
    // tick (decidedBy 'reviewer'), the allowlisted push command executes,
    // and the approval is consumed on success.
    out = await processDue(out.state, new Date(T0 + 122_000), deps);
    expect(executed).toEqual([['sudo', '/opt/teamz-runner/push-mem20.py']]);
    expect(out.state.approvals).toHaveLength(1);
    expect(out.state.approvals[0].status).toBe('approved');
    expect(out.state.approvals[0].decidedBy).toBe('reviewer');
    expect(out.state.approvals[0].stage).toBe('upgrade');
    expect(out.state.approvals[0].consumedAt).not.toBeNull();
    expect(out.state.jobs[0].runs[2].kind).toBe('command');
    expect(out.state.jobs[0].runs[2].output).toContain('NOTHING-TO-PUSH');
    expect(out.state.jobs[0].currentStageIndex).toBe(3);
    // Tick 4: document records the push (or its absence) and the cycle
    // ends — the interval-scheduled job auto-resets to a fresh cycle.
    out = await processDue(out.state, new Date(T0 + 183_000), deps);
    expect(out.state.jobs[0].status).toBe('active');
    expect(out.state.jobs[0].currentStageIndex).toBe(0);
    expect(out.state.jobs[0].cyclesCompleted).toBe(1);
  });

  it('a failed prompt dispatch is recorded as a failed run, sent to Dreamz, and parked — not retried next tick (Jesse, Dec 4 2026)', async () => {
    let attempts = 0;
    const deps = {
      dispatchPrompt: async () => {
        attempts++;
        if (attempts === 1) throw new Error('endpoint down');
        return 'Recovered design.';
      },
      executeCommand: async (): Promise<CommandResult> => {
        throw new Error('no commands here');
      },
      log: () => {},
    };
    let out = await processDue(baseState(intervalJob()), new Date(T0), deps);
    expect(out.state.jobs[0].runs[0].status).toBe('failed');
    expect(out.state.jobs[0].currentStageIndex).toBe(0);
    // Stuck-job rule: the failed dispatch parks the job (never
    // auto-resumed) so it cannot tight-loop; the machine moves on.
    expect(out.state.jobs[0].status).toBe('paused');
    expect(out.fired.some((l) => l.includes('STUCK') && l.includes('parked'))).toBe(true);
    out = await processDue(out.state, new Date(T0 + 61_000), deps);
    expect(attempts).toBe(1);
    expect(out.state.jobs[0].runs).toHaveLength(1);
    expect(out.state.jobs[0].status).toBe('paused');
    expect(out.state.jobs[0].currentStageIndex).toBe(0);
  });

  it('checkpoints state after each dispatch, so a mid-tick interruption loses at most the dispatch in flight', async () => {
    // Two prompt crons due in the same tick. The first dispatch
    // completes; the second dispatch is where the tick "dies". A real
    // kill is a dead process, not an exception — so the test models it
    // by reloading the LAST checkpoint written before the second
    // dispatch started, i.e. exactly what would be on disk if the
    // process had died mid-dispatch. The completed first dispatch must
    // already be there; the in-flight second one must be in the
    // in-flight ledger (checkpointed BEFORE its provider call), so the
    // next process resumes it under the same idempotency key — never
    // lost, never duplicated (lossless-work bylaw, Dec 17, 2026).
    const state = emptyRunnerState();
    state.agents = [
      { id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' },
    ];
    state.cronJobs = [
      {
        id: 'cron-1',
        name: 'first',
        schedule: '*/15 * * * *',
        type: 'prompt',
        target: 'First prompt.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        enabled: true,
        lastRunAt: null,
        runs: [],
      },
      {
        id: 'cron-2',
        name: 'second',
        schedule: '0 * * * *',
        type: 'prompt',
        target: 'Second prompt.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        enabled: true,
        lastRunAt: null,
        runs: [],
      },
    ];
    const checkpoints: RunnerState[] = [];
    let checkpointsBeforeSecondDispatch = -1;
    let calls = 0;
    await processDue(state, new Date(2026, 10, 25, 7, 0), {
      dispatchPrompt: async () => {
        calls += 1;
        if (calls === 2) {
          checkpointsBeforeSecondDispatch = checkpoints.length;
          throw new Error('tick killed mid-dispatch');
        }
        return 'reply one';
      },
      executeCommand: async () => {
        throw new Error('no commands here');
      },
      log: () => {},
      onCheckpoint: (s) => {
        checkpoints.push(structuredClone(s));
      },
    });
    expect(calls).toBe(2);
    expect(checkpointsBeforeSecondDispatch).toBeGreaterThan(0);
    // At least one checkpoint per dispatch — the tick-end save alone
    // would have produced zero.
    expect(checkpoints.length).toBeGreaterThanOrEqual(2);
    // The checkpoint taken right after the first dispatch already has
    // its lastRunAt on disk, before the run record is even written.
    expect(checkpoints[0].cronJobs[0].lastRunAt).toBe(new Date(2026, 10, 25, 7, 0).getTime());
    // Reload the last checkpoint from before the second dispatch
    // started, through the real disk round-trip.
    const dir = mkdtempSync(join(tmpdir(), 'teamz-checkpoint-'));
    try {
      const path = join(dir, 'state.json');
      saveRunnerState(path, checkpoints[checkpointsBeforeSecondDispatch - 1]);
      const reloaded = loadRunnerState(path).state;
      expect(reloaded.cronJobs[0].runs).toHaveLength(1);
      expect(reloaded.cronJobs[0].runs[0].ok).toBe(true);
      expect(reloaded.cronJobs[0].runs[0].detail).toContain('reply one');
      expect(reloaded.channelMessages.some((m) => m.kind === 'cron' && m.text === 'reply one')).toBe(true);
      // The in-flight dispatch is ledgered before its provider call:
      // lastRunAt advanced, no run record yet, and a resumable entry
      // carrying the exact prompt and idempotency key.
      expect(reloaded.cronJobs[1].lastRunAt).toBe(new Date(2026, 10, 25, 7, 0).getTime());
      expect(reloaded.cronJobs[1].runs).toHaveLength(0);
      const entry = reloaded.inFlightDispatches.find((e) => e.refId === 'cron-2');
      expect(entry).toBeTruthy();
      expect(entry!.kind).toBe('cron');
      expect(entry!.prompt).toContain('Second prompt.');
      expect(entry!.attempts).toBe(1);
      expect(entry!.key).toBeTruthy();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a due trigger dispatches, and a cron command job is refused', async () => {
    const state = emptyRunnerState();
    state.agents = [
      { id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' },
    ];
    state.triggers = [
      {
        id: 'trg-1',
        channelId: 'conv-build-room',
        agentId: 'agent-atlas',
        prompt: 'Ping',
        everyMs: 60_000,
        lastRunAt: null,
        enabled: true,
      },
    ];
    state.cronJobs = [
      {
        id: 'cron-1',
        name: 'shell thing',
        schedule: '0 7 * * *',
        type: 'command',
        target: 'rm -rf /',
        enabled: true,
        lastRunAt: null,
        runs: [],
      },
    ];
    const calls: string[] = [];
    const out = await processDue(state, new Date(2026, 10, 25, 7, 0), {
      dispatchPrompt: async () => {
        calls.push('trigger');
        return 'pong';
      },
      executeCommand: async () => {
        throw new Error('cron commands must never reach the executor');
      },
      log: () => {},
    });
    expect(calls).toEqual(['trigger']);
    expect(out.state.triggers[0].lastRunAt).toBe(new Date(2026, 10, 25, 7, 0).getTime());
    expect(out.state.cronJobs[0].runs).toHaveLength(1);
    expect(out.state.cronJobs[0].runs[0].ok).toBe(false);
    expect(out.state.cronJobs[0].runs[0].detail).toMatch(/no per-job allowlist/);
  });
});

describe('runner state file', () => {
  it('round-trips through disk, dropping invalid entries with warnings', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-runner-'));
    try {
      const path = join(dir, 'state.json');
      const state = emptyRunnerState();
      state.agents = [{ id: 'a', name: 'Atlas', endpointUrl: 'http://127.0.0.1:8001/chat' }];
      state.jobs = [repoCheckTemplate({ channelId: 'c', agentId: 'a', workdir: '/srv/mem20' })];
      saveRunnerState(path, state);
      const loaded = loadRunnerState(path);
      expect(loaded.warnings).toEqual([]);
      expect(loaded.state.agents).toHaveLength(1);
      expect(loaded.state.jobs[0].name).toBe('Nightly repo check');
      // A corrupt job is dropped, not repaired; the rest survives.
      const raw = JSON.parse(readFileSync(path, 'utf-8')) as Record<string, unknown>;
      raw.jobs = [
        ...(raw.jobs as unknown[]),
        { id: 'bad', name: 'broken', stages: [{ stage: 'teleport' }] },
      ];
      writeFileSync(path, JSON.stringify(raw));
      const loaded2 = loadRunnerState(path);
      expect(loaded2.state.jobs).toHaveLength(1);
      expect(loaded2.warnings.length).toBeGreaterThan(0);
      // A missing file is an empty state; a malformed file is an error.
      expect(loadRunnerState(join(dir, 'missing.json')).state).toEqual(emptyRunnerState());
      writeFileSync(path, '{not json');
      expect(() => loadRunnerState(path)).toThrow(/cannot parse/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('the shipped example state loads cleanly', () => {
    const loaded = loadRunnerState(new URL('../../scripts/runner-state.example.json', import.meta.url).pathname);
    expect(loaded.warnings).toEqual([]);
    expect(loaded.state.jobs).toHaveLength(1);
    expect(loaded.state.jobs[0].name).toBe('Nightly repo check');
  });
});

describe('skills and permissions (teamz #24)', () => {
  it('loadRunnerState preserves an agent skills and permissions through disk', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-runner-skills-'));
    try {
      const path = join(dir, 'state.json');
      const state = emptyRunnerState();
      state.agents = [
        {
          id: 'a',
          name: 'Atlas',
          endpointUrl: 'http://127.0.0.1:8001/chat',
          skills: [{ key: 'testing', label: 'Testing', level: 5 }],
          permissions: ['wikipedia', 'calculator'],
        },
      ];
      saveRunnerState(path, state);
      const loaded = loadRunnerState(path);
      expect(loaded.warnings).toEqual([]);
      expect(loaded.state.agents[0].skills).toEqual([{ key: 'testing', label: 'Testing', level: 5 }]);
      expect(loaded.state.agents[0].permissions).toEqual(['wikipedia', 'calculator']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('buildAgentRequest sends skills and permissions to the endpoint', () => {
    const agent: RunnerAgent = {
      id: 'a',
      name: 'Atlas',
      endpointUrl: 'http://127.0.0.1:8001/chat',
      skills: [{ key: 'testing', label: 'Testing', level: 5 }],
      permissions: ['wikipedia', 'shell'],
    };
    const req = buildAgentRequest(agent, 'hi', 'conv-build-room') as {
      agent: { skills: unknown; permissions: unknown };
    };
    expect(req.agent.skills).toEqual([{ key: 'testing', label: 'Testing', level: 5 }]);
    expect(req.agent.permissions).toEqual(['wikipedia', 'shell']);
  });

  it('buildAgentRequest sends empty lists when the agent has none', () => {
    const agent: RunnerAgent = { id: 'a', name: 'Atlas', endpointUrl: 'http://127.0.0.1:8001/chat' };
    const req = buildAgentRequest(agent, 'hi', 'conv-build-room') as {
      agent: { skills: unknown; permissions: unknown };
    };
    expect(req.agent.skills).toEqual([]);
    expect(req.agent.permissions).toEqual([]);
  });

  it('buildAgentRequest passes the stated iteration budget through (Jesse, Dec 4, 2026)', () => {
    const agent: RunnerAgent = {
      id: 'agent-minimal-change-engineer',
      name: 'Minimal Change Engineer',
      endpointUrl: 'http://127.0.0.1:8897/chat',
      maxIterations: 500,
      statedMaxIterations: 100,
    };
    const req = buildAgentRequest(agent, 'hi', 'conv-build-room') as {
      agent: { maxIterations: unknown; statedMaxIterations: unknown };
    };
    expect(req.agent.maxIterations).toBe(500);
    expect(req.agent.statedMaxIterations).toBe(100);
  });

  it('buildAgentRequest sends null iteration budgets when the agent has none', () => {
    const agent: RunnerAgent = { id: 'a', name: 'Atlas', endpointUrl: 'http://127.0.0.1:8001/chat' };
    const req = buildAgentRequest(agent, 'hi', 'conv-build-room') as {
      agent: { maxIterations: unknown; statedMaxIterations: unknown };
    };
    expect(req.agent.maxIterations).toBeNull();
    expect(req.agent.statedMaxIterations).toBeNull();
  });
});

describe('room context in the dispatch prompt (teamz #30)', () => {
  const messages = [
    { channelId: 'conv-build-room', kind: 'assignment', agentName: 'Orchestrator', text: 'Build the shop page.' },
    { channelId: 'conv-other', kind: 'chat', agentName: 'Someone', text: 'Not this room.' },
    { channelId: 'conv-build-room', kind: 'triage', agentName: 'Triage', text: 'Denied work needs a new home.' },
  ];

  it('roomContextBlock keeps only this channel, most recent last, excerpted', () => {
    expect(roomContextBlock(messages, 'conv-build-room')).toBe(
      '[assignment] Orchestrator: Build the shop page.\n[triage] Triage: Denied work needs a new home.',
    );
    expect(roomContextBlock(messages, 'conv-other')).toBe('[chat] Someone: Not this room.');
    expect(roomContextBlock([], 'conv-build-room')).toBe('');
    expect(roomContextBlock(messages, 'conv-build-room', 1)).toBe('[triage] Triage: Denied work needs a new home.');
    const long = [{ channelId: 'conv-build-room', kind: 'chat', agentName: 'A', text: 'x'.repeat(200) }];
    expect(roomContextBlock(long, 'conv-build-room')).toBe(`[chat] A: ${'x'.repeat(130)}…`);
  });

  it('withRoomContext appends the block only for Build Room prompts without their own context', () => {
    const withRoom = withRoomContext('Triage the room.', 'conv-build-room', messages);
    expect(withRoom).toContain('Recent Build Room messages (as of this dispatch');
    expect(withRoom).toContain('[assignment] Orchestrator: Build the shop page.');
    expect(withRoom).toContain('for denied work and gate items, call room_read');
    // Other channels: untouched.
    expect(withRoomContext('Triage the room.', 'conv-other', messages)).toBe('Triage the room.');
    // A product stage already carries its own context: untouched.
    expect(
      withRoomContext('Stage "build": Build it.\n\n[runner context: job id "j", stage "build", channel "conv-build-room"]', 'conv-build-room', messages),
    ).not.toContain('Recent Build Room messages');
    // A Reviewer prompt already carries reviewContext: untouched.
    expect(withRoomContext('REVIEW REQUEST — decide this stage.', 'conv-build-room', messages)).toBe(
      'REVIEW REQUEST — decide this stage.',
    );
    // An empty room: untouched.
    expect(withRoomContext('Triage the room.', 'conv-build-room', [])).toBe('Triage the room.');
  });

  it('a due Build Room cron dispatch carries the room block; a stage dispatch does not', async () => {
    const state = emptyRunnerState();
    state.agents = [{ id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' }];
    state.channelMessages = messages as never;
    state.cronJobs = [
      {
        id: 'cron-triage',
        name: 'triage',
        schedule: '*/15 * * * *',
        type: 'prompt',
        target: 'Triage the room.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        enabled: true,
        lastRunAt: null,
        runs: [],
      } as never,
    ];
    const prompts: string[] = [];
    await processDue(state, new Date(2026, 10, 25, 7, 0), {
      dispatchPrompt: async (_agent, prompt) => {
        prompts.push(prompt);
        return 'done';
      },
      executeCommand: async () => {
        throw new Error('no commands here');
      },
      log: () => {},
    });
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain('Recent Build Room messages (as of this dispatch');
    expect(prompts[0]).toContain('[assignment] Orchestrator: Build the shop page.');
  });
});

describe('mergeRunnerState — overlapping ticks (Jesse, Dec 4 2026)', () => {
  function testJob(id: string, name: string): ProductJob {
    const job = createJob({
      name,
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-backend-architect', prompt: 'Design it.', expectedOutput: 'A design.' },
      ],
    });
    job.id = id;
    return job;
  }

  it('merges only this tick’s changes and never clobbers another tick’s work', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-merge-'));
    try {
      const path = join(dir, 'state.json');
      const baseline = emptyRunnerState();
      baseline.jobs = [testJob('job-a', 'A'), testJob('job-d', 'D')];
      baseline.channelMessages = [
        { id: 'm1', channelId: 'conv-build-room', agentId: 'a', agentName: 'A', kind: 'gate', text: 'first', ts: 1 },
      ];
      saveRunnerState(path, baseline);

      // Tick 1's in-memory state: changes job A, leaves job D alone,
      // adds job B and a channel message, touches strandedSweeps.
      const incoming: RunnerState = JSON.parse(JSON.stringify(baseline));
      const jobA = incoming.jobs.find((j) => j.id === 'job-a')!;
      jobA.name = 'A-tick1';
      jobA.status = 'paused';
      incoming.jobs.push(testJob('job-b', 'B'));
      incoming.channelMessages.push({
        id: 'm3',
        channelId: 'conv-build-room',
        agentId: 'a',
        agentName: 'A',
        kind: 'gate',
        text: 'tick1 msg',
        ts: 3,
      });
      incoming.strandedSweeps = { 'agent-x': 123 };

      // Tick 2 already wrote to disk: changed job D, changed job A
      // differently, added job C and a channel message, touched
      // triageRecovery (which tick 1 never touched).
      const disk = loadRunnerState(path).state;
      disk.jobs.find((j) => j.id === 'job-a')!.name = 'A-tick2';
      disk.jobs.find((j) => j.id === 'job-d')!.name = 'D-tick2';
      disk.jobs.push(testJob('job-c', 'C'));
      disk.channelMessages.push({
        id: 'm2',
        channelId: 'conv-build-room',
        agentId: 'a',
        agentName: 'A',
        kind: 'gate',
        text: 'tick2 msg',
        ts: 2,
      });
      disk.triageRecovery = { 'job-y': 456 };
      saveRunnerState(path, disk);

      mergeRunnerState(path, incoming, baseline);
      const merged = loadRunnerState(path).state;

      // Tick 1's change to A wins (it changed A vs baseline).
      expect(merged.jobs.find((j) => j.id === 'job-a')!.name).toBe('A-tick1');
      expect(merged.jobs.find((j) => j.id === 'job-a')!.status).toBe('paused');
      // Tick 2's change to D survives (tick 1 never touched D).
      expect(merged.jobs.find((j) => j.id === 'job-d')!.name).toBe('D-tick2');
      // Both ticks' new jobs survive.
      expect(merged.jobs.map((j) => j.id).sort()).toEqual(['job-a', 'job-b', 'job-c', 'job-d']);
      // Channel messages are append-only and deduped by id.
      expect(merged.channelMessages.map((m) => m.id).sort()).toEqual(['m1', 'm2', 'm3']);
      // Touched top-level key comes from incoming; untouched stays disk's.
      expect(merged.strandedSweeps).toEqual({ 'agent-x': 123 });
      expect(merged.triageRecovery).toEqual({ 'job-y': 456 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('never deletes a job another tick added that this tick never saw', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-merge-'));
    try {
      const path = join(dir, 'state.json');
      const baseline = emptyRunnerState();
      baseline.jobs = [testJob('job-e', 'E')];
      saveRunnerState(path, baseline);
      // This tick's incoming state dropped job E (it never saw it).
      const incoming: RunnerState = JSON.parse(JSON.stringify(baseline));
      incoming.jobs = [];
      mergeRunnerState(path, incoming, baseline);
      expect(loadRunnerState(path).state.jobs.map((j) => j.id)).toEqual(['job-e']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('with no other tick writing, the merge is exactly a plain save', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-merge-'));
    try {
      const path = join(dir, 'state.json');
      const baseline = emptyRunnerState();
      baseline.jobs = [testJob('job-a', 'A')];
      saveRunnerState(path, baseline);
      const incoming: RunnerState = JSON.parse(JSON.stringify(baseline));
      incoming.jobs[0].name = 'A-changed';
      mergeRunnerState(path, incoming, baseline);
      const merged = loadRunnerState(path).state;
      expect(merged.jobs).toHaveLength(1);
      expect(merged.jobs[0].name).toBe('A-changed');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to a plain save when the disk state is corrupt', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-merge-'));
    try {
      const path = join(dir, 'state.json');
      writeFileSync(path, '{not json');
      const baseline = emptyRunnerState();
      const incoming = emptyRunnerState();
      incoming.jobs = [testJob('job-a', 'A')];
      expect(() => mergeRunnerState(path, incoming, baseline)).not.toThrow();
      expect(loadRunnerState(path).state.jobs.map((j) => j.id)).toEqual(['job-a']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('sendStuckJobToDreamz — stuck jobs go to Dreamz (Jesse, Dec 4 2026)', () => {
  function stuckJob(): ProductJob {
    const job = createJob({
      name: 'Build widget',
      channelId: 'conv-build-room',
      stages: [
        { stage: 'design', agentId: 'agent-backend-architect', prompt: 'Design it.', expectedOutput: 'A design.' },
      ],
    });
    job.id = 'job-x';
    return job;
  }

  it('writes a need file naming the job, stage and reason', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-stuck-'));
    try {
      const needs = join(dir, 'needs');
      const file = sendStuckJobToDreamz(needs, stuckJob(), 'design', 'dispatch failed: fetch failed', T0, () => {});
      expect(file).toMatch(/\.json$/);
      const parsed = JSON.parse(readFileSync(join(needs, file!), 'utf-8')) as Record<string, unknown>;
      expect(parsed.need as string).toContain('job-x');
      expect(parsed.need as string).toContain('design');
      expect(parsed.need as string).toContain('fetch failed');
      expect(parsed.source).toBe('need-router');
      expect(parsed.job_id).toBe('job-x');
      expect(typeof parsed.at).toBe('string');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('dedupes the same stuck job within 24h — one need file, not one per tick', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-stuck-'));
    try {
      const needs = join(dir, 'needs');
      const job = stuckJob();
      const first = sendStuckJobToDreamz(needs, job, 'design', 'dispatch failed: fetch failed', T0, () => {});
      expect(first).not.toBeNull();
      const second = sendStuckJobToDreamz(needs, job, 'design', 'dispatch failed: fetch failed', T0 + 60_000, () => {});
      expect(second).toBeNull();
      expect(readdirSync(needs)).toHaveLength(1);
      // A different blocker is a different need.
      const third = sendStuckJobToDreamz(needs, job, 'design', 'dispatch failed: timeout', T0 + 120_000, () => {});
      expect(third).not.toBeNull();
      expect(readdirSync(needs)).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('returns null with no needs dir, and never throws on an unwritable one', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-stuck-'));
    try {
      expect(sendStuckJobToDreamz(undefined, stuckJob(), 'design', 'x', T0, () => {})).toBeNull();
      const notADir = join(dir, 'afile');
      writeFileSync(notADir, 'x');
      expect(() => sendStuckJobToDreamz(notADir, stuckJob(), 'design', 'x', T0, () => {})).not.toThrow();
      expect(sendStuckJobToDreamz(notADir, stuckJob(), 'design', 'x', T0, () => {})).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('processDue — two loops (Jesse, Dec 4 2026: "Make 2 ticks one for supervisors and crons and 1 for jobs")', () => {
  function twoLoopState(): RunnerState {
    const state = emptyRunnerState();
    state.agents = [
      { id: 'agent-atlas', name: 'Atlas', endpointUrl: 'http://127.0.0.1:9/chat', model: 'test', systemPrompt: '' },
    ];
    state.jobs = [
      createJob({
        name: 'interval job',
        channelId: 'conv-build-room',
        stages: [
          { stage: 'design', agentId: 'agent-atlas', prompt: 'Design it.', expectedOutput: 'A design.' },
          { stage: 'build', agentId: 'agent-atlas', prompt: 'Build it.', expectedOutput: 'A build.', contextStages: ['design'] },
        ],
        schedule: { kind: 'interval', everyMs: 60_000 },
      }),
    ];
    state.cronJobs = [
      {
        id: 'cron-1',
        name: 'first',
        schedule: '*/15 * * * *',
        type: 'prompt',
        target: 'First prompt.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        enabled: true,
        lastRunAt: null,
        runs: [],
      },
    ];
    return state;
  }

  const T = new Date(2026, 10, 25, 7, 0);

  it("only: 'coordination' fires the due cron but never touches a due product job", async () => {
    const calls: string[] = [];
    const out = await processDue(twoLoopState(), T, {
      dispatchPrompt: async (_agent, prompt) => {
        calls.push(prompt);
        return 'cron reply';
      },
      executeCommand: async () => {
        throw new Error('should not execute');
      },
      log: () => {},
    }, { only: 'coordination' });
    // The cron fired (its prompt went out); the product job did not.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('First prompt.');
    expect(out.state.cronJobs[0].runs).toHaveLength(1);
    expect(out.state.jobs[0].runs).toHaveLength(0);
    expect(out.state.jobs[0].currentStageIndex).toBe(0);
  });

  it("only: 'product' dispatches the due product job but never fires a due cron", async () => {
    const calls: string[] = [];
    const out = await processDue(twoLoopState(), T, {
      dispatchPrompt: async (_agent, prompt) => {
        calls.push(prompt);
        return 'The design: three modules.';
      },
      executeCommand: async () => {
        throw new Error('should not execute');
      },
      log: () => {},
    }, { only: 'product' });
    // The product job dispatched (its stage prompt went out); the cron did not.
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain('Design it.');
    expect(out.state.jobs[0].runs).toHaveLength(1);
    expect(out.state.jobs[0].runs[0].status).toBe('ok');
    expect(out.state.cronJobs[0].runs).toHaveLength(0);
    expect(out.state.cronJobs[0].lastRunAt).toBeNull();
  });

  it('no only runs both halves in order (the old single-tick behaviour)', async () => {
    const calls: string[] = [];
    const out = await processDue(twoLoopState(), T, {
      dispatchPrompt: async (_agent, prompt) => {
        calls.push(prompt);
        return 'reply';
      },
      executeCommand: async () => {
        throw new Error('should not execute');
      },
      log: () => {},
    });
    expect(calls).toHaveLength(2);
    expect(out.state.cronJobs[0].runs).toHaveLength(1);
    expect(out.state.jobs[0].runs).toHaveLength(1);
  });
});

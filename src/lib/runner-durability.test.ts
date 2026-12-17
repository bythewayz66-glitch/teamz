import { beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CheckpointError,
  emptyRunnerState,
  loadRunnerState,
  mergeRunnerState,
  processDue,
  resetDispatchThrottle,
  saveRunnerState,
  type RunnerAgent,
  type RunnerState,
} from '../../scripts/runner-lib';
import { reapOrphansOnDisk } from '../../scripts/runner-tick';
import { appendFileDurableSync, writeFileDurableSync } from '../../scripts/durable-write';
import { createJob, isJobDue, startStage } from './jobs';

/**
 * Lossless-work bylaw (Jesse, Dec 17, 2026): a kill/restart/power loss
 * at any point must not lose work, burn attempts, or duplicate side
 * effects. These tests model the kill by taking exactly what would be
 * on disk (the last checkpoint) into a fresh processDue / load.
 */

const T0 = 1_700_000_000_000;
const atlas: RunnerAgent = {
  id: 'agent-atlas',
  name: 'Atlas',
  endpointUrl: 'http://127.0.0.1:9/chat',
  model: 'test',
  systemPrompt: '',
};

beforeEach(() => resetDispatchThrottle());

function tmpDir(): string {
  return mkdtempSync(join(tmpdir(), 'teamz-durability-'));
}

describe('durable writes — torn write / crash safety', () => {
  it('replaces atomically, leaves no temp files, and a leftover torn temp never corrupts the target', () => {
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      writeFileDurableSync(path, JSON.stringify({ v: 1 }) + '\n');
      // Simulate a writer killed mid-write: a torn temp file beside a
      // good target. Readers must see the good target, untouched.
      writeFileSync(`${path}.tmp-999-1-deadbeef`, '{"v":2, "partial', 'utf-8');
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ v: 1 });
      writeFileDurableSync(path, JSON.stringify({ v: 3 }) + '\n');
      expect(JSON.parse(readFileSync(path, 'utf-8'))).toEqual({ v: 3 });
      const leftovers = readdirSync(dir).filter(
        (n) => n.includes('.tmp-') && !n.endsWith('deadbeef'),
      );
      expect(leftovers).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('repeated large writes always land whole (unique temp names, no leftovers)', () => {
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      const big = 'x'.repeat(200_000);
      for (let i = 0; i < 20; i++) {
        writeFileDurableSync(path, JSON.stringify({ writer: i, pad: big }) + '\n');
        const parsed = JSON.parse(readFileSync(path, 'utf-8'));
        expect(parsed.writer).toBe(i);
        expect(parsed.pad).toHaveLength(200_000);
      }
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a failed durable write leaves the previous file intact and no temp behind', () => {
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      writeFileDurableSync(path, '{"v":1}\n');
      // Target inside a path whose parent is a file: mkdir/open fails.
      const bad = join(path, 'child.json');
      expect(() => writeFileDurableSync(bad, '{"v":2}\n')).toThrow();
      expect(readFileSync(path, 'utf-8')).toBe('{"v":1}\n');
      expect(readdirSync(dir).filter((n) => n.includes('.tmp-'))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('appendFileDurableSync appends whole lines', () => {
    const dir = tmpDir();
    try {
      const path = join(dir, 'events.jsonl');
      appendFileDurableSync(path, '{"a":1}\n');
      appendFileDurableSync(path, '{"b":2}\n');
      expect(readFileSync(path, 'utf-8')).toBe('{"a":1}\n{"b":2}\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('kill-resume — in-flight ledger', () => {
  function cronState(): RunnerState {
    const state = emptyRunnerState();
    state.agents = [atlas];
    state.cronJobs = [
      {
        id: 'cron-1',
        name: 'hourly',
        schedule: '0 * * * *',
        type: 'prompt',
        target: 'Do the hourly thing.',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        enabled: true,
        lastRunAt: T0,
        runs: [],
      },
    ];
    return state;
  }

  it('a dispatch killed mid-provider-call resumes on the next process with the same key, attempts+1', async () => {
    // What the dead process left on disk: lastRunAt advanced and the
    // ledger entry checkpointed BEFORE the provider call.
    const onDisk = cronState();
    onDisk.inFlightDispatches = [
      {
        key: 'dispatch-kill-resume-1',
        kind: 'cron',
        refId: 'cron-1',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        prompt: 'Do the hourly thing.',
        startedAt: T0,
        attempts: 1,
      },
    ];
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      saveRunnerState(path, onDisk);
      const reloaded = loadRunnerState(path).state;
      expect(reloaded.inFlightDispatches).toHaveLength(1);

      const seen: Array<{ prompt: string; key?: string }> = [];
      const out = await processDue(reloaded, new Date(T0 + 60_000), {
        dispatchPrompt: async (_a, prompt, _c, meta) => {
          seen.push({ prompt, key: meta?.idempotencyKey });
          return 'hourly done';
        },
        executeCommand: async () => {
          throw new Error('no commands');
        },
        log: () => {},
        onCheckpoint: () => {},
      });
      expect(seen).toHaveLength(1);
      expect(seen[0].key).toBe('dispatch-kill-resume-1');
      expect(seen[0].prompt).toContain('Do the hourly thing.');
      expect(out.state.inFlightDispatches).toEqual([]);
      expect(
        out.state.channelMessages.some((m) => m.kind === 'resend' && m.text === 'hourly done'),
      ).toBe(true);
      expect(out.state.cronJobs[0].runs).toHaveLength(1);
      expect(out.state.cronJobs[0].runs[0].ok).toBe(true);
      expect(out.fired.some((l) => l.includes('attempt 2'))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an entry past the attempt cap parks visibly instead of looping forever', async () => {
    const state = cronState();
    state.inFlightDispatches = [
      {
        key: 'dispatch-capped-1',
        kind: 'cron',
        refId: 'cron-1',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        prompt: 'Do the hourly thing.',
        startedAt: T0,
        attempts: 5,
      },
    ];
    let calls = 0;
    const out = await processDue(state, new Date(T0 + 60_000), {
      dispatchPrompt: async () => {
        calls += 1;
        return 'nope';
      },
      executeCommand: async () => {
        throw new Error('no commands');
      },
      log: () => {},
      onCheckpoint: () => {},
    });
    expect(calls).toBe(0);
    expect(out.state.inFlightDispatches).toEqual([]);
    expect(out.state.channelMessages.some((m) => m.kind === 'gate' && m.text.includes('attempt cap'))).toBe(true);
  });

  it('pre-dispatch checkpoint failure refuses the dispatch before the provider and keeps the cron due', async () => {
    const state = cronState();
    state.cronJobs[0].lastRunAt = null;
    state.cronJobs[0].schedule = '* * * * *';
    let providerCalls = 0;
    const out = await processDue(state, new Date(T0), {
      dispatchPrompt: async () => {
        providerCalls += 1;
        return 'should never happen';
      },
      executeCommand: async () => {
        throw new Error('no commands');
      },
      log: () => {},
      onCheckpoint: () => {
        throw new Error('ENOSPC: disk full');
      },
    });
    expect(providerCalls).toBe(0);
    expect(out.state.cronJobs[0].lastRunAt).toBeNull();
    expect(out.state.cronJobs[0].runs).toHaveLength(0);
    expect(out.fired.some((l) => l.includes('REFUSED (checkpoint failed)'))).toBe(true);
    expect(CheckpointError).toBeTruthy();
  });

  it('merge-save never lets one tick erase another tick\'s in-flight entry', () => {
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      const entry = {
        key: 'dispatch-merge-1',
        kind: 'cron',
        refId: 'cron-1',
        agentId: 'agent-atlas',
        channelId: 'conv-build-room',
        prompt: 'p',
        startedAt: T0,
        attempts: 1,
      };
      // Tick A checkpointed its entry to disk.
      const disk = cronState();
      disk.inFlightDispatches = [entry];
      saveRunnerState(path, disk);
      // Tick B loaded before A wrote (baseline has no entry) and now
      // checkpoints unrelated work: A's entry must survive.
      const baseline = cronState();
      const incoming = cronState();
      incoming.channelMessages = [
        { id: 'm1', channelId: 'conv-build-room', agentId: 'agent-atlas', agentName: 'Atlas', kind: 'cron', text: 'hi', ts: T0 },
      ];
      mergeRunnerState(path, incoming, baseline);
      let reloaded = loadRunnerState(path).state;
      expect(reloaded.inFlightDispatches.map((e) => e.key)).toEqual(['dispatch-merge-1']);
      // Tick A settles: baseline had the entry, incoming removed it.
      const aBaseline = cronState();
      aBaseline.inFlightDispatches = [entry];
      const aIncoming = cronState();
      mergeRunnerState(path, aIncoming, aBaseline);
      reloaded = loadRunnerState(path).state;
      expect(reloaded.inFlightDispatches).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('kill-resume — product stage attempt preservation', () => {
  it('boot reap requeues due immediately, preserves attempts and idempotency key', () => {
    const job = createJob(
      {
        name: 'nightly',
        channelId: 'conv-build-room',
        stages: [{ stage: 'design', agentId: 'agent-atlas', prompt: 'Design.', expectedOutput: 'A design.' }],
        schedule: { kind: 'interval', everyMs: 3_600_000 },
      },
      T0,
    );
    const started = startStage(job, [], T0);
    if (!started.ok) throw new Error('stage did not start');
    expect(started.run.attempts).toBe(1);
    expect(started.run.idempotencyKey).toBeTruthy();

    const state = emptyRunnerState();
    state.agents = [atlas];
    state.jobs = [started.job];
    const dir = tmpDir();
    try {
      const path = join(dir, 'state.json');
      saveRunnerState(path, state);
      // Runner killed mid-dispatch; new process boots 5 minutes later,
      // long before the 1h interval would make the job due again.
      const events = reapOrphansOnDisk(path, T0 + 5 * 60_000);
      expect(events).toHaveLength(1);
      const reloaded = loadRunnerState(path).state;
      const reaped = reloaded.jobs[0].runs[0];
      expect(reaped.status).toBe('failed');
      expect(reaped.failureReason).toBe('orphaned');
      // Due immediately despite the 1h interval — not lost for an hour.
      expect(isJobDue(reloaded.jobs[0], new Date(T0 + 5 * 60_000))).toBe(true);
      // The resumed run is the same logical attempt: attempts+1, same key.
      const resumed = startStage(reloaded.jobs[0], [], T0 + 5 * 60_000);
      if (!resumed.ok) throw new Error('stage did not resume');
      expect(resumed.run.attempts).toBe(2);
      expect(resumed.run.idempotencyKey).toBe(started.run.idempotencyKey);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

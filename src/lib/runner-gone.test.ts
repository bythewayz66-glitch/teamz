import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  STATE_QUIET_MS,
  appendRunnerGone,
  describeDowntime,
  detectRunnerGone,
  findRunnerGone,
  runnerBackEvent,
  runnerGoneEvent,
} from '../../scripts/runner-gone';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;

describe('detectRunnerGone', () => {
  it('reports an inactive unit whatever the state file says', () => {
    const signal = detectRunnerGone({ serviceState: 'inactive', stateMtimeMs: T0 }, T0 + 5 * MIN);
    expect(signal).not.toBeNull();
    expect(signal!.reason).toBe('service_inactive');
    expect(signal!.serviceState).toBe('inactive');
  });

  it('treats a failed unit as gone', () => {
    expect(detectRunnerGone({ serviceState: 'failed', stateMtimeMs: T0 }, T0)!.reason).toBe('service_inactive');
  });

  it('does not report an active unit with a quiet state file (a slow tick is not a dead runner)', () => {
    expect(detectRunnerGone({ serviceState: 'active', stateMtimeMs: T0 }, T0 + 3 * HOUR)).toBeNull();
  });

  it('does not report an activating unit', () => {
    expect(detectRunnerGone({ serviceState: 'activating', stateMtimeMs: T0 }, T0 + 3 * HOUR)).toBeNull();
  });

  it('falls back to state quiet when the service state is unknown', () => {
    expect(detectRunnerGone({ serviceState: null, stateMtimeMs: T0 }, T0 + STATE_QUIET_MS - 1)).toBeNull();
    const signal = detectRunnerGone({ serviceState: null, stateMtimeMs: T0 }, T0 + STATE_QUIET_MS);
    expect(signal!.reason).toBe('state_quiet');
    expect(signal!.quietMs).toBe(STATE_QUIET_MS);
  });

  it('never reports a missing state file as quiet (nothing to measure)', () => {
    expect(detectRunnerGone({ serviceState: null, stateMtimeMs: null }, T0 + 10 * HOUR)).toBeNull();
  });

  it('honours a caller-supplied quiet window', () => {
    expect(detectRunnerGone({ serviceState: null, stateMtimeMs: T0 }, T0 + 2 * MIN, MIN)!.reason).toBe('state_quiet');
  });
});

describe('describeDowntime', () => {
  it('reads in the largest sensible unit', () => {
    expect(describeDowntime(45_000)).toBe('45 s');
    expect(describeDowntime(12 * MIN)).toBe('12 min');
    expect(describeDowntime(3 * HOUR)).toBe('3 h');
    expect(describeDowntime(3 * HOUR + 7 * MIN)).toBe('3 h 7 min');
  });

  it('never shows a negative downtime', () => {
    expect(describeDowntime(-5000)).toBe('0 s');
  });
});

describe('runnerGoneEvent / runnerBackEvent', () => {
  it('names the evidence in the line and keeps it structured', () => {
    const event = runnerGoneEvent({ reason: 'state_quiet', since: T0, quietMs: 42 * MIN });
    expect(event.type).toBe('runner_gone');
    expect(event.line).toContain('42 min');
    expect(event.fields.reason).toBe('state_quiet');
    expect(event.fields.quietMin).toBe(42);
  });

  it('reports how long the fleet was down', () => {
    const back = runnerBackEvent({ since: T0, reason: 'service_inactive' }, T0 + 2 * HOUR + 30 * MIN);
    expect(back.type).toBe('runner_back');
    expect(back.line).toContain('2 h 30 min');
    expect(back.fields.downMin).toBe(150);
    expect(back.fields.goneReason).toBe('service_inactive');
  });
});

describe('findRunnerGone', () => {
  const line = (event: string, extra: Record<string, unknown> = {}) =>
    JSON.stringify({ ts: new Date(T0).toISOString(), event, ...extra });

  it('returns null on an empty or unreadable log', () => {
    expect(findRunnerGone([])).toBeNull();
    expect(findRunnerGone(['not json', ''])).toBeNull();
  });

  it('finds an unanswered runner_gone', () => {
    const gone = findRunnerGone([line('boot'), line('runner_gone', { reason: 'service_inactive', since: new Date(T0).toISOString() })]);
    expect(gone).not.toBeNull();
    expect(gone!.reason).toBe('service_inactive');
    expect(gone!.since).toBe(T0);
  });

  it('is cleared by runner_back', () => {
    const lines = [
      line('runner_gone', { reason: 'service_inactive', since: new Date(T0).toISOString() }),
      line('runner_back', { downMin: 5 }),
    ];
    expect(findRunnerGone(lines)).toBeNull();
  });

  it('is cleared by a boot that did not report the downtime', () => {
    const lines = [
      line('runner_gone', { reason: 'state_quiet', since: new Date(T0).toISOString() }),
      line('boot'),
    ];
    expect(findRunnerGone(lines)).toBeNull();
  });

  it('keeps the most recent unanswered gone', () => {
    const lines = [
      line('runner_gone', { reason: 'service_inactive', since: new Date(T0).toISOString() }),
      line('runner_back'),
      line('runner_gone', { reason: 'state_quiet', since: new Date(T0 + HOUR).toISOString() }),
    ];
    expect(findRunnerGone(lines)!.reason).toBe('state_quiet');
    expect(findRunnerGone(lines)!.since).toBe(T0 + HOUR);
  });
});

describe('appendRunnerGone', () => {
  it('writes one JSONL line in the telemetry shape', () => {
    const dir = mkdtempSync(join(tmpdir(), 'runner-gone-'));
    const path = join(dir, 'nested', 'runner-events.jsonl');
    try {
      appendRunnerGone(path, { reason: 'service_stopped', since: T0 });
      const lines = readFileSync(path, 'utf-8').trim().split('\n');
      expect(lines).toHaveLength(1);
      const parsed = JSON.parse(lines[0]);
      expect(parsed.event).toBe('runner_gone');
      expect(parsed.reason).toBe('service_stopped');
      expect(typeof parsed.ts).toBe('string');
      // The line the runner writes is the line the runner can read back.
      expect(findRunnerGone(lines)!.reason).toBe('service_stopped');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

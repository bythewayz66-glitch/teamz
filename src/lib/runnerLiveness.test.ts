import { describe, expect, it } from 'vitest';
import {
  buildRunnerLiveness,
  describeDown,
  livenessTail,
  parseLivenessEvents,
  parseLivenessLine,
} from './runnerLiveness';

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const HOUR = 3_600_000;

const line = (obj: Record<string, unknown>) => JSON.stringify(obj);
const gone = (at: number, extra: Record<string, unknown> = {}) =>
  line({ ts: new Date(at).toISOString(), event: 'runner_gone', reason: 'service_stopped', since: new Date(at).toISOString(), ...extra });
const back = (at: number, downMs: number, extra: Record<string, unknown> = {}) =>
  line({ ts: new Date(at).toISOString(), event: 'runner_back', downMs, downMin: Math.round(downMs / MIN), goneReason: 'service_stopped', ...extra });
const boot = (at: number) => line({ ts: new Date(at).toISOString(), event: 'boot', statePath: '/x' });

describe('parseLivenessLine', () => {
  it('parses a runner_gone line', () => {
    const e = parseLivenessLine(gone(T0, { quietMin: 12, serviceState: 'inactive' }));
    expect(e).not.toBeNull();
    expect(e!.type).toBe('runner_gone');
    expect(e!.at).toBe(T0);
    expect(e!.since).toBe(T0);
    expect(e!.quietMin).toBe(12);
    expect(e!.serviceState).toBe('inactive');
  });

  it('parses a runner_back line', () => {
    const e = parseLivenessLine(back(T0, 5 * MIN));
    expect(e!.type).toBe('runner_back');
    expect(e!.downMs).toBe(5 * MIN);
    expect(e!.goneReason).toBe('service_stopped');
  });

  it('ignores every other event type', () => {
    expect(parseLivenessLine(boot(T0))).toBeNull();
    expect(parseLivenessLine(line({ ts: new Date(T0).toISOString(), event: 'tick_start', tick: 3 }))).toBeNull();
  });

  it('ignores blank and malformed lines', () => {
    expect(parseLivenessLine('')).toBeNull();
    expect(parseLivenessLine('   ')).toBeNull();
    expect(parseLivenessLine('{not json')).toBeNull();
  });

  it('keeps an event whose ts is unparseable rather than dropping it', () => {
    const e = parseLivenessLine(line({ ts: 'nonsense', event: 'runner_gone', reason: 'service_inactive' }));
    expect(e).not.toBeNull();
    expect(e!.at).toBe(0);
    expect(e!.reason).toBe('service_inactive');
  });
});

describe('parseLivenessEvents', () => {
  it('returns only liveness events, in log order', () => {
    const events = parseLivenessEvents([boot(T0), gone(T0 + MIN), back(T0 + 2 * MIN, MIN), '']);
    expect(events.map((e) => e.type)).toEqual(['runner_gone', 'runner_back']);
  });
});

describe('buildRunnerLiveness', () => {
  it('is unknown when the log holds no liveness events and no boot', () => {
    const v = buildRunnerLiveness([], T0);
    expect(v.state).toBe('unknown');
    expect(v.line).toMatch(/No liveness events/);
    expect(v.goneCount).toBe(0);
    expect(v.backCount).toBe(0);
  });

  it('is unknown for a log of unrelated events only', () => {
    const v = buildRunnerLiveness([line({ ts: new Date(T0).toISOString(), event: 'tick_start', tick: 1 })], T0);
    expect(v.state).toBe('unknown');
  });

  it('is running when a boot is recorded and no outage is open', () => {
    const v = buildRunnerLiveness([boot(T0)], T0 + HOUR);
    expect(v.state).toBe('running');
    expect(v.line).toMatch(/a boot is recorded/);
  });

  it('is gone after an unanswered runner_gone, with the downtime', () => {
    const v = buildRunnerLiveness([boot(T0), gone(T0 + HOUR)], T0 + HOUR + 12 * MIN);
    expect(v.state).toBe('gone');
    expect(v.downMs).toBe(12 * MIN);
    expect(v.since).toBe(T0 + HOUR);
    expect(v.line).toMatch(/down for 12 min/);
    expect(v.line).toMatch(/service_stopped/);
  });

  it('is running again after a runner_back, and reports the downtime it carried', () => {
    const v = buildRunnerLiveness([gone(T0), back(T0 + 5 * MIN, 5 * MIN)], T0 + HOUR);
    expect(v.state).toBe('running');
    expect(v.line).toMatch(/back after 5 min down/);
    expect(v.lastBack!.downMs).toBe(5 * MIN);
  });

  it('a boot clears an unanswered runner_gone (a boot that did not report the downtime)', () => {
    const v = buildRunnerLiveness([gone(T0), boot(T0 + 3 * MIN)], T0 + HOUR);
    expect(v.state).toBe('running');
    expect(v.line).toMatch(/a boot is recorded/);
  });

  it('counts every gone and back event', () => {
    const v = buildRunnerLiveness(
      [gone(T0), back(T0 + MIN, MIN), gone(T0 + 2 * MIN), back(T0 + 3 * MIN, MIN)],
      T0 + HOUR,
    );
    expect(v.goneCount).toBe(2);
    expect(v.backCount).toBe(2);
    expect(v.state).toBe('running');
  });

  it('the newest event wins: gone after back is gone', () => {
    const v = buildRunnerLiveness([gone(T0), back(T0 + MIN, MIN), gone(T0 + 2 * MIN)], T0 + 2 * MIN + MIN);
    expect(v.state).toBe('gone');
    expect(v.downMs).toBe(MIN);
  });

  it('never reports a negative downtime when the clock is behind the event', () => {
    const v = buildRunnerLiveness([gone(T0)], T0 - HOUR);
    expect(v.state).toBe('gone');
    expect(v.downMs).toBe(0);
  });

  it('falls back to the event time when runner_gone carries no since', () => {
    const v = buildRunnerLiveness([line({ ts: new Date(T0).toISOString(), event: 'runner_gone', reason: 'service_inactive' })], T0 + 2 * MIN);
    expect(v.since).toBe(T0);
    expect(v.downMs).toBe(2 * MIN);
  });

  it('skips malformed lines without losing the events around them', () => {
    const v = buildRunnerLiveness([gone(T0), '{broken', back(T0 + MIN, MIN)], T0 + HOUR);
    expect(v.state).toBe('running');
    expect(v.goneCount).toBe(1);
    expect(v.backCount).toBe(1);
  });
});

describe('describeDown', () => {
  it('reads seconds, minutes and hours', () => {
    expect(describeDown(45_000)).toBe('45 s');
    expect(describeDown(12 * MIN)).toBe('12 min');
    expect(describeDown(3 * HOUR + 7 * MIN)).toBe('3 h 7 min');
    expect(describeDown(2 * HOUR)).toBe('2 h');
  });

  it('clamps a negative span to zero', () => {
    expect(describeDown(-5000)).toBe('0 s');
  });
});

describe('livenessTail', () => {
  it('returns the newest events, bounded', () => {
    const lines = [gone(T0), back(T0 + MIN, MIN), gone(T0 + 2 * MIN), back(T0 + 3 * MIN, MIN)];
    const tail = livenessTail(lines, 2);
    expect(tail).toHaveLength(2);
    expect(tail[0].type).toBe('runner_gone');
    expect(tail[1].type).toBe('runner_back');
  });

  it('returns everything when the log is shorter than the limit', () => {
    expect(livenessTail([gone(T0)], 50)).toHaveLength(1);
  });
});

import { describe, expect, it } from 'vitest';
import { SAMPLING, sampleEvents, type TelemetryEvent } from './telemetrySampling';

const e = (severity: TelemetryEvent['severity'], i = 0): TelemetryEvent => ({ type: `t${i}`, severity, at: i });

describe('sampleEvents', () => {
  it('keeps every error and warning', () => {
    const r = sampleEvents([e('error'), e('warn'), e('error')]);
    expect(r.kept).toHaveLength(3);
    expect(r.sampled).toBe(false);
  });

  it('drops most info events on the stride', () => {
    const events = Array.from({ length: 20 }, (_, i) => e('info', i));
    const r = sampleEvents(events);
    expect(r.kept).toHaveLength(2);
    expect(r.dropped.info).toBe(18);
  });

  it('drops most debug events on the wider stride', () => {
    const events = Array.from({ length: 200 }, (_, i) => e('debug', i));
    const r = sampleEvents(events);
    expect(r.kept).toHaveLength(2);
    expect(r.dropped.debug).toBe(198);
  });

  it('marks a sampled log as sampled', () => {
    const r = sampleEvents(Array.from({ length: 20 }, (_, i) => e('info', i)));
    expect(r.sampled).toBe(true);
    expect(r.reason).toContain('not complete');
  });

  it('says a complete log is complete', () => {
    const r = sampleEvents([e('error'), e('warn')]);
    expect(r.reason).toContain('all 2');
  });

  it('is reproducible from the input alone', () => {
    const events = Array.from({ length: 30 }, (_, i) => e('info', i));
    expect(sampleEvents(events).kept).toEqual(sampleEvents(events).kept);
  });

  it('honours a custom policy', () => {
    const r = sampleEvents(Array.from({ length: 4 }, (_, i) => e('info', i)), { alwaysKeep: 'warn', infoEvery: 2, debugEvery: 100 });
    expect(r.kept).toHaveLength(2);
  });

  it('rejects a nonsense stride', () => {
    expect(() => sampleEvents([], { alwaysKeep: 'warn', infoEvery: 0, debugEvery: 1 })).toThrow();
  });

  it('exposes a sane default policy', () => {
    expect(SAMPLING.alwaysKeep).toBe('warn');
  });
});

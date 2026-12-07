/**
 * The job intake deduplicator.
 *
 * Pins that the same need filed twice is refused with a pointer to the first,
 * that wording differences do not defeat it, and that an old finished job of
 * the same shape does not block new work.
 */
import { describe, expect, it } from 'vitest';
import { checkIntake, jobFingerprint, normalizeText, INTAKE, type IntakeCandidate } from './jobIntake';

const NOW = 1_700_000_000_000;
const HOUR = 3_600_000;

const stages = [
  { stage: 'design' as const, agentId: 'agent-atlas' },
  { stage: 'build' as const, agentId: 'agent-scout' },
];

const existing = (over: Partial<IntakeCandidate> = {}): IntakeCandidate => ({
  id: 'job-1',
  name: 'Ship the release',
  channelId: 'conv-build-room',
  stages,
  createdAt: NOW - HOUR,
  ...over,
});

describe('normalizeText', () => {
  it('lowercases, strips punctuation and collapses whitespace', () => {
    expect(normalizeText('  Ship  the RELEASE! ')).toBe('ship the release');
    expect(normalizeText('ship-the-release')).toBe('ship the release');
  });
});

describe('jobFingerprint', () => {
  it('is stable across wording differences', () => {
    const a = jobFingerprint({ name: 'Ship the release', channelId: 'c', stages });
    const b = jobFingerprint({ name: 'ship  THE release.', channelId: 'c', stages });
    expect(a).toBe(b);
  });

  it('differs when the stage chain or owner differs', () => {
    const base = jobFingerprint({ name: 'x', channelId: 'c', stages });
    expect(jobFingerprint({ name: 'x', channelId: 'c', stages: [stages[0]] })).not.toBe(base);
    expect(
      jobFingerprint({ name: 'x', channelId: 'c', stages: [{ ...stages[0], agentId: 'other' }, stages[1]] }),
    ).not.toBe(base);
  });

  it('differs by channel', () => {
    expect(jobFingerprint({ name: 'x', channelId: 'a', stages })).not.toBe(
      jobFingerprint({ name: 'x', channelId: 'b', stages }),
    );
  });
});

describe('checkIntake', () => {
  it('allows a genuinely new job', () => {
    const d = checkIntake({ name: 'Publish docs', channelId: 'c', stages }, [existing()], NOW);
    expect(d.duplicate).toBe(false);
    expect(d.existing).toBeNull();
  });

  it('refuses an identical job inside the window and points at it', () => {
    const d = checkIntake({ name: 'ship the release', channelId: 'conv-build-room', stages }, [existing()], NOW);
    expect(d.duplicate).toBe(true);
    expect(d.existing).toEqual({ id: 'job-1', name: 'Ship the release', createdAt: NOW - HOUR });
    expect(d.reason).toContain('job-1');
  });

  it('does not block on a job older than the window', () => {
    const old = existing({ createdAt: NOW - INTAKE.windowMs - HOUR });
    const d = checkIntake({ name: 'Ship the release', channelId: 'conv-build-room', stages }, [old], NOW);
    expect(d.duplicate).toBe(false);
  });

  it('names the newest match when several exist', () => {
    const list = [
      existing({ id: 'old', createdAt: NOW - 5 * HOUR }),
      existing({ id: 'new', createdAt: NOW - HOUR }),
    ];
    const d = checkIntake({ name: 'Ship the release', channelId: 'conv-build-room', stages }, list, NOW);
    expect(d.existing?.id).toBe('new');
  });

  it('honours a custom window', () => {
    const list = [existing({ createdAt: NOW - 2 * HOUR })];
    const d = checkIntake({ name: 'Ship the release', channelId: 'conv-build-room', stages }, list, NOW, HOUR);
    expect(d.duplicate).toBe(false);
  });
});

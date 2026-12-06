/**
 * Tests for the Dream reports panel and the runner's prompt/skill passthrough.
 *
 * The panel is read-only and derives everything from the runner's own state,
 * so the two things worth pinning are: a run's `detail` is only shown as a
 * report when it really is one, and a runner agent's prompt/skills reach the
 * UI Agent instead of being dropped on the floor.
 */

import { describe, expect, it } from 'vitest';
import { parseDreamDetail } from '../components/DreamReports';
import { agentFromRunner, skillsFromRunner } from './liveWorkspace';

describe('parseDreamDetail', () => {
  it('parses a complete report', () => {
    const detail = JSON.stringify({
      changed: true,
      summary: 'I repeated the same repo check twice.',
      findings: ['two identical checks'],
      proposals: [{ target: 'instructions', change: 'check the log first', why: 'wasted a run' }],
    });
    const r = parseDreamDetail(detail);
    expect(r).not.toBeNull();
    expect(r!.changed).toBe(true);
    expect(r!.summary).toContain('repeated');
    expect(r!.findings).toEqual(['two identical checks']);
    expect(r!.proposals[0].target).toBe('instructions');
  });

  it('parses a report wrapped in prose or a fence', () => {
    const detail = 'Here is my report:\n```json\n{"changed":false,"summary":"Nothing to change."}\n```';
    const r = parseDreamDetail(detail);
    expect(r).not.toBeNull();
    expect(r!.changed).toBe(false);
    expect(r!.proposals).toEqual([]);
  });

  it('returns null for a truncated excerpt (the runner keeps 200 chars)', () => {
    expect(parseDreamDetail('{"changed":true,"summary":"I noticed that the')).toBeNull();
  });

  it('returns null for a refusal or plain prose', () => {
    expect(parseDreamDetail("I'm sorry, I can't do that.")).toBeNull();
    expect(parseDreamDetail('')).toBeNull();
  });

  it('returns null when the required fields are missing', () => {
    expect(parseDreamDetail('{"summary":"no changed flag"}')).toBeNull();
    expect(parseDreamDetail('{"changed":true}')).toBeNull();
  });

  it('drops malformed proposals but keeps the report', () => {
    const detail = JSON.stringify({
      changed: true,
      summary: 'One real proposal.',
      proposals: [{ target: 'skills', change: 'add a tool', why: 'needed it' }, { target: 'tools' }],
    });
    const r = parseDreamDetail(detail);
    expect(r!.proposals).toHaveLength(1);
  });
});

describe('skillsFromRunner', () => {
  it('turns bare keys into labelled skills', () => {
    const skills = skillsFromRunner(['react', 'code-review']);
    expect(skills.map((s) => s.key)).toEqual(['react', 'code-review']);
    expect(skills[1].label).toBe('Code review');
  });

  it('keeps the last segment of a dotted key', () => {
    expect(skillsFromRunner(['engineering.frontend'])[0].label).toBe('Frontend');
  });

  it('is empty for a missing or empty list', () => {
    expect(skillsFromRunner(undefined)).toEqual([]);
    expect(skillsFromRunner([])).toEqual([]);
    expect(skillsFromRunner(['', '  '])).toEqual([]);
  });
});

describe('agentFromRunner', () => {
  it('carries the runner system prompt and skills onto the UI agent', () => {
    const agent = agentFromRunner(
      {
        id: 'agent-atlas',
        name: 'Atlas',
        model: 'qwen2.5-coder:32b',
        provider: 'pollinations',
        systemPrompt: 'You are Atlas, a senior software engineer.',
        skills: ['code-review'],
      },
      1_000,
    );
    expect(agent.systemPrompt).toBe('You are Atlas, a senior software engineer.');
    expect(agent.skills.map((s) => s.key)).toEqual(['code-review']);
  });

  it('reports an empty prompt when the runner has none, never an invented one', () => {
    const agent = agentFromRunner({ id: 'agent-x', name: 'X' }, 1_000);
    expect(agent.systemPrompt).toBe('');
    expect(agent.skills).toEqual([]);
  });
});

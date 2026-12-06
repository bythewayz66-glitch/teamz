import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FLEET_SKILLS, getFleetSkill, isFleetSkillKey, resolveSkillKey } from './fleetSkills';
import { SKILLS } from './skills';

const ROOT = process.cwd();
const catalog = JSON.parse(readFileSync(join(ROOT, 'skills-catalog.json'), 'utf-8')) as {
  skills: Array<{ key: string; label: string; description: string }>;
};

describe('fleet skill vocabulary — the bridge between the two registries', () => {
  it('mirrors skills-catalog.json exactly: same keys, labels and descriptions', () => {
    // The bridge is a copy, so it must be a *faithful* copy. If the catalog
    // gains, loses or rewords a skill, this fails until fleetSkills.ts is
    // regenerated — the same discipline the bundle releases enforce.
    expect(FLEET_SKILLS.map((s) => s.key)).toEqual(catalog.skills.map((s) => s.key));
    for (const entry of catalog.skills) {
      const mirrored = getFleetSkill(entry.key);
      expect(mirrored, `${entry.key} is missing from FLEET_SKILLS`).toBeDefined();
      expect(mirrored!.label).toBe(entry.label);
      expect(mirrored!.description).toBe(entry.description);
    }
  });

  it('has no duplicate keys and no empty guidance', () => {
    expect(new Set(FLEET_SKILLS.map((s) => s.key)).size).toBe(FLEET_SKILLS.length);
    for (const s of FLEET_SKILLS) {
      expect(s.label.trim().length).toBeGreaterThan(0);
      expect(s.description.trim().length).toBeGreaterThan(0);
    }
  });

  it('the two vocabularies really are disjoint — which is why the bridge exists', () => {
    // If this ever stops being true, the bridge is still correct, but the
    // reason for it changed and the comment in fleetSkills.ts should be
    // revisited. Asserting it keeps that fact visible instead of folklore.
    const registryKeys = new Set(Object.keys(SKILLS));
    const overlap = FLEET_SKILLS.filter((s) => registryKeys.has(s.key));
    expect(overlap).toEqual([]);
  });

  it('resolves a registry key to its registry name and description', () => {
    const resolved = resolveSkillKey('engineering.code-review');
    expect(resolved.source).toBe('registry');
    expect(resolved.name).toBe(SKILLS['engineering.code-review'].name);
    expect(resolved.description).toBe(SKILLS['engineering.code-review'].description);
  });

  it('resolves a bare fleet key to its real label and description, not a name-only fallback', () => {
    // This is the defect the bridge fixes: before it, `code-review` threw in
    // getSkillByKey and the agent lost the description entirely.
    const resolved = resolveSkillKey('code-review');
    expect(resolved.source).toBe('fleet');
    expect(resolved.name).toBe('Code Review');
    expect(resolved.description).toBe(getFleetSkill('code-review')!.description);
    expect(resolved.description!.length).toBeGreaterThan(10);
  });

  it('every roster agent skill key resolves with real guidance', () => {
    // The 107 roster agents carry bare catalog keys. Every one of them must
    // resolve to a description, or Agent settings would silently drop it.
    const files = [
      'runner-agents.json',
      'new-agents-40.json',
      'new-agents-30-batch2.json',
      'new-agents-1-website-currency.json',
    ];
    const agents = files.flatMap((f) =>
      JSON.parse(readFileSync(join(ROOT, f), 'utf-8')) as Array<{
        id: string;
        skills?: Array<{ key: string }>;
      }>,
    );
    expect(agents.length).toBe(107);
    for (const agent of agents) {
      for (const skill of agent.skills ?? []) {
        const resolved = resolveSkillKey(skill.key);
        expect(resolved.source, `${agent.id} skill ${skill.key} is unknown`).not.toBe('unknown');
        expect(resolved.description, `${agent.id} skill ${skill.key} has no guidance`).toBeTruthy();
      }
    }
  });

  it('falls back honestly for a key neither vocabulary knows', () => {
    const resolved = resolveSkillKey('legacy-thing');
    expect(resolved.source).toBe('unknown');
    expect(resolved.name).toBe('Legacy Thing');
    expect(resolved.description).toBeUndefined();
    expect(isFleetSkillKey('legacy-thing')).toBe(false);
  });
});

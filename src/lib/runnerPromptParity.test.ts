import { afterAll, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * ============================================================================
 *  Runner prompt parity — the rendered system prompt must match the config.
 * ============================================================================
 *
 *  The runner does not send an agent's roster record to the model. It sends
 *  ONE string, built by `buildToolSystemPrompt(agent, maxIterations, extra)`
 *  in `scripts/agent-endpoint/agent.mjs`. Everything the agent is told about
 *  itself — its instructions, its skills, the tools it may call — has to
 *  survive that render, or the agent runs as something other than what the
 *  roster says it is.
 *
 *  That is the same "looks done, is hollow" failure the skill-vocabulary
 *  bridge fixed one layer down: the roster can be perfectly populated (107
 *  agents, every one with skills, permissions and a memory method) while the
 *  prompt the model actually receives says less than the roster claims.
 *
 *  This test closes that gap by asserting the render against the roster, for
 *  all 107 agents, field by field. It does not assert that the render is
 *  *good* — only that it is *faithful*. Where the render is known to be
 *  thinner than the roster (skill descriptions are not rendered), that is
 *  recorded as an explicit gap below and written up in docs/roster-audit.md,
 *  not silently accepted.
 */

const ROOT = process.cwd();

/** The four roster files, in the order assign-skills-permissions.mjs writes them. */
const ROSTER_FILES = [
  'runner-agents.json',
  'new-agents-40.json',
  'new-agents-30-batch2.json',
  'new-agents-1-website-currency.json',
] as const;

interface RosterSkill {
  key: string;
  label: string;
  level: number;
}

interface RosterAgent {
  id: string;
  name: string;
  systemPrompt?: string;
  skills?: RosterSkill[];
  permissions?: string[];
  memoryMethod?: string;
  origin?: { role?: string };
}

const agents: RosterAgent[] = ROSTER_FILES.flatMap(
  (f) => JSON.parse(readFileSync(join(ROOT, f), 'utf-8')) as RosterAgent[],
);

// agent.mjs reads its paths at module load, so the env is set first — the
// same discipline src/lib/agentEndpoint.test.ts follows. Nothing here touches
// the live /opt/mem20 or the live runner state.
const dir = mkdtempSync(join(tmpdir(), 'teamz-prompt-parity-'));
process.env.MEM20_ROOT = join(dir, 'mem20');
process.env.PATCH_DIR = join(dir, 'patches');
process.env.RUNNER_STATE_PATH = join(dir, 'state.json');
process.env.LOG_PATH = join(dir, 'agent.log');
process.env.PROVIDER_REGISTRY_PATH = join(dir, 'providers.json');
process.env.REASSIGNMENTS_PATH = join(dir, 'reassignments.json');
process.env.RATE_LIMIT_EVENTS_PATH = join(dir, 'rate-limit-events.jsonl');
process.env.USAGE_FILE_PATH = join(dir, 'usage-daily.json');

// agent.mjs ships no types; the dynamic import is untyped on purpose.
// @ts-ignore — no declaration file for the endpoint module
const endpoint = await import('../../scripts/agent-endpoint/agent.mjs');

afterAll(() => {
  try {
    endpoint.server.close();
  } catch {
    // Already closed — the import is what matters, not the handle.
  }
  rmSync(dir, { recursive: true, force: true });
});

/** The `## Skills` block's labels, in render order. Empty when absent. */
function renderedSkillLabels(prompt: string): string[] {
  const m = /^## Skills\n(.*)$/m.exec(prompt);
  if (!m) return [];
  return m[1]
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

/** The tool names the `## Tools you may call` block lists, in render order. */
function renderedToolNames(prompt: string): string[] {
  const start = prompt.indexOf('## Tools you may call\n');
  if (start === -1) return [];
  const rest = prompt.slice(start + '## Tools you may call\n'.length);
  const end = rest.indexOf('\n\n## ');
  const block = end === -1 ? rest : rest.slice(0, end);
  return [...block.matchAll(/^- ([a-z_]+):/gm)].map((m) => m[1]);
}

/** Every tool name the endpoint knows, from its own TOOL_DEFS. */
const ALL_TOOL_NAMES: string[] = (() => {
  const src = readFileSync(join(ROOT, 'scripts/agent-endpoint/agent.mjs'), 'utf-8');
  const start = src.indexOf('const TOOL_DEFS = [');
  const end = src.indexOf('\n];', start);
  const block = src.slice(start, end);
  return [...block.matchAll(/name: '([a-z_]+)'/g)].map((m) => m[1]);
})();

describe('runner prompt parity — the rendered prompt matches the roster', () => {
  it('covers the whole fleet: 107 agents across the four roster files', () => {
    expect(agents.length).toBe(107);
    expect(new Set(agents.map((a) => a.id)).size).toBe(107);
  });

  it('knows every tool the roster grants — no permission names a tool the endpoint lacks', () => {
    // If a roster grants a tool the endpoint does not define, the agent is
    // told it may call something that does not exist. That is a config bug,
    // not a render bug, and it belongs here so it cannot hide.
    const granted = new Set(agents.flatMap((a) => a.permissions ?? []));
    const unknown = [...granted].filter((t) => !ALL_TOOL_NAMES.includes(t));
    expect(unknown).toEqual([]);
  });

  it("renders every agent's own instructions verbatim", () => {
    for (const agent of agents) {
      const prompt = endpoint.buildToolSystemPrompt(agent, 10, []);
      const instructions = (agent.systemPrompt ?? '').trim();
      if (!instructions) continue;
      expect(prompt, `${agent.id} lost its systemPrompt`).toContain(instructions);
    }
  });

  it('renders every declared skill label, and only the top six by level', () => {
    for (const agent of agents) {
      const prompt = endpoint.buildToolSystemPrompt(agent, 10, []);
      const declared = agent.skills ?? [];
      const expected = declared
        .slice()
        .sort((a, b) => (b.level ?? 0) - (a.level ?? 0))
        .slice(0, 6)
        .map((s) => s.label ?? s.key)
        .filter(Boolean);
      expect(renderedSkillLabels(prompt), `${agent.id} skill block`).toEqual(expected);
    }
  });

  it('renders exactly the permitted tools, and no tool the agent may not call', () => {
    for (const agent of agents) {
      const prompt = endpoint.buildToolSystemPrompt(agent, 10, []);
      const permitted = agent.permissions ?? [];
      const rendered = renderedToolNames(prompt);

      // Every permitted tool is listed.
      for (const tool of permitted) {
        expect(rendered, `${agent.id} is missing permitted tool ${tool}`).toContain(tool);
      }
      // Nothing outside the allowlist is listed.
      const leaked = rendered.filter((t) => !permitted.includes(t));
      expect(leaked, `${agent.id} lists tools it may not call`).toEqual([]);
    }
  });

  it('renders the origin role when the roster declares one', () => {
    for (const agent of agents) {
      const role = agent.origin?.role;
      if (!role) continue;
      const prompt = endpoint.buildToolSystemPrompt(agent, 10, []);
      expect(prompt, `${agent.id} lost its origin role`).toContain(`- role: ${role}`);
    }
  });

  it('renders the tool-call budget it is given, so the agent knows its limit', () => {
    for (const agent of agents) {
      const prompt = endpoint.buildToolSystemPrompt(agent, 17, []);
      expect(prompt, `${agent.id} budget`).toContain('at most 17 tool calls');
    }
  });

  it('GAP: renders skill labels but not their descriptions — see docs/roster-audit.md', () => {
    // The roster declares {key, label, level}; skills-catalog.json declares a
    // description for every key, and the catalog's own note says the endpoint
    // "puts the top 6 by level into the agent's system prompt". It puts the
    // LABELS in, not the guidance. So an agent is told it has "Code Review"
    // and never told what that means — the same hollow claim the bridge fixed
    // in Agent settings, one layer up.
    //
    // This test pins the current behaviour so the gap is visible and cannot
    // be mistaken for parity. When the render is fixed to include
    // descriptions, this test should be inverted, not deleted.
    const catalog = JSON.parse(readFileSync(join(ROOT, 'skills-catalog.json'), 'utf-8')) as {
      skills: Array<{ key: string; description: string }>;
    };
    const descriptionFor = new Map(catalog.skills.map((s) => [s.key, s.description]));

    const agent = agents.find((a) => (a.skills ?? []).some((s) => descriptionFor.has(s.key)));
    expect(agent, 'no roster agent has a catalogued skill').toBeDefined();

    const prompt = endpoint.buildToolSystemPrompt(agent!, 10, []);
    const renderedDescriptions = (agent!.skills ?? [])
      .map((s) => descriptionFor.get(s.key))
      .filter((d): d is string => Boolean(d))
      .filter((d) => prompt.includes(d));

    expect(renderedDescriptions, 'skill descriptions are not rendered today').toEqual([]);
  });
});

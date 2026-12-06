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
 *  *good* — only that it is *faithful*.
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
  /** The catalog's guidance line, written onto the roster by the assign script. */
  description?: string;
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

/**
 * The `## Skills` block's labels, in render order. Empty when absent.
 *
 * Each line renders as `- Label (L4): description` (the description and the
 * level are both optional), so the label is what sits between the bullet and
 * the first ` (L<n>)` or `: `.
 */
function renderedSkillLabels(prompt: string): string[] {
  const block = skillBlock(prompt);
  if (!block) return [];
  return [...block.matchAll(/^- (.+?)(?: \(L\d+\))?(?:: .*)?$/gm)].map((m) => m[1].trim());
}

/** The raw `## Skills` block body, or '' when the prompt has none. */
function skillBlock(prompt: string): string {
  const start = prompt.indexOf('## Skills\n');
  if (start === -1) return '';
  const rest = prompt.slice(start + '## Skills\n'.length);
  const end = rest.indexOf('\n\n## ');
  return end === -1 ? rest : rest.slice(0, end);
}

/** The `Label (L4): description` lines of the `## Skills` block. */
function renderedSkillLines(prompt: string): string[] {
  return skillBlock(prompt)
    .split('\n')
    .map((s) => s.trim())
    .filter((s) => s.startsWith('- '));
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

  it('renders every declared skill description — the guidance, not just the label', () => {
    // This inverts the GAP test that used to pin the opposite. The render now
    // emits `Label (L4): description`, and the description rides on the
    // roster record (written by scripts/assign-skills-permissions.mjs) rather
    // than being looked up from the catalog at runtime — the endpoint runs
    // alone in /opt/teamz-agent and cannot read this repo.
    //
    // The assertion is on the ROSTER's description, not the catalog's: that
    // is what actually reaches the model, and asserting the catalog would
    // pass even if the roster copy were empty.
    const catalog = JSON.parse(readFileSync(join(ROOT, 'skills-catalog.json'), 'utf-8')) as {
      skills: Array<{ key: string; description: string }>;
    };
    const descriptionFor = new Map(catalog.skills.map((s) => [s.key, s.description]));

    // Every roster skill record carries the catalog's guidance line, verbatim.
    for (const agent of agents) {
      for (const skill of agent.skills ?? []) {
        expect(skill.description, `${agent.id} / ${skill.key} carries no description`).toBe(
          descriptionFor.get(skill.key),
        );
      }
    }

    // And every one of them reaches the prompt, on the label's own line.
    for (const agent of agents) {
      const prompt = endpoint.buildToolSystemPrompt(agent, 10, []);
      const lines = renderedSkillLines(prompt);
      const top = (agent.skills ?? [])
        .slice()
        .sort((a, b) => (b.level ?? 0) - (a.level ?? 0))
        .slice(0, 6);

      for (const skill of top) {
        const label = skill.label ?? skill.key;
        const line = lines.find((l) => l.startsWith(`- ${label}`));
        expect(line, `${agent.id} renders no line for ${label}`).toBeDefined();
        expect(line, `${agent.id} / ${label} lost its guidance`).toContain(skill.description!);
      }
    }
  });
});

import { describe, expect, it } from 'vitest';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = process.cwd();
const roster = JSON.parse(readFileSync(join(ROOT, 'runner-agents.json'), 'utf-8'));
const mockText = readFileSync(join(ROOT, 'src/data/mock.ts'), 'utf-8');

const TEAMLY_26 = [
  'agent-mem20-assistant',
  'agent-daily-planner',
  'agent-research-assistant',
  'agent-writing-assistant',
  'agent-code-reviewer',
  'agent-qa-tester',
  'agent-bug-analysis-agent',
  'agent-frontend-developer',
  'agent-backend-architect',
  'agent-data-engineer',
  'agent-ai-engineer',
  'agent-prompt-engineer',
  'agent-minimal-change-engineer',
  'agent-git-workflow-master',
  'agent-codebase-onboarding-engineer',
  'agent-technical-writer',
  'agent-application-security-engineer',
  'agent-product-researcher',
  'agent-analytics-reporter',
  'agent-reading-companion',
  'agent-reality-checker',
  'agent-content-creator',
  'agent-meeting-notes-specialist',
  'agent-ceo-assistant',
  'agent-senior-project-manager',
  'agent-personal-growth-mentor',
];

describe('roster — runner-agents.json is the single source of truth', () => {
  it('has 36 records: 26 Teamily agents + Reviewer + Orchestrator + Provider Researcher + Keymaster + Atlas + Triage Agent + Scout + Pixel + Sage + ZcorpsOrchestrator', () => {
    expect(roster).toHaveLength(36);
    const ids = roster.map((a: { id: string }) => a.id);
    expect(new Set(ids).size).toBe(36);
    for (const id of TEAMLY_26) expect(ids).toContain(id);
    for (const id of ['agent-reviewer', 'agent-orchestrator', 'agent-provider-researcher', 'agent-keymaster', 'agent-atlas', 'agent-triage', 'agent-scout', 'agent-pixel', 'agent-sage', 'agent-zcorps-orchestrator']) {
      expect(ids).toContain(id);
    }
  });

  it('every agent points at the teamz-agent endpoint, on DeepInfra', () => {
    for (const a of roster) {
      expect(a.endpointUrl).toBe('http://127.0.0.1:8897/chat');
      expect(typeof a.systemPrompt).toBe('string');
      expect(a.systemPrompt.length).toBeGreaterThan(50);
      // All agents are on DeepInfra (Jesse, Nov 28, 2026): Pollinations
      // never worked and the free tier 413s on long prompts.
      expect(a.provider).toBe('deepinfra');
      expect(a.model).toBe('deepseek-ai/DeepSeek-V4-Flash-0731');
    }
  });

  it('the Triage Agent is on DeepInfra and answers with a reassignment, never bypassing review', () => {
    const triage = roster.find((a: { id: string }) => a.id === 'agent-triage');
    expect(triage.provider).toBe('deepinfra');
    expect(triage.model).toBe('deepseek-ai/DeepSeek-V4-Flash-0731');
    expect(triage.systemPrompt).toContain('REASSIGN: @<agent-id>');
    expect(triage.systemPrompt).toContain('never bypass review');
  });

  it('the Reviewer carries its core drive first: mem20 success is the only thing that matters', () => {
    const reviewer = roster.find((a: { id: string }) => a.id === 'agent-reviewer');
    expect(reviewer.systemPrompt.startsWith('CORE DRIVE')).toBe(true);
    expect(reviewer.systemPrompt).toContain("mem20's success and livelihood");
    expect(reviewer.systemPrompt).toContain('best product of its kind');
    expect(reviewer.systemPrompt).toContain('actively making money');
  });

  it('the Orchestrator carries the mission directive', () => {
    const orch = roster.find((a: { id: string }) => a.id === 'agent-orchestrator');
    expect(orch.systemPrompt).toContain('Teamz owns mem20 and operates without a human in the loop, autonomously 24 hours a day, driving mem20 to success and completion.');
  });

  it('the Keymaster never holds a credential value in its prompt', () => {
    const km = roster.find((a: { id: string }) => a.id === 'agent-keymaster');
    expect(km.systemPrompt).toContain('NEVER write, speak, or log a credential VALUE');
    expect(km.systemPrompt).not.toMatch(/sk-[A-Za-z0-9]/);
    expect(km.systemPrompt).not.toMatch(/gho_[A-Za-z0-9]/);
  });

  it('the Reviewer draws the push-path line: a routine repo commit is not a public release', () => {
    const reviewer = roster.find((a: { id: string }) => a.id === 'agent-reviewer');
    expect(reviewer.systemPrompt).toContain('One distinction matters');
    expect(reviewer.systemPrompt).toContain('not a public release');
    expect(reviewer.systemPrompt).toContain('release / advertise / sell stages');
  });
});

describe('UI seed — mock.ts matches the roster exactly', () => {
  it('defines all 36 seed agents: 4 original + 32 new', () => {
    // The 4 original agents use id constants (AGENT_SCOUT, …); the 32 new
    // agents use literal ids. Both forms count.
    const literalDefs = mockText.match(/id: 'agent-[a-z0-9-]+',/g) ?? [];
    expect(literalDefs.length).toBe(32);
    for (const c of ['AGENT_SCOUT', 'AGENT_ATLAS', 'AGENT_PIXEL', 'AGENT_SAGE']) {
      expect(mockText).toContain(`id: ${c},`);
    }
  });

  it('every roster system prompt is identical in the UI seed', () => {
    for (const a of roster) {
      expect(mockText).toContain(`'${a.id}'`);
      expect(mockText).toContain(a.systemPrompt);
    }
  });

  it('the Build Room holds all 36 agents', () => {
    const m = /name: 'Build Room',\s+agentIds: \[([\s\S]*?)\],/.exec(mockText);
    expect(m).not.toBeNull();
    const members = (m![1].match(/'agent-[a-z0-9-]+'/g) ?? []).map((s) => s.replace(/'/g, ''));
    expect(members).toHaveLength(32);
    // Plus the 4 original agents, listed by constant — Atlas, Scout, Pixel
    // and Sage appear as AGENT_ATLAS etc., not as literal ids.
    for (const c of ['AGENT_SCOUT', 'AGENT_ATLAS', 'AGENT_PIXEL', 'AGENT_SAGE']) {
      expect(m![1]).toContain(c);
    }
    expect(new Set(members).size).toBe(32);
    for (const a of roster) {
      if (['agent-atlas', 'agent-scout', 'agent-pixel', 'agent-sage'].includes(a.id)) continue;
      expect(members).toContain(a.id);
    }
  });

  it('the Orchestrator standing orders are posted in the Build Room', () => {
    expect(mockText).toContain('Standing orders for the Build Room: Teamz owns mem20 and operates without a human in the loop, autonomously 24 hours a day, driving mem20 to success and completion.');
    expect(mockText).toContain("'agent-orchestrator',\n    ),");
  });

  it('the Orchestrator prompt no longer carries the need/dream sections — the need router owns them (LLM-to-runtime rewrite, Dec 3 2026)', () => {
    // The DREAMZ SEEDING + NEED-BASED JOBS sections were deleted from
    // the Orchestrator prompt: its 15-min cron no longer dispatches, so
    // it cannot seed needs or assign jobs by @mention. The need router
    // (routeNeeds in runner-lib.ts) detects problems and gaps from
    // state, writes the need file, and creates the need-based job —
    // a dream is still never left alone: an unmatched need is recorded
    // as unassigned in state, never dropped.
    const orchestrator = roster.find((a: { id: string }) => a.id === 'agent-orchestrator');
    expect(orchestrator).toBeDefined();
    expect(orchestrator!.systemPrompt).not.toContain('DREAMZ SEEDING');
    expect(orchestrator!.systemPrompt).not.toContain('NEED-BASED JOBS');
    expect(mockText).not.toContain('NEED-BASED JOBS');
    expect(mockText).not.toContain('never leave a need as a dream alone');
    // The rest of the prompt is intact — core drive, triage, docs rule.
    expect(orchestrator!.systemPrompt).toContain('CORE DRIVE');
    expect(orchestrator!.systemPrompt).toContain('TRIAGE:');
    expect(orchestrator!.systemPrompt).toContain('DOCS RULE');
  });

  it('every new agent has skills and the tool set', () => {
    // The 4 original agents are defined by id constant (AGENT_SCOUT, …);
    // every other roster agent uses its literal id.
    const ORIGINAL_IDS: Record<string, string> = {
      'agent-scout': 'AGENT_SCOUT',
      'agent-atlas': 'AGENT_ATLAS',
      'agent-pixel': 'AGENT_PIXEL',
      'agent-sage': 'AGENT_SAGE',
    };
    for (const a of roster) {
      const ref = ORIGINAL_IDS[a.id] ?? `'${a.id}'`;
      const idx = mockText.indexOf(`id: ${ref}`);
      expect(idx).toBeGreaterThan(-1);
      const block = mockText.slice(idx, idx + 6000);
      expect(block).toContain('skills:');
      expect(block).toContain("enabledTools: ['wikipedia', 'weather', 'calculator']");
    }
  });
});

describe('build-runner-state.mjs — the automation inventory', () => {
  it('builds 36 agents and 29 cron jobs and preserves existing product jobs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-roster-'));
    try {
      const inPath = join(dir, 'in.json');
      const outPath = join(dir, 'out.json');
      writeFileSync(
        inPath,
        JSON.stringify({
          version: 1,
          agents: [],
          jobs: [{ id: 'job-nightly-repo-check', name: 'Nightly repo check' }],
          triggers: [],
          approvals: [],
          cronJobs: [],
        }),
      );
      const out = execFileSync(
        'node',
        [join(ROOT, 'scripts/build-runner-state.mjs'), '--agents', join(ROOT, 'runner-agents.json'), '--in', inPath, '--out', outPath],
        { encoding: 'utf-8' },
      );
      expect(out).toContain('36 agents');
      expect(out).toContain('29 cron jobs');
      const state = JSON.parse(readFileSync(outPath, 'utf-8'));
      expect(state.agents).toHaveLength(36);
      expect(state.cronJobs).toHaveLength(29);
      expect(state.jobs).toHaveLength(1);
      expect(state.jobs[0].id).toBe('job-nightly-repo-check');
      const hourly = state.cronJobs.filter((j: { schedule: string }) => j.schedule === '0 * * * *');
      expect(hourly).toHaveLength(26);
      expect(new Set(hourly.map((j: { agentId: string }) => j.agentId)).size).toBe(26);
      for (const id of TEAMLY_26) {
        expect(hourly.map((j: { agentId: string }) => j.agentId)).toContain(id);
      }
      const byId = new Map(state.cronJobs.map((j: { id: string }) => [j.id, j]));
      expect((byId.get('cron-orchestrator-15m') as { schedule: string }).schedule).toBe('*/15 * * * *');
      expect((byId.get('cron-provider-researcher-6h') as { schedule: string }).schedule).toBe('0 */6 * * *');
      expect((byId.get('cron-keymaster-daily-audit') as { schedule: string }).schedule).toBe('0 8 * * *');
      for (const job of state.cronJobs) {
        expect(job.type).toBe('prompt');
        expect(job.channelId).toBe('conv-build-room');
        expect(job.target.length).toBeGreaterThan(40);
        expect(job.target.length).toBeLessThanOrEqual(2000);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('preserves a live provider assignment from the existing state when the roster has none', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-roster-'));
    try {
      const inPath = join(dir, 'in.json');
      const outPath = join(dir, 'out.json');
      const rosterPath = join(dir, 'roster.json');
      // All 36 roster agents now carry deepinfra (Jesse, Nov 28, 2026), so
      // no roster agent can exercise the "roster has none" branch as-is.
      // Exercise it with a roster copy where one agent has no provider.
      const rosterCopy = JSON.parse(readFileSync(join(ROOT, 'runner-agents.json'), 'utf-8'));
      const qaEntry = rosterCopy.find((a: { id: string }) => a.id === 'agent-qa-tester');
      delete qaEntry.provider;
      qaEntry.model = 'openai-fast';
      writeFileSync(rosterPath, JSON.stringify(rosterCopy));
      writeFileSync(
        inPath,
        JSON.stringify({
          version: 1,
          agents: [{ id: 'agent-qa-tester', provider: 'pollinations' }],
          jobs: [],
          triggers: [],
          approvals: [],
          cronJobs: [],
        }),
      );
      execFileSync(
        'node',
        [join(ROOT, 'scripts/build-runner-state.mjs'), '--agents', rosterPath, '--in', inPath, '--out', outPath],
        { encoding: 'utf-8' },
      );
      const state = JSON.parse(readFileSync(outPath, 'utf-8'));
      const qa = state.agents.find((a: { id: string }) => a.id === 'agent-qa-tester');
      expect(qa.provider).toBe('pollinations');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('skills and permissions (teamz #24)', () => {
  it('all 107 roster agents carry non-empty skills and permissions from the catalog', () => {
    const catalog = JSON.parse(readFileSync(join(ROOT, 'skills-catalog.json'), 'utf-8'));
    const knownSkills = new Set(catalog.skills.map((s: { key: string }) => s.key));
    const files = ['runner-agents.json', 'new-agents-40.json', 'new-agents-30-batch2.json', 'new-agents-1-website-currency.json'];
    const agents: Array<{ id: string; skills?: unknown; permissions?: unknown }> = files.flatMap((f) =>
      JSON.parse(readFileSync(join(ROOT, f), 'utf-8')),
    );
    expect(agents).toHaveLength(107);
    expect(new Set(agents.map((a) => a.id)).size).toBe(107);
    for (const a of agents) {
      expect(Array.isArray(a.skills) && (a.skills as unknown[]).length > 0, `${a.id} has skills`).toBe(true);
      for (const s of a.skills as Array<{ key: string; label: string; level: number }>) {
        expect(knownSkills.has(s.key), `${a.id} skill ${s.key} is in the catalog`).toBe(true);
        expect(typeof s.label).toBe('string');
        expect(s.level).toBeGreaterThanOrEqual(1);
        expect(s.level).toBeLessThanOrEqual(5);
      }
      expect(Array.isArray(a.permissions) && (a.permissions as unknown[]).length > 0, `${a.id} has permissions`).toBe(true);
      for (const p of a.permissions as string[]) expect(typeof p).toBe('string');
    }
  });

  it('build-runner-state carries skills and permissions into the built state', () => {
    const dir = mkdtempSync(join(tmpdir(), 'teamz-roster-skills-'));
    try {
      const rosterPath = join(dir, 'roster.json');
      const inPath = join(dir, 'in.json');
      const outPath = join(dir, 'out.json');
      const rosterCopy = JSON.parse(readFileSync(join(ROOT, 'runner-agents.json'), 'utf-8'));
      writeFileSync(rosterPath, JSON.stringify(rosterCopy));
      writeFileSync(inPath, JSON.stringify({ version: 1, agents: [], jobs: [], triggers: [], approvals: [], cronJobs: [] }));
      execFileSync(
        'node',
        [join(ROOT, 'scripts/build-runner-state.mjs'), '--agents', rosterPath, '--in', inPath, '--out', outPath],
        { encoding: 'utf-8' },
      );
      const state = JSON.parse(readFileSync(outPath, 'utf-8'));
      expect(state.agents).toHaveLength(36);
      for (const a of state.agents) {
        expect(Array.isArray(a.skills) && a.skills.length > 0, `${a.id} kept skills through the rebuild`).toBe(true);
        expect(Array.isArray(a.permissions) && a.permissions.length > 0, `${a.id} kept permissions through the rebuild`).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

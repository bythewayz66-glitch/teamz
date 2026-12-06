#!/usr/bin/env node
/**
 * Assign skills + permissions to every Teamz roster agent (teamz #24).
 *
 * Jesse, Nov 28, 2026: skills and permissions were claimed done 4-5 times
 * and were still empty on all 107 agents (verified 0/107 in live state).
 * This script is the durable fix: it writes `skills` ({key, label, level},
 * the shape buildToolSystemPrompt already renders) and `permissions`
 * (the tool names the agent may call — enforced by the endpoint) into
 * the four roster files, from a small set of profiles. Re-run it after
 * editing the catalog or a profile; it is idempotent.
 *
 * Usage: node scripts/assign-skills-permissions.mjs [--dry-run]
 *   --dry-run prints the assignment table + counts without writing.
 * Exit non-zero when any agent is unassigned or a skill key is unknown.
 */
import { readFileSync, writeFileSync } from 'node:fs';

const DRY_RUN = process.argv.includes('--dry-run');
const CATALOG = JSON.parse(readFileSync(new URL('../skills-catalog.json', import.meta.url), 'utf-8'));
const KNOWN_SKILLS = new Map(CATALOG.skills.map((s) => [s.key, s.label]));
// The guidance line for each skill. Written into the roster record so the
// deployed endpoint (which runs alone in /opt/teamz-agent and cannot read
// this repo's catalog) can render it. See docs/roster-audit.md, section 3.
const KNOWN_DESCRIPTIONS = new Map(CATALOG.skills.map((s) => [s.key, s.description]));

const READ = ['wikipedia', 'weather', 'calculator', 'web_search', 'fetch_url', 'repo_read', 'room_read', 'toolchest_search'];
const STANDARD = [...READ, 'toolchest_call'];
const MAKER = [...STANDARD, 'stage_patch'];
const BUILDER = [...MAKER, 'shell'];
const OPERATOR = [...STANDARD, 'create_automation', 'add_provider', 'reassign_agent'];
const ALL = [...BUILDER, 'create_automation', 'add_provider', 'reassign_agent'];

// profile: skills as [key, level] pairs, tools as a permission list,
// memory as the mem20 storage/retrieval method this profile's agents
// use for their own episodic records (teamz #33, Nov 29, 2026 —
// Jesse: different agents, different methods, so mem20's corpus gets
// diverse records). The shared team namespace is written by ALL agents
// regardless of method — the diversity lives in the per-agent record.
// Valid methods: namespaces (shared namespace), ledger (topic recall),
// self-model (identity + reflection), semantic (vector), graph
// (graph retrieval), simulated (TTL'd sandbox records, promoted when
// verified), pinned (durable reference blocks). Hybrid recall is the
// fallback for every group, not an assigned method.
const PROFILES = {
  orchestrator: { skills: [['orchestration', 5], ['triage', 5], ['project-mgmt', 4], ['review', 4]], tools: ALL, memory: 'self-model' },
  reviewer: { skills: [['review', 5], ['code-review', 4], ['ethics', 4], ['fact-checking', 4]], tools: BUILDER, memory: 'self-model' },
  triage: { skills: [['triage', 5], ['orchestration', 4], ['review', 3]], tools: STANDARD, memory: 'namespaces' },
  keymaster: { skills: [['security', 5], ['research', 3], ['devops', 3]], tools: [...STANDARD, 'add_provider', 'reassign_agent'], memory: 'pinned' },
  engineer: { skills: [['debugging', 4], ['code-review', 4], ['testing', 4]], tools: BUILDER, memory: 'graph' },
  researcher: { skills: [['research', 5], ['fact-checking', 4], ['data-analysis', 3]], tools: STANDARD, memory: 'semantic' },
  writer: { skills: [['writing', 5], ['editing', 4], ['research', 3]], tools: MAKER, memory: 'ledger' },
  business: { skills: [['marketing', 4], ['research', 4], ['writing', 3]], tools: STANDARD, memory: 'simulated' },
  support: { skills: [['customer-success', 5], ['writing', 4], ['research', 3]], tools: STANDARD, memory: 'ledger' },
  governance: { skills: [['compliance', 5], ['review', 4], ['ethics', 4]], tools: STANDARD, memory: 'pinned' },
  leadership: { skills: [['project-mgmt', 5], ['orchestration', 4], ['writing', 3]], tools: BUILDER, memory: 'self-model' },
  assistant: { skills: [['research', 4], ['writing', 4], ['project-mgmt', 3]], tools: STANDARD, memory: 'namespaces' },
  mem20: { skills: [['memory-curation', 5], ['fact-checking', 4], ['documentation', 4]], tools: STANDARD, memory: 'graph' },
  prompt: { skills: [['prompt-engineering', 5], ['model-eval', 4], ['testing', 3]], tools: BUILDER, memory: 'semantic' },
};

// Specialty skill per keyword, layered on the base profile's skills.
const SPECIALTY = [
  [/frontend-performance|performance/, 'performance'], [/frontend/, 'frontend'], [/backend/, 'backend'], [/api-design/, 'api-design'],
  [/devops|infrastructure/, 'devops'], [/security/, 'security'],
  [/testing|test-automation|tester/, 'testing'], [/mobile/, 'mobile'], [/accessibility/, 'accessibility'],
  [/observability/, 'observability'], [/migration/, 'migration'], [/release/, 'release-mgmt'],
  [/database|data-engineer|data-quality/, 'data-engineering'], [/documentation|technical-writer/, 'documentation'],
  [/drift/, 'drift-monitoring'], [/usage-analyst|data-analysis|feedback|retention/, 'data-analysis'],
  [/search-relevance/, 'data-analysis'], [/model-eval/, 'model-eval'], [/embedding|knowledge-graph/, 'data-engineering'],
  [/privacy|bias/, 'ethics'], [/conversation-design/, 'conversation-design'],
  [/seo/, 'seo'], [/social-media/, 'social-media'], [/video/, 'video'], [/podcast/, 'podcast'],
  [/tutorial/, 'tutorial'], [/newsletter/, 'writing'], [/changelog/, 'editing'],
  [/sales/, 'sales'], [/pricing/, 'pricing'], [/finance|billing/, 'finance'],
  [/legal/, 'legal'], [/partnership|affiliate/, 'partnerships'], [/investor|grant/, 'investor-relations'],
  [/procurement|vendor/, 'procurement'], [/risk/, 'risk-mgmt'],
  [/market-research|competitor/, 'market-research'], [/community|forum/, 'community'],
  [/incident/, 'incident-response'], [/backup/, 'infrastructure'], [/cost-optimizer/, 'performance'],
  [/onboarding/, 'onboarding'], [/memory-curator/, 'memory-curation'],
  [/localization/, 'writing'], [/chaos/, 'testing'], [/tooling/, 'devops'],
  [/data-annotator/, 'data-analysis'], [/git-workflow/, 'devops'],
  [/minimal-change/, 'code-review'], [/ai-engineer/, 'backend'], [/bug-analysis/, 'debugging'],
  [/code-review/, 'code-review'], [/integration/, 'api-design'], [/advocate/, 'community'],
];

// Explicit profile per agent id; everything else is classified by keyword.
const OVERRIDES = {
  'agent-orchestrator': 'orchestrator',
  'agent-reviewer': 'reviewer',
  'agent-triage': 'triage',
  'agent-keymaster': 'keymaster',
  'agent-mem20-assistant': 'mem20',
  'agent-memory-curator': 'mem20',
  'agent-prompt-engineer': 'prompt',
  'agent-prompt-librarian': 'prompt',
  'agent-prompt-tester': 'prompt',
  'agent-skill-builder': 'prompt',
  'agent-provider-researcher': 'researcher',
  'agent-zcorps-orchestrator': 'leadership',
  'agent-ceo-assistant': 'leadership',
  'agent-senior-project-manager': 'leadership',
  'agent-scout': 'researcher',
  'agent-pixel': 'writer',
  'agent-sage': 'governance',
  'agent-atlas': 'leadership',
  // These five fell through to the `assistant` fallback because no keyword
  // matched their id (docs/roster-audit.md, section 1). Each has a clear
  // role, so it gets the profile that role actually needs.
  'agent-daily-planner': 'leadership',
  'agent-reading-companion': 'writer',
  'agent-personal-growth-mentor': 'leadership',
  'agent-meeting-notes-specialist': 'writer',
  'agent-customer-interviewer': 'researcher',
  'agent-ethics-reviewer': 'governance',
  'agent-legal-reviewer': 'governance',
  'agent-compliance-officer': 'governance',
  'agent-security-auditor': 'governance',
  'agent-bias-auditor': 'governance',
  'agent-code-reviewer': 'engineer',
  'agent-bug-analysis-agent': 'engineer',
  'agent-git-workflow-master': 'engineer',
  'agent-analytics-reporter': 'researcher',
  'agent-website-currency-agent': 'researcher',
  'agent-qa-tester': 'engineer',
  'agent-incident-responder': 'engineer',
  'agent-cost-optimizer': 'engineer',
};

function profileFor(agent) {
  if (OVERRIDES[agent.id]) return OVERRIDES[agent.id];
  const id = agent.id;
  if (/engineer|developer|architect|tester|workflow|designer/.test(id)) return 'engineer';
  if (/research|analyst|monitor|auditor|checker|curator|evaluator|annotator/.test(id)) return 'researcher';
  if (/writ|creator|producer|content/.test(id)) return 'writer';
  if (/sales|marketing|seo|growth-hacker|partnership|investor|legal|billing|finance|procurement|vendor|risk|affiliate|grant|pricing|social/.test(id)) return 'business';
  if (/customer-success|support|community|moderator|onboarding/.test(id)) return 'support';
  if (/manager|planner|mentor|assistant/.test(id)) return 'leadership';
  return 'assistant';
}

/**
 * A distinguishing skill per agent, for the seven agents whose whole skill
 * list was drawn from the fleet's five most common skills (docs/roster-audit.md,
 * section 1). Those agents were indistinguishable from each other on skills
 * alone: a code reviewer, a QA tester and a chaos engineer all carried
 * `testing + debugging + code-review`. Each entry below adds the one skill
 * that says what the agent actually does, at level 3 so it does not displace
 * the profile's core depth.
 *
 * The catalog has no localization or i18n skill, so the Localization Engineer
 * gets `accessibility` — the nearest honest fit — rather than a key that does
 * not exist.
 */
const EXTRA_SKILLS = {
  'agent-code-reviewer': 'security',
  'agent-qa-tester': 'release-mgmt',
  'agent-bug-analysis-agent': 'observability',
  'agent-minimal-change-engineer': 'migration',
  'agent-test-automation-engineer': 'devops',
  'agent-localization-engineer': 'accessibility',
  'agent-chaos-engineer': 'incident-response',
};

function skillsFor(agent, profileName) {
  const base = PROFILES[profileName].skills.map(([key, level]) => ({ key, label: KNOWN_SKILLS.get(key), level }));
  const specialty = SPECIALTY.find(([re]) => re.test(agent.id))?.[1];
  if (specialty) {
    const existing = base.find((s) => s.key === specialty);
    if (existing) {
      existing.level = 5;
      base.splice(base.indexOf(existing), 1);
      base.unshift(existing);
    } else {
      base.unshift({ key: specialty, label: KNOWN_SKILLS.get(specialty), level: 5 });
    }
  }
  // The distinguishing skill goes on last, at level 3, so it survives the
  // slice(0, 5) without displacing the profile's core depth. If the agent
  // already holds it (e.g. a specialty put it there), leave that level alone.
  const extra = EXTRA_SKILLS[agent.id];
  if (extra && !base.some((s) => s.key === extra)) {
    base.push({ key: extra, label: KNOWN_SKILLS.get(extra), level: 3 });
  }
  for (const s of base) {
    if (!KNOWN_SKILLS.has(s.key)) throw new Error(`unknown skill key ${s.key} for ${agent.id}`);
    if (!s.label) throw new Error(`skill ${s.key} has no label in the catalog`);
    // Carry the guidance line into the roster record. The endpoint renders
    // it, so an agent is told what "Code Review" means, not just its name.
    s.description = KNOWN_DESCRIPTIONS.get(s.key);
    if (!s.description) throw new Error(`skill ${s.key} has no description in the catalog`);
  }
  return base.slice(0, 5);
}

const FILES = ['runner-agents.json', 'new-agents-40.json', 'new-agents-30-batch2.json', 'new-agents-1-website-currency.json'];
const MEMORY_METHODS = ['namespaces', 'ledger', 'self-model', 'semantic', 'graph', 'simulated', 'pinned'];
let total = 0;
const byProfile = {};
const byMethod = {};
const rows = [];
for (const file of FILES) {
  const agents = JSON.parse(readFileSync(new URL(`../${file}`, import.meta.url), 'utf-8'));
  for (const agent of agents) {
    const profileName = profileFor(agent);
    const skills = skillsFor(agent, profileName);
    const tools = PROFILES[profileName].tools;
    const memoryMethod = PROFILES[profileName].memory;
    if (!MEMORY_METHODS.includes(memoryMethod)) throw new Error(`profile ${profileName} has unknown memory method ${memoryMethod}`);
    total += 1;
    byProfile[profileName] = (byProfile[profileName] ?? 0) + 1;
    byMethod[memoryMethod] = (byMethod[memoryMethod] ?? 0) + 1;
    rows.push({ id: agent.id, profile: profileName, skills: skills.map((s) => `${s.key}:${s.level}`).join(','), tools: tools.length, memoryMethod });
    if (!DRY_RUN) {
      agent.skills = skills;
      agent.permissions = tools;
      agent.memoryMethod = memoryMethod;
    }
  }
  if (!DRY_RUN) writeFileSync(new URL(`../${file}`, import.meta.url), JSON.stringify(agents, null, 2) + '\n', 'utf-8');
}

console.log(`agents: ${total}`);
console.log('by profile:', JSON.stringify(byProfile));
console.log('by memory method:', JSON.stringify(byMethod));
for (const r of rows) console.log(`  ${r.id} [${r.profile}] skills=${r.skills} tools=${r.tools} memory=${r.memoryMethod}`);
const bad = rows.filter((r) => !r.skills || r.tools === 0 || !r.memoryMethod);
if (bad.length) { console.error(`UNASSIGNED: ${bad.length}`); process.exit(1); }
console.log(DRY_RUN ? 'dry run only — no files written' : `wrote ${FILES.length} roster files`);

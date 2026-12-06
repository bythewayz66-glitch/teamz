#!/usr/bin/env node
/**
 * ============================================================================
 *  Roster audit — skill-to-role fit, and whether declared credentials resolve.
 * ============================================================================
 *
 *  Two questions the roster cannot answer about itself, because both are
 *  claims that look satisfied while being hollow:
 *
 *  1. SKILL-TO-ROLE FIT. Every one of the 107 agents has 3-5 skills, so
 *     "skills are assigned" is true. But assign-skills-permissions.mjs hands
 *     out a small set of profiles, and an agent that fell through to the
 *     fallback profile carries the same generic skills as every other
 *     unclassified agent. This audit groups agents by skill signature and by
 *     profile, and flags the ones whose skills say nothing about their role.
 *
 *  2. CREDENTIAL RESOLUTION. docs/credential-inventory.json lists eight
 *     credentials with a status. "present" is a claim about a file existing
 *     on jnet1 — it is not a claim that the code that needs the credential
 *     can actually reach it. This audit checks, for each credential, whether
 *     the source it declares is consumed anywhere in the repo, whether a
 *     deploy unit or env example sets it, and whether it is in this process's
 *     environment. It never reads or prints a value.
 *
 *  Output: docs/roster-audit.md. Read-only — this script writes one report
 *  and changes nothing else.
 *
 *  Usage: node scripts/audit-roster.mjs
 */

import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { join, relative } from 'node:path';

const ROOT = process.cwd();
const ROSTER_FILES = [
  'runner-agents.json',
  'new-agents-40.json',
  'new-agents-30-batch2.json',
  'new-agents-1-website-currency.json',
];

const catalog = JSON.parse(readFileSync(join(ROOT, 'skills-catalog.json'), 'utf-8'));
const catalogByKey = new Map(catalog.skills.map((s) => [s.key, s]));
const inventory = JSON.parse(readFileSync(join(ROOT, 'docs/credential-inventory.json'), 'utf-8'));

const agents = ROSTER_FILES.flatMap((f) =>
  JSON.parse(readFileSync(join(ROOT, f), 'utf-8')).map((a) => ({ ...a, _file: f })),
);

/* ---------------------------------------------------------------------------
 * 1. Skill-to-role fit
 * ------------------------------------------------------------------------- */

/**
 * The profile table, read from the assignment script itself rather than
 * duplicated here — if the script changes, the audit follows it. We parse the
 * PROFILES object's keys and the OVERRIDES map, which is enough to say which
 * profile an agent landed in and which profile is the fallback.
 */
const assignSrc = readFileSync(join(ROOT, 'scripts/assign-skills-permissions.mjs'), 'utf-8');

function profileNames() {
  const start = assignSrc.indexOf('const PROFILES = {');
  const end = assignSrc.indexOf('\n};', start);
  const block = assignSrc.slice(start, end);
  return [...block.matchAll(/^\s{2}([a-z]+):\s*\{/gm)].map((m) => m[1]);
}

function overrides() {
  const start = assignSrc.indexOf('const OVERRIDES = {');
  const end = assignSrc.indexOf('\n};', start);
  const block = assignSrc.slice(start, end);
  const map = new Map();
  for (const m of block.matchAll(/'([^']+)':\s*'([a-z]+)'/g)) map.set(m[1], m[2]);
  return map;
}

/** The fallback profile: the last `return` in profileFor(). */
function fallbackProfile() {
  const start = assignSrc.indexOf('function profileFor(');
  const end = assignSrc.indexOf('\n}', start);
  const block = assignSrc.slice(start, end);
  const returns = [...block.matchAll(/return '([a-z]+)'/g)].map((m) => m[1]);
  return returns[returns.length - 1];
}

const PROFILES = profileNames();
const OVERRIDES = overrides();
const FALLBACK = fallbackProfile();

/** Re-derive the profile an agent landed in, mirroring profileFor(). */
function profileFor(agent) {
  if (OVERRIDES.has(agent.id)) return OVERRIDES.get(agent.id);
  const id = agent.id;
  if (/engineer|developer|architect|tester|workflow|designer/.test(id)) return 'engineer';
  if (/research|analyst|monitor|auditor|checker|curator|evaluator|annotator/.test(id)) return 'researcher';
  if (/writ|creator|producer|content/.test(id)) return 'writer';
  if (/sales|marketing|seo|growth-hacker|partnership|investor|legal|billing|finance|procurement|vendor|risk|affiliate|grant|pricing|social/.test(id)) return 'business';
  if (/customer-success|support|community|moderator|onboarding/.test(id)) return 'support';
  if (/manager|planner|mentor|assistant/.test(id)) return 'leadership';
  return FALLBACK;
}

const skillSignature = (a) => (a.skills ?? []).map((s) => s.key).join('+');

// How many agents hold each skill — a skill held by most of the fleet is not
// a signal about any one agent's role.
const skillCounts = new Map();
for (const a of agents) {
  for (const s of a.skills ?? []) skillCounts.set(s.key, (skillCounts.get(s.key) ?? 0) + 1);
}
const FLEET = agents.length;
// A skill held by more than a third of the fleet is broad enough that it says
// little about any one agent's role. 60% found nothing; 35% is where the
// profile table's own base skills sit, which is the honest line.
const UBIQUITY_THRESHOLD = 0.35;

const ubiquitous = [...skillCounts.entries()]
  .filter(([, n]) => n / FLEET > UBIQUITY_THRESHOLD)
  .sort((a, b) => b[1] - a[1]);

// The five most common skills — the profile base skills. An agent whose whole
// skill list is drawn from these is carrying the profile default, not a
// role-specific set.
const TOP_N = 5;
const topSkills = new Set(
  [...skillCounts.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, TOP_N)
    .map(([k]) => k),
);

// Skills on a roster agent that the catalog does not define.
const unknownSkills = [];
for (const a of agents) {
  for (const s of a.skills ?? []) {
    if (!catalogByKey.has(s.key)) unknownSkills.push({ agent: a.id, key: s.key });
  }
}

// Agents in the fallback profile — the ones the classifier could not place.
const fallbackAgents = agents.filter((a) => profileFor(a) === FALLBACK);

// Agents whose every skill is drawn from the fleet's five most common skills:
// their skill list is the profile default, not a role-specific set.
const genericAgents = agents.filter((a) => {
  const skills = a.skills ?? [];
  if (skills.length === 0) return true;
  return skills.every((s) => topSkills.has(s.key));
});

// Group by identical skill signature.
const bySignature = new Map();
for (const a of agents) {
  const sig = skillSignature(a);
  if (!bySignature.has(sig)) bySignature.set(sig, []);
  bySignature.get(sig).push(a.id);
}

// Group by profile.
const byProfile = new Map();
for (const a of agents) {
  const p = profileFor(a);
  if (!byProfile.has(p)) byProfile.set(p, []);
  byProfile.get(p).push(a.id);
}

/* ---------------------------------------------------------------------------
 * 2. Credential resolution
 * ------------------------------------------------------------------------- */

/** Every text file under the given dirs, so we can grep for a declared source. */
function walkText(dir, out = []) {
  if (!existsSync(dir)) return out;
  for (const name of readdirSync(dir)) {
    if (name === 'node_modules' || name === '.git' || name === 'dist') continue;
    const p = join(dir, name);
    const st = statSync(p);
    if (st.isDirectory()) walkText(p, out);
    else if (/\.(mjs|js|ts|tsx|py|json|md|yml|yaml|service|env|example|sh)$/.test(name)) out.push(p);
  }
  return out;
}

const SEARCH_DIRS = ['scripts', 'src', 'deploy', 'server'].map((d) => join(ROOT, d));
const searchFiles = SEARCH_DIRS.flatMap((d) => walkText(d)).filter(
  // Never search this audit's own output or source — it would match itself.
  (f) => !/audit-roster\.mjs$/.test(f) && !/roster-audit\.md$/.test(f),
);
const searchCorpus = searchFiles.map((f) => ({ path: relative(ROOT, f), text: readFileSync(f, 'utf-8') }));

/**
 * The env var / path a credential declares, pulled from its `livesAt` and
 * `detail` fields.
 *
 * Only two shapes count as a declared source:
 *   - an env var: ALL_CAPS ending in a credential-ish suffix (KEY, TOKEN,
 *     SECRET, PASSWORD, OAUTH, CREDENTIAL), which excludes prose words like
 *     PROVIDER_RESEARCHER and PUSH_PATH;
 *   - a filesystem path: at least two segments, which excludes fragments
 *     like "/45s".
 * Anything else is prose, not a source, and is not searched for.
 */
function declaredSources(cred) {
  const text = `${cred.livesAt} ${cred.detail}`;
  const envs = [...text.matchAll(/\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:KEY|TOKEN|SECRET|PASSWORD|OAUTH|CREDENTIAL))\b/g)].map(
    (m) => m[1],
  );
  const paths = [...text.matchAll(/(\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+)/g)].map((m) => m[1]);
  return { envs: [...new Set(envs)], paths: [...new Set(paths)] };
}

/** Which files mention a token (case-sensitive for envs/paths). */
function mentions(token) {
  return searchCorpus.filter((f) => f.text.includes(token)).map((f) => f.path);
}

/** Is the credential's env var set in this process? Never prints the value. */
function envPresence(envs) {
  const set = envs.filter((e) => process.env[e] !== undefined && process.env[e] !== '');
  return { set, checked: envs };
}

/** Does a deploy unit or env example set the env var? */
function deploySets(envs) {
  const hits = [];
  for (const f of searchCorpus) {
    if (!/deploy\//.test(f.path)) continue;
    for (const e of envs) if (f.text.includes(e)) hits.push(`${f.path} (${e})`);
  }
  return [...new Set(hits)];
}

/**
 * A credential can be reachable through a mechanism the repo documents but
 * does not itself contain — a systemd drop-in on jnet1, the gh CLI's own
 * credential store, a connector on the VM. Those are real, and calling them
 * "unresolved" would be as dishonest as calling a missing key "present".
 *
 * So resolution is three-state:
 *   'resolved'   — the code consumes a declared source AND that source is
 *                  reachable (env, deploy unit, or a documented external
 *                  mechanism named in the inventory's own detail).
 *   'external'   — the code consumes it, and the inventory documents an
 *                  external mechanism, but nothing in this repo can confirm
 *                  it. Honest answer: reachable in principle, unverified here.
 *   'unresolved' — the code does not consume any declared source at all, or
 *                  nothing declares how it would be reached.
 */
const EXTERNAL_MECHANISM = /drop-in|EnvironmentFile|gh auth|gh CLI|connector|secure flow|Jesse's|held by Jesse|Muse/i;

const credentialRows = inventory.credentials.map((cred) => {
  const { envs, paths } = declaredSources(cred);
  const envMentions = envs.flatMap((e) => mentions(e).map((p) => `${e} → ${p}`));
  const pathMentions = paths.flatMap((p) => mentions(p).map((f) => `${p} → ${f}`));
  const consumed = [...new Set([...envMentions, ...pathMentions])];
  const deploy = deploySets(envs);
  const env = envPresence(envs);

  // Which agents depend on it: the inventory's own `neededBy`, plus any agent
  // whose systemPrompt names the credential's service.
  const serviceWord = cred.id.split('-')[0];
  const promptDependents = agents
    .filter((a) => new RegExp(serviceWord, 'i').test(a.systemPrompt ?? ''))
    .map((a) => a.id);

  const consumedInCode = consumed.length > 0;
  const reachableHere = env.set.length > 0 || deploy.length > 0;
  // A mechanism can be documented in the inventory entry itself, or in a
  // deploy file that names this credential's env var or its service (e.g. the
  // systemd unit comment describing the /etc/teamz-agent.env drop-in).
  const deployText = searchCorpus
    .filter(
      (f) =>
        /deploy\//.test(f.path) &&
        (envs.some((e) => f.text.includes(e)) || new RegExp(serviceWord, 'i').test(f.text)),
    )
    .map((f) => f.text)
    .join('\n');
  const documentedExternal = EXTERNAL_MECHANISM.test(`${cred.livesAt} ${cred.detail} ${deployText}`);

  let resolution;
  let reason;
  if (!consumedInCode) {
    resolution = 'unresolved';
    reason = 'no declared source is consumed anywhere in scripts/, src/, deploy/, server/';
  } else if (reachableHere) {
    resolution = 'resolved';
    reason = 'declared source is consumed in code and reachable here (env or deploy unit)';
  } else if (documentedExternal) {
    resolution = 'external';
    reason =
      'consumed in code; the inventory documents an external mechanism (systemd drop-in, gh CLI, connector, or the secure flow) that this repo cannot confirm';
  } else {
    resolution = 'unresolved';
    reason = 'consumed in code, but nothing declares how it is reached and it is not in this process env';
  }

  return {
    id: cred.id,
    what: cred.what,
    status: cred.status,
    neededBy: cred.neededBy,
    envs,
    paths,
    consumed,
    deploy,
    envSet: env.set,
    promptDependents,
    resolution,
    reason,
  };
});

/* ---------------------------------------------------------------------------
 * Report
 * ------------------------------------------------------------------------- */

const lines = [];
const p = (s = '') => lines.push(s);

p('# Roster audit — skill-to-role fit and credential resolution');
p();
p(`Generated by \`scripts/audit-roster.mjs\` on ${new Date().toISOString().slice(0, 10)}.`);
p('Read-only: this report changes nothing. It answers two questions the roster');
p('cannot answer about itself, because both are claims that look satisfied while');
p('being hollow.');
p();
p(`Fleet: **${agents.length} agents** across ${ROSTER_FILES.length} roster files, `);
p(`${catalog.skills.length} catalogued skills, ${inventory.credentials.length} inventoried credentials.`);
p();

p('## 1. Skill-to-role fit');
p();
p('### Assignment profiles');
p();
p(`The classifier in \`scripts/assign-skills-permissions.mjs\` places each agent in one of ${PROFILES.length} profiles.`);
p(`The fallback profile is **\`${FALLBACK}\`** — an agent that matches no keyword lands here.`);
p();
p('| Profile | Agents |');
p('|---|---|');
for (const [prof, ids] of [...byProfile.entries()].sort((a, b) => b[1].length - a[1].length)) {
  p(`| \`${prof}\` | ${ids.length} |`);
}
p();

p('### Generic filler');
p();
p(`A skill held by more than ${Math.round(UBIQUITY_THRESHOLD * 100)}% of the fleet is not a signal about any one agent's role.`);
p();
if (ubiquitous.length === 0) {
  p('No skill is held by more than the threshold — every skill discriminates.');
} else {
  p('| Skill | Agents holding it | Share |');
  p('|---|---|---|');
  for (const [key, n] of ubiquitous) {
    p(`| \`${key}\` | ${n} | ${Math.round((n / FLEET) * 100)}% |`);
  }
}
p();
p(`**Agents whose every skill is one of the fleet's five most common (${genericAgents.length}):** their skill list is the profile default, not a role-specific set.`);
p();
if (genericAgents.length === 0) {
  p('None — every agent holds at least one skill outside the fleet-wide top five.');
} else {
  for (const a of genericAgents) {
    p(`- \`${a.id}\` — ${(a.skills ?? []).map((s) => s.key).join(', ') || '(no skills)'}`);
  }
}
p();
p(`**Agents in the fallback profile \`${FALLBACK}\` (${fallbackAgents.length}):** the classifier could not place them by keyword.`);
p();
if (fallbackAgents.length === 0) {
  p('None.');
} else {
  for (const a of fallbackAgents) p(`- \`${a.id}\` — ${(a.skills ?? []).map((s) => s.key).join(', ')}`);
}
p();

p('### Skills not in the catalog');
p();
if (unknownSkills.length === 0) {
  p('None — every roster skill key is defined in `skills-catalog.json`.');
} else {
  for (const u of unknownSkills) p(`- \`${u.agent}\` holds \`${u.key}\`, which the catalog does not define`);
}
p();

p('### Identical skill signatures');
p();
p('Agents sharing an identical skill list are indistinguishable to the model on skills alone.');
p();
p('| Agents | Skill signature |');
p('|---|---|');
for (const [sig, ids] of [...bySignature.entries()].sort((a, b) => b[1].length - a[1].length)) {
  if (ids.length < 2) continue;
  p(`| ${ids.length} | \`${sig}\` |`);
}
p();

p('## 2. Credential resolution');
p();
p('`docs/credential-inventory.json` records **presence** — whether a file exists on');
p('jnet1. That is not the same as **resolution**: whether the code that needs the');
p('credential can actually reach a declared source. This section checks, per');
p('credential, whether the source it declares is consumed in the repo, whether a');
p('deploy unit or env example sets it, and whether it is in this process env.');
p('No value is read or printed.');
p();
p('| Credential | Inventory status | Consumed in code | Deploy/env sets it | In process env | Resolution |');
p('|---|---|---|---|---|---|');
for (const r of credentialRows) {
  p(
    `| \`${r.id}\` | ${r.status} | ${r.consumed.length > 0 ? 'yes' : '**no**'} | ${r.deploy.length > 0 ? 'yes' : 'no'} | ${r.envSet.length > 0 ? 'yes' : 'no'} | ${r.resolution === 'resolved' ? 'resolved' : r.resolution === 'external' ? 'external (unverified here)' : '**unresolved**'} |`,
  );
}
p();
p('`resolved` = the code consumes a declared source and it is reachable here.');
p('`external` = the code consumes it and the inventory documents a mechanism');
p('(systemd drop-in, gh CLI, connector, secure flow) this repo cannot confirm.');
p('`unresolved` = no declared source is consumed at all.');
p();
p('### Unresolved credentials');
p();
const unresolved = credentialRows.filter((r) => r.resolution === 'unresolved');
if (unresolved.length === 0) {
  p('None — every inventoried credential is consumed by code that needs it.');
} else {
  for (const r of unresolved) {
    p(`#### \`${r.id}\` — ${r.what}`);
    p();
    p(`- **Inventory status:** ${r.status}`);
    p(`- **Needed by:** ${r.neededBy}`);
    p(`- **Declared source:** ${[...r.envs, ...r.paths].join(', ') || '(none parsed)'}`);
    p(`- **Why unresolved:** ${r.reason}`);
    if (r.consumed.length > 0) p(`- **Consumed at:** ${r.consumed.slice(0, 6).join('; ')}`);
    if (r.promptDependents.length > 0) p(`- **Agents whose prompt names it:** ${r.promptDependents.join(', ')}`);
    p();
  }
}
p();
p('### External — reachable in principle, unverified from this repo');
p();
const external = credentialRows.filter((r) => r.resolution === 'external');
if (external.length === 0) {
  p('None.');
} else {
  for (const r of external) {
    p(`- \`${r.id}\` — ${r.reason}`);
    if (r.consumed.length > 0) p(`  - consumed at: ${r.consumed.slice(0, 4).join('; ')}`);
  }
}
p();
p('### Resolved credentials');
p();
const resolvedRows = credentialRows.filter((r) => r.resolution === 'resolved');
if (resolvedRows.length === 0) {
  p('None.');
} else {
  for (const r of resolvedRows) {
    p(`- \`${r.id}\` — ${r.reason}`);
  }
}
p();

p('## 3. The render gap (from `src/lib/runnerPromptParity.test.ts`)');
p();
p('The parity test proves the runner prompt is **faithful** to the roster: every');
p('agent\'s instructions, skill labels, permitted tools and budget survive the');
p('render. It also pins one place where the render is **thinner than the roster**:');
p();
p('`buildToolSystemPrompt` renders `## Skills` as bare labels —');
p('`Code Review, Testing, Debugging` — and never the description the catalog');
p('declares for each key. `skills-catalog.json`\'s own note says the endpoint');
p('"puts the top 6 by level into the agent\'s system prompt"; it puts the labels');
p('in, not the guidance. An agent is told it has "Code Review" and never told what');
p('that means — the same hollow claim the skill-vocabulary bridge fixed in Agent');
p('settings, one layer up.');
p();
p('This is recorded, not fixed: changing the render changes every agent\'s prompt');
p('and is a separate, reviewable change.');
p();

const outPath = join(ROOT, 'docs/roster-audit.md');
writeFileSync(outPath, lines.join('\n'), 'utf-8');

// Console summary so a CI run says something useful.
console.log(`roster audit → docs/roster-audit.md`);
console.log(`agents: ${agents.length}`);
console.log(`fallback profile: ${FALLBACK} (${fallbackAgents.length} agents)`);
console.log(`generic agents (all skills ubiquitous): ${genericAgents.length}`);
console.log(`unknown skill keys: ${unknownSkills.length}`);
console.log(`credentials: ${credentialRows.length}, resolved: ${resolvedRows.length}, external: ${external.length}, unresolved: ${unresolved.length}`);
for (const r of unresolved) console.log(`  UNRESOLVED ${r.id}: ${r.reason}`);
for (const r of external) console.log(`  EXTERNAL ${r.id}: ${r.reason}`);

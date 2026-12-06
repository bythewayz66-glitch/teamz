#!/usr/bin/env node
/**
 * build-runner-state.mjs — build /var/lib/teamz-runner/state.json from
 * the canonical roster (runner-agents.json) plus the automation inventory
 * defined below.
 *
 *   node scripts/build-runner-state.mjs \
 *     --agents runner-agents.json \
 *     --in  /var/lib/teamz-runner/state.json \
 *     --out /tmp/state-new.json \
 *     [--extra-agents new-agents-1-website-currency.json] \
 *     [--dream]
 *
 * --extra-agents adds agents that carry a `firstJob` (type "job") and
 * the recurring ProductJob built from it; without it the job never exists.
 *
 * --dream adds a 6-hourly Dream (scheduled self-review) cron job for the
 * Orchestrator, the Reviewer and the Website Currency Agent (the last needs
 * --extra-agents). Opt-in; see docs/DREAM.md. Existing Dream run history is kept.
 *
 * What it does:
 *   - Agents: wholesale from runner-agents.json (the single source of
 *     truth — 31 records: 26 Teamily agents + Reviewer + Orchestrator +
 *     Provider Researcher + Keymaster + Atlas). Any `provider` field on a
 *     record is carried through; it is how the Provider Researcher's
 *     reassignments persist.
 *   - CronJobs: wholesale from the inventory below — 26 hourly prompt jobs
 *     (one per Teamily agent, `0 * * * *`, conv-build-room), the
 *     Orchestrator every 15 minutes (`*\/15 * * * *`), the Provider
 *     Researcher every 6 hours (`0 *\/6 * * *`), and the Keymaster daily
 *     audit (`0 8 * * *`). Every target is a concrete, bounded task the
 *     agent can finish in ONE dispatch, read-only against /opt/mem20.
 *   - Preserved from --in (when it exists): jobs (including the Nightly
 *     repo check), approvals, triggers, channelMessages, rateLimitRescues.
 *
 * It never touches /opt/mem20 and never invents an agent: every cron job
 * names an agent id present in the roster, and the script exits non-zero
 * if any target references an agent that is not there.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

const BUILD_ROOM = 'conv-build-room';

/** The 26 hourly jobs: agent id -> the one-dispatch task. */
export const HOURLY_TASKS = {
  'agent-mem20-assistant':
    'Drift snapshot: list the five most likely sources of drift in mem20 right now (version skew, stale pins, doc/code disagreement, unwired tools, subsystem gaps), one line each with what would prove or disprove it. Work from what you know; do not claim to have read files you cannot see.',
  'agent-daily-planner':
    "Write the plan for the next hour: the single most important mem20 task, the next two, and what gets dropped if time runs out. One short paragraph per item, no more.",
  'agent-research-assistant':
    'Find one primary source relevant to mem20 this hour (a doc, a release note, or a standard) and summarise it in five lines with its citation. If you cannot reach a source, say so and name the source you tried.',
  'agent-writing-assistant':
    "Polish one paragraph of mem20 copy: take the mem20 one-line description and rewrite it tighter in Jesse's voice (direct, plain, concrete). Show the before and after, and name what you cut.",
  'agent-code-reviewer':
    'Review checklist for the next mem20 change: the five checks a reviewer must run before merge (correctness, minimal scope, naming, blast radius, tests) and the exact evidence each check needs. Do not claim to have read a diff you have not seen.',
  'agent-qa-tester':
    'Write the test plan for the next mem20 change: the five highest-risk areas, one test per area with exact steps and the expected result. A test that cannot fail for the right reason is not a test — flag any you write that way.',
  'agent-bug-analysis-agent':
    'Take the most recent mem20 failure mode you know of (a drift item, a blocked stage, a failed run) and narrow it: separate the trigger from the underlying condition, name the one datum that would split your hypotheses, and propose the smallest fix for the root cause.',
  'agent-frontend-developer':
    "Review the Teamz front end's narrow-screen case: list the three most likely breakages on a phone-width screen and the one-line fix for each. No code changes — findings only.",
  'agent-backend-architect':
    "Design note: the runner's next API contract change. Name the endpoint, its request/response shape, its error envelope, and the one failure mode it must survive. Keep it to ten lines.",
  'agent-data-engineer':
    'Data check: name the three datasets the runner produces (cron runs, stage runs, approvals) and for each, state its grain, what a duplicate row would look like, and how a re-run stays idempotent.',
  'agent-ai-engineer':
    'Evaluation note: pick one agent behaviour to measure this hour (e.g. Orchestrator mention accuracy), define the baseline, the eval set of five cases, and what "better" would look like as a number with uncertainty.',
  'agent-prompt-engineer':
    "Prompt audit: take one agent's system prompt and propose the shortest change that would make its behaviour more reliable — one variable changed, the failure mode it fixes, and how you would test it.",
  'agent-minimal-change-engineer':
    'Smallest-diff review: describe the smallest diff that would fix the most recent mem20 drift item you know of. No drive-by refactors; name exactly which files change and which do not.',
  'agent-git-workflow-master':
    "Git hygiene check: list the three rules that keep mem20's history clean right now (commit size, messages, no force-pushes to shared branches) and the one violation most likely this week, with how to prevent it.",
  'agent-codebase-onboarding-engineer':
    'Onboarding note: the smallest real task a newcomer could ship in mem20 this week. Name the task, the three files involved, and the concept they would learn by doing it.',
  'agent-technical-writer':
    'Docs check: name one place where the mem20 docs and the implementation most likely disagree right now, what the doc says, what the code does, and which one should change.',
  'agent-application-security-engineer':
    'Threat note: name the one injection or privilege-escalation path most worth checking in the runner/agent endpoint this hour, its likelihood and impact, and the mitigation.',
  'agent-product-researcher':
    "Competitive signal: name one public signal about agent-memory or multi-agent products from the last day, what it means for mem20's next decision, and its timestamp.",
  'agent-analytics-reporter':
    'Report: one primary metric for the runner this hour (e.g. dispatches completed vs failed), its guardrails, and how it could be gamed. State the uncertainty on the number.',
  'agent-reading-companion':
    'Reading note: summarise one mem20 doc or decision in five lines — what it actually says, the claims worth keeping, and the question that makes the next page land.',
  'agent-reality-checker':
    "Reality check: pick one claim about mem20's current state and trace it to its origin. State your confidence level and say plainly if it cannot be verified.",
  'agent-content-creator':
    "Content draft: one short post about what mem20 does, for one platform, in Jesse's voice. Lead with the concrete benefit, cut every hedge word, and name what the post will not claim.",
  'agent-meeting-notes-specialist':
    'Meeting note: from the last hour of Build Room activity, list the decisions actually made, the owner and deadline for each action item, and anything agreed without an owner.',
  'agent-ceo-assistant':
    "Priorities brief: what needs Jesse's decision today, what is waiting on whom, and what slipped in the last hour. No new commitments, no dates or prices without his say-so.",
  'agent-senior-project-manager':
    'Critical path: name the one dependency most likely to slip in mem20 this week, what it blocks, and the earliest warning sign.',
  'agent-personal-growth-mentor':
    'Habit check: one habit small enough to survive a bad week, tied to the mem20 goal, with one next step and how progress will be measured without noise.',
};

export const ORCHESTRATOR_TARGET =
  'Triage the Build Room (conv-build-room). Start by calling room_read with {"what": "unassigned"} to see what the agents delivered since your last run and what is still unassigned. ' +
  'For each piece of unassigned work, find the right agent with room_read {"what": "agents", "role": "<keyword>"} and @mention that agent by its exact name or @agent-id with a clear brief and the expected output, so the work moves. ' +
  'Never invent an agent or an assignment you cannot see in room_read. ' +
  'If you notice a need that keeps recurring, propose a new automation with the create_automation tool. ' +
  'If there is nothing to assign, say so in one line and report what each agent delivered. ' +
  'Standing orders: Teamz owns mem20 and operates without a human in the loop, autonomously 24 hours a day, driving mem20 to success and completion. ' +
  'You never spend money, release anything publicly, or delete anything — those need the Reviewer’s approval.';

export const PROVIDER_RESEARCHER_TARGET =
  'Provider research sweep: use web_search to find one new keyless, free LLM provider (no API key, no payment, no card) you have not tried before. ' +
  'Test it with a live call — reachable, keyless, returns a real reply. If it validates, add it with add_provider and reassign one agent to it with reassign_agent, recording the change and the reason. ' +
  'If it fails validation, record why and move on — never add a provider that failed, never add one that needs a key or payment. ' +
  'Then check the current load balancing: are agents spread across providers, or piled on one? Report the provider inventory and the assignment table.';

export const KEYMASTER_TARGET =
  'Credential audit: review the credential inventory (which credentials the system needs, where each one lives, what it is for, which system needs it). ' +
  'Report exactly what is present and what is missing and how Jesse can place each missing one through the secure flow. ' +
  'NEVER write, speak, or log a credential value — presence only. If a credential is missing, report it as missing; never proceed as if you had it.';

function buildCronJobs(agents) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const jobs = [];
  for (const [agentId, target] of Object.entries(HOURLY_TASKS)) {
    if (!byId.has(agentId)) throw new Error(`hourly task names unknown agent ${agentId}`);
    const agent = byId.get(agentId);
    jobs.push({
      id: `cron-hourly-${agentId.replace(/^agent-/, '')}`,
      name: `Hourly: ${agent.name}`,
      schedule: '0 * * * *',
      type: 'prompt',
      target,
      enabled: true,
      agentId,
      channelId: BUILD_ROOM,
      lastRunAt: null,
      runs: [],
    });
  }
  for (const [id, name, schedule, target, agentId] of [
    ['cron-orchestrator-15m', 'Orchestrator triage', '*/15 * * * *', ORCHESTRATOR_TARGET, 'agent-orchestrator'],
    ['cron-provider-researcher-6h', 'Provider research sweep', '0 */6 * * *', PROVIDER_RESEARCHER_TARGET, 'agent-provider-researcher'],
    ['cron-keymaster-daily-audit', 'Keymaster credential audit', '0 8 * * *', KEYMASTER_TARGET, 'agent-keymaster'],
  ]) {
    if (!byId.has(agentId)) throw new Error(`scheduled job ${id} names unknown agent ${agentId}`);
    jobs.push({
      id,
      name,
      schedule,
      type: 'prompt',
      target,
      enabled: true,
      agentId,
      channelId: BUILD_ROOM,
      lastRunAt: null,
      runs: [],
    });
  }
  return jobs;
}

/**
 * Dream (roadmap Phase 2): a 6-hourly self-review for the four starter
 * agents only. Opt-in via --dream; the fleet is deliberately not enrolled.
 * The reply must be one strict JSON report; the Teamz UI pins replies that
 * parse and the runner's own run record counts planned/ran/failed.
 */
export const DREAM_AGENT_IDS = ['agent-orchestrator', 'agent-reviewer', 'agent-website-currency-agent', 'agent-zcorps-orchestrator'];
export const DREAM_SCHEDULE = '0 */6 * * *';
export const DREAM_TARGET =
  'Dream: a scheduled self-review of your own recent work. Call room_read with {"what": "room"} and look only at what you said and did, and what was assigned to you, since your last Dream (about six hours ago). ' +
  'Decide whether anything about how you work should change: a repeated mistake, an instruction that misled you, a skill or tool you lacked. ' +
  'Use only what you can see in the room; never invent events. You do NOT change yourself: a change is a proposal that Jesse or the Reviewer decides on. If nothing needs changing, say so; that is a good outcome. ' +
  'Reply with ONLY one JSON object, no other text: ' +
  '{"changed": boolean, "summary": "one or two plain sentences", "findings": ["short observation"], "proposals": [{"target": "instructions"|"skills"|"tools"|"schedule"|"other", "change": "what to change", "why": "the evidence you saw"}]}. ' +
  '"changed" is true only with at least one proposal; if false, "proposals" is an empty list.';

/** Dream cron jobs for the starter agents. Run history of an existing Dream job is carried over so a rebuild never erases the record. */
export function buildDreamCronJobs(agents, existingCronJobs = []) {
  const byId = new Map(agents.map((a) => [a.id, a]));
  const previous = new Map((Array.isArray(existingCronJobs) ? existingCronJobs : []).filter((j) => j && typeof j.id === 'string').map((j) => [j.id, j]));
  return DREAM_AGENT_IDS.map((agentId) => {
    const agent = byId.get(agentId);
    if (!agent) throw new Error(`--dream names agent ${agentId}, which is not in the roster (the Website Currency Agent needs --extra-agents)`);
    const id = `cron-dream-${agentId.replace(/^agent-/, '')}`;
    const prev = previous.get(id);
    return {
      id,
      name: `Dream: ${agent.name}`,
      schedule: DREAM_SCHEDULE,
      type: 'prompt',
      target: DREAM_TARGET,
      enabled: true,
      agentId,
      channelId: BUILD_ROOM,
      lastRunAt: prev && typeof prev.lastRunAt === 'number' ? prev.lastRunAt : null,
      runs: prev && Array.isArray(prev.runs) ? prev.runs : [],
    };
  });
}

const EXTRA_AGENT_ENDPOINT = 'http://127.0.0.1:8897/chat';

/**
 * Turn an agent's `firstJob` (type "job") into a ProductJob the runner can
 * load: a single non-gated `design` stage, recurring hourly. The older
 * batch builders emitted `title` / `stages[].name` / `currentStage`, which
 * deserializeJob rejects ("unknown stage undefined"), so those jobs were
 * dropped with a WARN on every tick and never ran.
 */
export function firstJobToProductJob(agent, nowMs = Date.now()) {
  const fj = agent.firstJob;
  if (!fj || fj.type !== 'job') throw new Error(`${agent.id} has no firstJob of type "job"`);
  return {
    id: `job-${agent.id.replace(/^agent-/, '')}`,
    name: fj.title,
    description: fj.title,
    channelId: BUILD_ROOM,
    managerAgentId: null,
    stages: [
      {
        stage: 'design',
        agentId: agent.id,
        prompt: fj.prompt,
        expectedOutput: 'A short report (under 600 characters), or NO-CHANGE when nothing is verifiably wrong.',
        contextStages: [],
      },
    ],
    currentStageIndex: 0,
    status: 'active',
    schedule: { kind: 'interval', everyMs: 3_600_000 },
    enabled: true,
    lastRunAt: null,
    runs: [],
    createdAt: nowMs,
    updatedAt: nowMs,
    cyclesCompleted: 0,
    lastResetAt: null,
  };
}

/**
 * `extras` are agents with a `firstJob` that are not in the main roster
 * (e.g. new-agents-1-website-currency.json). Each is added to the roster
 * and its firstJob job is added unless a job with that id already exists.
 */
export function buildRunnerState(roster, existing = {}, extras = [], options = {}) {
  const rosterIds = new Set(roster.map((a) => a.id));
  for (const x of extras) {
    if (rosterIds.has(x.id)) throw new Error(`extra agent ${x.id} is already in the roster`);
  }
  roster = [...roster, ...extras.map((x) => ({ ...x, endpointUrl: x.endpointUrl ?? EXTRA_AGENT_ENDPOINT }))];
  // A runtime reassignment (Provider Researcher) sets an agent's
  // provider in state.json; the roster may not carry it yet. Preserve
  // an existing explicit provider when the roster record has none, so
  // rebuilding the state never silently wipes a live assignment.
  const existingProviders = new Map(
    (Array.isArray(existing.agents) ? existing.agents : [])
      .filter((a) => a && typeof a.id === 'string' && typeof a.provider === 'string')
      .map((a) => [a.id, a.provider]),
  );
  const agents = roster.map((a) => ({
    id: a.id,
    name: a.name,
    endpointUrl: a.endpointUrl,
    model: a.model,
    ...(a.provider ?? existingProviders.get(a.id)
      ? { provider: a.provider ?? existingProviders.get(a.id) }
      : {}),
    systemPrompt: a.systemPrompt,
    // Skills + permissions (teamz #24, Nov 28, 2026): assigned by
    // scripts/assign-skills-permissions.mjs from skills-catalog.json.
    // Carried through verbatim so a rebuild never silently drops them —
    // the previous builder's explicit field list is exactly how they
    // stayed empty after being "done" several times. Same for the
    // memory method (teamz #33): an agent whose method is stripped
    // silently falls back to 'namespaces' at the endpoint, which would
    // quietly undo the diversity assignment.
    ...(Array.isArray(a.skills) && a.skills.length ? { skills: a.skills } : {}),
    ...(Array.isArray(a.permissions) && a.permissions.length ? { permissions: a.permissions } : {}),
    ...(typeof a.memoryMethod === 'string' && a.memoryMethod ? { memoryMethod: a.memoryMethod } : {}),
  }));
  const jobs = Array.isArray(existing.jobs) ? [...existing.jobs] : [];
  for (const x of extras) {
    if (x.firstJob?.type !== 'job') continue;
    const job = firstJobToProductJob(x);
    if (!jobs.some((j) => j && j.id === job.id)) jobs.push(job);
  }
  // Cron jobs: the builder regenerates the hourly / fixed / Dream crons from
  // the roster, but a rebuild must never silently drop live work or erase
  // its record. A regenerated cron keeps its previous run history, and a
  // human-disabled cron stays disabled; every other existing cron (created
  // by automation or by hand, e.g. cron-daily-pixel) is carried over whole.
  const existingCronJobs = Array.isArray(existing.cronJobs) ? existing.cronJobs : [];
  const generatedCronJobs = [...buildCronJobs(agents), ...(options.dream ? buildDreamCronJobs(agents, existingCronJobs) : [])];
  const generatedCronIds = new Set(generatedCronJobs.map((j) => j.id));
  const previousCrons = new Map(existingCronJobs.filter((j) => j && typeof j.id === 'string').map((j) => [j.id, j]));
  for (const j of generatedCronJobs) {
    const prev = previousCrons.get(j.id);
    if (!prev) continue;
    if (typeof prev.lastRunAt === 'number') j.lastRunAt = prev.lastRunAt;
    if (Array.isArray(prev.runs)) j.runs = prev.runs;
    if (prev.enabled === false) j.enabled = false;
  }
  const keptCronJobs = existingCronJobs.filter((j) => j && typeof j.id === 'string' && !generatedCronIds.has(j.id));
  const cronJobs = [...generatedCronJobs, ...keptCronJobs];
  return {
    version: 1,
    agents,
    jobs,
    triggers: Array.isArray(existing.triggers) ? existing.triggers : [],
    approvals: Array.isArray(existing.approvals) ? existing.approvals : [],
    cronJobs,
    channelMessages: Array.isArray(existing.channelMessages) ? existing.channelMessages : [],
    rateLimitRescues: Array.isArray(existing.rateLimitRescues) ? existing.rateLimitRescues : [],
  };
}

function main() {
  const args = process.argv.slice(2);
  const get = (flag) => {
    const i = args.indexOf(flag);
    if (i === -1 || !args[i + 1]) throw new Error(`missing ${flag} <path>`);
    return args[i + 1];
  };
  const roster = JSON.parse(readFileSync(get('--agents'), 'utf-8'));
  if (!Array.isArray(roster) || roster.length === 0) throw new Error('roster is not a non-empty array');
  const inPath = get('--in');
  const existing = existsSync(inPath) ? JSON.parse(readFileSync(inPath, 'utf-8')) : {};
  const extraIdx = args.indexOf('--extra-agents');
  const extras = extraIdx === -1 ? [] : JSON.parse(readFileSync(args[extraIdx + 1], 'utf-8'));
  if (!Array.isArray(extras)) throw new Error('--extra-agents file is not an array');
  const state = buildRunnerState(roster, existing, extras, { dream: args.includes('--dream') });
  const outPath = get('--out');
  writeFileSync(outPath, JSON.stringify(state, null, 2) + '\n', 'utf-8');
  const generatedCronCount = Object.keys(HOURLY_TASKS).length + 3 + (args.includes('--dream') ? DREAM_AGENT_IDS.length : 0);
  const keptCronCount = state.cronJobs.length - generatedCronCount;
  console.log(
    `built ${outPath}: ${state.agents.length} agents, ${state.cronJobs.length} cron jobs ` +
      `(${Object.keys(HOURLY_TASKS).length} hourly + orchestrator + provider researcher + keymaster${args.includes('--dream') ? ` + ${DREAM_AGENT_IDS.length} dream` : ''}${keptCronCount > 0 ? ` + ${keptCronCount} kept` : ''}), ` +
      `${state.jobs.length} product jobs preserved, ${state.approvals.length} approvals preserved`,
  );
}

const isMain = process.argv[1] && import.meta.url === `file://${process.argv[1]}`;
if (isMain) main();

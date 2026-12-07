# Teamz supervisor layer — design

**Status: DESIGN — not yet injected into live state.**
Jesse's direct order, Dec 3, 2026 ~18:37 MST: "Build the supervisors."
Companion file: `docs/supervisors-agents.json` — the machine-readable injection
payload (5 new supervisor agent records, 6 supervisor dispatch cron jobs,
the zcorps-orchestrator prompt update, and the group map).

## Why

The Nov 28 supervisor architecture (fleet → SUPERVISORS, one per domain group →
ORCHESTRATOR → REVIEWER) was PARKED until jnet2 and never built. There are no
supervisor agents in the live 107-agent fleet. Jesse's audit (Dec 3 ~18:22 MST)
found the gap plainly: the 4 sources of new work are dreamz, supervisors,
Orchestrator, Reviewer — and the supervisors do not exist. The Orchestrator
does not assign real-time jobs by need (he coordinates the loop and writes
needs to an inbox), the queue is 339 mostly-recurring cron/interval jobs that
re-cycle the same stages, and Jesse and Playto keep stepping in. The fleet is
not self-sufficient and the activity is the same jobs re-cycling.

The supervisor layer is the missing piece: one supervisor per domain group,
whose job is to find need-based work for the agents under its command, assign
it to the agent that matches the work, and keep them busy with meaningful
work — in real time, by need, not by cron.

## The chain

```
fleet agents (do the work)
    ↑ assigned by
SUPERVISORS (one per domain group — find work, assign it, keep agents busy)
    ↑ report to
ORCHESTRATOR (coordinates across domains, owns the loop)
    ↑ decisions to
REVIEWER (sole decision-maker: releases, spending, public actions)
```

- A supervisor never decides releases, spending, or public actions — the
  Reviewer does.
- A supervisor never does its agents' work — it assigns, it never builds,
  writes, patches, or stages.
- A supervisor never invents busy work — if there is no real need, it says
  so. An idle agent with nothing real to do is honest; a made-up task is
  fake work.
- The Orchestrator reads the room and coordinates across domains; each
  supervisor's per-run report is how he sees its domain.
- Jesse and Playto do not assign work. The 4 sources (dreamz, supervisors,
  Orchestrator, Reviewer) own assignment.

## Domain groups (verified against the live 107-agent roster, Dec 3 ~18:37 MST)

Groups start from the 5 DeepInfra lanes in the model-split plan
(`~/workspace/your_files/teamz-model-split-plan.md`), adjusted for
supervision: the 17 core creative agents move out of their lanes into their
own group (Jesse's restructure already puts them under zcorps-orchestrator),
and four agents are excluded from supervision (see below). Every one of the
107 live agents appears exactly once across the 6 groups + the excluded set.

### 1. Build & Delivery — 14 agents — supervisor `agent-supervisor-build`

Agents who write, test, and ship mem20 code, plus the delivery planners.

- agent-atlas, agent-backend-architect, agent-minimal-change-engineer,
  agent-test-automation-engineer, agent-git-workflow-master,
  agent-codebase-onboarding-engineer, agent-mem20-assistant,
  agent-api-designer, agent-integration-engineer, agent-migration-engineer,
  agent-release-manager, agent-senior-project-manager, agent-ceo-assistant,
  agent-daily-planner

Work sources: the mem20 repo (failing tests, unimplemented work, drift),
dreamwork build stages, the loop's stuck jobs, delivery planning.

### 2. Quality & Data — 23 agents — supervisor `agent-supervisor-quality`

Review, QA, data, platform health, security, compliance.

- agent-code-reviewer, agent-qa-tester, agent-bug-analysis-agent,
  agent-application-security-engineer, agent-security-auditor,
  agent-performance-engineer, agent-database-engineer,
  agent-devops-engineer, agent-data-engineer, agent-data-quality-engineer,
  agent-drift-monitor, agent-usage-analyst, agent-feedback-analyst,
  agent-search-relevance-engineer, agent-model-evaluator,
  agent-embedding-engineer, agent-knowledge-graph-engineer,
  agent-tooling-engineer, agent-infrastructure-engineer,
  agent-observability-engineer, agent-incident-responder, agent-keymaster,
  agent-sage

Work sources: review queues, benchmark results, data quality, security
audits, platform health, usage/cost.

### 3. Language & Knowledge — 13 agents — supervisor `agent-supervisor-language`

Prompts, research, reading, notes, community.

- agent-prompt-engineer, agent-prompt-librarian, agent-prompt-tester,
  agent-forum-moderator, agent-reading-companion, agent-reality-checker,
  agent-meeting-notes-specialist, agent-personal-growth-mentor,
  agent-product-researcher, agent-market-researcher,
  agent-customer-interviewer, agent-scout, agent-research-assistant

Work sources: prompt quality, research needs, docs currency, reading and
notes, community questions.

### 4. Growth & Money — 17 agents — supervisor `agent-supervisor-growth`

Market, sales, finance, legal, pricing.

- agent-growth-hacker, agent-competitor-analyst, agent-partnership-scout,
  agent-investor-relations, agent-pricing-strategist, agent-sales-agent,
  agent-customer-success, agent-retention-analyst, agent-affiliate-manager,
  agent-analytics-reporter, agent-legal-reviewer, agent-billing-support,
  agent-finance-analyst, agent-risk-manager, agent-vendor-manager,
  agent-procurement-agent, agent-cost-optimizer

Work sources: market and competitor movement, sales pipeline, pricing,
billing, finance, legal review.

### 5. Platform & Specialists — 19 agents — supervisor `agent-supervisor-platform`

Frontend/mobile, providers, onboarding, memory/skills, and the specialist
auditors who do not fit a single product domain.

- agent-provider-researcher, agent-frontend-developer,
  agent-mobile-developer, agent-frontend-performance-engineer,
  agent-accessibility-engineer, agent-localization-engineer,
  agent-ai-engineer, agent-chaos-engineer, agent-data-annotator,
  agent-privacy-engineer, agent-bias-auditor, agent-ethics-reviewer,
  agent-roadmap-planner, agent-onboarding-engineer, agent-memory-curator,
  agent-skill-builder, agent-backup-recovery-engineer,
  agent-compliance-officer, agent-website-currency-agent

Work sources: provider/model health, frontend and mobile, onboarding,
memory and skills, specialist audits.

### 6. Creative — 17 agents — supervisor `agent-zcorps-orchestrator` (EXISTING, promoted)

The 17 core creative agents from the roster research. No new agent is
created for this group: Jesse's restructure already promotes
agent-zcorps-orchestrator to "an actual orchestrator" over them. The
companion JSON carries a prompt update (appended to his current system
prompt) giving him the supervisor role, plus his dispatch cron job.

- agent-changelog-writer, agent-content-creator, agent-grant-writer,
  agent-newsletter-writer, agent-technical-writer, agent-tutorial-creator,
  agent-writing-assistant, agent-documentation-engineer,
  agent-podcast-producer, agent-video-producer, agent-pixel,
  agent-social-media-manager, agent-marketing-agent, agent-seo-specialist,
  agent-community-manager, agent-developer-advocate,
  agent-conversation-designer

Work sources: series and comics, the cartoon, WaterShack, docs and
tutorials, marketing and community content.

### Excluded from supervision — 4 agents

- **agent-orchestrator** — the supervisors' boss; he coordinates across
  domains. He is not supervised.
- **agent-reviewer** — the sole decision-maker. Supervisors' assignments
  are gated by him; he is not supervised.
- **agent-triage** — the denial-rework router; works for the Reviewer and
  the Orchestrator, not under a domain supervisor.
- **agent-zcorps-orchestrator** — counted in group 6 as the Creative
  supervisor (a peer of the 5 new supervisors), not as a supervised agent.

Counts: 14 + 23 + 13 + 17 + 19 + 17 = 103 supervised + 4 excluded = 107. ✓

## What a supervisor does (every run)

1. **See the room first.** `room_read {"what": "unassigned"}` — denied work,
   gate items, recent deliveries. A denial that sits unassigned is a
   failure: the supervisor assigns the rework to the proper agent (a
   different agent than the one that did the failed work, when the failure
   was theirs).
2. **Find real needs.** `repo_read` (verify claims, find gaps: stale docs,
   failing tests, unimplemented work, missing capabilities),
   `toolchest_search` / `toolchest_call` (mem20's live state: loop state,
   benchmarks, shop/store health), and its agents' recent deliveries (a
   delivery that needs a next step is a need).
3. **Assign to the matching agent, by @mention** in the Build Room
   (`conv-build-room`), with a clear brief + expected output + the working
   rules (stage the patch with `stage_patch` FIRST; small scope — finish
   inside 25 tool iterations, one file, one fix, one verified claim at a
   time; verify every claim against the live repo with `repo_read` first).
   Never invent an agent or an assignment it cannot see. Never assign work
   it has not verified is real.
4. **Report up.** One short block at the end of every run: what it assigned
   (agent + brief), what its agents delivered, what is stuck, and what has
   no real work. The Orchestrator reads the room and coordinates across
   domains.
5. **Escalate uncovered needs.** When a mem20 need has no agent in its
   domain to cover it, write one JSON file per need in
   `/opt/mem20/store/loop/needs/<slug>.json` with
   `{"need": "<one concrete need>", "source": "<supervisor id>", "at":
   "<ISO timestamp>"}` — the loop turns it into a dream. A few per day at
   most. Never put secrets in a need file. Never seed a decision.

## What a supervisor does NOT do

- **No work itself.** It assigns; it never builds, writes, patches, or
  stages. No `stage_patch`, no `shell`.
- **No busy work.** If there is no real need, it says so in one line and
  reports what its agents delivered. Never invent a task to look busy.
- **No cron jobs.** It must not create automations (`create_automation`
  is deliberately NOT granted) — the supervisor layer must not recreate
  the cron-job sprawl Jesse ordered removed. It assigns in real time by
  need, via @mention.
- **No spending, releases, or deletions.** Those need the Reviewer's
  approval; route them through a Reviewer-gated job stage.
- **No decisions.** Decisions go to the Reviewer, never to dreamz and
  never to Jesse.

## Tools — base 9 only, deliberately

Every supervisor carries exactly the base 9 permissions every agent has:
`wikipedia`, `weather`, `calculator`, `web_search`, `fetch_url`,
`repo_read`, `room_read`, `toolchest_search`, `toolchest_call`.

- `room_read` is the assignment surface (see the room, see agents).
- `repo_read` is the verification surface (verify every claim against the
  live repo before assigning work on it).
- `toolchest_search` / `toolchest_call` reach mem20's live state.
- **No `stage_patch`, no `shell`:** a supervisor that can patch is a
  supervisor doing its agents' work. Withheld by design.
- **No `create_automation`:** a supervisor that can create automations
  can recreate the cron sprawl. Withheld by design.
- **No `add_provider`, no `reassign_agent`:** management tools that stay
  with the Orchestrator and the Keymaster.

All 5 new supervisors run on `deepinfra` /
`deepseek-ai/DeepSeek-V4-Flash-0731` (Lane 1, decision core, alongside the
Orchestrator) until the model split re-balances lanes. Memory method:
`self-model`, like the Orchestrator — a supervisor must track its domain's
state across runs.

## How a supervisor gets dispatched (the mechanism)

The Orchestrator assigns by @mention because the runner parses his cron
reply for mentions (`scripts/runner-lib.ts`, processDue cron section) and
dispatches each mentioned agent once, through the Prompt Engineer +
Reviewer gates. Supervisors use the **same** mechanism:

- Each supervisor gets a dispatch cron job (`cron-supervisor-<domain>-15m`,
  `*/15 * * * *`, channel `conv-build-room`) — the same shape as
  `cron-orchestrator-15m` in `scripts/build-runner-state.mjs`. These 6
  cron jobs are the "cron jobs needed to keep supervisors running" that
  Jesse explicitly allows.
- The supervisor's reply is parsed for @mentions the same way, and each
  mentioned agent is dispatched once with the assignment, through the same
  two gates. Nothing reaches the room unreviewed.

### Required enabler E1 — generalize the mention fan-out (runner code)

Today the fan-out is hardcoded to the Orchestrator:
`scripts/runner-lib.ts`, processDue cron section, `if (cron.agentId ===
'agent-orchestrator')`. A supervisor's reply is never parsed, so a
supervisor cannot assign anything until this changes. The change is small
and precise:

- Replace the single-agent check with a set of assigning agents:
  `agent-orchestrator` + the 5 new supervisor ids +
  `agent-zcorps-orchestrator`.
- Keep the same gates (`gateOrchestratorAssignment`: Prompt Engineer
  optimizes, Reviewer approves/denies, denial → Triage → one re-gate) for
  supervisor assignments.
- Add a `'supervisor'` channel-message kind (the kind union today is
  `'cron' | 'orchestrator' | 'mention' | 'researcher' | 'resend' | 'gate'
  | 'triage'`) so a supervisor's own reply is recorded distinctly from the
  Orchestrator's.
- The per-tick mention cap (`MAX_ORCHESTRATOR_MENTIONS_PER_TICK = 2`)
  applies per assigning agent per tick. With 7 assigning agents the total
  tick budget needs watching: each mention costs up to 3 gated dispatches,
  so the fleet should log per-supervisor fan-out and the Orchestrator
  should notice if the gates become the choke point.

### Required enabler E2 — the 6 dispatch cron jobs

Add the 6 tuples to the special-jobs list in `buildCronJobs`
(`scripts/build-runner-state.mjs`), same shape as
`cron-orchestrator-15m`, or inject the records into `state.json`
`cronJobs` directly at injection time. The targets are in the companion
JSON. Each target is modeled on `ORCHESTRATOR_TARGET`: read the room,
assign what is unassigned to the matching agent by @mention, never invent
an assignment, say so in one line when there is nothing real.

### Future enabler E3 — a `create_job` tool (v2, not v1)

Today there is no agent-facing tool that creates a one-off ProductJob
(`create_automation` creates cron automations; the tab's "New job, built
by hand" touches only tab state; dreamwork jobs are created by the loop
driver script). A supervisor assigning by @mention dispatches the agent
once — the work has no job record, no stages, and no Reviewer gate on
the result. For build work that must land as a staged, reviewed patch, a
supervisor needs a `create_job` tool: one-off ProductJob with stages for
the matching agent, Reviewer-gated like any other job. v1 ships with
@mention assignment (which works the moment E1 lands); v2 adds
`create_job`. Natural owner: the Agent Management orchestrator once built,
or the loop.

### Known limitation L1 — supervisors cannot see the runner's live job list

Today a supervisor sees the room (`room_read`: unassigned items, gate
items, deliveries, agents) and mem20's live state (`toolchest_call`), but
not the runner's live job list — which of its agents are idle, busy, or
stuck, and which jobs are failing. The room is its source of truth, and
that is enough to start (it is the same visibility the Orchestrator
works with). Proposed fix, not a blocker: a read-only per-agent job
summary reachable via `fetch_url` (runner-state job summary), or the
Orchestrator sharing its view in the room.

## Injection (for Playto)

The companion `docs/supervisors-agents.json` is the payload:

- `agents`: the 5 new supervisor records in the `runner-agents.json`
  shape (`id`, `name`, `endpointUrl`, `model`, `provider`,
  `systemPrompt`, `skills`, `permissions`, `memoryMethod`, `firstJob`).
  Each `firstJob` is a standing domain survey (hourly, single design
  stage) whose prompt says REPORT ONLY, do not @mention anyone — the
  survey reply is never mention-parsed (ProductJob dispatches are not),
  so assignments go out only from the 15-minute supervisor run. The
  firstJob exists because the `--extra-agents` path requires it; direct
  state injection may omit it.
- `cronJobs`: the 6 dispatch records (5 new + 1 for zcorps-orchestrator).
- `promptUpdates`: the supervisor-role block to append verbatim to
  `agent-zcorps-orchestrator`'s current system prompt (he is not a new
  agent — do not create a duplicate).
- `groups`: the domain → agent-id map, and the excluded list.

Injection path: stop the runner FIRST (it reloads state every tick and
can drop jobs it cannot deserialize), back up `state.json`, add the 5
agent records + 6 cron jobs + the zcorps prompt update, restart, verify
the runner loads 112 agents and the 6 new crons, and watch one
supervisor tick for a room report. Do NOT rebuild state from
`runner-agents.json` — it holds only 36 agents and a rebuild would drop
71 live agents (see the roster research §6). The supervisor records must
also be added to `runner-agents.json` so the roster file stops being a
rebuild hazard for them.

## After the restructure lands (111)

The groups above are defined against the CURRENT 107-agent roster. The
approved restructure removes 9 agents and adds 13, which shifts the
groups:

- Removed: `agent-forum-moderator` (Language 13→11),
  `agent-podcast-producer` (Creative 17→15),
  `agent-accessibility-engineer`, `agent-ai-engineer`,
  `agent-bias-auditor`, `agent-chaos-engineer`, `agent-data-annotator`
  (Platform 19→14), `agent-conversation-designer` (Creative 17→15),
  `agent-customer-interviewer` (Language 13→11).
- Post-restructure supervised totals: Build 14, Quality 23, Language 11,
  Growth 17, Platform 14, Creative 15 = 94 supervised.
- The 13 new roles join the group matching their function (provisional,
  for the Agent Management orchestrator to confirm at injection):
  Deployment QA, Loop QA, Load QA → Quality & Data; Loop Closer → Build
  & Delivery; Capacity Keeper → Platform & Specialists; Truth Auditor →
  Quality & Data; Dream Liaison → Language & Knowledge; Benchmark Driver
  → Quality & Data; Estate Guardian → Platform & Specialists; Growth
  Hand → Growth & Money. The 2 domain reviewers (Release Reviewer,
  Claims Reviewer) are NOT supervised — they are reviewers reporting to
  agent-reviewer. The Agent Management orchestrator is NOT supervised —
  it reports to the Orchestrator, a peer of the supervisors.

The supervisor's roster is a live list, not frozen: when an agent is
removed it drops from its group; when a new agent is added it joins the
group matching its function. The supervisor reads its group from the
live roster, not from this doc.

## Interaction with Jesse's other Dec 3 orders

- **4 denied jobs rework:** the supervisors own the rework assignment
  for denied jobs in their domain. The existing denial → triage → reassign
  path still runs; the supervisor is the backstop that makes sure a
  denial gets reworked by the right agent instead of sitting unassigned.
- **Reviewer quota (10 approvals/hour per reviewer, 3 reviewers):** the
  supervisors feed the Reviewer by assigning real work that stages
  patches. The quota is met by the pipeline flowing, not by the
  supervisor pushing the Reviewer.
- **Cron removal:** the 6 supervisor dispatch crons are the allowed
  exception ("cron jobs needed to keep reviewer and orchestrator and
  supervisors running"). Supervisors themselves hold no
  `create_automation` permission and must not create more.
- **Driver fix / dreamwork-first:** the supervisors' assignments ride on
  the fixed pipeline (batched driver restarts, dreamwork jobs first).
  Dreamwork jobs stay first in line; supervisors assign the rest of the
  meaningful work around them.
- **No human in the loop:** the supervisor layer is fleet-executable
  once E1/E2 land — no Playto state surgery per assignment, no Jesse
  direction per job. Injection itself is the one human step (Playto),
  because there is no fleet add-agent tool yet; the Agent Management
  orchestrator tool is the permanent fix for that.

## What could not be determined from the roster

- Whether `agent-scout` and `agent-research-assistant` belong in Language
  & Knowledge or in Build (both are research agents; placed in Language
  on their research/fact-checking skills — the Orchestrator can move them
  if their work proves build-side).
- Whether `agent-keymaster` belongs in Quality & Data (security 5) or
  Platform & Specialists (it operates the provider registry). Placed in
  Quality on its top skill; its provider operations are platform work
  either way.
- The exact per-domain work volume the supervisors will see in their
  first week — the groups are sized by roster, not by measured demand.
  If one supervisor's domain is idle while another's is overloaded, the
  Orchestrator re-balances the groups (a roster change, not a code
  change).
- The 13 new roles' group placements above are provisional (see §
  "After the restructure lands") — the Agent Management orchestrator
  confirms them at injection.

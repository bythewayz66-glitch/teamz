# Orchestrator

The Orchestrator (`agent-orchestrator`) is a retired role: its 15-minute
cron (`cron-orchestrator-15m`, schedule `*/15 * * * *`, channel
`conv-build-room`) no longer dispatches. Since the LLM-to-runtime
rewrite (Dec 3, 2026) the cron entry stays for one week in log-only
mode — it is marked run and recorded, never dispatched — and the need
router (`routeNeeds` in `scripts/runner-lib.ts`, run once per tick
from `processDue`) does its work instead: it detects problems and
gaps from runner state, writes at most one need file per tick to the
needs inbox (`/opt/mem20/store/loop/needs/`), and creates at most one
need-based job. After the week the cron entry is deleted.

The Orchestrator agent record still exists (no agent was deleted, the
111 roster is unchanged) and its standing orders below still describe
the mission — but nothing dispatches it anymore. The five domain
supervisors + the zcorps-orchestrator are the assigning agents now:
they read the room and assign improvements by @mention (see the
mention flow below).

## Standing orders (mission directive)

> Teamz owns mem20 and operates without a human in the loop,
> autonomously 24 hours a day, driving mem20 to success and completion.

This directive is in the Orchestrator's system prompt (identical in
`runner-agents.json` and `src/data/mock.ts`) and posted as the
Orchestrator's standing-orders message in the Build Room seed
(`conv-build-room`). The Orchestrator acts on it: it assigns work,
creates automations, and drives the pipeline on its own initiative —
while respecting the Reviewer's gates. Spending money, public releases,
and destructive actions still need the Reviewer's approval; everything
else, it drives itself.

## Mention flow (runner side)

After an assigning agent's cron dispatch returns — a domain
supervisor (`agent-supervisor-build`, `-quality`, `-language`,
`-growth`, `-platform`) or the zcorps-orchestrator — the runner
(`scripts/runner-lib.ts`, `processDue`) parses its reply for
@mentions with the same parser the UI uses (`src/lib/mentions.ts`:
longest name wins, order of first appearance), resolves them to
runner agents, and dispatches each mentioned agent once with the
assignment in `conv-build-room`. The Orchestrator is no longer an
assigning agent (`ASSIGNING_AGENT_IDS` in `scripts/runner-lib.ts`):
its cron is retired, so it has no reply to fan out.

Bounds — the same shape as the UI's mention flow
(`src/lib/mentionFlow.ts`: depth 4, max 8 replies), in runner form:

- **max 2** mention dispatches per assigning-agent run
  (`MAX_ORCHESTRATOR_MENTIONS_PER_TICK` — the Nov 27, 2026 fleet
  slowdown cap; mentions past it stay in the room for the next run,
  never dropped);
- **one level only** — a mentioned agent's reply is not re-scanned for
  further mentions (no unbounded chaining);
- self-mentions are dropped; unknown names never resolve; an agent
  already dispatched in this run is not dispatched again;
- both mention forms resolve: the display name (`@QA Tester`, and its
  handle `@qa-tester`) and the agent id (`@agent-qa-tester`) — the
  live test on Nov 26, 2026 caught the id form not resolving until
  this was added.
- a failed mention dispatch is recorded and logged; it never aborts
  the rest of the tick.

## Pre-send gates: no prompt reaches the room unreviewed

Before an assignment prompt goes to the room, it passes the gates
(`gateOrchestratorAssignment` / `gateRound` in
`scripts/runner-lib.ts`) — in code, no LLM for the mechanical part:

1. **Brief Compiler** (`compileBrief`, Runtime 4) validates the
   draft: an @mention of a real agent, a task sentence of at least 20
   characters, an explicit expected output, no carve-out words
   (spending / publishing / releasing / deleting) unless gated. A
   draft missing a field is refused with the field named — never sent
   vague. A valid brief is sanitized and the five standing rules are
   appended verbatim: **STAGE ALWAYS** (stage the patch with
   `stage_patch` FIRST, before polishing — a stage that ends with no
   staged patch has produced nothing), **SMALL SCOPE** (finish inside
   25 tool iterations: one file, one fix, one verified claim at a
   time), **VERIFY FIRST** (verify every claim against the live repo
   with `repo_read` before writing it into an output), the **DOCS
   RULE** (a document is a claim, never the truth — an agent may
   trust ONLY a document it wrote itself), and **ACT, DON'T
   DELIBERATE**. A draft naming more than one file splits into one
   brief per file. The room receives the COMPILED brief, never the
   raw draft.
2. **Mechanical Review Gate** (`mechanicalReview`, Runtime 1) checks
   the compiled brief: no carve-outs in an ungated item, and — for
   the push stage — the patch exists in `PATCH_DIR`, is well-formed,
   applies cleanly (`oldText` exactly once, ≤ 50 lines, no blocked
   path), and code patches carry test evidence from a
   `run-patch-tests.py` run (`TESTS PASS <jobId>`). A mechanical
   denial is recorded like a Reviewer denial with
   `decidedBy: 'mechanical-gate'` and routed to the denial router —
   the Reviewer is never called for it.
3. **Reviewer judgment** — ONLY for gated / high-stakes items, and
   only after the mechanical checks pass. The Reviewer
   (`agent-reviewer`) reviews with the same `APPROVE: <reason>` /
   `DENY: <reason> — FIX BY: @<agent-id>` one-line verdict as a
   stage review, quota-metered at 5 judgment calls per reviewer per
   hour. Its prompt carries the core drive and the verification rule:
   the Reviewer checks factual claims against the live repo with
   `repo_read` BEFORE deciding, and never approves or denies on a
   claim it has not verified. Routine assignments never reach the
   Reviewer at all — the Prompt Engineer and the Triage Agent are
   retired from the dispatch path, and no LLM decides a mechanical
   question anymore.

- **Approve** → the prompt is sent to the room as the @-mention.
- **Deny** → the prompt does NOT reach the room. The denied item goes
  to the **denial router** (`routeDenial`, Runtime 3), which picks
  the fixer deterministically: the Reviewer's named fixer (`FIX BY:`,
  never the failed agent, never an invented id), else the best
  skill match + prior-stage ownership, else the supervisor queue
  (a state field + a `kind: 'gate'` channel message — never
  dropped). The corrected brief is built from a template (numbered
  denial issues, original brief, expected output, rules), so an
  "unreadable reply" cannot happen. The fixed item re-passes the
  gates once; a second denial means it is not sent — it is recorded
  as a `kind: 'gate'` channel message. Nothing is ever silently
  dropped and nothing reaches the room unreviewed.
- **Fail closed**: if the brief is refused, the mechanical gate
  fails, or (for a gated item) the Reviewer is missing, unreachable,
  or the judgment quota is exhausted, the assignment is not sent.
  Gate dispatches are prefixed `orchestrator gate:` in the runner
  log so they do not match the Slack poster's postable patterns —
  pipeline internals stay in the log, completed work still posts to
  `#mem20updates`.

The same deny → rework path applies to product-job stages, with one
difference: a denied stage routes its rework **inline, in the same
tick** — the denial router builds the corrected brief, one gate
round runs on it, and on approval it is dispatched to the
reassigned agent in the channel. The job stays parked either way. A
job parked behind a denied approval also gets its rework re-routed
by the runner's parked-job denial recovery (at most 1 per tick, at
most once per job per 6h, skipped after 2 denials of the same
stage), because the original denial may have scrolled out of the
room. Gate messages are PINNED in the channel record (newest 50
always kept) so cron chatter can never bury them: on Nov 27, 2026
the 200-message cap buried every triage item and `room_read` showed
the Orchestrator nothing to assign.

## Need-based jobs — a dream is an idea, a job is work (Jesse, Dec 3 2026)

Sending a need to dreamz is NOT the same thing as assigning the work.
The need router (`routeNeeds`, Runtime 2) does both, in code, once
per tick: when it detects a mem20 need no job covers — a stuck job, a
recurring pain, or a measurable gap (a slow stage, a job with no
successful progress in 7 days) — it writes the need file for dreamz
to `/opt/mem20/store/loop/needs/` AND creates the need-based job
itself: it matches the work to an agent by skill keys + the
keyword→skill alias map (`scripts/skill-aliases.ts`), prior-stage
ownership (+10), availability (live provider, not backed off, not
already dispatched this tick), least-recently-used tiebreak — and
builds the job with the standard 5-stage shape
(design/build/implement/upgrade/document). A stuck job gets no second
job: the stuck job IS the work item, and the need file seeds its
dream. A need with no matching agent is recorded as an unassigned
need in state (plus a `kind: 'gate'` channel message) — never a dream
alone, never dropped, never guessed. Gap types with no data source
in runner state (subsystem test coverage, doc freshness,
missing-piece inventory) are named as not-yet-detectable in the
rewrite design doc, never faked. The DREAMZ SEEDING and NEED-BASED
JOBS sections were deleted from the Orchestrator's system prompt
with the rewrite: the LLM Orchestrator no longer writes needs or
assigns jobs.

## The Orchestrator's output reaches the room

Every cron reply is recorded as a channel message in the runner state
(`state.channelMessages`: orchestrator replies, mention dispatches,
researcher replies, resends), and `/runner-state` exposes the last 20
so the Teamz UI's "Runner automations" panel shows what the headless
agents actually said — not just the log.

## Creating automations (governed, no hand-editing state.json)

The Orchestrator creates new automations with the `create_automation`
tool, which calls `POST /automations` on the teamz-agent service
(localhost-only). The endpoint validates the proposal and appends it
to `state.json` with the runner's own load/save (atomic write):

- `type` is always `prompt` — command cron jobs are refused (no
  allowlist), as in the runner itself;
- `target` must be non-empty and at most 2000 chars — bounded and
  completable in one dispatch;
- `agentId` must exist in the runner state;
- `channelId` must be `conv-build-room`;
- `schedule` must be a valid 5-field cron expression;
- **refused** (403, routed to Jesse): anything that would spend money,
  publish publicly, release/deploy, or delete/destroy — matched on
  spend / pay / purchase / buy / charge / publish / public / release /
  deploy / delete / destroy / remove / wipe / drop.

The same rules live in `validateAutomationProposal` in
`scripts/runner-lib.ts` (tested in `src/lib/orchestrator.test.ts`) and
in the endpoint (`scripts/agent-endpoint/agent.mjs`, `validateAutomation`);
keep them in sync. A proposal the endpoint refuses is never written.

## Tests

`src/lib/orchestrator.test.ts` (mention resolution and caps,
automation validation, `sanitizeBrief`) and
`src/lib/runner-flows.test.ts` (the real `processDue` supervisor
mention flow end to end, with the channel record — including the
retired Orchestrator cron in log-only mode, routine assignments
reaching the room with no LLM gate calls, carve-out refusal, and
the Nov 27 direct fixes: inline deny→rework in the same tick,
same-agent refusal, parked-job denial recovery, the stranded-agent
sweep, and pinned gate messages) and
`src/lib/runtime-rewrite.test.ts` (the four runtimes: mechanical
gate patch cases, the test-runner script, the brief compiler, the
denial router, skill matching, the judgment quota meter, the
disabled Jesse bypass, and the need router with gap detection).

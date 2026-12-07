# LLM-to-Runtime Rewrite — Design

**Order:** Jesse, Dec 3 2026 ~19:07 — drop all 4 LLM-run coordination roles and
rewrite them as runtimes (deterministic code, not LLM agents).
**Scope:** the 4 roles in the dispatch/gate path only. No roster change (111
stays), no fleet rebuild, no agent deleted. **Design only — no implementation
code, no commits.**
**Repo/branch:** `~/workspace/teamz`, branch `loop/orchestrator-seeds-dreamz`
(HEAD `509a25c`; gate/FIX-BY work is commit `57cec9d`).

## 0. What exists today (grounded)

| Piece | Where | Fact |
|---|---|---|
| Assignment gate | `scripts/runner-lib.ts` `gateRound` (~L953–993), `gateOrchestratorAssignment` (~L1004–1048) | optimizer → Reviewer → (deny → Triage → gate again) |
| Optimizer prompt / parse | `optimizerPrompt` (~L742), `parseOptimizedPrompt` (~L716) | LLM rewrites the draft; unusable reply falls back to draft |
| Assignment review prompt | `assignmentReviewPrompt` (~L842) | Reviewer judges a *task prompt*, not finished work |
| Stage review prompt | `stageReviewPrompt` (~L868), called in `runOneProductJob` (~L2578–2600) | Reviewer judges the stage + `reviewContext(job)` (~L617: completed stage outputs) |
| Verdict parse | `parseReviewerReply` (~L641), `parseFixByAgentId` (~L635) | `APPROVE:/DENY:` one line; `FIX BY: @<agent-id>` clause (57cec9d) |
| Triage prompt / parse | `triagePrompt` (~L906), `parseTriageReply` (~L730) | `REASSIGN: @<agent-id>` + corrected assignment; `null` when unparseable |
| Triage rework | `runTriageRework` (~L1084–1210) | Reviewer-named fixer wins; unreadable reply + named fixer + fallback prompt → route to fixer, don't drop |
| Parked-job recovery | `processDue` recovery block (~L2332–2410) | `MAX_TRIAGE_RECOVERIES_PER_TICK = 1` (~L1715), `TRIAGE_RECOVERY_COOLDOWN_MS = 6h` (~L1718) |
| Dispatch metering | `acquireDispatchSlot` (~L1620), `BASE_DISPATCH_SLOTS = 1`, `MAX_DISPATCH_SLOTS = 2`, `HEAVY_BACKLOG_JOBS = 2` (~L1543–1557); `minDispatchGapMs: 30_000` in `scripts/runner.ts:245` (was 180_000; Jesse lowered it to 30 s on Dec 3, 2026, commit `797bcb9`) | 1 slot normally, 2nd only under backlog; 30 s gap per slot between dispatches |
| Product-loop order | `processDue` dreamwork-first sort (~L2540) | `job-dreamwork-*` first, stable sort inside each group |
| Stage lifecycle | `src/lib/jobs.ts` `startStage` (L386), `completeStageRun` (L483), `resetJobCycle` (L454), `buildStagePrompt` | `startStage` calls `canExecuteStage`; gated stage with no live approval blocks and the job parks (`parkForApproval`) |
| Governance | `src/lib/governance.ts` | `GATED_STAGES = ['release','advertise','sell']`; `stageRequiresApproval` (also `spendsMoney`/`publishesPublic`/`destructive`/`requiresReview` flags); `isHighStakes` |
| Patch store | `scripts/agent-endpoint/agent.mjs:207` `PATCH_DIR = process.env.PATCH_DIR ?? '/var/lib/teamz-runner/patches'`; `scripts/push-mem20.py:64–65` | One JSON per job: `<jobId>.json` = `{jobId, file, oldText, newText, message}`. `stage_patch` verifies job on implement stage, path in-repo, `oldText` occurs exactly once, blocked paths refused. Push script re-checks: exactly one pending patch; valid; live Reviewer approval; repo on `main`, clean, `HEAD == origin/main`; patch applies cleanly, touches exactly one file, ≤ 50 lines, deletes no files, no blocked path |
| Needs inbox | `scripts/loop-driver.ts` `readNeeds` (L1218), `consumeNeedFile` (L1239), step 3f (~L2122, cap 1/tick, `MAX_NEED_DREAMS_PER_TICK = 1`), step 3g (~L2063, cap 1/tick, `MAX_DREAMWORK_JOBS_PER_TICK = 1` L578) | Need file = `{"need","source","at","job_id"?}` in `/opt/mem20/store/loop/needs/` (default `DEFAULT_NEEDS_DIR`, L528); seeded need moves to `needs/done/` with `dream_id` |
| Agent skills | `src/types.ts:32–39` `AgentSkill {key, label, level 1–5}`; `RunnerAgent.skills` (`runner-lib.ts:76–96`), assigned from `skills-catalog.json` via `scripts/assign-skills-permissions.mjs` | Today the Orchestrator matches by `room_read {"what":"agents","role":"<keyword>"}` (system prompt in `runner-agents.json:1080`, mirrored in `src/data/mock.ts:773`); the LLM keyword is the only matcher |
| Orchestrator cadence | 15-min cron (`src/lib/scheduler.ts:365`) | 96 LLM calls/day just to read the room and write needs |
| Mention fan-out | `assigningAgentKind` (~L1801), `MAX_ORCHESTRATOR_MENTIONS` (~L569), cap 2/tick (~L1772) | Orchestrator + 5 domain supervisors + zcorps-orchestrator may assign by @mention |

**Two corrections to the brief's assumptions, found by reading the code:**

1. **"Diff is real" is NOT `git diff --cached`.** Agents never stage a git
   diff — they write a patch JSON via `stage_patch`. The real check is:
   patch file `<jobId>.json` exists in `PATCH_DIR` AND `oldText !== newText`
   AND `oldText` occurs exactly once in the target file AND the patch
   applies cleanly (the push script already does the last two). There is
   no `git diff --cached` anywhere in this path.
2. **"Tests pass" is not something the runner knows today.** No code runs
   tests. The Reviewer judges the agent's *claimed* output via
   `reviewContext(job)`; the push script checks diff shape, not test
   results. The design below therefore defines a real test check instead
   of pretending one exists (see Runtime 1(e) and Open Questions).

## 1. Runtime 1 — Mechanical Review Gate (replaces the Reviewer's mechanical work)

The Reviewer agent stays, but only as the judgment-only decider for
"is this patch GOOD?" — called rarely, only after every mechanical check
passes. Everything it used to do by reading is done by code first.

### (a) What it checks, in code (new pure functions in `scripts/runner-lib.ts`, next to `parseReviewerReply`)

`mechanicalReview(item)` returns `{ pass }` or `{ deny, reason, fixByAgentId }`.
Checks run in order; first failure denies, no LLM involved:

1. **Patch exists** — `existsSync(join(PATCH_DIR, \`${jobId}.json\`))`.
   Missing → `DENY: no patch staged for job <id>` (this alone is all 27
   recorded denials). Exception: the stage reply is literally `NO-CHANGE`
   (verified nothing to change) or the stage is not an implement/patch
   stage (design/document stages produce a report, not a patch — the
   report itself must be the staged file per the STAGE ALWAYS rule, so
   this exception is narrow: `NO-CHANGE` only, plus stages whose
   `expectedOutput` is a report with no repo change).
2. **Patch is well-formed** — JSON parses; `jobId` matches; `file` is a
   repo-relative path inside `/opt/mem20`, not in the blocked list
   (`.github/`, `.git/`, `secrets/`, `*.env`, `requirements.txt` — same
   list as `stage_patch` in `agent.mjs` and `push-mem20.py`); `message`
   is one line, non-empty.
3. **Diff is real** — read the target file; `oldText` occurs exactly
   once; `newText !== oldText`; applying the patch in memory yields a
   diff of 1 file, ≤ 50 lines, no file deletion. (Reuses the push
   script's check-5 logic; factor it into a shared `validatePatchFile`
   used by both the gate and `push-mem20.py`.)
4. **Tests pass** — see (e) below; the gate must NOT pass a patch whose
   tests were never run. Until the test runner exists, a patch that
   touches code (`*.ts`, `*.py`, `*.mjs`) with no test evidence is a
   mechanical DENY (`no test evidence`), not a judgment call.
5. **No forbidden content** — the existing mechanical rules, in code:
   `CARVE_OUT_WORDS` (spend/pay/publish/release/deploy/delete/…) on
   name + target for automations (`validateAutomationProposal`, ~L1239);
   `stageRequiresApproval` / `isHighStakes` from `src/lib/governance.ts`
   for gated stages; never-remove / never-fake is enforced structurally
   by checks 2–3 (deletion = deny) plus the judgment call.
6. **Brief well-formed** (for assignments, not stages) — see Runtime 4;
   the gate calls it, it does not duplicate it.

### (b) Input

`{ kind: 'assignment' | 'stage', jobId?, stage?, targetAgentId, brief, patchFile?, replyText?, flags?: GateFlags, highStakes: boolean }`
— everything already in `processDue` / `gateRound` scope; no room read,
no channel read.

### (c) Output

`{ decision: 'pass' | 'deny', reason: string, fixByAgentId?: string, checks: Array<{name, ok, detail}> }`.
A `deny` is recorded exactly like a Reviewer denial today:
`decideApprovalByReviewer(req, 'denied', reason, nowMs)` with
`decidedBy: 'mechanical-gate'` (new value — the record must say a
machine denied it, not the Reviewer), job parked via `parkForApproval`,
and the denial routed to Runtime 3 with the reason as the fix spec.
A `pass` on a gated/high-stakes item escalates to the judgment call
(1 LLM call, quota-metered); a `pass` on a routine, non-gated,
non-patch item proceeds with no LLM call at all.

### (d) What still goes to an LLM, and when

Exactly one call, only when: mechanical checks all pass AND
(`stageRequiresApproval(stage, flags)` OR `isHighStakes(...)` OR the
item carries a patch for a code change). The prompt is the existing
`stageReviewPrompt` / `assignmentReviewPrompt` minus the mechanical
verbiage — the Reviewer is told the mechanical checks already passed
and is asked only "is this GOOD?" (correctness, scope, quality). The
verdict format stays `APPROVE:/DENY: — FIX BY: @<agent-id>` so
`parseReviewerReply` / `parseFixByAgentId` keep working unchanged.
Low-risk fast path (`isLowRiskReview`, `isLowRiskAssignment`) skips the
judgment call entirely when mechanical checks pass — it was already
"decide quickly", and there is nothing left for judgment to add on a
verified docs-only change.

### (e) Plug-in points

- **Add** `mechanicalReview()` + `validatePatchFile()` + `patchExists(jobId)`
  to `scripts/runner-lib.ts` (near `parseReviewerReply`, ~L641).
- **Change** `gateRound` (~L953): delete the optimizer dispatch
  (`deps.dispatch(optimizer, optimizerPrompt(...))`, ~L970) and delete
  the assignment-review dispatch (`deps.dispatchReview(assignmentReviewPrompt(...))`,
  ~L979). Replace with: `validateBrief()` (Runtime 4) → `mechanicalReview()`
  → on pass-and-gated, one `dispatchToReviewer(judgmentPrompt)`.
  The `agent-prompt-engineer` / `agent-reviewer` "not configured" hard
  stops (~L956–966) become: prompt-engineer check deleted; reviewer
  check kept only for the judgment path.
- **Change** `runOneProductJob` stage-review block (~L2578–2600):
  replace the unconditional `dispatchToReviewer(reviewer, stageReviewPrompt(...))`
  (~L2593) with `mechanicalReview()` first; judgment call only on pass
  (see (d)). The "Reviewer unavailable → park without filing" catch
  (~L2680) stays, but now also covers mechanical-check I/O failure
  (fail closed: never approve on an unreadable patch dir).
- **Change** `push-mem20.py` check 5 to call the shared `validatePatchFile`
  logic (same rules, one implementation) — or leave the script untouched
  and duplicate the 5 checks in TS with a test asserting parity. Do not
  weaken the script.
- **Tests-pass hook (new, on jnet1, not in this repo's TS):** a new
  allowlisted script (e.g. `/opt/teamz-runner/run-patch-tests.py`,
  invoked as a `command` stage like the push script) that, given a
  `<jobId>.json`, runs the scoped test command for the touched file
  and prints `TESTS PASS <cmd>` / `TESTS FAIL <output>`. The gate reads
  that recorded output; it never shells out from `runner-lib.ts`
  itself (runner command stages are allowlisted per job — see
  `isCommandAllowed`). Until that script exists and is deployed, rule
  4 above denies code patches without test evidence. **This is the one
  new privileged component the design needs; its exact test command
  per repo area is an open question.**

### (f) Call math — see §5.

### (g) Risks — see §6.

## 2. Runtime 2 — Need Router (replaces the Orchestrator LLM)

The Orchestrator's 15-min room-read loop (96 calls/day) is deleted.
Its two real outputs — (i) mem20 needs → dream seeding, (ii) need-based
jobs → a matched agent — are produced deterministically from state the
runner already holds.

### (a) What it does, in code

`routeNeeds(state, now)` — new function in `scripts/runner-lib.ts`,
called from `processDue` once per tick (replacing the Orchestrator
cron's work, not adding a new cron):

1. **Collect needs from deterministic sources, not from reading a room:**
   - stuck jobs: active jobs with 2+ consecutive failed runs of the same
     stage — already detected by the loop driver step 3e; the router
     reads the same condition from `state.jobs` (do not duplicate the
     detector; call the driver's existing predicate if exported, else
     mirror its fingerprint rule: stage + normalized last error).
   - denied/parked jobs: `state.approvals` denied rows + `awaiting_approval`
     jobs — these are triage work (Runtime 3), not needs; the router
     must not re-emit them as needs.
   - recurring pains: jobs/stages that failed the same way ≥ 3 times in
     24 h (count from `job.runs`, no LLM summary).
   - Jesse-typed needs: any file a human drops in
     `/opt/mem20/store/loop/needs/` is still honored verbatim (the
     inbox is the human input path now that the Orchestrator no longer
     writes it).
2. **Write the need file** — one JSON per need in
   `/opt/mem20/store/loop/needs/<slug>.json`, `{"need","source":"need-router","at":<ISO>}`,
   exactly the format `readNeeds`/`parseNeedFile` already accept
   (`loop-driver.ts:1218`). Dedup: same normalized need text within
   24 h → skip (the driver already dedups stuck jobs by fingerprint;
   the router dedups needs the same way). Cap: at most 1 new need
   file per tick (same shape as `MAX_NEED_DREAMS_PER_TICK = 1`).
   The driver step 3f then seeds the dream — unchanged.
3. **Create the need-based job directly** — for each new need, pick the
   agent by deterministic matching (see (e) below) and create the job
   in `state.jobs` with the same stage shape the bridge builds for
   dreamwork jobs (`scripts/dream-bridge/dream_bridge.py` is the single
   source of truth for the job shape — the router calls it, never
   duplicates it). No @mention fan-out, no room write: the job enters
   the product loop and the dreamwork-first sort puts dreamwork jobs
   first; need-based jobs are ordinary product jobs behind them.
   A need with no matching agent is recorded as an unassigned-need
   entry in state (visible in `/runner-state`), never silently dropped
   and never a dream alone.
4. **Drain the room's unassigned queue deterministically** — the
   Orchestrator's other job was reading `room_read {"what":"unassigned"}`
   (denied work, gate items). That queue is now just state:
   `state.approvals` denied rows + `kind: 'gate'` channel messages.
   The router hands every such item to Runtime 3 (same tick, inline)
   instead of waiting for a 15-min read.

### (b) Input

`RunnerState` (jobs, runs, approvals, agents) + `needsDir` +
`nowMs`. No channel messages, no room read, no LLM reply.

### (c) Output

- 0–1 need files written per tick; 0–1 need-based jobs created per tick.
- Per-item routing records in the tick log (`need-router: ...`) and in
  `state.channelMessages` as `kind: 'gate'` records (so the UI still
  shows what happened — the Orchestrator's replies used to be the
  record; the router's log lines replace them).
- Unassigned needs (no agent match) listed in state, not dropped.

### (d) What still goes to an LLM, and when

**Nothing.** Need-spotting, matching, and job creation are all
mechanical. The only LLM calls downstream are the target agent doing
the job (1 call) and, if the job's stage is gated, the judgment call
(Runtime 1). If no agent matches a need, it waits — it does not get
an LLM to "think about" who should do it.

### (e) How matching works without an LLM (this replaces `room_read {"agents","role":"<keyword>"}`)

Score every agent in `state.agents` (all 111 stay in the roster):

1. **Skill match (primary):** keyword-extract the need text
   (lowercase, strip stopwords) and intersect with `agent.skills[].key`
   (`AgentSkill {key, label, level}`, `src/types.ts:32–39`). Score =
   sum of matched skill `level`s. A `skills-catalog.json` keyword→
   skill-key alias map (new, small, checked-in file — e.g.
   `frontend → react`, `billing → stripe`) covers synonyms the LLM
   used to improvise; unknown keywords score 0 rather than inventing
   a match.
2. **Prior-stage ownership (tiebreak):** if the need names a job/stage,
   the agent who owns the last `ok` run of that stage (`job.runs`,
   `lastGoodRun`) scores +10 — the person who built it fixes it.
   This is the deterministic form of "the agent whose skills match
   the fix" and it never picks the failed agent (see §6).
3. **Availability filter (hard):** exclude agents with no provider or
   a dead provider (`findStrandedAgents`, ~L1727), agents in a
   rate-limit backoff (`state.rateLimitBackoff[p].nextAllowedTs > nowMs`),
   and agents already `dispatched` on a run this tick.
4. **Pick highest score; tie → lowest `lastRunAt`** (least-recently-used).
   Score 0 for every agent → unassigned-need record, not a guess.

### (f) Plug-in points

- **Delete:** the Orchestrator 15-min cron (cron job entry in state +
  `agent-orchestrator` dispatch in the cron section of `processDue`,
  ~L1959–2045 area) and the mention fan-out for `agent-orchestrator`
  in `assigningAgentKind` (~L1791–1802: remove `'agent-orchestrator'`
  from the assigning list; supervisors keep theirs — they are NOT part
  of this rewrite).
- **Add:** `routeNeeds(state, needsDir, nowMs)` in `scripts/runner-lib.ts`,
  called at the top of `processDue` before the product loop; and
  `matchAgentForNeed(need, agents, state)` (pure, unit-testable).
- **Change:** `scripts/loop-driver.ts` step 3f/3g — **no change**.
  `readNeeds` / `consumeNeedFile` / `findUnjobbedInventions` /
  `frontInsertIndex` keep working; only the *writer* of the needs
  files changes (router instead of Orchestrator LLM).
- **Change:** the Orchestrator system prompt in `runner-agents.json:1080`
  and `src/data/mock.ts:773` — delete the NEED-BASED JOBS and DREAMZ
  SEEDING sections (the agent no longer runs in this path; the prompt
  must not be left claiming it does). The agent record stays in the
  roster; it is retired from the dispatch/gate path only.
- **Keep:** `validateAutomationProposal` / `createAutomationFromProposal`
  (~L1236–1290) unchanged — automation creation is already code; the
  router calls it instead of the Orchestrator proposing via
  `create_automation`.

### (g) Call math — see §5.

## 3. Runtime 3 — Denial Router (replaces the Triage LLM)

The Triage Agent's job was: read a denial, pick a fixer, write a
corrected assignment. Every part of that is deterministic given the
denial record — which is why its replies sometimes came back
"unreadable" and jobs parked 122+ hours. There is no judgment in
routing; the judgment already happened (the Reviewer's reason).

### (a) What it does, in code

`routeDenial(denied, state)` — new pure function in
`scripts/runner-lib.ts`, replacing `triagePrompt` + `parseTriageReply`
+ the `dispatch(triage, ...)` calls. It takes the denial record
(`jobId`, `stage`, `reason`, `fixByAgentId`, `failedAgentId`) and
produces the rework assignment by construction, not by generation:

1. **Fixer = the Reviewer's named fixer.** `parseFixByAgentId(reason)`
   (unchanged, ~L635). If present and `!== failedAgentId` and the id
   exists in `agentsById` → that agent. This is the 57cec9d rule, kept
   verbatim. **A fixer equal to the failed agent is refused** — same
   rule as `runTriageRework` today (~L1100): fall through to step 2.
2. **Else fixer = deterministic match.** Same matcher as Runtime 2(e):
   skill-key intersection against the denial reason's keywords +
   prior-stage ownership (+10 to the last `ok` run's agent on the
   denied stage's `contextStages[0]`), availability filter, never the
   failed agent, never an invented id (unknown id is impossible — the
   matcher only returns ids from `state.agents`; this deletes the
   "triage named unknown agent" fallback branch in `runTriageRework`,
   ~L1120–1135).
3. **Else fixer = the need-router's owner / supervisor queue.**
   If no agent scores > 0, the item goes to the domain supervisor's
   queue (supervisors can assign by @mention — commit `509a25c`) as a
   structured record, not to an LLM. It is never dropped and never
   re-sent to the failed agent.
4. **Corrected assignment = template, not prose.** Build it from
   fields (no LLM rewrite):
   ```
   Fix stage "<stage>" of job "<name>" — the Reviewer denied it: <reason>
   Denial issues (one per sentence of the reason):
     1. <sentence 1>
     2. <sentence 2>
   Original brief: <plan.prompt>
   Expected output: <plan.expectedOutput>
   Rules: STAGE ALWAYS (stage_patch first); SMALL SCOPE; VERIFY FIRST; DOCS RULE.
   ```
   The denial reason is split on sentence boundaries into the numbered
   issue list — the exact list `triagePrompt` asked the LLM to write.
   The "verify any factual claim" step is replaced by Runtime 1's
   mechanical checks on the rework's output (patch exists, applies,
   tests pass) — verification of the *result*, not of the *brief*.
5. **Route it through the gates once** — the rework goes through
   `gateRound` (now mechanical + judgment-only, Runtime 1) exactly
   once, then dispatches to the fixer. A second denial returns to
   this router with an incremented `attempts` counter; after 2
   denials the job stays parked and the item is recorded as
   `needs-human-decision: false` — it waits for a new need/dream
   cycle, it does not spin. (Today's recovery loop already bounds
   this: 1/tick, 6 h cooldown — keep both.)

### (b) Input

`{ jobId, stage, reason, fixByAgentId?, failedAgentId, plan: StagePlan }`
+ `state` (agents, jobs, runs, approvals). No LLM reply to parse —
there is nothing *to* parse, which is the point.

### (c) Output

`{ ok: true, agentId, prompt }` (always well-formed — construction
cannot be "unreadable") or `{ ok: false, reason: 'no fixer found',
queuedTo: 'supervisor' }`. On success the rework dispatch + run
recording are exactly as `runTriageRework` does today (~L1160–1200:
`kind: 'mention'` record, `ok` run appended to the job, feeds
`lastGoodRun`).

### (d) What still goes to an LLM, and when

**Nothing in routing.** The only LLM call is the fixer's own dispatch
(1 call) and, if the rework's stage is gated, the judgment call on
its output (Runtime 1). The "unreadable triage reply" failure mode
ceases to exist — there is no reply.

### (e) Plug-in points

- **Delete:** `triagePrompt` (~L906) and `parseTriageReply` (~L730)
  as live code (keep the tests as regression fixtures for the new
  template output, or delete them with the functions — do not leave
  dead LLM-prompt code in the path); the `dispatch(triage, triagePrompt(...))`
  calls in `runOneProductJob` (~L2619–2646) and in the parked-job
  recovery block (~L2367–2400); the `agentById.get('agent-triage')`
  "NO TRIAGE AGENT CONFIGURED" branches (~L2367, ~L2619).
- **Replace** `runTriageRework(triageReply, ...)` (~L1084) with
  `runDenialRework(denied, ...)` — same signature minus the
  `triageReply` string, plus `preferredAgentId` and `fallbackPrompt`
  kept as *inputs* (the fallback prompt is now built by the template
  in step 4, not supplied by an LLM). **Preserve inside it, verbatim:**
  preferred-fixer-wins (~L1100), fixer-`!==`-failed-agent refusal,
  unreadable-fallback routing (now unreachable but kept as the
  `preferred + fallbackPrompt` branch — if the template builder ever
  fails, route the fallback prompt to the named fixer, never drop),
  the `kind: 'mention'` recording + `ok` run append.
- **Change** the recovery block (~L2332–2410): it no longer dispatches
  Triage; it calls `runDenialRework` directly with the stored denial
  (`parseFixByAgentId(denied.reason)` at ~L2379 stays). Keep
  `MAX_TRIAGE_RECOVERIES_PER_TICK = 1` and the 6 h cooldown — the
  bounds were load protection, not LLM behavior, and a deterministic
  router can still spin against a repeatedly-denying gate.
- **Change** `gateOrchestratorAssignment` (~L1004): delete the whole
  deny → Triage → gate-again section (~L1011–1048); a denial returns
  `{ ok: false, denied: true, reason, fixByAgentId }` and the caller
  hands it to `runDenialRework`. A second denial is terminal for
  that tick (recorded, not dropped).

### (f) Call math — see §5.

## 4. Runtime 4 — Brief Compiler (replaces the Prompt Engineer Gate)

The Prompt Engineer optimized every assignment brief (1 LLM call per
assignment) before the Reviewer saw it. Optimization is a template +
validation problem: the draft already contains the task, and the
"optimization" is (i) appending the standing working rules, (ii)
making the expected output explicit, (iii) bounding scope. All three
are string operations.

### (a) What it does, in code

`compileBrief(draft, target)` — new pure function in
`scripts/runner-lib.ts`, replacing `optimizerPrompt` + `parseOptimizedPrompt`:

1. **Validate the draft (well-formed check):** required fields —
   `@mention` of a real agent id (must resolve in `agentsById`;
   unresolvable → refuse, never dispatch); a task sentence (≥ 20
   chars after trimming); an explicit expected output (the draft
   must contain `Expected output:` or the caller supplies
   `plan.expectedOutput` — for stage briefs `buildStagePrompt` in
   `src/lib/jobs.ts` already emits it); no `CARVE_OUT_WORDS` unless
   the stage is gated (a high-stakes ask in an ungated assignment
   is refused, not optimized). Missing field → return
   `{ ok: false, reason: 'brief missing <field>' }` — the assignment
   is not sent, and the reason names the missing field so the *source*
   (need router / denial router / cron) can fix its template. This is
   the deterministic version of "deny anything vague, unbounded".
2. **Compile (deterministic rewrite):** strip `NOTE:` / `OPTIMIZED PROMPT:`
   lines and fenced-code wrapping (the exact cleanup `parseOptimizedPrompt`
   already does — reuse it as the sanitizer); truncate to 2000 chars
   (the automation cap in `validateAutomationProposal`); append the
   standing working-rules block verbatim — the 5 rules from
   `optimizerPrompt` (~L744–758): STAGE ALWAYS, SMALL SCOPE (25 tool
   iterations), VERIFY FIRST, DOCS RULE, ACT DON'T DELIBERATE.
   No paraphrase, no shortening judgment, no new scope. The compiled
   brief is byte-deterministic for a given draft, which means it is
   testable (`compileBrief(draft) === expected` — the optimizer's
   output never was).
3. **Scope-split check:** if the draft names > 1 file or > 1 fix,
   split it into one brief per file (return an array) instead of
   sending a multi-file brief — the SMALL SCOPE rule, enforced by
   counting `file:` / path mentions, not by an LLM deciding what
   "small" means. Each split brief goes through the gate separately.

### (b) Input

`{ draft: string, target: RunnerAgent, expectedOutput?: string }`.
For stages, the draft is `buildStagePrompt(job, plan)` output.

### (c) Output

`{ ok: true, brief: string }` or `{ ok: false, reason }`, or an array
of briefs when split. The brief is what `gateRound` sends to the
room (after Runtime 1's mechanical review).

### (d) What still goes to an LLM, and when

**Nothing.** No brief ever needs an LLM to rewrite it. If a draft is
so vague it cannot be compiled, it is refused with the missing field
named — the *source template* is fixed (by a human or by the router
that generated it), not papered over by an optimizer.

### (e) Plug-in points

- **Delete:** `optimizerPrompt` (~L742) and the optimizer dispatch in
  `gateRound` (~L970–977, including the "optimizer dispatch FAILED"
  and "NO PROMPT ENGINEER CONFIGURED" branches, ~L956–966).
  Keep `parseOptimizedPrompt` only as the sanitizer inside
  `compileBrief`, renamed `sanitizeBrief`, or delete it and inline
  its 6 lines.
- **Add:** `compileBrief()` + `validateBrief()` in `scripts/runner-lib.ts`
  (next to `gateRound`); call it as the first step of the new
  `gateRound`.
- **Change:** `docs/REVIEWER_POLICY.md` and `docs/ORCHESTRATOR.md`
  gate descriptions ("optimizer → Reviewer" becomes
  "compiler → mechanical gate → Reviewer (judgment only)").
- **No change** to `buildStagePrompt` (`src/lib/jobs.ts`) — it already
  emits a structured brief; the compiler consumes it.

### (f) Call math — see §5.

## 5. Per-assignment LLM-call math — before / after

Measured per unit of work. A "call" is one agent dispatch (one model
call, one slot hold, one 180 s gap wait on that slot).

### 5a. One Orchestrator assignment (the "3 calls" case)

| Step | Before | After |
|---|---|---|
| Optimize brief | 1 (Prompt Engineer) | 0 — `compileBrief` |
| Review assignment | 1 (Reviewer, incl. mechanical denials) | 0 if mechanical gate denies or item is routine; 1 judgment call only if mechanical pass AND gated/high-stakes |
| Target agent does the work | 1 | 1 |
| **Total** | **3** | **1 (routine) / 2 (gated, judgment needed)** |
| Wall clock (1 slot, 180 s gap) | 3 dispatches ≈ 360 s of gap-waiting + 3 call durations | 1 dispatch ≈ 0 gap-wait + 1 call duration |

### 5b. One denied stage (the expensive case)

| Step | Before | After |
|---|---|---|
| Stage review | 1 (Reviewer) | 0 — mechanical deny, or 1 judgment call if it passed mechanicals |
| Triage | 1 (Triage LLM) | 0 — `routeDenial` |
| Rework gate round | 2 (optimizer + Reviewer) | 0 — mechanical gate; 1 judgment call only if gated |
| Fixer does the rework | 1 | 1 |
| **Total per denial** | **up to 5** | **1 (routine) / 2 (gated)** |

### 5c. Fleet-wide background load removed outright

| Source | Before | After |
|---|---|---|
| Orchestrator room-read, 15-min cron | 96 calls/day | 0 — `routeNeeds` runs inside `processDue`, no dispatch |
| Parked-job recovery triage (1/tick, 6 h cooldown) | 1 Triage call + 2 gate calls per recovery | 0 LLM calls per recovery (router + mechanical gate) |
| Stranded-agent sweep, rate-limit rescue | unchanged | unchanged — out of scope (Provider Researcher stays an LLM role) |

### 5d. What the 30 s gap now protects

The gap (`minDispatchGapMs: 30_000`, `scripts/runner.ts:245`) was
protecting the fleet from *coordination* calls as much as from work
calls: 2 of every 3 dispatches in an assignment were overhead. (This
section was written when the gap was 180 s; Jesse lowered it to 30 s
on Dec 3, 2026, commit `797bcb9`.) After the rewrite the gap still
applies to every dispatch, but each unit of work now costs 1
gap-wait instead of 3, so throughput per slot roughly triples
without touching the throttle.
`BASE_DISPATCH_SLOTS = 1` / `MAX_DISPATCH_SLOTS = 2` /
`HEAVY_BACKLOG_JOBS = 2` are unchanged.

## 6. Risks + what must NOT change

### Must NOT change (non-negotiable — from the order)

1. **FIX BY routing (57cec9d).** Preserved verbatim in Runtime 3(a)
   steps 1–2 and inside the new `runDenialRework`: Reviewer-named
   fixer wins over any matcher; fixer `===` failed agent is refused;
   unreadable-input fallback routes the fallback prompt to the named
   fixer instead of dropping the item. The `parseFixByAgentId` /
   `parseReviewerReply` functions do not change.
2. **5/hour per reviewer quota (Jesse, Dec 3 ~18:36) applies to
   JUDGMENT calls, not mechanical checks.** Mechanical checks are
   free and unmetered. New code required: a judgment-call meter —
   `countJudgmentCalls(reviewerId, lastHour)` over the recorded
   approval decisions (`state.approvals`, `decidedBy: 'reviewer'`,
   `decidedAt` in the last 3600 s) — checked before any judgment
   dispatch in the new `gateRound` and in `runOneProductJob`. At the
   cap the item waits (parked, retried next tick), it is never
   auto-approved and never routed elsewhere. Note: no quota exists in
   code today (the only quota text in-repo is the 10/hour design note
   in `docs/supervisors-design.md:375`); the meter is new, and the
   "3 reviewers" in that note are the roster's reviewer agents —
   the meter is per reviewer agent id.
3. **Jesse-initiated work bypasses the Reviewer.** Note: no such
   bypass exists in code today — `src/lib/governance.ts` says the
   Reviewer is the sole decision-maker and "there is no code path
   that waits on Jesse". The rewrite must ADD it, not assume it:
   new field `initiatedBy: 'jesse' | 'fleet'` on `ProductJob`
   (set at job creation — manual/Jesse-seeded creation path only)
   and on `ApprovalRequest`; `startStage`/`canExecuteStage` treat a
   Jesse-initiated gated stage as approved without a Reviewer call,
   recorded as `decidedBy: 'jesse-bypass'` so the audit trail shows
   it was a bypass, not a Reviewer approval. The mechanical gate
   still runs on Jesse-initiated work (patch exists, applies, tests)
   — the bypass skips *judgment*, not verification. How Jesse marks
   work as his (UI button? job-creation flag?) is an open question.
4. **No-human rule (Dec 3 ~17:05).** No step in any of the 4 runtimes
   may require a human to build, verify, deploy, or confirm it live.
   Consequences: the test-runner script (§1(e)) must be deployable
   by the fleet's own governed push path; the keyword→skill alias map
   (§2(e)) must ship with a default that works (empty map = skill-key
   matching only, never a block); a "no fixer found" outcome queues
   to a supervisor, never to Jesse.
5. **The Reviewer STAYS as judgment-only decider for "is this patch
   GOOD?"** — the only remaining LLM call in this path, rare, only
   after mechanical checks pass, quota-metered (§6.2). Its prompt
   loses the mechanical verbiage; its verdict format does not change.
6. **No agent is deleted from the roster; 111 stays.** The 4 roles
   (`agent-orchestrator`, `agent-reviewer` as gatekeeper,
   `agent-triage`, `agent-prompt-engineer`) are retired from the
   dispatch/gate path only: remove their cron/gate dispatches, keep
   their roster entries, skills, and system prompts (minus the
   sections claiming they run this path). `agent-reviewer` keeps its
   judgment dispatches.

### Risks

- **R1 — Mechanical deny replaces a judgment deny, and the fixer gets a worse spec.** A Reviewer denial reason is prose ("the SKU ids are invented"); a mechanical reason is a check name ("no patch staged"). Mitigation: the denial reason must carry the check's *evidence* (patch path checked, file/line where `oldText` occurs 0 or 2 times, test command + failing output), and Runtime 3's template turns each evidence line into a numbered fix issue. A bare check name with no evidence is a bug.
- **R2 — "Tests pass" is the weakest link.** There is no test runner in the path today; if the §1(e) script is not built, the gate either blocks all code patches (safe but stalled) or waves them through (unsafe). Do not ship the gate with the test check stubbed to pass. Ship order: test-runner script first, gate second.
- **R3 — Skill-key matching is dumber than the LLM's keyword match.** The LLM matched "billing" to the Stripe agent without a map; code needs the alias map (§2(e)). Mitigation: build the map from the existing `room_read` role keywords the Orchestrator actually used (grep the channel record for `role: "..."` values) plus `skills-catalog.json` keys; log every score-0 need so the map grows from real misses, never from guessing.
- **R4 — The quota meter can starve gated work.** 5/hour/reviewer with 3 reviewers = 15 judgment calls/hour fleet-wide. If mechanical passes spike (e.g. after the test runner lands), gated stages queue behind the meter. That is the intended behavior (Jesse set the quota), but the tick log must show `judgment quota exhausted — <n> items waiting` so it reads as a quota, not a stall.
- **R5 — Jesse-bypass flag is a new trust boundary.** Whoever can set `initiatedBy: 'jesse'` can skip judgment. It must be set only by the Jesse-authenticated creation path (UI/endpoint with Jesse's session), never by an agent's @mention or a job file. If that authentication does not exist yet, the bypass ships *disabled* (flag ignored) until it does — a bypass with no authentication is a hole, not a feature.
- **R6 — Splitting the gate changes failure attribution.** Today a failure says "Reviewer denied"; after, it says "mechanical-gate denied: <check>". Every consumer of denial reasons must handle the new `decidedBy: 'mechanical-gate'` value: the parked-job recovery (`parseFixByAgentId` on the reason still works — mechanical denials must still append `FIX BY:` when a fixer is known), the Slack poster (log lines are prefixed `orchestrator gate:` so they don't match postable patterns — keep that prefix for the new gate lines), and the election tally (a mechanical denial is not a Reviewer vote).
- **R7 — The Orchestrator cron deletion has a second consumer.** The 15-min Orchestrator run also surfaced room state in its reply (the UI shows it). After deletion, the router's log lines + `kind: 'gate'` channel records are the only record — verify the Teamz UI's "Runner automations" panel reads those before deleting the cron, or the room goes silent.

## 7. Implementation order (design recommendation, not code)

1. `validatePatchFile` + `patchExists` + test-runner script (§1(e)) — the gate needs them first.
2. Runtime 4 (Brief Compiler) — smallest, pure, independently testable.
3. Runtime 1 (Mechanical Gate) wired into `gateRound` only (assignments first — stages second, after the quota meter lands).
4. Judgment-call meter (§6.2) + Jesse-bypass flag (§6.3, disabled until authenticated).
5. Runtime 3 (Denial Router) — replaces Triage in both call sites.
6. Runtime 2 (Need Router) + Orchestrator cron deletion — last, because it removes the room-read safety net; keep the cron for one week in log-only mode (router runs, Orchestrator still reads but assigns nothing) so a mismatch shows up before the net is gone.
7. Docs: `docs/REVIEWER_POLICY.md`, `docs/ORCHESTRATOR.md`, `docs/PUSH_PATH.md` gate descriptions updated to the new pipeline.

## 8. Open questions

1. **Test command per repo area (§1(e)) — RESOLVED (implementation):** the mapping lives in `scripts/run-patch-tests.py` for the Teamz repo itself (`src/**.ts(x)` → the same-name test file, `scripts/runner-lib.ts` → the runner flow tests, `scripts/loop-driver.ts` → the loop-driver tests, `docs/**`/`*.md` → docs-only pass, anything else → explicit `TESTS FAIL: no test command configured for <area>`). mem20 areas are not mapped — they fail explicitly, never silently pass. Deployment ownership is still open (who puts the script on jnet1).
2. **Jesse-initiated marking (§6.3) — UNRESOLVED:** no creation path sets `initiatedBy: 'jesse'` yet (UI button, endpoint, or job-file field all undecided). The bypass ships DISABLED (`JESSE_BYPASS_ENABLED = false`); the flag and the bypass check exist in code and are unit-tested, but nothing bypasses.
3. **Reviewer roster for the quota (§6.2) — RESOLVED (implementation):** one reviewer in code today (`agent-reviewer`); the meter is keyed by reviewer id (`state.judgmentCalls`), so additional reviewers slot in without a rewrite.
4. **Alias map source (§2(e), R3) — RESOLVED (implementation):** checked in as `scripts/skill-aliases.ts`, seeded from `skills-catalog.json` keys + the Orchestrator's historical `role:` keywords (+ `blocking → debugging`, added for gap-detection text). Score-0 needs are logged via the unassigned-need record. Jesse's approval of the first version was not sought — the map is a checked-in file he can read and correct.
5. **NO-CHANGE scope (§1(a)) — RESOLVED (implementation):** only the push (`upgrade`) stage ever has `patchExpected` set, and only a literal `NO-CHANGE` reply passes without a patch. A `document` stage's report is not a patch check — the gate does not demand a patch for non-upgrade stages at all, because the stage review happens before the stage executes and a patch cannot exist yet.
6. **Supervisor queue (§3(a) step 3) — RESOLVED (implementation):** both — a state field (`state.supervisorQueue`, deduped per job+stage) AND a `kind: 'gate'` channel message so the UI shows it.

## 9. Dreamz problem-work preservation (Jesse, Dec 3 ~19:13 — non-negotiable)

The Orchestrator sending problem work to Dreamz must still happen after the rewrite. Three paths, all preserved:

1. **Stuck-job seeding — untouched.** `scripts/loop-driver.ts` step 3e detects stuck jobs (active + enabled, in no loop cycle, ≥2 consecutive failed runs of the same stage) and seeds a dream for them, ≤1 per tick (fingerprint dedup via `state.stuck_seeds`). Verified by the existing test in `src/lib/loop-driver.test.ts` (a stuck job gets `stuck_dreams_seeded === 1` and the dream's subject names the job).
2. **PROBLEM-DREAM failure path — untouched.** A stage output starting `PROBLEM-DREAM: <inventionId>` + JSON (`parseProblemDreamReport`) marks the job failed (terminal) and seeds a problem-dream. Verified by the existing test in `src/lib/loop-driver.test.ts` (output `PROBLEM-DREAM: inv-x {"job_id": ..., "invention": ...}` → job `failed`, problem dream created).
3. **Orchestrator needs inbox — replaced by the need router.** The LLM Orchestrator no longer writes needs; `routeNeeds` (Runtime 2) detects problems from runner state — stuck jobs (same condition as the driver's detector, read from `state.jobs`) and recurring pains (same stage + same normalized error ≥3 times in 24h) — and writes the need file to `/opt/mem20/store/loop/needs/` (at most one per tick, deduped within 24h). The driver's need-seeding step (3f) consumes it unchanged (≤1 per tick, run starts only when idle). Verified end-to-end by the chain test in `src/lib/loop-driver.test.ts` ("loop driver — need router chain"): `routeNeeds` on a stuck job writes the need file → `tick()` seeds the dream, consumes the file to `needs/done/`, and starts the run when idle.

## 10. Unprompted improvement sources + gap detection (Jesse, Dec 3 ~19:16)

Unprompted improvements must still happen after the rewrite. Three sources, all preserved:

1. **Dreamz herself — untouched.** She dreams and invents on her own every hour; the loop driver's step 3g turns inventions into dreamwork jobs (`buildDreamworkJob` via the dream bridge, ≤1 per tick). Verified by the existing test in `src/lib/loop-driver.test.ts` (own-invention lineage → dreamwork job created with the invention in its prompt).
2. **Supervisors — untouched.** The 5 supervisors + zcorps-orchestrator read the room and assign improvements by @mention (`ASSIGNING_AGENT_IDS` path from commit `509a25c`). Verified by the tests in `src/lib/runner-flows.test.ts` (supervisor mention flow: a supervisor @mention reaches the room, capped at 2 dispatches per tick, one level only).
3. **The runtime Orchestrator — `routeNeeds` gap detection.** Beyond failures, the router detects measurable gaps deterministically from runner state and writes them to the needs inbox (source `'need-router-gap'`) with a need-based job, so Dreamz/Teamz can act on them. The creative "what if" ideas stay with Dreamz — she is the invention engine; the runtime handles only measurable gaps.

### Gap checks implemented (`collectNeedCandidates`, `scripts/runner-lib.ts`)

- **G1 — slow stage:** a stage whose last `ok` run took longer than 30 minutes (`SLOW_STAGE_MS`) within the last 7 days (`GAP_WINDOW_MS`). Need text: `Slow stage "<stage>" of job "<name>" took <minutes> min — investigate the bottleneck and speed it up.`
- **G2 — no progress:** an active + enabled job with ≥1 run in the last 7 days and zero `ok` runs in the last 7 days, that is not stuck (stuck jobs are the problem-work path, not a gap) and not awaiting approval. Need text: `Job "<name>" has made no progress in 7 days — find what is blocking it and unblock it.` (The word "blocking" is aliased to the `debugging` skill so a debugging-skilled agent matches.)

Gap candidates are considered after stuck jobs and recurring pains, still under the 1-need-per-tick cap, still deduped within 24h. Gaps DO get need-based jobs (unlike stuck jobs, where the stuck job is the work item); the prior-owner +10 dominates gap matching — a G1 job's prior owner always wins unless another agent scores above 10.

### Gap types with no data source — not-yet-detectable (never faked)

- **Subsystem test coverage** (a subsystem with no tests): the runner state holds no coverage map and no per-subsystem test inventory. A check can only exist once a coverage record is written somewhere the runner can read.
- **Doc freshness** (a stale doc): no doc's last-verified date is recorded in runner state.
- **Missing-piece inventory** (a missing capability nobody has named): by definition there is no state to detect it from — this is Dreamz's territory, not the router's.

Verified by the tests in `src/lib/runtime-rewrite.test.ts`: a slow stage (G1) writes a gap need + creates a need-based job; a no-progress job (G2) writes a gap need + creates a job via the `blocking → debugging` alias; an unassigned gap is recorded in state + a `kind: 'gate'` channel message.

## 11. Implementation deviations from this design (recorded Dec 3, 2026)

1. **Patch check timing (§1(a)):** the stage review in `runOneProductJob` happens BEFORE the stage executes, so a patch cannot exist yet for most stages. `mechanicalReview` checks a patch only when `patchExpected` is true — set for the `upgrade`/push stage (which consumes an already-staged patch) or when output claims a patch. The push script remains the authoritative check at push time.
2. **Low-risk fast path (§1(d)):** implemented for assignments only (`gateRound`); gated job stages still get the Reviewer judgment call (quota-metered), because a gated stage needs a live approval record and only the Reviewer (or Jesse-bypass) can create one. §1(c) ("a pass on a gated item escalates to judgment") wins for stages. The `LOW-RISK FAST PATH` marker still rides in the judgment prompt.
3. **Quota meter (§6.2):** implemented as a dispatch-based meter in the new state field `judgmentCalls: Record<reviewerId, number[]>` — accurate per reviewer id, counts actual calls including failed/unreadable ones (a failed dispatch still consumed quota); approvals carry no reviewer id. Audit helper `countJudgmentDecisions(approvals, nowMs)` counts recorded Reviewer decisions.
4. **Jesse bypass (§6.3):** instead of changing `canExecuteStage`/`startStage` signatures, the bypass is implemented at the `runOneProductJob` decision path: before the Reviewer dispatch, if `shouldBypassReviewer(job)` (flag enabled AND `job.initiatedBy === 'jesse'`), the mechanical gate runs first, then an approval is recorded via `decideApprovalByDecider(..., 'jesse-bypass')` and `startStage` is retried. Same outcome (no Reviewer call), better audit trail. Shipped DISABLED.
5. **Need-based job creation (§2):** `routeNeeds` does NOT shell out to `dream_bridge.py` (the bridge builds *dreamwork* jobs with dream lineage; need-based jobs have none). It builds jobs via the standard `createJob` constructor with the bridge's 5-stage shape (design/build/implement/upgrade/document), id `job-need-<slug>`, idempotent on job id.
6. **Stuck-job candidates (§2):** `routeNeeds` writes the need file for stuck jobs but does NOT create a second job for them — the stuck job IS the work item; creating another would double-assign. Recurring-pain and gap candidates DO get need-based jobs.
7. **routeNeeds step 4 (drain denied/parked):** implemented as log-only counting in `routeNeeds`; rework execution stays in the bounded recovery block (1/tick, 6h cooldown) to avoid unbounded re-dispatch. The recovery block IS the inline same-tick handoff that replaced the 15-min read.
8. **Orchestrator cron (§2(f) vs §7 step 6):** the design says both "delete the cron" and "keep one week in log-only mode", and `roster.test.ts` asserts `cron-orchestrator-15m` exists in built state. Resolution: keep the cron entry in `scripts/build-runner-state.mjs`; in `processDue` the Orchestrator cron firing is handled log-only (marked run, `kind: 'gate'` channel message recorded, NO Orchestrator LLM dispatch); `routeNeeds` at tick top is the routing. Deletion deferred to the coordinator after a week.
9. **FIX BY propagation (§3):** for mechanical denials, `runOneProductJob` pre-routes with `routeDenial` (pure) BEFORE recording the approval, appends ` — FIX BY: @<agent>` to the recorded reason when a fixer is found, then calls `runDenialRework` with the precomputed route. For Reviewer denials, the verdict reason already contains FIX BY when named; `runDenialRework` routes itself. Stored reasons are never amended after recording.
10. **compileBrief split handling (§4):** `compileBrief` returns `{ok, briefs: string[]}` (always an array; 1 element normally). `gateRound` gates each brief (mechanical + judgment per brief) and returns `prompt` (first) plus `prompts` (all); callers dispatch each prompt.
11. **Test-evidence wiring (§1(e)):** `mechanicalReview` takes explicit `testEvidence` input; call sites construct it via `findTestEvidence(job, jobId)` scanning job runs for `TESTS PASS <jobId>` / `TESTS FAIL <jobId>` markers printed by a `run-patch-tests.py` command stage. Missing evidence → code patches deny. The run-patch-tests script prints `TESTS PASS <jobId> <cmd>` / `TESTS FAIL <jobId> <output>`.
12. **Skill aliases (§2(e)):** checked in as a TS module `scripts/skill-aliases.ts` (`SKILL_ALIASES: Record<string,string>`), not a JSON file. Seeded from catalog keys + the Orchestrator's historical role keywords. (`fix` is a stopword in `extractNeedKeywords`, so a `fix` alias entry would be dead — deliberately not added.)
13. **Carve-out scan vs standing rules (bug found in implementation):** the standing rules contain "Spend your budget on the work itself" (rule 5), which tripped `CARVE_OUT_WORDS` on every compiled brief. `mechanicalReview` strips the trailing `BRIEF_STANDING_RULES` block before scanning; the rules stay verbatim.
14. **Stateful global regex bug (found in implementation):** `FILE_MENTION_RE` is global (`/g`), so `.test()` in `compileBrief`'s split logic was stateful across sentences and misclassified the second file sentence as the task sentence. Fixed by using `briefFileMentions(s).length === 0` (stateless `.match()`).
15. **Mention-flow draft needs an Expected output line:** `compileBrief` requires one, so the mention-flow draft template in `processDue` now appends `Expected output: the completed output for the part addressed to you.` — otherwise every supervisor assignment would be refused.
16. **Upgrade stage gating:** `GATED_STAGES = ['release', 'advertise', 'sell']` — 'upgrade' is NOT gated by stage name. The production upgrade stage is gated via `flags: { requiresReview: true }` (`repoCheckTemplate` in `src/lib/jobs.ts`, whose upgrade stage is the only command stage running `['sudo', '/opt/teamz-runner/push-mem20.py']`). Upgrade-stage tests use `repoCheckTemplate`.
17. **NO-CHANGE semantics (§1(a)):** the design said "stage reply literally `NO-CHANGE`". Implemented broader: a reply whose first word is `NO-CHANGE` (`/^NO-CHANGE\b/`, e.g. `NO-CHANGE: <why>`) counts as a no-change claim — that is the reply shape agents actually produce, and the Nightly implement stub replies `'NO-CHANGE: nothing verifiably wrong.'`. The claim excuses only a MISSING patch; a staged patch is validated fully whatever the reply claims. Also fixed the call site: `runOneProductJob` now passes the previous stage's reply as `replyText` (the last `ok` run's output) — previously it passed nothing, so the exception could never fire on the real stage path.
18. **Dispatch gap (§5, §5d):** the design said `minDispatchGapMs: 180_000`, unchanged. Jesse lowered it to 30 s on Dec 3, 2026 ~19:30 (commit `797bcb9`, now HEAD) after the design was written. `RUNNER_PACING.minDispatchGapMs` in `src/lib/metering.ts` was synced to 30_000 (it had gone stale and its drift test was failing); the design's "do not lower it in this change" advice is moot — Jesse lowered it himself.

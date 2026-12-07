# Twenty-five inventions — Teamz, batch 6 (part 2 of 2)

Continues `docs/INVENTIONS_BATCH6.md` (groups A–C, entries 1–15). This part covers groups D and E, entries 16–25, and the build order.

---

## Group D — Observability and cost

### 16. `costToDateLedger` — cost-to-date lives on the server

**The gap.** `docs/SESSIONS.md`, honest limits: *"`GET /usage` holds only *today*, so cost-to-date is a ledger the browser keeps from the first day it saw usage."* A browser ledger is per-device and per-browser-profile: open the app on a phone and cost-to-date is zero. The number the founder looks at is the one number the system does not own.

**The invention.** A server-side daily ledger.

```ts
// src/lib/costToDateLedger.ts
export function appendUsageDay(ledger: UsageDay[], day: string, tokens: number, ratePerMTok?: number): UsageDay[];
export function costToDate(ledger: UsageDay[]): { tokens: number; dollars: number | null; days: number };
```

`dollars` is `null` when no rate has ever been entered — never `0`, because a zero dollar figure reads as "free" rather than "unpriced".

**Falsifiable test.** `src/lib/costToDateLedger.test.ts` — two devices reading the same ledger return the same `tokens`; a ledger with no rate returns `dollars: null`; appending the same day twice does not double-count.

**Cost.** ~110 lines + one endpoint field. Half a day.

**Risk.** The ledger is a file on the UI host, so it is lost if that host is rebuilt. Mitigation: it is append-only JSONL and cheap to back up; the alternative (a browser tab) is lost on every new device, which is strictly worse.

---

### 17. `tokenAttribution` — tokens attributed per stage

**The gap.** `docs/METERING.md` attributes usage per agent and per provider. A job that burns 90 % of its tokens in `implement` looks, in the per-agent view, like an expensive agent — and the fix (a tighter implement prompt) is invisible because the stage split is not recorded.

**The invention.** Attribute by stage, then roll up.

```ts
// src/lib/tokenAttribution.ts
export function attributeByStage(calls: CallRecord[]): {
  byStage: Record<string, { tokens: number; share: number; calls: number }>;
  byAgent: Record<string, number>;
};
```

`share` is computed over the job's total, so a stage at 90 % is a number the metering panel can show next to the agent's cost.

**Falsifiable test.** `src/lib/tokenAttribution.test.ts` — a fixture where `implement` is 900 of 1 000 tokens: `byStage.implement.share === 0.9`, and `byAgent` still sums to 1 000 (the roll-up is unchanged).

**Cost.** ~100 lines + tests. Half a day.

**Risk.** Stage is not on every call record today. Mitigation: calls without a stage are bucketed as `unattributed` and counted, so the gap is visible rather than assumed away.

---

### 18. `livenessSla` — "unknown" gets a threshold

**The gap.** `docs/RUNNER_GONE.md` defines three outcomes — `running`, `gone`, `unknown` — and says `unknown` is *"the important one"*. But `unknown` has no age: a log with no liveness events is `unknown` forever, and the row says "no data" whether it has been 30 seconds or 3 days.

**The invention.** An SLA on the unknown state.

```ts
// src/lib/livenessSla.ts
export function livenessSla(state: 'running' | 'gone' | 'unknown', lastEventAt: number | null, now: number): {
  state: 'running' | 'gone' | 'unknown'; breached: boolean; sinceMs: number | null; label: string;
};
```

`breached` is true when `unknown` has lasted longer than `LIVENESS_UNKNOWN_SLA_MS` (default 15 min) — long enough to cover a slow tick, short enough to be actionable.

**Falsifiable test.** `src/lib/livenessSla.test.ts` — `unknown` at 14 min → `breached: false`; at 16 min → `breached: true`; `running` and `gone` never breach; `lastEventAt: null` → `sinceMs: null` and `breached: false` (we do not know how long, so we do not claim).

**Cost.** ~70 lines + tests. Two hours.

**Risk.** A 15-minute threshold is a guess. Mitigation: it is a named constant, and the label carries the actual duration so a human can judge.

---

### 19. `eventLogRotation` — rotation never drops the last `runner_gone`

**The gap.** `docs/RUNNER_GONE.md`: the endpoint *"returns only the last 50 liveness events, so the payload stays small however long the log grows."* The read side is bounded; the **write** side is not. A rotation that keeps "the newest N lines" can drop the only `runner_gone` if 10 000 dispatch events follow it — and then the fleet reads `running` while the runner is dead.

**The invention.** Rotation that preserves liveness.

```ts
// src/lib/eventLogRotation.ts
export function rotateEvents(lines: string[], maxBytes: number): { kept: string[]; dropped: number };
```

Keeps **every** liveness event (`boot`, `runner_gone`, `runner_back`, `shutdown`) plus the newest non-liveness events up to the byte budget. Liveness events are tiny and rare, so the bound is still real.

**Falsifiable test.** `src/lib/eventLogRotation.test.ts` — 10 000 dispatch events then one `runner_gone`, rotated to 64 KB: the `runner_gone` survives and `dropped > 0`. A log of only dispatch events rotates to the budget.

**Cost.** ~90 lines + tests. Two hours.

**Risk.** A pathological log of only liveness events grows unbounded. Mitigation: liveness events are emitted on state change, not per tick, so the count is bounded by restarts.

---

### 20. `tickTrace` — one trace id per tick

**The gap.** Events are per-dispatch (`dispatch_start`, `run_reaped`, `backlog`). Nothing ties the decisions of a single tick together, so "why did job X not start at 14:00" requires correlating timestamps across four event types and hoping no two ticks overlapped.

**The invention.** A trace id minted at tick start and carried into every event the tick writes.

```ts
// src/lib/tickTrace.ts
export function newTickTrace(now: number): string;              // e.g. tick-20261206T2104Z-a1b2
export function withTrace(traceId: string, event: Record<string, unknown>): Record<string, unknown>;
export function eventsForTrace(lines: string[], traceId: string): Record<string, unknown>[];
```

`eventsForTrace` is what the fleet-health view uses to render "this tick: 4 started, 12 deferred, 1 reaped".

**Falsifiable test.** `src/lib/tickTrace.test.ts` — a tick with 4 dispatches and 1 reap writes 5 events sharing one trace id; `eventsForTrace` returns exactly those 5 and no others from an adjacent tick.

**Cost.** ~80 lines + one field threaded through the tick. Half a day.

**Risk.** Threading a parameter through `processDue` touches a large function. Mitigation: it is additive and optional — an event without a trace id is still valid, just not groupable.

---

## Group E — Prompt and agent quality

### 21. `briefLint` — the Brief Compiler's rules as a linter

**The gap.** `docs/ORCHESTRATOR.md`: `compileBrief` validates a draft at dispatch — an @mention of a real agent, a task sentence of ≥ 20 chars, an explicit expected output, no carve-out words unless gated. That validation runs **only** on the Orchestrator's dispatch path. A prompt written by hand, by a supervisor, or by any other route is never checked, and the same five rules are re-stated in prose in three docs.

**The invention.** The rules as a standalone linter.

```ts
// src/lib/briefLint.ts
export type BriefIssue = { rule: 'no_mention' | 'task_too_short' | 'no_expected_output' | 'ungated_carveout' | 'multiple_files'; detail: string };
export function lintBrief(text: string, opts?: { gated?: boolean }): BriefIssue[];
```

`compileBrief` calls it; so can a CI check over `runner-agents.json` prompts, and so can the UI before a human sends an assignment.

**Falsifiable test.** `src/lib/briefLint.test.ts` — one fixture per rule (5), each producing exactly that issue; a valid brief producing `[]`; and a parity test that `compileBrief` refuses exactly the briefs `lintBrief` flags.

**Cost.** ~120 lines + tests. Half a day.

**Risk.** A linter over English produces false positives. Mitigation: it only checks *shape* (presence of a mention, length, a named output), never quality — the same narrow contract `stageGate` already uses.

---

### 22. `mentionBudget` — mentions past the cap are queued, and the queue is real

**The gap.** `docs/ORCHESTRATOR.md`: *"max 2 mention dispatches per assigning-agent run … mentions past it stay in the room for the next run, never dropped."* "Stay in the room" is not a queue: the next run re-parses the room, and if the message has scrolled past the read window the mention is gone. The promise is stronger than the mechanism.

**The invention.** An explicit carry queue.

```ts
// src/lib/mentionBudget.ts
export function planMentions(mentions: Mention[], cap: number, carried: Mention[]): {
  dispatch: Mention[]; carry: Mention[];
};
```

Carried mentions are dispatched **first** on the next run, so a backlog drains in order rather than being re-derived from whatever is still visible.

**Falsifiable test.** `src/lib/mentionBudget.test.ts` — 5 mentions, cap 2, empty carry → 2 dispatched, 3 carried; next run with those 3 carried and 1 new → the 3 carried dispatch first (cap 2 → 2 dispatched, 1 carried + the new one carried); nothing is ever lost across 10 runs.

**Cost.** ~90 lines + one state field. Half a day.

**Risk.** A carried mention can go stale (the work was done another way). Mitigation: carried mentions carry their original timestamp and are dropped after `MENTION_CARRY_TTL_MS` (default 6 h) with a logged `mention_expired`.

---

### 23. `skillMatchExplain` — the need router returns its scoring

**The gap.** `docs/ORCHESTRATOR.md` describes the need router's match: *"skill keys + the keyword→skill alias map, prior-stage ownership (+10), availability …, least-recently-used tiebreak."* The output is a winner. When the winner is wrong, there is nothing to inspect — the scoring exists only inside the function.

**The invention.** Return the ranking, not just the pick.

```ts
// src/lib/skillMatchExplain.ts
export function explainMatch(need: Need, agents: Agent[]): {
  ranked: { agentId: string; score: number; factors: Record<string, number> }[];
  chosen: string;
};
```

`factors` names each contribution (`skill: 3`, `ownership: 10`, `availability: 1`), so "why this agent" is a table rather than an inference.

**Falsifiable test.** `src/lib/skillMatchExplain.test.ts` — a prior-stage owner with a weaker skill match still wins, and its `factors.ownership === 10`; `ranked` is sorted descending; `chosen === ranked[0].agentId`; a need with no match returns `chosen: ''` and an empty `ranked` (never a guessed agent).

**Cost.** ~130 lines + tests. One day.

**Risk.** Exposing scores invites tuning them by hand. Mitigation: the weights are named constants in one place, and the explanation is read-only.

---

### 24. `promptParity` — "identical in both" becomes a test

**The gap.** `docs/REVIEWER_POLICY.md`: the Reviewer's system prompt is *"in `runner-agents.json` and `src/data/mock.ts`, identical in both, and in the runner state on jnet1"*. Three copies, one of them on a server the repo cannot see. "Identical" is a claim maintained by discipline.

**The invention.** A parity assertion over the copies the repo can see, plus a digest the deployed copy can be checked against.

```ts
// src/lib/promptParity.ts
export function promptDigest(text: string): string;
export function assertPromptParity(a: string, b: string, label: string): void; // throws with a diff excerpt
```

The runner logs `prompt_digest` at boot; the UI compares it to the repo's digest and shows a mismatch as a config error — the same shape as `NO REVIEWER CONFIGURED`.

**Falsifiable test.** `src/lib/promptParity.test.ts` — the two repo copies are byte-identical (fails on a one-character drift); a deliberately drifted fixture throws with the differing line quoted; the boot digest of the repo copy equals `promptDigest(repoCopy)`.

**Cost.** ~70 lines + tests. Two hours.

**Risk.** The deployed copy is still unverifiable from the sandbox. Mitigation: the boot digest makes the *deployed* copy checkable at runtime, which is the only place it matters.

---

### 25. `refusalShape` — one refusal classifier, two call sites

**The gap.** `docs/RHYTHM.md`: `isCreditRefusalReply` is applied *"in the runner's telemetry-wrapped dispatch … and again in `processDueWithRhythm`"*, with a 600-char limit, while the endpoint has its own `isUpstreamErrorReply` turning a 200-with-refusal into a 402. Two implementations of "is this a refusal" in two languages, with two length limits, and no test that they agree.

**The invention.** One classifier, one fixture set, both call sites.

```ts
// src/lib/refusalShape.ts
export type RefusalKind = 'out_of_credit' | 'rate_limit' | 'upstream_error' | 'not_a_refusal';
export function classifyRefusal(text: string): { isRefusal: boolean; kind: RefusalKind; confidence: 'high' | 'low' };
```

The Python endpoint calls the same rules via a generated table (or a tiny port with the shared fixtures as its test), so a change to one is a failing test in the other.

**Falsifiable test.** `src/lib/refusalShape.test.ts` — 20 fixtures (5 per kind) classified identically by the TS function and the Python port; a 700-char reply that mentions credits is `not_a_refusal`; a 40-char "insufficient credits" is `out_of_credit` with `high` confidence.

**Cost.** ~110 lines + a Python port + shared fixtures. One day.

**Risk.** A shared fixture file is a new coupling. Mitigation: it is a JSON fixture, not code — the cheapest possible contract, and it is exactly what the two implementations lack today.

---

## What I would build first

**#12 `pushPreflight` and #13 `resyncPlan`, in that order, in one branch.** The Nov 26 run in `docs/PUSH_PATH.md` is the clearest evidence in the repo of a cycle spent discovering a refusal that was computable in advance, and then looping on an instruction no machine could execute. Those two turn a wasted cycle into a plan.

**Then #6 `approvalFingerprint`.** It is the only entry here that closes a *correctness* hole rather than a visibility one: an approval that outlives the patch it approved is a governed push that can ship something nobody reviewed.

**Then #1 `cycleClock`.** It is the difference between a 3-stage hourly job completing 8 cycles a day and 20, and it is a decision the docs explicitly deferred.

## What I am not claiming

- **Nothing here is built or run.** These are designs with the tests to write, not tests that exist. I did not execute any of them against the live runner on jnet1.
- **The line references are to the docs, not to code.** I read `docs/PUSH_PATH.md`, `docs/RHYTHM.md`, `docs/REVIEWER_POLICY.md`, `docs/ORCHESTRATOR.md`, `docs/SESSIONS.md`, `docs/RUNNER_GONE.md`, `docs/STAGE_GATE.md` and `docs/INVENTIONS_BATCH5.md` on `main`. I did not read `scripts/runner-lib.ts` (213 KB) or `scripts/agent-endpoint/agent.mjs` (360 KB) line by line, so a gap described as "not checked" may in fact be checked somewhere in those files — the doc is the claim, and the doc is what I verified.
- **Effort estimates are engineering judgement**, not measured.
- **The 15-minute liveness SLA, 6-hour mention TTL, 24-hour escalation SLA and 8/15/20-minute stage budgets are my choices**, named as constants so the Reviewer can change them.

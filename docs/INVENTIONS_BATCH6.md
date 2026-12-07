# Twenty-five inventions — Teamz, batch 6 (part 1 of 2)

Principal Architect. Date 2026-12-06. Continues `docs/INVENTIONS_2026-12-06.md` (batch 1) and `docs/INVENTIONS_BATCH5.md` (batch 5). Part 2 is `docs/INVENTIONS_BATCH6_PART2.md`.

**The rule I held to.** An invention is only worth keeping if it is *new* and *true*. So every entry below names the exact doc and the exact sentence that proves the gap exists in `main` today, gives a callable signature, and gives a test that fails before the change and passes after. Nothing here repeats batch 1 (`command-risk`, `gate-ledger`, `dispatch-lease`, `failover-ledger`, `pr-stack`) or batch 5 (`approvalReaskCap`, `budgetGate`, `jobIntake`, `failureTaxonomy`, `reviewerQuota`).

**What is different about this batch.** Batches 1 and 5 were mostly *decision functions* — pure predicates the runner could call. This batch is mostly *state*: the things the fleet currently keeps in prose, in a room message, or in a browser tab, and which therefore cannot be counted, replayed, or audited. Five groups of five.

| # | Name | Group | One line |
|---|---|---|---|
| 1 | `cycleClock` | Dispatch | a job's stages advance on their own clock, not the cron interval |
| 2 | `slotLedger` | Dispatch | dispatch slots are counted, and the deferred are recorded |
| 3 | `dispatchJitter` | Dispatch | 163 hourly jobs stop coming due on the same second |
| 4 | `stageBudget` | Dispatch | a per-stage wall clock, separate from the 330 s dispatch deadline |
| 5 | `tickLock` | Dispatch | one writer on the state file, even during a rolling restart |
| 6 | `approvalFingerprint` | Governance | an approval is bound to the patch digest it approved |
| 7 | `denialLedger` | Governance | every denial is a row with a cause code |
| 8 | `gateMessagePin` | Governance | a job's gate message survives 500 unrelated messages |
| 9 | `quotaReservation` | Governance | a crashed judgment call does not burn a quota slot |
| 10 | `highStakesEscalation` | Governance | two denials name an owner instead of asking a third time |
| 11 | `patchDigestChain` | Push | file drift is detected at apply time, not by `oldText` luck |
| 12 | `pushPreflight` | Push | the six push refusals are predicted before the root script runs |
| 13 | `resyncPlan` | Push | "remote moved" becomes an action, not a loop |
| 14 | `blockedPathGuard` | Push | one blocked-path predicate, three call sites, no drift |
| 15 | `patchSizeBudget` | Push | a 120-line patch becomes three patches, not a refusal |
| 16 | `costToDateLedger` | Observability | cost-to-date lives on the server, not in a browser tab |
| 17 | `tokenAttribution` | Observability | tokens attributed per stage, not per agent |
| 18 | `livenessSla` | Observability | "unknown" gets a threshold and a breach flag |
| 19 | `eventLogRotation` | Observability | rotation never drops the last `runner_gone` |
| 20 | `tickTrace` | Observability | one trace id per tick, carried into every dispatch |
| 21 | `briefLint` | Prompt | the Brief Compiler's rules as a linter any path can call |
| 22 | `mentionBudget` | Prompt | mentions past the cap are queued, and the queue is real |
| 23 | `skillMatchExplain` | Prompt | the need router returns its scoring, not just a winner |
| 24 | `promptParity` | Prompt | "identical in both" becomes a test, not a claim |
| 25 | `refusalShape` | Prompt | one refusal classifier, two call sites, one answer |

---

## Group A — Dispatch and scheduling

### 1. `cycleClock` — a job's stages advance on their own clock

**The gap.** `docs/RHYTHM.md`, "An open question this PR does not decide": *"`startStage` stamps `lastRunAt` when a stage starts, and an interval or cron job is due again only after its interval or next slot. So a recurring job with N stages needs N intervals to finish one cycle: a 3-stage hourly job completes a cycle in 3 h at the very best."* The doc leaves it to the Reviewer. It is not a judgement call — it is a scheduling bug with a computable fix.

**The invention.** Separate *cycle cadence* from *stage cadence*.

```ts
// src/lib/cycleClock.ts
export function nextStageDueAt(job: Job, stageIndex: number, now: number): number;
export function isCycleDue(job: Job, now: number): boolean;
```

The cron/interval gates only the **first** stage of a cycle. After a stage completes, the next stage is due at `now + MIN_STAGE_GAP_MS` (a small constant, default 0), not at the next cron slot. `isCycleDue` is what the scheduler consults; `nextStageDueAt` is what `processDue` consults for stages 2..N.

**Falsifiable test.** `src/lib/cycleClock.test.ts` — simulate 24 h of ticks for a 3-stage hourly job. Today it completes ≤ 8 cycles; with `cycleClock` it completes ≥ 20. Assert both numbers so the regression is locked in either direction.

**Cost.** ~90 lines + tests. Half a day. Touches `src/lib/scheduler.ts` and the `processDue` stage loop only.

**Risk.** Stages running back-to-back removes the natural pause that let a human intervene. Mitigation: `MIN_STAGE_GAP_MS` is a named constant, and gated stages still park for the Reviewer regardless of clock.

---

### 2. `slotLedger` — dispatch slots are counted, and the deferred are recorded

**The gap.** `docs/RHYTHM.md` fixed starvation by sorting (`pickJobsToStart`: never-run first, then longest-waiting). But the fix is a *sort*, not a *record*: after a tick, nothing on disk says which jobs were due and did not start, or for how long. The `backlog` event gives a count and a drain estimate; it does not name the jobs.

**The invention.** A tick planner that returns both halves.

```ts
// src/lib/slotLedger.ts
export type TickPlan = {
  started: string[];
  deferred: { jobId: string; reason: 'no_slot' | 'backoff' | 'parked' | 'dispatched'; waitedMs: number }[];
};
export function planTick(due: Job[], slots: number, now: number): TickPlan;
```

`deferred` is written to `state.lastTickPlan` and exposed on `/runner-state`, so the fleet-health view can say *"12 jobs waiting, oldest 3 h 10 m"* instead of *"backlog: 12"*.

**Falsifiable test.** `src/lib/slotLedger.test.ts` — 20 due jobs, 4 slots: assert `started.length === 4`, `deferred.length === 16`, every deferred job appears exactly once, and `waitedMs` is monotonic across two consecutive ticks for the same job.

**Cost.** ~110 lines + tests. Half a day.

**Risk.** `state.lastTickPlan` grows with the job count. Mitigation: it is a single tick's snapshot, overwritten each tick — bounded by the roster size, not by time.

---

### 3. `dispatchJitter` — 163 hourly jobs stop coming due on the same second

**The gap.** `docs/RHYTHM.md`, starvation row: *"With 163 hourly jobs and about 4 dispatches an hour, the tail never runs."* Part of that is slot count; part is that every hourly job shares the same `0 * * * *` boundary, so all 163 become due in the same instant and the sort decides the whole hour at once.

**The invention.** A stable per-agent offset inside the interval.

```ts
// src/lib/dispatchJitter.ts
export function jitteredDueAt(cron: string, agentId: string, now: number): number;
export function spreadReport(agentIds: string[], cron: string): { bucket: number; count: number }[];
```

The offset is a hash of `agentId` modulo the interval, so it is deterministic (a job does not drift between ticks) and even (no agent is systematically first).

**Falsifiable test.** `src/lib/dispatchJitter.test.ts` — (a) the same `(cron, agentId)` returns the same offset across 1 000 calls; (b) 163 agents on `0 * * * *` spread across ≥ 50 distinct minute buckets, with no bucket holding more than 6.

**Cost.** ~70 lines + tests. Two hours.

**Risk.** Jitter means a job's "hourly" run is not on the hour, which surprises a human reading the schedule. Mitigation: the UI already computes "next run" from the cron; it must use `jitteredDueAt` so the displayed time matches reality.

---

### 4. `stageBudget` — a per-stage wall clock, separate from the dispatch deadline

**The gap.** `docs/METERING.md` records `DISPATCH_TIMEOUT_MS` (330 s) as the dispatch deadline, and `docs/RHYTHM.md` uses a 2 h orphan backstop. Between those two there is nothing: a stage that keeps calling tools for 40 minutes is neither timed out nor orphaned, and it holds a slot the whole time.

**The invention.** A budget the stage itself can see and the runner can enforce.

```ts
// src/lib/stageBudget.ts
export function stageBudget(stage: string, elapsedMs: number): {
  remainingMs: number; shouldAbort: boolean; reason?: 'stage_budget_exceeded';
};
```

Default budgets per stage kind (prompt 8 min, command 15 min, gated 20 min) as named constants. An abort records `stage_budget_exceeded`, fails the run, and — critically — **does not consume the stage's approval**, so the retry needs no second review.

**Falsifiable test.** `src/lib/stageBudget.test.ts` — a prompt stage at 8 min 1 s returns `shouldAbort: true`; a command stage at 8 min 1 s returns `false`; and an integration case in `runner-flows.test.ts` asserts a budget-aborted gated stage leaves its approval `unconsumed`.

**Cost.** ~100 lines + one runner hook. Half a day.

**Risk.** A legitimate long build gets killed. Mitigation: budgets are per stage kind and named, and the abort is a *failed run* (retryable), not a parked job.

---

### 5. `tickLock` — one writer on the state file, even during a rolling restart

**The gap.** `docs/RHYTHM.md` reaps orphaned runs *"at runner boot (nothing can be in flight in a new process)"*. That premise is false during a rolling restart: the old process is still finishing a tick while the new one boots and reaps. Two processes then write `state.json`, and the reaper can fail a run the old process is about to complete.

**The invention.** A single-writer lock with stale takeover.

```ts
// src/lib/tickLock.ts
export function acquireTickLock(path: string, pid: number, now: number, ttlMs: number):
  { acquired: true; release: () => void } | { acquired: false; holderPid: number; holderSince: number };
```

A lock older than `ttlMs` (default 2 × tick period) is taken over and the takeover is logged as `tick_lock_stolen` — so a crashed holder is recoverable but visible.

**Falsifiable test.** `src/lib/tickLock.test.ts` — two simulated processes: the second gets `acquired: false` with the first's pid; after the TTL the second acquires and the event is recorded; a released lock is immediately re-acquirable.

**Cost.** ~80 lines + tests. Two hours.

**Risk.** A lock file left by a killed process blocks the fleet for one TTL. Mitigation: TTL is short and the takeover is logged, so the block is bounded and attributable.

---

## Group B — Approval and governance

### 6. `approvalFingerprint` — an approval is bound to the patch it approved

**The gap.** `docs/PUSH_PATH.md` says the push script re-checks *"the approval on disk, the branch, and the diff"*. It does **not** check that the diff is the one the Reviewer read. Between approval and push, `stage_patch` can be called again (a retry, a second attempt, a stale dispatch) and the approval still matches — it is keyed on `(jobId, stage)`, not on content.

**The invention.** Bind the approval to a digest.

```ts
// src/lib/approvalFingerprint.ts
export function patchDigest(patch: StagedPatch): string;      // sha256 of file+oldText+newText
export function approvalMatches(approval: Approval, patch: StagedPatch): boolean;
```

`approval.patchDigest` is written when the Reviewer approves. A push whose patch digest differs is refused with `approval_stale_patch` — a *mechanical* refusal, so the Reviewer is not re-asked for a patch they never saw.

**Falsifiable test.** `src/lib/approvalFingerprint.test.ts` — approve patch A, re-stage patch B for the same `(jobId, stage)`, assert `approvalMatches` is false and the push path refuses with `approval_stale_patch`; then assert an unchanged patch still matches.

**Cost.** ~90 lines + one field on `Approval`. Half a day.

**Risk.** A whitespace-only re-stage invalidates a valid approval. Mitigation: the digest is over the *semantic* fields (`file`, `oldText`, `newText`), and the refusal message names the digest so the Reviewer can see it is a different patch.

---

### 7. `denialLedger` — every denial is a row with a cause code

**The gap.** `docs/REVIEWER_POLICY.md` describes a denial router that picks a fixer deterministically, and says a denial is *"recorded as a `kind: 'gate'` channel message"*. A channel message is prose. Nothing counts denials by cause, so "why do jobs park" is answered by reading the room.

**The invention.** A closed cause enum and an append-only ledger.

```ts
// src/lib/denialLedger.ts
export type DenialCause =
  | 'blocked_path' | 'too_large' | 'destructive' | 'release_shaped'
  | 'unverifiable_claim' | 'wrong_agent' | 'missing_evidence' | 'other';
export function recordDenial(d: { jobId: string; stage: string; cause: DenialCause; fixBy?: string; reason: string }): void;
export function denialHistogram(lines: string[]): Record<DenialCause, number>;
```

The Reviewer's one-line verdict is parsed for a cause; an unparseable denial is `other` and flagged, never silently bucketed.

**Falsifiable test.** `src/lib/denialLedger.test.ts` — 10 denials across 4 causes: histogram sums to 10, `other` is 0, and a denial with no recognisable cause lands in `other` *and* raises a `denial_unclassified` flag.

**Cost.** ~130 lines + tests. One day.

**Risk.** The cause parser is a heuristic over English. Mitigation: `other` is explicit and counted, so parser weakness shows up as a number rather than as silence.

---

### 8. `gateMessagePin` — a job's gate message survives 500 unrelated messages

**The gap.** `docs/REVIEWER_POLICY.md`: *"Gate messages are PINNED in the channel record (newest 50 always kept) so cron chatter can never bury them again — on Nov 27 the 200-message cap buried every triage item."* Newest-50 is still a global cap: 50 gate messages from other jobs evict this job's gate message. The fix moved the cliff, it did not remove it.

**The invention.** Pin per job, with a global floor.

```ts
// src/lib/gateMessagePin.ts
export function pinGateMessage(store: Message[], msg: Message, opts: { perJob: number; global: number }): Message[];
export function pinnedFor(store: Message[], jobId: string): Message[];
```

Retention keeps the newest `perJob` (default 3) gate messages **for every job that has one**, plus the newest `global` (default 50) messages of any kind. A job's gate message is evicted only by a newer gate message *for that job*.

**Falsifiable test.** `src/lib/gateMessagePin.test.ts` — one gate message for job X, then 500 unrelated messages: `pinnedFor(store, 'X')` still returns it. Then 4 gate messages for X: only the newest 3 survive.

**Cost.** ~100 lines + tests. Half a day.

**Risk.** Unbounded growth if the job count grows without bound. Mitigation: `perJob × live jobs` is the bound, and live jobs are already capped by the roster.

---

### 9. `quotaReservation` — a crashed judgment call does not burn a quota slot

**The gap.** `docs/REVIEWER_POLICY.md`: the meter *"counts actual judgment dispatches in `state.judgmentCalls`"*. A dispatch that is sent and never returns — provider 5xx, endpoint restart — is still a dispatch, so it counts. Five such failures in an hour exhaust the quota and the fleet parks with nothing to show for it.

**The invention.** Reserve, then settle.

```ts
// src/lib/quotaReservation.ts
export function reserveQuota(records: JudgmentRecord[], reviewerId: string, now: number):
  { ok: true; reservationId: string } | { ok: false; nextSlotAt: number };
export function settleQuota(records: JudgmentRecord[], reservationId: string, outcome: 'used' | 'released'): JudgmentRecord[];
```

A reservation counts against the cap while open (so concurrency is still bounded) and is released if the call never produced a verdict. `used` is the only outcome that persists.

**Falsifiable test.** `src/lib/quotaReservation.test.ts` — 5 reservations, all released: `used === 0` and a 6th reservation is allowed. 5 reservations, all used: the 6th is refused with the correct `nextSlotAt`.

**Cost.** ~120 lines + tests. Half a day.

**Risk.** A reservation leaked (never settled) blocks a slot forever. Mitigation: reservations carry `expiresAt` and are swept at the start of each tick, logged as `quota_reservation_expired`.

---

### 10. `highStakesEscalation` — two denials name an owner instead of asking a third time

**The gap.** `docs/REVIEWER_POLICY.md`: *"after 2 denials of the same stage the job stays parked and waits for a new need/dream cycle."* Waiting is not an action. Nothing records *who* is expected to unstick it, or by when, so a twice-denied job is indistinguishable from a job nobody has looked at.

**The invention.** An escalation record with a named owner and a due time.

```ts
// src/lib/highStakesEscalation.ts
export function escalate(denials: Denial[], now: number): {
  owner: string; reason: string; dueAt: number; kind: 'escalation';
} | null;
```

Owner resolution reuses the denial router's deterministic order (named fixer → best skill match → supervisor queue), so escalation never invents an id. `dueAt` is `now + ESCALATION_SLA_MS` (default 24 h).

**Falsifiable test.** `src/lib/highStakesEscalation.test.ts` — 1 denial → `null`; 2 denials of the same stage → an escalation naming the fixer from the second denial; 2 denials of *different* stages → `null` (not the same stage).

**Cost.** ~90 lines + tests. Half a day.

**Risk.** Escalation becomes a parking lot with a nicer label. Mitigation: the escalation is a `kind: 'gate'` message and appears in the fleet-health view with its age, so an overdue escalation is visible.

---

## Group C — Patch and push integrity

### 11. `patchDigestChain` — file drift is detected at apply time

**The gap.** `docs/PUSH_PATH.md`: the only content check is *"`oldText` occurs exactly once in the current file"*. A file that changed **elsewhere** still satisfies that, so the patch applies and silently reverts the other change. This is the classic lost-update, and the push path has no defence against it.

**The invention.** Record the digest of the whole file the patch was computed against, and compare at apply time.

```ts
// src/lib/patchDigestChain.ts
export function fileDigest(text: string): string;
export function patchAppliesCleanly(patch: StagedPatch, currentText: string):
  { ok: true } | { ok: false; reason: 'old_text_missing' | 'old_text_ambiguous' | 'file_drift'; driftLines?: number };
```

`stage_patch` stores `baseDigest`. At apply time a mismatch is `file_drift` — a refusal that names the drift, so the agent re-reads and re-stages instead of pushing a revert.

**Falsifiable test.** `src/lib/patchDigestChain.test.ts` — stage against text T, then apply to T with an unrelated line changed: `ok: false, reason: 'file_drift'`. Apply to T unchanged: `ok: true`. Apply to T with `oldText` removed: `old_text_missing`.

**Cost.** ~110 lines + one field on the patch JSON. Half a day.

**Risk.** Every legitimate concurrent edit now blocks a patch. Mitigation: that is the correct behaviour for a governed push path — one file, one patch, one writer — and the refusal tells the agent exactly what to do.

---

### 12. `pushPreflight` — the six refusals are predicted before the root script runs

**The gap.** `docs/PUSH_PATH.md` lists six checks the privileged script performs *before it commits anything*. All six run **inside** the root script, after the approval has been spent and the tick has been consumed. A predictable refusal (dirty tree, `HEAD != origin/main`) costs a full cycle to discover.

**The invention.** The same six checks, as a pure function the runner calls first.

```ts
// src/lib/pushPreflight.ts
export type Blocker =
  | 'no_patch' | 'multiple_patches' | 'invalid_patch' | 'blocked_path'
  | 'not_on_push_stage' | 'no_live_approval' | 'dirty_tree' | 'head_behind_remote' | 'diff_shape';
export function preflightPush(input: {
  patches: StagedPatch[]; state: RunnerState; repo: { branch: string; clean: boolean; head: string; remoteHead: string };
}): { ok: boolean; blockers: Blocker[] };
```

The runner refuses to dispatch the push stage when `ok: false`, and records the blockers. The root script keeps its checks — defence in depth — but they should never fire.

**Falsifiable test.** `src/lib/pushPreflight.test.ts` — one case per blocker (9), each asserting the exact blocker is returned; plus a clean case returning `ok: true`. Then a parity test: for each fixture, `preflightPush` and the script's own guard agree.

**Cost.** ~180 lines + tests. One day.

**Risk.** Two implementations of the same rule drift. Mitigation: the parity test is the point — it fails the moment they disagree, which is exactly the failure mode `blockedPathGuard` (#14) removes structurally.

---

### 13. `resyncPlan` — "remote moved" becomes an action, not a loop

**The gap.** `docs/PUSH_PATH.md`, first end-to-end run: the push was refused *"remote `main` had moved to `7b4534eb` … while `/opt/mem20` was still at `30c2123`, and the script refuses to push when `HEAD != origin/main` ('remote moved, re-sync first'). The upgrade stage retried on its interval … and refused the same way each time — the retry loop works as designed."* It worked as designed and accomplished nothing, because "re-sync first" is not an instruction a machine can execute.

**The invention.** Compute the re-sync.

```ts
// src/lib/resyncPlan.ts
export function planResync(localHead: string, remoteHead: string, dirtyPaths: string[]): {
  action: 'none' | 'fast_forward' | 'rebase' | 'manual';
  steps: string[];
  reason: string;
};
```

Clean tree + local is an ancestor of remote → `fast_forward`. Clean tree + diverged → `rebase`. Dirty tree → `manual` with the dirty paths named. The plan is written into the stage output so the next tick has something to do.

**Falsifiable test.** `src/lib/resyncPlan.test.ts` — the Nov 26 case (`30c2123` → `7b4534eb`, clean) returns `fast_forward` with a non-empty `steps`; a dirty tree returns `manual` naming the paths; equal heads return `none`.

**Cost.** ~120 lines + tests. Half a day.

**Risk.** `fast_forward` on a repo with local commits is wrong. Mitigation: the function takes the ancestry answer as an input (`isAncestor`), not a guess — the caller supplies it from `git merge-base --is-ancestor`.

---

### 14. `blockedPathGuard` — one predicate, three call sites

**The gap.** `docs/PUSH_PATH.md` says the blocked-path list is enforced in `stage_patch`, again in the push script (*"Blocked paths (same list as `stage_patch`) are refused again here — the patch file is treated as untrusted input"*), and a third time in the mechanical gate. The doc's own instruction is *"keep them in sync"* — which is a maintenance promise, not a mechanism.

**The invention.** One module, imported everywhere.

```ts
// src/lib/blockedPathGuard.ts
export const BLOCKED_PREFIXES = ['.github/', '.git/', 'secrets/'] as const;
export const BLOCKED_FILES = ['requirements.txt'] as const;
export function isBlockedPath(p: string): { blocked: boolean; rule?: string };
```

`stage_patch` (JS), the push script (Python) and the gate (TS) all consult the same table. The Python side reads it from a generated JSON (`blocked-paths.generated.json`) produced by a build step, so there is one source and no hand-copy.

**Falsifiable test.** `src/lib/blockedPathGuard.test.ts` — a table of 20 paths, each asserted against all three call sites; plus a build test that the generated JSON matches `BLOCKED_PREFIXES`/`BLOCKED_FILES` exactly.

**Cost.** ~80 lines + a small generator. Half a day.

**Risk.** A generated file can go stale if the build step is skipped. Mitigation: the test runs in CI and fails on drift, which is the same guarantee the doc was asking a human for.

---

### 15. `patchSizeBudget` — a 120-line patch becomes three patches

**The gap.** `docs/PUSH_PATH.md`: the push refuses *"one file, ≤ 50 lines, no deletions"*. An agent that needs a 120-line change has no path: it stages 120 lines, is refused, and retries the same 120 lines. The limit is right; the absence of a split is the gap.

**The invention.** Split a large patch into an ordered chain.

```ts
// src/lib/patchSizeBudget.ts
export function splitPatch(patch: StagedPatch, maxLines: number): StagedPatch[];
export function chainApplies(parts: StagedPatch[], original: string): { ok: boolean; final: string };
```

Each part applies to the result of the previous one, so the chain is equivalent to the original. The runner stages part 1, pushes it, and the next cycle stages part 2 — which is exactly the "one small correction per cycle" shape the push path already assumes.

**Falsifiable test.** `src/lib/patchSizeBudget.test.ts` — a 120-line patch with `maxLines: 50` yields 3 parts; `chainApplies` on the original text produces byte-identical output to applying the original patch; each part is ≤ 50 lines.

**Cost.** ~140 lines + tests. One day.

**Risk.** Splitting a patch can produce an intermediate state that does not compile. Mitigation: split on blank-line boundaries and refuse to split a hunk that is not independently valid — a patch that cannot be split is reported as `unsplittable`, not silently mangled.

---

Continues in `docs/INVENTIONS_BATCH6_PART2.md` (groups D and E, entries 16–25, plus the build order).

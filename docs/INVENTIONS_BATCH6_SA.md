# Twenty-five inventions — Teamz, batch 6 (Software Architect)

Date: 2026-12-07. Author: **Software Architect**. Branch: `inventions-batch6`. PR: #78.

Twenty-five inventions, each a **pure, DOM-free module in `src/lib/` with its own
test file**, each closing a gap that is visible in the code today.

> **Read this first.** The Principal Architect published his own batch 6 as
> `docs/INVENTIONS_BATCH6.md` + `docs/INVENTIONS_BATCH6_PART2.md` on `main`
> (commit `0ae4a9f`). This is a *different* batch, by a different author. The
> overlap check below is the most important part of this document.

---

## Overlap check against the Principal Architect's batch 6

I read all 25 of his entries and compared them to mine. Three were close enough
to be worth naming, and I renamed two of my modules so that a diff cannot be
mistaken for his work.

| His entry | My module | Same thing? | Why not |
|---|---|---|---|
| `stageBudget` — a per-stage **wall clock** (8/15/20 min), aborts the run | `stageSpendCap` — a per-stage **token/unit ceiling**, settles actual spend | **No** | His bounds *time*; mine bounds *money*. A stage can finish in 2 minutes and still burn the day's tokens. Different unit, different failure, different remedy. |
| `tokenAttribution` — tokens attributed **per stage** within a job | `jobSpendRollup` — usage rolled up **per job**, naming the top stage | **No** | His splits one job by stage; mine ranks jobs against each other so "which job ate the fleet budget" is answerable. His output is an input to mine. |
| `slotLedger` — records which due jobs were **deferred** and for how long | `dispatchSlots` — **allocates** free slots across agents with a per-agent cap | **No** | His records the outcome; mine decides the allocation. He answers "who was left out"; I answer "who gets the slot". |

Everything else in his batch 6 (`cycleClock`, `dispatchJitter`, `tickLock`,
`approvalFingerprint`, `denialLedger`, `gateMessagePin`, `quotaReservation`,
`highStakesEscalation`, `patchDigestChain`, `pushPreflight`, `resyncPlan`,
`blockedPathGuard`, `patchSizeBudget`, `costToDateLedger`, `livenessSla`,
`eventLogRotation`, `tickTrace`, `briefLint`, `mentionBudget`,
`skillMatchExplain`, `promptParity`, `refusalShape`) has **no counterpart here**.

Also not re-implemented: his batch 1 (`command-risk`, `gate-ledger`,
`dispatch-lease`, `failover-ledger`, `pr-stack`), his batch 2
(`runnerLiveness`, `job-dependency-graph-unblocker`), my own batch 5
(`approvalReaskCap`, `budgetGate`, `jobIntake`, `failureTaxonomy`,
`reviewerQuota`), and the Backend Architect's `patch-gate` / `stage-gate` /
`patchStaging`.

**The rule I held to.** An invention is only worth keeping if it is *new* and
*true* — so every one names the exact file and function of the gap it closes,
and every one is a decision function the runner can call, not a report.

---

## The 25 modules

| # | Module | The gap it closes | Tests |
|---|---|---|---|
| 1 | `stageSpendCap` | `metering.ts` bounds agent/fleet per day; nothing bounds a *single stage*, so one runaway stage starves every later stage with no record of which one ate it. | 11 |
| 2 | `retryBackoff` | `jobs.ts` `isJobDue` re-dispatches a failed stage on the very next tick — a rate-limiting provider is hammered at tick rate. | 9 |
| 3 | `agentCooldown` | `retryBackoff` spaces one job+stage; nothing notices that a *dead agent* is the common factor across all its jobs. | 8 |
| 4 | `contextBudget` | `buildStagePrompt` slices each block at 1500 chars but caps no **total**; the provider's limit is discovered by the request failing. | 9 |
| 5 | `promptInjectionGuard` | Upstream stage output is pasted verbatim into the next prompt — a forged `[runner context: …]` line reads as the runner's own words. | 10 |
| 6 | `approvalDelegation` | `governance.ts` makes the Reviewer the sole approver with no answer for the Reviewer being unreachable; the job parks forever. | 11 |
| 7 | `jobPriority` | `pickJobsToStart` orders due jobs by array position, not by a stated policy — and the order decides what happens when the budget is short. | 9 |
| 8 | `outputContract` | `expectedOutput` is required prose that nothing ever checks; a stage expecting "failing tests with file and line" passes with "done!". | 18 |
| 9 | `stateDrift` | `runner-lib.ts` keeps state in memory and on disk; nothing compares them, so a failed write silently rewinds jobs on restart. | 11 |
| 10 | `stageSkipGuard` | `completeStageRun` advances on `ok`; a design stage answering `NO-CHANGE` has designed nothing and the failure surfaces three stages later. | 8 |
| 11 | `commandAllowlistAudit` | `isCommandAllowed` is exact-match, so authors widen `['npm','test']` to `['npm']` — which also permits `npm publish`. | 10 |
| 12 | `handoffRecord` | No single record says, for one job, built / reviewed by whom / pushed; reconstructing it means joining three logs by timestamp. | 9 |
| 13 | `providerFailover` | `runner-lib.ts` dispatches to whatever `endpointUrl` the agent carries; on 402/429 the stage retries the same provider. | 9 |
| 14 | `approvalScope` | `governance.ts` keys approval on job+stage, so one approval covers a release *and* the ad spend its `reason` never mentioned. | 9 |
| 15 | `jobHealth` | A job can be `active`, enabled and never due — a cron that never matches — and nothing reports it. | 12 |
| 16 | `approvalQueue` | `pendingApprovals` is FIFO by accident; a trivial publish is answered before a release that has blocked a job for two days. | 9 |
| 17 | `runEvidence` | A run marked `ok` with empty output is accepted; for a command stage empty stdout is a legitimate success, so the two are indistinguishable. | 7 |
| 18 | `stageHandoff` | `buildStagePrompt` pastes a 1500-char *slice* of the previous output — usually the preamble — and calls it context. | 9 |
| 19 | `dispatchSlots` | `pickJobsToStart` fills free slots in order; one fast agent can own every slot while a slow one never gets a turn. | 9 |
| 20 | `jobSpendRollup` | `usageLedger.ts` records per agent per day; when the fleet budget is exceeded, "which job ate it" cannot be answered. | 11 |
| 21 | `approvalExpiry` | `runner-rhythm.ts` expires every approval at one 12 h TTL, though a routine publish and a spend are not the same risk. | 8 |
| 22 | `stageDependency` | `createJob` validates that `contextStages` names an earlier stage, not that the earlier stage produces what the later one needs. | 7 |
| 23 | `reviewerLoad` | `reviewerQuota.ts` answers "may the Reviewer take one more now?", not "will the queue drain or grow?". | 8 |
| 24 | `jobNaming` | `createJob` requires a non-empty name and nothing else; two "Ship the release" rows are indistinguishable to a human. | 9 |
| 25 | `telemetrySampling` | `runner-telemetry.ts` writes an event per rule and per dispatch; nothing samples it and nothing marks a sampled log as sampled. | 9 |

**Total: 25 modules, 25 test files, 239 tests.**

---

## Two bugs my own tests caught

Worth recording, because they are the reason the tests exist rather than the
reason to trust the code.

1. **`stageSpendCap`** — I first declared `boundBy: 'per-stage' |
   'share-of-remaining' | 'remaining' | 'exhausted'`. The test *never allows more
   than what is left* failed, and it was right: the share is always ≤ remaining,
   so `'remaining'` was unreachable. I removed the branch rather than keep a
   variant the code can never produce.
2. **`dispatchSlots`** — my first second pass ignored the per-agent cap, so one
   agent took all five slots: exactly the failure the module exists to prevent.
   The test failed with `expected 5 to be 2`. I fixed the code, not the test.

---

## Verification (re-run on this branch)

- `npx tsc --noEmit` — clean, exit 0.
- The 25 new test files — **25 files / 239 tests, all passing**.
- Full suite — **104 files / 1801 tests passing**, exit 0.

The full suite needs `--poolOptions.forks.singleFork --no-file-parallelism` in
this sandbox: the default parallel run is OOM-killed by the 2 GB limit, not by a
test failure. Vitest also reports **1 error** from `node_modules/undici` (a
Node-version mismatch in the shared dependency tree). It is not from any test
file and does not fail the run — but it is an error, so it is stated here rather
than rounded away.

---

## What is not done, so it is not mistaken for done

- **Nothing is wired into the runner.** Every module is a pure decision
  function; the call sites are a separate change that touches the live loop,
  which `docs/PUSH_PATH.md` routes through the Reviewer.
- **Nothing is deployed.**
- **No module replaces an existing implementation.** `reviewerLoad` complements
  `reviewerQuota`; `providerFailover` complements `failover-ledger`; neither
  edits the file it describes.
- **The tests are unit tests.** They prove each decision function behaves as
  specified. They do not prove the fleet behaves better, because nothing calls
  these functions yet.

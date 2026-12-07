# Inventions — Batch 5 (five new, built and tested)

Date: 2026-12-06. Author: Software Architect.

> **Part of the register.** The definitive list of every invention, its source
doc, what it does and the build order is [`INVENTIONS.md`](INVENTIONS.md).
This file is the primary source for Batch 5; the register is the map over it.

Five inventions, each a **pure, DOM-free module in `src/lib/` with its own test
file**, each closing a gap that is visible in the code today. None of them
duplicates a Batch 1–4 invention or an existing module.

The rule I held to: an invention is only worth keeping if it is *new* and
*true* — so every one of these names the exact file and line of the gap it
closes, and every one is a decision function the runner can call, not a report.

---

## 1. `approvalReaskCap` — the brake on the approval TTL loop

**Gap.** `scripts/runner-rhythm.ts` expires an approval unused past
`APPROVAL_TTL_MS` (12 h). `lib/governance.ts` then treats it as neither live
nor pending, so the stage asks the Reviewer again. Correct for one expiry;
a **livelock** for a stage nobody answers: expire → re-ask → expire → re-ask,
forever, each cycle spending a Reviewer judgment out of the 5/hour quota that
is the loop's scarcest resource.

**Invention.** `canReask(approvals, jobId, stage, nowMs)` counts the expiries
of that job + stage inside a rolling 24 h window and refuses past
`REASK.maxReasks` (2), returning `nextEligibleAt` — the exact moment a slot
frees — so the caller parks the job with a real date and escalates to Dreamz
instead of retrying blind.

**Why this shape.** Teamily.md already states the analogous rule for the
implement stage: *"if it still stages no patch, it goes all the way back to
Dreamz — no second retry, no loop."* This applies the same shape to approvals.

**Tests.** 8 — window filtering, oldest-first ordering, first ask free, cap
refusal with the correct `nextEligibleAt`, slot freeing, custom cap/window,
nonsense-cap rejection.

---

## 2. `budgetGate` — a limit that actually blocks

**Gap.** `lib/metering.ts` can *evaluate* budgets (`evaluateBudgets`) and label
them ok / near / over / unknown — but **nothing on the dispatch path consumes
that answer**. An agent over its approved limit is still dispatched; the
overage shows up afterwards in the health view. A limit that never blocks
anything is a report, not a limit.

**Invention.** `gateDispatch({ agentId, budgets, ledger, rate, nowMs })`
returns `{ allowed, state, budgetId, used, limit, fraction, reason }`. The
tightest applicable **approved** budget decides; `over` blocks, `near` allows
with a warning, a proposal never binds.

**Honesty rule carried over.** A dollar budget with no cost rate is `unknown`
— never zero, never "fine". It does not block (blocking on a missing price
list would stop the fleet for a bookkeeping gap) but it is reported as unknown
so the caller surfaces it.

**Tests.** 12 — no-limit, proposal never binds, ok/near/over, week window
across seven days, fleet scope, unknown-without-rate, dollars-with-rate,
tightest-wins, other-agent isolation, `agentPeriodUsage`.

---

## 3. `jobIntake` — one job per real need

**Gap.** Teamily.md records the failure shape: the retired Orchestrator's
15-minute cron posted **97 identical gate messages** into the Build Room before
the call was removed. The same shape is still open on the *creation* side —
nothing stops two agents (or one agent on two ticks) from filing the same job
twice. A duplicate job is not a harmless row: it doubles Reviewer load,
dispatch slots and budget burn for one unit of work. Dedupe today exists only
for stuck-job dreams (`loop-driver` fingerprints by last error).

**Invention.** `jobFingerprint` = normalised name + channel + stage chain
(stage:owner, in order). `checkIntake` refuses an identical job created inside
a 24 h window and returns a pointer to the existing one.

**Deliberate exclusion.** The prompt text is *not* in the fingerprint — two
jobs doing the same stages with the same owners in the same channel are the
same job however the prompt was worded. An old finished job of the same shape
does not block new work.

**Tests.** 9 — normalisation, stability across wording, chain/owner/channel
sensitivity, new job allowed, duplicate refused with pointer, window expiry,
newest match wins, custom window.

---

## 4. `failureTaxonomy` — the retry-or-Dreamz rule, as code

**Gap.** `lib/jobs.ts` carries exactly **two** machine-readable failure reasons
(`dispatch-timeout`, `orphaned`), both from lifecycle rules. Everything else a
run can do wrong — empty reply, gate refusal, missing staged patch, blocked
approval — is only prose in `blockedReason` or the output, so "retry it, or
send it to Dreamz?" is decided by reading English. Teamily.md states that
decision as a rule; a rule that lives only in prose is a rule the runner cannot
enforce.

**Invention.** `classifyFailure(evidence)` → `{ code, retryable, route,
reason }` over seven codes. Order is deliberate: a lifecycle reason outranks
everything, then a blocked stage, then the stage's own deliverable rule, then
the generic empty-reply case.

**The rule it encodes.** No staged patch on implement/upgrade → **one**
send-back (`priorSendBacks: 0`); a second → `route: 'dreamz'`, no second retry.
An approval block routes to the Reviewer, never a retry.

**Tests.** 11 — both lifecycle reasons, precedence over prose, approval →
Reviewer, other blocks → Dreamz, first vs second missing patch, upgrade parity,
staged patch suppresses the rule, empty/`NO-CHANGE`/`n/a` outputs, substantive
output → Dreamz.

---

## 5. `reviewerQuota` — the 5/hour meter, extracted and testable

**Gap.** Teamily.md fixes the rule: *"the judgment quota is 5 per reviewer per
rolling hour … At the cap the item waits and retries on a later tick; never
auto-approved, never routed elsewhere."* It is implemented **inside
`scripts/runner-lib.ts`** — a 213 KB module that also holds dispatch,
governance and the tick. The meter therefore cannot be tested on its own, and
the UI cannot ask it a question without importing the whole runner.

**Invention.** `quotaState(records, reviewerId, nowMs)` → `{ used, cap,
remaining, allowed, nextSlotAt, reason }`, plus `fleetQuota` for the
fleet-health panel. One implementation the in-tab runner, the jnet1 service and
the UI can share instead of three copies that drift.

**Tests.** 9 — window filtering, count parity, under-cap, cap refusal with the
correct `nextSlotAt`, slot freeing, per-reviewer isolation, custom cap,
nonsense-cap rejection, fleet view.

---

## Verification

Run on a fresh clone of `main` at `3d6a608`:

```
npx tsc --noEmit                     → clean
npx vitest run <the 5 new files>     → 5 files, 49 tests passed
npx vitest run (full suite)          → 77 files, 1539 tests passed
```

The full suite needs `--poolOptions.forks.singleFork --no-file-parallelism` in
this 2 GB sandbox; the default parallel run is OOM-killed by the environment,
not by a test failure.

## What is NOT done

- **Nothing is wired into the runner.** These are the decision functions; the
  call sites (`scripts/runner-tick.ts`, `scripts/runner-lib.ts`,
  `scripts/runner-rhythm.ts`) are a separate, reviewable change. Wiring them
  here would have made this PR a behaviour change to the live loop, which
  `docs/PUSH_PATH.md` says goes through the Reviewer.
- **Nothing is deployed.** No jnet1 access from the sandbox.
- **`reviewerQuota` does not yet replace** the copy in `runner-lib.ts`; that
  swap is the follow-up, and it should be done with the existing quota tests
  pointed at the new module so the two cannot drift.

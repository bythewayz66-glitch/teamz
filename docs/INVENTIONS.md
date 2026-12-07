# Inventions — the definitive register

**This is the index.** Every invention Dreamz has produced that is recoverable from
git, with its source doc, what it does, and the order to build it in. The
per-batch docs are the primary sources; this file is the map over them.

- **Audited:** 2026-12-06, against `main` of `bythewayz66-glitch/teamz`
  (`0ae4a9fdccf788decb8e5d3dd38c0853b040c03a`) and `bythewayz66-glitch/mem20`
  (`8eaa595285c5cd8bc030d7149d4e79f0fc78975f`).
- **Scope:** `teamz/docs/INVENTIONS_*.md`, `teamz/src/lib/`, `teamz/scripts/`,
  `mem20/mem20dreamz/`, `mem20/roadmaps/`, `mem20/mem20studioz/`.
- **Status legend:** `LIVE` = merged, deployed and verified through the real path.
  `BUILT` = module + tests on `main`, not wired into the runner. `QUEUED` = named
  in the queue, no code. `PROPOSED` = design only, absent from `main`.
  `ARTIFACT` = a dream/roadmap target, not a ticket.

There is **no root `Dreamz/` folder** in either repo. The Dreamz material is
`mem20/mem20dreamz/` (the engine), `teamz/docs/DREAM*.md` (the schedule and the
build team) and `teamz/scripts/dream-bridge/` (the hand-off into Teamz).

---

## 0. Batches 1–4 — the first twenty-four

Source: [`INVENTIONS_BATCH1-4.md`](INVENTIONS_BATCH1-4.md). Reconstructed from
`Teamily.md`'s queue section (the runtime lineage store is not in git) and
re-checked against the tree. Four dreams, six inventions each, queued
newest-first on 2026-12-04.

| Batch | Dream | Inventions | Status |
|---|---|---|---|
| 1 | `dream-20261204-035002-cfff01` | `orphan-runner-detector`, `stage-failure-state-capturer`, `retry-circuit-breaker`, `runner-heartbeat-sweeper`, `job-lifecycle-timeout-primitive`, `runner-gone-event-hook` | 3 LIVE, 3 BUILT |
| 2 | `dream-20261204-034502-690f35` | `job-dependency-graph-unblocker`, `timeline-render-test-harness`, `stuck-job-escalation-runtime`, `mem20-job-autopsy`, `mem20-dependency-graph-validator`, `mem20-job-progress-instrumentation` | 1 BUILT, 5 QUEUED |
| 3 | `dream-20261204-034501-869c5a` | `runner-orphan-detector-and-reaper`, `stage-failure-circuit-breaker`, `surface-diff-primitive-validator`, `runner-zombie-detector`, `stage-design-primitive-inspector`, `surface-diff-accelerator-probe` | 6 QUEUED |
| 4 | `dream-20261204-034001-0fc861` | `job-execution-calltree-tracer`, `test-parity-drift-spec-validator`, `dreamwork-job-state-interrogator`, `job-obstacle-autopsy`, `runtime-environment-snapshot-diff`, `dependency-graph-live-validity-probe` | 6 QUEUED |

Per-invention detail (what it does, where the code lives, the PR/branch) is in
[`INVENTIONS_BATCH1-4.md`](INVENTIONS_BATCH1-4.md).

---

## 1. Built — Batch 5

Source: [`INVENTIONS_BATCH5.md`](INVENTIONS_BATCH5.md) (Software Architect, 2026-12-06).
All five are pure, DOM-free modules in `src/lib/` with their own test file.

| # | Invention | What it does | File | Tests |
|---|---|---|---|---|
| 1 | `failureTaxonomy` | `classifyFailure(evidence)` → `{code, retryable, route, reason}` over 7 codes. Turns "retry it or send it to Dreamz?" from prose into a decision the runner can enforce. No staged patch on implement/upgrade → one send-back; a second → `route: 'dreamz'`. | `src/lib/failureTaxonomy.ts` | 11 |
| 2 | `reviewerQuota` | `quotaState(records, reviewerId, nowMs)` → `{used, cap, remaining, allowed, nextSlotAt}`. The 5-judgments-per-reviewer-per-rolling-hour rule as a testable meter, plus `fleetQuota` for the health panel. | `src/lib/reviewerQuota.ts` | 9 |
| 3 | `approvalReaskCap` | `canReask(approvals, jobId, stage, nowMs)` counts expiries in a rolling 24 h window and refuses past 2, returning `nextEligibleAt`. Brakes the expire → re-ask → expire livelock. | `src/lib/approvalReaskCap.ts` | 8 |
| 4 | `budgetGate` | `gateDispatch({agentId, budgets, ledger, rate, nowMs})` → `{allowed, state, budgetId, used, limit, fraction, reason}`. A budget limit that actually **blocks** a dispatch; the tightest approved budget decides; a proposal never binds; dollars with no rate is `unknown`, never zero. | `src/lib/budgetGate.ts` | 12 |
| 5 | `jobIntake` | `jobFingerprint` = normalised name + channel + stage chain; `checkIntake` refuses an identical job inside 24 h and points at the existing one. One job per real need. | `src/lib/jobIntake.ts` | 9 |

**Verified on `main`:** all five `.ts` and all five `.test.ts` files exist; test
counts above are `it(`/`test(` counts in each file (49 total, matching the doc).

**Wired 2026-12-06** (step 0 of the build order, below). All five now have real
call sites in the tick wrapper `scripts/runner-tick.ts` — the module whose stated
job is to apply the rhythm rules around `processDue` without editing it:

| Invention | Call site | What it now does in the loop |
|---|---|---|
| `failureTaxonomy` | `runner-tick.ts` post-tick sweep | Every run this tick newly failed gets a `code`/`retryable`/`route` verdict, emitted as `failure_classified` telemetry. |
| `reviewerQuota` | `runner-tick.ts` pre-tick | A reviewer whose 5/hour quota is spent emits `reviewer_quota` with the exact `nextSlotAt`, instead of the tick asking again and burning the dispatch. |
| `approvalReaskCap` | `runner-tick.ts` re-ask path | Past the cap the job is **not** resumed; it stays parked and emits `approval_reask_capped` with `nextEligibleAt`. |
| `budgetGate` | `runner-tick.ts` `dispatchPrompt` wrapper | Consulted before the dispatch reaches the endpoint; a refusal throws, which the tick records as a failed run. Injected via `TickDeps.budgetGate`; absent ⇒ nothing blocked. |
| `jobIntake` | `runner-tick.ts` pre-tick | A job duplicating an earlier one inside the window emits `job_intake_duplicate`. Reports only — it does not pause work a human created. |

**Verified:** `tsc --noEmit` clean; full suite **1562 tests / 79 files passing**
(was 1539 before this pass). The `budgetGate` input files are read by the live
runner only; every other caller omits the dep, so an unconfigured host behaves
exactly as before.

---

## 2. Proposed — the 2026-12-06 five

Source: [`INVENTIONS_2026-12-06.md`](INVENTIONS_2026-12-06.md) (Principal Architect,
2026-12-06). Design only — **all five are absent from `main`** (checked by `ls`).

| # | Invention | What it does | Would land in |
|---|---|---|---|
| 6 | `command-risk` | Preflight on the *plan* before dispatch: `classifyCommand` / `classifyPlan` refuse `git fetch\|clone\|checkout\|pull\|log\|status\|diff` against a remote ref, plus the copy-the-repo workarounds, and return the `gh api` equivalent as a suggestion. Makes `GITHUB_API_ONLY.md` executable instead of advisory. | `src/lib/command-risk.ts` |
| 7 | `gate-ledger` | Two parts: wire the implement gate into the runner, and append one JSONL line per gate decision so the implement wall is measurable. `summariseGateLedger(lines)` → `{attempts, passes, failsByReason, wallRate, medianAttemptsToPass}`. `wallRate` is the number that says whether the fleet produces changes or prose. | `src/lib/gate-ledger.ts` |
| 8 | `dispatch-lease` | A monotonic fencing token per `(jobId, stage)`. `stage_patch` presents the token; a write whose token is not the current fence is refused `stale_dispatch`. Stops a timed-out dispatch from applying a patch twice. | `src/lib/dispatch-lease.ts` |
| 9 | `failover-ledger` | `RescueEvent` log emitted by the router at the moment of failover, joined into metering so tokens are attributed to the provider that **actually served**, with a separate "rescued" count. Today the concentration view reports the configured route. | `src/lib/failover-ledger.ts` |
| 10 | `pr-stack` | Read-only resolver over the GitHub API: read each open PR's `base.ref`/`head.ref`, topo-sort the stack, flag cycles and dead bases, exit non-zero. A CI merge-order gate. | `scripts/pr-stack.mjs` |

### Correction to #7's premise (verified this pass)

The doc says `src/lib/patch-gate.ts` "is written and has 12 passing tests, but
nothing calls it". The second half is true of `patch-gate.ts` specifically — but
**the implement gate is already wired**, through a different module:

- `src/lib/patchStaging.ts` (387 lines) exports `verifyStagedPatch` and
  `evaluateImplementGate`.
- `scripts/runner.ts:48` imports both; `scripts/runner.ts:676` calls
  `installImplementGate()`, which installs the gate process-wide via
  `setDefaultImplementGate` (`src/lib/jobs.ts`).
- `src/lib/patch-gate.ts` (143 lines) is imported by **nothing** except its own
  test. It is a duplicate of the `patchStaging` surface.

So the remaining work in #7 is the **ledger**, not the wiring — and the wiring
that exists should be documented as `patchStaging`, not `patch-gate`. `docs/PATCH_GATE.md`
still says "Runner hook (NOT YET APPLIED)" and still points at `patch-gate.ts`;
that doc is stale on both counts.

---

## 3. Roadmap / dream artifacts (mem20)

| # | Invention | What it is | Source |
|---|---|---|---|
| 11 | **Braid — "one consciousness, three manifestations"** | Dream artifact from mem20's own engine, 2026-09-08, 3 iterations. Three front doors (Lumen/witness, Axiom/architect, Echo/resonator) over one core: one identity, one append-only Merkle-DAG ledger (BLAKE3), one capability policy engine, one memory layer with three read views. A target state, not a ticket. | `mem20/roadmaps/braid-final-dream.md` |
| 12 | **Protocol Invention Studio** | "Design and simulate new lightweight protocols for agents, devices, and components." Breakthrough: FreeStack can create standards rather than only consume them. Phase 1 core (1.1 domain model/state plane → 1.2 execution runtime) → Phase 2 (2.1 decision & learning → 2.2 interaction surface) → Phase 3 (3.1 offline/edge/cloud mesh → …). | `mem20/mem20studioz/mem20studioz/studios/mem20protocolinventionstudioz/roadmap.json` (global_id 109) |

---

## 4. Runtime register — not in git

| # | What | Where | Count |
|---|---|---|---|
| 13 | **Dreamz's own dream-generated inventions** | `mem20/mem20dreamz/mem20dreamz/lineage.py`, `class Inventions` (`name`, `description`, `smallest_real_version`, `source_iteration`), fed by `engine.py` | **243** inventions across **502** dreams as of 2026-12-04 (`mem20/DIARY.md:2291-2292`) |

These live in the runtime lineage register on jnet1
(`/opt/mem20/store/dreams/<dream_id>/lineage.json`, `inventions.entries[]`), **not
in git**. They are countable, not enumerable from the repo — do not claim a list
of them without reading the store.

*Caveat on the number:* `mem20dreamz/README.md:61-62` records a different, earlier
measurement — "442 random-seed dreams produced 0 inventions; all 9 inventions came
from Jesse's two hand-seeded dreams". That is a finding about *which seeds* produce
inventions, not a competing total. The 243 is the DIARY total at 2026-12-04.

---

## 5. Build order

**Step 0 — done 2026-12-06:** Batch 5 is wired into `scripts/runner-tick.ts`
(see §1). Five decision functions with no call sites changed no behaviour; they
now have call sites and the suite proves it.

**Step 1 — already built (Batch 5), in dependency order.** The order is not the
doc's numbering; it is the order the modules depend on each other:

1. `failureTaxonomy` — routing first: everything downstream needs to know
   retry vs Dreamz.
2. `reviewerQuota` — the meter the cap and the gate both read.
3. `approvalReaskCap` — the cap that reads the quota's records.
4. `budgetGate` — the gate on the dispatch path.
5. `jobIntake` — dedupe in front of dispatch.

**Step 2 — the 2026-12-06 five, in the doc's own value-per-hour order:**

6. `command-risk` — removes the failure that kills the most jobs.
7. `gate-ledger` — makes the remaining failures countable. The doc says build
   #6 and #7 first, in one branch. (Per the correction above: the wiring half is
   already done via `patchStaging`; build the ledger.)
8. `dispatch-lease`
9. `failover-ledger`
10. `pr-stack`

**Step 3 — roadmap / dream artifacts:**

11. Braid final dream → 12. Protocol Invention Studio Phase 1 → 2 → 3.

**Step 0, before any of it:** wire Batch 5 into the runner. Five decision
functions with no call sites change no behaviour. **Done 2026-12-06** — see §1.

---

## 6. Dreamz components — infrastructure that produces inventions

Not numbered inventions; the machinery around them.

| Component | What it is | Where |
|---|---|---|
| **Dream engine 4.0** | 8-model panel, one model per member, `assert_roster_valid()` raises on duplicates. Roles: systems_inventor / skeptic / product / architect / researcher / implementer / critic / synthesizer. Iteration must improve, never condense. | `mem20/mem20dreamz/` (`engine.py`, `panel.py`, `lineage.py`, `promote.py`) |
| **Invention register** | `class Inventions` — first-class entries, deduped by name. | `mem20/mem20dreamz/mem20dreamz/lineage.py` |
| **Dream schedule (Phase 2)** | Scheduled self-review that reports; a Dream never edits the agent, a change is a proposal. | `teamz/docs/DREAM.md` |
| **Dreamworks** | The team that builds inventions into works. Build Room `conv-build-room`; Designer `agent-backend-architect` → Tester `agent-test-automation-engineer` → Implementer `agent-minimal-change-engineer` → Pusher `agent-atlas` (gated) → Documenter `agent-technical-writer`. | `teamz/docs/DREAMWORKS.md` |
| **dream-bridge** | Writes a `ProductJob` into `state.json` so an invention becomes a Dreamworks job; plus approval → live. | `teamz/scripts/dream-bridge/` (`dream_bridge.py`, `deploy_on_approval.py`) |

---

## 7. Gaps

- **No root `Dreamz/` folder** in either repo.
- **Batches 1–4 are documented but not enumerated in git.**
  [`INVENTIONS_BATCH1-4.md`](INVENTIONS_BATCH1-4.md) reconstructs all 24 from
  `Teamily.md`'s queue section; the runtime lineage store itself is still not in
  git, so the *descriptions* of the 17 QUEUED inventions are not recoverable —
  only their names and source dreams are.
- **The 243 runtime inventions are not enumerated in git** — runtime lineage
  register only.
- **Batch 5 is now wired** (2026-12-06) into `scripts/runner-tick.ts`; it is not
yet deployed to jnet1, so the wiring is proven by the test suite, not by a live
tick.
- **`docs/PATCH_GATE.md` is stale** — it says the runner hook is "NOT YET APPLIED"
  and points at `src/lib/patch-gate.ts`, while the live gate is
  `src/lib/patchStaging.ts` wired at `scripts/runner.ts:676`.
- **`loop/inventions-batch5`** is the only branch carrying INVENTIONS files; the
  Batch 5 modules themselves are on `main`.

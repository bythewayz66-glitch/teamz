# Inventions — Batches 1–4 (the first twenty-four)

Date: 2026-12-06. Reconstructed by the documentation guard.

> **Part of the register.** The definitive list of every invention, its source
> doc, what it does and the build order is [`INVENTIONS.md`](INVENTIONS.md).
> This file is the primary source for Batches 1–4; the register is the map over it.

## How this file was reconstructed — read this first

**The runtime lineage store is not in git.** Dreamz's inventions live on jnet1 at
`/opt/mem20/store/dreams/<dream_id>/lineage.json` (`inventions.entries[]`), written
by `mem20dreamz/lineage.py` `class Inventions`. Nothing in either repo enumerates
them, so this page is **reconstructed from two committed sources**:

1. **`Teamily.md`** — the queue section ("Queue state: which are live, which are
   pending") names every Batch 1–4 invention, its source dream id, and its status
   as of Dec 4–5 2026. That is the authoritative list below.
2. **The repo itself** — each status was re-checked against the tree at
   `main` (`0ae4a9f` teamz / `8eaa595` mem20) on 2026-12-06. Where a module or
   doc exists, the path is given; where nothing exists, the row says `QUEUED`.

**What is NOT claimed here.** No invention's *description* is invented. Where
`Teamily.md` gives only a name and a dream id, the row says so and does not
guess what the invention does. The four batches were queued newest-first, six at
a time, from four dreams on 2026-12-04.

**Status legend**

| Status | Meaning |
|---|---|
| `LIVE` | merged, deployed to jnet1, and verified through the real path (MCP `tools/list` + `tools/call`) — per `Teamily.md`'s own proof rule |
| `BUILT` | code + tests on `main`; not deployed, or not wired into the runner |
| `QUEUED` | named in the queue, no code in either repo |

---

## Batch 1 — `dream-20261204-035002-cfff01`

The newest dream with committed inventions at assessment time (03:50 MST,
2026-12-04). Six inventions. Three went live before the campaign handed over to
Teamz; three were built and pushed but not deployed.

| # | Invention | What it does | Status | Where it lives |
|---|---|---|---|---|
| 1 | `orphan-runner-detector` | Watchdog for dispatched Teamz runs whose runner is gone. A dispatched run is orphaned only when the runner itself has gone silent (freshest state write), not merely because the run is old — 70+ dispatched runs were live at once on a healthy runner. | **LIVE** (Dec 4 07:34 MST) | `mem20/mcp/tools/orphan_runner_detector_tools.py`; MCP tool `check-orphans`. PRs #512 (invention + wiring) + #513 (dispatch fix). |
| 2 | `stage-failure-state-capturer` | Wraps one stage command; on a non-zero exit it captures the immediate context (environment, process list, resource usage, the matching runner-state entry), tags it with job + stage id, stores JSON under `.snapshots`, and re-exits with the stage's own code so a retry sees the same failure. | **LIVE** (Dec 4 08:24 MST) | `teamz/server/teamz_server/stage_failure.py` (+ tests + `docs/group-rooms.md`). PR #514; moved native Dec 17 2026 (inline merge Item 1). |
| 3 | `retry-circuit-breaker` | Records stage failures, answers whether a retry is allowed, exposes breaker state, and resets a tripped breaker — through the MCP surface. | **LIVE** (Dec 4 08:34 MST) | `mem20/mem20retrycircuitbreakerz/` (6 MCP tools) + `mem20/mcp/tools/mem20retrycircuitbreakerz_tools.py`. PR #515. Live surface went 560 → 566 tools. |
| 4 | `runner-heartbeat-sweeper` | Out-of-band sweeper that fails dispatched runs left behind when the runner process itself is dead (so no tick and no boot reaper fires). Deliberately does not park the job or send it to Dreamz — that is the live runner's next-tick decision. | **BUILT**, not live | `mem20/mem20ops/src/mem20ops/runner_sweeper.py` (+ `mem20ops/systemd` timer). Branch `build/runner-heartbeat-sweeper`, commit `f639b7d`. |
| 5 | `job-lifecycle-timeout-primitive` | A dispatched-phase timeout at the job's own budget (default 30 min, per-job override clamped to 1 min–2 h), failing overdue runs with `failureReason: 'dispatch-timeout'` so the cause is provable from state. Composes with, rather than replaces, the 2 h orphan reaper. | **BUILT + wired into Teamz** | `teamz/server/teamz_server/job_lifecycle.py`; runner side `teamz/scripts/job-lifecycle.ts`, wired in `scripts/runner-tick.ts`. Moved native Dec 17 2026 (inline merge Item 1). Doc: [`job-lifecycle-timeout.md`](job-lifecycle-timeout.md). Branch `build/job-lifecycle-timeout-primitive`, commit `b4280ed`. |
| 6 | `runner-gone-event-hook` | Emits `runner_gone` when a runner dies and `runner_back` when it returns, so a dead runner and a quiet one stop looking identical in the event log. Registry + PID/heartbeat watcher; Teamz side adds the probe mode and the fleet-health read view. | **BUILT + wired into Teamz** | `mem20/mem20-orchestration/mem20_orchestration/runner_events.py`; Teamz side `scripts/runner-gone.ts`, `src/lib/runnerLiveness.ts`, `deploy/teamz-runner-gone-probe.{service,timer}`. Doc: [`RUNNER_GONE.md`](RUNNER_GONE.md) + [`RUNBOOK_JNET1_RUNNER_GONE.md`](RUNBOOK_JNET1_RUNNER_GONE.md). Branch `build/runner-gone-event-hook`, commit `c26883e`. |

**Handover note (from `Teamily.md`).** After invention #3 went live, the
standing authorization passed to Teamz and the campaign stopped. #4–#6 were
built and pushed but not deployed at handover.

---

## Batch 2 — `dream-20261204-034502-690f35`

Six inventions. One has been built since the queue was written; the other five
are still queued.

| # | Invention | What it does | Status | Where it lives |
|---|---|---|---|---|
| 7 | `job-dependency-graph-unblocker` | Names, per stuck job, the *specific* blocker (approval_ready / paused / dispatch_overdue / approval_pending / approval_denied / failed / dependency_open / dependency_missing) and which jobs can move with no new work. Pure, read-only analysis — not an actor. | **BUILT**, not wired into the tick | `teamz/scripts/job-dependency-graph-unblocker.ts` (+ 22 tests). Doc: [`JOB_DEPENDENCY_GRAPH_UNBLOCKER.md`](JOB_DEPENDENCY_GRAPH_UNBLOCKER.md). |
| 8 | `timeline-render-test-harness` | Named in the queue; no code in either repo. | **QUEUED** | — |
| 9 | `stuck-job-escalation-runtime` | Named in the queue; no code in either repo. | **QUEUED** | — |
| 10 | `mem20-job-autopsy` | Named in the queue; no code in either repo. | **QUEUED** | — |
| 11 | `mem20-dependency-graph-validator` | Named in the queue; no code in either repo. | **QUEUED** | — |
| 12 | `mem20-job-progress-instrumentation` | Named in the queue; no code in either repo. | **QUEUED** | — |

---

## Batch 3 — `dream-20261204-034501-869c5a`

Six inventions, all queued. No code for any of them in either repo.

| # | Invention | Status |
|---|---|---|
| 13 | `runner-orphan-detector-and-reaper` | **QUEUED** |
| 14 | `stage-failure-circuit-breaker` | **QUEUED** |
| 15 | `surface-diff-primitive-validator` | **QUEUED** |
| 16 | `runner-zombie-detector` | **QUEUED** |
| 17 | `stage-design-primitive-inspector` | **QUEUED** |
| 18 | `surface-diff-accelerator-probe` | **QUEUED** |

> **Note on overlap.** #13 and #14 are close in name to Batch 1's
> `orphan-runner-detector` (#1) and `retry-circuit-breaker` (#3). `Teamily.md`
> records the estate rule for this: *"check the estate for what already exists
> (do not re-dream an existing tool; if Dreamz invented a duplicate, keep the
> better option and drop the other)."* Whether #13/#14 are duplicates of the
> Batch 1 pair or distinct slices is **not stated in any committed source** —
> resolve it against the lineage entries before building them.

---

## Batch 4 — `dream-20261204-034001-0fc861`

Six inventions, all queued. No code for any of them in either repo.

| # | Invention | Status |
|---|---|---|
| 19 | `job-execution-calltree-tracer` | **QUEUED** |
| 20 | `test-parity-drift-spec-validator` | **QUEUED** |
| 21 | `dreamwork-job-state-interrogator` | **QUEUED** |
| 22 | `job-obstacle-autopsy` | **QUEUED** |
| 23 | `runtime-environment-snapshot-diff` | **QUEUED** |
| 24 | `dependency-graph-live-validity-probe` | **QUEUED** |

---

## What comes after Batch 4

`Teamily.md` records the queue continuing past Batch 4: *"Then older dreams
descending, plus the 12 no-job inventions from dreams ccaa23 / 953e9b (Dec 4
~02:15–02:20), plus the 20 not-yet-started + 67 in-progress dreamwork jobs."*
Those are not enumerated in any committed source and are not listed here.

The queue total is **all of Dreamz's inventions** — 1,184 as of Dec 5 00:45 MST
per `Teamily.md`, minus the ones built since. Recount before quoting a number.

## Build order

Batches 1–4 were queued **newest-first, six at a time**, then changed to
**one-by-one** (Jesse, Dec 4 ~07:16 MST: *"Ok 1 by 1 start building her
inventions"* + *"Until the queue is down to 0."*). The order is therefore:

1. **Batch 1 in numeric order** — #1 → #6. #1–#3 are live; #4–#6 are built and
   need deploy + live verification.
2. **Batch 2** — #7 is built; #8–#12 queued.
3. **Batch 3** — #13–#18 queued (resolve the #13/#14 overlap first).
4. **Batch 4** — #19–#24 queued.
5. Older dreams descending, then the 12 no-job inventions, then the dreamwork
   job backlog.

**Where this sits in the overall register.** Batches 1–4 are the *first* work;
Batch 5 (built, unwired) and the 2026-12-06 five (proposed) come after in the
register's own build order. See [`INVENTIONS.md`](INVENTIONS.md) §5.

## Verification

- Every `LIVE`/`BUILT` path above was checked to exist in the tree at
  `main` (`0ae4a9f` teamz / `8eaa595` mem20) on 2026-12-06.
- Every `QUEUED` row was checked to have **no** matching file in either repo
  (grep for the slug across `*.ts`, `*.py`, `*.md`, `*.json`).
- The invention names, dream ids and statuses are transcribed from
  `Teamily.md`; nothing was inferred.
- **Not verified:** the live jnet1 state (no access from the sandbox), so the
  `LIVE` statuses are as `Teamily.md` recorded them on Dec 4–5, not re-probed.

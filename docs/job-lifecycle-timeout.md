# Job lifecycle timeout — the dispatch-timeout primitive

**Status:** Accepted
**Invention:** `job-lifecycle-timeout-primitive` (Dreamz, Batch 1 #5)
**Code:** `scripts/job-lifecycle.ts`, wired in `scripts/runner-tick.ts`

## Context

Teamily.md states the rule Teamz is supposed to follow:

> Dispatched runs have a timeout (default 30 min; per-run/job override via
> `dispatch_timeout_seconds` — the job-lifecycle-timeout primitive,
> `server/teamz_server/job_lifecycle.py`); `expire_dispatched_runs` fails overdue
> dispatched runs with `failure_reason: dispatch-timeout`. Runs with no
> dispatch timestamp are left alone, never failed on missing evidence.

The primitive was built in the mem20 repo but never wired into Teamz. Teamz
had only `reapOrphanedRuns` (`scripts/runner-rhythm.ts`), a **2-hour** backstop
whose premise is different: it assumes the *process* died.

That leaves a real gap. A run whose process is alive but whose agent never
answers is not an orphan — it blew its budget. Under the old rule it held its
job for two hours, and because the runner skips any job with a `dispatched`
run, that job could not retry for 90 minutes longer than it should have.

## Decision

Add a separate, pure rule that runs **every tick** at the job's own budget:

- `DEFAULT_DISPATCH_TIMEOUT_MS` = 30 min (the pack's default).
- `ProductJob.dispatchTimeoutMs` is the per-job override
  (`dispatch_timeout_seconds` × 1000). It is **clamped** to
  `[1 min, 2 h]` rather than rejected: a job record is data on disk that a
  human may have hand-edited, and refusing the whole tick because one job has
  `dispatchTimeoutMs: 5` would be a worse failure than running it bounded.
- `expireDispatchedRuns(state, nowMs)` fails each overdue run through
  `completeStageRun`, so the stage does not advance, a gated stage's approval
  is **not** consumed, and the existing retry path picks it up next tick.
- The finished run is stamped `failureReason: 'dispatch-timeout'` — a stable
  machine-readable code, not prose. This directly addresses the pack's
  recorded caveat that "the state file's run records carry no failure-detail
  text, so a per-run cause is not provable from state alone."
- A run with no `startedAt` is **skipped**. Missing evidence is a data
  problem, not a timeout.

The two rules now compose rather than overlap:

| Rule | When | Premise | Age |
|---|---|---|---|
| `expireDispatchedRuns` | every tick | process alive, agent never answered | job budget (30 min default) |
| `reapOrphanedRuns` | boot (`minAgeMs = 0`) + every tick | process died | 2 h backstop |

## Consequences

**Easier:** a stuck stage retries in 30 minutes instead of 2 hours. The cause
is provable from state (`failureReason`). A per-job budget is expressible
without touching code.

**Harder / given up:** a stage that legitimately needs more than 30 minutes
must set `dispatchTimeoutMs` explicitly, or it will be failed and retried
mid-flight. The dispatch budget is 330 s and a slot wait is under an hour, so
30 min is generous — but it is a real constraint, and it is why the override
exists.

**Not changed:** the 2-hour orphan reaper stays as the outer bound. It is the
only rule that can free a run whose process is gone but whose `startedAt` is
missing.

## Tests

- `src/lib/job-lifecycle.test.ts` — 14 tests: default, override, both clamps,
  non-finite fallback, inside/outside budget, missing `startedAt`, already
  finished, multi-job pass, approval not consumed, `hasOverdueRun` purity.
- `src/lib/runner-rhythm.test.ts` — the mid-tick restart test now asserts the
  job is freed at 30 min (it previously asserted the 2 h backstop was what
  freed it; that premise is what this change replaces).

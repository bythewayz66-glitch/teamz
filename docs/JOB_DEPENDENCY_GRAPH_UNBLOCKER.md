# Job dependency graph unblocker — first slice

Dreamz invention **`job-dependency-graph-unblocker`** (Batch 2,
`dream-20261204-034502-690f35`). This page is what was built, what it proves,
and what it deliberately does not do yet.

## The problem

The fleet's stuck jobs look like a flat list of "not running". They are not
flat. Each stuck job waits on a *specific* thing, and the things are not
equally clearable:

| Blocker | What it is | What clears it |
|---|---|---|
| `approval_ready` | a gated stage approved but not yet consumed | the next tick — **no action** |
| `paused` | paused by hand | resume — **one action** |
| `dispatch_overdue` | a run still `dispatched` past the 330 s deadline | reap it — **one action** |
| `approval_pending` | a gated stage with no live approval record | the Reviewer must be asked |
| `approval_denied` | a gated stage denied | fix the work, request again, or send to Dreamz |
| `failed` | the job failed | a problem dream (the failure path), not a re-run |
| `dependency_open` | a declared dependency job is not `done` | finish the dependency |
| `dependency_missing` | a declared dependency is not in state | create it, or drop the edge |

Treating all of these as "blocked" is why the fleet sat at zero cycles: nobody
could see which blockers were one action away from gone. This module names
them, per job, and says which jobs can move with no new work.

## What was built

| File | Role |
|---|---|
| `scripts/job-dependency-graph-unblocker.ts` | the graph — pure, read-only, no dispatch |
| `src/lib/job-dependency-graph-unblocker.test.ts` | 22 deterministic tests |

### The shape

`buildDependencyGraph(jobs, approvals, nowMs)` returns:

- `blocked[]` — every blocked job, most-clearable first, each with its
  `blockers[]`, a `critical` blocker (the least clearable — the one that must
  go first), and `unblockableNow` (true when every blocker is `auto` or
  `one_action`).
- `running[]` — active jobs with no open blocker.
- `done[]` — finished jobs (a dependency on one of these is satisfied).
- `edges[]` — declared `dependsOn` edges.
- `counts` — blockers by kind.
- `line` — a plain-words summary that never claims more than the state proves.

`unblocksWhenCleared(graph, jobId)` is the "unblock" half: given a job whose
blocker is about to clear, it names the dependent jobs that were waiting
*only* on it and would then have no remaining blocker.

### Why it takes structural types

The module declares `GraphJob` / `GraphApproval` — the fields it actually
reads — instead of importing `ProductJob` / `ApprovalRequest`. The runner's
own state satisfies both, so the module can be adopted without changing the
job model, and it cannot drift into depending on fields it does not use.

### Where dependencies come from

- **Declared:** an optional `dependsOn: string[]` on a job. The runner does
  not write this field today, so a job without it has no declared
  dependencies — the field is additive and backward-compatible (an older
  state file deserializes unchanged, and the graph simply sees no edges).
- **Derived:** the job's own recorded state — status, the current stage's
  approval, and any run still `dispatched` past the deadline. These are the
  blockers the runner already creates; the graph names them.

## What this slice does NOT do

- **It is not wired into the runner tick.** It is a pure analysis, not an
  actor. Nothing calls it from `processDue`; it does not mutate state, resume
  jobs, reap runs, or dispatch. Wiring it in (e.g. a supervisor that reads
  `unblockableNow` and acts) is the next slice, and it needs its own review —
  an analysis that only reads cannot break the fleet; an actor can.
- **It does not invent dependencies.** A job with no `dependsOn` and no
  recorded blocker is `running`, not "probably waiting on something".
- **It does not decide.** `needs_work` blockers are named, not resolved: a
  denial still goes through the Reviewer / Dreamz path, a failure still goes
  back to Dreamz as a problem dream.

## Verification

- `tsc --noEmit` clean; `npm run build` clean.
- 22 new tests pass (44 together with the liveness suite).
- The tests cover every blocker kind, the ordering rule, the counts, and the
  `unblocksWhenCleared` edge cases (a dependent with another open blocker is
  not reported as freed).

## Next slice (not started)

1. A read-only `GET /teamz/api/dependency-graph` route, so the UI can show the
   same graph the module computes (the same pattern as `liveness`).
2. A supervisor action that consumes `unblockableNow` jobs: resume paused,
   reap overdue, and let the tick consume ready approvals — each through the
   existing governed path, never a new bypass.
3. A test that a real state file with a denied approval and a hung dispatch
   produces the expected `blocked[]` — a fixture from a recorded state, not a
   synthetic one.

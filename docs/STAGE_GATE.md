# Stage gates — design, build, upgrade, document

The implement stage has a mechanical gate (`src/lib/patchStaging.ts`, installed
process-wide by `scripts/runner.ts`). This is the same idea for the other four
prompt stages, which were still trusted on their reply alone.

## The problem

Every prompt stage was recorded as `ok` the moment a dispatch returned text.
The "produce a real deliverable" rule lived only in the prompt, so an agent
could answer `I'll look into it`, `TODO`, or a two-line restatement of the
prompt and the job advanced with nothing behind it. The implement stage was
the visible wall (the push step had nothing to apply), but design, build,
upgrade and document had the same hole.

## What it checks

`src/lib/stageGate.ts` — pure, no fs, no network. `evaluateStageGate(stage,
reply, evidence)` returns `{ advance: true }` or `{ advance: false, reason }`.

| Stage | Passes when |
|---|---|
| `design` | substantive, and structured — a list of checks or a named file path |
| `build` | substantive, and names at least one file it changed |
| `upgrade` (command) | exited 0 **and** printed a push record (`PUSHED` / `NOTHING-TO-PUSH` / `ALREADY-PUSHED`) |
| `upgrade` (prompt) | substantive, and carries a version |
| `document` | substantive, and more than one line |

"Substantive" means: not empty, at least `MIN_REPORT_CHARS` (200), not a
refusal, and not a placeholder on a short reply.

`release`, `advertise` and `sell` are deliberately **not** gated. Their
deliverable is a draft the Reviewer reads, and a shape check would only add
noise to a decision a readable review already makes.

This is not a quality judgement. It answers one narrow question — did the
stage produce the *shape* of its deliverable? — and refuses only what is
provably not one. The Reviewer still judges whether the work is any good.

## Where it runs — inside the tick, not after it

The gate is consulted in `completeStageRun` (`src/lib/jobs.ts`), at the single
stage-completion choke point, **before** the run is recorded. The live runner
installs it process-wide at boot (`setDefaultStageGate`, called from
`scripts/runner.ts` next to `installImplementGate`).

This placement is the point. An earlier design reconciled the gates in a pass
*after* `processDue` returned. That leaves a window: a tick killed between
`processDue` and the reconcile call skips the gate entirely, and the gated
stage stays recorded as `ok` on disk, so the job advances on an empty promise.
Consulting the gate where the run is recorded closes that window — the
checkpoint `processDue` already takes after each dispatch carries the refusal.

`src/lib/stageGateTick.test.ts` proves it: it runs one tick, captures the state
at the last checkpoint (what would be on disk if the process died right after
`processDue`), and asserts the gated run is **already** failed there, with no
reconciliation pass run at all.

## Opt-in

`setDefaultStageGate` is `undefined` by default, so the in-tab runner (no
filesystem, no runner boot) and every existing test behave exactly as before.
The live runner installs it at boot.

## Tests

- `src/lib/stageGate.test.ts` — 19 cases, every pass and fail path per stage.
- `src/lib/stageGateTick.test.ts` — 3 cases driving `processDue` directly:
  a stub design reply is already failed at the last checkpoint, a real plan
  advances, and with no gate installed behaviour is unchanged.

Both live under `src/` because `vitest.config.ts` includes only
`src/**/*.test.{ts,tsx}` — a test under `scripts/` would never run in CI.

## Not done here

- No deploy. Rebuilding the runner and restarting `teamz-runner` is the
  Reviewer's step.
- The gate does not read test evidence for a code patch; that is the
  implement gate's concern (`docs/PATCH_GATE.md`).

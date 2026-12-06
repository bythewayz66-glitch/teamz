# Stage gates — the mechanical checks the prompt stages were missing

## The problem

Every prompt stage used to be trusted on its reply alone. The "stage a
patch before you finish" rule lived only in the prompt, so an agent that
replied with a plausible summary and did nothing still advanced the job.

The implement stage was the visible wall: `stage_patch` writes ONE patch
JSON to `${PATCH_DIR}/${jobId}.json`, the governed push step applies it
only after Reviewer approval — and nothing in the runner checked that a
patch existed. An agent that replied with a nice summary and staged
nothing advanced the job, the push step had nothing to apply, and the
Dreamz → Teamz → Dreamz cycle stalled there.

The same hole existed on the other stages: a stub reply ("I'll look into
it", "TODO", a two-line restatement of the prompt) was recorded as a
successful design / build / upgrade / document stage.

## What the gate checks

`src/lib/patch-gate.ts` is pure and DOM-free (no fs, no network), so both
runners and the tests can use it. The caller reads the patch file and the
current repo file text and hands them in.

### `verifyStagedPatch(jobId, raw, fileText)` — the implement check

Returns `{ ok: true, patch }` or `{ ok: false, reason }` and rejects:

- no patch staged at all (the implement wall);
- a patch whose `jobId` is not this job;
- a blocked path (`.github/`, `.git/`, `secrets/`, `requirements.txt`, `*.env`, absolute or `..` paths);
- missing `oldText` / `newText` / commit message;
- a no-op patch (`oldText === newText`);
- a file that does not exist in the repo;
- `oldText` that does not occur exactly once.

These mirror the refusals `stage_patch` already enforces, so a patch that
would be rejected at push time is caught at stage time, where the agent can
still fix it on the next tick.

### `verifyStageOutput(stage, reply, input)` — the per-stage check

`GATED_STAGES = ['design', 'build', 'implement', 'upgrade', 'document']`.
`release`, `advertise` and `sell` are deliberately **not** gated: their
deliverable is a draft the Reviewer judges, and a shape check would only
add noise to a decision a readable review already makes.

| Stage | Passes when |
|---|---|
| `implement` | an explicit `NO-CHANGE` with nothing staged, **or** a staged patch that passes `verifyStagedPatch` |
| `design` | substantive, and structured — a list of checks or a named file path |
| `build` | substantive, and names at least one file it changed |
| `upgrade` (command) | the command exited 0 **and** printed a push record (`PUSHED` / `NOTHING-TO-PUSH` / `ALREADY-PUSHED`) |
| `upgrade` (prompt) | substantive, and carries a version |
| `document` | substantive, and more than one line |

"Substantive" means: non-empty, at least `MIN_REPORT_CHARS` (200) chars,
not a refusal ("I cannot…", "As an AI…"), and not a placeholder (`TODO`,
`TBD`, `lorem ipsum`) on a short reply.

`implement` also rejects the contradiction: replying `NO-CHANGE` while a
patch is staged.

## Exported API

```ts
// src/lib/patch-gate.ts — pure, no fs
verifyStagedPatch(jobId: string, raw: unknown, fileText: string | null): PatchGateResult
applyStagedPatch(fileText: string, patch: StagedPatch): string
isBlockedPatchPath(rel: string): boolean
countOccurrences(haystack: string, needle: string): number

GATED_STAGES, isGatedStage(stage), MIN_REPORT_CHARS
verifyStageOutput(stage: GatedStage, reply: string, input: StageGateInput): StageGateResult
```

```ts
// scripts/stage-gate.ts — the Node side (reads the evidence off disk)
DEFAULT_PATCH_DIR, patchDir()
readStagedPatchFromDisk(jobId: string): unknown | null
readRepoFileFromDisk(job: ProductJob, relPath: string): string | null
gateProductStage(stage, job, reply, command?): StageGateResult
reconcileStageGates(state, tickStartMs, nowMs?): string[]
```

## Runner hook (APPLIED)

`processDue` advances `currentStageIndex` the moment a dispatch returns, so
the gate runs **after** the tick and rolls the job back. That keeps the
whole change inside `scripts/stage-gate.ts` plus one call in
`scripts/runner-tick.ts`, instead of threading a new hook through the
130KB `runner-lib.ts` and every caller of `processDue` — and it follows the
seam `runner-tick.ts` already uses to wrap `processDue` without editing it.

In `processDueWithRhythm`, right after `const out = await processDue(...)`:

```ts
const gateLines = reconcileStageGates(out.state, nowMs);
for (const line of gateLines) {
  deps.log(line);
  try { deps.onRhythmEvent?.('stage_gate', { line }); } catch { /* telemetry never breaks the tick */ }
}
```

and the lines are prepended to `fired` so they reach the tick log.

`reconcileStageGates` takes the run this tick finished (`finishedAt >=
tickStartMs`, `status === 'ok'`, a gated stage), re-runs the gate on its
recorded output, and on failure:

- marks the run `failed` with `stage gate refused this run: <reason>`
  prefixed to its output;
- moves `currentStageIndex` back one when the previous stage is the one
  that failed, so the stage retries on a later tick;
- reopens a job that had been marked `done`.

The tick log line is `job <name> / <stage>: STAGE GATE FAILED — <reason>`.

### Where the evidence comes from

- `readStagedPatchFromDisk` reads `${PATCH_DIR}/${jobId}.json`, where
  `PATCH_DIR` is the env var or `DEFAULT_PATCH_DIR`
  (`/var/lib/teamz-runner/patches`) — the same file
  `scripts/agent-endpoint/agent.mjs` writes. A missing or malformed file
  reads as `null` (nothing staged).
- `readRepoFileFromDisk` reads under the job's `workdir` and returns
  `null` for a path that escapes it or a file that does not exist.

## Tests

- `src/lib/patch-gate.test.ts` — 34 tests (12 for the implement patch gate,
  22 for the per-stage gates).
- `scripts/stage-gate.test.ts` — 8 tests for the post-tick reconciliation,
  including the implement wall, the stub document reply, the upgrade
  command with no push record, and the rollback of `currentStageIndex`.

All 42 pass with `npx vitest run src/lib/patch-gate.test.ts scripts/stage-gate.test.ts`.

CI already runs `npm test` (vitest) on every push and pull request
(`.github/workflows/ci.yml`), so these run automatically — no new workflow
was added.

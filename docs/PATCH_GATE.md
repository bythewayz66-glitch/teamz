# Patch gate — the mechanical check the implement stage was missing

## The problem

The implement stage's whole job is to produce a change: the agent calls
`stage_patch`, which writes ONE patch JSON to `${PATCH_DIR}/${jobId}.json`,
and the governed push step applies it only after Reviewer approval.

In `main`, nothing in the runner verifies that a patch was actually staged.
The "stage a patch before you finish" rule lives only in the prompt. An agent
that replies with a plausible summary and stages nothing still advances the
job, the push step has nothing to apply, and the cycle stalls. That is the
implement wall.

> **Status update (2026-12-06 audit).** The runner hook described below **is now
> applied**, but through a different module: `src/lib/patchStaging.ts` exports
> `verifyStagedPatch` and `evaluateImplementGate`, and `scripts/runner.ts:676`
> calls `installImplementGate()`, which installs the gate process-wide via
> `setDefaultImplementGate` (`src/lib/jobs.ts`). `src/lib/patch-gate.ts` is
> imported by nothing except its own test — it is a duplicate of the
> `patchStaging` surface. The "NOT YET APPLIED" heading and the `patch-gate`
> import below are therefore stale; read them as the original design, not the
> current wiring. See [`INVENTIONS.md`](INVENTIONS.md) §2.

## What the gate checks

`src/lib/patch-gate.ts` is pure and DOM-free (no fs, no network), so both
runners and the tests can use it. The caller reads the patch file and the
current repo file text and hands them in. `verifyStagedPatch` returns
`{ ok: true, patch }` or `{ ok: false, reason }` and rejects:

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

## Exported API

```ts
verifyStagedPatch(jobId: string, raw: unknown, fileText: string | null): PatchGateResult
applyStagedPatch(fileText: string, patch: StagedPatch): string
isBlockedPatchPath(rel: string): boolean
countOccurrences(haystack: string, needle: string): number
```

## Runner hook (NOT YET APPLIED)

In `scripts/runner-lib.ts`, on the agent-dispatch path, before the reply is
recorded as a successful implement stage, read the staged patch and the file
it edits and gate on the result:

```ts
import { verifyStagedPatch } from '../src/lib/patch-gate';

// only for the implement stage
if (plan.stage === 'implement') {
  const patchPath = `${PATCH_DIR}/${job.id}.json`;
  const raw = existsSync(patchPath) ? JSON.parse(readFileSync(patchPath, 'utf-8')) : null;
  const fileText = raw?.file ? readFileSync(join(MEM20_ROOT, raw.file), 'utf-8') : null;
  const gate = verifyStagedPatch(job.id, raw, fileText);
  if (!gate.ok) {
    // record the stage as failed with gate.reason instead of advancing
  }
}
```

`PATCH_DIR` and `MEM20_ROOT` are the same values `scripts/agent-endpoint/agent.mjs`
uses (`PATCH_DIR` defaults to `/var/lib/teamz-runner/patches`).

## Tests

`src/lib/patch-gate.test.ts` — 12 tests, all passing locally with
`npx vitest run src/lib/patch-gate.test.ts`. Not yet run in CI.

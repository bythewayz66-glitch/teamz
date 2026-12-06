# Patch staging verifier

**Dreamz's 142nd dream — built.** This is the missing primitive behind the
implement wall.

## The problem it fixes

The `implement` stage used to advance on the agent's chat reply alone. A job
could therefore walk past implement having delivered nothing, and the failure
only surfaced later at the push stage, where there was no patch to push. The
observed numbers: 448 implement runs, 11 ok (2.5%), no patch staged since
Nov 26, 2026.

A chat reply is not a deliverable. This module makes that rule checkable.

## What it does

`src/lib/patchStaging.ts` is a pure, DOM-free gate. It never writes and never
imports `node:fs` — the caller injects `readPatch` and `readRepoFile`, so the
same code runs in the server runner (real filesystem), in tests (in-memory
maps), and still bundles for the in-tab runner.

`verifyStagedPatch` checks, in order:

1. A patch file exists for this job (`<patchDir>/<jobId>.json`).
2. It parses as JSON and is a well-formed patch (`validatePatchShape`).
3. The path is a real repo path and is not blocked (`.github/`, `.git/`,
   `requirements.txt`, `secrets`, `.env`, `..`, absolute paths).
4. `oldText` / `newText` are non-empty, within size limits, and differ.
5. The patch changes at most 50 lines — counted as **added + removed**
   the way `git diff --numstat` counts them, matching `push-mem20.py`'s
   `MAX_DIFF_LINES` check — and does not delete the file.
6. The named file exists in the repo.
7. `oldText` occurs in that file **exactly once** — so the patch actually
   applies, unambiguously.

`evaluateImplementGate` turns that into the stage decision:

- A verified patch → **advance**.
- `NO-CHANGE` with nothing staged → **advance** (the agent verified there is
  genuinely nothing to change).
- `NO-CHANGE` with a broken patch staged → **fail** (a contradiction).
- Anything else → **fail** with a reason that tells the agent to stage a
  patch. The run is recorded as failed, so the existing retry /
  send-back-to-Dreamz path handles it.

## Wiring

The gate lives in the domain layer, at the single stage-completion choke
point: `completeStageRun` in `src/lib/jobs.ts` takes an optional
`gate?: ImplementGate` argument. When a caller supplies it, a successful
`implement` run is only successful if the gate agrees there is a real
deliverable; a refusal records the run as **failed** with the gate's reason,
so the job does not advance and the existing retry / send-back-to-Dreamz path
handles it.

It is optional and opt-in: the in-tab runner and every existing test pass
nothing and behave exactly as before. Putting it in `jobs.ts` rather than in
either transport means both runners share one rule about what "implemented"
means — the domain decides, not the delivery mechanism.

The live runner wires it by calling `evaluateImplementGate` with
`verifyStagedPatch` bound to the server's patch dir and repo workdir
(`scripts/runner.ts`: `PATCH_DIR` / `MEM20_ROOT`, overridable by env, and a
job's own `workdir` wins). At boot the runner installs that gate
process-wide with `setDefaultImplementGate` (`src/lib/jobs.ts`), so every
`completeStageRun` in the process enforces it without threading a gate
through each call site. The default is `undefined`, so the in-tab runner
(no filesystem) and every existing test behave exactly as before; an
explicit `gate` argument still wins over the default.

The limits mirror `scripts/agent-endpoint/agent.mjs` (`stage_patch`) and
`docs/PUSH_PATH.md`, so the gate cannot pass something the push path would
refuse.

## Tests

`src/lib/patchStaging.test.ts` covers every rejection code, the
exactly-once rule, blocked paths, the NO-CHANGE contradiction, the
added+removed line count (including the two-block replacement that the
push script refuses), and the implement-wall case (a chat reply with no
patch fails).

`src/lib/patchStagingDisk.test.ts` is the end-to-end guard: it writes a
real `<patchDir>/<jobId>.json` the way `stage_patch` does, points the gate
at a real repo directory, and reads both back with `node:fs` — proving the
file layout and the wiring, not just the logic.

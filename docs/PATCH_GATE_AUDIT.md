# Teamily.md audit — documented but missing, ranked by impact

**Date:** 2026-12-05 · **Scope:** `Teamily.md` at the repo root (1,279 lines, §1–§16) against the `teamz` repo at `51fc43f`.
**Method:** every backticked path-like token in `Teamily.md` was extracted and checked for existence in the repo; every "works" claim in §6 and every item in §16 was checked against the code. Nothing below is inferred from prose alone — each finding names the file that proves it.

This is an audit, not a fix list. Only item **#1** is fixed in this PR (see the end).

---

## The ranking

Ranked by **how much of the Dreamz → Teamz → Dreamz loop each one blocks**, not by how easy it is.

| # | Documented in Teamily.md | Reality in the repo | Impact |
|---|---|---|---|
| 1 | `run-patch-tests.py` produces the test evidence the mechanical gate requires (§6) | **Did not exist.** The gate denied every code patch with `missing-test-evidence` | **Critical — the implement wall** |
| 2 | `scripts/loop-driver.ts` + `npm run build:loop-driver` (§3, §5) | **Absent.** No file, no npm script | **Critical — the loop has no closer** |
| 3 | `scripts/loop-digest.ts` + `npm run build:loop-digest` (§3, §5) | **Absent.** No file, no npm script | High — no daily digest |
| 4 | `AGENTS.md` at the repo root is "canonical and trumps all other rules docs" (§6, and every Reviewer prompt) | **Absent from the repo.** The prompt tells every agent to obey a file that is not there | High — every agent is pointed at a missing rulebook |
| 5 | `docs/DREAMWORKS.md` (§16 item 29) | **Absent** (it is untracked in the local checkout, per §16) | Medium — the dreamwork design is not in git |
| 6 | `docs/controlfiles/failures.md` (§11) | **Absent** | Medium — the failure record is not in git |
| 7 | `JESSE_BYPASS_ENABLED = false` (§12 item 6) | **No such symbol anywhere in the code** | Medium — the bypass is described as a code flag that does not exist |
| 8 | patch-staging-verifier, "Dreamz's 142nd dream" (§11, §12 item 1) | **Only mentioned in Teamily.md.** No implementation | Medium — the named candidate fix is unbuilt |
| 9 | `mem20-dreamer.service` (§4) | **Not in `deploy/`** (only `teamz-runner`, `teamz-ui`, `teamz-agent`) | Low — lives on jnet1, not in this repo |
| 10 | `scripts/loop-digest.ts` daily 19:00 cron (§3) | **No scheduler entry in the repo** | Low — cron lives on jnet1 |

Items 2, 3, 9 and 10 are **jnet1-only artifacts**: the loop driver and digest may genuinely exist on the server and simply never have been committed. That is a different problem from #1 (which the gate *calls* and which was never written anywhere), but it is the same class of risk: the repo cannot reproduce the live machine.

---

## Why #1 was the one to fix

The implement wall (§11, §12 item 1) is the loop's single blocking failure: 448 implement runs, 11 ok, **no patch staged since Nov 26**. The mechanical gate I added in PR #58 correctly refuses a code patch with no test evidence — but the evidence producer it names, `run-patch-tests.py`, **was never in the repo**. So the gate as shipped would have denied *every* code patch, forever, with a reason no agent could satisfy. That is a gate that looks strict and is actually a wall.

Fixing #1 turns the gate from "deny everything" into "deny everything unverified, pass what is proven" — which is what §6 describes.

## What this PR adds for #1

- **`scripts/run-patch-tests.py`** — the missing evidence producer. Validates the patch with the same rules the gate uses, applies it in place with a byte-exact backup, runs only the tests that cover the changed file, restores the file in a `finally` block, and writes `<jobId>.json` carrying the patch's SHA-256 and run time. Verified end-to-end: pass, fail, blocked path, missing `oldText`, and docs-only paths all behave correctly, and the target file is restored every time.
- **Evidence bound to the exact patch** — `checkStagedPatch` now refuses evidence whose `patchSha256` does not match the patch being gated, or that predates it. A passing run for an earlier patch can no longer vouch for a later, broken one.
- **`applyPatchGate` reads the evidence** — it hashes the patch file, parses `stagedAt`, and loads `<evidenceDir>/<jobId>.json`. A missing or malformed evidence file is `null`, never a pass.
- **Injectable directories** — `patchDir` / `patchEvidenceDir` on `TickDeps`, so the gate is testable without touching `/var/lib/teamz-runner`.
- **Tests** — 12 new in `patchGateRunner.test.ts` (including a full-tick test proving a mechanically denied patch dispatches **no** Reviewer prompt, and a control proving a passing patch **does**), plus 6 new in `patchGate.test.ts` for stale evidence.

## What is still open (not in this PR)

- **#2 loop driver** — the biggest remaining gap. Without it, nothing closes the loop from a live deploy back to a feedback dream. It is a state machine, not a small patch; it needs its own PR and a design read of §3.
- **#4 `AGENTS.md`** — either add the file or stop telling every agent it is canonical. One of the two is wrong today.
- **#7 `JESSE_BYPASS_ENABLED`** — the flag is described as existing and disabled; it does not exist. Either implement it or correct §12.
- **Deploy** — none of this is deployed. The gate and the evidence producer run only when the runner is rebuilt and restarted on jnet1, which is Jesse's call (§13).

# Five inventions — Teamz, 2026-12-06

Principal Architect. Each one is scoped to a defect or blind spot that is **already visible in `main`**, not a speculative feature. Every entry names the file it lands in, the falsifiable test that proves it works, and what it costs.

> **Part of the register.** The definitive list of every invention, its source
doc, what it does and the build order is [`INVENTIONS.md`](INVENTIONS.md).
This file is the primary source for the 2026-12-06 five; the register is the map
over it. **Status: all five are still PROPOSED — none is on `main`.**
>
> **Correction to #2 (`gate-ledger`):** the implement gate is already wired,
> through `src/lib/patchStaging.ts` (`evaluateImplementGate`, installed at
> `scripts/runner.ts:676`), not through `src/lib/patch-gate.ts` — that module is
> imported by nothing but its own test. The remaining work in #2 is the ledger,
> not the wiring. See [`INVENTIONS.md`](INVENTIONS.md) §2.

Ordering is by value-per-hour, not by glamour.

---

## 1. `command-risk` — a preflight that stops the job before the flag does

**The defect.** `docs/GITHUB_API_ONLY.md` exists because agents kept running `git fetch` / `git clone` / `git checkout <branch>` and the runtime killed the job cold — before any test, merge or deploy. The doc is a *rule*, and rules in prompts are advisory. Nothing in the code refuses the command; the runtime catches it after the fact, per branch, and the job is already dead.

**The invention.** A pure, DOM-free classifier that runs on the *plan* before dispatch, not on the output after it.

```ts
// src/lib/command-risk.ts
export type RiskVerdict =
  | { ok: true }
  | { ok: false; verb: string; reason: string; suggestion: string };

export function classifyCommand(cmd: string): RiskVerdict;
export function classifyPlan(steps: string[]): RiskVerdict[];
```

It matches the forbidden verb set (`git fetch|clone|checkout|pull|log|status|diff` against a remote ref), plus the copy-the-repo workarounds the doc names (`.git` directory copies, `cp -r` of a checkout, `source`/`import` of fetched content). On a hit it returns the **API equivalent** as `suggestion` — the same `gh api repos/.../contents/...` line the doc already prescribes.

**Where it hooks.** `scripts/runner-lib.ts`, on the agent-dispatch path, before the step is sent. A rejected step is recorded as `blocked_by_preflight` with the verb, and the agent gets the suggestion in its next tick — so it self-corrects instead of dying.

**Falsifiable test.** `src/lib/command-risk.test.ts`: every command quoted in `GITHUB_API_ONLY.md` under "What never to do" must classify `ok: false`; every command under "What to use instead" must classify `ok: true`. If the doc and the code ever drift, the test fails. That is the point — the doc becomes executable.

**Cost.** ~150 lines + ~40 test cases. Half a day. No new dependency, no network, no state.

**Risk.** False positives on legitimate local `git status` in a non-agent context. Mitigation: the classifier only runs on the agent-dispatch path, and `git status`/`git diff` are only refused when the plan also references a remote ref.

---

## 2. `gate-ledger` — make the implement wall measurable, and wire the gate that already exists

**The defect.** `docs/PATCH_GATE.md` says it plainly: the runner hook is **"NOT YET APPLIED"**. `src/lib/patch-gate.ts` is written and has 12 passing tests, but nothing calls it, so an agent that replies with a plausible summary and stages nothing still advances the job. Worse: even once wired, there is no record of *how often* that happens. You cannot tell whether the gate is working or whether it is being satisfied by accident.

**The invention.** Two parts, one commit.

1. **Wire it.** In `scripts/runner-lib.ts`, on the `implement` stage only: read `${PATCH_DIR}/${jobId}.json`, read the target file text, call `verifyStagedPatch`, and on `ok: false` record the stage as failed with `gate.reason` instead of advancing.
2. **Ledger it.** `src/lib/gate-ledger.ts` — append-only JSONL at `${PATCH_DIR}/../gate-ledger.jsonl`, one line per decision:

```json
{"ts":"2026-12-06T21:04:11Z","jobId":"...","stage":"implement","gate":"patch","ok":false,"reason":"no_patch_staged","attempt":2}
```

Pure reducer on top: `summariseGateLedger(lines)` → `{ attempts, passes, failsByReason, wallRate, medianAttemptsToPass }`.

**Why it matters commercially.** `wallRate` is the single number that says whether the fleet is producing changes or producing prose. It belongs next to the metering panel, because a high wall rate with high token spend is the exact failure mode that makes an agent fleet look expensive and useless.

**Falsifiable test.** `src/lib/gate-ledger.test.ts` — feed a synthetic sequence of 10 decisions (6 pass, 4 fail across 3 reasons) and assert the reducer's `wallRate === 0.4` and `failsByReason` sums to 4. Plus one integration test in `src/lib/runner-flows.test.ts`: a job whose implement stage stages nothing must **not** reach `push`.

**Cost.** ~200 lines, one runner hook, one reducer. One day including the integration test.

**Risk.** The ledger grows unbounded. Mitigation: it is JSONL and rotated by the existing runner housekeeping; a month of a 30-agent fleet is single-digit MB.

---

## 3. `dispatch-lease` — a fencing token so a timed-out dispatch cannot apply a patch twice

**The defect.** `docs/METERING.md` records the dispatch deadline as **330 s**, and the "parked" health state fires when a stage run has been `dispatched` for more than 30 minutes. That gap is the bug: a dispatch that times out is retried, but the first attempt may still be alive and may still call `stage_patch`. Two attempts, one `jobId`, one patch file — last writer wins, and the governed push applies whatever landed. There is no token that says *which* attempt is allowed to write.

**The invention.** A lease with a monotonic fencing token, stored beside the patch.

```ts
// src/lib/dispatch-lease.ts
export function acquireLease(jobId: string, stage: string, now: number): Lease;
export function isLeaseValid(lease: Lease, presentedToken: number, now: number): boolean;
export function fenceToken(lease: Lease): number; // monotonically increasing per (jobId, stage)
```

`stage_patch` takes the token as an argument. A write whose token is not the current fence is refused with `stale_dispatch` — the same shape as the existing patch-gate refusals, so the agent's retry path is unchanged. The lease TTL is 330 s + a grace window; expiry does not delete the patch, it only invalidates the token.

**Falsifiable test.** `src/lib/dispatch-lease.test.ts` — simulate attempt A (token 1) and attempt B (token 2) for the same `(jobId, stage)`; assert A's write is refused after B acquires, and that the patch file on disk is B's. Then assert a single-attempt happy path is unaffected.

**Cost.** ~120 lines + tests. Half a day. Touches `scripts/agent-endpoint/agent.mjs` (the `stage_patch` tool) and `scripts/runner-lib.ts`.

**Risk.** Clock skew between the runner and the endpoint. Mitigation: the token is a counter, not a timestamp; the TTL is only used for expiry, and expiry is conservative.

---

## 4. `failover-ledger` — attribute tokens to the provider that actually served

**The defect.** `docs/METERING.md`, honest limits, finding 11: *"A call rescued onto another provider is invisible here."* Provider and model are recorded as a **configured route**, not as what happened. So the concentration view — "which provider carries the fleet" — is wrong exactly when it matters most, i.e. during a failover, which is when you are burning the backup provider's credit and need to know.

**The invention.** A rescue event log written by the router at the moment of failover, and a join in the metering reducer.

```ts
// src/lib/failover-ledger.ts
export type RescueEvent = {
  ts: string; agentId: string; jobId?: string;
  from: { provider: string; model: string };
  to:   { provider: string; model: string };
  reason: 'timeout' | 'rate_limit' | 'auth' | '5xx' | 'empty';
  tokensBeforeFail: number;
};
export function attributeCalls(events: RescueEvent[], calls: CallRecord[]): AttributedCall[];
```

`server/teamz_server/router.py` already owns the failover decision — it emits the event. `src/lib/metering.ts` joins it so the concentration panel shows **served** share, with a separate "rescued" badge, instead of configured share.

**Falsifiable test.** `src/lib/metering.test.ts` — a 10-call fixture where 3 calls are rescued from provider A to B must report A: 7, B: 3, and `rescued: 3`. Today the same fixture reports A: 10, B: 0. That is the regression the test locks in.

**Cost.** ~180 lines across TS + Python, one router emit, one reducer join. One day.

**Risk.** Double-counting if the router emits on retry *and* on success. Mitigation: the event is emitted once per rescue, keyed by `(jobId, attempt)`; the join is idempotent on that key.

---

## 5. `pr-stack` — compute the merge order instead of discovering it by conflict

**The defect.** The repo carries a stack of open PRs whose branches build on each other (patch-gate, stage-gate, and the follow-ups). Merging them out of order produces conflicts that look like code problems but are ordering problems. Nothing in the repo computes the order; a human reads ten PR pages and guesses.

**The invention.** A read-only resolver over the GitHub API — no clone, no fetch, consistent with `GITHUB_API_ONLY.md`.

```bash
node scripts/pr-stack.mjs --repo bythewayz66-glitch/teamz
```

Output:

```
#57  patch-gate-mechanical-check   base:main        READY
#58  stage-gate-wire               base:#57         BLOCKED BY #57
#63  gate-ledger                   base:#58         BLOCKED BY #58
```

Mechanism: for each open PR, read `base.ref` and `head.ref`; if `base.ref` is another open PR's head, that is a stack edge. Topologically sort. Flag cycles and PRs whose base branch no longer exists. Exit non-zero if any PR is blocked, so it can run in CI as a merge-order gate.

**Falsifiable test.** `scripts/pr-stack.test.mjs` against a recorded fixture of the current PR set: assert the emitted order is a valid topological order (every PR appears after its base) and that a deliberately introduced cycle is reported, not silently dropped.

**Cost.** ~200 lines, no dependencies beyond `fetch`. Half a day. Read-only, so it cannot break anything.

**Risk.** GitHub API rate limits on a large PR set. Mitigation: one list call plus one call per PR, cached for the run; the fleet's PR count is in the tens, not the thousands.

---

## What I would build first

**#1 and #2, in that order, in one branch.** #1 removes the failure that kills the most jobs; #2 makes the remaining failures countable. Everything else is an optimisation on top of a fleet that is currently losing work to a rule that lives only in a prompt.

## What I am not claiming

- I have not run any of these against the live runner on jnet1. The tests described are the tests to write, not tests that exist.
- The PR stack in #5 is described structurally; I did not enumerate the current open PRs in this pass, so the example output is illustrative of the format, not a report of live state.
- Effort estimates are engineering judgement, not measured.

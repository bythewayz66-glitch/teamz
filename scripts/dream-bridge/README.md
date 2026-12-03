# Dream → Teamz bridge + approval → live

The bridge half and the approval-to-live half of the looped pipeline:

```
dreamz → teamz → reviewer → github → jnet1 → slack → dreamz …
```

Two scripts, Python stdlib only (no build step, same as the governed
push script). They live here in the teamz repo and are deployed to
jnet1 at `/opt/teamz-runner/dream_bridge.py` and
`/opt/teamz-runner/deploy_on_approval.py`, where they run as root.

## What already existed (verified, not assumed)

- **Dream side:** landed inventions in lineage files on jnet1,
  `/opt/mem20/store/dreams/<dream_id>/lineage.json`,
  `inventions.entries[]` (`name` + `description`). Control plane
  `http://127.0.0.1:8890` (`POST /api/dreams` `{seed, kind}`,
  seed capped at 4000 chars — see `scripts/loop-feedback.ts`).
- **Teamz side:** repo `~/workspace/teamz`, runner `teamz-runner`
  ACTIVE, state `/var/lib/teamz-runner/state.json` (107 agents,
  163 jobs). Job code `src/lib/jobs.ts` (+ `src/lib/governance.ts`),
  loader `scripts/runner-lib.ts` (`loadRunnerState` /
  `deserializeJob`), governed push `/opt/teamz-runner/push-mem20.py`
  (sudo-only, single-file TEXT replacements, one file ≤50 lines),
  staged patches in `/var/lib/teamz-runner/patches/` (applied in
  `applied/`), Reviewer approvals in `state.json` `approvals[]`.
- **The Dreamworks team** (contract:
  `~/workspace/your_files/dreamworks-team-job-spec.md`, verified live
  Dec 2, 2026): **no Team type exists in code** — the team is a named
  set of agents in room `conv-build-room`, assigned per stage.
  `managerAgentId` is `null` on all 163 live jobs; do not set it.
- **The loop driver + notifier** (`scripts/loop-driver.ts`,
  `loop-records.ts`, `loop-feedback.ts`, sibling workers): deploy
  records live in `/opt/mem20/store/loop/deploys/`, loop state in
  `/opt/mem20/store/loop/state.json`. The deploy-record schema below
  is copied from `loop-records.ts` `parseDeployRecord` — this
  script writes exactly that schema, nothing extra.
- **What did NOT exist:** any way to turn an invention into a job,
  and any step that deploys an approved push live or records it.
  The runner never restarts a service and never writes a deploy
  record. Those two gaps are what this directory builds.

## 1. The bridge — `dream_bridge.py`

```
dream_bridge.py list --lineage PATH
dream_bridge.py build --lineage PATH --invention NAME [--out PATH]
dream_bridge.py create --lineage PATH --invention NAME [--dry-run]
dream_bridge.py from-failure --failure-record PATH --lineage PATH --invention NAME
```

- `list` / `build` touch nothing (build prints the job JSON).
- `create` validates the job against the **live roster** in
  `state.json` (an unknown agent id is refused, never guessed),
  then stops the runner, backs state up
  (`state.json.bak-dream-bridge-<stamp>`), appends the job, writes
  atomically, restarts the runner, verifies the job is present, and
  appends to the ledger
  `/var/lib/teamz-runner/dream-bridge-ledger.jsonl`. A failure after
  the stop restarts the runner before the error surfaces, so a failed
  bridge run never leaves the runner down.
- Timestamps come from the clock at write time (`time.time()`).
  **Never copy timestamps from existing jobs** (spec §6: live jobs
  carry timestamps ~367 days ahead of the jnet1 clock).

### Job shape (canonical, spec §3.2–§3.3)

5 stages, one Dreamworks member per stage, `managerAgentId: null`,
`channelId: conv-build-room`, `workdir: /opt/mem20`,
`schedule: {"kind": "interval", "everyMs": 60000}` (the proven
one-off pattern — `manual` never fires on the server runner;
3600000 would take 4–5 hours for a 5-stage job):

| Stage | Agent | Context | Gated |
|---|---|---|---|
| design | agent-backend-architect | [] | no |
| build (test-first) | agent-test-automation-engineer | [design] | no |
| implement | agent-minimal-change-engineer | [design, build] | no |
| upgrade (push command) | agent-atlas | [design, implement] | yes (`requiresReview`) |
| document | agent-technical-writer | [design, implement, upgrade] | no |

Oversight (not stage agents): agent-orchestrator, agent-reviewer,
agent-triage. The job id is `job-dreamwork-<slug>` (e.g.
`job-dreamwork-testparitydriftmonitor`); the description carries the
invention verbatim, GOALS.md-style acceptance criteria, the scope
note (the governed push serves `/opt/mem20` only — if an
invention's true home is another repo such as mem20-ce, stage a
spec/design patch and say so, never fake it), and parseable
provenance lines (`- Dream:`, `- Invention:`, `- Lineage:`).
Provenance lives in strings because `loadRunnerState` strips any
job field it does not carry.

Validation mirrors `createJob` exactly (lifecycle order, no
repeats, real agent ids, non-empty prompts/expected outputs,
context stages earlier, command argv exactly allowlisted,
`humanInput` matching `stageRequiresApproval`, interval ≥1000ms).
The generated job was additionally validated through the **real**
`deserializeJob` (esbuild bundle of `src/lib/jobs.ts`) — it
round-trips unchanged.

### Failure path — fix jobs (Jesse's rule)

When an invention doesn't work, do NOT blind-troubleshoot it: the
failure becomes a problem-dream, the dreamer dreams the fix, and
the fix returns as a new invention. Fix-inventions are inventions
too — the bridge accepts them from the same lineage shape, plus
failure context from (highest priority first) CLI flags
(`--failed-invention` / `--failed-stage` / `--failure-error` /
`--failure-behaviour`), `--failure-context` JSON,
`--failure-record` (a failure record from §2), the invention
entry's `failure`/`fixes`/`failed_invention`/`problem` fields, the
lineage's `problem`/`failure` block, or `seed_source`.

A fix job records, in its description and its implement prompt:
which invention failed, at which stage, with what error/behaviour,
the failed job id (`failedJobId`), the failure record id, and the
problem-dream seed it was dreamed from — and that this job builds
the dream's fix for it. Its id is `job-dreamwork-fix-<slug>` so it
can never collide with the original job. `from-failure` is the
direct wiring: it takes a failure record + the fix lineage and
refuses to run without failure context.

### PROBLEM-DREAM contract (spec §5.3–§5.4)

The design / build / implement prompts (and the document prompt,
as a restatement) carry the contract: if the invention as a whole
cannot be made to work, the stage agent's output **starts with**
`PROBLEM-DREAM: <inventionId>` followed by a JSON block (`kind`,
`jobId`, `failedJobId`, `inventionId`, `invention`, `failedStage`,
`failedAgentId`, `runIds`, `whatFailed`, `error` — verbatim, quoted,
never summarised — `evidence`, `tried`, `suspectedCause` — a
labelled hypothesis or `null`, never invented — `acceptance`,
`stoppedAt`), stages no patch, and does not re-attempt. The
enforcement point is the **loop driver**: on seeing the marker (or
≥2 consecutive failed runs of the same stage, or a document stage
reporting acceptance not met) it stops the job (`status: failed`,
stop/backup/edit/restart) and files the report as a problem-dream
seed. The runner never sets a job `failed` on its own and never
stops retrying a failed stage — until the driver wires it, the
driver is the enforcement point. **This bridge does not re-drive
jobs and does not touch the runner to auto-fail them.**

### Decision routing — the Reviewer decides, never Jesse

**Rule (Jesse, Dec 2, 2026 — correction, then his last decision
on the dreamz system):** the ce 4.0 decisions D1
(self-model/affective/procedural defer), D2 (#13 per-module
scope-outs), D3 (numpy-only vector backend) are **not** Jesse's
call — they are the **Reviewer's** call. And now the rule covers
**all** dreamz decisions, not just those three: **Jesse makes no
more decisions about dreamz.** Every dreamz decision is resolved
internally, by the Reviewer or the system's own rules, and no
dreamz-related decision in the loop ever waits on him. Pending
dreamz items that were awaiting his yes — for example the
pocket-library test dream (`dream-20261202-051205-4bdc2f`) — are
**not re-asked**; they stay as they are. (The ce 4.0 job specs
themselves belong to a separate coordinator — this is the routing
rule in the loop's jobs, not those specs.)

How the bridge implements it:

- The design / build / implement prompts carry the routing
  instruction verbatim: record each decision point under
  **"Decisions for the Reviewer"** with the options and a
  recommendation. No stage prompt names Jesse as a decision
  addressee anywhere.
- The document stage reports "which decisions are still awaiting
  the Reviewer" (expected output: "decisions for the Reviewer"),
  so an undecided point is visible as a Reviewer item, not a
  human question.
- The job description's acceptance criteria include the routing
  rule, so it is part of the job record itself.
- The deploy step's PARTIAL outcome is the same rule at the
  deploy end: an unmapped path's restart decision is the
  Reviewer's (recorded in the deploy record's evidence), never a
  generic human question. The gated `upgrade` stage is where the
  Reviewer's decisions are enforced — the push never runs without
  one.

### Auto-reset hazard (spec §3.4) — handoff to the loop driver

`src/lib/jobs.ts` (commit `2ca413b`) auto-resets a *recurring*
(interval/cron) job to a fresh cycle when its last stage completes
— a finished 60-second one-off would start over a minute later
and redo the work. **The loop driver MUST set `enabled: false`
once a one-off reaches `done`** (state edit, runner stopped,
backup first) and confirm on the next tick that it stays `done`.
The bridge cannot do this from inside the job. The deploy script
(§2) is built to survive the reset: see its recovery path.

## 2. Approval → live — `deploy_on_approval.py`

```
deploy_on_approval.py --scan [--job ID] [--dry-run] [--source-dir DIR]
```

Trigger (root cron on jnet1, every 15 minutes — Teamz cronJobs
are prompt-only, so the system cron is the trigger):

```
*/15 * * * * /usr/bin/python3 /opt/teamz-runner/deploy_on_approval.py --scan
```

The merge step is the governed push script, run by the job's
`upgrade` command stage once the Reviewer approves it. This
script picks up where the push leaves off, per candidate:

1. **Find:** a job with a CONSUMED upgrade approval (`approved`,
   `decidedBy: reviewer`, `consumedAt` set) whose upgrade run
   output carries `PUSHED <sha> <file>` or `ALREADY-PUSHED: <sha>
   <file>`. Recovery: if the auto-reset wiped the runs, a consumed
   approval + an archived patch + the SHA recovered from the GitHub
   API (the push commit's message names the job id) still
   qualifies, and the record says it was recovered.
2. **Verify:** the pushed SHA is an ancestor of origin/main
   (GitHub compare API — main legitimately moves on after a push,
   so equality with HEAD would be wrong), and the pushed file in
   `/opt/mem20` must contain the archived patch's new text.
   The script never runs git inside `/opt/mem20` (house rule).
   A verification step that cannot run (network/API down) skips
   the candidate for this scan — it never becomes a failure record.
3. **Deploy:** the change is already in the `/opt/mem20` checkout
   (the push applied it there), so deploy means restarting the
   service that serves the changed code and verifying live:
   `mcp/` → `mcp-server.service` (GET `:8080/health` status `ok`
   + `:8080/ready` 200); `mem20dreamz/` → `mem20-dreamer.service`
   (`is-active`); `docs/` / `*.md` → no restart (the file being in
   the checkout IS the deploy). A path with no mapping is recorded
   **PARTIAL** — change live in the checkout, restart decision
   needs the Reviewer — never a blind restart. `--source-dir` copies
   worktree-built files into `/opt/mem20` with md5 before/after
   (the standing copy + md5-verify pattern).
4. **Record:** a deploy record in `/opt/mem20/store/loop/deploys/`
   (see schema below). Records are keyed by deterministic
   `record_id`; a re-scan skips already-recorded landings, never
   re-deploys them.

### Deploy record (exact `DeployRecord`, loop-records.ts)

```json
{
  "record_id": "deploy-<job-id>-<sha12>",
  "invention_id": "<invention name, or the job id>",
  "dream_id": "<dream id or null>",
  "title": "<job name>: <file> live",
  "sha": "<full 40-hex SHA>",
  "repo": "bythewayz66-glitch/mem20",
  "branch": "main",
  "live_url": "https://github.com/bythewayz66-glitch/mem20/commit/<sha>",
  "evidence": ["<approval consumed>", "<push record>", "<compare check>",
               "<checkout check>", "<restart / no-restart + live check>"],
  "landed_at": "<ISO timestamp>",
  "live_marker": "<pushed text the live file must contain, or null when superseded>",
  "fixes_problem_dream_id": "<problem-dream id this landing fixes, or null>",
  "parent_record_id": "<failure record id this landing continues, or null>",
  "job_id": "<Teamz job id that built this invention>"
}
```

The four trailing fields are optional in `parseDeployRecord`
(they default to `null` when absent) but are always written
explicitly here, so the driver never has to guess: `job_id` is
always the job, `live_marker` is the pushed text for a landed
change (null for a superseded one — the text is gone by design),
and the two fix-linkage fields are filled from the job
description's provenance lines (`- Problem dream:`,
`- Failure record:`) when the job is fix work.

### Failure record — the deploy failure detector (Jesse's rule)

The verify step is a failure detector. If the deploy fails or the
live check fails ("doesn't work live"), do **NOT** retry and do
**NOT** blind-troubleshoot: write the failure record, then **STOP**
— one failure ends the scan run (no further candidates that run),
exit non-zero. Exactly one restart attempt is ever made; a service
that does not come back is a failure, not a retry loop.

Failure records go to `/opt/mem20/store/loop/failures/`, one JSON
file per record (`<record_id>.json`), in this schema — the loop
driver's handoff format:

```json
{
  "schema_version": 1,
  "kind": "deploy-failure",
  "record_id": "fail-<job-id>-<sha12>",
  "invention_id": "<invention name, or the job id>",
  "dream_id": "<dream id or null>",
  "title": "FAILED live: <job name> (<file>) at <stage>",
  "job_id": "<job id>",
  "job_name": "<job name>",
  "stage": "verify-remote | verify-checkout | restart | live-check | deploy",
  "error": "<short error — what failed>",
  "behaviour": "<observed behaviour — what the live check returned>",
  "evidence": ["<approval / push / check lines, as for a deploy record>"],
  "sha": "<pushed SHA>",
  "repo": "bythewayz66-glitch/mem20",
  "branch": "main",
  "approval_id": "<consumed approval id>",
  "service": "<restarted service or null>",
  "failed_at": "<ISO timestamp>",
  "next_action": "problem-dream",
  "problem_dream_seed": "<pre-built seed, <=4000 chars>"
}
```

`problem_dream_seed` is the handoff: the driver POSTs it verbatim
to the control plane as `{seed, kind: "active"}` (same contract as
`loop-feedback.ts` — seed cap 4000 chars, creation costs nothing,
no model runs until the dream is run). It always contains, at
minimum, **what the invention is, what failed, the error or
behaviour** (Jesse's words), plus the evidence lines. The `stage`
values name the exact step that failed, so the driver (and the
dreamer) can tell a bad push (`verify-remote` / `verify-checkout`)
from a broken live service (`restart` / `live-check`).
`verify-checkout` failures now only fire when the old text is still
present (the push never landed or was reverted). When the pushed text
is gone but the old text is gone too, the push landed and a later
edit replaced it — that is recorded as a deploy record titled
`SUPERSEDED:`, not a failure: the invention worked and was then
improved on. A verification step that cannot run (network/API down)
skips the candidate for this scan — it never becomes a failure record.

The same failure path feeds the bridge: `dream_bridge.py
from-failure --failure-record
/opt/mem20/store/loop/failures/<record_id>.json --lineage
<fix-lineage> --invention <fix-name>` builds the fix job carrying
the failure context (§1).

## What is proven vs what is pending

**Proven in this run (see the delivery report for evidence):**
- Bridge builds a job the real `deserializeJob` accepts unchanged;
  28/28 unit tests pass.
- The real `job-dreamwork-testparitydriftmonitor` exists in live
  runner state (verified after restart), shaped so the runner picks
  it up on its next tick (interval 60000, `lastRunAt: null`).
- Deploy-verify exercised end to end in dry-run against the real
  already-pushed `job-push-path-verify` (SHA verified against
  origin/main, file content verified in `/opt/mem20`), and a real
  deploy record written for it; the cron trigger is installed.

**Pending a real invention travelling end to end (expected timing):**
- The TestParityDriftMonitor job runs through the normal slow flow:
  5 stages at ~1 dispatch per 16 min steady state plus queueing
  behind the other 163 jobs, then the Reviewer gate on `upgrade`,
  then the push, then the 15-min deploy scan. A full
  approval→live cycle needs a real build plus a real approval
  across multiple slow runner ticks — hours, not minutes — and
  will not complete inside any single run.
- The loop driver still needs: `enabled: false` on a finished
  one-off (§3.4), PROBLEM-DREAM enforcement (§5.3), and intake of
  `/opt/mem20/store/loop/failures/` (the failure-record schema
  above is the contract for it). The driver worker owns those;
  this directory does not implement them.
- The first real deploy of an `mcp/` change (restart +
  live-check) is unproven until a real push lands one; the dry
  run proves the checks, not the restart.

## Tests

```
python3 -m unittest discover -s scripts/dream-bridge -p "test_*.py"
```

28 tests, stdlib only: lineage/failure-context parsing, the
canonical job shape + `createJob`-mirror validation (good and bad
shapes), the PROBLEM-DREAM marker in prompts, push-output /
ls-remote parsing, the GitHub-API SHA recovery (fake fetcher),
deploy/failure record schemas, dedupe, checkout verify + md5 copy.

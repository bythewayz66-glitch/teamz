# Teamz diary

A running record of what changed in this repo and why. Newest first.
Dates are in Jesse's time (MST).

## 2026-12-06 — Live runner stats, daily dispatch budget, inventions batch 5, stranded-branch recovery

Seven PRs landed on main and the stranded-branch backlog was audited and partly recovered. All commits below are on `bythewayz66-glitch/teamz` main.

- **Live runner stats — PR #73 (`feat/live-runner-stats`, merge `3e8378c`).** The UI no longer hardcodes every agent as online. `5387c9d` counts the fleet from the runner's `/runner-state`; `662b6b3` derives agent status from real run records in `liveWorkspace` and the workspace sync; `6d780a4` makes the sidebar show working/active counts and the status labels say what they mean; `fc05c86`/`e8cde56` add the stats bar to `App`, pass the activity map through the sync, and carry `rateLimitRescues`; `dc3ed8f` adds tests for the live counters plus a headless render check. `63bfdf4` fixes the deploy so live runner stats are reachable in production, with a live-stats smoke test (`e28cef6`). Two commits repair earlier bad writes: `f7d9b8f` restores `src/lib/agentHome.ts` and `6df5341` restores `src/lib/agentHome.test.ts` after a previous commit replaced each file with a snippet.
- **Daily dispatch budget — PR #72 (`autonomy/daily-dispatch-budget`, merge `6951d83`).** `8f0bb8d` adds the daily dispatch budget governor, `fb6b38e` enforces it in the tick loop, `1fa2c78` carries `rateLimitRescues` from the runner document, and `41a78ef` documents the budget in `docs/`.
- **Inventions batch 5 — PR #71 (`loop/inventions-batch5`, merge `ba161d6`).** `d43d830` adds the budget gate, intake dedupe, failure taxonomy and quota meter; `b6b9b9d` caps approval re-asks to brake the approval-TTL livelock; `be9b77c` adds 49 tests and a design note. `2f4e962` documents five inventions: command-risk preflight, gate ledger, dispatch lease, failover attribution, PR stack resolver.
- **Dec 4 local files pushed — PR #70 (`pr-dec4-tmp`, merge `07e2beb`).** `7872d05` pushes the remaining Dec 4 local files; `167346c` adds the Dreamworks team definition; `183eb02` drops unused `service`/`execFn` locals in `applyRunnerEdits` so typecheck passes.
- **Patch-gate evidence — PR #63 (`teamily/patch-gate-evidence`, merge `e7d029d`).** `07e8d3b`/`f6a9d15` bind test evidence to the exact patch (hash + run time); `aecd83d` reads `run-patch-tests.py` evidence in the patch gate with injectable dirs; `7cb5ae3` covers stale evidence bound to a different patch; `945c221` proves a mechanically denied patch never dispatches the Reviewer; `567e94b` adds `run-patch-tests.py`, the evidence producer Teamily.md names.
- **Orchestrator seeds Dreamz — PR #69 (`jnet1/local-28-orchestrator`, merge `c297880`).** `0487791` merges `loop/orchestrator-seeds-dreamz` into main.
- **Fleet health liveness batch 2 — PR #66 (`feat/fleet-health-liveness-batch2`, merge `c093922`).**
- **Test reconciliation (Jesse, Dec 6).** `ff64975` reconciles 12 failing tests with the merged Dec 4 tree; `3d6a608` makes `run-patch-tests.py` tests use a temp evidence dir; `19db2db`/`cd9cc55` fix a time-of-day flake by accepting singular units ("1 hour") in the countdown regex.
- **Stranded-branch audit and recovery (Mem20-admin, Dec 6 ~21:20–21:30 MST).** A push audit found 0 open PRs and 0 un-pushed work on both `teamz` and `mem20`, but 16 teamz branches not contained in main. Three were recovered by recording ancestry — `build/roster-audit-and-prompt-parity` (`d3542ec`), `build/skill-vocabulary-bridge` (`d5a7946`), `phase1-live-shape` (`7639ef3`). Their content was already in main (squash-merged earlier), so these merges changed no files; they only make the branches ancestors of main so they can be deleted safely. The remaining 13 were rebase-tested against main: 8 conflict and are superseded (their core files and wiring are already in main — e.g. `expireDispatchedRuns` is called from `scripts/runner-tick.ts`, `lastCompletedRun` and `failureReason` are in `src/lib/jobs.ts`, `scripts/runner-gone.ts` and `scripts/dream-bridge/` exist), `build/ci-gate-skill-fit-and-render` rebases cleanly and carries genuinely new work (13 files, 9 commits) but its own roster gate fails on `agent-test-automation-engineer`, so it was not pushed, and `tmp/mcp-write-probe` is a throwaway probe.

## 2026-12-05 — Live workspace, patch-gate evidence, roster audit

- **The UI is the runner's state, not a demo seed.** `534bcb0` builds the workspace from the live runner; `ab657c7` wires `App` to the live connection state, proxies `/health` and adds live tests; `31b242c` makes `useWorkspace` read the runner's state; `002bcec`/`c45f2ec`/`56141e8` add the agent service's `/health` to `runnerState`, `Agent.provider` to the types, and show the live service in `JobsPanel`; `4a5018d`/`6b07bdd` finish the `JobsPanel` `/health` display and the README live-runner note.
- **Patch gate binds evidence to the patch.** `07e8d3b`/`f6a9d15` hash-bind test evidence to the exact patch and run time; `aecd83d` reads `run-patch-tests.py` evidence; `7cb5ae3` tests stale evidence; `945c221` proves a mechanically denied patch never reaches the Reviewer; `567e94b` adds the evidence producer. `f0e3597` adds the patch-staging verifier gate (Dreamz's 142nd dream, PR #65).
- **Roster audit.** `54988a7` adds the runner prompt parity test and the roster audit (skill fit + credential resolution); `9bea79b`/`d42c107` add the audit script and its generated report. `65cc12b` audits Teamily.md for documented-but-missing pieces, ranked by impact. `90529f5` restores the strict `normalizeApproval` that had been accidentally loosened.

## 2026-12-04 — Dual tick, overlapping ticks, no more restarts, design diagnosis (Jesse's orders, all live)

Jesse drove a full day of runner surgery Dec 4. The machine now runs two independent loops, stops restarting itself, and the design-stage failure has a diagnosis with numbers. All changes below are deployed to jnet1 and verified live.

- **Dual tick + overlapping (Jesse, Dec 4 ~01:50–02:27).** "Make 2 ticks one for supervisors and crons and 1 for jobs." The runner now runs two independent loops, each on its own 30s interval: Loop A (supervisors + crons + need-router + orchestrator) and Loop B (product jobs only). Neither waits behind the other; a stage advancing frees a slot for the next job, up to 6 concurrent. They share the module-level slot pool (6 slots, 30s gap) and merge-safe state saves (mergeRunnerState vs a per-loop baseline; never delete, upsert by id). Stuck = failed/timed-out product dispatch OR orphaned run OR denied twice (denialAttempts >= 2) → write a need file to Dreamz's inbox (routeNeeds format, fire-and-forget), park the job, emit job_update, continue. "The machine should NEVER stop because of 1 job."
- **Timers start first (Playto, Dec 4 ~03:03 — the startup bug).** The first dual-tick deploy still blocked: the startup ran the coordination tick first (awaited, ~10 min of supervisors/crons) and only set up the 30s timers after both startup ticks finished, so the product loop waited behind coordination at every boot. Fixed in `scripts/runner.ts`: the timers are armed before the startup ticks, so each loop fires on its own 30s schedule from boot. Verified live: coordination ticked 10:03:10 then 10:03:40, product ticked 10:03:41 — 1 second after a coordination tick started, not waiting for it. Live bundle md5 `3d3c460de1c3704c93c7398a0e1c703e`.
- **`--product-only` (Jesse, Dec 4 ~02:56 — "if not then build one").** There was no way to force a tick starting at the product loop (the old `--once` runs the full tick, supervisors first). Built the flag: `node dist/runner.mjs --product-only` runs just the product loop once and exits — no coordination loop, no timers. Jesse ordered Playto to build it herself, not through the slow runner build (37+ min). Playto built it directly in `scripts/runner.ts`, built, deployed, and ran it live: it dispatched the test job's build stage. Caveat, learned live: a one-shot run exits after dispatching, so the run is orphaned and the reaper marks it failed so it retries — the service (which stays alive) re-dispatched it. The flag is a manual trigger, not a substitute for the service.
- **Restarts removed (Jesse, Dec 4 ~02:28 — "Remove the restarts").** The loop driver (`scripts/loop-driver.ts`, `applyRunnerEdits`) stopped the runner, applied state edits, and restarted it — every 5 minutes via cron whenever it had edits. That reset the tick counter and starved the product loop. Fixed: `applyRunnerEdits` no longer stops/starts the service. It writes state atomically (tmp + rename) and the runner picks up the edits on its next tick, because the runner reloads state from disk. Deployed `dist/loop-driver.mjs` → `/opt/teamz-runner/loop-driver.mjs` (md5 `55f9792081dd300a5169207492dc9660`, 0 `systemctl` stop/start calls in the built file). The runner now runs continuously; the service's own `Restart=always` remains only as a crash safety net.
- **Queue ordering (Jesse, Dec 4 ~02:49 — "Fix it" + "make sure the test job is due first").** Diagnosis: all 87 dreamwork jobs were due at once, the product loop starts 6 per tick, and it ordered them dreamwork-first then file order — so the test job sat at index 103 with 72 due dreamwork jobs ahead of it and never got a slot. Fix, two parts: (a) the test job `job-dreamwork-fetchcircuitbreakermcp` was moved to index 0 in live state (backup `state.json.bak-testjob-first-20261204`), so it is first in line; (b) the product loop sort now orders by stage progress within each group (higher `currentStageIndex` first — further along means closer to live) before file order, so a build-stage job is picked before a design-stage job. The 6-slot limit is unchanged.
- **Design diagnosis (Jesse, Dec 4 ~03:10 — "compare one that passed design to one that didnt and find out why").** Compared `job-dreamwork-fetchcircuitbreakermcp` (design ok) to Job #1 `job-dreamwork-mem20patchvalidationtrigger` (design failed). The passed one returned a real design (rules, session protocol, mem20 context, exit 0, hit a tool limit but still passed). The failed one returned only "fetch failed" — the agent call died at the network before any design work. Across all jobs: 25 passed design, 54 failed, 45 never ran design. Of the 54 failures: 36 "fetch failed", 17 orphaned (runner died mid-dispatch), 1 rate limit (429). Not one failure is a design that came back wrong — design fails because the call never completes. Jesse's read: design is broken, and the open question is whether build is too.
- **Job #1 re-queued (Jesse, Dec 4 ~03:11 — "push job 1 back into the queue").** Job #1 had a stale `design dispatched` run and sat at index 49. Cleared the stale dispatched run (kept the failed "fetch failed" run as history), set `lastRunAt` to 0, moved it to index 0 in live state (backup `state.json.bak-job1-requeue-20261204`), service restarted and active. This is queue management, not doing the job — Teamz still builds Job #1; Playto only watches. (Jesse, Dec 4 ~02:37: "Dont do the stuck job / Teamz has to do that one.")
- **The three design problems and their fixes (Jesse, Dec 4 ~03:13).** (1) "fetch failed": the timing fix (below) is live; Job #1's retry is the proof — if its design goes through, the fix held. (2) Orphaned: the restarts are removed (above), so dispatches no longer get stranded; the orphan reaper remains as the safety net that marks a stranded run failed so it retries. (3) 429: still to build — the runner must retry with backoff on 429 instead of failing the run.
- **Timing fix + 6 slots — DONE, live Dec 4 ~01:46 (commit 997d03d).** Dispatch via node:http (no fetch 300s headers timeout), DISPATCH_TIMEOUT_MS 600s, BASE/MAX_DISPATCH_SLOTS 6/6. Never bundle undici with esbuild (crashes on dynamic require of node:assert). Proven diagnosis: Job #1's design prompt replays to identical fetch/HeadersTimeoutError after 301,483 ms. Live bundle before the dual-tick deploy was md5 `09b5a872459c576878910e48e43d8065`.
- **Provider Researcher removed — DONE Dec 4 ~02:35.** `agent-provider-researcher` deleted from state.json (17 → 16 agents; no job referenced it), backup `state.json.bak-rm-provider-researcher-20261204`, service restarted and active.
- **Design diagnostic test (Jesse's experiment, running).** Test job `job-dreamwork-fetchcircuitbreakermcp` — already past design (design ok), currentStageIndex 1 (build), goes naturally through Teamz with no manual help from Playto. Logic: if it goes live → post-design pipeline works → design is the broken stage → fix design. If it stalls → the problem is downstream too. As of Dec 4 ~03:07 its build is dispatched and in progress (re-dispatched by the service after the `--product-only` orphan). The 6 live slots are full with build-stage jobs (surfacejsondiffverifier, tooliterationtraceforensics, boundedimplementstagecontinuation, mem20iterationbudgetelasticity, mcptoolscopingfilter, stuckrunreplaydiff, deepinfrajittercircuitbreaker), with more jobs queued behind them waiting for a slot. 122 jobs total, 16 agents.
- **Slack on success — TEAMZ sends it, NOT Playto (Jesse, Dec 4 ~02:44–02:46).** On EVERY success (every job/invention that goes live), Teamz sends a Slack notification to #mem20updates. Not limited to the test job. Verified: the runner has the webhook configured (`/etc/teamz-slack.env`, SLACK_WEBHOOK_URL) and is posting job updates to #mem20updates. Playto does NOT send any notification and does NOT build a Slack watch/cron.
- **Boundary, refined Dec 4 (Jesse's words govern).** Playto DOES build infrastructure fixes Jesse orders directly (timing fix, tick fix, queue-ordering fix, `--product-only`, provider-researcher removal, restarts removal). Playto does NOT do dreamwork (the dreamwork product jobs are the fleet's) and does NOT execute any product job. Playto watches, verifies, reports, routes, manages, remembers, keeps the story straight. The hands-off autonomy test otherwise stands: no hand-starting, re-dispatching, stage-fixing, or driver-tweaking; a stall is reported as the test's finding. Jesse's direct orders are the standing exception.
- **Dreamz — paused but need-triggered (Jesse approved this state).** Pause applied Dec 4 ~01:25 (dreamer service stopped, idle timer stopped + disabled). Dreams kept growing via the loop driver seeding from needs. Jesse Dec 4 ~02:20–02:21: "Its ok leave her as she is dont investigate or change a thing about her" / "If that is what is happening thats perfect! Its exactly how she should be triggered" — Dreamz should be triggered by NEEDS, not the idle timer. The idle timer staying off is the correct state. Do NOT investigate the launcher, do NOT change anything about Dreamz. 54 own-invention dreams so far. LATER, not now: tune Dreamz to activate on opportunities, and to include a full spec with each invention.

## 2026-12-03 — Four coordination roles become code, 95 agents dismissed, Dreamz on DeepInfra

- **4-role rewrite — DONE, deployed, verified live Dec 3 ~20:09 (commit 8fec216).** The Reviewer, Orchestrator, Triage, and Prompt-Engineer LLM roles were replaced by code runtimes (`mechanicalReview`, `routeNeeds`, `routeDenial`, `compileBrief`). 1174 tests passed. Dispatch gap 30s (commit 797bcb9). The fleet now coordinates by code, not by LLM round-trips.
- **Agent cull — DONE Dec 4 ~00:22, verified live.** 95 agents dismissed per Jesse's confirmed list (`~/workspace/your_files/teamz-agent-cull-list.md`); backup `state.json.bak-cull-95-20261204`; 18 canned crons removed; jobs untouched. Roster went 112 → 17, then 16 after the provider-researcher removal Dec 4.
- **Dreamz on DeepInfra + elected panel — DONE Dec 3.** The dreamer finally invented on her own starting Dec 3 after months of trying. Elected panel: DeepInfra for all 8 dream roles. Her own inventions are first in line and only hers auto-create dreamwork jobs. Jesse wants her protected; the repo stays public for now.
- **Reviewer quota (revised Dec 3).** 5 approvals pushed live per hour per reviewer × 3 reviewers, each with its own push slot, NONE from Playto. Live reality: 1 reviewer, 0/hour.
- **Autonomy (Dec 3).** The fleet must build/improve mem20 without Jesse, then without Playto. The 4 sources (dreamz, supervisors, Orchestrator, Reviewer) assign work by need in real time; no canned jobs. Phase-1 acceptance: leave for a day, come back surprised by their own day's work. Daily 19:00 Slack digest (#mem20updates) is the touchpoint.
- **No human in the loop (Dec 3).** No change may require a human to build, verify, deploy, or confirm it live — rework it fleet-alone or don't do it. (Jesse's direct orders to Playto are the standing practical exception.)

## 2026-12-02 — Looped pipeline: Slack daily digest + loop driver + failure path (Jesse's loop)

The looped pipeline (dreamz → teamz → reviewer → github → jnet1 → slack → dreamz) now has its driver, its Slack stage, and its failure path. Branch `loop/slack-notifier-driver`.

- **Slack is a DAILY DIGEST, not a ping per release (Jesse, Dec 2 ~18:35).** `scripts/loop-digest.ts` runs once a day at 19:00 America/Denver from jnet1 cron (`0 19 * * * ... loop-digest.mjs --once`), reads `/opt/mem20/store/loop/state/state.json`, and posts one briefing to #mem20updates via the Teamz webhook: verified improvements today (only cycles the driver live-verified that Denver day), tomorrow's plan (the loop's actual queue: open + parked cycles), and needs-a-fix (parked cycles with stage + error). Empty ledger → no post, silence instead of noise. One posted digest per date (re-runs don't re-post). `--draft` composes + writes the draft file and posts nothing. The digest NEVER carries decisions as open questions for Jesse — decisions route to the Reviewer (see below); it has no decisions section by design.
- **Loop driver (`scripts/loop-driver.ts`, 5-minute tick on jnet1).** State machine over dreamz → teamz → reviewer → github → jnet1 → slack → feedback; state in `/opt/mem20/store/loop/state/state.json` (atomic writes, pid lock). Upstream stages advance from deploy records (the deploy step's proof); intake live-verifies each record's live URL at once. The tick executes only the feedback step (POST /api/dreams with the seed from the deploy record) once the digest has covered the cycle; the slack stage is completed by the digest job. Idempotent: a stage never runs twice for the same invention; dry-run posts/creates/writes nothing.
- **Failure path (Jesse's rule, contract: `~/workspace/your_files/dreamworks-team-job-spec.md` §5).** On any failure: record the evidence in state, create a problem-dream via POST /api/dreams (seed carries invention + what failed + error/behaviour, plus tried / hypothesis-labelled cause / acceptance from the §5.4 report), park the cycle `awaiting-fix-dream`, never retry the failed stage. The driver consumes PROBLEM-DREAM reports from live runner state (marker line + JSON block in run outputs), counts trigger 2 (2+ consecutive failed runs of the same stage), and enforces the job side in one batched stop/backup/edit/restart per tick: failed jobs → status `failed` (terminal in code: startStage refuses it, isJobDue excludes it, resumeJob can't touch it), finished one-off jobs (interval 60000, done) → `enabled: false` against the auto-reset rule (commit 2ca413b). Only jobs attributable to a loop cycle are ever touched; a re-cycled job is surfaced, never silently re-disabled. A Reviewer denial is triage rework, never a problem-dream. The driver cannot reliably detect dreamz or deploy-half jnet1 failures alone — those come via failure records/reports, stated in the code, not pretended.
- **Decision routing (Jesse, Dec 2 ~18:44).** `DECISION_ROUTING`: when a job/stage surfaces a decision it goes to the Reviewer through the loop's Reviewer stage, never to Jesse — including ce 4.0 D1/D2/D3, which are the Reviewer's call. A decision is not a failure. Jobs parked `awaiting_approval` are recorded once in `decisions_routed` and left with the Reviewer.
- **Dreamz decisions (Jesse, Dec 2 ~18:46 — his last decision on dreamz).** `DREAMZ_DECISIONS`: Jesse makes NO MORE decisions about dreamz — they resolve by the Reviewer (invention acceptance, D1/D2/D3, fix re-entry) or by the system's own rules (cadence/lock, seed corpus, scoring thresholds, hollow-lineage refusal). The driver never parks a dreamz decision awaiting Jesse, never creates an approval card or question for him about dreamz, never routes one to the digest. The pocket-library test dream (dream-20261202-051205-4bdc2f) stays unrun, queued behind the grounded reprogram, never re-asked. The driver never touches an existing dream — it only creates new ones.
- **Deploy note:** the live tick's own verification caught a real problem — the remote `loop/slack-notifier-driver` branch had been reset to main's tip (55419d3) by another session's work in the shared checkout, so the commit URL 404'd. Repaired with a fast-forward push (55419d3..bdae485); commit URL verified HTTP 200 from jnet1 before the tick ran. The first live tick also enforced the auto-reset rule for real: finished one-off `job-push-path-verify` was set `enabled: false` (stop/backup/edit/restart, verified `done` + `enabled: false` in live runner state).
- **Lock-contention bug, caught live Dec 2 ~19:07 MST.** The 19:00 digest never posted: it fired at the same minute as a driver tick (19:00 is a multiple of 5), found the shared pid lock held, and exited at once — and because 19:00 is always a tick minute, it would have missed the briefing every day. Fix (commit after cb0cb2a): `acquireLockWait` — the digest waits up to 120s for the lock (test-locked: free lock taken, stale lock stolen, live lock waited out ~2s before giving up); the driver tick keeps the immediate lock, since it runs every 5 minutes. Recovered the same evening: rebuilt + redeployed both bundles, ran the digest once (posted 19:10:05 MST to #mem20updates, TS 1796263805.050249 — 2 improved, 2 planned, 0 parked), then a driver tick created both feedback dreams (dream-20261202-191008-4e6faa, dream-20261202-191008-eb4b1b). Both cycles now `complete`; the loop is closed end to end, live.
- **Send path, resolved from evidence.** The unattended loop posts through the Teamz webhook (slack-poster.ts, /etc/teamz-slack.env on jnet1, #mem20updates C0CMLA7GQKS — verified live Dec 2: bot messages in-channel minutes apart). The Muse Slack connector is NOT the loop path (sends ask for approval by default, no documented preapproval). Jesse's DM is verified (user U0CLTQYF40Z, playtorawx / JAYSON, playtorawx@gmail.com, workspace owner) but unused by the loop.
- **Tests:** 47 passed across loop-driver (25), loop-feedback, loop-digest, slack-poster tests; `tsc --noEmit` clean for these files. (`scripts/meeting-watch.ts`, another worker's untracked file, has pre-existing typecheck errors — untouched.) Deploy: `dist/loop-driver.mjs` + `dist/loop-digest.mjs` → `/opt/teamz-runner/`; crons: driver every 5 min, digest 19:00 daily. First real digest post: tonight 19:00; the feedback dream for the pipeline cycle follows on the next driver tick after it.

## 2026-12-02 — Dream → Teamz bridge + approval → live (loop: dreamz → teamz → reviewer → github → jnet1 → slack → dreamz)

New: `scripts/dream-bridge/` — `dream_bridge.py` (invention → Teamz job), `deploy_on_approval.py` (Reviewer approval → deploy + record), `test_dream_bridge.py` (24 tests, all green), `README.md` (design, both record schemas, proven vs pending). Branch `dream-bridge`.

- **Bridge:** reads a landed invention from a lineage file and writes a real job into live runner state by the stop/backup/edit/restart procedure. Job shape is the canonical contract from `~/workspace/your_files/dreamworks-team-job-spec.md`: 5 stages design → build → implement → upgrade → document, one Dreamworks member per stage (backend-architect, test-automation-engineer, minimal-change-engineer, atlas, technical-writer), `managerAgentId: null`, `conv-build-room`, `workdir: /opt/mem20`, `schedule: interval 60000` (`manual` never fires on the runner). The generated job was validated through the real `deserializeJob` (esbuild bundle) — it round-trips unchanged. Timestamps are stamped at write time, never copied from existing jobs (live jobs carry timestamps ~367 days ahead of the jnet1 clock).
- **First real job:** `job-dreamwork-testparitydriftmonitor` ("Build TestParityDriftMonitor", from dream `dream-20261202-174828-9c8ad6`) created in live state and verified present after restart. It runs through the normal slow flow from here.
- **Approval → live:** after the Reviewer approves and the governed push merges, the deploy script verifies the SHA against origin/main + the file in `/opt/mem20`, restarts the serving service (`mcp/` → `mcp-server.service`, health + ready checks; docs → no restart), and writes a `DeployRecord` in the exact schema `loop-notifier.ts` parses, to `/opt/mem20/store/loop/deploys/`. Trigger: root cron every 15 min on jnet1. Proven in dry-run against the real already-pushed `job-push-path-verify`, plus a real deploy record for it.
- **Failure path (Jesse's rule):** when an invention doesn't work, no blind troubleshooting. Stage prompts carry the `PROBLEM-DREAM: <inventionId>` + JSON report contract (spec §5.4); the deploy verify step is a failure detector that writes a failure record to `/opt/mem20/store/loop/failures/` (schema in the README, with a pre-built `problem_dream_seed` ≤4000 chars for the driver to POST verbatim) and stops — no retry. `dream_bridge.py from-failure` builds the fix job from a failure record + fix lineage (`job-dreamwork-fix-<slug>`).
- **Handoffs to the loop driver (not built here):** set `enabled: false` once a one-off reaches `done` (auto-reset, spec §3.4 — the deploy script survives the reset via a GitHub-API SHA recovery path, but the re-cycle must still be stopped); enforce PROBLEM-DREAM (set the job `failed`, seed the problem-dream); intake `/opt/mem20/store/loop/failures/`.
- **Decision routing (Jesse, Dec 2, 2026 — correction, then his last decision on dreamz):** D1/D2/D3 are the Reviewer's call, and now all dreamz decisions are: Jesse makes no more decisions about dreamz. Stage prompts carry the rule verbatim ("Decisions for the Reviewer"; every loop decision resolved internally by the Reviewer or the system's own rules); no prompt names Jesse at all (enforced by test), and PARTIAL deploys route their restart decision to the Reviewer too. Pending items awaiting his yes (e.g. the pocket-library test dream) are not re-asked. The live `job-dreamwork-testparitydriftmonitor` had its prompts transplanted to the new wording before its first run (state backup `state.json.bak-prompt-update-20261203T014823Z`).
- **Scope note:** the governed push serves `/opt/mem20` only. TestParityDriftMonitor is a mem20-ce Rust-port tool and mem20-ce is a separate repo — the job prompt tells the agent to stage a spec/design patch naming the right home instead of faking the implementation into mem20.

## 2026-12-02 — Dreamworks team defined (loop: dreamz → teamz → reviewer → github → jnet1 → slack → dreamz)

Teamz has no "team" object anywhere in code (no `Team` type, no `teams` key in
`RunnerState`, `loadRunnerState` strips unknown state keys; the Orchestrator and Reviewer
are roster agents, not modules), so Dreamworks is defined in its only real form: a named
set of existing live agents in the Build Room (`conv-build-room`), reached by jobs naming
them per stage. No new agents were created — the roles already exist with the right skills
and permissions, and the fleet is under 429 pressure.

- **Members (verified live in state.json, 107 agents / 163 jobs):** design
  `agent-backend-architect`, build (test-first) `agent-test-automation-engineer`,
  implement `agent-minimal-change-engineer`, upgrade (governed push command stage)
  `agent-atlas`, document `agent-technical-writer`. Oversight: `agent-orchestrator`,
  `agent-reviewer`, `agent-triage`, `agent-qa-tester` (alternate tester, via @mention).
  `managerAgentId` stays `null` (null on all 163 live jobs); assignment is per-stage
  `agentId`. Canonical chain `design → build → implement → upgrade → document`
  (fallback `implement → upgrade → document`, the dominant live pattern, 158 jobs).
- **Docs:** `docs/DREAMWORKS.md` (team definition) and the job contract
  `~/workspace/your_files/dreamworks-team-job-spec.md` (canonical record shape validated
  against `createJob`/`deserializeJob` and the live job `job-push-path-verify`; schedule
  `interval 60000` for one-off builds — `manual` never fires on the server runner — plus
  the auto-reset hazard: current code re-cycles a finished recurring job, so the loop
  driver must set `enabled: false` once a one-off reaches `done`). No code changed, so no
  tests run. First bridge job (`TestParityDriftMonitor`) not yet in state at verification
  time — the team is ready to receive it.
- **Jesse's rule (Dec 2): a broken invention goes back to dreamz, no blind troubleshooting.**
  Recorded in the job spec §5: the team reports the failure with evidence
  (`PROBLEM-DREAM: <inventionId>` + report JSON in the stage-run output) and stops; the
  loop driver sets the job `failed` (terminal — nothing in the runner ever sets `failed`,
  and a failed job never resumes) and files it as a problem-dream seed; the fix returns as
  a new invention → new job. Distinct from stage retry (transient, uncapped, same agent),
  Reviewer denial → triage rework (assumes the invention is good), and transient park.
  Normal in-stage debugging is still fine; the rule bites when the invention as a whole
  doesn't work or its acceptance fails.
- **Flagged, not fixed:** live job `job-push-path-verify` carries `createdAt`/`lastRunAt`
  ~367 days ahead of the jnet1 clock — do not copy timestamps from existing jobs; stamp
  from `Date.now()` at write time.

## 2026-11-30 — Gate prompt: verdict first, verify rule scoped out (Jesse: "Yes, tighten the gate prompt")

The Reviewer kept answering gate requests with investigations instead of a verdict — three times on Nov 30 (surface.json 527-vs-546 counts at 09:07 and 12:22, "mem20personalcognitivesearchz" SKU naming at 14:21) — so `gateRound` threw "unreadable Reviewer reply" and the rework was never sent. Two root causes, both in the prompt, not the parser: the VERIFY-BEFORE-YOU-DECIDE rule told the Reviewer to check every factual claim with `repo_read` before deciding (right for judging finished stage output, wrong for judging a task prompt), and `DOCS_RULE` still carried the stale surface counts (527 tools / 135 domains vs live 546 / 138), so the Reviewer "found" a discrepancy and went digging.

- **`assignmentReviewPrompt` (`scripts/runner-lib.ts`)**: the verdict format now leads the prompt ("That line is your whole reply — no investigation report, no questions, no research notes") and repeats at the end; the verify rule is explicitly scoped out for assignment reviews ("it does NOT apply here. Do not call repo_read, do not check catalog ids or counts"); a claim that looks wrong is now a reason to DENY with that reason, never a reason to go check it. The standing-rules line lost its "verify every claim" sentence (that belongs to the agent doing the work, not the Reviewer judging the prompt).
- **`DOCS_RULE`**: surface counts corrected 527/135 → 546/138, verified against the live surface.json. The verify rule itself is untouched — `stageReviewPrompt` still carries it, where it earned its place after the invented-SKU incident.
- **Tests**: new assertions in `runner-flows.test.ts` lock the scoping in (verdict-first line, "does NOT apply here", "Do not call repo_read", "DENY it with that reason", and the old verify sentence absent). Full suite 798 passed, typecheck clean.
- **Deploy**: DONE + VERIFIED Nov 30 ~15:48 MST — commit 0d74d28 pushed to teamz main; bundle rebuilt (`npm run build:runner` → `dist/runner.mjs`, md5 ea3e629bc61fe23491b4f5e58179bb37); copied to `/opt/teamz-runner/runner.mjs` (md5 match, new strings present); service restarted, new process PID 1137790, fresh tick 1 started 15:48:11. The first gate verdict under the new prompt is being watched (poll running) — that is the live proof the fix works. (DIARY.md itself was left uncommitted here: another chat's "19 approvals" correction was already dirty in the file.)

## 2026-11-30 — The public UI finally shows the live runner (Jesse: "Do it, i want it to stay current with the runner always")

Jesse's complaint was exact: "I havnt been seeing your changes." The
QA pass that morning had found why — the page fetched the runner at
`https://teamz.mem20.com:8897/runner-state`, a raw port the Cloudflare
tunnel never exposes, so every poll failed and the UI fell back to its
36-agent demo seed: 0 jobs, 0 tokens, Pollinations as the provider,
while the real runner had 107 agents, 163 jobs and 626 calls that day.
The work was real; the screen was a photograph of a demo.

- **The proxy** (`deploy/serve_teamz.py`): the UI server now forwards
  GET `/teamz/api/runner-state` and GET `/teamz/api/usage` to the
  teamz-agent service on 127.0.0.1:8897, same-origin, so the browser
  needs no port the tunnel doesn't carry. Only those two exact GET
  paths are proxied; anything else under `/teamz/api/*` is a 404 and
  POST to the read-only paths is a 405. `/chat` is deliberately never
  proxied — it dispatches agents with shell, files and GitHub, and
  this server is public, so exposing it would let anyone on the
  internet drive Jesse's fleet. Direct agent chat from the public
  page stays unavailable until there is auth for it; the dashboard,
  jobs, approvals, Build Room feed and usage are what go live.
- **The UI** (`src/api/runnerState.ts`, `src/api/usage.ts`): both fetch
  the same-origin proxy first and fall back to the direct `:8897` URL
  for local dev, where the UI server has no proxy. A non-JSON answer
  (the dev server returns the SPA HTML for unknown paths) counts as a
  miss and falls back too. The 60s poll in `useOperations` and the
  60s sync in `useWorkspace` were already there — `mergeRunnerAgents`
  brings the full 107-agent fleet into the roster and the Build Room
  — they just could never reach the runner before. Nothing about the
  polling changed; the pipe it drinks from did.
- **Tests**: 797 passed (46 files), including a new `usage.test.ts`
  and proxy-first + fallback cases for runner state. The proxy itself
  was tested locally against a fake runner: both read routes return
  the runner's JSON, GET `/teamz/api/chat` is 404, POST to the
  read-only routes is 405, static serving untouched.
- **Deploy**: `install-teamz-ui.sh` from `/tmp/teamz-ui-deploy/`
  (dist + serve_teamz.py + teamz-ui.service), then verify live in a
  real browser: no "runner not reached" banner, 107 agents, 163 jobs,
  today's real usage. (The "19 approvals" originally listed here was
  the count of decided approval records, not waiting ones — see the
  correction in the follow-up below.)
- **Follow-up the browser check caught (same morning)**: the
  Approvals queue still read "Nothing waiting" — the queue only ever
  read this tab's localStorage approvals, never the server's.
  `runnerState.ts` now normalises the server's approval records to
  `ApprovalRequest`s, and `JobsPanel` merges the runner's pending
  requests into the queue, read-only and marked "(server runner)" —
  they are decided by the Reviewer, not from this tab, and there is
  no public write path to the runner. The waiting count is local +
  server. Tests 798 passed (one new approvals normalisation case).
  **Correction (Nov 30 ~10:23): the "19 approvals" that motivated
  this fix was a misread — the runner's 19 approval records are all
  already decided (14 denied, 5 approved, 0 pending), so the queue
  correctly shows "Nothing waiting" and the deployed bundle (verified
  live: the new code is in index-CkKOlO5D.js) changes nothing visible
  until a new request actually waits. The fix is still the right
  wiring — a future pending request will now show. Separately, 4 jobs
  sit at "awaiting_approval" because their upgrade approvals were
  denied; the Orchestrator calls them "waiting for reassignment", not
  waiting for approval.

## 2026-11-29 — Truth-check: agents prove "done" to mem20, not to themselves

Jesse's ask (Nov 29, evening MST — "Yes, add it for all agents"):
mem20's founding rule is that every rule in it exists to fight lying
and fake coding, and honesty is worth more than any other currency —
but nothing in the dispatch loop asked mem20 whether an agent's
"done" was true. The team brain loaded memories with their epistemic
labels, yet no step forced an agent to check the label before
reporting done. The fix is the checkable mechanism, not a lecture:
mem20 itself.

- **The prompt block** (`scripts/agent-endpoint/agent.mjs`,
  `buildToolSystemPrompt`, same one-place-every-agent mechanism as
  teamz #25): `## Verify with mem20`, unconditional for every agent.
  Before reporting work done, the agent records the outcome in mem20
  with the evidence it saw and an `epistemic_status` that matches the
  evidence — `'observed'` only for something it actually saw succeed,
  `'agent_generated'` for its own work, never `'observed'` for a
  guess — then reads it back with a recall. Only claim what the
  evidence supports: a missing read-back, or nothing but its own
  say-so, is reported as unverified, never "done". Four operational
  blocks together measure 1788 chars (bound raised 1200 → 2000).
- **The runner-side check** (same file): `storeTeamMemory` now
  returns `{ stored, verified }` — after the store batch it recalls
  the just-written fact back from the shared team namespace (written
  for every agent regardless of memory method, so one recall covers
  all seven) and checks the first 80 chars of the stored content
  appear (`verifyStoredContent`, whitespace-normalised). The `/chat`
  write-back stores the episodic record FIRST, then the usage line
  carries `mem20_verified=true|false|unknown` (`unknown` when no
  episodic record was stored — a bare chat reply, a failed run, a
  failed dispatch), so the next dispatch, the Reviewer, or anyone
  recalling the usage line can see whether the run's outcome is
  actually on record. Still fire-and-forget: the reply is never
  delayed by the write-back, and a failed write-back never breaks it.
  The old usage-line format is unchanged for callers that do not pass
  the flag.
- **What this does NOT do**: the verification proves the *record*
  landed in mem20, not that the work itself is true — a stored claim
  is only as honest as the evidence and label the agent gave it. The
  flag is not on the `StageRun` in runner state (visible in
  `/runner-state`): that needs a dispatch-contract change
  (`dispatchPromptToAgent` returns only the reply string), flagged for
  Jesse to confirm as a follow-up.
- **Tests**: 6 new truth-check tests in `src/lib/teamBrain.test.ts`
  (fingerprint matching, verified true/false, the verification recall
  shape, null on nothing-to-store, the usage-line flag) plus the
  prompt-block assertions in `src/lib/agentEndpoint.test.ts`. Full
  suite: 45 files, 793 tests, all passing; `tsc --noEmit` clean.
  Branch `feat/verify-with-mem20`, PR to follow. NOT deployed — the
  redeploy stays with the Reviewer.

## 2026-11-26 — Governed push path: agents' changes land in mem20

Jesse's ask (Nov 26, afternoon MST — "Yes please do absolutely"):
build the governed push path so the Teamz agents' changes land in
the mem20 GitHub repo. Routine code/doc changes go through the
Reviewer; releases, public publishing, and destructive changes still
route to Jesse.

- **The rule** (`docs/PUSH_PATH.md`): routine changes are
  Reviewer-approved (`decidedBy: 'reviewer'`); carve-outs go to Jesse
  first, before the Reviewer is ever asked. The push stage is
  Reviewer-gated (`requiresReview`), not a carve-out — a routine
  commit to the team's own repo is not a release.
- **The mechanism**: agents read with the new `repo_read` tool and
  stage ONE small patch with `stage_patch` (patch JSON under
  `/var/lib/teamz-runner/patches/`, never a repo edit); the Nightly
  repo check is now design → implement → upgrade → document, where
  `upgrade` is the only command stage
  (`sudo /opt/teamz-runner/push-mem20.py`, Reviewer-gated) and
  `document` records the push; the privileged script
  (`scripts/push-mem20.py`, root-owned, sudo-only) re-checks the live
  Reviewer approval on disk, the branch, the clean tree, `HEAD ==
  origin/main`, and the diff (one file, ≤ 50 lines, no deletions, no
  blocked paths) before it commits and pushes — and verifies the
  remote moved. The runner persists state before a gated command
  stage (`onBeforeCommand`) so the approval is on disk for the
  script. The Reviewer now sees completed stage outputs with the
  request (`reviewContext`), so it judges the actual staged change.
- **Live finding, fixed in the run**: the Reviewer first DENIED the
  push as "carve-out — needs Jesse (push to GitHub remote main is a
  public release)" — the old wording left the line blurry. The denial
  is preserved in the approval record. The fix was a prompt
  clarification (Reviewer system prompt in `runner-agents.json` and
  `src/data/mock.ts`, identical, plus the dispatch prompt): a routine
  repo commit through the governed push script is NOT a public
  release. The retry was APPROVED by the Reviewer ("Small one-file
  doc correction … not a public release — routine governed push").
- **E2E status — push BLOCKED, job paused**: the script correctly
  refused to push — remote `main` had moved to `7b4534eb` (another
  worker's docs fix, 487/129 → 527/135) while `/opt/mem20` was still
  at `30c2123`. The re-sync then hit a runtime security notice (the
  freshly fetched remote content failed an execution-risk check), so
  the verification job (`job-push-path-verify`) is PAUSED at the
  `upgrade` stage with the patch still staged and the Reviewer
  approval still live and unconsumed. Nothing was committed or
  pushed. To finish: Jesse gives the go-ahead in plain words, a
  worker fast-forwards `/opt/mem20` to `origin/main`, resumes the
  job, and the next tick pushes under the existing approval.
- **Deploy**: endpoint + runner redeployed on jnet1 (agent
  `dec9a7e3…`, runner `520b44d5…`); sudo rule installed
  (`/etc/sudoers.d/teamz-push-mem20`, `visudo -cf` clean); patches
  dir created; Nightly job updated in live state (v2 stages,
  currentStageIndex 1 — next 07:00 run uses the new flow). Live
  smoke test: Atlas used `repo_read` through `/chat` and quoted the
  stale sentence exactly. Teamz-ui was NOT restarted (unchanged).
- **Tests**: 356 passing (was 335) — new coverage for the template
  chain, the Reviewer context + push-path distinction,
  `onBeforeCommand`, and the endpoint repo tools.
- **Sync state**: `/opt/mem20` at `30c2123` (527/135), tree clean;
  the 2 mem20agentz mods stay on branch `jnet1-mem20agentz-mods`
  (`3c7b5b62`), never touched, never pushed.

## 2026-11-26 — The 24/7 team: 26 Teamily agents, Orchestrator, Reviewer, Provider Researcher, Keymaster

Jesse's ask (Nov 26, ~00:55–01:10 MST): add ALL 26 Teamily agents to
Teamz, 100% working with an hourly automation each that actually runs
and completes; add a Reviewer that approves most human choices without
Jesse (spending, public releases, destructive actions still need
Jesse); add an Orchestrator that runs every 15 minutes, assigns work
by @mention in the Build Room, and can add new automations; add a
Provider Researcher that finds and adds keyless LLM providers,
balances agents across them, and rescues rate-limited requests;
build tests; write docs; tell the Orchestrator that Teamz owns mem20
and runs it autonomously 24/7; add a Keymaster credential custodian;
then push to GitHub and deploy to jnet1.

Teamz and Teamily are strictly separate — the agents were added with
their skills, tools, and prompts; there is no Teamily connection.

### Roster (31 runner agents, 34 in the Build Room)

- `runner-agents.json` is the single source of truth: 26 Teamily
  agents + Reviewer + Orchestrator + Provider Researcher + Keymaster
  + Atlas = 31 records, all at `http://127.0.0.1:8897/chat`,
  model `openai-fast`. Every system prompt is identical in the UI
  seed (`src/data/mock.ts`) — enforced by test.
- The Build Room (`conv-build-room`) holds all 34 seed agents (4
  originals: Scout, Atlas, Pixel, Sage; 30 new). The Orchestrator's
  standing orders are posted there as a seed message.
- Keymaster (30th new agent): credential custodian — inventory only,
  never a credential value, anywhere.

### Automations (29 cron jobs + the Nightly repo check)

- 26 hourly prompt jobs (`0 * * * *`), one per Teamily agent, each a
  concrete task finishable in one dispatch, read-only against
  `/opt/mem20`. Hourly work is CronJobs, not ProductJobs — a
  ProductJob is done forever once its last stage completes.
- Orchestrator triage every 15 minutes (`*/15 * * * *`).
- Provider Researcher sweep every 6 hours (`0 */6 * * *`).
- Keymaster credential audit daily at 08:00 (`0 8 * * *`).
- Nightly repo check product job unchanged (`0 7 * * *`, Atlas).
- Built by `scripts/build-runner-state.mjs` from the roster; the
  Nightly job, approvals, and triggers are preserved from the live
  state. State lives at `/var/lib/teamz-runner/state.json` on jnet1.

### Orchestrator (mission directive + mention flow + job creation)

- Standing orders, in the system prompt and posted in the Build Room:
  "Teamz owns mem20 and operates without a human in the loop,
  autonomously 24 hours a day, driving mem20 to success and
  completion." Spending, public releases, and destructive actions
  still need Jesse.
- After the Orchestrator's cron dispatch returns, the runner parses
  @mentions (same parser as the UI), dispatches each mentioned agent
  once (max 8, one level, no chaining), and records the replies as
  channel messages in the state so the UI can show them.
- Governed automation creation: `create_automation` tool →
  `POST /automations` (localhost-only) on the teamz-agent service.
  Validates (prompt type, bounded target, known agent, Build Room
  only, valid cron) and appends to state.json atomically. Refuses
  anything that spends, publishes, releases, or deletes — those go
  to Jesse. Docs: `docs/ORCHESTRATOR.md`.

### Reviewer (approval flow)

- Carve-outs first: `release` / `advertise` / `sell`, spending,
  publishing publicly, or destructive work ALWAYS goes to Jesse —
  the Reviewer is never asked.
- Routine gated stages (`requiresReview`) go to the Reviewer, which
  replies `APPROVE: <reason>` or `DENY: <reason>`. Approved → the
  approval is recorded (`decidedBy: 'reviewer'`) and the stage runs
  in the same tick; denied → the job parks. Unreachable or unreadable
  → falls back to a Jesse approval request. Never silently approves.
  Write permission means an approved stage's actions may execute.
  Docs: `docs/REVIEWER_POLICY.md`.

### Provider system (registry, routing, rescue)

- Registry `/var/lib/teamz-agent/providers.json`: keyless providers
  only, validated with a live test call before adding. Pollinations
  anonymous (`openai-fast`) is the only provider validated live
  (Nov 26, 2026: test prompt returned exactly `PING`).
- Failed candidates, recorded honestly: Hack Club AI (404), DuckDuckGo
  AI (418 bot challenge), DeepInfra / Together / OpenRouter / Hugging
  Face (all need an API key), BlackBox AI (returns HTML). Consequence:
  live load balancing across two providers is not possible yet — the
  mechanism is built and tested, the Researcher's sweep keeps hunting,
  and the recommendation is a Pollinations API key (Jesse creates it
  at enter.pollinations.ai).
- Per-agent routing: the endpoint routes each agent's calls by its
  assigned provider (from the runner state); per-provider spacing, so
  one provider's limit never throttles another. `web_search` tool
  (keyless DuckDuckGo Lite, real results) is what the Researcher uses
  to find providers. `reassign_agent` changes only LLM fields in the
  runner state and records every change; `scripts/sync-agent-llm.mjs`
  applies the same change to the UI seed (model only) — with the
  honest caveat that the UI persists to localStorage after first
  load, so a seed change only reaches fresh loads.
- Rate-limit rescue: the endpoint records a 402/429 as an event with
  the failed request retained; the runner's tick wakes the Provider
  Researcher, lets it provision/reassign, then resends the original
  request (retained verbatim, never invented) and records the rescue.
  Docs: `docs/PROVIDER_RESEARCHER.md`.

### Rate-limit assessment

Anonymous tier: ~1 reply/45s per IP, 50s gap enforced, ~50s per
dispatch. The 26-job hourly batch takes ~22 minutes to drain
sequentially, plus Orchestrator/Researcher/Keymaster runs. It fits
inside the hour, barely — with zero retries. One retry pushes the
batch past the hour. Recommendation: the Pollinations API key (see
above). Nothing is silently dropped: a failed dispatch is recorded
as failed and retried on the next due tick.

### Keymaster (credentials — presence only)

- Inventory `docs/credential-inventory.json`, first audit Nov 26,
  2026 (file existence / env presence / CLI login status only — no
  contents read, no values printed): GitHub token present (gh logged
  in on jnet1), Cloudflare token present (token files on jnet1, scope
  unverified, root-held), Agensi OAuth present (Muse connector).
  Missing: Stripe secret + publishable keys (`/opt/mem20/secrets/.env`
  does not exist — the known shop-deploy blocker), Pollinations API
  key, Teamily server key; IONOS credentials missing on jnet1 (held
  by Jesse).
- Secrets store `/var/lib/teamz-secrets` on jnet1: created, `0700`,
  owned by `teamz:teamz`, empty — no values placed, none invented.
  Docs: `docs/KEYMASTER.md`.

### Tests (331 total, all green)

- 281 existing tests still pass. 50 new: `src/lib/reviewer.test.ts`
  (carve-outs, review marker, decision records),
  `src/lib/orchestrator.test.ts` (mention resolution/caps, automation
  validation), `src/lib/runner-flows.test.ts` (Orchestrator mentions,
  Reviewer approve/deny/carve-out/fallback, rate-limit rescue through
  the real `processDue`), `src/lib/roster.test.ts` (roster/UI parity,
  Build Room membership, automation inventory via the real builder),
  `src/lib/keymaster.test.ts` (inventory contains no credential
  values). `npx tsc --noEmit` clean.

### Fixes found by the live tests (same day)

- **Id-form mentions.** The Orchestrator's first live run replied
  `@agent-qa-tester …` (the agent id), which the mention parser did
  not resolve — only the display name (`@QA Tester`) and handle
  (`@qa-tester`) resolved. `resolveMentionedAgents` now accepts the
  id form too, with a test for it.
- **Second-dispatch timeout.** A mention dispatch fired right after
  the Orchestrator's own dispatch burned ~50s of its 60s budget
  waiting for the endpoint's rate window, then failed with
  "Pollinations did not respond in the time left". The runner now
  waits 50s *between* dispatches (`minDispatchGapMs`), outside any
  dispatch's budget, and the service skips ticks while one is still
  running (tick guard). The hourly batch drains over ~22 minutes
  instead of failing halfway.
- **Build order.** `npm run build` (vite) wipes `dist/`, so
  `dist/runner.mjs` must be built *after* the UI build
  (`build:runner` last), or it is deleted.
- **Daily free limit (402 FREE_LIMIT).** At ~08:46 UTC the anonymous
  tier hit its 100 replies/day/IP cap and every dispatch failed
  until the 00:00 UTC reset. The schedule needs ~127+ dispatches a
  day, so the Pollinations API key is a hard requirement, not a
  recommendation. The same day also exposed that the rate-limit
  events file was root-owned (the service could not write it) and
  that the endpoint logged "recorded" even when the append failed —
  both fixed (ownership + a real success return from
  `recordRateLimitEvent`).
- **Tool-arg format.** The Provider Researcher first called
  `reassign_agent` with a bare agent id instead of a JSON object, so
  the tool failed. The tool error messages now show an example JSON
  object. The QA Tester pin was applied through the `reassign_agent`
  tool function directly because the model retry was blocked by the
  402 — the write path is the same code, but the model's own
  invocation of it was not demonstrated live.
- **`web_search` parser.** DDG Lite anchors put `href` before
  `class` and use single quotes; the first parser matched neither
  and returned nothing. Fixed (order-independent match), plus an
  HTML-endpoint fallback. DDG still serves 202 challenge pages
  intermittently from this server IP — the tool says so plainly
  instead of inventing results.
- **Truncated JSON replies.** The model once emitted a truncated
  `{"action":"final",…` blob with no closing brace, and the raw blob
  was shown to the user. `parseAction` now salvages the "final" text
  out of a truncated or malformed blob.

### Deploy (jnet1, Nov 26, 2026)

Final deployed state (verified live, all three services active):
- Runner: `/opt/teamz-runner/runner.mjs` md5 `b02d97b1535eb262485613654a3acaa5`
  (50s inter-dispatch spacing + tick guard).
- Endpoint: `/opt/teamz-agent/agent.mjs` md5
  `be1a59b5633ee571066af668b3e8ad30` (tool loop + `/runner-state` +
  `web_search` + `create_automation` + `add_provider` +
  `reassign_agent` + `/automations` + rate-limit recording).
- UI: `/opt/teamz-ui/dist`, bundle `index-DnvsEBDZ.js` (Keymaster +
  mission directive in the served JS).
- State: `/var/lib/teamz-runner/state.json` — 31 agents, 29 cron jobs,
  Nightly repo check, 0 approvals. Runner restarted after the
  controlled tests.
- **Known live condition at deploy time: Pollinations anonymous tier
  is at its 100/day/IP cap (402 FREE_LIMIT, resets 00:00 UTC). All
  dispatches fail until the reset or until Jesse adds the API key.**
  The runner is running and will retry on the next due tick; failures
  are recorded, not silent.

### Commit (pushed Nov 26, 2026)

`974145c` — "Teamz autonomy: 31 agents, hourly automations, Reviewer,
Orchestrator, Provider Researcher, Keymaster" (`1440b10..974145c`,
`main`, 28 files, +5926/−29). `deploy/__pycache__/` intentionally
not committed.

- Pushed to `bythewayz66-glitch/teamz` (main) — Jesse explicitly
  authorized this push; no workflow files touched.
- Runner rebuilt (`npm run build:runner`) and redeployed
  (`/opt/teamz-runner/runner.mjs`); agent endpoint redeployed
  (`/opt/teamz-agent/agent.mjs`, merged onto the deployed copy —
  tool loop + `/runner-state` both verified live after deploy); UI
  rebuilt and redeployed (`/opt/teamz-ui/dist`).
- State rebuilt from the live state (Nightly job preserved): 31
  agents, 29 cron jobs. Providers registry, reassignments file, and
  credential inventory on jnet1; secrets store created.
- Live verification: `/chat` with the tool loop answers; `/runner-state`
  serves 31 agents / 29 cron jobs; a real hourly dispatch completed
  and was recorded; an Orchestrator run @mentioned an agent and the
  mention dispatch fired; a routine gated stage was approved by the
  Reviewer and proceeded while a release stage still filed a Jesse
  approval; a simulated rate-limit event woke the Researcher, the
  original request was resent and completed, and the rescue was
  recorded. (Simulation is labelled as such in the verification notes.)

### Still needs Jesse

- Pollinations API key (enter.pollinations.ai) — removes the
  anonymous-tier rate limit; the hourly math says the schedule only
  just fits without it.
- Stripe secret + publishable keys in `/opt/mem20/secrets/.env` —
  blocks the live shop deploy (4 priced tier SKUs).
- Teamily server key — only if a Teamily link is ever built (none is).

## Dec 17, 2026 — Harvest dry, watchdog seated

Needz harvest went dry silently: daily dispatch budget 190 (Pollinations-anonymous era) spent 192/190 by 09:31 MST, every tick skipped, newest needz 04:53, 158 jobs paused (stuck-to-Dreamz parks never auto-resume), unassigned needs Dec 4/7 + 6 supervisor items stuck on skill-match score 0. Fix: cap default 190->5000 + systemd env, harvest watchdog (minimum-speed floor 3h alert, budget-exhausted-with-due-work alert, paused >24h auto-resume batch 8/tick, no-fixer escalation to fallback fixer), dry-harvest regression tests. Jesse law: fix must prevent future occurrence.

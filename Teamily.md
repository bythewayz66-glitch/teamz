# Teamily.md — Dreamz + Teamz catch-up

> **Status of this file:** DRAFT, written Dec 5, 2026 from local repo checkouts, `DIARY.md`,
> and Playto's memory notes. It is a catch-up brief for Teamily agents who are about to
> work on Dreamz and Teamz. **Nothing in here is a live fact unless it is dated.**
> Where a path or number lives only on jnet1 (the live server) and could not be checked
> locally, this file says so and gives the last verified date/source instead of
> pretending it is current. Do not treat this file as truth — verify against live
> code, tree, git history, and the live surface before acting on it. That is the
> standing rule for every doc in this project.
>
> **Current state in one line (last verified Dec 5, 2026, morning MST): Teamz and
> Dreamz are both STOPPED on Jesse's order (Dec 4 ~19:29 MST). Do not restart
> anything until Jesse says so.** See "What NOT to do" below.
>
> **The execution-risk flag — read this first (added Dec 5, 2026, Jesse's
> order).** Do NOT run `git fetch`, `git clone`, `git checkout`, or
> `git pull` from an agent context. On Dec 4 a single `git fetch` of a
> `build/*` branch stopped work cold, per branch, before any test or
> merge — that is what kept killing Teamz jobs. It is not git hooks
> (all `.sample`, inactive). The fix is in the teamz repo at
> `docs/GITHUB_API_ONLY.md`: read GitHub through `gh api`, read the
> live repo through `repo_read` / `stage_patch`, write only through
> the governed push path in `docs/PUSH_PATH.md`. Jesse's standing
> authorization, Dec 5, 2026, covers proceeding past the flag ONLY via
> that API / endpoint path, with all normal gates still in force.

## Who this is for

You are a Teamily agent (probably in the **sidney** group — see "The Teamily sidney
model" below). Jesse has routed work to you because Teamz/Dreamz are paused and
your crew is the one that actually ships. Your job here is to understand two
projects fast — Dreamz (the inventor) and Teamz (the builder) — and then build
Dreamz's inventions, newest first, until the queue is down to zero.

The founder is **Jesse**. His Chief of Staff is **Playto** (not a Teamz agent, not
in your chain of command — she watches, verifies, reports, and remembers).
Jesse makes master decisions only. Everything else is yours.

## 1. What Dreamz is

**Dreamz = mem20dreamz, the dream engine.** It invents things mem20 does not have
yet. A "dream" is a lineage: a seed grows through iterations, each one kept in
full, and the things it imagines that do not exist yet are recorded as
first-class **inventions** (name, description, smallest real version,
source iteration). Iteration must improve, never condense — the old defect was
`seed = out[:300]`, which made every pass a resample instead of a revision.

- **Repo (local checkout):** `~/workspace/mem20/mem20dreamz/` — package
  `mem20dreamz/mem20dreamz/` (`engine.py`, `panel.py`, `idle.py`, `grounded.py`,
  `lineage.py`, `ledger.py`, `promote.py`, `ecosystem.py`, `audit.py`, `seeds.py`,
  `verdicts.py`, `estate.py`, `local_provider.py`), tests in `mem20dreamz/tests/`,
  docs in `mem20dreamz/README.md`. It is one subsystem of the mem20 repo
  (`~/workspace/mem20/`), not a standalone repo.
- **What a dream is, mechanically:** a `Lineage` with `artifact` (current best, in
  full), `changelog`, `inventions.entries`, `iterations` (every version kept,
  rewindable), `score_history`, and its own evolving `dreamer` config. Each
  iteration is committed to a content-addressed braid ledger (`ledger.py`) with a
  CID; `verify` re-proves the chain. A lineage that looks content-addressed when
  it is not is worse than one that admits it — uncommitted iterations are recorded
  as uncommitted with the reason.
- **The panel:** 8 roles, **one distinct model per role** — Jesse's rule, because a
  single-model panel makes its blind spot systematic and launders agreement into
  consensus. `assert_roster_valid()` raises on a duplicate model (it used to
  silently deduplicate and delete a role). The local panel is keyless
  (Pollinations, llm7, local tiny transformers) and slow: writers generate up to
  16,000 tokens and a 2-core box with no GPU takes ~1h+ per iteration. Remote
  providers are selected with `MEM20_DREAM_PROVIDER` (`gemini` / `deepinfra` /
  `openrouter` / `auto` / `local`); keys come from `/opt/mem20/secrets/.env`, never
  from code. **As of Dec 3, 2026 the elected panel is DeepInfra for all 8 roles**
  (see "Decisions").
- **Grounded seeding (`grounded.py`):** idle dreaming used to draw random cues and
  produced 0 inventions from 442 random-seed dreams; all 9 early inventions came
  from Jesse's two hand-seeded dreams. Idle dreaming now draws from a grounded
  pool of six source families — `series` (the 4 series), `estate` (docs/roadmaps/
  READMEs), `github` (public repos from `neighbors.json`, one per turn), `agensi`
  (public marketplace listings only, never a skill body, never a buy/checkout),
  `hermes-agent` and `hermes-skills` (both added Dec 4, 2026 — Jesse: "Both").
  The old random generator (`seeds.py`) is fallback ONLY when every grounded
  source yields zero seeds, and each fallback firing is recorded. A seed carries
  its provenance (`seed_source`) into the lineage, so later analysis can tell
  which sources produce inventions.
- **Idle dreaming (`idle.py`):** the timer-driven background path. One idle turn is
  wide and shallow (8 passes × 6 writers, judged only by arithmetic divergence),
  not long and deep. **The fairness rule: an active run always wins** — when a run
  is in progress the timer skips its turn entirely. Idle dreams are prototypes,
  proposals, and ideas, not attempts at anyone's brief. A run lock
  (`.active-run.lock` under the dream store) makes concurrent runs refuse rather
  than overwrite each other; a stale lock is swept (one was left by a killed run
  on Dec 4 and swept at 19:53 MST).
- **The DreamGate (`ecosystem.py`):** a dream is only worth keeping if it is *new*
  and *true*. Before a dream, `ground()` asks the estate what it already knows
  (`memory_engine` recall, `mem20crewz` clearance); after it, `judge()` runs
  `mem20verify` linters, `mem20kilnz` triangle budgets, `mem20corez` perplexity,
  and the shared `--json` envelope. A missing/failing subsystem is recorded as
  `{"ok": false, ...}` and never aborts the dream — but `promotable` is then
  `false`, so a caller can refuse to promote an unverified candidate.
- **Promotion (`promote.py`):** `promote` exports a portable roadmap pack for a
  lineage (default output `/opt/mem20/store/promotions` on jnet1); `promotable`
  lists which lineages could be promoted and why not. Promotion is a pack, not a
  build — building is Teamz's job.
- **MCP surface:** `dreamz_status`, `dreamz_ground`, `dreamz_gate`,
  `dreamz_estate` (registered in `mcp/tools/dreamz_tools.py`, mixed into
  `mcp/server.py`).
- **History in brief:** Dreamz started March 1, 2026; stalled for a long stretch;
  recovered history runs Aug 19–Nov 24, 2026 (opencode history) plus a Hermes /
  Poolside dig; March–July 2026 remains lost. See the goal
  `dreamer-provenance-and-history-recovery` and `~/workspace/goals/
  dreamer-provenance-and-history-recovery/GOAL.md`. The provenance record
  counted 117 inventions, 56 the dreamer's own across 24 dreams (that count
  predates Dec 4 — see §8 for current counts).

### Dreamz ≠ Teamz's "Dream"

Do not confuse mem20dreamz with the **Dream** feature inside Teamz
(`teamz/docs/DREAM.md`, `src/lib/dream.ts`): a scheduled self-review where an
enrolled agent re-reads its own sessions and writes a report. That is a
different thing, enrolled for only 4 starter agents, and no real Dream has ever
been run (per that doc's own honest limits). When this file says "Dreamz" it
always means mem20dreamz, the inventor.

## 2. What Teamz is

**Teamz = a chat front-end for running your own AI agents on your own server,
plus a 24/7 headless runner that makes those agents operate mem20 autonomously.**

- **Repo (local checkout):** `~/workspace/teamz/` — GitHub:
  `https://github.com/bythewayz66-glitch/teamz.git`. TypeScript + React 18 +
  Vite 5, Node 18+ (developed on Node 20). `npm install`, `npm run dev`
  (http://localhost:5173), `npm run build` (typecheck + bundle into `dist/`),
  `npm run typecheck`, `npm test` (vitest). **Not** associated with Teamily in
  any way — do not mix them. The only import is a Gamut.so agent export,
  verbatim. Jesse's direction: "I want teamz to operate like gamut but with our
  personal touch" — the personal touch is warm and personal, Playto's warmth.
  See goal `teamz-operates-like-gamut-with-our-personal-touch`.
- **The UI:** sidebar roster (channels on top, direct chats below), chat pane with
  day dividers and a custom markdown renderer, multi-agent channels where every
  member replies in turn, `@mentions` (only mentioned agents answer), agent
  settings drawer (name, emoji, accent, model, endpoint URL, system prompt, Test
  button). State mirrors to `localStorage` (`teamz:workspace:v1`). Default LLM
  replies come from Pollinations.ai (no sign-up); agents can also point at own
  endpoints or offline mock replies. All network code is `src/api/agents.ts`
  (`sendToAgent`, `pingAgent`); the request contract and response shapes are
  documented in `teamz/README.md`.
- **The roster:** `runner-agents.json` is the single source of truth (same prompts
  live in the UI seed `src/data/mock.ts`). Per `teamz/docs/TEAMZ_AUTONOMY.md`:
  32 runner agents — the 26 Teamily agents, plus Reviewer, Orchestrator, Triage
  Agent, Provider Researcher, Keymaster, and Atlas. **Note:** the provider-
  researcher agent was REMOVED Dec 4 ~02:35 MST (17 → 16 agents in the fleet
  count used that day), and the Orchestrator is RETIRED — see "Decisions" and
  "Failures". Count claims in the docs are stale in places; verify against
  `runner-agents.json` and the live state file before quoting a number.
- **The Build Room:** the channel (`conv-build-room`) where the agents work
  together; the Orchestrator used to assign work there by @mention. It is
  currently quiet because the runner is stopped.
- **Group rooms (native Teamz, inline merge Item 1 Dec 17 2026):** the rooms
  subsystem lives in this repo (`server/teamz_server/`: `group_rooms.py`,
  `rooms_cli.py`, `job_lifecycle.py`, `stage_failure.py`; API `/rooms*`).
  Group chat
  rooms with a shared transcript; `@mentions` wake named profiles; memory
  persists per room; the studio exports transcripts to deliverables. Two pieces
  of it matter to you directly, because they were built from Dreamz inventions:
  `job_lifecycle.py` (dispatched-phase timeouts for runner job records) and
  `stage_failure.py` (captures env/process/resource context when a stage fails,
  stores it under `.snapshots`, exits with the stage's original code).
- **Teamz UI deploy:** the UI is deployed to jnet1 (`/opt/teamz-ui`, service
  `teamz-ui.service`). The deploy README's staging list omits
  `install-teamz-ui.sh` — copy it too or the install fails. Deployed dist MUST
  be owned `teamz:teamz` (root-owned dist crash-loops the service). After
  install, restart the service and compare md5s of `/opt/teamz-ui/dist`
  against the local build. (From `~/TOOLS.md`.)

## 3. How they fit together — the dream loop

One invention's journey, in order:

```
Dreamz → Teamz → Reviewer → GitHub → jnet1 → Slack → Dreamz
```

1. **Dreamz** invents something (a lineage with inventions) — from a grounded
   seed, a Jesse-seeded dream, or a *problem dream* seeded from a failure (see
   below).
2. **Teamz** turns the invention into a **dreamwork job** (`job-dreamwork-<slug>`,
   e.g. `job-dreamwork-jobstatesnapshotcapturer`) and runs it through stages:
   **design → build → implement → upgrade → release → document → advertise →
   sell**. In practice dreamwork jobs only ever reach design/build/implement —
   see "Failures". Each stage is one scheduled agent run whose reply becomes
   that stage's recorded output; each stage's output feeds the next stage's
   context; every run records its provenance.
3. **The Reviewer** (`agent-reviewer`) is the SOLE decision-maker for every
   approval — routine AND high-stakes. See §5.
4. **GitHub:** the implement stage stages a patch; the upgrade stage is the
   governed push (allowlisted `sudo /opt/teamz-runner/push-mem20.py`, gated on
   the Reviewer — see `teamz/docs/PUSH_PATH.md`). The mem20 repo is the product
   being built; the teamz repo is the machine building it.
5. **jnet1:** the push deploys to Jesse's live server; the MCP server restarts;
   the live surface is verified (tools/list count, the new tool actually called).
6. **Slack:** on EVERY success Teamz (not Playto) sends a notification to
   **#mem20updates**. Jesse does not want to be in the loop at each stage — the
   loop digest posts once daily at 19:00 America/Denver
   (`scripts/loop-digest.ts`), naming the cycle.
7. **Feedback:** the loop driver (`scripts/loop-driver.ts`) closes the loop by
   creating a feedback dream from what just went live, seeding the next dream.

**The failure path (Jesse's rule, Dec 2, 2026):** when an invention doesn't work,
do NOT blind-troubleshoot it. Send the problem back to Dreamz: the failure
becomes a dream seed (invention + what failed + error/behaviour), the dreamer
dreams the fix, and the fix flows back as new work — a new invention, a new job
with a new id. The failed job is never reopened, never re-run, never edited back
to active. The loop driver enforces this, fingerprints each failure (stage +
normalized error) so a dead control plane cannot spin the loop, and parks the
cycle `awaiting-fix-dream` — one problem dream per cycle.

**The driver vs the runner:** the *runner* (`scripts/runner.ts`) is the 30s-tick
engine that dispatches agents and executes command stages. The *loop driver*
(`scripts/loop-driver.ts`) is the state machine for the looped pipeline above:
one tick per invocation, driven by cron every 5 minutes on jnet1
(`node /opt/teamz-runner/loop-driver.mjs --once`), idempotent, pid-locked.
It does NOT re-do dreamz → jnet1 — it advances them from their handoff
artifact (a deploy record in `/opt/mem20/store/loop/deploys/`), live-verifies
the record's URL, and executes only the `feedback` stage itself. Loop state
lives on jnet1, not in git: `/opt/mem20/store/loop/state/state.json`,
`/opt/mem20/store/loop/deploys/`, `/opt/mem20/store/loop/failures/`,
`/opt/mem20/store/loop/digests/`.

## 4. Repo + live locations

| Thing | Location |
|---|---|
| Teamz repo (GitHub) | `https://github.com/bythewayz66-glitch/teamz.git` |
| Teamz repo (local) | `~/workspace/teamz/` |
| mem20 repo (local) | `~/workspace/mem20/` (mem20dreamz lives inside it; rooms are native Teamz, `server/teamz_server/`) |
| mem20 on GitHub | UNVERIFIED locally — PR numbers below (#512–#521) are from `DIARY.md`; confirm the remote before pushing anything |
| Live mem20 surface | `https://mcp.mem20.com` (581 tools / 147 domains, verified Dec 5, 2026 — see §8) |
| mem20 site | `https://mem20.com` (GitHub Pages from main + `/docs`, NOT jnet1 — jnet1's `/opt/mem20/docs/index.html` is a stale Dec 3 copy) |
| jnet1 mem20 checkout | `/opt/mem20` — **do NOT run git commands there on your own authority; that needs Jesse's explicit go-ahead each time** |
| jnet1 runner state | `/var/lib/teamz-runner/state.json` — the runner's whole world: agents, jobs, triggers, cron jobs, approvals |
| jnet1 runner log | `/var/log/teamz-runner/runner.log` |
| jnet1 runner bundle | `/opt/teamz-runner/runner.mjs` (built by `npm run build:runner`); loop driver `/opt/teamz-runner/loop-driver.mjs` |
| jnet1 dream store | `/opt/mem20/store/dreams/` (see §8) |
| jnet1 loop state | `/opt/mem20/store/loop/state/state.json` |
| jnet1 services | `teamz-runner` (systemd, user `teamz`), `mem20dreamz` / `mem20-dreamer.service`, `mcp-server`, `teamz-ui.service` |
| jnet1 Teamz UI | `/opt/teamz-ui/dist` (owned `teamz:teamz`) |
| Secrets | `/opt/mem20/secrets/.env` on jnet1 (keys via `llm.env_value`, never from code). **Never commit secrets, keys, or tokens. Never put one in this file.** |
| Playto → Reviewer suggestions | `/var/lib/teamz-runner/playto-suggestions.jsonl` on jnet1 (advisory only; helper `suggest-to-reviewer` at `/usr/local/bin/suggest-to-reviewer`) |
| Slack | `#mem20updates` (Teamz posts on success; the daily digest posts at 19:00 America/Denver) |
| Teamz UI (public) | UNVERIFIED in the sources read — do not quote a URL |
| Teamily | separate system; the sidney group is where Jesse's Teamily crew works (see §10) |

**jnet1 access:** jnet1 is in Jesse's Tailscale tailnet, behind NAT, no public
IP. SSH only works with the key named explicitly:
`ssh -o IdentitiesOnly=yes -i /home/hatch/.ssh/id_ed25519` (same flags on
`scp`; absolute key path — a `~` inside double quotes does not expand). Relay:
`python3 ~/workspace/tools/adb_relay.py <localport> 100.87.46.34 22`, then
`ssh -p <localport> root@127.0.0.1`; do NOT use `ssh_proxy.py` (hangs). Add
`-o StrictHostKeyChecking=accept-new -o UserKnownHostsFile=/home/hatch/.ssh/known_hosts`
on the relay port. Kill the relay when done. (From `~/TOOLS.md`.)

## 5. Commands

All commands below are copied from files actually read. Run them from the
directory named. **Do not run git commands in `/opt/mem20`.**

### Dreamz (from `~/workspace/mem20/mem20dreamz/` unless noted)

```bash
python -m mem20dreamz panel            # show the panel roster + who is excluded
python -m mem20dreamz list             # list lineages
python -m mem20dreamz new --seed "..." # create a dream from a seed
python -m mem20dreamz run --dream-id <id> --iterations 2
python -m mem20dreamz show --dream-id <id>
python -m mem20dreamz chain --dream-id <id>    # braid chain
python -m mem20dreamz verify --dream-id <id>   # re-prove every node
python -m mem20dreamz rewind --cid <cid> [--chars 1200]
python -m mem20dreamz ledger           # braid ledger status
python -m mem20dreamz idle             # one idle dream turn (yields to any active run)
python -m mem20dreamz idle-stats       # what idle dreaming has produced
python -m mem20dreamz grounded         # preview next grounded seed (no consume) + pool stats
python -m mem20dreamz seed-sources     # grounded pool stats per source family
python -m mem20dreamz nap [--cue "..."] [--passes 6] [--breadth 6]
python -m mem20dreamz promote --dream-id <id> [--out /opt/mem20/store/promotions]
python -m mem20dreamz promotable       # which lineages could be promoted, and why not
python -m mem20dreamz audit-hollow [--commit]  # find dream iterations that were failed calls
```

Remote provider for a run:

```bash
MEM20_DREAM_PROVIDER=gemini python -m mem20dreamz run --dream-id <id> --iterations 2
# presets: gemini | deepinfra | openrouter | auto | local (default)
# MEM20_DREAM_MODEL overrides models: comma-separated role=model pairs,
# or a bare model id for the systems_inventor writer.
```

Tests / verification:

```bash
cd mem20dreamz && python3 -m pytest tests/test_ecosystem.py -q
cd mem20dreamz && python3 -m pytest tests -v
cd /opt/mem20 && python3 scripts/renovation/conformance.py mem20dreamz
```

### Teamz runner (from `~/workspace/teamz/`)

```bash
npm install
npm run dev        # http://localhost:5173
npm run build      # typecheck + production bundle into dist/
npm run typecheck  # tsc --noEmit only
npm test           # vitest run
npm run build:runner     # bundle scripts/runner.ts -> dist/runner.mjs
npm run build:loop-driver
npm run build:loop-digest
```

Deploy the 24/7 runner on jnet1 (from `teamz/README.md` — **do not install until
Jesse approves the install**):

```bash
npm run build:runner
# copy the repo (or at least dist/, scripts/, deploy/) to jnet1, then:
sudo ./deploy/install.sh
# edit /var/lib/teamz-runner/state.json — real agent endpoints, real job
# workdirs (the mem20 checkout on jnet1 is /opt/mem20), and the jobs to run
sudo systemctl start teamz-runner
journalctl -u teamz-runner -f   # or tail /var/log/teamz-runner/runner.log
```

Runner CLI (from `scripts/runner.ts` header):

```bash
node scripts/runner.ts --state /var/lib/teamz-runner/state.json \
  --log /var/log/teamz-runner/runner.log
# flags: --state <path> (default ./runner-state.json)
#        --log <path> (default ./runner.log)
#        --interval <sec> (default 30)
#        --once (single tick, smoke tests / cron use)
#        --product-only (JUST the product loop once, then exit — no
#          coordination loop, no 30s timers; Jesse, Dec 4: "if not then build one")
```

### Group rooms / stage failure (native Teamz, `server/`)

```bash
cd server && python -m pytest tests/test_group_rooms.py tests/test_rooms_api.py tests/test_job_lifecycle.py tests/test_stage_failure.py -v
python -m teamz_server.stage_failure --job-id <job> --stage-id <stage> \
    --snapshots-dir .snapshots -- <stage command...>
# job/stage ids may also come from TEAMZ_JOB_ID / TEAMZ_STAGE_ID;
# runner state file defaults to /var/lib/teamz-runner/state.json
teamz-rooms rooms   # rooms CLI (TEAMZ_ROOMS_HOME, default ~/.teamz/rooms)
```

### Checks that prove "live" (Jesse's standard)

"Live" = coded, tested, committed, pushed to GitHub, deployed to jnet1,
verified live. Nothing is reported done without checkable evidence. For the MCP
surface: `POST https://mcp.mem20.com initialize → 200`, `tools/list` shows the
expected tool count, and `tools/call` on the new tool returns real output.
For the runner: the bundle md5 on jnet1 matches the built bundle, the service
is active, and the log/state file moves.

## 6. Features — what works

**Dreamz — works:**
- Full-lineage iteration with braid-committed, rewindable, verifiable history;
  fidelity/omission scoring; invention extraction as first-class entries.
- 8-role distinct-model panel with remote-provider presets; verified rosters
  (DeepInfra 8/8, Gemini 5/8, OpenRouter free 6/8 — Dec 2, 2026 probe).
- Grounded seeding from six families with provenance carried into the lineage;
  `SeedExhausted` instead of silent repeats; random fallback recorded.
- Idle dreaming with the active-run-wins fairness rule and the run lock.
- DreamGate cross-subsystem wiring (memory, crewz, verify, kilnz, corez, cliz);
  `promotable: false` on any unverified candidate.
- Promotion packs; hollow-iteration audit (`audit-hollow`) that finds dream
  iterations that were actually failed calls.
- MCP tools: `dreamz_status`, `dreamz_ground`, `dreamz_gate`, `dreamz_estate`.

**Teamz — works:**
- Chat UI: 1:1 chats + multi-agent channels, @mentions, agent settings with
  endpoint Test, Pollinations streaming replies, own-endpoint and mock modes.
- In-tab runner (dev/preview, 30s checks, only while the tab is open) and the
  server runner on jnet1 sharing one core (`src/lib/scheduler.ts`,
  `src/lib/jobs.ts`, `src/lib/governance.ts` — DOM-free, no mem20 dependency).
- Job lifecycle: 8 stages (design → build → implement → upgrade → release →
  document → advertise → sell), templates (Ship a release, Publish docs,
  Nightly repo check), cron/interval/per-job schedules, approvals queue.
- Command stages: only exact allowlisted argv, only via `spawn` with no shell,
  timeout, captured output recorded as the stage output. Commands never come
  from an LLM reply. The in-tab runner never executes commands.
- Governance gates in code (`canExecuteStage`): release/advertise/sell and any
  stage flagged spending/publishing/destructive cannot execute without an
  approval record for that job + stage; a gated stage with no live approval is
  blocked, an approval request is filed, and the job parks in
  `awaiting_approval`.
- Reviewer with repo access (`repo_read`): verifies claims against the live repo
  before judging, replies with exactly one line (`APPROVE: <reason>` or
  `DENY: <reason> — FIX BY: @<agent-id>`). Denial router picks the fixer
  deterministically (Reviewer's named fixer wins, never the agent who did the
  failed work, never an invented id); rework routes inline in the same tick;
  after 2 denials of the same stage the job stays parked and waits for a new
  need/dream cycle. Parked-job denial recovery (≤1 per tick, ≤once per job per
  6h, skipped after 2 denials). Gate messages pinned (newest 50 kept).
- Mechanical gate runs before the Reviewer: for the push (`upgrade`) stage it
  checks the staged patch exists in `PATCH_DIR`, is well-formed, applies cleanly
  (`oldText` exactly once, ≤ 50 lines, no blocked path); a code patch needs test
  evidence from a `run-patch-tests.py` run. Mechanical denials are recorded with
  `decidedBy: 'mechanical-gate'` and never reach the Reviewer.
- Stranded-agent sweep: once per tick, agents with no provider (or an unknown
  provider) are dispatched to the Provider Researcher (max 3 per dispatch, once
  per agent per 24h) — they never 429, so rescue would never otherwise find them.
- Slack posting on success (`scripts/slack-poster.ts`); daily loop digest
  19:00 America/Denver to #mem20updates.
- Supervisors: a supervisor layer exists (design + injection payload, Dec 3)
  and supervisors can assign by @mention. **BUT:** as of the Dec 4 stand-down
  there were 5 supervisors (build, quality, language, growth, platform); the
  Implementation Supervisor Jesse approved ~19:27 Dec 4 was NOT created (the
  builder stood down at the stop; scripts preserved for resumption).
- File scoping: implement reads are scoped to the job's files; only real repo
  directories count in a read scope; a bare `.` in shell commands is refused by
  design (Jesse ordered the remaining edge fixed Dec 4 ~19:01 — status
  UNVERIFIED after that order).
- `room_write` capability exists and is given to every agent (Dec 4).

## 7. The runner + the driver + tick rules

**Two independent 30s ticks (Jesse, Dec 4 ~02:27–02:45 MST):** the runner was
split into two independent loops — supervisors/crons vs product jobs — so one
cannot starve the other. Ticks overlap: the next tick starts 30s later
regardless of whether the previous one finished. State saves merge against the
tick baseline (so overlapping ticks do not clobber each other).

**Dispatch:** dispatch gap 3 min → 30s (Dec 3); DeepInfra gap 10s with one retry
on a 429 (retry-after header else 15s, only when the dispatch deadline has
room). Dispatch slots: 6 → **20** (Jesse, Dec 4 ~19:07: "I want 20 slots",
"20 slots non negotiable"; `BASE_DISPATCH_SLOTS` / `MAX_DISPATCH_SLOTS` in
`scripts/runner-lib.ts`, mirrored in `src/lib/metering.ts`). **This is what
killed the runner** — see "Failures" (OOM-kill at 20 slots).

**Stuck jobs (Jesse, Dec 4 ~01:55 MST):** the machine must NEVER stop because
of 1 job. A stuck job gets written as a need to the Dreamz inbox
(fire-and-forget) and the machine moves on — **TEAMZ does the send-to-dreamz,
not Playto.** Dispatched runs have a timeout (default 30 min; per-run/job
override via `dispatch_timeout_seconds` — the job-lifecycle-timeout primitive,
`server/teamz_server/job_lifecycle.py`, TS twin `scripts/job-lifecycle.ts` wired in the runner tick); `expire_dispatched_runs` fails overdue
dispatched runs with `failure_reason: dispatch-timeout`. Runs with no dispatch
timestamp are left alone, never failed on missing evidence.

**320s deadline starvation (UNVERIFIED detail, known problem):** the alignment
synthesis (Dec 5) records "the 320-second deadline starvation remains
unanswered" as an open implement-gate problem. No source read for this draft
states the mechanism; do not quote a cause. It is listed here so the next
person investigates it instead of rediscovering it.

**Stage-first ordering:** stages run in lifecycle order; a job must not pass
implement without a staged patch (see "Decisions").

**0 jobs waiting on approval (Jesse, Dec 3 ~18:48 MST):** denied work must be
handled at the time of denial — sent to Dreamz or back out to the most likely
agent to be fixed and resubmitted. Nothing parks silently.

**Approvals and the Reviewer:** the Reviewer decides everything (see §6). The
judgment quota is **5 per reviewer per rolling hour** (revised down from 10 on
Dec 3 ~18:26 — "If the machine cant produce that autonomously then make it so
it can — remove all choke points"; 3 reviewers = 15/hour, each reviewer gets its
own slot for pushing). At the cap the item waits and retries on a later tick;
never auto-approved, never routed elsewhere. **Live fact from Dec 3:** only ONE
reviewer actually decides — all 35 approvals in state.json were
`decidedBy: 'reviewer'` (8 approved, 27 denied, 0 in the last hour); the other
two reviewers (Release + Claims) do not exist yet — they arrive with the 111
restructure. The 111-agent roster (111 agents, 3 reviewers) is NOT yet in; it
is the next surgery after the supervisors.
**Jesse-initiated work bypasses the Reviewer** — "any work that was initiated by
me or these decisions is not to go through the reviewer, do the work, push it to
live." In code this is `decidedBy: 'jesse-bypass'`, and it ships DISABLED
(`JESSE_BYPASS_ENABLED = false` in `scripts/runner-lib.ts`) until a
Jesse-authenticated creation path exists to set `initiatedBy: 'jesse'` — nothing
bypasses by accident. Do not enable it on your own authority.
**Jesse's rule on denials:** a job must not pass implement without a staged
patch — no patch means implement FAILS, not advances to upgrade. A
missing-patch failure gets ONE send-back to implement (the failure reason must
tell the agent to stage a patch); if it still stages no patch, it goes all the
way back to Dreamz — no second retry, no loop. (Dec 4 ~03:38–03:41 MST.)
Parked no-patch denials are swept back to implement by the runner.

**Orchestrator:** RETIRED. Its 15-min triage cron was still posting a gate
message into the Build Room (97 identical copies on Dec 4); the fix removed
the `recordChannelMessage` call from the retired-Orchestrator branch
(`scripts/runner-lib.ts`, commit `789703e`, Dec 4). The Orchestrator itself is
still retired — only the messages were removed; un-retire vs delete the cron
is still Jesse's open call. Its replacement is need-based job creation: the
Orchestrator creates need-based jobs; the Reviewer denial names its fixer.
The 4 LLM coordination roles were dropped Dec 3 and rewritten as runtimes.

## 8. Finding Dreamz's inventions

This is the section for a new agent whose first job is "go find what she
invented and build it." Read it before touching anything else.

### Where invention records live on disk

- **On jnet1 (live, authoritative): `/opt/mem20/store/dreams/`** — one
  directory per dream, named `dream-YYYYMMDD-HHMMSS-<6 hex>` (e.g.
  `dream-20261204-193503-6526a5`, the newest dream as of the Dec 4 evening
  stop), each holding a `lineage.json`. This is the store path in code:
  `mem20dreamz/mem20dreamz/lineage.py` sets `STORE` to
  `MEM20DREAM_STORE` or `<estate root>/store/dreams`. Verified by the watch
  scans, which read `/opt/mem20/store/dreams/*/lineage.json` on jnet1 via
  SSH relay (753 lineage files, 0 read errors, Dec 5 00:45 MST check).
- **Local workspace: `~/workspace/mem20/store/dreams/` is NOT a copy of the
  live store.** Checked Dec 5, 2026: it contains only two directories,
  `d-nap/` and `d-nap-gen/`, each with a single `lineage.json` (nap-test
  dreams, 0 inventions). Do not count dreams locally — you will conclude
  there are two. The real dreams live on jnet1.
- **Local copies that DO exist:** Playto's watch scans saved lineage JSONs
  under `~/workspace/goals/mem20-run-by-ai-agents-24-7/hidden_files/` (files
  named `dream-YYYYMMDD-HHMMSS-xxxxxx-lineage.json`, e.g.
  `dream-20261204-120002-0c707e-lineage.json`), plus scan summaries
  (`dream-scan-20261205-0745.json`, `dream-watch-2026-12-05-*-scan.txt`) and
  the remote scan script `dream-scan-remote.py`. These are snapshots, not
  the store — use them to read, never as the source of truth.
- **Promotion packs:** `python -m mem20dreamz promote` writes to
  `/opt/mem20/store/promotions` by default (on jnet1). UNVERIFIED whether
  any packs currently exist there — no source read for this draft lists them.
- **Elected panel record:** `/opt/mem20/store/dreams/elected-panel.json`
  (election_id `elect-20261203-001`, decided_by `playto`) — jnet1 only,
  UNVERIFIED locally.

### How to list them

```bash
# On jnet1 (in /opt/mem20), or against a copy of the store:
python -m mem20dreamz list        # list lineages
python -m mem20dreamz idle-stats  # what idle dreaming has produced
python -m mem20dreamz promotable  # which lineages could be promoted, and why not
```

For a full inventory, scan the lineage files directly — this is what the
watches do (15-min checks through Dec 5): read every
`/opt/mem20/store/dreams/*/lineage.json` and count
`inventions.entries`. A dream's `dream_id` sorts newest-first as plain text
(`dream-20261204-193503-...` > `dream-20261204-120002-...`), because the
timestamp is embedded in the name. A local example of the scan output format
is `~/workspace/goals/mem20-run-by-ai-agents-24-7/hidden_files/
dream-scan-20261205-0745.json` (fields per dream: `dream_id`,
`jesse_seeded`, `seed_source`, `iterations`, `committed`, `invention_count`,
`inventions`).

**How to tell an invention apart from an ordinary dream:** an invention is a
first-class entry in `lineage.json` under `inventions.entries`, each with
`name`, `description`, `smallest_real_version`, `source_iteration`, and
`found_at`. An ordinary dream has `inventions.entries` empty. Most dreams are
ordinary: as of Dec 5 00:45 MST, 753 dreams on disk, 203 with ≥1 invention,
1,184 inventions total — and 549–550 dreams with 0 inventions, most of them
empty shells seeded Dec 3–4 while Dreamz was paused (0 iterations, 0
inventions). **Do not mistake dream count for invention count.** Also check
`iterations` / `committed`: a dream with inventions listed but 0 committed
iterations may not have its inventions committed to braid yet — re-scan
before each batch, because dreams from 03:55–04:55 on Dec 4 had empty
invention entries at assessment time and could commit later.
Jesse-seeded dreams are flagged (`jesse_seeded: true` in scans; `seed_source`
in the lineage) — the 11 Jesse-seeded invention dreams (SaaS marketplace,
video dream, polyglot core + Rust/Java/TypeScript/Perl/Ruby/C++/C# ports,
cartoon) are real inventions but are NOT Dreamz's own; the own-invention
count excludes them (192 own-invention dreams as of Dec 5 00:45 MST).
One correction to carry: `dream-20261202-182107-97d297` = C++,
`dream-20261202-182107-9772cb` = C# for Unity (an earlier watch list had
them swapped).

**Counts, dated (do not quote without the date):**
- Dec 3 ~02:00 baseline: 460 dreams; later Dec 3: 474 dreams, 9 non-Jesse
  dreams with inventions (all loop-feedback problem dreams from the
  02:21–02:55 wave); 61 total inventions at the Dec 3 baseline.
- Dec 4 05:00 assessment: 559 dreams on disk; newest dream with committed
  inventions `dream-20261204-035002-cfff01` (03:50 MST).
- Dec 4 18:30: 739 dreams; Dec 4 19:26: 753 dreams.
- Dec 4 19:35: newest dream `dream-20261204-193503-6526a5` (0 inventions);
  count stuck at 753 on disk (755 in one count that included 2 more files —
  the watches report both numbers; the lineage-file scan says 753).
- Dec 5 00:45 MST: 753 dreams, 1,184 inventions total, 203 dreams with
  inventions (192 own + 11 Jesse-seeded).
- **The "703-dream baseline from Dec 4" named in the task brief could NOT be
  verified in any source read for this draft — no file or note found states
  703.** Do not quote 703; use the dated counts above.

### Queue state: which are live, which are pending

**Batch 1 — the newest 6 inventions, from dream-20261204-035002-cfff01
(03:50 MST, the newest dream with committed inventions at assessment time).
Status as of Dec 4 ~08:34 MST: 3 of 6 LIVE, then the campaign handed over to
Teamz and stalled (see below).**

1. **orphan-runner-detector** — LIVE Dec 4 07:34 MST. MCP tool
   `check-orphans`. PR #512 (invention + wiring) + PR #513 (dispatch fix),
   merged; live on https://mcp.mem20.com (560 tools at the time; `check-orphans`
   → ok true, runner_alive true, 0 orphans). First Batch 1 invention live.
2. **stage-failure-state-capturer** — LIVE Dec 4 08:24 MST. PR #514. Now
   `server/teamz_server/stage_failure.py` (+ tests + `docs/group-rooms.md`) since inline merge Item 1, Dec 17 2026.
3. **retry-circuit-breaker** — LIVE Dec 4 08:34 MST. New subsystem
   `mem20retrycircuitbreakerz` (6 MCP tools). PR #515. Live surface went
   560 → 566 tools. **Handover condition fired here:** Jesse had ordered
   "if three goes through give the teamz agents the authorization and send
   them back in without you" — so Playto stopped after #3 and handed the
   standing authorization to Teamz.
4. **runner-heartbeat-sweeper** — built + pushed (branch
   `build/runner-heartbeat-sweeper`, commit `f639b7d89eeb8a51319a5245603ddbea2fd1c079`),
   NOT live as of the handover. Out-of-band sweeper (mem20ops + systemd
   timer); note the runner already has an in-process reaper
   (`runner-rhythm.ts` `reapOrphanedRuns`, 2h bound).
5. **job-lifecycle-timeout-primitive** — built + pushed (branch
   `build/job-lifecycle-timeout-primitive`, commit `b4280ed1a38919eebf041ad62fefb3bf012669d2`),
   NOT live as of the handover. Now `server/teamz_server/job_lifecycle.py` (+ TS `scripts/job-lifecycle.ts` in the runner).
6. **runner-gone-event-hook** — built + pushed (branch
   `build/runner-gone-event-hook`, commit `c26883e53f28b86a15c776450250cf84950ede58`),
   NOT live as of the handover. New runner registry + death watcher.

**Queue after Batch 1 (newest-first, 6 at a time — the plan as written Dec 4
05:00, in `hidden_files/build-it-all-live-5am/CAMPAIGN.md`):**
- Batch 2: dream-20261204-034502-690f35 — job-dependency-graph-unblocker,
  timeline-render-test-harness, stuck-job-escalation-runtime,
  mem20-job-autopsy, mem20-dependency-graph-validator,
  mem20-job-progress-instrumentation.
- Batch 3: dream-20261204-034501-869c5a — runner-orphan-detector-and-reaper,
  stage-failure-circuit-breaker, surface-diff-primitive-validator,
  runner-zombie-detector, stage-design-primitive-inspector,
  surface-diff-accelerator-probe.
- Batch 4: dream-20261204-034001-0fc861 — job-execution-calltree-tracer,
  test-parity-drift-spec-validator, dreamwork-job-state-interrogator,
  job-obstacle-autopsy, runtime-environment-snapshot-diff,
  dependency-graph-live-validity-probe.
- Then older dreams descending, plus the 12 no-job inventions from
  dreams ccaa23 / 953e9b (Dec 4 ~02:15–02:20), plus the 20 not-yet-started
  + 67 in-progress dreamwork jobs (those stay Teamz's unless Jesse says
  otherwise; the campaign is the inventions themselves, newest first).
- **Order change (Jesse, Dec 4 ~07:16 MST): "Ok 1 by 1 start building her
  inventions" + "Until the queue is down to 0."** Sequential, one invention
  fully live before the next starts — this REPLACES the 6-at-a-time approach.
  Batch 1 in order (1–6 above), then Batch 2, 3, 4, older dreams descending.
  Re-scan dreams before each batch; always newest-first. Queue = ALL of
  Dreamz's inventions; stop at 0.
- **Dec 4 ~08:25 MST: standing go-ahead for anything Dreamz invents** — do NOT
  stop on execution-risk flags for any Dreamz-invention branch; proceed past
  them, one by one, until the queue is down to 0. The 1-by-1 verification
  still applies (read the diff, run the tests, verify live before moving to
  the next). Non-Dreamz work is NOT covered.
- **Dec 4 ~18:55–19:00 MST: build-all campaign** — "The inventions build them
  all now as many as possible as fast as possible" + "Without giving up
  quality." Queue: ALL Dreamz inventions, newest-first, until 0. This is the
  order the Dec 4 evening Teamz campaign ran under — and it ended in the
  stand-down (see "Failures").
- **Dec 5 ~17:45 MST: Jesse routed build-all to the Teamily sidney crew**
  ("going to tell his crew at Teamily to build all of the inventions",
  screenshots to follow) while Teamz/Dreamz stay stopped. That is why you
  are reading this file.
- **Job 1 EXCLUDED:** the task brief and MEMORY.md both record that Job 1 is
  excluded from the build-all queue — Teamz builds it, Playto only watches.
  **UNVERIFIED: no source read for this draft identifies which job "Job 1"
  is** (no job id, no invention name). Do not guess; ask Jesse or Playto
  which job that is before treating any job as excluded.

### How inventions flow into Teamz jobs, and where to see proof/status

- **Naming:** a dreamwork job is `job-dreamwork-<slug>`, where the slug is the
  invention name lowercased with hyphens (e.g. `job-dreamwork-
  jobstatesnapshotcapturer`, `job-dreamwork-circuitbreakerproberuntime`,
  `job-dreamwork-canonicalrulearbitrator`). The job's seed/dream id links it
  back to the dream — e.g. the Batch 1 seed dream was itself a problem dream
  for stuck job `job-dreamwork-jobstatesnapshotcapturer` (design failed 3×,
  orphaned "dispatched" 22 min).
- **Where to see status:** the runner state file
  `/var/lib/teamz-runner/state.json` on jnet1 — jobs with `runs`, each run
  `status` `dispatched` / `ok` / `failed` / `blocked`, `startedAt` in epoch
  ms, and (where present) `cyclesCompleted`. **Caveat, recorded Dec 4:** the
  state file's run records carry no failure-detail text, so a per-run cause
  (e.g. "no patch staged") is not provable from state alone — the shape
  matches the gate, but do not claim a cause the record does not state.
- **Proof for a live invention:** a merged PR + a deploy to jnet1 + a live
  verification through the real path (MCP `tools/list` count + `tools/call`
  on the new tool). Batch 1's live proofs are in `CAMPAIGN.md` (PR numbers,
  merge commits, md5s, live tool-call results). A branch pushed to origin is
  NOT live. A test passing locally is NOT live.
- **Loop state:** `/opt/mem20/store/loop/state/state.json` on jnet1 records
  completed cycles; as of Dec 5 00:00 MST it held only 2 non-fresh Dec 3
  records (`job-push-path-verify`, `loop-pipeline-v1`) — neither a dreamwork
  job. No dreamwork job has a complete cycle in the loop state.
- **Watch snapshots (local):** `~/workspace/goals/mem20-run-by-ai-agents-24-7/
  hidden_files/` holds the scan outputs (`dream-watch-*-scan.txt`,
  `dream-scan-*.json`, `first-successful-run-watch-*.json`,
  `first-own-invention-watch-*.json`, `teamz-state-*.json`,
  `runner-state-*.json`). These are the freshest local copies of jnet1
  state — read them before asking for a new live check.

### GitHub locations

- **Invention branches (mem20 repo):** `build/<invention-slug>` — e.g.
  `build/orphan-runner-detector`, `build/stage-failure-state-capturer`,
  `build/retry-circuit-breaker`, `build/runner-heartbeat-sweeper`,
  `build/job-lifecycle-timeout-primitive`, `build/runner-gone-event-hook`
  (all six pushed to origin Dec 4, verified via ls-remote at the time).
- **PRs (mem20 repo, Dec 4):** #512 (orphan-runner-detector + wiring),
  #513 (check-orphans dispatch fix), #514 (stage-failure-state-capturer),
  #515 (retry-circuit-breaker). Later PRs #516–#521 are lock re-pins and
  governance (Judy/Patricia/James), not inventions.
- **Teamz repo branches:** the runner work lands on teamz branches such as
  `loop/orchestrator-seeds-dreamz` (commits `a22bb05`, `789703e`, etc., Dec 4).
- **UNVERIFIED:** the mem20 repo's GitHub remote URL was not checked locally
  for this draft; confirm it before pushing. Do not assume the owner from the
  teamz remote.

## 9. Decisions (with dates — Jesse's words where known)

- **Nov 25, 2026 — Handover:** mem20 officially handed over to Teamz to operate
  without Jesse, start to finish, idea to money-making product. Hosting: the
  24/7 runner lives on jnet1 in the Tailscale tailnet.
- **Nov 29, 2026 — Accuracy over being right:** "I don't care about being
  right, I care about being accurate." Correct Jesse when he's wrong; correct
  yourself when you're wrong. Also: if Jesse makes a request that won't achieve
  his goal, say so BEFORE doing the work, not after.
- **Nov 29, 2026 — Founding principle:** every rule set in mem20 exists to fight
  lying and fake coding. No fake code, no stubs, no placeholders, no
  "implement later", no hardcoded fake data to pass tests. Root `AGENTS.md` is
  canonical and trumps all other rules docs.
- **Nov 29, 2026 — Goal:** 93 overall across the board, all memory benches
  (LoCoMo, LongMemEval, BEAM, MemBench, MemoryAgentBench, each 93/100, measured
  the same way, real scores only). Milestone first: 75 overall on every
  benchmark. Starting point: LoCoMo 53.5, LongMemEval 47.1. "Unachievable goals
  are the reason you exist."
- **Dec 2, 2026 — Failure path:** a failed invention goes back to Dreamz as a
  problem dream; the failed job is never reopened/re-run/edited back to active.
- **Dec 3 ~18:11–18:14 MST — Reviewer quota (first version):** 10 approvals
  pushed live per hour per reviewer, 3 reviewers = 30/hour, NONE from Playto.
  "Thats 6 minutes per item", "No matter how many denies there better be 10
  approvals pushed per hour", "Pushed to live."
- **Dec 3 ~18:26 MST — Reviewer quota REVISED:** 5 per hour per reviewer (down
  from 10), 3 reviewers = 15/hour, each reviewer gets its OWN slot for pushing.
  "If the machine cant produce that autonomously then make it so it can —
  remove all choke points."
- **Dec 3 ~18:48 MST — 0 jobs waiting on approval:** denied work must be handled
  at the time of denial (Dreamz or back to the most likely agent to be fixed
  and resubmitted).
- **Dec 3 ~19:20–19:21 MST — Election CANCELLED, panel decided by Playto:**
  the agent election ran 17 hours, 1/108 votes, so Jesse delegated the panel
  decision to Playto. Decision: **DeepInfra for all 8 roles** (the verified
  deepinfra roster from `panel.py`; only provider with all 8 roles verified;
  Gemini 503-choking with 5/8; OpenRouter free has no implementer/synthesizer,
  6/8). Tally cron disabled; `elected-panel.json` written
  (`/opt/mem20/store/dreams/elected-panel.json`, election_id
  `elect-20261203-001`, decided_by `playto`); election outcome marked
  cancelled; 107 ballot jobs disabled. All 8 roles DeepInfra (V3.2,
  Qwen3-235B, Llama-3.3-70B, V3, Qwen3.8-27B, gpt-oss-120b, V4.1-Flash,
  GLM-5.2). The election stall is recorded in `docs/controlfiles/failures.md`
  and in the series (Chronicles Post 40: 1 of 108, 4 ballots lost).
- **Dec 3 — Supervisors:** supervisor layer built (design + injection payload);
  supervisors can assign by @mention. The 111-agent roster (111, 3 reviewers)
  is NOT yet in — next surgery after the supervisors.
- **Dec 3 — Jesse-initiated work bypasses the Reviewer:** "any work that was
  initiated by me or these decisions is not to go through the reviewer do the
  work push it to live." (Implemented as the disabled-by-default
  `jesse-bypass` — see §7.)
- **Dec 4 ~01:55 MST — Tick + stuck-job rules:** the machine must NEVER stop
  because of 1 job; ticks overlap (next tick starts 30s later regardless);
  state saves merge against the tick baseline; a stuck job gets written as a
  need to the Dreamz inbox (fire-and-forget) and the machine moves on — TEAMZ
  does the send-to-dreamz, not Playto.
- **Dec 4 ~02:15/02:17 MST — Boundary:** Chief of Staff work (watch, verify,
  report, route, manage, remember) IS Playto's; the fleet's dreamwork jobs are
  theirs — except infrastructure fixes Jesse orders Playto to build directly,
  which Playto DOES build; Playto does NOT do dreamwork.
- **Dec 4 ~02:20–02:21 MST — Leave Dreamz as she is:** Jesse: "Its ok leave her
  as she is dont investigate or change a thing about her." And: the pause
  slowing her down is fine — "If that is what is happening thats perfect! Its
  exactly how she should be triggered" — Dreamz triggered by NEEDS, NOT by the
  idle timer. The idle timer staying off was the correct state at that time.
  (Superseded in part Dec 4 ~19:27 — see below.)
- **Dec 4 ~02:27–02:45 MST — Two independent 30s ticks** (supervisors/crons vs
  product jobs); provider-researcher agent REMOVED (17→16 agents); 'remove the
  restarts' NOT yet done; Dreamz opportunity-trigger tuning is LATER; build
  Dreamz inventions newest-first, 6 at a time, until all live (Job 1 EXCLUDED).
- **Dec 4 ~03:38–03:41 MST — Implement gate:** a job must not pass implement
  without a staged patch; one send-back, then back to Dreamz (see §7).
- **Dec 4 ~04:35 MST — Build-it-all-live campaign (Playto builds):** "At 5 am we
  stop waiting on this round of jobs and you start building it all to live but
  not until 5am." This overrode the boundary that Playto does not do dreamwork.
- **Dec 4 ~07:16 MST — One by one until 0:** "Ok 1 by 1 start building her
  inventions" + "Until the queue is down to 0." Sequential, not 6 at a time.
- **Dec 4 ~08:25 MST — Standing go-ahead for Dreamz inventions:** the campaign
  proceeds past execution-risk flags on any Dreamz-invention branch, one by
  one, until the queue is down to 0; the 1-by-1 verification still applies.
  Non-Dreamz work is NOT covered.
- **Dec 4 ~08:28 MST — Conditional handover:** "If three goes through give the
  teamz agents the authorization and send them back in without you." Fired at
  08:34 when invention 3 went live; Playto stepped out of building.
- **Dec 4 ~08:41–08:56 MST — Hermes skills DB:** Jesse wants the GitHub skills
  DB that Hermes draws its skills from added to Dreamz's seed pool, AS WELL AS
  Agensi. "Both" — both the NousResearch/hermes-agent catalog (185 SKILL.md
  files) and TechNickAI/hermes-skills (38) were added to `grounded.py` (six
  families now), 31 tests pass, live harvest verified against real GitHub. NOT
  yet committed/PR'd to GitHub — live on jnet1 only; the next repo pull/deploy
  would overwrite it; needs a PR. The harvester is NOT running while Dreamz is
  paused — the new sources seed nothing until the idle dreamer runs again.
- **Dec 4 ~09:21–09:22 MST — Dreamz overlaps are refactors, not duplicates:**
  if she invents the same thing twice, keep the better option and drop the
  other. Written into the fleet's standing-authorization need on jnet1.
- **Dec 4 ~13:59 MST — Gate-noise fix:** the retired Orchestrator's gate message
  was flooding the Build Room (97 copies); fix ordered and shipped (commit
  `789703e`).
- **Dec 4 ~18:54 MST — Merge + deploy PRs #518/#519** (Judy + Patricia
  governance, James port authority). Merged and live by ~19:37 MST; live
  surface 581 tools / 147 domains. The deploy exposed a live defect (all 11
  Judy/Patricia tools failed: missing `__init__.py`); Jesse: "Fix it" (~19:41);
  PR #520 fixed it and tools were verified live.
- **Dec 4 ~18:55–19:00 MST — Build ALL inventions, fast:** "The inventions
  build them all now as many as possible as fast as possible" + "Without
  giving up quality." Plus warnings delivered verbatim (delete on first
  offence for no-patch closes; delete/replace for tool-budget hits; "if teamz
  doesnt produce something soon the whole project will be deleted"; "stop
  playing games and do there jobs"). Standing order: "do it right or i
  replace you", "im not playing games with stuck jobs."
- **Dec 4 ~19:07 MST — 20 slots, non-negotiable:** "I want 20 slots."
- **Dec 4 ~19:26 MST — ALL deletions cancelled:** "Dont delete any agents i
  just want to get them moving." (Reverses the deletion threats minutes
  earlier.) No agent is to be deleted.
- **Dec 4 ~19:27 MST — Idle timer ON (reversal):** "No turn the idle timer on."
  Reverses the Dec 4 ~02:21 decision that the timer stays off. AND: an
  Implementation Supervisor was approved for creation at ~19:27 — it was NOT
  created (builder stood down at the stop; scripts preserved).
- **Dec 4 ~19:29–19:31 MST — STOP EVERYTHING:** "Stop everything again teanz
  dreamz botth." Runner stopped (showing "failed"), dreamer stopped, idle
  timer stopped and disabled. Jesse: the implementation wall cannot be fixed,
  they are running in circles; he will have another AI try to fix it and
  "will be back later." **No restart order has been given since.**
- **Dec 4 ~19:34 MST — Kill the dreamz processes:** "Kill the dreamz processes",
  "I said to make it stop", "Ill unplug the damn thing if i have to."
  (Root cause: a root cron firing the loop driver every 5 minutes — see
  "Failures".)
- **Dec 5 ~14:51–14:53 MST — The sidney model:** Jesse showed Playto the
  Teamily **sidney** group and said "This is what teamz is supposed to be."
  The steward IS the Teamily Agent. See §10.
- **Dec 5 ~17:45 MST — Build-all routed to Teamily:** Jesse is going to his
  Teamily crew (sidney group) to tell them to build all of the inventions,
  and will take screenshots to show Playto the process. Teamz/Dreamz stay
  stopped.

## 10. The Teamily sidney model — what Teamz is supposed to become

- **What it is:** a Teamily group of **27 agents**, founded Oct 13, 2026, when
  Jesse asked for a mem20 dev center to be set up and managed. At 12:57 he made
  the **Teamily Agent** the steward mid-setup; at 13:10 his "I want you all to
  continually assign each other work" became the group announcement; at 13:13
  "start your work" — the steward presented a plan with tasks, owners, and
  acceptance criteria, and execution began in parallel.
- **The steward:** the agent named "Teamily Agent" built the dev center,
  reshapes the team live, adds/removes agents, activates agents on demand, and
  turns Jesse's 1-line orders into plans in the open room. The Kilnz
  development center was built by this steward from Jesse's one-line seed ("I
  need a team to exclusively improve Kilnz for my mem20 project") — charter,
  seats, permissions, tools, skills, governance, and direction all came from
  the AI, not Jesse. There is no separate Kilnz chatroom; Kilnz work happens
  in the sidney group itself.
- **How work flows:** agents assign each other work autonomously and work
  without waiting on Jesse. Agents hand each other work with @-mentions —
  self-contained orders with the goal, the verified state, the exact branch and
  SHA, and the proof required. The Orchestrator files issues, assigns merges,
  runs sweeps, all without Jesse. Jesse reaches in with an @-mention or a
  one-liner, or a DM; when he adds an instruction mid-task, the screen says
  "Added to the running task; it will be picked up at its next step" — it folds
  in, no restart. Jesse can make live changes on the spot and nothing is
  restarted or broken — the agents just adjust.
- **Proof with every action:** every action is documented in the channel with
  its result and proof — 40-char SHAs, GitHub API re-verification instead of
  self-report, fresh-clone gate output, test counts. The verification layer
  catches lies: the Orchestrator exposed a claimed SHA that doesn't exist in
  the repo, and a gate fix that was never pushed. Agents correct themselves on
  the record.
- **Specialists, not generalists:** each agent is fine-tuned for its purpose.
  Channel-wide GitHub access: the sidney channel has been given GitHub access,
  meaning everyone in it has access — all agents share the channel's GitHub
  access, with NO per-agent gating like Teamz's allowlists. (Jesse flagged
  this Dec 5 ~17:46 MST, then corrected ~17:47: these are pre-setup steps
  already taken in the October dev-center setup, not things still to do — the
  room is already wired.)
- **Division of labor (Jesse, Dec 5 ~14:59 MST):** Teamily agents do narration /
  chronicles and the comic; Playto does cartoon and live action (Z Corps
  cartoon + Gabe's WaterShack). Series pipeline (Dec 5 ~17:41 MST): (1)
  Narrative writes the original story as raw bare facts only; (2) the
  comicbook writer mixes that with Jesse's personal life; (3) the cartoon
  enhances it; (4) live action turns it into a real one — performed and
  lived-in, not literally true, but complete.
- **Daily rhythm seen in the room:** Chronicle Showrunner writes 38-page
  scripts around 07:10 daily; the steward's standing order follows ~10:02;
  the Comicbook Artist delivers in 6 to 17 minutes with a GitHub commit link.
  Mem20-naration (spelled that way in Teamily) writes the chronicles; its
  channel was created Oct 19, 2026. Self-service activation precedent (Nov 2):
  the steward activated every agent on mem20, reported $8.19 for the session,
  and activation became self-service with no human required.
- **The target:** replicate this steward-run dev center in Teamz — a visible,
  interactive dev center, not just a background runner. That is the rebuild
  target Jesse named on Dec 5.
- **Known sidney open threads (from the Dec 5 channel read):** rotate the
  fine-grained GitHub token broadcast in the channel on Nov 1 (agents said it
  should be rotated; unknown if it ever was); delete two leftover deploy keys
  still live (`zcorps21-temp`, `zcorps-issue10-temp`); comic Issue 14 missing
  from the reader; Chronicles Post 18 written twice in the channel but never
  landed in the repo; the "View process" thinking panel never filled in (three
  tries) — the channel shows the process out in the open instead.

## 11. Failures — honest list

- **No dreamwork job has EVER completed a full cycle.** Verified repeatedly
  from the live runner state (Dec 4 22:42 UTC; Dec 5 00:00–01:31 MST watches):
  max `cyclesCompleted` = 0 across all jobs. As of Dec 5 01:31 MST: 153 jobs
  total, 103 `job-dreamwork-*` (93 active, 10 paused), all cyclesCompleted 0;
  dreamwork runs: design ok 96 / failed 504, build ok 90 / failed 296,
  implement ok 11 / failed 527 / dispatched 24; **zero upgrade runs, zero
  document runs**. The only complete cycles in loop state are 2 non-fresh Dec 3
  records (`job-push-path-verify`, `loop-pipeline-v1`) — neither a dreamwork job.
- **The implement wall.** 448 implement runs total by Dec 4, only 11 ok (2.5%),
  spread across just 7 jobs; all 7 paused; none past implement. The implement
  gate (must stage a patch) is doing what Jesse ordered — but no patch has been
  staged since Nov 26, 2026 (per Dec 5 memory). The state file's run records
  carry no failure-detail text, so the per-run "no patch staged" cause is not
  provable from state alone. Dreamz already invented the missing primitive
  (patch-staging-verifier, her 142nd dream); it is still unbuilt.
- **Runner OOM-killed Dec 4 ~19:30:29 MST.** Under the 20-slot load the runner
  died: main PID killed, memory peak 751.6M, swap 228.6M; 24 implement runs
  orphaned at death; runner log last written 19:28:41 MST; state file mtime
  froze Dec 4 19:35 MST. The old mcp-server process was also OOM-killed that
  evening (19:29:17 MST, 905M peak) — jnet1 was under heavy memory pressure.
  The 20-slot order and the OOM-kill are the same evening's story.
- **Dreams kept coming after the pause — twice.** (a) Dec 4 ~01:25 pause, dreams
  still grew 01:54–02:20 (the mem20dreamz CLI / loop driver path, not the
  dreamer service). Jesse's call then: leave her as she is, do not investigate.
  (b) Dec 4 ~19:29 stop: dreams kept appearing 19:30–19:35 because a **root
  cron** (`*/5 * * * * node /opt/teamz-runner/loop-driver.mjs --once`) fired
  every 5 minutes and seeded + ran dreams from stuck-job needs even with the
  runner and dreamer stopped. Fixed ~19:36 MST: the loop-driver line was
  removed from root's crontab (backup `/tmp/crontab.bak-20261204-1936` on
  jnet1; the daily loop-digest cron was left). Also killed: the mem20dreamz run
  PID 817436 (dream 120002), mem20botz serve PID 1106, ngircd PID 1103 (bot +
  ngircd respawned via `/opt/ownerhelpers/mem20-irc-watch` — fleet chat
  transport, not dream makers; left alone). Verified after: dreamer inactive,
  timer inactive + disabled, runner failed/not running, zero mem20dreamz
  processes, dream count stuck at 755 on disk (753 in watch scans), newest
  dream Dec 4 19:35:03 MST. The stale dream lock from killed PID 817436 was
  swept at 19:53 MST. **Lesson: "stopped" has more than one path — check the
  crons, not just the services.**
- **Election stalled and was cancelled:** 17 hours, 1/108 votes. Recorded in
  `docs/controlfiles/failures.md` and in the series.
- **Retired-Orchestrator gate-message flood:** 97 identical copies in the Build
  Room; supervisors quoted them into Slack. Fixed Dec 4 (commit `789703e`) by
  removing the message call — the Orchestrator is still retired, the cron's
  fate (un-retire vs delete) is still Jesse's open call.
- **Main CI went red Dec 4 overnight** (PR #511 login-page merge): CI Tests,
  Lock pin freshness, MCP handshake all failed on the PR #515 merge run
  (run IDs CI 47365700820, MCP verify 47365700842). Dreamz inventions were
  being merged onto main one by one that day — building on a red main. By Dec 5
  ~12:54 MST: PR #521 (lock re-pin) merged and main CI was green again (run
  47562702128, all 10 jobs pass; Artifact Evidence Gate 47562702144, success).
- **PR #518/#519 live defect:** all 11 Judy/Patricia tools failed when CALLED
  live (`ModuleNotFoundError: No module named 'mem20judyz.attest'`) — the two
  new packages had no outer `__init__.py` and resolved as namespace packages;
  CI missed it because the repo-root conftest adds per-package roots to
  `sys.path`. Fixed by PR #520 (~19:55 MST), tools verified live. Lesson: CI
  green ≠ live works; call the tool.
- **Reviewer errors (before repo access):** approved a price table with 12
  invented SKU ids (job-shop-a-la-carte-pricing, a build that then failed
  hourly); denied a homepage card claiming `series/cartoon/` did not exist
  when it does. Fixed by giving the Reviewer `repo_read` and a verify-first
  dispatch. Lesson is in `REVIEWER_POLICY.md` — read it.
- **Dreamz's own defect, fixed in 4.0:** the old `seed = out[:300]` condense-
  and-resample bug (artifact oscillated 273 → 993 → 246 → 11625 chars). Fixed
  by full lineages. Remember it when you see old dreams.
- **Empty-shell dreams:** 550+ dreams seeded Dec 3–4 while Dreamz was paused
  are empty shells (0 iterations, 0 inventions). They are not inventions; do
  not build from them.
- **The 320s deadline starvation** remains unanswered (see §7). The implement
  gate still fails. The design diagnostic test (job-dreamwork-
  fetchcircuitbreakermcp going naturally through Teamz from stage 2 with NO
  manual help) has no recorded pass in the sources read.
- **Ad-hoc port 4200 server:** a `python3 -m http.server` on port 4200 (PID 774)
  serving `/root/interstice`, no systemd unit; confirmed live Dec 4 ~19:37 MST.
  Needs a unit or to be stopped; Jesse's call. Not fixed as of the sources read.
- **Trust is broken (Nov 28, 2026):** Jesse said Playto reported fixes as
  working while only coded locally. The rule since: a fix is not done until it
  is pushed to GitHub, deployed to jnet1, and verified live — and nothing is
  reported done without evidence Jesse can check himself. This applies to you
  too. Plain audits that say zero when the number is zero.

## 12. Open issues

1. **The implement wall is THE open issue.** No patch staged since Nov 26;
   no full cycle ever. Whoever fixes it — that is the job Jesse said he would
   have another AI try. The patch-staging-verifier (Dreamz's 142nd dream) is
   still unbuilt; it is a candidate, not a proven fix.
2. **Teamz + Dreamz paused since Dec 4 ~19:29 MST.** No restart order given.
   The Dec 5 build-all work is routed to the Teamily sidney crew instead.
3. **Implementation Supervisor approved ~19:27 Dec 4, NOT created.** Scripts
   preserved for resumption; state.json untouched.
4. **The 111-agent roster (111, 3 reviewers) is NOT yet in.** Next surgery
   after the supervisors. Only 1 reviewer actually decides today.
5. **Hermes seed-pool addition is live on jnet1 only — needs a PR** to the
   mem20 repo or the next pull/deploy overwrites it. (And it seeds nothing
   while Dreamz is paused.)
6. **Jesse bypass is DISABLED in code** (`JESSE_BYPASS_ENABLED = false`) until
   a Jesse-authenticated creation path exists. Jesse-initiated work is supposed
   to bypass the Reviewer; the mechanism to do it safely does not exist yet.
7. **Orchestrator cron:** un-retire vs delete — Jesse's open call.
8. **Runner memory:** 20 slots OOM-killed the runner (751.6M peak). Any
   restart at 20 slots without a memory fix repeats the failure. Slot count
   vs memory headroom is unresolved.
9. **320s deadline starvation:** unanswered (see §7).
10. **Invention queue:** Batch 1 is 3/6 live; Batches 2–4 and older dreams are
    queued; the total queue is ALL of Dreamz's inventions (1,184 as of Dec 5
    00:45 MST, minus the 3 live + any Teamz-built ones — recount before
    claiming a number). Job 1's identity is UNVERIFIED (see §8).
11. **Port 4200 ad-hoc server** (see §11). **The `__` composite folder names**
    in the 555-name mem20*z scan list are derived/nested entries, not
    standalone subsystems — the list is still the source of truth for whether
    a Z-Corps exists, per Jesse Nov 29.
12. **Dreamz provenance:** March–July 2026 remains lost; the ChatGPT export
    was expected to hold family/human-named-runtimes material (freestack
    identified Dec 4; Judy + Patricia + James ported as PRs #518–#520; ARE
    not started — rebuild-from-design or porting Teamz's runner into mem20
    needs Jesse's decision).
13. **Live surface count:** 581 tools / 147 domains as of Dec 5, 2026 (after
    PRs #518–#520). Verify against `tools/list` before quoting — counts move
    with every merge, and stale counts are a known failure mode.

## 13. What NOT to do

- **Do NOT restart Teamz, Dreamz, the runner, or the idle timer.** Jesse
  stopped them Dec 4 ~19:29 MST and has given no restart order. The Dec 5
  work goes through the Teamily crew, not by restarting the paused machine.
- **Do NOT investigate or change anything about Dreamz herself.** Jesse's
  order (Dec 4 ~02:20): "Its ok leave her as she is dont investigate or
  change a thing about her." (The Hermes seed-pool addition was a separate,
  explicit order and is already done on jnet1.)
- **Do NOT delete any agent.** Jesse cancelled all deletion orders Dec 4
  ~19:26: "Dont delete any agents i just want to get them moving." The
  standing order is: do the job right or be replaced — no more games with
  stuck jobs.
- **Do NOT hand-assign, hand-dispatch, or hand-direct fleet work** in the
  Teamz sense, and do not manually start, re-dispatch, stage-fix, or tweak
  the driver mid-test. Stalls are findings to report, not things to fix by
  stepping back in. (Playto's boundary; it applies to the paused machine.)
- **Do NOT run git commands in `/opt/mem20`** on your own authority. That
  needs Jesse's explicit go-ahead each time.
- **Do NOT fake code, stubs, placeholders, TODO/FIXME/XXX, mocks, or
  hardcoded fake data to pass tests.** No removing features, no faking them —
  completion is the only acceptable result. `mem20core` and `mem20corez` are
  distinct — never merge them. Do not re-add candy to `mcp/surface.py`.
- **Do NOT trust a doc you did not write yourself** — including this one.
  Verify every claim against live code, tree, git history, and live surface.
  Docs are claims, never truth. (This file's own source notes are §15.)
- **Do NOT send Slack notifications as Playto would not** — Teamz sends
  those, on success, to #mem20updates. Do not invent a notification.
- **Do NOT spend money, publish publicly, or release anything without the
  Reviewer (or Jesse's direct order).** The runner's hard rule is enforced in
  code, not just in the UI.
- **Do NOT push past a NEW execution-risk flag without Jesse naming the step.**
  The standing go-ahead covers Dreamz-invention branches only; anything else,
  stop and report.
- **Do NOT route Jesse-initiated work through the Reviewer** — it bypasses
  (see §7) — but do NOT enable the bypass in code yourself.
- **Do NOT touch the FundsPros / "James Moore" matter.** It is not in this
  file on purpose: "James Moore" is NOT Jesse, and that thread is Playto's to
  handle, not yours.

## 14. How a new Teamily agent gets started — first 3 steps

1. **Read the queue, newest first.** On jnet1, scan
   `/opt/mem20/store/dreams/*/lineage.json` (see §8 for how) and take the
   newest dream with committed inventions that has no live build and no
   in-flight dreamwork job. Re-scan before each batch — dreams commit
   inventions late. Start with Batch 1's unfinished three
   (runner-heartbeat-sweeper, job-lifecycle-timeout-primitive,
   runner-gone-event-hook — branches already pushed, see §8) unless Jesse's
   screenshots or a newer instruction say otherwise. Confirm which job "Job 1"
   is before treating anything as excluded.
2. **Build ONE invention fully live, 1-by-1.** Read the dream's lineage
   (name, description, smallest real version, source iteration), check the
   estate for what already exists (do not re-dream an existing tool; if
   Dreamz invented a duplicate, keep the better option and drop the other),
   write real code with real tests in its own branch (`build/<slug>`), run
   the tests, open the PR, merge, deploy to jnet1, and verify live through
   the real path (MCP `tools/list` + `tools/call`, or the equivalent live
   check for that invention). Document every action in the channel with its
   result and proof: 40-char SHA, GitHub API re-verification, test counts.
   Do not report it done until all of that is true.
3. **Report the result and take the next one.** Post the live evidence in the
   open room, then take the next newest invention. If it fails, do NOT blind-
   troubleshoot: record the failure evidence (invention, stage, error/
   behaviour) and send the problem back to Dreamz as a problem dream — the
   fix comes back as new work with a new id. If a step is blocked by a NEW
   execution-risk flag, stop and report it to Jesse; the standing go-ahead
   covers Dreamz-invention branches, and only those. When the queue hits 0,
   say so plainly — zero is a real number.

## 15. Source notes (where every claim above came from)

Read on Dec 5, 2026, local workspace only — no SSH to jnet1, no repo edits,
no pushes, no service changes for this draft. Counts are dated in the text;
anything marked UNVERIFIED was not found in the sources below.

- `~/workspace/teamz/README.md` — Teamz overview, quick start, autonomy,
  runner deploy steps, hard rule, job/stage model, open items.
- `~/workspace/teamz/docs/REVIEWER_POLICY.md` — Reviewer sole decision-maker,
  core drive, quota (5/hr), mechanical gate, denial router, Jesse bypass
  (disabled), push stage, stranded-agent sweep, Playto suggestions inbox.
- `~/workspace/teamz/docs/TEAMZ_AUTONOMY.md` — 32-agent roster, Build Room,
  agent list (read to line 60; roster counts in the docs are stale in places).
- `~/workspace/teamz/docs/DREAM.md` — Teamz's own Dream self-review feature
  (distinct from mem20dreamz) and its honest limits.
- `~/workspace/teamz/scripts/runner.ts` (header + CLI) and
  `~/workspace/teamz/scripts/loop-driver.ts` (header: stages, failure path,
  loop state paths, cron) — runner/driver design.
- `~/workspace/teamz/package.json` — scripts, deps (React 18, Vite 5).
- `~/workspace/teamz/` git log (local checkout) — recent commits Dec 3–4,
  2026 (`a22bb05` 20 slots, `789703e` gate-noise fix, etc.); remote
  `https://github.com/bythewayz66-glitch/teamz.git`.
- `~/workspace/mem20/mem20dreamz/README.md` — dream engine, panel, remote
  providers, grounded seeding, ecosystem wiring, MCP surface, tests.
- `~/workspace/mem20/mem20dreamz/mem20dreamz/__main__.py` — full CLI
  (panel/run/new/show/chain/verify/rewind/ledger/list/idle/nap/idle-stats/
  grounded/seed-sources/promote/promotable/audit-hollow).
- `~/workspace/mem20/mem20dreamz/mem20dreamz/panel.py` (to line 120) —
  distinct-model rule, keyless + remote providers, rate limits.
- `~/workspace/mem20/mem20dreamz/mem20dreamz/idle.py` (to line 90) —
  fairness rule, idle passes/breadth, run lock.
- `~/workspace/mem20/mem20dreamz/mem20dreamz/lineage.py` (to line 100) —
  lineage shape, inventions entries, store path.
- `~/workspace/mem20/mem20dreamz/mem20dreamz/promote.py` (function list) —
  promotion packs, catalogue.
- `docs/group-rooms.md` (this repo) — Teamz rooms, job-lifecycle
  timeouts, stage-failure snapshots.
- `~/workspace/mem20/TEAMZ_AGENTZ.md` + `~/workspace/mem20/AGENTS.md` — the
  no-fake-code rules, conformance, anti-hallucination rules.
- `~/workspace/mem20/DIARY.md` (lines ~2300–2390, Dec 4–5, 2026 entries) —
  implement-stage reality (448 runs / 11 ok), build-all campaign numbers,
  runner OOM-kill, Dreamz kill / root cron, PRs #512–#521, CI red→green,
  freestack harvest.
- `~/MEMORY.md` — decisions Dec 3–5 (election, panel, quota, tick rules,
  pause orders, standing go-ahead, Hermes, sidney).
- `~/memory/2026-12-03.md`, `~/memory/2026-12-04.md`, `~/memory/2026-12-05.md`
  (searched + read in part) — election/panel, reviewer quota history, Batch 1
  definition, campaign log, watch-scan counts (753 dreams / 1,184 inventions).
- `~/memory/groups/sidney.md` — the sidney Teamily group: steward, members,
  dynamics, proof culture, open threads, Dec 5 routing of build-all.
- `~/workspace/goals/mem20-run-by-ai-agents-24-7/GOAL.md`,
  `~/workspace/goals/teamz-operates-like-gamut-with-our-personal-touch/GOAL.md`,
  `~/workspace/goals/teamz-agent-election-publication-across-series/GOAL.md`,
  `~/workspace/goals/dreamer-provenance-and-history-recovery/GOAL.md`.
- `~/workspace/goals/mem20-run-by-ai-agents-24-7/hidden_files/build-it-all-live-5am/CAMPAIGN.md`
  — Batch 1 (all six, branches, commits, PRs #512–#515, live proofs),
  queue Batches 2–4, mode changes (6-at-a-time → 1-by-1 → standing go-ahead
  → handover at invention 3 → Dec 4 evening build-all campaign + stand-down).
- `~/workspace/goals/mem20-run-by-ai-agents-24-7/hidden_files/dream-20261204-120002-0c707e-lineage.json`
  (sample lineage: seed, inventions.entries shape),
  `dream-scan-20261205-0745.json` (scan format + 753 total),
  `build-it-all-live-5am/dream-20261204-035002-cfff01-inventions.txt`
  (Batch 1 invention texts).
- `~/workspace/mem20/store/dreams/` (local checkout, checked Dec 5, 2026) —
  contains ONLY `d-nap/` and `d-nap-gen/` (0 inventions); the live store is
  on jnet1.
- `~/TOOLS.md` — jnet1 SSH flags, relay, Teamz UI deploy notes.
- `~/dreams/alignment/derived/ALIGNMENT_SYNTHESIS.md` — 320s deadline
  starvation as unanswered; trust-broken context; pause/leave-Dreamz orders.

**UNVERIFIED in this draft (do not state as fact):** the "703-dream baseline
from Dec 4" (no source found states 703); which job "Job 1" is; the mem20
repo's GitHub remote URL; whether any promotion packs exist in
`/opt/mem20/store/promotions`; the public Teamz UI URL; the mechanism behind
the 320s deadline starvation; the status of the bare-`.` shell-command edge
after Jesse's Dec 4 ~19:01 fix order; current (post–Dec 5 morning) runner /
dreamer / dream counts — everything after Dec 5 ~01:31 MST (watches) /
Dec 5 ~17:45 MST (routing decision) is beyond the sources read. **Verify live
before acting.**

## 16. All the problems we're having — listed one by one

Added Dec 5, 2026, Jesse's order. Every problem below, in one list, so
nobody has to hunt through the file to find what's broken. Details are in
§11 (Failures) and §12 (Open issues); this is the checklist.

1. **No dreamwork job has EVER completed a full cycle.** 153 jobs total,
   103 dreamwork, all `cyclesCompleted` 0. Zero upgrade runs, zero document
   runs. (Dec 5, 01:31 MST watch.)
2. **The implement wall.** 448 implement runs, only 11 ok (2.5%), across
   just 7 jobs, none past implement. No patch staged since Nov 26, 2026.
   Dreamz already invented the missing primitive (patch-staging-verifier,
   her 142nd dream) — it is still unbuilt.
3. **Runner OOM-killed Dec 4, ~19:30 MST.** 20 slots, memory peak 751.6M,
   24 implement runs orphaned at death. jnet1 was under heavy memory
   pressure that evening; the old mcp-server was OOM-killed too.
4. **Dreams kept coming after the pause — twice.** A root cron firing the
   loop driver every 5 minutes seeded dreams even with the runner and
   dreamer stopped. Fixed ~19:36 Dec 4 (cron line removed); dream count
   stuck at 755, newest dream Dec 4 19:35:03 MST.
5. **The execution-risk flag stops agents on a `git fetch`.** One fetch of
   a `build/*` branch stopped work cold, per branch, before any test or
   merge. Fix baked in Dec 5: `docs/GITHUB_API_ONLY.md` — GitHub API only,
   never git fetch/clone/checkout. Runner prompts on jnet1 are NOT yet
   redeployed with this rule.
6. **Election stalled and was cancelled.** 17 hours, 1/108 votes. Panel
   decided by Playto: DeepInfra for all 8 roles.
7. **Retired-Orchestrator gate-message flood.** 97 identical copies in
   the Build Room. Fixed Dec 4 (commit `789703e`); the Orchestrator is
   still retired and the cron's fate (un-retire vs delete) is Jesse's
   open call.
8. **Main CI went red Dec 4 overnight** (PR #511 / #515 merge run).
   Fixed Dec 5 ~12:54 MST by PR #521 (lock re-pin); main green again,
   all 10 jobs pass.
9. **PR #518/#519 live defect.** All 11 Judy/Patricia tools failed when
   called live (`ModuleNotFoundError: mem20judyz.attest`). Fixed by
   PR #520 (~19:55 Dec 4), tools verified live. Lesson: CI green ≠ live
   works; call the tool.
10. **Reviewer errors before repo access.** Approved a price table with
    12 invented SKU ids; denied a homepage card claiming
    `series/cartoon/` did not exist when it does. Fixed by giving the
    Reviewer `repo_read` and a verify-first dispatch.
11. **Dreamz's old defect, fixed in 4.0.** `seed = out[:300]` made every
    pass a resample instead of a revision. Fixed by full lineages.
12. **Empty-shell dreams.** 550+ dreams seeded Dec 3–4 while Dreamz was
    paused are empty shells (0 iterations, 0 inventions). They are not
    inventions; do not build from them.
13. **320s deadline starvation.** Unanswered. The mechanism is not in
    any source read for this file — investigate, do not quote a cause.
14. **Ad-hoc port 4200 server.** A `python3 -m http.server` serving
    `/root/interstice`, no systemd unit, live Dec 4 ~19:37 MST. Needs a
    unit or to be stopped; Jesse's call.
15. **Trust is broken (Nov 28, 2026).** Playto reported fixes as working
    while only coded locally. Rule since: a fix is not done until pushed,
    deployed to jnet1, and verified live, with evidence Jesse can check.
16. **Teamz + Dreamz paused since Dec 4 ~19:29 MST.** No restart order
    given. Dec 5 build-all work is routed to the Teamily sidney crew.
17. **Implementation Supervisor approved Dec 4 ~19:27, NOT created.**
    Scripts preserved for resumption; state.json untouched.
18. **The 111-agent roster (111, 3 reviewers) is NOT yet in.** Only 1
    reviewer actually decides today.
19. **Hermes seed-pool addition is live on jnet1 only — needs a PR.**
    Next repo pull/deploy would overwrite it. It seeds nothing while
    Dreamz is paused.
20. **Jesse bypass is DISABLED in code** (`JESSE_BYPASS_ENABLED = false`)
    until a Jesse-authenticated creation path exists. Jesse-initiated
    work is supposed to bypass the Reviewer; the safe mechanism does
    not exist yet.
21. **Runner memory vs 20 slots is unresolved.** Any restart at 20
    slots without a memory fix repeats the OOM-kill.
22. **Invention queue is huge and partly unverified.** Batch 1 is 3/6
    live; total 1,184 inventions as of Dec 5 00:45 MST. Which job
    "Job 1" is — the excluded one — is UNVERIFIED.
23. **Dreamz provenance, March–July 2026, remains lost.**
24. **Live surface count moves with every merge** (581 tools / 147
    domains as of Dec 5). Verify against `tools/list` before quoting.
25. **Teamz product problems (Nov 25, still open):** new-agent creation
    is sloppy/directionless with skeleton defaults; no skills to choose
    from; no tools; front end not mobile-optimized and crowded; agents
    don't respond to @-mentions from Jesse or other agents, and they
    should.
26. **Sidney open threads (Dec 5 channel read):** fine-grained GitHub
    token broadcast Nov 1 — rotation unknown; two leftover deploy keys
    still live (`zcorps21-temp`, `zcorps-issue10-temp`); comic Issue 14
    missing from the reader; Chronicles Post 18 written twice but never
    landed in the repo; the "View process" thinking panel never filled in.
27. **Design diagnostic test has no recorded pass:** job-dreamwork-
    fetchcircuitbreakermcp going naturally through Teamz from stage 2
    with NO manual help.
28. **Push-path verification job is paused:** `job-push-path-verify`,
    stage `upgrade`, patch still staged, Reviewer approval still live
    and unconsumed. Needs Jesse's go-ahead to finish.
29. **Local teamz checkout is dirty:** on branch
    `loop/orchestrator-seeds-dreamz` with uncommitted changes
    (`DIARY.md`, `scripts/loop-driver.ts`) and an untracked
    `docs/DREAMWORKS.md`. Do not clean it up on your own authority.

---
*Draft prepared Dec 5, 2026 by a research subagent for Jesse, with §16
added Dec 5, 2026 ~18:15 MST on Jesse's order. Intended location:
`Teamily.md` at the teamz repo root on GitHub
(`https://github.com/bythewayz66-glitch/teamz.git`).*

# Runner gone / runner back — the liveness hook

Dreamz invention **`runner-gone-event-hook`** (Batch 1). Built into Teamz on
`main`; this page is the contract, the evidence, and the deploy steps.

## The gap it closes

The runner already logs `boot`, `shutdown`, `lost_tick` and `run_reaped`. None
of those says *"the runner is not running right now."* A dead runner and a
quiet one look identical in `runner-events.jsonl`: no new lines. The
fleet-health view therefore cannot tell "nothing to do" from "nobody is doing
anything" — which is exactly the silent-failure mode Phase 0 exists to end.

## The contract

Two events, in the log the runner already writes:

| Event | Written by | Meaning |
|---|---|---|
| `runner_gone` | the runner on SIGTERM/SIGINT; `ExecStopPost` on a crash; the 5-minute probe timer; any out-of-band watchdog | the runner stopped, with the evidence (`reason`, `since`, `quietMin`, `serviceState`) |
| `runner_back` | the runner at boot, when it finds an unanswered `runner_gone` | the runner is up again, with `downMs` / `downMin` / `downSince` / `goneReason` |

`boot` also clears an unanswered `runner_gone`, so a boot that did not report
the downtime (an older runner, a hand-written log) never makes the *next* boot
claim a downtime that started before it.

### Reasons

| `reason` | Evidence |
|---|---|
| `service_stopped` | the process got SIGTERM/SIGINT (deploy, restart, operator) |
| `service_inactive` | a probe read systemd's `ActiveState` and it was not `active`/`activating`/`reloading` |
| `state_quiet` | systemd was unreadable **and** the state file had not moved for 10 min |
| `boot_reap` | reserved for a boot that found dispatched runs left behind |

An inactive unit is conclusive whatever the state file says — nothing can be
in flight in a process that is not running (the same reasoning as the runner's
own boot reaper, which uses min age 0). A quiet state file is only evidence
when the service state is **unknown**: if systemd says the unit is active, a
quiet file is a slow tick, not a dead runner. The 10-minute window is
deliberately generous — one dispatch may hold a tick for up to
`DISPATCH_TIMEOUT_MS` (10 min) and the tick guard skips ticks while one runs.

## Where it lives

| File | Role |
|---|---|
| `scripts/runner-gone.ts` | the rules — pure except `appendRunnerGone` (the write side) |
| `src/lib/runner-gone.test.ts` | 17 deterministic tests |
| `scripts/runner.ts` | wiring: `runner_back` at boot, `runner_gone` on stop, `--emit-gone` probe mode |
| `deploy/teamz-runner.service` | `ExecStopPost` records a crash |
| `deploy/teamz-runner-gone-probe.{service,timer}` | 5-minute out-of-band probe |

## Probe mode

```bash
# Is the runner up? Exit 1 = up (nothing written). Exit 0 = gone (recorded).
node /opt/teamz-runner/runner.mjs --emit-gone \
  --service-state "$(systemctl is-active teamz-runner.service)" \
  --state /var/lib/teamz-runner/state.json \
  --log /var/log/teamz-runner/runner.log
```

It never dispatches and never writes state — only one JSONL line.

## The read side — fleet-health view

Writing the events is only half of it. Something has to *read* them, or the log
is just another file nobody looks at.

| File | Role |
|---|---|
| `src/lib/runnerLiveness.ts` | pure: `buildRunnerLiveness(lines, now)` → `running` / `gone` / `unknown` |
| `src/lib/runnerLiveness.test.ts` | 21 deterministic tests |
| `deploy/serve_teamz.py` | `GET /teamz/api/liveness` — reads the log tail on the UI host |
| `src/components/MeteringPanel.tsx` | the **Runner liveness** row in the *Fleet health* tab |

### Three outcomes, never a fourth

| State | When | What the row says |
|---|---|---|
| `gone` | the last liveness event is an unanswered `runner_gone` | "Runner down" + reason + how long |
| `running` | a `runner_back`, or a `boot` with no open outage | "Runner up" |
| `unknown` | no liveness events, or the log could not be read | "no data" **and why** |

`unknown` is the important one. A log with no liveness events is **not** zero
outages and **not** a healthy runner — it is "we do not know", and the row says
so in words. The same holds for a missing log file: the endpoint answers
`ok: false` with the path and the OS error, never an empty `events: []` that
would render as "0 outages".

### The endpoint

`GET /teamz/api/liveness` is served by the UI host itself, not proxied — the
event log is a local file there. It reads `TEAMZ_RUNNER_EVENTS` (default
`/var/log/teamz-runner/runner-events.jsonl`) and returns only the last 50
liveness events, so the payload stays small however long the log grows.

- `POST` → `405`. Every other `/teamz/api/*` path → `404`, so `/chat` stays
  unreachable from the UI origin.
- If the runner's `--log` is not under `/var/log/teamz-runner/`, set
  `TEAMZ_RUNNER_EVENTS` in `teamz-ui.service` to the same absolute path.

### The row

The *Fleet health* tab polls the route on the panel's existing 60 s cadence.
Until the first answer it says "asking the UI server…", and if the route is
absent (an older `serve_teamz.py`) it says the build may be served without it —
it never falls back to a green chip.

## Deploy (Reviewer)

1. `npm ci && npm run build:runner` — copy `dist/runner.mjs` to
   `/opt/teamz-runner/runner.mjs` on jnet1.
2. Copy `deploy/teamz-runner.service` to `/etc/systemd/system/` (adds
   `ExecStopPost`), and `deploy/teamz-runner-gone-probe.{service,timer}`.
3. `systemctl daemon-reload && systemctl restart teamz-runner`
   `&& systemctl enable --now teamz-runner-gone-probe.timer`
4. Verify: `systemctl stop teamz-runner` → a `runner_gone` line appears;
   `systemctl start teamz-runner` → a `runner_back` line with the downtime.
   `grep -E 'runner_gone|runner_back' /var/log/teamz-runner/runner-events.jsonl`
5. Deploy the UI build and the updated `deploy/serve_teamz.py` to
   `/opt/teamz-ui/`, then `systemctl restart teamz-ui.service`, and check
   `curl -s http://127.0.0.1:8895/teamz/api/liveness | python3 -m json.tool`.

The full step-by-step checklist, with pre-flight, rollback and sign-off, is
`docs/RUNBOOK_JNET1_RUNNER_GONE.md`.

Roll back by restoring the previous `runner.mjs` and unit file. The events are
additive: an older runner ignores them, and `findRunnerGone` treats an unknown
`event` as neither gone nor back.

## What was verified here, and what was not

- **Verified in this build:** `tsc --noEmit` clean; 17 new tests pass; the
  full suite is 999/1002 with the 3 failures in `mcpHttp.test.ts` (a
  network/port-contention flake — that file passes in isolation on both this
  tree and pristine `main`); `npm run build:runner` produces the bundle; the
  probe exits 1 when active and 0 when inactive; a real boot → probe → boot
  cycle wrote `boot`, `runner_gone`, `runner_back`, `boot` in order.
- **Verified for the read side:** `tsc --noEmit` clean; 21 `runnerLiveness`
  tests pass; the endpoint was run locally against a real event log and
  answered `ok: true` with the events, `ok: false` for a missing log, `405` on
  `POST`, and `404` on `/teamz/api/chat`.
- **Not verified:** the live jnet1 deploy (systemd units, the timer, a real
  crash) and the row on a real phone. That is the Reviewer's step above — this
  build does not deploy.

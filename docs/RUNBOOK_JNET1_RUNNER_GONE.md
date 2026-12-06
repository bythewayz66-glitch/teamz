# Runbook — deploy `runner-gone-event-hook` on jnet1

A step-by-step checklist for the Reviewer (or whoever holds jnet1 access) to
take the `runner-gone-event-hook` build from `main` to live on jnet1.

**Status of this document:** written from the repo (`deploy/`, `docs/RUNNER_GONE.md`,
`scripts/runner.ts`). **Nothing in it has been executed on jnet1 by the author of
this runbook.** Every step is a claim about what *should* happen; the verification
step is what turns it into a fact. Do not report the hook live until step 7 passes.

**What this deploys:** two events in the runner's existing JSONL event log —
`runner_gone` (the runner stopped) and `runner_back` (it came back, with the
downtime), plus one new read-only route on the UI server
(`GET /teamz/api/liveness`) that reads their tail. No new service, no schema
change, and the 338 KB agent service is untouched.

**Prerequisite:** Jesse's go-ahead to touch jnet1. Teamz/Dreamz are stopped by
his order (Dec 4 ~19:29 MST); this runbook does not restart the fleet, it only
installs the liveness hook so that when the fleet *is* restarted a dead runner
is visible. If the runner is meant to stay stopped, stop after step 5 and say so.

---

## 0. Pre-flight (read-only, on jnet1)

- [ ] Confirm you are on jnet1 and the runner unit exists:
      `systemctl status teamz-runner.service --no-pager`
- [ ] Record the current state so rollback is possible:
      `cp /opt/teamz-runner/runner.mjs /opt/teamz-runner/runner.mjs.bak-$(date +%Y%m%d-%H%M)`
      `cp /etc/systemd/system/teamz-runner.service /root/teamz-runner.service.bak-$(date +%Y%m%d-%H%M)`
- [ ] Note the current bundle's checksum:
      `md5sum /opt/teamz-runner/runner.mjs`
- [ ] Confirm the event log path the runner will use:
      `echo "${RUNNER_EVENTS_PATH:-/var/log/teamz-runner/runner-events.jsonl}"`
      (the runner defaults to `runner-events.jsonl` next to `--log`; the UI
      server defaults to `/var/log/teamz-runner/runner-events.jsonl` — if the
      runner's `--log` is not under `/var/log/teamz-runner/`, set
      `TEAMZ_RUNNER_EVENTS` in `teamz-ui.service` to the same absolute path.)
- [ ] Confirm the `teamz` user owns the log dir:
      `ls -ld /var/log/teamz-runner`

## 1. Build the bundle (on the build host, not jnet1)

- [ ] `npm ci && npm run build:runner`
- [ ] Record the built bundle's checksum: `md5sum dist/runner.mjs`
- [ ] Copy it to jnet1 (scp with the explicit key — see `Teamily.md` §4):
      `scp -o IdentitiesOnly=yes -i /home/hatch/.ssh/id_ed25519 dist/runner.mjs root@<jnet1>:/opt/teamz-runner/runner.mjs.new`

## 2. Install the bundle

- [ ] On jnet1: `install -o teamz -g teamz -m 755 /opt/teamz-runner/runner.mjs.new /opt/teamz-runner/runner.mjs`
- [ ] Verify: `md5sum /opt/teamz-runner/runner.mjs` matches step 1.

## 3. Install the systemd units

- [ ] Copy the three unit files from the repo's `deploy/`:
      `cp deploy/teamz-runner.service /etc/systemd/system/teamz-runner.service`
      `cp deploy/teamz-runner-gone-probe.service /etc/systemd/system/`
      `cp deploy/teamz-runner-gone-probe.timer /etc/systemd/system/`
- [ ] Confirm `teamz-runner.service` now carries the `ExecStopPost` line:
      `grep ExecStopPost /etc/systemd/system/teamz-runner.service`
- [ ] `systemctl daemon-reload`

## 4. Enable the probe timer

- [ ] `systemctl enable --now teamz-runner-gone-probe.timer`
- [ ] Verify it is scheduled: `systemctl list-timers teamz-runner-gone-probe.timer --no-pager`
- [ ] Run it once by hand and read the result:
      `systemctl start teamz-runner-gone-probe.service; systemctl status teamz-runner-gone-probe.service --no-pager`
      (exit 0 = it recorded `runner_gone`; exit 1 = it found the runner up. Both
      are normal — `SuccessExitStatus=0 1` in the unit.)

## 5. Restart the runner (only if the fleet is meant to be running)

- [ ] `systemctl restart teamz-runner.service`
- [ ] `systemctl status teamz-runner.service --no-pager` → `active (running)`
- [ ] `tail -20 /var/log/teamz-runner/runner.log` → a `boot` line, and a
      `runner back after …` line if an outage was open.

## 6. Test the hook end to end

- [ ] Stop the runner: `systemctl stop teamz-runner.service`
- [ ] Confirm a `runner_gone` line was written:
      `grep runner_gone /var/log/teamz-runner/runner-events.jsonl | tail -1`
      (the SIGTERM handler writes `reason: service_stopped`; `ExecStopPost`
      covers a crash with `reason: service_inactive`.)
- [ ] Start it again: `systemctl start teamz-runner.service`
- [ ] Confirm a `runner_back` line with the downtime:
      `grep runner_back /var/log/teamz-runner/runner-events.jsonl | tail -1`
- [ ] Confirm the order is `… runner_gone … runner_back … boot` (or
      `runner_back` then `boot` — the runner answers the outage before it
      writes its own boot line).

## 7. Verify the fleet-health view sees it

- [ ] Deploy the UI build and the updated `deploy/serve_teamz.py` to
      `/opt/teamz-ui/`, then `systemctl restart teamz-ui.service`.
- [ ] `curl -s http://127.0.0.1:8895/teamz/api/liveness | python3 -m json.tool`
      → `ok: true` and the `runner_gone` / `runner_back` events in `events`.
      If it answers `ok: false` with `No such file or directory`, the path in
      `TEAMZ_RUNNER_EVENTS` does not match the runner's `--log` — fix step 0.
- [ ] Open the Teamz UI → **Usage & health** → **Fleet health** tab → the
      **Runner liveness** row reads "Runner up" (or "Runner down" with the
      reason and downtime if you stopped it again).
- [ ] If the row says "no data — the UI server did not answer
      /teamz/api/liveness", the deployed `serve_teamz.py` is older than this
      build: redeploy it and re-check.

## 8. Rollback

- [ ] Restore the previous bundle:
      `install -o teamz -g teamz -m 755 /opt/teamz-runner/runner.mjs.bak-<stamp> /opt/teamz-runner/runner.mjs`
- [ ] Restore the previous unit:
      `cp /root/teamz-runner.service.bak-<stamp> /etc/systemd/system/teamz-runner.service`
- [ ] `systemctl disable --now teamz-runner-gone-probe.timer`
- [ ] `systemctl daemon-reload && systemctl restart teamz-runner.service`
- [ ] The events are additive: an older runner ignores `runner_gone` /
      `runner_back` lines already in the log, and the UI's `findRunnerGone`
      treats an unknown `event` as neither gone nor back. No log cleanup needed.

## 9. Sign-off

- [ ] Bundle md5 on jnet1 matches the build (step 2).
- [ ] `teamz-runner-gone-probe.timer` is active (step 4).
- [ ] A real stop/start wrote `runner_gone` then `runner_back` (step 6).
- [ ] `/teamz/api/liveness` returns `ok: true` with those events (step 7).
- [ ] The Fleet health tab shows the Runner liveness row (step 7).
- [ ] Record the date, the commit SHA deployed, and the md5 in the channel.

**What is still unverified after this runbook:** the live jnet1 behaviour itself
— the timer firing on schedule over hours, a real OOM/crash producing
`service_inactive` via `ExecStopPost`, and the UI row on Jesse's phone. Those
are only facts once step 6–7 have been run on the host.

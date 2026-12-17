# Teamz group rooms — humans and AI agents side by side

Group chat rooms with a shared transcript. `@mentions` wake named
profiles; unnamed requests parse into plans and route. Memory persists
per room. The studio export turns transcripts into markdown
deliverables. Cleanroom original: no Teamily code, markup, assets, or
marks.

Native Teamz home since inline merge Item 1 (Dec 17, 2026): the rooms
subsystem was rebuilt here and its former mem20-repo location removed,
with every reference updated and no compatibility shim.

## Where it lives

| Piece | Native home |
|---|---|
| Rooms store (sqlite), @mention routing, plan parse, per-room memory seam, transcript export | `server/teamz_server/group_rooms.py` (`Store`, `route`, `mentions`, `parse_plan`, `Memory`, `export_markdown`) |
| Rooms CLI + loopback serve | `server/teamz_server/rooms_cli.py`, entry point `teamz-rooms` (`python -m teamz_server.rooms_cli`) |
| Rooms HTTP API | FastAPI app (`server/teamz_server/app.py`): `GET/POST /rooms`, `POST /rooms/{room}/join`, `POST /rooms/{room}/messages`, `GET /rooms/{room}/history`, `GET /rooms/{room}/export` |
| Job lifecycle timeout primitive | `server/teamz_server/job_lifecycle.py` (+ runner-side TS `scripts/job-lifecycle.ts`, wired in `scripts/runner-tick.ts`) |
| Stage-failure state capturer | `server/teamz_server/stage_failure.py`, entry point `teamz-stage-failure` (`python -m teamz_server.stage_failure`) |
| Tests | `server/tests/test_group_rooms.py`, `test_rooms_api.py`, `test_job_lifecycle.py`, `test_stage_failure.py` |

Data: CLI home `TEAMZ_ROOMS_HOME` (default `~/.teamz/rooms`, database
`rooms.sqlite`); API database `TEAMZ_ROOMS_DB` (default
`~/.teamz/rooms/rooms.sqlite`). The sqlite schema is unchanged from the
former home, so an existing rooms database file opens here as-is —
point the env var at it or move the file; no conversion.

Cross-repo consumers use the HTTP API, not an import: e.g. the shop
provisioning notice posts to `POST /rooms/fulfilment/messages`
(`TEAMZ_ROOMS_URL` on the caller side).

## Job lifecycle timeout primitive

`server/teamz_server/job_lifecycle.py` adds dispatched-phase timeouts
to the Teamz runner's job records (the `/var/lib/teamz-runner/state.json`
shape: jobs with `runs`, a run's `status` of `dispatched` / `ok` /
`failed` / `blocked`, `startedAt` in epoch ms). A run gains
`dispatched_at` and `dispatch_timeout_seconds` (per-run override; a
job-level `dispatch_timeout_seconds` is the per-job default; otherwise
30 minutes). `expire_dispatched_runs(jobs)` is the per-cycle check: it
fails every dispatched run past its deadline (`status` → `failed`,
`finishedAt` stamped, `failure_reason` `dispatch-timeout`). Runs with
no dispatch timestamp are left alone, never failed on missing
evidence. `expire_dispatched_in_state(path)` runs the same check
against a state file and writes it back atomically. `register()`
exports the two MCP tool specs (`job_lifecycle_find_expired_dispatched`,
`job_lifecycle_expire_dispatched`). The runner itself enforces the same
rule natively in TypeScript (`scripts/job-lifecycle.ts`).

## Stage-failure state capturer

A stage that fails repeatedly without capturing why gives the next
retry no more information than the last one.
`teamz_server.stage_failure` wraps one stage command; on a non-zero
exit it captures the immediate context of the stage runner — redacted
environment, live process list, resource usage, and the matching entry
from the Teamz runner state file — tags it with the job and stage ids,
and stores it as JSON under a `.snapshots` directory. It then exits
with the stage's original exit code. A passing stage produces no
snapshot.

```bash
python -m teamz_server.stage_failure --job-id <job> --stage-id <stage> \
    --snapshots-dir .snapshots -- <stage command...>
```

The job/stage ids may also come from `TEAMZ_JOB_ID` / `TEAMZ_STAGE_ID`.
The runner state file defaults to `/var/lib/teamz-runner/state.json`
(`--runner-state` or `TEAMZ_RUNNER_STATE` overrides it; snapshots dir
via `--snapshots-dir` or `TEAMZ_SNAPSHOTS_DIR`). The module also
exports `register()`, which returns the MCP tool descriptor for
`capture_stage_failure_snapshot` so an MCP surface can wire the same
capture in without the wrapper.

## Tests

```bash
cd server
python -m pytest tests/test_group_rooms.py tests/test_rooms_api.py \
    tests/test_job_lifecycle.py tests/test_stage_failure.py -v
```

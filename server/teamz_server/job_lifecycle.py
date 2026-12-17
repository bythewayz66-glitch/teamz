"""Job lifecycle timeout primitive — dispatched-phase timeouts.

Ground facts (verified Dec 4, 2026 against the live Teamz runner):

* The Teamz runner keeps jobs in ``/var/lib/teamz-runner/state.json`` on
  jnet1. A job is a ``ProductJob`` (teamz repo ``src/lib/jobs.ts``): ``id``,
  ``status`` (``active`` | ``paused`` | ``awaiting_approval`` | ``done`` |
  ``failed``), ``currentStageIndex``, ``cyclesCompleted`` and ``runs``.
* The "dispatched" phase lives on a job's *run*, not on the job: a
  ``StageRun`` has ``status`` (``dispatched`` | ``ok`` | ``failed`` |
  ``blocked``) and ``startedAt`` (epoch ms, stamped when the runner
  checkpoints the dispatched run before the stage itself runs).
* The failure this primitive fixes: a run stuck ``dispatched`` for 22
  minutes because the runner that started it disappeared
  (dream-20261204-035002-cfff01, seed job-dreamwork-jobstatesnapshotcapturer).
  Nothing in the runner timed it out, so the stage could never retry.

This module is the primitive, not the sweeper: it adds the fields and the
per-cycle check, and the scheduler calls the check once per tick. The
external sweeper daemon (runner-heartbeat-sweeper, built separately) is
the one that also consults runner heartbeats; this module needs no
heartbeat data — a dispatched run that outlives its timeout is failed
on the clock alone.

Record fields added by this primitive (all plain JSON, so they survive
the state-file round trip unchanged):

* run ``dispatched_at`` — epoch ms the run was dispatched. The live
  runner already stamps ``startedAt`` at dispatch, so when
  ``dispatched_at`` is absent the check falls back to ``startedAt``.
  ``stamp_dispatch()`` stamps both explicitly.
* run ``dispatch_timeout_seconds`` — per-run timeout override.
* job ``dispatch_timeout_seconds`` — per-job default, used when a run
  carries no override.
* ``DEFAULT_DISPATCH_TIMEOUT_SECONDS`` (1800 s / 30 min) — used when
  neither the run nor the job names a timeout.

Backwards compatibility: a run with neither ``dispatched_at`` nor
``startedAt`` cannot be proven timed out, so the check leaves it alone
and counts it as skipped — it never fails a run on missing evidence.
A run whose timeout value is missing, non-numeric, or not positive
falls back to the applicable default instead of crashing the tick.

Wiring (the scheduler call site — NOT wired here, the runner code lives
in the teamz repo, not this one):

* Teamz runner tick (``scripts/loop-driver.ts`` on jnet1, one tick per
  invocation driven by cron): load the state file, call
  ``expire_dispatched_runs(state["jobs"])`` once per tick before the
  job loop, then persist state as usual. Or call
  ``expire_dispatched_in_state(path)`` standalone — it loads, checks,
  and writes the state file back atomically (temp file + rename, the
  same convention the loop driver uses).
* MCP: ``register()`` returns the tool specs; a ``mcp/tools/*_tools.py``
  module adapts them into ``mt.Tool`` entries (this package has no MCP
  dependency, so the specs stay plain dicts with a ``handler`` key).
"""

from __future__ import annotations

import json
import os
import tempfile
import time
from typing import Optional

#: Default dispatch timeout: a dispatched run that has not finished
#: within 30 minutes is presumed orphaned and failed. The seed failure
#: was noticed at 22 minutes; 30 minutes leaves room for a slow but
#: alive stage while still bounding the orphan window.
DEFAULT_DISPATCH_TIMEOUT_SECONDS = 1800

#: Failure reason stamped on a run the timeout check fails.
TIMEOUT_FAILURE_REASON = "dispatch-timeout"


def _now_ms(now_ms: Optional[float] = None) -> int:
    if now_ms is None:
        return int(time.time() * 1000)
    return int(now_ms)


def _dispatch_epoch_ms(run: dict) -> Optional[int]:
    """Epoch ms a run was dispatched, or None when it cannot be known.

    Prefers the primitive's own ``dispatched_at`` field; falls back to
    ``startedAt``, which the live runner stamps when it checkpoints the
    dispatched run. A run with neither timestamp is unprovable and the
    caller must leave it alone.
    """
    for key in ("dispatched_at", "startedAt"):
        value = run.get(key)
        if isinstance(value, (int, float)) and not isinstance(value, bool):
            return int(value)
    return None


def _timeout_seconds(run: dict, job: Optional[dict],
                     default: float) -> float:
    """Effective dispatch timeout for a run: run override, else job
    default, else the passed default. Missing, non-numeric, or
    non-positive values fall back instead of crashing the tick."""
    for source in (run, job):
        if not isinstance(source, dict):
            continue
        value = source.get("dispatch_timeout_seconds")
        if isinstance(value, (int, float)) and not isinstance(value, bool) \
                and value > 0:
            return float(value)
    if isinstance(default, (int, float)) and not isinstance(default, bool) \
            and default > 0:
        return float(default)
    return float(DEFAULT_DISPATCH_TIMEOUT_SECONDS)


def stamp_dispatch(run: dict, *, now_ms: Optional[float] = None,
                   timeout_seconds: Optional[float] = None) -> dict:
    """Stamp a run record as dispatched, at dispatch time.

    Sets ``status`` to ``dispatched``, ``dispatched_at`` to now, and
    ``startedAt`` to now when it is not already set (the live runner
    stamps ``startedAt`` itself; an existing value is evidence and is
    kept). When ``timeout_seconds`` is given it is stored as the run's
    override. Returns the same dict, mutated.
    """
    now = _now_ms(now_ms)
    run["status"] = "dispatched"
    run["dispatched_at"] = now
    if run.get("startedAt") is None:
        run["startedAt"] = now
    if timeout_seconds is not None:
        run["dispatch_timeout_seconds"] = timeout_seconds
    return run


def dispatch_deadline_ms(run: dict, job: Optional[dict] = None,
                         default_timeout_seconds: float
                         = DEFAULT_DISPATCH_TIMEOUT_SECONDS,
                         ) -> Optional[int]:
    """Epoch ms at which a dispatched run times out, or None when the
    run has no dispatch timestamp (unprovable — never a deadline)."""
    dispatched = _dispatch_epoch_ms(run)
    if dispatched is None:
        return None
    timeout = _timeout_seconds(run, job, default_timeout_seconds)
    return dispatched + int(timeout * 1000)


def find_expired_runs(jobs, *, now_ms: Optional[float] = None,
                      default_timeout_seconds: float
                      = DEFAULT_DISPATCH_TIMEOUT_SECONDS) -> dict:
    """Pure per-cycle check: which dispatched runs have timed out.

    ``jobs`` is a list of job dicts in the state-file shape (each with a
    ``runs`` list). Nothing is mutated. Returns::

        {"expired": [summaries], "checked": <dispatched runs seen>,
         "skipped_no_timestamp": <dispatched runs with no timestamp>}

    A summary names the job, run, stage, agent, dispatch time, timeout,
    and elapsed seconds, so the caller can log exactly what timed out.
    """
    now = _now_ms(now_ms)
    expired: list[dict] = []
    checked = 0
    skipped = 0
    for job in jobs or []:
        if not isinstance(job, dict):
            continue
        for run in job.get("runs") or []:
            if not isinstance(run, dict):
                continue
            if run.get("status") != "dispatched":
                continue
            checked += 1
            deadline = dispatch_deadline_ms(
                run, job, default_timeout_seconds)
            if deadline is None:
                skipped += 1
                continue
            if deadline < now:
                dispatched = _dispatch_epoch_ms(run)
                timeout = _timeout_seconds(run, job,
                                           default_timeout_seconds)
                expired.append({
                    "job_id": job.get("id"),
                    "run_id": run.get("id"),
                    "stage": run.get("stage"),
                    "agent_id": run.get("agentId"),
                    "dispatched_at_ms": dispatched,
                    "timeout_seconds": timeout,
                    "elapsed_seconds": (now - dispatched) / 1000.0,
                    "expired_at_ms": now,
                })
    return {"expired": expired, "checked": checked,
            "skipped_no_timestamp": skipped}


def expire_dispatched_runs(jobs, *, now_ms: Optional[float] = None,
                           default_timeout_seconds: float
                           = DEFAULT_DISPATCH_TIMEOUT_SECONDS) -> dict:
    """Per-cycle enforcement: fail every timed-out dispatched run.

    Calls :func:`find_expired_runs`, then for each expired run sets
    ``status`` to ``failed``, ``finishedAt`` to now, and
    ``failure_reason`` to ``"dispatch-timeout"``. The run's ``output``
    is left untouched — the timeout marking is the record, not a
    rewrite of what the stage produced. Returns the same result shape
    as :func:`find_expired_runs`.
    """
    now = _now_ms(now_ms)
    result = find_expired_runs(jobs, now_ms=now,
                               default_timeout_seconds=default_timeout_seconds)
    wanted = {(e["job_id"], e["run_id"]) for e in result["expired"]}
    for job in jobs or []:
        if not isinstance(job, dict):
            continue
        for run in job.get("runs") or []:
            if not isinstance(run, dict):
                continue
            if (job.get("id"), run.get("id")) in wanted:
                run["status"] = "failed"
                run["finishedAt"] = now
                run["failure_reason"] = TIMEOUT_FAILURE_REASON
    return result


def expire_dispatched_in_state(state_path, *, now_ms: Optional[float] = None,
                               default_timeout_seconds: float
                               = DEFAULT_DISPATCH_TIMEOUT_SECONDS) -> dict:
    """Run the per-cycle check against a state file, in place.

    Loads the JSON state file (``{"jobs": [...]}`` at the top level, or
    a bare list of jobs), fails every timed-out dispatched run, and
    writes the file back atomically (temp file in the same directory +
    rename) so a killed tick cannot leave a half-written state file.
    Returns the :func:`expire_dispatched_runs` result. Raises
    ``FileNotFoundError`` when the state file does not exist and
    ``ValueError`` when its shape is not a job list — a missing or
    unreadable state file is a real error, never a silent no-op.
    """
    path = str(state_path)
    with open(path, encoding="utf-8") as fh:
        state = json.load(fh)
    if isinstance(state, dict) and isinstance(state.get("jobs"), list):
        jobs = state["jobs"]
    elif isinstance(state, list):
        jobs = state
    else:
        raise ValueError(f"state file {path!r} has no job list "
                         "(expected {'jobs': [...]} or a bare list)")
    result = expire_dispatched_runs(jobs, now_ms=now_ms,
                                    default_timeout_seconds=default_timeout_seconds)
    directory = os.path.dirname(os.path.abspath(path))
    fd, tmp_path = tempfile.mkstemp(prefix=".job-lifecycle-",
                                    dir=directory)
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            json.dump(state, fh, indent=2)
            fh.write("\n")
        os.replace(tmp_path, path)
    except BaseException:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise
    return result


def _tool_find_expired(arguments: dict) -> dict:
    jobs = arguments.get("jobs")
    if not isinstance(jobs, list):
        raise ValueError("jobs must be a list of job dicts")
    return find_expired_runs(
        jobs,
        now_ms=arguments.get("now_ms"),
        default_timeout_seconds=arguments.get(
            "default_timeout_seconds", DEFAULT_DISPATCH_TIMEOUT_SECONDS))


def _tool_expire(arguments: dict) -> dict:
    state_path = arguments.get("state_path")
    if not isinstance(state_path, str) or not state_path:
        raise ValueError("state_path must be a state file path")
    return expire_dispatched_in_state(
        state_path,
        now_ms=arguments.get("now_ms"),
        default_timeout_seconds=arguments.get(
            "default_timeout_seconds", DEFAULT_DISPATCH_TIMEOUT_SECONDS))


def register() -> list[dict]:
    """MCP tool specs for the timeout primitive.

    Plain dicts (this package has no MCP dependency): a
    ``mcp/tools/*_tools.py`` module adapts each entry into an
    ``mt.Tool`` with the same name, title, description, and
    inputSchema, and calls its ``handler`` with the parsed arguments.
    """
    return [
        {
            "name": "job_lifecycle_find_expired_dispatched",
            "title": "Find Expired Dispatched Runs",
            "description": (
                "Read-only per-cycle check: list dispatched runs whose "
                "dispatched_at + dispatch_timeout_seconds is in the past. "
                "Nothing is mutated; use job_lifecycle_expire_dispatched "
                "to fail them."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "jobs": {"type": "array",
                             "description": "Job dicts in the state-file shape"},
                    "now_ms": {"type": "number",
                               "description": "Epoch ms to check against (default now)"},
                    "default_timeout_seconds": {
                        "type": "number",
                        "description": "Timeout when neither run nor job names one",
                        "default": DEFAULT_DISPATCH_TIMEOUT_SECONDS},
                },
                "required": ["jobs"],
            },
            "handler": _tool_find_expired,
        },
        {
            "name": "job_lifecycle_expire_dispatched",
            "title": "Expire Dispatched Runs",
            "description": (
                "Per-cycle enforcement against a runner state file: fail "
                "every dispatched run past its dispatch timeout "
                "(status failed, finishedAt stamped, failure_reason "
                "'dispatch-timeout') and write the state file back "
                "atomically."
            ),
            "inputSchema": {
                "type": "object",
                "properties": {
                    "state_path": {"type": "string",
                                   "description": "Path to the runner state JSON file"},
                    "now_ms": {"type": "number",
                               "description": "Epoch ms to check against (default now)"},
                    "default_timeout_seconds": {
                        "type": "number",
                        "description": "Timeout when neither run nor job names one",
                        "default": DEFAULT_DISPATCH_TIMEOUT_SECONDS},
                },
                "required": ["state_path"],
            },
            "handler": _tool_expire,
        },
    ]


__all__ = [
    "DEFAULT_DISPATCH_TIMEOUT_SECONDS",
    "TIMEOUT_FAILURE_REASON",
    "stamp_dispatch",
    "dispatch_deadline_ms",
    "find_expired_runs",
    "expire_dispatched_runs",
    "expire_dispatched_in_state",
    "register",
]

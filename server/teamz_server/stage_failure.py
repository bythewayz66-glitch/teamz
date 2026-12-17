"""Stage-failure state capturer (Dreamz invention: stage-failure-state-capturer).

A Teamz stage fails repeatedly without capturing why, so the next retry has
no more information than the last one. This module is the minimal hook that
runs automatically when any stage fails, before retry: it wraps one stage
command, and on a non-zero exit it captures the immediate context of the
stage runner — environment, process list, resource usage, and the matching
entry from the Teamz runner state file — tags it with the job and stage id,
and stores it as JSON under a ``.snapshots`` directory. It then exits with
the stage's original exit code, so a retry sees the same failure the stage
saw. A passing stage produces no snapshot and its exit code passes through
unchanged.

Usage as the first command in a stage run::

    python -m teamz_server.stage_failure --job-id <job> --stage-id <stage> \
        --snapshots-dir .snapshots -- <stage command...>

The job and stage ids may also come from ``TEAMZ_JOB_ID`` and
``TEAMZ_STAGE_ID``. The runner state file defaults to
``/var/lib/teamz-runner/state.json`` and may be overridden with
``--runner-state`` (or ``TEAMZ_RUNNER_STATE``).

Standard library only. A snapshot that cannot be written (bad directory,
unreadable state file, missing ``/proc``) is recorded on stderr and never
masks the stage's original exit code.
"""

from __future__ import annotations

import json
import os
import platform
import pwd
import re
import resource
import subprocess
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Mapping, Optional, Sequence

__all__ = [
    "DEFAULT_RUNNER_STATE",
    "DEFAULT_SNAPSHOTS_DIR",
    "SNAPSHOT_SCHEMA_VERSION",
    "capture_snapshot",
    "collect_processes",
    "read_runner_state",
    "redact_env",
    "register",
    "run_stage",
    "main",
]

SNAPSHOT_SCHEMA_VERSION = 1
DEFAULT_SNAPSHOTS_DIR = ".snapshots"
DEFAULT_RUNNER_STATE = "/var/lib/teamz-runner/state.json"
MAX_PROCESSES = 500
_REDACT_KEY = re.compile(
    r"SECRET|TOKEN|PASSWORD|PASSWD|API[_-]?KEY|PRIVATE|CREDENTIAL|"
    r"AUTH|SESSION|COOKIE|BEARER",
    re.IGNORECASE,
)
_SAFE_NAME = re.compile(r"[^A-Za-z0-9._-]+")


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def _safe_name(value: str) -> str:
    cleaned = _SAFE_NAME.sub("_", value.strip())
    return cleaned or "unknown"


def redact_env(env: Mapping[str, str]) -> dict[str, str]:
    """Return a copy of ``env`` with secret-looking values redacted.

    A value is redacted when its key names a secret (token, password, API
    key, credential, session, cookie, bearer, private key, auth). The key
    itself is kept so the snapshot still shows which variables were set.
    """
    return {
        key: ("<redacted>" if _REDACT_KEY.search(key) else value)
        for key, value in env.items()
    }


def _proc_entry(pid: int) -> Optional[dict[str, Any]]:
    """One process entry from /proc, or None when the process is gone."""
    try:
        with open(f"/proc/{pid}/stat", "r", encoding="utf-8", errors="replace") as handle:
            stat = handle.read()
        with open(f"/proc/{pid}/cmdline", "rb") as handle:
            cmdline = handle.read().decode("utf-8", errors="replace")
        with open(f"/proc/{pid}/status", "r", encoding="utf-8", errors="replace") as handle:
            status = handle.read()
    except (FileNotFoundError, PermissionError, OSError):
        return None
    # /proc/<pid>/stat: pid (comm) state ppid ... utime stime ... rss.
    # comm may contain spaces and parens, so split on the last ")".
    try:
        after_comm = stat.rsplit(")", 1)[1].split()
        state = after_comm[0]
        ppid = int(after_comm[1])
        utime = int(after_comm[11])
        stime = int(after_comm[12])
        rss_pages = int(after_comm[21])
    except (IndexError, ValueError):
        return None
    uid = None
    for line in status.splitlines():
        if line.startswith("Uid:"):
            try:
                uid = int(line.split()[1])
            except (IndexError, ValueError):
                uid = None
            break
    user: str
    if uid is None:
        user = ""
    else:
        try:
            user = pwd.getpwuid(uid).pw_name
        except KeyError:
            user = str(uid)
    page_size = os.sysconf("SC_PAGE_SIZE")
    return {
        "pid": pid,
        "ppid": ppid,
        "user": user,
        "state": state,
        "cpu_seconds": round((utime + stime) / os.sysconf("SC_CLK_TCK"), 3),
        "rss_kb": rss_pages * page_size // 1024,
        "cmd": cmdline.replace("\x00", " ").strip(),
    }


def _processes_from_ps() -> list[dict[str, Any]]:
    """Process list via the ``ps`` command (fallback when /proc is absent)."""
    completed = subprocess.run(
        ["ps", "-eo", "pid,ppid,user,stat,rss,args"],
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    entries: list[dict[str, Any]] = []
    lines = completed.stdout.splitlines()[1:]  # skip the header line
    for line in lines[:MAX_PROCESSES]:
        parts = line.split(None, 5)
        if len(parts) < 6:
            continue
        try:
            pid, ppid, rss_kb = int(parts[0]), int(parts[1]), int(parts[4])
        except ValueError:
            continue
        entries.append(
            {
                "pid": pid,
                "ppid": ppid,
                "user": parts[2],
                "state": parts[3],
                "cpu_seconds": None,
                "rss_kb": rss_kb,
                "cmd": parts[5],
            }
        )
    return entries


def collect_processes(limit: int = MAX_PROCESSES) -> dict[str, Any]:
    """Snapshot the live process list from /proc, falling back to ``ps``.

    Returns ``{"source": "proc"|"ps", "processes": [...]}``; on any failure
    the list is empty and ``"error"`` names what went wrong, so a broken
    collector never breaks the snapshot.
    """
    if os.path.isdir("/proc"):
        entries: list[dict[str, Any]] = []
        try:
            pids = sorted(
                int(name)
                for name in os.listdir("/proc")
                if name.isdigit()
            )
        except OSError as exc:
            return {"source": "proc", "processes": [], "error": str(exc)}
        for pid in pids[:limit]:
            entry = _proc_entry(pid)
            if entry is not None:
                entries.append(entry)
        return {"source": "proc", "processes": entries}
    try:
        return {"source": "ps", "processes": _processes_from_ps()}
    except (OSError, subprocess.SubprocessError) as exc:
        return {"source": "ps", "processes": [], "error": str(exc)}


def read_runner_state(
    state_path: str | Path, job_id: str
) -> dict[str, Any]:
    """Return the runner-state excerpt for ``job_id``.

    The Teamz runner keeps jobs in a JSON list at ``state_path`` (default
    ``/var/lib/teamz-runner/state.json``); each job carries ``id``,
    ``status``, ``currentStageIndex`` and ``cyclesCompleted``. The matching
    job record is returned whole. A missing file, unreadable JSON, or a job
    that is not in the list is reported in the result instead of raising,
    so the snapshot still captures everything else.
    """
    path = Path(state_path)
    if not path.is_file():
        return {
            "available": False,
            "path": str(path),
            "reason": "state file not found",
        }
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except (OSError, ValueError) as exc:
        return {
            "available": False,
            "path": str(path),
            "reason": f"state file unreadable: {exc}",
        }
    jobs: Any = raw if isinstance(raw, list) else None
    if jobs is None:
        if isinstance(raw, dict):
            jobs = raw.get("jobs", [])
        else:
            return {
                "available": False,
                "path": str(path),
                "reason": "state file is not a job list",
            }
    for job in jobs if isinstance(jobs, list) else []:
        if isinstance(job, dict) and str(job.get("id")) == job_id:
            return {"available": True, "path": str(path), "job": job}
    return {
        "available": True,
        "path": str(path),
        "job_found": False,
        "reason": f"job {job_id!r} not in runner state",
    }


def capture_snapshot(
    job_id: str,
    stage_id: str,
    exit_code: int,
    command: Sequence[str],
    snapshots_dir: str | Path = DEFAULT_SNAPSHOTS_DIR,
    *,
    runner_state_path: str | Path = DEFAULT_RUNNER_STATE,
    env: Optional[Mapping[str, str]] = None,
    started_at: Optional[str] = None,
    finished_at: Optional[str] = None,
) -> Path:
    """Capture a failure snapshot and return the path of the file written.

    The snapshot is JSON tagged with the job and stage ids and holds the
    exit code, the command that failed, the redacted environment, the
    process list, resource usage of the finished child, host details, and
    the runner-state excerpt for the job. The file name is
    ``<job_id>__<stage_id>__<utc-timestamp>__<pid>.json`` inside
    ``snapshots_dir`` (created when missing).
    """
    finished = finished_at or _utc_now()
    rusage: dict[str, Any] = {}
    try:
        child = resource.getrusage(resource.RUSAGE_CHILDREN)
        rusage = {
            "user_seconds": round(child.ru_utime, 3),
            "system_seconds": round(child.ru_stime, 3),
            "max_rss_kb": child.ru_maxrss,
        }
    except (OSError, ValueError) as exc:
        rusage = {"error": str(exc)}
    snapshot = {
        "schema_version": SNAPSHOT_SCHEMA_VERSION,
        "captured_at": finished,
        "job_id": job_id,
        "stage_id": stage_id,
        "exit_code": exit_code,
        "command": list(command),
        "started_at": started_at,
        "finished_at": finished,
        "host": {
            "hostname": platform.node(),
            "platform": platform.platform(),
            "python": platform.python_version(),
            "pid": os.getpid(),
            "cwd": os.getcwd(),
        },
        "environment": redact_env(dict(env if env is not None else os.environ)),
        "processes": collect_processes(),
        "rusage_children": rusage,
        "runner_state": read_runner_state(runner_state_path, job_id),
    }
    directory = Path(snapshots_dir)
    directory.mkdir(parents=True, exist_ok=True)
    stamp = finished.replace(":", "").replace("-", "").replace(".", "")
    filename = (
        f"{_safe_name(job_id)}__{_safe_name(stage_id)}"
        f"__{stamp}__{os.getpid()}.json"
    )
    target = directory / filename
    target.write_text(
        json.dumps(snapshot, indent=2, sort_keys=True) + "\n",
        encoding="utf-8",
    )
    return target


def run_stage(
    command: Sequence[str],
    job_id: str,
    stage_id: str,
    snapshots_dir: str | Path = DEFAULT_SNAPSHOTS_DIR,
    *,
    runner_state_path: str | Path = DEFAULT_RUNNER_STATE,
    env: Optional[Mapping[str, str]] = None,
) -> int:
    """Run one stage command; capture a snapshot when it fails.

    Returns the stage's exit code unchanged. On a non-zero exit a snapshot
    is captured first; when even the snapshot fails, the failure is written
    to stderr and the original exit code is still returned, so the wrapper
    never masks the stage's own result. A zero exit produces no snapshot.
    """
    started_at = _utc_now()
    try:
        completed = subprocess.run(list(command), env=env, check=False)
        code = completed.returncode
    except OSError as exc:
        # The command could not even start (missing binary, bad path):
        # that is a stage failure too, with exit code 127.
        print(f"stage-failure-state-capturer: cannot start command: {exc}",
              file=sys.stderr)
        code = 127
    if code == 0:
        return 0
    try:
        target = capture_snapshot(
            job_id,
            stage_id,
            code,
            command,
            snapshots_dir,
            runner_state_path=runner_state_path,
            env=env,
            started_at=started_at,
        )
        print(
            f"stage-failure-state-capturer: stage {stage_id!r} of job "
            f"{job_id!r} exited {code}; snapshot written to {target}",
            file=sys.stderr,
        )
    except OSError as exc:
        print(
            f"stage-failure-state-capturer: stage {stage_id!r} of job "
            f"{job_id!r} exited {code}; snapshot FAILED: {exc}",
            file=sys.stderr,
        )
    return code


def register() -> list[dict[str, Any]]:
    """Return the MCP tool descriptors this module provides.

    ``capture_stage_failure_snapshot`` captures a failure snapshot for a
    job/stage that already failed (same content as the wrapper writes on a
    non-zero exit). Wire it into an MCP surface by passing the returned
    ``handler`` through as the tool implementation; the handler takes
    ``job_id``, ``stage_id``, ``exit_code`` and ``command`` keyword
    arguments and returns the snapshot path as a string.
    """
    return [
        {
            "name": "capture_stage_failure_snapshot",
            "description": (
                "Capture a failure snapshot for a Teamz job stage that "
                "already failed: environment, process list, resource usage "
                "and the runner-state excerpt, tagged with the job and "
                "stage ids and stored under a .snapshots directory."
            ),
            "parameters": {
                "type": "object",
                "properties": {
                    "job_id": {"type": "string"},
                    "stage_id": {"type": "string"},
                    "exit_code": {"type": "integer"},
                    "command": {
                        "type": "array",
                        "items": {"type": "string"},
                    },
                    "snapshots_dir": {"type": "string"},
                },
                "required": ["job_id", "stage_id", "exit_code", "command"],
            },
            "handler": lambda **kwargs: str(
                capture_snapshot(
                    kwargs["job_id"],
                    kwargs["stage_id"],
                    kwargs["exit_code"],
                    kwargs["command"],
                    kwargs.get("snapshots_dir", DEFAULT_SNAPSHOTS_DIR),
                )
            ),
        }
    ]


def main(argv: Optional[Sequence[str]] = None) -> int:
    """CLI entry point: wrap one stage command and pass its exit code out."""
    import argparse

    parser = argparse.ArgumentParser(
        prog="teamz_server.stage_failure",
        description=(
            "Run a Teamz stage command; on failure capture a tagged "
            "state snapshot, then exit with the stage's original code."
        ),
    )
    parser.add_argument("--job-id", default=os.environ.get("TEAMZ_JOB_ID"))
    parser.add_argument("--stage-id", default=os.environ.get("TEAMZ_STAGE_ID"))
    parser.add_argument(
        "--snapshots-dir",
        default=os.environ.get(
            "TEAMZ_SNAPSHOTS_DIR", DEFAULT_SNAPSHOTS_DIR
        ),
    )
    parser.add_argument(
        "--runner-state",
        default=os.environ.get(
            "TEAMZ_RUNNER_STATE", DEFAULT_RUNNER_STATE
        ),
    )
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args(argv)
    command = list(args.command)
    if command and command[0] == "--":
        command = command[1:]
    if not args.job_id or not args.stage_id:
        parser.error("--job-id and --stage-id are required "
                     "(or TEAMZ_JOB_ID / TEAMZ_STAGE_ID)")
    if not command:
        parser.error("a stage command is required after --")
    return run_stage(
        command,
        args.job_id,
        args.stage_id,
        args.snapshots_dir,
        runner_state_path=args.runner_state,
    )


if __name__ == "__main__":
    raise SystemExit(main())

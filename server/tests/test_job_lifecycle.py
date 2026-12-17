"""Hermetic tests for the job lifecycle timeout primitive.

The record shape mirrors the live Teamz runner state file (teamz repo
``src/lib/jobs.ts``): a job dict with ``id`` / ``status`` /
``currentStageIndex`` / ``cyclesCompleted`` / ``runs``, and a run dict
with ``status`` (``dispatched`` | ``ok`` | ``failed`` | ``blocked``),
``startedAt`` (epoch ms) and ``finishedAt``. Tests use fixed epoch-ms
timestamps so no wall-clock dependence leaks in.
"""

from __future__ import annotations

import json
import tempfile
import unittest
from pathlib import Path

from teamz_server.job_lifecycle import (
    DEFAULT_DISPATCH_TIMEOUT_SECONDS,
    TIMEOUT_FAILURE_REASON,
    dispatch_deadline_ms,
    expire_dispatched_in_state,
    expire_dispatched_runs,
    find_expired_runs,
    register,
    stamp_dispatch,
)

NOW = 1_795_000_000_000  # fixed "now", epoch ms


def _run(run_id="run-1", status="dispatched", started_at=None, **extra):
    run = {
        "id": run_id,
        "jobId": "job-1",
        "stage": "design",
        "agentId": "agent-design",
        "status": status,
        "output": None,
        "startedAt": started_at,
        "finishedAt": None,
    }
    run.update(extra)
    return run


def _job(job_id="job-1", runs=None, **extra):
    job = {
        "id": job_id,
        "name": "job-1",
        "status": "active",
        "currentStageIndex": 0,
        "cyclesCompleted": 0,
        "runs": runs if runs is not None else [],
    }
    job.update(extra)
    return job


class TestStampDispatch(unittest.TestCase):
    def test_stamps_dispatched_at_and_started_at(self):
        run = _run(started_at=None)
        stamped = stamp_dispatch(run, now_ms=NOW, timeout_seconds=600)
        self.assertEqual(stamped["status"], "dispatched")
        self.assertEqual(stamped["dispatched_at"], NOW)
        self.assertEqual(stamped["startedAt"], NOW)
        self.assertEqual(stamped["dispatch_timeout_seconds"], 600)

    def test_keeps_existing_started_at(self):
        run = _run(started_at=NOW - 5_000)
        stamp_dispatch(run, now_ms=NOW)
        self.assertEqual(run["startedAt"], NOW - 5_000)
        self.assertEqual(run["dispatched_at"], NOW)

    def test_deadline_uses_override(self):
        run = _run(started_at=NOW - 100_000)
        run["dispatch_timeout_seconds"] = 60
        self.assertEqual(dispatch_deadline_ms(run),
                         NOW - 100_000 + 60_000)


class TestFindExpiredRuns(unittest.TestCase):
    def test_timed_out_dispatched_run_found(self):
        run = _run(started_at=NOW - 2_000_000)  # 2000 s ago > 1800 s default
        result = find_expired_runs([_job(runs=[run])], now_ms=NOW)
        self.assertEqual(len(result["expired"]), 1)
        summary = result["expired"][0]
        self.assertEqual(summary["job_id"], "job-1")
        self.assertEqual(summary["run_id"], "run-1")
        self.assertEqual(summary["stage"], "design")
        self.assertEqual(summary["agent_id"], "agent-design")
        self.assertAlmostEqual(summary["elapsed_seconds"], 2000.0)
        self.assertEqual(result["checked"], 1)
        self.assertEqual(result["skipped_no_timestamp"], 0)

    def test_in_time_dispatched_run_untouched(self):
        run = _run(started_at=NOW - 60_000)  # 60 s ago, well inside default
        result = find_expired_runs([_job(runs=[run])], now_ms=NOW)
        self.assertEqual(result["expired"], [])
        self.assertEqual(result["checked"], 1)

    def test_missing_timestamps_skipped_not_failed(self):
        run = _run(started_at=None)
        result = find_expired_runs([_job(runs=[run])], now_ms=NOW)
        self.assertEqual(result["expired"], [])
        self.assertEqual(result["skipped_no_timestamp"], 1)

    def test_dispatched_at_preferred_over_started_at(self):
        # startedAt is ancient but the run was re-dispatched recently.
        run = _run(started_at=NOW - 9_999_999,
                   dispatched_at=NOW - 60_000)
        result = find_expired_runs([_job(runs=[run])], now_ms=NOW)
        self.assertEqual(result["expired"], [])

    def test_run_timeout_override_respected(self):
        old = _run("old", started_at=NOW - 2_000_000,
                   dispatch_timeout_seconds=3600)  # 1 h override survives
        short = _run("short", started_at=NOW - 120_000,
                     dispatch_timeout_seconds=60)  # 60 s override expires
        result = find_expired_runs([_job(runs=[old, short])], now_ms=NOW)
        self.assertEqual([e["run_id"] for e in result["expired"]], ["short"])

    def test_job_default_timeout_respected(self):
        old = _run(started_at=NOW - 2_000_000)
        job = _job(runs=[old], dispatch_timeout_seconds=3600)
        result = find_expired_runs([job], now_ms=NOW)
        self.assertEqual(result["expired"], [])

    def test_non_dispatched_statuses_never_expire(self):
        ancient = NOW - 9_999_999
        runs = [_run(f"r-{s}", status=s, started_at=ancient)
                for s in ("ok", "failed", "blocked")]
        result = find_expired_runs([_job(runs=runs)], now_ms=NOW)
        self.assertEqual(result["expired"], [])
        self.assertEqual(result["checked"], 0)

    def test_invalid_timeout_falls_back_to_default(self):
        run = _run(started_at=NOW - 2_000_000,
                   dispatch_timeout_seconds="soon")
        result = find_expired_runs([_job(runs=[run])], now_ms=NOW)
        self.assertEqual(len(result["expired"]), 1)
        self.assertEqual(result["expired"][0]["timeout_seconds"],
                         float(DEFAULT_DISPATCH_TIMEOUT_SECONDS))
        zero = _run(started_at=NOW - 60_000, dispatch_timeout_seconds=0)
        result = find_expired_runs([_job(runs=[zero])], now_ms=NOW)
        self.assertEqual(result["expired"], [])

    def test_default_timeout_is_30_minutes(self):
        self.assertEqual(DEFAULT_DISPATCH_TIMEOUT_SECONDS, 1800)


class TestExpireDispatchedRuns(unittest.TestCase):
    def test_expired_run_marked_failed_with_reason(self):
        run = _run(started_at=NOW - 2_000_000, output="partial work")
        live = _run("live", started_at=NOW - 60_000)
        job = _job(runs=[run, live])
        result = expire_dispatched_runs([job], now_ms=NOW)
        self.assertEqual(len(result["expired"]), 1)
        self.assertEqual(run["status"], "failed")
        self.assertEqual(run["finishedAt"], NOW)
        self.assertEqual(run["failure_reason"], TIMEOUT_FAILURE_REASON)
        # The timeout marking is the record: output is not rewritten.
        self.assertEqual(run["output"], "partial work")
        self.assertEqual(live["status"], "dispatched")
        self.assertIsNone(live.get("failure_reason"))

    def test_find_is_pure_expire_mutates(self):
        run = _run(started_at=NOW - 2_000_000)
        job = _job(runs=[run])
        find_expired_runs([job], now_ms=NOW)
        self.assertEqual(run["status"], "dispatched")
        self.assertIsNone(run["finishedAt"])

    def test_jobs_without_runs_do_not_crash(self):
        result = expire_dispatched_runs([_job(runs=None), {"id": "bare"}],
                                        now_ms=NOW)
        self.assertEqual(result["expired"], [])


class TestExpireInStateFile(unittest.TestCase):
    def _write_state(self, state):
        tmp = tempfile.mkdtemp(prefix="job-lifecycle-")
        path = Path(tmp) / "state.json"
        path.write_text(json.dumps(state), encoding="utf-8")
        return path

    def test_round_trip_expires_and_persists(self):
        run = _run(started_at=NOW - 2_000_000)
        live = _run("live", started_at=NOW - 60_000)
        path = self._write_state({"jobs": [_job(runs=[run, live])]})
        result = expire_dispatched_in_state(path, now_ms=NOW)
        self.assertEqual(len(result["expired"]), 1)
        saved = json.loads(path.read_text(encoding="utf-8"))
        saved_runs = {r["id"]: r for r in saved["jobs"][0]["runs"]}
        self.assertEqual(saved_runs["run-1"]["status"], "failed")
        self.assertEqual(saved_runs["run-1"]["failure_reason"],
                         TIMEOUT_FAILURE_REASON)
        self.assertEqual(saved_runs["live"]["status"], "dispatched")
        # A second tick finds nothing left to expire.
        again = expire_dispatched_in_state(path, now_ms=NOW)
        self.assertEqual(again["expired"], [])

    def test_bare_list_state_shape_accepted(self):
        run = _run(started_at=NOW - 2_000_000)
        path = self._write_state([_job(runs=[run])])
        result = expire_dispatched_in_state(path, now_ms=NOW)
        self.assertEqual(len(result["expired"]), 1)
        saved = json.loads(path.read_text(encoding="utf-8"))
        self.assertIsInstance(saved, list)
        self.assertEqual(saved[0]["runs"][0]["status"], "failed")

    def test_missing_file_is_a_real_error(self):
        with self.assertRaises(FileNotFoundError):
            expire_dispatched_in_state("/nonexistent/state.json", now_ms=NOW)

    def test_bad_shape_is_a_real_error(self):
        path = self._write_state({"not_jobs": []})
        with self.assertRaises(ValueError):
            expire_dispatched_in_state(path, now_ms=NOW)


class TestRegister(unittest.TestCase):
    def test_two_tools_with_schemas(self):
        tools = register()
        names = [t["name"] for t in tools]
        self.assertEqual(names, ["job_lifecycle_find_expired_dispatched",
                                 "job_lifecycle_expire_dispatched"])
        for tool in tools:
            self.assertIn("title", tool)
            self.assertIn("description", tool)
            self.assertIn("inputSchema", tool)
            self.assertTrue(callable(tool["handler"]))

    def test_find_tool_handler_is_read_only(self):
        tool = {t["name"]: t for t in register()}[
            "job_lifecycle_find_expired_dispatched"]
        run = _run(started_at=NOW - 2_000_000)
        out = tool["handler"]({"jobs": [_job(runs=[run])], "now_ms": NOW})
        self.assertEqual(len(out["expired"]), 1)
        self.assertEqual(run["status"], "dispatched")


if __name__ == "__main__":
    unittest.main()

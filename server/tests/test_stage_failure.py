"""Hermetic tests for teamz_server.stage_failure (stdlib only, tmpdirs)."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

_PROJECT_ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(_PROJECT_ROOT))

from teamz_server import stage_failure  # noqa: E402


def _failing_command(code: int) -> list[str]:
    return [sys.executable, "-c", f"import sys; sys.exit({code})"]


def _passing_command() -> list[str]:
    return [sys.executable, "-c", "print('stage ok')"]


class TestRunStage(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory(prefix="stage-failure-")
        self.dir = Path(self._tmp.name)
        self.snaps = self.dir / ".snapshots"
        self.state = self.dir / "state.json"
        self.state.write_text("[]", encoding="utf-8")

    def tearDown(self) -> None:
        self._tmp.cleanup()

    def _snapshot_files(self) -> list[Path]:
        if not self.snaps.is_dir():
            return []
        return sorted(self.snaps.glob("*.json"))

    def _read_snapshot(self) -> dict:
        files = self._snapshot_files()
        self.assertEqual(len(files), 1, f"expected one snapshot, got {files}")
        return json.loads(files[0].read_text(encoding="utf-8"))

    def test_success_produces_no_snapshot_and_zero_exit(self) -> None:
        code = stage_failure.run_stage(
            _passing_command(), "job-ok", "build", self.snaps,
            runner_state_path=self.state,
        )
        self.assertEqual(code, 0)
        self.assertEqual(self._snapshot_files(), [])

    def test_failure_captures_snapshot_and_preserves_exit_code(self) -> None:
        code = stage_failure.run_stage(
            _failing_command(7), "job-abc", "design", self.snaps,
            runner_state_path=self.state,
        )
        self.assertEqual(code, 7)
        snap = self._read_snapshot()
        self.assertEqual(snap["schema_version"], 1)
        self.assertEqual(snap["job_id"], "job-abc")
        self.assertEqual(snap["stage_id"], "design")
        self.assertEqual(snap["exit_code"], 7)
        self.assertEqual(snap["command"], _failing_command(7))
        self.assertIn("captured_at", snap)
        self.assertIn("environment", snap)
        self.assertIn("PATH", snap["environment"])
        self.assertEqual(snap["processes"]["source"], "proc")
        self.assertGreater(len(snap["processes"]["processes"]), 0)
        self.assertEqual(
            snap["processes"]["processes"][0]["pid"],
            min(p["pid"] for p in snap["processes"]["processes"]),
        )
        self.assertIn("hostname", snap["host"])
        self.assertIn("rusage_children", snap)
        self.assertEqual(snap["runner_state"]["available"], True)
        self.assertEqual(snap["runner_state"]["job_found"], False)

    def test_env_secrets_redacted_but_plain_values_kept(self) -> None:
        env = dict(os.environ)
        env["STAGE_FOO_API_TOKEN"] = "tok-secret-123"
        env["STAGE_PLAIN_MARKER"] = "keep-me"
        code = stage_failure.run_stage(
            _failing_command(3), "job-sec", "design", self.snaps,
            runner_state_path=self.state, env=env,
        )
        self.assertEqual(code, 3)
        snap = self._read_snapshot()
        self.assertEqual(
            snap["environment"]["STAGE_FOO_API_TOKEN"], "<redacted>"
        )
        self.assertEqual(
            snap["environment"]["STAGE_PLAIN_MARKER"], "keep-me"
        )

    def test_runner_state_excerpt_matches_job(self) -> None:
        self.state.write_text(json.dumps([
            {"id": "job-1", "status": "dispatched",
             "currentStageIndex": 1, "cyclesCompleted": 2},
            {"id": "job-2", "status": "active",
             "currentStageIndex": 0, "cyclesCompleted": 0},
        ]), encoding="utf-8")
        code = stage_failure.run_stage(
            _failing_command(1), "job-1", "design", self.snaps,
            runner_state_path=self.state,
        )
        self.assertEqual(code, 1)
        snap = self._read_snapshot()
        self.assertEqual(snap["runner_state"]["job"]["status"], "dispatched")
        self.assertEqual(snap["runner_state"]["job"]["currentStageIndex"], 1)
        self.assertEqual(snap["runner_state"]["job"]["cyclesCompleted"], 2)

    def test_missing_runner_state_does_not_break_snapshot(self) -> None:
        code = stage_failure.run_stage(
            _failing_command(1), "job-x", "design", self.snaps,
            runner_state_path=self.dir / "no-such-state.json",
        )
        self.assertEqual(code, 1)
        snap = self._read_snapshot()
        self.assertEqual(snap["runner_state"]["available"], False)
        self.assertIn("not found", snap["runner_state"]["reason"])

    def test_snapshot_failure_does_not_mask_exit_code(self) -> None:
        blocker = self.dir / "not-a-dir"
        blocker.write_text("x", encoding="utf-8")
        code = stage_failure.run_stage(
            _failing_command(9), "job-y", "design", blocker,
            runner_state_path=self.state,
        )
        self.assertEqual(code, 9)

    def test_unstartable_command_is_a_failure_with_code_127(self) -> None:
        code = stage_failure.run_stage(
            ["/nonexistent/binary-xyz"], "job-z", "design", self.snaps,
            runner_state_path=self.state,
        )
        self.assertEqual(code, 127)
        snap = self._read_snapshot()
        self.assertEqual(snap["exit_code"], 127)


class TestCli(unittest.TestCase):
    def test_cli_passes_exit_code_through_and_writes_snapshot(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stage-failure-cli-") as tmp:
            snaps = Path(tmp) / ".snapshots"
            state = Path(tmp) / "state.json"
            state.write_text("[]", encoding="utf-8")
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PROJECT_ROOT)
            completed = subprocess.run(
                [sys.executable, "-m", "teamz_server.stage_failure",
                 "--job-id", "job-cli", "--stage-id", "design",
                 "--snapshots-dir", str(snaps),
                 "--runner-state", str(state),
                 "--", sys.executable, "-c", "import sys; sys.exit(5)"],
                capture_output=True, text=True, env=env, check=False,
            )
            self.assertEqual(completed.returncode, 5)
            files = sorted(snaps.glob("*.json"))
            self.assertEqual(len(files), 1)
            snap = json.loads(files[0].read_text(encoding="utf-8"))
            self.assertEqual(snap["job_id"], "job-cli")
            self.assertEqual(snap["exit_code"], 5)
            self.assertIn("snapshot written", completed.stderr)

    def test_cli_success_exits_zero_without_snapshot(self) -> None:
        with tempfile.TemporaryDirectory(prefix="stage-failure-cli-") as tmp:
            snaps = Path(tmp) / ".snapshots"
            env = dict(os.environ)
            env["PYTHONPATH"] = str(_PROJECT_ROOT)
            env["TEAMZ_JOB_ID"] = "job-env"
            env["TEAMZ_STAGE_ID"] = "build"
            completed = subprocess.run(
                [sys.executable, "-m", "teamz_server.stage_failure",
                 "--snapshots-dir", str(snaps),
                 "--", sys.executable, "-c", "print('ok')"],
                capture_output=True, text=True, env=env, check=False,
            )
            self.assertEqual(completed.returncode, 0)
            self.assertFalse(snaps.is_dir())


class TestRegister(unittest.TestCase):
    def test_register_returns_callable_tool(self) -> None:
        tools = stage_failure.register()
        self.assertEqual(len(tools), 1)
        tool = tools[0]
        self.assertEqual(tool["name"], "capture_stage_failure_snapshot")
        self.assertIn("job_id", tool["parameters"]["required"])
        self.assertTrue(callable(tool["handler"]))
        with tempfile.TemporaryDirectory(prefix="stage-failure-reg-") as tmp:
            target = tool["handler"](
                job_id="job-reg", stage_id="design", exit_code=2,
                command=["false"], snapshots_dir=tmp,
            )
            snap = json.loads(Path(target).read_text(encoding="utf-8"))
            self.assertEqual(snap["job_id"], "job-reg")
            self.assertEqual(snap["exit_code"], 2)


if __name__ == "__main__":
    unittest.main()

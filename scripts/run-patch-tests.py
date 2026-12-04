#!/usr/bin/env python3
"""Run the tests for one staged patch, then print a machine-readable
verdict the mechanical gate can read from a stage's recorded output.

Usage:
    python3 scripts/run-patch-tests.py <patch.json> [--repo <dir>] [--validate-only]

The patch JSON is the same shape the push script reads:
{"jobId", "file", "oldText", "newText", "message"}.

What it does, in order:
  1. Validates the patch with the SAME rules as push-mem20.py
     (validate_patch + validate_rel_path, duplicated here on purpose —
     importing across files is fragile on jnet1, and this script must
     keep working even when the push script changes). A patch that
     fails validation is TESTS FAIL, never a pass.
  2. Checks the patch applies cleanly: the target file exists and
     oldText occurs exactly once in it (the push script's check 5).
  3. Maps the touched file to a test command for THIS repo (Teamz).
     Only `npx vitest run <paths...>` is ever spawned (argv list, no
     shell), with a 300s timeout. A file with no configured test
     command is TESTS FAIL — "no test command configured for <area>"
     — never a silent pass. Docs-only patches pass without running
     anything (no code changed).
  4. Prints exactly one verdict line:
         TESTS PASS <jobId> <command>
     or
         TESTS FAIL <jobId> <reason / failing output tail>

Exit code 0 on pass, 1 on fail. The gate reads the recorded stage
output for the `TESTS PASS <jobId>` / `TESTS FAIL <jobId>` marker
(findTestEvidence in runner-lib.ts) — it never shells out itself.
"""

from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
from pathlib import Path

MAX_OLD_TEXT_CHARS = 2000
MAX_NEW_TEXT_CHARS = 5000
MAX_MESSAGE_CHARS = 200
MAX_DIFF_LINES = 50
JOB_ID_RE = re.compile(r"^job-[a-z0-9][a-z0-9-]*$")

BLOCKED_PREFIXES = (".github/", ".git/")
BLOCKED_NAMES = {"requirements.txt"}
BLOCKED_SEGMENTS = {"secrets", ".git"}
BLOCKED_SUFFIXES = (".env",)

TEST_TIMEOUT_S = 300

# Files whose change runs the runner's own test files (the LLM-to-runtime
# rewrite lives in runner-lib.ts; loop-driver.ts is the Dreamz loop).
RUNNER_TEST_FILES = [
    "src/lib/runner-flows.test.ts",
    "src/lib/orchestrator.test.ts",
    "src/lib/reviewer.test.ts",
    "src/lib/runtime-rewrite.test.ts",
]
LOOP_DRIVER_TEST_FILES = ["src/lib/loop-driver.test.ts"]


def validate_rel_path(repo: Path, rel: str) -> Path | None:
    """Repo-relative path, or None when malformed / escaping / blocked.
    Same rules as push-mem20.py validate_rel_path."""
    if not isinstance(rel, str) or not rel or "\0" in rel or "\\" in rel:
        return None
    if rel.startswith("/"):
        return None
    parts = rel.split("/")
    if any(p in ("..", "") for p in parts):
        return None
    if any(p in BLOCKED_SEGMENTS for p in parts):
        return None
    if any(rel.startswith(pre) for pre in BLOCKED_PREFIXES):
        return None
    if parts[-1] in BLOCKED_NAMES:
        return None
    if any(rel.endswith(suf) for suf in BLOCKED_SUFFIXES):
        return None
    try:
        root = repo.resolve()
        target = (root / rel).resolve()
    except (OSError, RuntimeError):
        return None
    if target != root and root not in target.parents:
        return None
    return target


def validate_patch(repo: Path, patch: dict):
    """Same rules as push-mem20.py validate_patch. Raises RuntimeError."""
    job_id = patch.get("jobId")
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        raise RuntimeError(f"bad jobId in patch: {job_id!r}")
    rel = patch.get("file")
    target = validate_rel_path(repo, rel)
    if target is None:
        raise RuntimeError(f"bad or blocked path in patch: {rel!r}")
    old_text = patch.get("oldText")
    new_text = patch.get("newText")
    message = patch.get("message")
    if not isinstance(old_text, str) or not old_text or len(old_text) > MAX_OLD_TEXT_CHARS:
        raise RuntimeError("bad oldText in patch (must be 1-2000 chars)")
    if not isinstance(new_text, str) or not new_text or len(new_text) > MAX_NEW_TEXT_CHARS:
        raise RuntimeError("bad newText in patch (must be 1-5000 chars)")
    if (
        not isinstance(message, str)
        or not message.strip()
        or len(message.strip()) > MAX_MESSAGE_CHARS
        or "\n" in message
    ):
        raise RuntimeError("bad message in patch (must be one line, 1-200 chars)")
    if old_text == new_text:
        raise RuntimeError("oldText == newText — the patch changes nothing")
    return job_id, rel, target, old_text, new_text


def count_lines(text: str) -> int:
    """Same as countLines in runner-lib.ts: split on \n; a trailing
    newline does not add a line."""
    if text == "":
        return 0
    parts = text.split("\n")
    return len(parts) - 1 if parts[-1] == "" else len(parts)


def check_applies_cleanly(target: Path, rel: str, old_text: str, new_text: str) -> None:
    """The push script's check 5, without applying anything: the target
    file exists, oldText occurs exactly once, and the change is <= 50
    lines. Raises RuntimeError."""
    if not target.is_file():
        raise RuntimeError(f"target file does not exist: {rel}")
    current = target.read_text(encoding="utf-8")
    occurrences = current.count(old_text)
    if occurrences != 1:
        raise RuntimeError(f"oldText occurs {occurrences} times in {rel} — must occur exactly once")
    lines = count_lines(old_text) + count_lines(new_text)
    if lines > MAX_DIFF_LINES:
        raise RuntimeError(f"patch changes {lines} lines, cap is {MAX_DIFF_LINES} — refusing")


def test_command_for(repo: Path, rel: str) -> tuple[str | None, str]:
    """Map a touched file to its test command.

    Returns (argv-string, label) on a configured command, or
    (None, reason) when no test command is configured for this area —
    the caller turns that into TESTS FAIL, never a pass.
    """
    if rel.endswith(".md") or rel.startswith("docs/"):
        return ("DOCS-ONLY", "docs-only, no code")
    if rel == "scripts/runner-lib.ts":
        return (" ".join(["npx", "vitest", "run", *RUNNER_TEST_FILES]), " ".join(RUNNER_TEST_FILES))
    if rel == "scripts/loop-driver.ts":
        return (" ".join(["npx", "vitest", "run", *LOOP_DRIVER_TEST_FILES]), " ".join(LOOP_DRIVER_TEST_FILES))
    if rel.startswith("src/") and rel.endswith((".ts", ".tsx")):
        stem = re.sub(r"\.tsx?$", "", rel)
        candidate = repo / f"{stem}.test.ts"
        if candidate.is_file():
            return (" ".join(["npx", "vitest", "run", f"{stem}.test.ts"]), f"{stem}.test.ts")
        return (None, f"no test command configured for {rel} (no same-name test file)")
    if rel.endswith(".py"):
        return (None, f"no test command configured for {rel} (no Python test runner configured)")
    if rel.startswith("scripts/"):
        return (None, f"no test command configured for {rel}")
    return (None, f"no test command configured for {rel}")


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("patch", type=Path, help="patch JSON file")
    parser.add_argument("--repo", type=Path, default=Path.cwd(), help="repo root (default: cwd)")
    parser.add_argument("--validate-only", action="store_true",
                        help="validate the patch and its apply-cleanly check only; do not run tests")
    args = parser.parse_args(argv)

    try:
        patch = json.loads(args.patch.read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        print(f"TESTS FAIL unknown cannot read patch {args.patch}: {err}")
        return 1
    if not isinstance(patch, dict):
        print(f"TESTS FAIL unknown patch is not a JSON object: {args.patch}")
        return 1

    job_id = patch.get("jobId") if isinstance(patch.get("jobId"), str) else "unknown"
    try:
        job_id, rel, target, old_text, new_text = validate_patch(args.repo, patch)
        check_applies_cleanly(target, rel, old_text, new_text)
    except RuntimeError as err:
        print(f"TESTS FAIL {job_id} {err}")
        return 1

    if args.validate_only:
        print(f"TESTS PASS {job_id} validate-only ({rel})")
        return 0

    command, label = test_command_for(args.repo, rel)
    if command is None:
        print(f"TESTS FAIL {job_id} {label}")
        return 1
    if command == "DOCS-ONLY":
        print(f"TESTS PASS {job_id} docs-only, no code ({rel})")
        return 0

    argv_list = command.split()
    try:
        proc = subprocess.run(
            argv_list,
            cwd=str(args.repo),
            capture_output=True,
            text=True,
            timeout=TEST_TIMEOUT_S,
        )
    except subprocess.TimeoutExpired:
        print(f"TESTS FAIL {job_id} test command timed out after {TEST_TIMEOUT_S}s: {command}")
        return 1
    except OSError as err:
        print(f"TESTS FAIL {job_id} could not run test command {command}: {err}")
        return 1
    if proc.returncode == 0:
        print(f"TESTS PASS {job_id} {command}")
        return 0
    tail = (proc.stdout + proc.stderr).strip().splitlines()[-25:]
    print(f"TESTS FAIL {job_id} {command}\n" + "\n".join(tail))
    return 1


if __name__ == "__main__":
    sys.exit(main())

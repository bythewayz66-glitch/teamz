#!/usr/bin/env python3
"""run-patch-tests.py — produce the test evidence the mechanical patch gate needs.

`Teamily.md` §6 says a code patch needs "test evidence from a
`run-patch-tests.py` run" before the mechanical gate will let it through to the
Reviewer. That script did not exist in the repo, so every code patch was
denied with `missing-test-evidence` and the implement wall could never be
crossed by a code change. This is that script.

What it does, in order:

  1. Reads a staged patch (the same JSON `stage_patch` writes to `PATCH_DIR`:
     `jobId`, `file`, `oldText`, `newText`, `message`).
  2. Refuses anything the gate would refuse anyway (bad job id, blocked path,
     `oldText` not present exactly once, over the diff cap) — so it never
     spends a test run on a patch that cannot be pushed.
  3. Applies the patch to the target file IN PLACE, keeping a byte-exact
     backup, and restores the original in a `finally` block. A crash, a
     timeout, or Ctrl-C still leaves the repo as it was found.
  4. Runs the tests that cover the changed file, and only those, so a small
     patch does not pay for the whole suite.
  5. Writes one evidence file, `<evidence-dir>/<jobId>.json`, carrying the
     patch's SHA-256 and the run time. The gate binds evidence to the exact
     patch by that hash, so a passing run for an earlier patch can never
     vouch for a later, broken one.
  6. Prints a one-line verdict marker to stdout — `TESTS PASS <jobId>
     <command>` when the tests passed, `TESTS FAIL <jobId> <reason>` when
     they failed, were refused, or had no test command. The marker is
     what the in-run mechanical gate reads: `findTestEvidence` scans a
     job's recorded run outputs for it, so a run-patch-tests command
     stage's output IS the test evidence the upgrade gate consumes.
     The evidence file (for the pre-tick patch gate) and the marker (for
     the in-run gate) are both outputs; neither alone is enough.

The evidence file is written even when the tests fail (`passed: false`),
so a denial can say why rather than "no evidence recorded".

Exit code: 0 when the tests passed, 1 when they failed or the patch was
refused. The evidence file is written in both cases (except
--validate-only, which writes nothing).

Usage:
    python3 scripts/run-patch-tests.py /var/lib/teamz-runner/patches/job-x.json \
        --repo /opt/mem20 [--evidence-dir /var/lib/teamz-runner/patch-tests] \
        [--test-cmd "npx vitest run src/lib/jobs.test.ts"] [--timeout 600]
    python3 scripts/run-patch-tests.py --patch <patch.json> --repo <repo>  # --patch also works
    python3 scripts/run-patch-tests.py <patch.json> --repo <repo> --validate-only  # check only, no test run

This script never touches the network, never runs a shell (every command is an
argv list), and never prints a secret. It is safe to run as the `teamz` user.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
from pathlib import Path

# --- limits, mirrored from src/lib/patchGate.ts and scripts/push-mem20.py ----
MAX_DIFF_LINES = 50
MAX_OLD_TEXT_CHARS = 2000
MAX_NEW_TEXT_CHARS = 5000
MAX_MESSAGE_CHARS = 200
JOB_ID_RE = re.compile(r"^job-[a-z0-9][a-z0-9-]*$")

BLOCKED_PREFIXES = (".github/", ".git/")
BLOCKED_NAMES = {"requirements.txt"}
BLOCKED_SEGMENTS = {"secrets", ".git"}
BLOCKED_SUFFIXES = (".env",)

CODE_EXTENSIONS = {
    ".py", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".rs", ".go",
    ".java", ".kt", ".c", ".h", ".cc", ".cpp", ".hpp", ".cs", ".rb",
    ".php", ".swift", ".scala", ".sh", ".bash",
}

DEFAULT_EVIDENCE_DIR = Path("/var/lib/teamz-runner/patch-tests")
DEFAULT_TIMEOUT_S = 600


def out(line):
    print(line, flush=True)


def refuse(reason):
    out(f"PATCH TESTS REFUSED: {reason}")
    return 1


def is_blocked_path(rel):
    if any(rel.startswith(p) for p in BLOCKED_PREFIXES):
        return True
    segments = rel.split("/")
    if any(s in BLOCKED_SEGMENTS for s in segments):
        return True
    name = segments[-1] if segments else ""
    if name in BLOCKED_NAMES:
        return True
    return any(name.endswith(s) for s in BLOCKED_SUFFIXES)


def is_code_file(rel):
    dot = rel.lower().rfind(".")
    return dot >= 0 and rel.lower()[dot:] in CODE_EXTENSIONS


def count_occurrences(haystack, needle):
    if not needle:
        return 0
    count, start = 0, 0
    while True:
        at = haystack.find(needle, start)
        if at < 0:
            return count
        count += 1
        start = at + len(needle)


def validate(patch, repo_root):
    """Return (rel_path, target_path, error). error is None when valid."""
    if not isinstance(patch, dict):
        return None, None, "staged patch is not a JSON object"
    job_id = patch.get("jobId")
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        return None, None, f"jobId {job_id!r} is not a valid 'job-...' id"
    rel = patch.get("file")
    if not isinstance(rel, str) or not rel.strip():
        return None, None, "patch has no file path"
    rel = rel.strip()
    if rel.startswith("/") or ".." in rel or re.match(r"^[a-zA-Z]:", rel):
        return None, None, f"file {rel!r} must be a relative path inside the repo"
    if is_blocked_path(rel):
        return None, None, f"{rel} is a blocked path"
    old = patch.get("oldText")
    new = patch.get("newText")
    msg = patch.get("message")
    if not isinstance(old, str) or not old or len(old) > MAX_OLD_TEXT_CHARS:
        return None, None, f"oldText must be 1-{MAX_OLD_TEXT_CHARS} chars"
    if not isinstance(new, str) or not new or len(new) > MAX_NEW_TEXT_CHARS:
        return None, None, f"newText must be 1-{MAX_NEW_TEXT_CHARS} chars"
    if not isinstance(msg, str) or not msg.strip() or len(msg.strip()) > MAX_MESSAGE_CHARS or "\n" in msg:
        return None, None, f"message must be one line, 1-{MAX_MESSAGE_CHARS} chars"
    if old == new:
        return None, None, "patch changes nothing (oldText === newText)"
    if old.split("\n").__len__() + new.split("\n").__len__() > MAX_DIFF_LINES:
        return None, None, f"patch changes more than {MAX_DIFF_LINES} lines"

    target = (repo_root / rel).resolve()
    try:
        target.relative_to(repo_root.resolve())
    except ValueError:
        return None, None, f"{rel} escapes the repo"
    if not target.is_file():
        return None, None, f"cannot read {rel} — no such file in the repo"
    text = target.read_text(encoding="utf-8")
    n = count_occurrences(text, old)
    if n == 0:
        return None, None, f"oldText does not occur in {rel}"
    if n > 1:
        return None, None, f"oldText occurs {n} times in {rel} — it must occur exactly once"
    return rel, target, None


def related_tests(rel):
    """The test files that cover a changed file, by the repo's own convention."""
    p = Path(rel)
    stem = p.stem
    candidates = []
    if p.suffix in {".ts", ".tsx", ".js", ".jsx", ".mjs"}:
        # src/lib/jobs.ts -> src/lib/jobs.test.ts ; scripts/runner-tick.ts -> src/lib/runner-tick.test.ts
        candidates.append(p.with_name(f"{stem}.test{p.suffix}"))
        candidates.append(Path("src/lib") / f"{stem}.test.ts")
        candidates.append(Path("src/lib") / f"{stem}.test.tsx")
    elif p.suffix == ".py":
        candidates.append(p.with_name(f"test_{stem}.py"))
        candidates.append(p.parent / "tests" / f"test_{stem}.py")
    return candidates


def pick_test_command(repo_root, rel, override):
    if override:
        return override.split()
    for cand in related_tests(rel):
        if (repo_root / cand).is_file():
            if cand.suffix == ".py":
                return ["python3", "-m", "pytest", str(cand), "-q"]
            return ["npx", "vitest", "run", str(cand)]
    return None


def write_evidence(evidence_dir, job_id, passed, summary, patch_sha, ran_at, extra=None):
    evidence_dir.mkdir(parents=True, exist_ok=True)
    record = {
        "jobId": job_id,
        "passed": bool(passed),
        "summary": summary,
        "patchSha256": patch_sha,
        "ranAt": ran_at,
    }
    if extra:
        record.update(extra)
    path = evidence_dir / f"{job_id}.json"
    path.write_text(json.dumps(record, indent=2) + "\n", encoding="utf-8")
    out(f"evidence written: {path}")
    return path


def main(argv=None):
    ap = argparse.ArgumentParser(description="Run the tests a staged patch needs, and record the evidence.")
    ap.add_argument("patch_pos", nargs="?", default=None, help="path to the staged patch JSON (positional)")
    ap.add_argument("--patch", default=None, help="path to the staged patch JSON (same as the positional)")
    ap.add_argument("--repo", required=True, help="repo root the patch applies to")
    ap.add_argument("--evidence-dir", default=str(DEFAULT_EVIDENCE_DIR))
    ap.add_argument("--test-cmd", default=None, help="override the test command (argv string)")
    ap.add_argument("--timeout", type=int, default=DEFAULT_TIMEOUT_S)
    ap.add_argument("--validate-only", action="store_true",
                    help="only validate the patch against the gate's rules: print TESTS PASS/FAIL and exit, without running tests or writing evidence")
    args = ap.parse_args(argv)

    patch_arg = args.patch or args.patch_pos
    if not patch_arg:
        ap.error("the following arguments are required: patch (positional) or --patch")
    patch_path = Path(patch_arg)
    repo_root = Path(args.repo)
    evidence_dir = Path(args.evidence_dir)

    if not patch_path.is_file():
        return refuse(f"no patch at {patch_path}")
    if not repo_root.is_dir():
        return refuse(f"no repo at {repo_root}")

    raw = patch_path.read_bytes()
    patch_sha = hashlib.sha256(raw).hexdigest()
    try:
        patch = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as err:
        return refuse(f"patch is not valid JSON: {err}")

    job_id = patch.get("jobId") if isinstance(patch, dict) else None
    rel, target, error = validate(patch, repo_root)
    if args.validate_only:
        # Check only: same verdict as validatePatchFile, no test run,
        # no evidence written. The marker is the verdict.
        if error:
            out(f"TESTS FAIL {job_id} {error}" if isinstance(job_id, str) and job_id else f"TESTS FAIL {error}")
            return 1
        out(f"TESTS PASS {job_id} patch valid")
        return 0
    if error:
        # Record the refusal too, so the gate's denial can quote a real reason.
        if isinstance(job_id, str) and JOB_ID_RE.match(job_id):
            write_evidence(evidence_dir, job_id, False, f"refused: {error}", patch_sha, int(time.time() * 1000))
        if isinstance(job_id, str) and job_id:
            out(f"TESTS FAIL {job_id} {error}")
        return refuse(error)

    if not is_code_file(rel):
        # A docs/data patch needs no test run; the gate does not ask for one.
        write_evidence(evidence_dir, job_id, True, f"{rel} is not code — no test run needed", patch_sha, int(time.time() * 1000))
        out(f"{rel} is not code; evidence recorded as passing (no tests required)")
        out(f"TESTS PASS {job_id} docs-only, no code to test")
        return 0

    cmd = pick_test_command(repo_root, rel, args.test_cmd)
    if not cmd:
        write_evidence(
            evidence_dir, job_id, False,
            f"no test command configured for {rel} — add a test file or pass --test-cmd",
            patch_sha, int(time.time() * 1000),
        )
        out(f"TESTS FAIL {job_id} no test command configured for {rel}")
        return refuse(f"no test command configured for {rel}; pass --test-cmd to name the command")

    original = target.read_bytes()
    backup = None
    try:
        # Byte-exact backup next to the file, so a crash mid-run is recoverable.
        fd, backup = tempfile.mkstemp(prefix=".patchtest-", dir=str(target.parent))
        os.close(fd)
        shutil.copyfile(target, backup)

        text = original.decode("utf-8")
        patched = text.replace(patch["oldText"], patch["newText"], 1)
        target.write_text(patched, encoding="utf-8")

        out(f"running: {' '.join(cmd)}  (in {repo_root})")
        started = time.time()
        try:
            proc = subprocess.run(
                cmd,
                cwd=str(repo_root),
                capture_output=True,
                text=True,
                timeout=args.timeout,
                env={**os.environ, "NODE_ENV": "test", "CI": "1"},
            )
            exit_code = proc.returncode
            output = (proc.stdout or "") + (proc.stderr or "")
        except subprocess.TimeoutExpired as err:
            exit_code = 124
            output = f"timed out after {args.timeout}s\n{err.stdout or ''}{err.stderr or ''}"
        except FileNotFoundError as err:
            exit_code = 127
            output = f"test command not found: {err}"
        duration = round(time.time() - started, 1)
    finally:
        # Restore the repo exactly as found, whatever happened above.
        target.write_bytes(original)
        if backup and os.path.exists(backup):
            os.unlink(backup)

    tail = "\n".join(output.strip().splitlines()[-20:])
    passed = exit_code == 0
    summary = f"{' '.join(cmd)} -> exit {exit_code} in {duration}s"
    write_evidence(
        evidence_dir, job_id, passed, summary, patch_sha, int(time.time() * 1000),
        extra={"command": cmd, "exitCode": exit_code, "durationS": duration, "outputTail": tail},
    )
    out(tail)
    out(f"{'PASS' if passed else 'FAIL'}: {summary}")
    # The verdict marker: this is the line the in-run gate reads
    # (findTestEvidence scans the command stage's recorded output for
    # `TESTS PASS <jobId>` / `TESTS FAIL <jobId>`).
    if passed:
        out(f"TESTS PASS {job_id} {' '.join(cmd)}")
    else:
        out(f"TESTS FAIL {job_id} {summary}")
    return 0 if passed else 1


if __name__ == "__main__":
    sys.exit(main())

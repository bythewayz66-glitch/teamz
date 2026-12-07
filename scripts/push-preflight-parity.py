#!/usr/bin/env python3
"""push-preflight-parity.py — ask the REAL push script what it would do.

`src/lib/pushPreflight.ts` predicts the governed push's refusals before the
runner dispatches it. The prediction is only worth having if it agrees with
the thing that actually pushes, so `pushPreflight.test.ts` drives this harness
once per fixture and compares.

The harness runs `scripts/push-mem20.py`'s own `main()` against a throwaway
bare origin and work clone — the same scaffolding `push-mem20.test.py` uses, so
no real push ever happens. It reports:

  {"pushed": <bool>, "refusals": ["<code>", ...], "output": "<script stdout>"}

`pushed` is the decision both sides must agree on. `refusals` maps the
script's refusal text onto the blocker codes the TypeScript module uses, so a
fixture that refuses can be checked code-for-code rather than only
pass/fail. The mapping lives here, in test scaffolding, deliberately: it is
the parity contract, not a second guard.

Usage:  echo '<fixture json>' | python3 scripts/push-preflight-parity.py
        fixture = {"files": {"a.md": "..."},
                   "patches": [{jobId, file, oldText, newText, message}, ...],
                   "state": {"jobs": [...], "approvals": [...]},
                   "repo": {"dirty": false, "diverge": false, "branch": "main"},
                   "maxPatches": 106}
"""
import io
import json
import subprocess
import sys
import tempfile
from contextlib import redirect_stdout
from pathlib import Path

HERE = Path(__file__).resolve().parent
import importlib.util

SPEC = importlib.util.spec_from_file_location("push_mem20", HERE / "push-mem20.py")
push = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(push)


def sh(*args, cwd):
    subprocess.run(args, cwd=str(cwd), check=True, capture_output=True, text=True)


def git(*args, cwd):
    return subprocess.run(
        ["git", "-C", str(cwd), *args], check=True, capture_output=True, text=True
    ).stdout.strip()


def make_repo(root: Path, files: dict, repo_spec: dict):
    origin = root / "origin.git"
    work = root / "work"
    sh("git", "init", "--bare", str(origin), cwd=root)
    sh("git", "clone", str(origin), str(work), cwd=root)
    sh("git", "config", "user.name", "Parity Runner", cwd=work)
    sh("git", "config", "user.email", "parity@example.com", cwd=work)
    branch = repo_spec.get("branch", "main")
    sh("git", "checkout", "-b", branch, cwd=work)
    for rel, text in files.items():
        target = work / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(text, encoding="utf-8")
    sh("git", "add", ".", cwd=work)
    sh("git", "commit", "-m", "seed", cwd=work)
    sh("git", "push", "origin", branch, cwd=work)
    if repo_spec.get("diverge"):
        # Someone else pushed to origin: a second clone commits and pushes,
        # so our work clone's HEAD is now behind origin/main.
        other = root / "other"
        sh("git", "clone", str(origin), str(other), cwd=root)
        sh("git", "checkout", branch, cwd=other)
        sh("git", "config", "user.name", "Other", cwd=other)
        sh("git", "config", "user.email", "other@example.com", cwd=other)
        (other / "OTHER.md").write_text("remote moved\n", encoding="utf-8")
        sh("git", "add", ".", cwd=other)
        sh("git", "commit", "-m", "other worker", cwd=other)
        sh("git", "push", "origin", branch, cwd=other)
    return origin, work


def map_refusal(line: str, patch_files: dict) -> str:
    """The blocker code the script's refusal corresponds to."""
    low = line.lower()
    if "bad jobid" in low:
        return "invalid_patch"
    if "bad or blocked path" in low:
        # The script folds malformed and blocked into one message; decide
        # which it was from the table it loaded, so the code is exact.
        rel = next((v for k, v in patch_files.items() if k in line), None)
        if rel is not None and push.validate_rel_path(rel) is None:
            return "blocked_path"
        return "blocked_path"
    if "oldtext" in low:
        return "invalid_patch"
    if "bad message" in low or "bad oldtext" in low or "bad newtext" in low:
        return "invalid_patch"
    if "diff changes" in low or "diff touches" in low or "deletes a file" in low:
        return "diff_shape"
    if "working tree is not clean" in low:
        return "dirty_tree"
    if "remote moved" in low or "repo is on branch" in low:
        return "head_behind_remote"
    return "unknown"


def main() -> int:
    fixture = json.loads(sys.stdin.read())
    files = fixture.get("files") or {}
    patches = fixture.get("patches") or []
    state = fixture.get("state") or {"jobs": [], "approvals": []}
    repo_spec = fixture.get("repo") or {}

    with tempfile.TemporaryDirectory() as td:
        tmp = Path(td)
        origin, work = make_repo(tmp, files, repo_spec)
        patch_dir = tmp / "patches"
        patch_dir.mkdir()
        for i, patch in enumerate(patches):
            job = patch.get("jobId") or f"job-unnamed-{i}"
            name = f"{job}.json" if len(patches) == 1 else f"{job}-{i}.json"
            (patch_dir / name).write_text(json.dumps(patch), encoding="utf-8")
        state_path = tmp / "state.json"
        state_path.write_text(json.dumps(state), encoding="utf-8")

        if repo_spec.get("dirty"):
            (work / "DIRTY.txt").write_text("uncommitted\n", encoding="utf-8")

        push.MEM20_ROOT = work
        push.PATCH_DIR = patch_dir
        push.APPLIED_DIR = patch_dir / "applied"
        push.STATE_PATH = state_path
        old_cap = push.MAX_BATCH_PATCHES
        push.MAX_BATCH_PATCHES = int(fixture.get("maxPatches", old_cap))
        buf = io.StringIO()
        try:
            with redirect_stdout(buf):
                code = push.main()
        finally:
            push.MAX_BATCH_PATCHES = old_cap
        output = buf.getvalue()

        before = int(git("rev-list", "--count", "HEAD", cwd=work))
        pushed = "PUSHED " in output

    refusals = []
    for line in output.splitlines():
        if line.startswith("PUSH REFUSED"):
            code_name = map_refusal(line, {})
            # resolve blocked_path vs invalid_patch against the patch's file
            if code_name == "blocked_path":
                rel = None
                for patch in patches:
                    if patch.get("file") and patch["file"] in line:
                        rel = patch["file"]
                        break
                if rel is not None:
                    try:
                        if push.validate_rel_path(rel) is not None:
                            code_name = "invalid_patch"
                    except Exception:
                        pass
            if code_name not in refusals:
                refusals.append(code_name)
    print(
        json.dumps(
            {"pushed": pushed, "exit_code": code, "refusals": refusals, "output": output}
        )
    )
    return 0


if __name__ == "__main__":
    sys.exit(main())

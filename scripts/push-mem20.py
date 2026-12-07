#!/usr/bin/env python3
"""push-mem20.py — the governed push step for the Teamz runner.

Runs as root via sudo (teamz may run ONLY this file, NOPASSWD — see
deploy/teamz-push-mem20.sudoers). It commits and pushes staged patches
to the mem20 repo on GitHub, and only when every check below passes
for each patch:

  1. Pending patches are taken from /var/lib/teamz-runner/patches/ in
     filename order, up to MAX_BATCH_PATCHES (106) per invocation, and
     processed one at a time: a patch whose job has no live Reviewer
     approval for the upgrade stage is skipped (not an error — it stays
     queued and the run reports NOTHING-TO-PUSH if nothing was ready).
     A patch that fails validation, or any safety check, STOPS the
     batch: patches already pushed stay pushed (each was verified on
     its own), the failing patch is reported, and the rest stay queued.
     (Before Nov 27, 2026 the rule was "more than one patch -> refuse",
     which blocked every push the moment a second patch was staged;
     Nov 27 fixed that to one patch per invocation. Nov 28, 2026
     batches that to 106, so a queue of approved patches drains in one
     run instead of one per runner invocation.)
  2. Each patch itself is valid: a well-formed job id, a repo-relative
     path that stays inside /opt/mem20, and a one-line message.
     Blocked, always: .github/ and .git/ paths, requirements.txt (the
     starlette cap lives there — Jesse decides that one), anything under
     secrets/, and *.env files. The table is NOT defined here: it is
     generated from `src/lib/blockedPathGuard.ts` into
     `blocked-paths.generated.json` next to this file, so this script,
     `stage_patch`, and the mechanical gate all read one table.
  3. The runner state shows the job sitting on its push stage
     ('upgrade') AND a live approval for that job + stage: approved,
     decidedBy 'reviewer', not yet consumed, not expired. The runner's
     governance gate is the primary enforcement; this is the on-disk
     re-check — the runner persists state before the gated command stage
     runs, so the approval is on disk by the time this script reads it.
  4. The repo is on branch main, the tree is clean, and HEAD equals
     origin/main (fetched first) — a moved remote means re-sync first.
     Re-checked for EVERY patch in the batch, since each push moves HEAD.
  5. The patch applies cleanly: oldText occurs exactly once in the
     current file. The resulting diff touches exactly one file, changes
     at most 50 lines, deletes no files, and touches no blocked path.
  6. Each push itself is verified: ls-remote origin main must equal the
     new HEAD after pushing.

Idempotent: if a patch's change is already the HEAD commit (same job
id in the commit message), the script reports ALREADY-PUSHED, archives
the patch, and moves on to the next patch instead of failing the stage
forever.

The patch file is treated as untrusted input throughout: it is written
by the teamz-owned endpoint, and this script runs as root. Nothing in
it reaches a shell — git is invoked by argv list only — and no secret
is ever printed. The GitHub token is root's own (gh auth / the git
credential store); it is never read, copied, or written anywhere by
this script.
"""

import json
import os
import re
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

MEM20_ROOT = Path("/opt/mem20")
PATCH_DIR = Path("/var/lib/teamz-runner/patches")
APPLIED_DIR = PATCH_DIR / "applied"
STATE_PATH = Path("/var/lib/teamz-runner/state.json")
PUSH_STAGE = "upgrade"
MAX_DIFF_LINES = 50
MAX_BATCH_PATCHES = 106
MAX_OLD_TEXT_CHARS = 2000
MAX_NEW_TEXT_CHARS = 5000
MAX_MESSAGE_CHARS = 200
GIT_TIMEOUT_S = 60

# The blocked-path table is NOT defined here. `src/lib/blockedPathGuard.ts`
# is the single source; `npm run build:blocked-paths` writes
# `blocked-paths.generated.json` next to this file, and the mechanical gate
# and `stage_patch` read the same table. The dict below is only the
# fallback for a single-file deploy that ships this script without the JSON
# (the sudoers rule names one file, so that deploy shape is real). It is not
# a second source of truth: `src/lib/blockedPathGuard.test.ts` asserts this
# fallback equals the constants, so drift is a red test, not a silent gap.
BLOCKED_PATHS_JSON = Path(__file__).resolve().parent / "blocked-paths.generated.json"
BLOCKED_PATHS_FALLBACK = {
    "version": 1,
    "prefixes": [".github/", ".git/"],
    "files": ["requirements.txt"],
    "segments": ["secrets", ".git"],
    "suffixes": [".env"],
}


def load_blocked_paths():
    """The blocked-path table, from the generated JSON when it is present.

    A missing JSON is not an error: the fallback is the same table, and
    refusing to push because a build artefact is absent would take the
    governed path down for a packaging mistake. A JSON that is present but
    malformed IS an error — a corrupt table must be loud, never silently
    replaced by a possibly older fallback.
    """
    try:
        raw = BLOCKED_PATHS_JSON.read_text(encoding="utf-8")
    except FileNotFoundError:
        return BLOCKED_PATHS_FALLBACK
    except OSError as err:
        raise RuntimeError(f"cannot read {BLOCKED_PATHS_JSON.name}: {err}")
    try:
        table = json.loads(raw)
    except ValueError as err:
        raise RuntimeError(f"{BLOCKED_PATHS_JSON.name} is not valid JSON: {err}")
    for key in ("prefixes", "files", "segments", "suffixes"):
        if not isinstance(table.get(key), list) or not all(
            isinstance(v, str) for v in table[key]
        ):
            raise RuntimeError(f"{BLOCKED_PATHS_JSON.name}: bad {key!r} list")
    return table


BLOCKED = load_blocked_paths()
BLOCKED_PREFIXES = tuple(BLOCKED["prefixes"])
BLOCKED_NAMES = set(BLOCKED["files"])
BLOCKED_SEGMENTS = set(BLOCKED["segments"])
BLOCKED_SUFFIXES = tuple(BLOCKED["suffixes"])

JOB_ID_RE = re.compile(r"^job-[a-z0-9][a-z0-9-]*$")
GIT_ENV = {"PATH": "/usr/local/bin:/usr/bin:/bin", "HOME": "/root", "LC_ALL": "C"}


def out(line):
    print(line, flush=True)


def refuse(reason):
    out(f"PUSH REFUSED: {reason}")
    return 1


def git(*args):
    """Run git in the repo by argv list only — never a shell."""
    try:
        proc = subprocess.run(
            ["git", "-C", str(MEM20_ROOT), *args],
            capture_output=True,
            text=True,
            timeout=GIT_TIMEOUT_S,
            env=GIT_ENV,
        )
    except subprocess.TimeoutExpired:
        raise RuntimeError(f"git {' '.join(args)} timed out after {GIT_TIMEOUT_S}s")
    return proc


def git_ok(*args):
    proc = git(*args)
    if proc.returncode != 0:
        raise RuntimeError(
            f"git {' '.join(args)} failed (exit {proc.returncode}): "
            f"{(proc.stdout + proc.stderr).strip()[:300]}"
        )
    return proc.stdout.strip()


def validate_rel_path(rel):
    """Repo-relative path, or None when malformed / escaping / blocked."""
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
        root = MEM20_ROOT.resolve()
        target = (root / rel).resolve()
    except (OSError, RuntimeError):
        return None
    if target != root and root not in target.parents:
        return None
    return target


def load_pending_patches():
    """All pending patches, sorted by filename. Each entry is
    (path, patch dict). An unreadable patch file is a hard error —
    a corrupt patch must be loud, never silently skipped."""
    if not PATCH_DIR.is_dir():
        return []
    pending = sorted(p for p in PATCH_DIR.glob("job-*.json") if p.is_file())
    out_patches = []
    for p in pending:
        try:
            out_patches.append((p, json.loads(p.read_text(encoding="utf-8"))))
        except (OSError, ValueError) as err:
            raise RuntimeError(f"cannot read pending patch {p.name}: {err}")
    return out_patches


def validate_patch(patch):
    job_id = patch.get("jobId")
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        raise RuntimeError(f"bad jobId in patch: {job_id!r}")
    rel = patch.get("file")
    target = validate_rel_path(rel)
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
    return job_id, rel, target, old_text, new_text, message.strip()


def find_live_approval(job_id):
    """Live unconsumed Reviewer approval for (job_id, 'upgrade'), or None
    when the job is unknown, is not on its push stage, or has no such
    approval. Raises only when the runner state itself cannot be read —
    every other case is a patch that is not ready to push, not an error.
    The job sitting on its push stage AND the approval are both required:
    the runner's governance gate is the primary enforcement; this is the
    on-disk re-check."""
    try:
        state = json.loads(STATE_PATH.read_text(encoding="utf-8"))
    except (OSError, ValueError) as err:
        raise RuntimeError(f"cannot read runner state: {err}")
    job = next((j for j in state.get("jobs", []) if j.get("id") == job_id), None)
    if job is None:
        return None
    stages = job.get("stages", [])
    idx = job.get("currentStageIndex")
    current = stages[idx].get("stage") if isinstance(idx, int) and 0 <= idx < len(stages) else None
    if current != PUSH_STAGE:
        return None
    for approval in state.get("approvals", []):
        if (
            approval.get("jobId") == job_id
            and approval.get("stage") == PUSH_STAGE
            and approval.get("status") == "approved"
            and approval.get("decidedBy") == "reviewer"
            and approval.get("consumedAt") is None
            and not approval.get("expiredAt")
        ):
            return approval.get("id")
    return None


def archive_patch(patch_path, job_id):
    APPLIED_DIR.mkdir(parents=True, exist_ok=True)
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    dest = APPLIED_DIR / f"{job_id}-{stamp}.json"
    patch_path.replace(dest)
    return dest


def push_one(patch_path, vals, approval_id):
    """Push ONE approved patch, with its own full verification (repo
    preconditions re-checked here, since an earlier patch in the same
    batch already moved HEAD; the diff guards; the push verification).
    Returns 'pushed' or 'already-pushed'. Raises RuntimeError on any
    failure — after restoring the tree, so a half-applied patch never
    lingers for the next patch in the batch."""
    job_id, rel, target, old_text, new_text, message = vals
    try:

        # Repo preconditions: main, clean tree, HEAD == origin/main.
        branch = git_ok("rev-parse", "--abbrev-ref", "HEAD")
        if branch != "main":
            raise RuntimeError(f"repo is on branch {branch!r}, not 'main'")
        if git_ok("status", "--porcelain"):
            raise RuntimeError("working tree is not clean — refusing to push on top of unrelated changes")
        git_ok("fetch", "origin", "main")
        head = git_ok("rev-parse", "HEAD")
        origin_main = git_ok("rev-parse", "origin/main")
        if head != origin_main:
            raise RuntimeError(
                f"HEAD {head[:12]} != origin/main {origin_main[:12]} — remote moved, re-sync first"
            )

        current = target.read_text(encoding="utf-8")
        occurrences = current.count(old_text)
        if occurrences == 0 and new_text in current:
            # Already pushed (e.g. a previous run was killed after the
            # push but before archiving): verify HEAD is the push commit
            # and report it instead of failing the stage forever.
            last_msg = git_ok("log", "-1", "--format=%B")
            if job_id in last_msg:
                origin = git_ok("ls-remote", "origin", "main").split()[0]
                if origin == head:
                    archive_patch(patch_path, job_id)
                    out(f"ALREADY-PUSHED: {head} {rel} (job {job_id}, approval {approval_id})")
                    return "already-pushed"
            raise RuntimeError(
                f"oldText not found in {rel} and the change does not match the HEAD commit — refusing"
            )
        if occurrences != 1:
            raise RuntimeError(f"oldText occurs {occurrences} times in {rel} — must occur exactly once")

        # Apply, then guard the resulting diff before anything is staged.
        target.write_text(current.replace(old_text, new_text, 1), encoding="utf-8")
        numstat = git_ok("diff", "--numstat")
        changed = [line for line in numstat.splitlines() if line.strip()]
        if len(changed) != 1:
            raise RuntimeError(f"diff touches {len(changed)} files, expected exactly 1 — refusing")
        added_s, removed_s, changed_file = changed[0].split("\t")
        if changed_file != rel:
            raise RuntimeError(f"diff touches {changed_file!r}, expected {rel!r} — refusing")
        try:
            added_n, removed_n = int(added_s), int(removed_s)
        except ValueError:
            raise RuntimeError(f"diff is not a text diff ({changed[0]!r}) — refusing")
        if added_n + removed_n > MAX_DIFF_LINES:
            raise RuntimeError(
                f"diff changes {added_n + removed_n} lines, cap is {MAX_DIFF_LINES} — refusing"
            )
        if git_ok("diff", "--diff-filter=D", "--name-only"):
            raise RuntimeError("diff deletes a file — refusing")
        if validate_rel_path(changed_file) is None:
            raise RuntimeError(f"diff touches blocked path {changed_file!r} — refusing")

        # Commit (repo identity when set, else a clearly-marked runner
        # identity) and push, then verify the remote actually moved.
        name = git("config", "user.name").stdout.strip()
        email = git("config", "user.email").stdout.strip()
        full_message = (
            f"{message}\n\n"
            f"Pushed via the Teamz governed push path "
            f"(Reviewer approval {approval_id}, job {job_id})."
        )
        git_ok("add", "--", rel)
        git_ok(
            "-c",
            f"user.name={name or 'Teamz Runner'}",
            "-c",
            f"user.email={email or 'teamz@mem20.com'}",
            "commit",
            "-m",
            full_message,
        )
        new_head = git_ok("rev-parse", "HEAD")
        git_ok("push", "origin", "main")
        remote = git_ok("ls-remote", "origin", "main").split()[0]
        if remote != new_head:
            raise RuntimeError(
                f"push verification failed: origin/main is {remote[:12]}, expected {new_head[:12]}"
            )
        archive_patch(patch_path, job_id)
        out(
            f"PUSHED {new_head} {rel} +{added_s}/-{removed_s} "
            f"origin/main={remote} approval={approval_id} job={job_id}"
        )
        return "pushed"
    except RuntimeError as err:
        # A half-applied patch must never linger in the tree: restore it
        # so the next run (or a human) sees a clean repo.
        try:
            if git("status", "--porcelain").stdout.strip():
                git("checkout", "--", ".")
        except Exception:
            pass
        raise
    except OSError as err:
        raise RuntimeError(f"filesystem error: {err}")


def main():
    try:
        pending = load_pending_patches()
    except RuntimeError as err:
        return refuse(str(err))
    if not pending:
        out("NOTHING-TO-PUSH: no staged patch")
        return 0
    # Batch (Nov 28, 2026): process up to MAX_BATCH_PATCHES pending
    # patches in filename order, one at a time, each with its own
    # verification in push_one. A patch whose job has no live Reviewer
    # approval is not an error — it is not ready, so it is skipped and
    # stays queued. The FIRST failure — an invalid patch, an unreadable
    # runner state, or any failed check/push in push_one — STOPS the
    # batch: patches already pushed stay pushed (each was verified on
    # its own), the failing patch is named in the refusal, and the rest
    # stay queued for a later run. Never refuse the whole batch up
    # front just because several patches are pending.
    batch = pending[:MAX_BATCH_PATCHES]
    pushed = 0
    skipped = 0
    for patch_path, patch in batch:
        try:
            vals = validate_patch(patch)
        except RuntimeError as err:
            return refuse(f"{patch_path.name}: {err} (pushed {pushed} before stopping)")
        job_id = vals[0]
        try:
            approval_id = find_live_approval(job_id)
        except RuntimeError as err:
            return refuse(f"{patch_path.name}: {err} (pushed {pushed} before stopping)")
        if approval_id is None:
            skipped += 1
            continue
        try:
            push_one(patch_path, vals, approval_id)
        except RuntimeError as err:
            return refuse(f"{patch_path.name}: {err} (pushed {pushed} before stopping)")
        pushed += 1
    if pushed == 0:
        out("NOTHING-TO-PUSH: no staged patch has a live Reviewer approval")
        return 0
    remaining = len(pending) - len(batch)
    summary = f"BATCH DONE: pushed {pushed} patch(es), skipped {skipped} not-ready"
    if remaining > 0:
        summary += f", {remaining} more queued beyond the {MAX_BATCH_PATCHES}-patch batch cap"
    out(summary)
    return 0


if __name__ == "__main__":
    sys.exit(main())

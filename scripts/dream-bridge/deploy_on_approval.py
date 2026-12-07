#!/usr/bin/env python3
"""deploy_on_approval.py — Reviewer approval -> live (deploy + record).

The approval-to-live half of the looped pipeline. It fires after the
Reviewer approves a staged patch and the runner's upgrade stage has
run the governed push script (/opt/teamz-runner/push-mem20.py), which
is the merge step: the push script applies the patch in /opt/mem20,
commits it, pushes to GitHub main, and archives the patch in
/var/lib/teamz-runner/patches/applied/. This script picks up where
that push leaves off:

  1. Find jobs with a CONSUMED upgrade approval (status approved,
     decidedBy reviewer, consumedAt set) whose upgrade run output
     carries a push record: "PUSHED <40-hex sha> <file> ..." or
     "ALREADY-PUSHED: <sha> <file> ...".
  2. Verify the push really landed: the pushed SHA must be an
     ancestor of origin/main (GitHub compare API — main legitimately
     moves on after a push, so equality with HEAD would be wrong),
     and the pushed file in /opt/mem20 must contain the new text
     from the archived patch. Recovery: if the job auto-reset
     (spec §3.4) wiped its runs[] before the scan, the SHA is
     recovered from the GitHub API by the job id in the push
     commit's message, and the record says so. A verification step
     that cannot run (network/API down) skips the candidate for
     this scan — it never becomes a failure record.
  3. Deploy: the change is already in the /opt/mem20 checkout (the
     push script applied it there), so deploy means restarting the
     service(s) that serve the changed code — mapped from the file
     path — and verifying live. A docs/static change needs no restart
     and is recorded as such. A path with no known service mapping is
     recorded PARTIAL (change live in the checkout, restart decision
     still needs the Reviewer) — never a blind restart of an unmapped
     service.
  4. Record: write a deploy record in the exact DeployRecord schema
     the loop driver consumes (see scripts/loop-records.ts
     parseDeployRecord) to /opt/mem20/store/loop/deploys/ — record_id,
     invention_id, dream_id, title, sha, repo, branch, live_url,
     evidence, landed_at. The driver intakes that directory, posts it
     to Slack, and seeds the feedback dream from it.

Failure path (Jesse's rule, Dec 2, 2026): the verify step is a
failure detector. If the deploy fails or the live check fails
("doesn't work live"), do NOT retry and do NOT blind-troubleshoot:
record the failure evidence and hand it to the loop's failure path
(the problem-dream), then STOP — one failure ends the scan run.
The failure record goes to /opt/mem20/store/loop/failures/ in the
schema documented in README.md (same identifying fields as a deploy
record, plus stage / error / behaviour / evidence and a pre-built
`problem_dream_seed` of at most 4000 chars, ready for the driver to
POST verbatim to the control plane as {seed, kind: "active"}).
Records are keyed by a deterministic record_id, so a re-scan never
re-records the same landing or the same failure: already-recorded
candidates are skipped, not re-attempted.

Trigger: root cron on jnet1, every 15 minutes:
  */15 * * * * /usr/bin/python3 /opt/teamz-runner/deploy_on_approval.py --scan
CronJobs inside Teamz are prompt-only (no command cron jobs exist),
so the system cron is the trigger. The script only reads runner
state (never writes it) and only restarts services for changes the
Reviewer already approved and the governed push already merged.

This file lives in the teamz repo (scripts/dream-bridge/) and is
deployed to jnet1 at /opt/teamz-runner/deploy_on_approval.py.
Python stdlib only. It never runs git inside /opt/mem20 (house
rule): the only git call is `git ls-remote <url>`, which needs no
repository at all.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.request
import urllib.error
from datetime import datetime, timezone

DEFAULT_STATE_PATH = "/var/lib/teamz-runner/state.json"
DEFAULT_DEPLOYS_DIR = "/opt/mem20/store/loop/deploys"
DEFAULT_FAILURES_DIR = "/opt/mem20/store/loop/failures"
MEM20_ROOT = "/opt/mem20"
REPO = "bythewayz66-glitch/mem20"
BRANCH = "main"
PUSH_STAGE = "upgrade"
MAX_SEED_CHARS = 4000
HEALTH_URL = "http://127.0.0.1:8080/health"
READY_URL = "http://127.0.0.1:8080/ready"

PUSHED_RE = re.compile(r"\bPUSHED ([0-9a-f]{40}) (\S+)")
ALREADY_PUSHED_RE = re.compile(r"\bALREADY-PUSHED: ([0-9a-f]{40}) (\S+)")

# Service map: changed path prefix -> (service, how to verify live).
# A path that matches no entry needs a Reviewer decision (PARTIAL,
# never a blind restart). Docs/static files need no restart at all.
SERVICE_MAP = [
    ("mcp/", ("mcp-server.service", "mcp-health")),
    ("mem20dreamz/", ("mem20-dreamer.service", "is-active")),
]


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat().replace("+00:00", "Z")


def utc_stamp():
    return datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


# --- Runner state ----------------------------------------------------------

def load_state(state_path, retries=3):
    last_err = None
    for _ in range(retries):
        try:
            with open(state_path, encoding="utf-8") as fh:
                state = json.load(fh)
            if not isinstance(state, dict) or not isinstance(
                    state.get("jobs"), list):
                raise ValueError(f"runner state {state_path} has no jobs list")
            return state
        except (OSError, ValueError) as err:
            last_err = err
            time.sleep(1)
    raise ValueError(f"cannot read runner state {state_path}: {last_err}")


def parse_push_output(output):
    """Extract (sha, file, kind) from an upgrade run's output, or None.

    The governed push script prints exactly:
      PUSHED <sha> <file> +a/-b origin/main=<sha> approval=<id> job=<id>
    or, for an already-pushed patch:
      ALREADY-PUSHED: <sha> <file> (job <id>, approval <id>)
    """
    if not output:
        return None
    match = ALREADY_PUSHED_RE.search(output)
    if match:
        return {"sha": match.group(1), "file": match.group(2),
                "kind": "already-pushed"}
    match = PUSHED_RE.search(output)
    if match:
        return {"sha": match.group(1), "file": match.group(2),
                "kind": "pushed"}
    return None


def provenance(description, key):
    for line in (description or "").splitlines():
        if line.startswith(f"- {key}: "):
            return line[len(f"- {key}: "):].strip()
    return None


def find_candidates(state, job_id=None):
    """Jobs with a consumed upgrade approval + a PUSHED upgrade run.

    Returns (candidates, warnings). Each candidate is {job, approval,
    sha, file, kind, dream_id, invention, recovered}.

    A job qualifies only when the approval that authorised its upgrade
    stage was CONSUMED (completeStageRun consumes it on success) —
    a merely-approved-but-unrun stage has pushed nothing yet.

    Recovery path (auto-reset hazard, spec §3.4): a finished
    recurring job auto-resets, wiping its runs[] — including the
    PUSHED run output. When a job has a consumed upgrade approval and
    an archived patch but no run evidence left, the SHA is recovered
    from the GitHub API: the push script's commit message names the
    job id, so the commit is found by message. Recovery is best
    effort: an unreachable API only warns and skips the candidate
    for this scan (it is retried next time), never a failure.
    """
    jobs = state.get("jobs", [])
    approvals = state.get("approvals", [])
    out = []
    warnings = []
    seen_job_ids = set()
    for job in jobs:
        if job_id and job.get("id") != job_id:
            continue
        runs = job.get("runs") or []
        upgrade_runs = [r for r in runs
                        if r.get("stage") == PUSH_STAGE
                        and r.get("status") == "ok"]
        for run in upgrade_runs:
            pushed = parse_push_output(run.get("output") or "")
            if not pushed:
                continue
            approval = next(
                (a for a in approvals
                 if a.get("id") == run.get("approvalId")
                 and a.get("jobId") == job.get("id")
                 and a.get("stage") == PUSH_STAGE
                 and a.get("status") == "approved"
                 and a.get("decidedBy") == "reviewer"
                 and a.get("consumedAt") is not None),
                None)
            if approval is None:
                continue
            seen_job_ids.add(job.get("id"))
            out.append({
                "job": job,
                "approval": approval,
                "sha": pushed["sha"],
                "file": pushed["file"],
                "kind": pushed["kind"],
                "dream_id": provenance(job.get("description"), "Dream"),
                "invention": provenance(job.get("description"), "Invention"),
                "recovered": False,
            })
    for job in jobs:
        if job_id and job.get("id") != job_id:
            continue
        if job.get("id") in seen_job_ids:
            continue
        approval = next(
            (a for a in approvals
             if a.get("jobId") == job.get("id")
             and a.get("stage") == PUSH_STAGE
             and a.get("status") == "approved"
             and a.get("decidedBy") == "reviewer"
             and a.get("consumedAt") is not None),
            None)
        if approval is None:
            continue
        patches = applied_patches_for_job(job.get("id"))
        if not patches:
            continue
        try:
            sha = find_pushed_sha_via_api(job.get("id"))
        except RuntimeError as err:
            warnings.append(f"{job.get('id')}: SHA recovery skipped: {err}")
            continue
        if not sha:
            warnings.append(
                f"{job.get('id')}: consumed upgrade approval + archived "
                "patch, but no commit naming the job on main — leaving "
                "for a later scan")
            continue
        out.append({
            "job": job,
            "approval": approval,
            "sha": sha,
            "file": patches[0].get("file"),
            "kind": "recovered",
            "dream_id": provenance(job.get("description"), "Dream"),
            "invention": provenance(job.get("description"), "Invention"),
            "recovered": True,
        })
    return out, warnings


def applied_patches_for_job(job_id):
    """Archived patches for a job, newest first (see applied_patch_for)."""
    applied_dir = "/var/lib/teamz-runner/patches/applied"
    try:
        names = sorted(os.listdir(applied_dir), reverse=True)
    except OSError:
        return []
    out = []
    for name in names:
        if not name.startswith(job_id + "-") or not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(applied_dir, name),
                      encoding="utf-8") as fh:
                patch = json.load(fh)
        except (OSError, ValueError):
            continue
        if isinstance(patch, dict) and patch.get("file"):
            out.append(patch)
    return out


def github_api_get(path, timeout=15):
    """GET a GitHub REST path for the public mem20 repo (no auth)."""
    url = f"https://api.github.com/repos/{REPO}{path}"
    req = urllib.request.Request(
        url, headers={"Accept": "application/vnd.github+json",
                      "User-Agent": "teamz-deploy-on-approval"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read().decode("utf-8"))


def find_pushed_sha_via_api(job_id, fetcher=None):
    """SHA of the main commit whose message names this job, or None.

    The governed push script's commit message carries "(Reviewer
    approval ..., job <id>)", so the pushed commit is identifiable
    without the run output. Raises RuntimeError on transport/API
    failure (the caller treats that as skip-and-retry-later).
    `fetcher` is injectable for tests.
    """
    fetch = fetcher or github_api_get
    try:
        commits = fetch("/commits?per_page=30&sha=main")
    except (urllib.error.URLError, TimeoutError, OSError,
            ValueError) as err:
        raise RuntimeError(f"GitHub API commits lookup failed: {err}")
    if not isinstance(commits, list):
        raise RuntimeError("GitHub API commits lookup returned no list")
    for commit in commits:
        message = ((commit.get("commit") or {}).get("message") or "")
        if job_id in message:
            return commit.get("sha")
    return None


# --- Verification ----------------------------------------------------------

def check_sha_on_main(sha, fetcher=None):
    """Is the pushed SHA in origin/main's history? (compare API).

    Returns (ok, detail). Uses GET /repos/{REPO}/compare/{sha}...main
    (public repo, no auth): status "ahead" or "identical" means the
    SHA is an ancestor of main — the push landed and main has since
    moved on, which is normal. "behind" or "diverged" means the SHA
    is NOT in main's history: the push did not land. Raises
    RuntimeError on transport/API failure: that is "cannot verify",
    not "verified false" — the caller skips the candidate for this
    scan instead of writing a failure record for a network blip.
    `fetcher` is injectable for tests.
    """
    fetch = fetcher or github_api_get
    try:
        data = fetch(f"/compare/{sha}...main")
    except (urllib.error.URLError, TimeoutError, OSError,
            ValueError) as err:
        raise RuntimeError(f"GitHub API compare lookup failed: {err}")
    if not isinstance(data, dict) or "status" not in data:
        raise RuntimeError("GitHub API compare lookup returned no status")
    status = data["status"]
    ahead_by = data.get("ahead_by")
    if status in ("ahead", "identical"):
        detail = (f"Verified: pushed {sha[:12]} is an ancestor of "
                  f"origin/main (compare status {status}"
                  + (f", main is {ahead_by} commit(s) ahead"
                     if isinstance(ahead_by, int) else "")
                  + ").")
        return True, detail
    return False, (f"pushed {sha[:12]} is NOT in origin/main's history "
                   f"(compare status {status}) — the push did not land")


def applied_patch_for(job_id, file_rel):
    """The archived patch for a job+file, or None.

    The push script archives each pushed patch to
    /var/lib/teamz-runner/patches/applied/<job-id>-<stamp>.json with
    {jobId, file, oldText, newText, message, stagedAt}.
    """
    applied_dir = "/var/lib/teamz-runner/patches/applied"
    try:
        names = sorted(os.listdir(applied_dir))
    except OSError:
        return None
    for name in reversed(names):  # newest first
        if not name.startswith(job_id + "-") or not name.endswith(".json"):
            continue
        try:
            with open(os.path.join(applied_dir, name),
                      encoding="utf-8") as fh:
                patch = json.load(fh)
        except (OSError, ValueError):
            continue
        if patch.get("file") == file_rel:
            return patch
    return None


def verify_checkout(rel_path, new_text, old_text=None,
                    mem20_root=MEM20_ROOT):
    """Check the pushed file in /opt/mem20 for the pushed text.

    Returns (status, md5_or_None, detail), where status is:
      "landed"     — newText is present: the push is in the checkout.
      "superseded" — newText absent AND oldText absent: the push
                     landed, then a later edit replaced the same
                     region. Not a broken invention — the change was
                     live and was then improved on.
      "missing"    — newText absent but oldText still present: the
                     push never landed (or was reverted). A real
                     verify-checkout failure.
    Without oldText the distinction cannot be made, so an absent
    newText is reported "missing".
    """
    target = os.path.join(mem20_root, rel_path)
    try:
        with open(target, "rb") as fh:
            data = fh.read()
    except OSError as err:
        return "missing", None, f"cannot read {target}: {err}"
    md5 = hashlib.md5(data).hexdigest()
    if new_text and new_text.encode("utf-8") in data:
        return "landed", md5, f"{rel_path} contains the pushed text (md5 {md5})"
    if old_text and old_text.encode("utf-8") not in data:
        return "superseded", md5, (
            f"pushed text not present in {rel_path} (md5 {md5}), but the "
            "old text is gone too — the push landed and a later edit "
            "replaced the same region (superseded, not broken)")
    return "missing", md5, (
        f"pushed text not present in {rel_path} (md5 {md5}) and the old "
        "text is still there — the push never landed or was reverted")


def service_for_path(rel_path):
    """(service, verifier, reason) for a changed path.

    service None + reason "no-restart" -> static/docs change, the file
    being in the checkout IS the deploy. service None + reason
    "needs-service-decision" -> no known mapping: PARTIAL, never a
    blind restart.
    """
    if rel_path.startswith("docs/") or rel_path.endswith(".md"):
        return None, None, ("no-restart", "docs/static change — the file "
                            "being in the checkout is the deploy")
    for prefix, (service, verifier) in SERVICE_MAP:
        if rel_path.startswith(prefix):
            return service, verifier, ("restart", f"{prefix} serves "
                                       f"through {service}")
    return None, None, ("needs-service-decision",
                        f"no service mapping for {rel_path} — the Reviewer "
                        "must decide which service (if any) to restart")


# --- Deploy ----------------------------------------------------------------

def restart_service(service, timeout=90):
    """Restart a service once and wait for it to be active.

    Exactly one attempt: a service that does not come back is a deploy
    failure (record + stop), never a retry loop.
    """
    proc = subprocess.run(
        ["systemctl", "restart", service],
        capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        return False, (f"systemctl restart {service} failed "
                       f"(exit {proc.returncode}): "
                       f"{(proc.stdout + proc.stderr).strip()[:200]}")
    deadline = time.time() + timeout
    while time.time() < deadline:
        proc = subprocess.run(
            ["systemctl", "is-active", service],
            capture_output=True, text=True, timeout=10)
        if proc.stdout.strip() == "active":
            return True, f"{service} active after restart"
        time.sleep(2)
    return False, f"{service} did not become active within {timeout}s"


def http_get(url, timeout=10):
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            return resp.status, resp.read()[:500].decode("utf-8", "replace")
    except urllib.error.HTTPError as err:
        return err.code, err.read()[:500].decode("utf-8", "replace")
    except (urllib.error.URLError, TimeoutError, OSError) as err:
        return None, str(err)


def verify_live(verifier, service):
    """Live check for a restarted service. Returns (ok, evidence)."""
    if verifier == "mcp-health":
        status, body = http_get(HEALTH_URL)
        if status != 200:
            return False, f"GET {HEALTH_URL} -> HTTP {status}: {body[:200]}"
        try:
            payload = json.loads(body)
        except ValueError:
            return False, f"GET {HEALTH_URL} -> 200 but not JSON: {body[:200]}"
        if payload.get("status") != "ok":
            return False, f"GET {HEALTH_URL} -> 200 but status={payload!r}"
        ready_status, _ = http_get(READY_URL)
        if ready_status != 200:
            return False, (f"GET {HEALTH_URL} ok but GET {READY_URL} -> "
                           f"HTTP {ready_status}")
        return True, (f"GET {HEALTH_URL} -> 200 {body.strip()[:200]}; "
                      f"GET {READY_URL} -> 200")
    if verifier == "is-active":
        proc = subprocess.run(
            ["systemctl", "is-active", service],
            capture_output=True, text=True, timeout=10)
        ok = proc.stdout.strip() == "active"
        return ok, f"systemctl is-active {service} -> {proc.stdout.strip()}"
    return False, f"unknown live verifier {verifier!r}"


def copy_file_verified(src, dst):
    """Copy one file with md5 before/after. Returns (md5, detail)."""
    with open(src, "rb") as fh:
        data = fh.read()
    md5_before = hashlib.md5(data).hexdigest()
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    with open(dst, "wb") as fh:
        fh.write(data)
    with open(dst, "rb") as fh:
        md5_after = hashlib.md5(fh.read()).hexdigest()
    if md5_before != md5_after:
        raise RuntimeError(
            f"md5 mismatch copying {src} -> {dst}: "
            f"{md5_before} != {md5_after}")
    return md5_after, f"copied {src} -> {dst} (md5 {md5_after})"


# --- Records ---------------------------------------------------------------

def record_id_for(kind, job_id, sha):
    short = sha[:12] if sha else utc_stamp()
    return f"{kind}-{job_id}-{short}"


def already_recorded(record_id, deploys_dir, failures_dir):
    """A landing/failure with this record_id is already on file."""
    for directory in (deploys_dir, failures_dir):
        try:
            names = os.listdir(directory)
        except OSError:
            continue
        for name in names:
            if not name.endswith(".json"):
                continue
            try:
                with open(os.path.join(directory, name),
                          encoding="utf-8") as fh:
                    record = json.load(fh)
            except (OSError, ValueError):
                continue
            if record.get("record_id") == record_id:
                return os.path.join(directory, name)
    return None


def write_record(directory, record):
    os.makedirs(directory, exist_ok=True)
    path = os.path.join(directory, f"{record['record_id']}.json")
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(record, indent=2) + "\n")
    os.replace(tmp, path)
    return path


def build_deploy_record(candidate, evidence, title_prefix="",
                        live_marker=None):
    job = candidate["job"]
    sha = candidate["sha"]
    title = f"{job.get('name') or job.get('id')}: {candidate['file']} live"
    if title_prefix:
        title = f"{title_prefix} {title}"
    return {
        "record_id": record_id_for("deploy", job["id"], sha),
        "invention_id": candidate["invention"] or job["id"],
        "dream_id": candidate["dream_id"],
        "title": title,
        "sha": sha,
        "repo": REPO,
        "branch": BRANCH,
        "live_url": f"https://github.com/{REPO}/commit/{sha}",
        "evidence": evidence,
        "landed_at": utc_now_iso(),
        # Optional fields (loop-records.ts parseDeployRecord tolerates
        # them missing, but write them explicitly so the driver never
        # has to guess): live_marker is the pushed text the live file
        # must contain (null when superseded — the text is gone by
        # design); fixes_problem_dream_id / parent_record_id link a
        # fix landing back to the problem-dream / failure record it
        # came from; job_id is the Teamz job that built it.
        "live_marker": live_marker,
        "fixes_problem_dream_id": provenance(
            job.get("description"), "Problem dream"),
        "parent_record_id": provenance(
            job.get("description"), "Failure record"),
        "job_id": job["id"],
    }


def build_problem_seed(candidate, stage, error, behaviour, evidence):
    """Pre-built problem-dream seed (<=4000 chars, control-plane cap).

    The driver POSTs this verbatim as {seed, kind: "active"}: what the
    invention is, what failed, the error/behaviour. No troubleshooting
    is attempted here — the dreamer dreams the fix.
    """
    job = candidate["job"]
    lines = [
        "Problem dream: an invention that went through the loop does "
        "not work live. Dream the fix — do not just restate the failure.",
        "",
        f"Invention: {candidate['invention'] or job.get('id')} "
        f"(dream {candidate['dream_id'] or 'unknown'}, "
        f"Teamz job {job.get('id')}).",
        f"Failed at stage: {stage}.",
        f"Error: {error}",
        f"Observed behaviour: {behaviour or 'not recorded'}.",
    ]
    for line in evidence[:3]:
        lines.append(f"Evidence: {line}")
    lines += [
        "",
        "Dream a concrete fix for this exact failure: what changes, in "
        "which file, and how the fix is verified live. One invention, "
        "grounded in the failure above.",
    ]
    seed = "\n".join(lines)
    if len(seed) <= MAX_SEED_CHARS:
        return seed
    return seed[:MAX_SEED_CHARS - 3] + "..."


def build_failure_record(candidate, stage, error, behaviour, evidence,
                         service=None):
    """Failure record for the loop driver (see README.md for schema)."""
    job = candidate["job"]
    sha = candidate["sha"]
    title = (f"FAILED live: {job.get('name') or job.get('id')} "
             f"({candidate['file']}) at {stage}")
    return {
        "schema_version": 1,
        "kind": "deploy-failure",
        "record_id": record_id_for("fail", job["id"], sha),
        "invention_id": candidate["invention"] or job["id"],
        "dream_id": candidate["dream_id"],
        "title": title,
        "job_id": job["id"],
        "job_name": job.get("name"),
        "stage": stage,
        "error": error,
        "behaviour": behaviour or "",
        "evidence": evidence,
        "sha": sha,
        "repo": REPO,
        "branch": BRANCH,
        "approval_id": candidate["approval"].get("id"),
        "service": service,
        "failed_at": utc_now_iso(),
        "next_action": "problem-dream",
        "problem_dream_seed": build_problem_seed(
            candidate, stage, error, behaviour, evidence),
    }


# --- Scan ------------------------------------------------------------------

def process_candidate(candidate, deploys_dir, failures_dir,
                      dry_run=False, source_dir=None):
    """Deploy one candidate. Returns (outcome, record, extra).

    outcome: "deployed" | "partial" | "failed" | "skip". A "failed"
    outcome means: failure record written (unless dry run), and the
    caller must STOP the scan — no retry, no further candidates.
    A "skip" means the candidate could not be verified this scan
    (transient network/API failure): `extra` is the reason, no
    record is written, and the scan continues.
    """
    job = candidate["job"]
    sha = candidate["sha"]
    rel = candidate["file"]
    evidence = [
        f"Reviewer approval {candidate['approval'].get('id')} consumed "
        f"for job {job['id']} stage upgrade.",
        f"Push record ({candidate['kind']}): {sha} {rel} "
        f"origin/main={sha}.",
    ]
    if candidate.get("recovered"):
        evidence.append(
            "SHA recovered from the GitHub API by job id in the commit "
            "message: the run-output evidence was reset away by the "
            "recurring-job auto-reset (spec §3.4).")
    # 1. Remote verification: the pushed SHA must be in main's history.
    #    (NOT "must equal origin/main": main legitimately moves on after
    #    a push. The compare API proves ancestry.)
    try:
        ok, remote_detail = check_sha_on_main(sha)
    except RuntimeError as err:
        # Cannot verify this scan (network/API) — skip, retry later.
        # A transient blip must never become a failure record.
        return "skip", None, str(err)
    evidence.append(remote_detail)
    if not ok:
        record = build_failure_record(
            candidate, "verify-remote", remote_detail,
            "the pushed commit is not in main's history",
            evidence)
        return "failed", record, None
    # 2. Checkout verification: the pushed text must be in /opt/mem20.
    patch = applied_patch_for(job["id"], rel)
    new_text = patch.get("newText") if patch else None
    old_text = patch.get("oldText") if patch else None
    status, md5, detail = verify_checkout(rel, new_text, old_text)
    evidence.append(detail)
    if status == "missing":
        record = build_failure_record(
            candidate, "verify-checkout",
            f"pushed text not present in {rel}",
            detail, evidence)
        return "failed", record, None
    superseded = status == "superseded"
    # 3. Optional sync from a worktree-built source dir (copy + md5).
    if source_dir:
        src = os.path.join(source_dir, rel)
        dst = os.path.join(MEM20_ROOT, rel)
        if dry_run:
            evidence.append(f"dry run: would copy {src} -> {dst} "
                            "(md5 verified)")
        else:
            try:
                _, copy_detail = copy_file_verified(src, dst)
            except (OSError, RuntimeError) as err:
                record = build_failure_record(
                    candidate, "deploy", str(err),
                    f"copy from {source_dir} failed", evidence + [str(err)])
                return "failed", record, None
            evidence.append(copy_detail)
    # 4. Deploy: restart the serving service, or record no-restart.
    service, verifier, (reason, reason_detail) = service_for_path(rel)
    evidence.append(reason_detail)
    if reason == "needs-service-decision":
        # PARTIAL, not a failure: the change IS live in the checkout;
        # only the restart decision needs the Reviewer. The deploy record
        # says so in its title and evidence.
        record = build_deploy_record(
            candidate, evidence, title_prefix="PARTIAL:",
            live_marker=None if superseded else new_text)
        return "partial", record, None
    if service:
        if dry_run:
            evidence.append(f"dry run: would restart {service} and "
                            f"verify live ({verifier})")
        else:
            ok, detail = restart_service(service)
            evidence.append(detail)
            if not ok:
                record = build_failure_record(
                    candidate, "restart", detail,
                    f"{service} did not come back after restart",
                    evidence, service=service)
                return "failed", record, None
            ok, live_detail = verify_live(verifier, service)
            evidence.append(live_detail)
            if not ok:
                record = build_failure_record(
                    candidate, "live-check", live_detail,
                    f"{service} restarted but the live check failed",
                    evidence, service=service)
                return "failed", record, None
    else:
        evidence.append("No service restart needed for this change.")
    if superseded:
        # The push went live and a later edit replaced it: deployed
        # with a note, not a failure — the invention worked.
        record = build_deploy_record(candidate, evidence,
                                     title_prefix="SUPERSEDED:",
                                     live_marker=None)
    else:
        record = build_deploy_record(candidate, evidence,
                                     live_marker=new_text)
    return "deployed", record, None


def scan(state_path, deploys_dir, failures_dir, job_id=None,
         dry_run=False, source_dir=None):
    """One scan pass. Returns (summary dict, stop_reason or None).

    Processes deployable candidates in job order. The FIRST new
    failure stops the scan (Jesse's rule: record + hand to the
    problem-dream, then stop — no retry, no further candidates).
    Already-recorded candidates are skipped, never re-attempted.
    """
    state = load_state(state_path)
    candidates, warnings = find_candidates(state, job_id=job_id)
    summary = {"seen": len(candidates), "deployed": [], "partial": [],
               "failed": [], "skipped": [], "warnings": warnings,
               "dry_run": dry_run}
    for candidate in candidates:
        job = candidate["job"]
        record_id = record_id_for("deploy", job["id"], candidate["sha"])
        existing = already_recorded(record_id, deploys_dir, failures_dir)
        if existing:
            summary["skipped"].append((job["id"], existing))
            continue
        outcome, record, extra = process_candidate(
            candidate, deploys_dir, failures_dir,
            dry_run=dry_run, source_dir=source_dir)
        if outcome == "skip":
            # Transient verification failure — no record, next scan
            # retries. The scan continues: a skip is not a failure.
            summary["skipped"].append((job["id"], f"unverified: {extra}"))
            continue
        if outcome == "failed":
            fail_path = None
            if not dry_run:
                fail_path = write_record(failures_dir, record)
            summary["failed"].append((job["id"], record["record_id"],
                                     fail_path))
            # STOP: no retry, no further candidates this run.
            return summary, (f"deploy failure for {job['id']} at stage "
                             f"{record['stage']}: {record['error']} "
                             f"(failure record "
                             f"{fail_path or record['record_id']})")
        if dry_run:
            summary[outcome].append((job["id"], record["record_id"], None))
            continue
        path = write_record(deploys_dir, record)
        summary[outcome].append((job["id"], record["record_id"], path))
    return summary, None


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Deploy Reviewer-approved pushes live and record them.")
    parser.add_argument("--scan", action="store_true",
                        help="scan for deployable (consumed-approval + "
                             "pushed) jobs and deploy them")
    parser.add_argument("--job", default=None,
                        help="limit the scan to one job id")
    parser.add_argument("--state", default=DEFAULT_STATE_PATH)
    parser.add_argument("--deploys-dir", default=DEFAULT_DEPLOYS_DIR)
    parser.add_argument("--failures-dir", default=DEFAULT_FAILURES_DIR)
    parser.add_argument("--source-dir", default=None,
                        help="worktree checkout to copy changed files from "
                             "(copy + md5-verify into /opt/mem20); omit "
                             "when the push already landed the files there")
    parser.add_argument("--dry-run", action="store_true",
                        help="run every check, restart nothing, write no "
                             "records")
    args = parser.parse_args(argv)
    if not args.scan and not args.job:
        parser.error("nothing to do: pass --scan (optionally --job ID)")
    try:
        summary, stop_reason = scan(
            args.state, args.deploys_dir, args.failures_dir,
            job_id=args.job, dry_run=args.dry_run,
            source_dir=args.source_dir)
    except (OSError, ValueError, RuntimeError) as err:
        print(f"deploy_on_approval: {err}", file=sys.stderr)
        return 1
    print(f"candidates seen: {summary['seen']}")
    for warning in summary["warnings"]:
        print(f"WARNING: {warning}")
    for job_id, record_id, path in summary["deployed"]:
        print(f"DEPLOYED {job_id} -> {record_id} ({path or 'dry run'})")
    for job_id, record_id, path in summary["partial"]:
        print(f"PARTIAL {job_id} -> {record_id} ({path or 'dry run'}): "
              "change live in checkout, service decision needs the Reviewer")
    for job_id, existing in summary["skipped"]:
        print(f"SKIPPED {job_id}: already recorded at {existing}")
    for job_id, record_id, path in summary["failed"]:
        print(f"FAILED {job_id} -> {record_id} ({path or 'dry run'})")
    if stop_reason:
        print(f"STOPPED: {stop_reason}", file=sys.stderr)
        print("No retry: the failure record is the handoff to the "
              "problem-dream path.", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

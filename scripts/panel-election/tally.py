#!/usr/bin/env python3
"""panel-election tally — first Teamz agent election (elect-20261203-001).

Counts structured votes per voter. No agent summarises or interprets the
result: the tally reads each voter's raw ballot text from the runner state,
takes the FIRST `VOTE:` line per role, and counts. Dissent stays visible —
every voter's full ballot and every per-role margin goes in the election
record. This follows the same principle as mem20dreamz/verdicts.py, which
aggregates structured scores by averaging and never asks one model to
summarise the others' opinions.

Rules (Jesse-ordered election, Dec 3, 2026):
  - One shot per voter: the FIRST 'ok' run of the ballot job's design stage
    is the vote. A ballot job is an interval job, so the runner would
    auto-reset and re-ask it; the tally sets enabled:false on a ballot job
    the moment its first vote is recorded, so nobody is re-polled.
  - A missing role is an abstention. A vote for a model that is not listed
    for that role does not count. No valid lines is an invalid ballot
    (recorded verbatim, with the reason).
  - Per-role plurality wins. Tie -> DeepInfra (uncapped reliability; the
    loop must keep running). Zero valid votes for a role -> DeepInfra
    default. Both are recorded explicitly in the election record.
  - Spend guard: the elected panel may only use deepinfra (existing $30
    credit) or openrouter-:free ($0). Anything else -> do NOT apply the
    panel; record the anomaly for the Reviewer. In practice the guard
    cannot trigger from valid candidates; it runs and is recorded anyway.
  - When all 7 votes are in, the tally writes the final election record
    (elections/elect-20261203-001.json) and the elected roster
    (elected-panel.json) that panel.py reads. Both live in the dreams
    store, so the result survives restarts.

Usage (run on jnet1 from /opt/teamz-runner/panel-election):
  python3 tally.py --tick      # record new votes, disable voted jobs, finalize when all 7 in
  python3 tally.py --status    # print the current election record, no changes
  python3 tally.py --dry-run   # print what --tick would do, no changes
A finalized election makes --tick a no-op (it exits silently), so the cron
that drives it stops doing work once the election lands.

Reads runner state read-only except for the one stop/edit/restart per tick
that disables newly-voted ballot jobs (same pattern as ballot.py).
"""
import argparse
import json
import os
import re
import sys
import time
from datetime import datetime, timezone

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

from ballot import (  # noqa: E402
    CANDIDATES,
    CONTESTED_ROLES,
    ELECTION_DATE,
    ELECTION_ID,
    UNCONTESTED,
    VOTERS,
    _systemctl,
    _wait_service_state,
    atomic_write,
    candidate_models,
    load_state,
    now_ms,
)

STATE_PATH = "/var/lib/teamz-runner/state.json"
ESTATE_ROOT = os.environ.get("ESTATE_ROOT", "/opt/mem20")
STORE = os.environ.get("MEM20DREAM_STORE") or os.path.join(ESTATE_ROOT, "store", "dreams")
ELECTIONS_DIR = os.path.join(STORE, "elections")
RECORD_PATH = os.path.join(ELECTIONS_DIR, ELECTION_ID + ".json")
ELECTED_PANEL_PATH = os.path.join(STORE, "elected-panel.json")

VOTE_RE = re.compile(r"^\s*VOTE:\s*([a-z_]+)\s*=\s*(\S+)\s*$", re.MULTILINE)
ALLOWED_PROVIDERS = {"deepinfra", "openrouter"}

RE_ELECT_TRIGGER = (
    "sustained 503s/timeouts on an elected model, or a re-election ordered "
    "the same way (ballot jobs + this tally)"
)


def utc_now_iso():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


# ---------------------------------------------------------------------------
# Ballot parsing
# ---------------------------------------------------------------------------

def parse_ballot(text):
    """Parse one voter's raw ballot text.

    Returns {"votes": {role: model}, "invalid_lines": [...],
    "abstentions": [...], "status": "valid"|"invalid"}.
    First VOTE: line per role wins; later lines for the same role are
    recorded as invalid (duplicate). A line naming an uncontested role,
    an unknown role, or a model that is not a candidate for that role is
    invalid and does not count.
    """
    votes = {}
    invalid_lines = []
    for match in VOTE_RE.finditer(text or ""):
        role, model = match.group(1), match.group(2)
        line = match.group(0).strip()
        if role not in CONTESTED_ROLES:
            invalid_lines.append({"line": line, "reason": "role %r is not contested" % role})
        elif role in votes:
            invalid_lines.append({"line": line, "reason": "duplicate vote for %r; first vote stands" % role})
        elif model not in candidate_models(role):
            invalid_lines.append({
                "line": line,
                "reason": "model %r is not a candidate for %r" % (model, role),
            })
        else:
            votes[role] = model
    abstentions = [r for r in CONTESTED_ROLES if r not in votes]
    return {
        "votes": votes,
        "invalid_lines": invalid_lines,
        "abstentions": abstentions,
        "status": "valid" if votes else "invalid",
    }


def first_ok_run(job, stage="design"):
    """The voter's one shot: the earliest 'ok' run of the ballot stage."""
    for run in job.get("runs") or []:
        if run.get("stage") == stage and run.get("status") == "ok":
            return run
    return None


# ---------------------------------------------------------------------------
# Election record
# ---------------------------------------------------------------------------

def blank_record():
    return {
        "election_id": ELECTION_ID,
        "date": ELECTION_DATE,
        "status": "open",
        "reason": (
            "Gemini 503 overload Dec 2-3, 2026; Jesse ordered an agent "
            "election Dec 3 ~02:08 MST: the Teamz agents elect the dream "
            "model panel."
        ),
        "voters": [a for a, _s, _r in VOTERS],
        "ballot_jobs": {"job-elect-panel-%s" % s: a for a, s, _r in VOTERS},
        "tie_rule": "tie -> DeepInfra (uncapped reliability; the loop must keep running)",
        "zero_votes_rule": "zero valid votes for a role -> DeepInfra default",
        "re_elect_trigger": RE_ELECT_TRIGGER,
        "ballots": {},
        "tally": {},
        "uncontested": {
            role: {"provider": provider, "model": model}
            for role, (provider, model) in UNCONTESTED.items()
        },
        "spend_guard": None,
        "elected_panel": None,
        "finalized_at": None,
    }


def load_record():
    if not os.path.exists(RECORD_PATH):
        return blank_record()
    with open(RECORD_PATH) as fh:
        return json.load(fh)


def save_record(record):
    os.makedirs(ELECTIONS_DIR, exist_ok=True)
    atomic_write(RECORD_PATH, record)


def compute_tally(record):
    """Per-role plurality from the recorded ballots (code, not an agent)."""
    tally = {}
    for role in CONTESTED_ROLES:
        counts = {}
        for agent_id, ballot in record["ballots"].items():
            model = (ballot.get("votes") or {}).get(role)
            if model:
                counts.setdefault(model, []).append(agent_id)
        deep_model = CANDIDATES[role][0][1]
        free_model = CANDIDATES[role][1][1]
        if not counts:
            winner = deep_model
            tally[role] = {
                "votes": {},
                "winner": winner,
                "winner_provider": "deepinfra",
                "margin": 0,
                "tie": False,
                "defaulted": True,
            }
            continue
        ranked = sorted(counts.items(), key=lambda kv: (-len(kv[1]), kv[0]))
        top_count = len(ranked[0][1])
        tied = [m for m, voters in counts.items() if len(voters) == top_count]
        if len(tied) > 1:
            winner = deep_model  # tie -> DeepInfra, recorded
            tie = True
        else:
            winner = ranked[0][0]
            tie = False
        runner_up = len(ranked[1][1]) if len(ranked) > 1 else 0
        provider_by_model = {m: p for p, m in CANDIDATES[role]}
        provider = provider_by_model[winner]
        tally[role] = {
            "votes": {m: sorted(v) for m, v in counts.items()},
            "winner": winner,
            "winner_provider": provider,
            "margin": top_count - runner_up,
            "tie": tie,
            "defaulted": False,
        }
    return tally


def spend_guard(elected):
    """The elected panel may only use deepinfra or openrouter-:free."""
    bad = {}
    for role, provider in elected["providers"].items():
        if provider not in ALLOWED_PROVIDERS:
            bad[role] = provider
    return {
        "passed": not bad,
        "allowed_providers": sorted(ALLOWED_PROVIDERS),
        "violations": bad,
        "note": (
            "deepinfra draws on the existing $30 credit; openrouter-:free "
            "is $0. Anything else would need Reviewer approval as a spend."
        ),
    }


def finalize(record):
    """All 7 votes in: compute the tally, guard the spend, write the panel."""
    record["tally"] = compute_tally(record)
    elected_panel = {}
    providers = {}
    per_role = {}
    for role in CONTESTED_ROLES:
        result = record["tally"][role]
        elected_panel[role] = result["winner"]
        providers[role] = result["winner_provider"]
        per_role[role] = {
            "model": result["winner"],
            "provider": result["winner_provider"],
            "votes": len(result["votes"].get(result["winner"], [])),
            "margin": result["margin"],
            "tie": result["tie"],
            "uncontested": False,
        }
    for role, (provider, model) in UNCONTESTED.items():
        elected_panel[role] = model
        providers[role] = provider
        per_role[role] = {
            "model": model,
            "provider": provider,
            "votes": None,
            "margin": None,
            "tie": False,
            "uncontested": True,
        }
    elected = {
        "election_id": ELECTION_ID,
        "date": ELECTION_DATE,
        "finalized_at": utc_now_iso(),
        "panel": elected_panel,
        "providers": providers,
        "per_role": per_role,
    }
    guard = spend_guard(elected)
    record["spend_guard"] = guard
    if not guard["passed"]:
        # Never apply a panel the guard rejects. The record stays open
        # with the anomaly visible; the Reviewer decides, not this script.
        record["status"] = "blocked-spend-guard"
        record["tally"] = compute_tally(record)
        save_record(record)
        return record, None
    record["elected_panel"] = elected_panel
    record["status"] = "final"
    record["finalized_at"] = elected["finalized_at"]
    save_record(record)
    atomic_write(ELECTED_PANEL_PATH, elected)
    return record, elected


# ---------------------------------------------------------------------------
# Runner state access
# ---------------------------------------------------------------------------

def load_state_retry(path, attempts=3, delay=2):
    """The runner rewrites state each tick; retry a torn read."""
    last_error = None
    for _ in range(attempts):
        try:
            return load_state(path)
        except (json.JSONDecodeError, OSError) as exc:
            last_error = exc
            time.sleep(delay)
    raise last_error


def disable_jobs(job_ids, state_path=STATE_PATH):
    """Set enabled:false on the given jobs (one stop/edit/restart).

    Stops the auto-reset re-vote loop for ballot jobs whose vote is in.
    Returns the job ids actually disabled.
    """
    if not job_ids:
        return []
    print("Stopping teamz-runner to disable voted ballot jobs ...")
    _systemctl("stop", "teamz-runner")
    if not _wait_service_state("teamz-runner", "inactive", timeout=120):
        raise RuntimeError("runner did not stop")
    disabled = []
    try:
        state = load_state(state_path)
        by_id = {j["id"]: j for j in state.get("jobs", [])}
        for job_id in job_ids:
            job = by_id.get(job_id)
            if job is not None and job.get("enabled") is not False:
                job["enabled"] = False
                job["updatedAt"] = now_ms()
                disabled.append(job_id)
        state["updatedAt"] = now_ms()
        atomic_write(state_path, state)
    finally:
        print("Starting teamz-runner ...")
        _systemctl("start", "teamz-runner")
        if not _wait_service_state("teamz-runner", "active", timeout=120):
            raise RuntimeError("runner did not restart after disabling ballot jobs")
    state = load_state(state_path)
    still_enabled = [
        j["id"] for j in state.get("jobs", [])
        if j["id"] in disabled and j.get("enabled") is not False
    ]
    if still_enabled:
        raise RuntimeError("verification failed: still enabled: %s" % still_enabled)
    return disabled


# ---------------------------------------------------------------------------
# Tick
# ---------------------------------------------------------------------------

def tick(state_path=STATE_PATH, dry_run=False):
    """One tally pass. Returns a summary dict."""
    record = load_record()
    if record.get("status") == "final":
        return {"election": ELECTION_ID, "status": "final", "note": "already finalized; nothing to do"}
    state = load_state_retry(state_path)
    by_id = {j["id"]: j for j in state.get("jobs", [])}
    newly_voted = []
    summary = {
        "election": ELECTION_ID,
        "status": record.get("status", "open"),
        "recorded": 0,
        "pending": 0,
        "missing_jobs": [],
        "newly_voted": [],
        "disabled": [],
        "finalized": False,
        "dry_run": dry_run,
    }
    for agent_id, short, _reason in VOTERS:
        job_id = "job-elect-panel-%s" % short
        existing = record["ballots"].get(agent_id)
        if existing is not None:
            continue
        job = by_id.get(job_id)
        if job is None:
            summary["missing_jobs"].append(job_id)
            summary["pending"] += 1
            continue
        run = first_ok_run(job)
        if run is None:
            summary["pending"] += 1
            continue
        parsed = parse_ballot(run.get("output") or "")
        record["ballots"][agent_id] = {
            "job_id": job_id,
            "run_id": run.get("id"),
            "status": parsed["status"],
            "raw": run.get("output") or "",
            "votes": parsed["votes"],
            "invalid_lines": parsed["invalid_lines"],
            "abstentions": parsed["abstentions"],
            "recorded_at": utc_now_iso(),
        }
        newly_voted.append(job_id)
        summary["newly_voted"].append(agent_id)
    summary["recorded"] = len(record["ballots"])
    if newly_voted and not dry_run:
        summary["disabled"] = disable_jobs(newly_voted, state_path)
    if not dry_run:
        save_record(record)
    if len(record["ballots"]) == len(VOTERS):
        if dry_run:
            preview = dict(record)
            preview["tally"] = compute_tally(record)
            summary["tally_preview"] = preview["tally"]
            summary["would_finalize"] = True
        else:
            record, elected = finalize(record)
            summary["status"] = record["status"]
            summary["finalized"] = record["status"] == "final"
            summary["elected_panel"] = elected["panel"] if elected else None
            summary["spend_guard"] = record["spend_guard"]
    return summary


def main(argv=None):
    parser = argparse.ArgumentParser(description="Tally panel-election ballots")
    group = parser.add_mutually_exclusive_group(required=True)
    group.add_argument("--tick", action="store_true")
    group.add_argument("--status", action="store_true")
    group.add_argument("--dry-run", action="store_true")
    parser.add_argument("--state-path", default=STATE_PATH)
    parser.add_argument("--store", default=None,
                        help="dreams store dir (overrides MEM20DREAM_STORE/ESTATE_ROOT)")
    args = parser.parse_args(argv)

    global STORE, ELECTIONS_DIR, RECORD_PATH, ELECTED_PANEL_PATH
    if args.store:
        STORE = args.store
        ELECTIONS_DIR = os.path.join(STORE, "elections")
        RECORD_PATH = os.path.join(ELECTIONS_DIR, ELECTION_ID + ".json")
        ELECTED_PANEL_PATH = os.path.join(STORE, "elected-panel.json")

    if args.status:
        record = load_record()
        print(json.dumps({
            "election": ELECTION_ID,
            "status": record["status"],
            "recorded": len(record["ballots"]),
            "voters": [a for a, _s, _r in VOTERS],
            "ballots": {
                a: {"status": b["status"], "votes": b["votes"],
                    "abstentions": b["abstentions"]}
                for a, b in record["ballots"].items()
            },
            "tally": record.get("tally") or {},
            "elected_panel": record.get("elected_panel"),
        }, indent=2))
        return 0
    if args.dry_run:
        print(json.dumps(tick(state_path=args.state_path, dry_run=True), indent=2))
        return 0
    print(json.dumps(tick(state_path=args.state_path, dry_run=False), indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

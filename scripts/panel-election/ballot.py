#!/usr/bin/env python3
"""panel-election ballot — first Teamz agent election (elect-20261203-001).

Jesse's order (Dec 3, 2026 ~02:08 MST): "I honestly dont care which models
are on the panel as long as they work, do we have a way for the agents to
cast a vote? Let them elect the model panel."

The dream model panel (mem20dreamz/mem20dreamz/panel.py) today runs on
Gemini, and Gemini is CHOKING on 503 overload (Dec 2-3). This script builds
one ballot job per voter and injects them at the FRONT of the runner queue,
so the election is actually decided in a day instead of waiting ~7+ hours
behind the 135-job backlog.

Design (full rationale lives in the delivery report; the short version):
  - Voters (7): the dreamworks team — the agents whose daily work IS the
    dreamer's output — plus the Orchestrator (assigns the dreamwork) and
    the Reviewer (judges the built work). All 7 confirmed present in live
    runner state Dec 3 ~02:14.
  - Candidates: working verified models ONLY (live probe Dec 2,
    tests/verify_panel_reference.py REMOTE_VERIFIED). Gemini is EXCLUDED
    from this election (sustained 503 overload) — recorded as the reason,
    not a quality judgment.
  - Contested roles (6): systems_inventor, skeptic, product, architect,
    researcher, critic — each deepinfra vs openrouter-:free.
  - Uncontested roles (2): implementer, synthesizer — deepinfra only,
    seated uncontested, recorded as such, NOT voted.
  - Ballot: one Teamz job per voter, single `design` stage. The voter
    replies with ONLY `VOTE: <role>=<model>` lines. The tally (tally.py)
    takes the FIRST `VOTE:` line per role (mirrors parseReviewerReply);
    a missing role is an abstention; no valid lines is an invalid ballot.
    Raw ballot text is kept verbatim for audit. Tally is CODE, not an
    agent — no one summarises or interprets the result.
  - Tie -> DeepInfra (uncapped reliability; the loop must keep running).
    Zero valid votes for a role -> DeepInfra default. Both recorded.

Expanded Dec 3 ~02:41 MST by Jesse's order ("I want 108 votes
including yours"): the whole 107-agent fleet votes, plus Playto by
ballot file. The original 7 ballots (VOTERS) were injected first;
build_remaining_jobs() builds the other 100 from live runner state,
and the tally (tally.py) waits for all 108 before finalizing.

Injection follows the dream-bridge pattern (scripts/dream-bridge/
dream_bridge.py): stop the runner, back up state, insert jobs, atomic
write, restart, verify. The one difference: FRONT-insertion instead of
append, because 135 jobs are due right now and appending would leave the
ballots waiting ~7 hours. The front-insertion is transparent: it is
recorded in the injector's printed summary and in the election record,
and it is Jesse-ordered ("FIRST ELECTION NOW").

Usage (run on jnet1 from the deployed dir /opt/teamz-runner/panel-election):
  python3 ballot.py            # build + validate + print jobs (no changes)
  python3 ballot.py --inject   # build + validate + inject at front (stops/restarts runner)
  python3 ballot.py --dry-run  # same as default; explicit no-op safety

Do NOT edit /var/lib/teamz-runner/state.json while the runner is running.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time

ELECTION_ID = "elect-20261203-001"
ELECTION_DATE = "2026-12-03"
CHANNEL_ID = "conv-build-room"
MANAGER_AGENT_ID = "agent-orchestrator"
RUNNER_SERVICE = "teamz-runner"
STATE_PATH = "/var/lib/teamz-runner/state.json"
WORKDIR = "/opt/mem20"

JOB_ID_RE = re.compile(r"^job-[a-z0-9][a-z0-9-]*$")
STAGE_LIFECYCLE = ["design", "build", "implement", "upgrade", "document", "review"]

# (agent_id, short, why this agent votes)
VOTERS = [
    ("agent-backend-architect", "backend-architect", "designs the dreamworks builds"),
    ("agent-test-automation-engineer", "test-automation-engineer", "tests the built inventions"),
    ("agent-minimal-change-engineer", "minimal-change-engineer", "implements the inventions"),
    ("agent-atlas", "atlas", "upgrades and maintains the built work"),
    ("agent-technical-writer", "technical-writer", "documents the built work"),
    ("agent-orchestrator", "orchestrator", "assigns the dreamwork"),
    ("agent-reviewer", "reviewer", "judges the built work"),
]

# Contested roles: each is deepinfra vs openrouter-:free.
# Model ids are the full REMOTE_VERIFIED ids from
# mem20dreamz/tests/verify_panel_reference.py (live probe Dec 2, 2026).
# All candidates are long-output instruction models, verified answering.
#   deepinfra: paid, ~$0.03-0.05 per dream iteration for the FULL panel,
#     drawn from the existing $30 DeepInfra credit (hundreds of iterations
#     of headroom). No per-day request cap.
#   openrouter:free: $0, but the unfunded account is capped at 50
#     requests/day total — one role on :free uses roughly half that cap
#     on a normal idle day.
CANDIDATES = {
    "systems_inventor": [
        ("deepinfra", "deepseek-ai/DeepSeek-V3.2"),
        ("openrouter", "nvidia/nemotron-3-ultra-550b-a55b:free"),
    ],
    "skeptic": [
        ("deepinfra", "Qwen/Qwen3-235B-A22B-Instruct-2507"),
        ("openrouter", "baidu/ernie-5.5-flash-preview:free"),
    ],
    "product": [
        ("deepinfra", "meta-llama/Llama-3.3-70B-Instruct"),
        ("openrouter", "nvidia/nemotron-3.5-lightning:free"),
    ],
    "architect": [
        ("deepinfra", "deepseek-ai/DeepSeek-V3"),
        ("openrouter", "liquid/lfm-3-1.7b:free"),
    ],
    "researcher": [
        ("deepinfra", "Qwen/Qwen3.8-27B"),
        ("openrouter", "recursive/flint-v1.0:free"),
    ],
    "critic": [
        ("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash"),
        ("openrouter", "nvidia/nemotron-3.5-super-vl:free"),
    ],
}

# Uncontested roles: deepinfra only in the verified roster. Seated
# uncontested, recorded as such, NOT voted. These are the deepinfra table
# entries (panel.py REMOTE_ROSTERS) — each role keeps its own model, so the
# distinct-model rule (assert_roster_valid) holds for the final panel.
UNCONTESTED = {
    "implementer": ("deepinfra", "openai/gpt-oss-120b"),
    "synthesizer": ("deepinfra", "zai-org/GLM-5.2"),
}

CONTESTED_ROLES = list(CANDIDATES.keys())

# Reason recorded for fleet voters beyond the original 7: they are the
# agents who run the work the dreamer's inventions become.
FLEET_VOTER_REASON = "member of the 107-agent Teamz fleet"


def short_for_agent(agent_id):
    """Job short id for an agent id: strip the 'agent-' prefix."""
    short = agent_id[6:] if agent_id.startswith("agent-") else agent_id
    short = re.sub(r"[^a-z0-9-]", "-", short.lower()).strip("-")
    if not short:
        raise ValueError("cannot derive a ballot short id from agent %r" % agent_id)
    return short


def candidate_models(role):
    """All candidate model ids for a role, in listed (provider) order."""
    return [model for _provider, model in CANDIDATES[role]]


def now_ms():
    return int(time.time() * 1000)


# ---------------------------------------------------------------------------
# Ballot prompt
# ---------------------------------------------------------------------------

def build_ballot_prompt(voter_agent_id, voter_reason):
    """The ballot text: the election, the candidates, the reply format.

    Strict by design: the reply must be ONLY `VOTE:` lines. The tally
    parser takes the first VOTE: line per role, so extra prose is ignored,
    but the instruction keeps ballots clean and auditable.
    """
    lines = [
        "You are voting in the FIRST Teamz agent election (election "
        + ELECTION_ID + ", " + ELECTION_DATE + ").",
        "",
        "WHAT THIS IS",
        "Jesse ordered this election on Dec 3, 2026: the agents elect the",
        "model panel that the mem20 dreamer runs on. The dreamer invents",
        "things; Teamz builds them; you are one of the agents whose daily",
        "work IS the dreamer's output (" + voter_reason + "). The panel",
        "you elect is the panel the dreamer will run on next. This is",
        "Teamz making its first meaningful decision about itself.",
        "",
        "WHY NOW",
        "The current panel runs on Gemini, and Gemini is choking on 503",
        "overload (Dec 2-3, 2026). Gemini is therefore NOT a candidate in",
        "this election. That is a reliability fact, not a quality judgment.",
        "Only models verified answering in a live probe (Dec 2) are",
        "candidates. Vote for the models you trust to WORK.",
        "",
        "THE CANDIDATES — one vote per role, deepinfra vs openrouter:free",
        "All six candidates per role are long-output instruction models,",
        "verified answering. The writers (systems_inventor, skeptic,",
        "product) write the artifacts, so output length matters most",
        "there; architect and researcher need long context; critic needs",
        "short, sharp judgment.",
        "",
    ]
    for role in CONTESTED_ROLES:
        deep, free = CANDIDATES[role]
        lines.append(
            "  %s:\n"
            "    deepinfra : %s  (paid, ~$0.03-0.05 per full dream iteration,\n"
            "                                   from the existing $30 DeepInfra credit; no daily cap)\n"
            "    openrouter: %s  ($0, but the account is capped at 50 requests/day\n"
            "                                   TOTAL across all roles)"
            % (role, deep[1], free[1])
        )
        lines.append("")
    lines += [
        "NOT ON THE BALLOT (uncontested, seated without a vote):",
    ]
    for role, (provider, model) in UNCONTESTED.items():
        lines.append("  %s: %s (%s only)" % (role, model, provider))
    lines += [
        "",
        "HOW TO VOTE — reply with ONLY these six lines, nothing else.",
        "One line per contested role, exactly in this format:",
        "  VOTE: <role>=<model id>",
        "Copy the model id exactly as listed above, including the provider",
        "prefix (for example: deepseek-ai/DeepSeek-V3.2).",
        "  VOTE: systems_inventor=<model>",
        "  VOTE: skeptic=<model>",
        "  VOTE: product=<model>",
        "  VOTE: architect=<model>",
        "  VOTE: researcher=<model>",
        "  VOTE: critic=<model>",
        "A role you leave out is an abstention for that role. A vote for a",
        "model that is not listed for that role does not count. Your reply",
        "is kept verbatim as the audit record of your vote — no one will",
        "summarise or reinterpret it.",
        "",
        "VOTE FOR THE MODELS YOU TRUST TO WORK.",
    ]
    return "\n".join(lines)


# ---------------------------------------------------------------------------
# Job construction (mirrors createJob in src/lib/jobs.ts)
# ---------------------------------------------------------------------------

def build_job(voter_agent_id, voter_short, voter_reason, ts=None):
    """One ballot job: a single `design` stage dispatched to the voter."""
    ts = ts if ts is not None else now_ms()
    prompt = build_ballot_prompt(voter_agent_id, voter_reason)
    return {
        "id": "job-elect-panel-%s" % voter_short,
        "name": "Elect the dream model panel (%s)" % voter_short,
        "description": (
            "Ballot for election %s (Dec 3, 2026): Teamz agents elect the "
            "dream model panel. One vote per contested role "
            "(systems_inventor, skeptic, product, architect, researcher, "
            "critic). Reply with ONLY `VOTE: <role>=<model>` lines. "
            "Tally is code (scripts/panel-election/tally.py), not an agent; "
            "tie goes to DeepInfra; raw ballot kept verbatim."
            % ELECTION_ID
        ),
        "channelId": CHANNEL_ID,
        "managerAgentId": MANAGER_AGENT_ID,
        "stages": [
            {
                # The runner's deserializeJob (runner.mjs) requires the
                # stage NAME under the key "stage" — it reads p.stage and
                # throws "unknown stage undefined" otherwise. ballot.py
                # used to emit only "name" here, so the runner dropped
                # all 107 ballot jobs on load (114 "dropped an unreadable
                # job" warnings in runner.log, Dec 3 02:21 + 02:47 MST)
                # and the next checkpoint save wiped them from state.json.
                # "name" is kept alongside "stage" for ballot.py's own
                # validation and tests, which read stage["name"].
                "stage": "design",
                "name": "design",
                "agentId": voter_agent_id,
                "prompt": prompt,
                "contextStages": [],
                "expectedOutput": (
                    "Six VOTE: lines, one per contested role, exactly in "
                    "the format `VOTE: <role>=<model>` from the prompt."
                ),
            }
        ],
        "currentStageIndex": 0,
        "status": "active",
        "schedule": {"kind": "interval", "everyMs": 60000},
        "enabled": True,
        "lastRunAt": None,
        "runs": [],
        "createdAt": ts,
        "updatedAt": ts,
        "cyclesCompleted": 0,
        "lastResetAt": None,
        "workdir": WORKDIR,
        "allowedCommands": [],
    }


def build_all_jobs(ts=None):
    """The original seven ballot jobs, in voter order (front-insertion order)."""
    ts = ts if ts is not None else now_ms()
    return [build_job(a, s, r, ts) for a, s, r in VOTERS]


def build_remaining_jobs(state, ts=None):
    """Ballot jobs for every agent in state that has none yet.

    The original 7 ballots (VOTERS) already exist; this builds the other
    100 so the whole 107-agent fleet votes (Jesse order Dec 3 ~02:41 MST:
    108 votes including Playto's). Agents with a ballot job already are
    skipped; a short-id collision raises instead of silently overwriting.
    """
    ts = ts if ts is not None else now_ms()
    existing_ids = {j["id"] for j in state.get("jobs", [])}
    existing_shorts = {
        jid[len("job-elect-panel-"):]
        for jid in existing_ids
        if jid.startswith("job-elect-panel-")
    }
    # The original 7 keep their specific reasons; everyone else gets the
    # fleet reason. The prompt names why each voter votes.
    voter_reasons = {a: r for a, _s, r in VOTERS}
    jobs = []
    for agent in state.get("agents", []):
        agent_id = agent["id"]
        short = short_for_agent(agent_id)
        job_id = "job-elect-panel-%s" % short
        if job_id in existing_ids:
            continue  # already balloted
        if short in existing_shorts:
            raise ValueError(
                "ballot short id %r collides for agent %r" % (short, agent_id))
        existing_shorts.add(short)
        jobs.append(build_job(
            agent_id, short,
            voter_reasons.get(agent_id, FLEET_VOTER_REASON), ts))
    return jobs


# ---------------------------------------------------------------------------
# Validation (mirrors createJob + dream_bridge.validate_job)
# ---------------------------------------------------------------------------

def validate_job(job, agent_ids):
    """Raise ValueError on anything that would make the runner reject the job."""
    if not JOB_ID_RE.match(job["id"]):
        raise ValueError("bad job id %r" % job["id"])
    if not job.get("name"):
        raise ValueError("job %s missing name" % job["id"])
    if job.get("channelId") != CHANNEL_ID:
        raise ValueError("job %s bad channelId" % job["id"])
    stages = job.get("stages") or []
    if not stages:
        raise ValueError("job %s has no stages" % job["id"])
    idx = {name: i for i, name in enumerate(STAGE_LIFECYCLE)}
    seen = set()
    for stage in stages:
        # The runner deserializes on p.stage, not p.name — a stage
        # without "stage" is dropped as unreadable (see build_job).
        if "stage" not in stage:
            raise ValueError("job %s stage missing 'stage' key (runner requires it)" % job["id"])
        name = stage["stage"]
        if name not in idx:
            raise ValueError("job %s stage %r not in lifecycle" % (job["id"], name))
        if name in seen:
            raise ValueError("job %s repeats stage %r" % (job["id"], name))
        seen.add(name)
        if stage["agentId"] not in agent_ids:
            raise ValueError("job %s stage %r unknown agent %r" % (job["id"], name, stage["agentId"]))
        for field in ("prompt", "expectedOutput"):
            if not stage.get(field):
                raise ValueError("job %s stage %r missing %s" % (job["id"], name, field))
        for ctx in stage.get("contextStages", []):
            if ctx not in idx or idx[ctx] >= idx[name]:
                raise ValueError("job %s stage %r bad context stage %r" % (job["id"], name, ctx))
    if job["managerAgentId"] not in agent_ids:
        raise ValueError("job %s unknown manager %r" % (job["id"], job["managerAgentId"]))
    sched = job.get("schedule") or {}
    if sched.get("kind") != "interval" or sched.get("everyMs", 0) < 1000:
        raise ValueError("job %s bad schedule %r" % (job["id"], sched))


# ---------------------------------------------------------------------------
# Injection (dream-bridge pattern, but FRONT-inserted)
# ---------------------------------------------------------------------------

def load_state(path):
    with open(path) as fh:
        return json.load(fh)


def atomic_write(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as fh:
        json.dump(data, fh, indent=2)
    os.replace(tmp, path)


def _systemctl(*args):
    return subprocess.run(["systemctl", *args], capture_output=True, text=True)


def _wait_service_state(unit, want, timeout=120):
    deadline = time.time() + timeout
    while time.time() < deadline:
        result = subprocess.run(
            ["systemctl", "show", unit, "--property=ActiveState"],
            capture_output=True, text=True,
        )
        if ("ActiveState=%s" % want) in result.stdout:
            return True
        time.sleep(2)
    return False


def inject_jobs(jobs, state_path=STATE_PATH, dry_run=False):
    """Stop runner, front-insert jobs, restart, verify.

    Returns a summary dict (printed by main). Raises on any failure;
    the state backup is left beside the state file for manual recovery.
    """
    summary = {
        "election": ELECTION_ID,
        "dry_run": dry_run,
        "front_inserted": True,
        "jobs": [j["id"] for j in jobs],
        "positions": list(range(len(jobs))),
    }
    if dry_run:
        summary["note"] = "dry run: no state change, runner untouched"
        return summary

    print("Stopping %s ..." % RUNNER_SERVICE)
    _systemctl("stop", RUNNER_SERVICE)
    if not _wait_service_state(RUNNER_SERVICE, "inactive", timeout=120):
        raise RuntimeError("runner did not stop")
    try:
        backup = "%s.panel-election-%s.bak" % (state_path, ELECTION_ID)
        shutil.copy2(state_path, backup)
        summary["backup"] = backup
        state = load_state(state_path)
        agent_ids = {a["id"] for a in state.get("agents", [])}
        for job in jobs:
            validate_job(job, agent_ids)
        existing = {j["id"] for j in state.get("jobs", [])}
        dupes = [j["id"] for j in jobs if j["id"] in existing]
        if dupes:
            raise RuntimeError("ballot jobs already present: %s" % dupes)
        # FRONT-insertion: ballots go to positions 0..6, ahead of the
        # ~135 due jobs, so the election is decided in a day, not a week.
        # Transparent: recorded here and in the election record.
        before = len(state.get("jobs", []))
        state["jobs"] = jobs + list(state.get("jobs", []))
        state["updatedAt"] = now_ms()
        atomic_write(state_path, state)
        summary["jobs_before"] = before
        summary["jobs_after"] = len(state["jobs"])
        summary["note"] = (
            "front-inserted at positions 0-%d ahead of %d existing jobs "
            "(%d due at injection time is the reason: appending would have "
            "left the ballots waiting ~7+ hours)"
            % (len(jobs) - 1, before, _due_count(state))
        )
    finally:
        print("Starting %s ..." % RUNNER_SERVICE)
        _systemctl("start", RUNNER_SERVICE)
        if not _wait_service_state(RUNNER_SERVICE, "active", timeout=120):
            raise RuntimeError("runner did not restart — state backup at %s" % backup)
    # Verify: reload state and confirm the ballots are at the front.
    state = load_state(state_path)
    front = [j["id"] for j in state.get("jobs", [])[: len(jobs)]]
    if front != summary["jobs"]:
        raise RuntimeError("verification failed: front jobs are %s" % front)
    summary["verified"] = True
    return summary


def _due_count(state):
    now = now_ms()
    due = 0
    for job in state.get("jobs", []):
        if not job.get("enabled") or job.get("status") not in ("active", None):
            continue
        sched = job.get("schedule") or {}
        if sched.get("kind") != "interval":
            continue
        last = job.get("lastRunAt")
        if last is None or (now - last) >= sched.get("everyMs", 0):
            due += 1
    return due


def main(argv=None):
    parser = argparse.ArgumentParser(description="Build/inject panel-election ballots")
    parser.add_argument("--inject", action="store_true", help="inject jobs into live runner state (front-inserted)")
    parser.add_argument("--inject-remaining", action="store_true",
                        help="build ballots for agents without one yet and front-inject them")
    parser.add_argument("--dry-run", action="store_true", help="build + validate only")
    parser.add_argument("--state-path", default=STATE_PATH)
    args = parser.parse_args(argv)

    if args.inject_remaining:
        state = load_state(args.state_path)
        jobs = build_remaining_jobs(state)
        agent_ids = {a["id"] for a in state.get("agents", [])}
        for job in jobs:
            validate_job(job, agent_ids)
        print("built %d remaining ballot jobs for election %s" % (len(jobs), ELECTION_ID))
        for job in jobs:
            print("  %s -> %s" % (job["id"], job["stages"][0]["agentId"]))
        if args.dry_run:
            print(json.dumps(inject_jobs(jobs, dry_run=True), indent=2))
        else:
            print(json.dumps(inject_jobs(jobs, state_path=args.state_path, dry_run=False), indent=2))
        return 0

    jobs = build_all_jobs()
    # Validate shape without live agent ids (agent check happens at inject).
    agent_ids = {a for a, _s, _r in VOTERS} | {MANAGER_AGENT_ID}
    for job in jobs:
        validate_job(job, agent_ids)
    print("built %d ballot jobs for election %s" % (len(jobs), ELECTION_ID))
    for job in jobs:
        print("  %s -> %s" % (job["id"], job["stages"][0]["agentId"]))

    if args.inject and not args.dry_run:
        summary = inject_jobs(jobs, state_path=args.state_path, dry_run=False)
        print(json.dumps(summary, indent=2))
    else:
        summary = inject_jobs(jobs, dry_run=True)
        print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env python3
"""dream_bridge.py — dream inventions -> Teamz jobs.

The bridge half of the looped pipeline (dreamz -> teamz -> reviewer ->
github -> jnet1 -> slack -> dreamz). It reads a landed invention from a
dream lineage file on jnet1 (/opt/mem20/store/dreams/<dream_id>/
lineage.json, inventions at inventions.entries[]: name + description)
and creates a real Teamz job in the live runner state
(/var/lib/teamz-runner/state.json) carrying the invention's name,
description, and GOALS.md-style acceptance criteria.

Job shape (converged on the code + the canonical contract in
~/workspace/your_files/dreamworks-team-job-spec.md, which itself was
validated against src/lib/jobs.ts createJob/deserializeJob, the
example state, and the live job job-push-path-verify): the 5-stage
chain design -> build -> implement -> upgrade -> document, one
Dreamworks member per stage (spec §3.2), managerAgentId null (there
is no team object in code), channel conv-build-room, workdir
/opt/mem20, schedule interval 60000 (the proven one-off pattern —
`manual` never fires on the server runner). The runner reloads state
re-validates every job with deserializeJob and DROPS any job that fails
validation (and silently strips any field the loader does not carry).
So the bridge:
  - builds only fields the loader carries (extra provenance lives in
    the job's description and stage prompts, which are plain strings
    and survive the reload), and
  - validates the job with the same rules createJob enforces
    (lifecycle order, no repeated stages, context stages earlier,
    command argv on the allowlist, valid schedule) before touching
    live state, and
  - stops the runner before editing state (the runner rewrites state
    from memory every tick, so an edit under a live runner would be
    overwritten), backs state up first, writes atomically, restarts,
    and verifies the job is present afterwards.

Failure path (Jesse's rule, Dec 2, 2026): when an invention doesn't
work, do NOT blind-troubleshoot it. The failure becomes a problem
dream; the dreamer dreams the fix; the fix flows back through the
loop as a new invention. Fix-inventions are inventions too:
  - the bridge accepts them from the same lineage shape, plus failure
    context from (in priority order) CLI flags / --failure-context
    JSON / --failure-record (a failure record written by
    deploy_on_approval.py) / failure fields carried in the lineage
    itself (lineage["problem"|"failure"], or the invention entry's
    "fixes"|"failure"|"failed_invention"|"problem" fields);
  - the fix job records which invention failed, at which stage, with
    what error/behaviour, and that this job builds the dream's fix
    for it — in the job description (parseable provenance lines) and
    in the implement prompt;
  - a fix job gets id job-dreamwork-fix-<slug> so it can never
    collide with the original invention's job.

Placement: this file lives in the teamz repo (scripts/dream-bridge/)
and is deployed to jnet1 at /opt/teamz-runner/dream_bridge.py, where
it runs as root (it needs the runner state and systemctl). Python
stdlib only — no build step, same as the governed push script.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime, timezone

# --- Paths on jnet1 (overridable by CLI for tests) -------------------------
DEFAULT_STATE_PATH = "/var/lib/teamz-runner/state.json"
DEFAULT_LINEAGE_DIR = "/opt/mem20/store/dreams"
DEFAULT_LEDGER_PATH = "/var/lib/teamz-runner/dream-bridge-ledger.jsonl"
RUNNER_SERVICE = "teamz-runner"

# --- Job-shape constants (must match src/lib/jobs.ts + live state) --------
CHANNEL_ID = "conv-build-room"
WORKDIR = "/opt/mem20"
PUSH_ARGV = ["sudo", "/opt/teamz-runner/push-mem20.py"]
SCHEDULE = {"kind": "interval", "everyMs": 60000}  # 1 min, the proven
# one-off pattern (job-push-path-verify). `manual` never fires on the
# server runner (isJobDue); 3600000 would take 4-5 hours for a 5-stage
# job. AUTO-RESET HAZARD (spec §3.4, jobs.ts commit 2ca413b): a
# recurring job auto-resets to a fresh cycle when its last stage
# completes, so the loop driver MUST set enabled:false once a one-off
# reaches done — the bridge cannot do that from inside the job.
JOB_ID_RE = re.compile(r"^job-[a-z0-9][a-z0-9-]*$")
# Lifecycle order from PRODUCT_STAGES in src/lib/jobs.ts.
PRODUCT_STAGES = [
    "design", "build", "implement", "upgrade",
    "release", "document", "advertise", "sell",
]
# Stages that always require the Reviewer's approval (governance.ts).
GATED_STAGES = {"release", "advertise", "sell"}
# Dreamworks team, per stage (spec §1.1/§3.2 — verified live in
# state.json; the team IS this named set of agents in conv-build-room,
# there is no Team type in code and managerAgentId stays null).
STAGE_AGENTS = {
    "design": "agent-backend-architect",
    "build": "agent-test-automation-engineer",
    "implement": "agent-minimal-change-engineer",
    "upgrade": "agent-atlas",
    "document": "agent-technical-writer",
}
# Oversight (not stage agents): agent-orchestrator, agent-reviewer,
# agent-triage — named in the job description, not assigned as stages.

# Decision routing (Jesse, Dec 2, 2026 — correction): decision points
# are the REVIEWER's call, never Jesse's. The ce 4.0 decisions D1
# (self-model/affective/procedural defer), D2 (#13 per-module
# scope-outs), D3 (numpy-only vector backend) are Reviewer decisions;
# so is any decision point a build encounters (scope calls,
# trade-offs, acceptance calls). A job surfaces them to the Reviewer
# stage — recorded in the job so the Reviewer sees and decides them —
# never as questions for Jesse and never as open questions for a
# digest. The gated upgrade stage is where the Reviewer's decisions
# are enforced; the document stage lists what is still awaiting one.
REVIEWER_ROUTING = (
    "Decision routing: every decision in this loop is resolved "
    "internally, by the Reviewer or the system's own rules — no "
    "dreamz-related decision ever waits on anyone outside the loop. "
    "Any decision point you encounter — a scope call (deferring a "
    "feature, scoping something out, choosing a backend or an "
    "approach), a trade-off, an acceptance call — is a REVIEWER "
    "decision. Record each one in your output under 'Decisions for "
    "the Reviewer', with the options and your recommendation. "
    "Address it only to the Reviewer: never to anyone else, and "
    "never leave it as an open question for a digest or a human. "
    "The Reviewer decides; the gated stages are where their "
    "decisions are enforced."
)
# as a whole cannot be made to work, the stage agent reports with
# evidence and stops — no triage, no reassignment, no second try. The
# loop driver reads the marker from the run's recorded output, sets
# the job failed, and seeds the problem-dream. The report shape is in
# the spec; the prompts below carry the marker + the required fields.
PROBLEM_DREAM_INSTRUCTION = (
    "If this invention as a whole cannot be made to work — its premise "
    "is wrong, its acceptance criteria cannot be satisfied, or the same "
    "failure recurs after genuine in-stage debugging — do NOT keep "
    "troubleshooting it and do NOT stage a patch. Report it as your "
    "stage output, starting with the marker line "
    "`PROBLEM-DREAM: <inventionId>` followed by a JSON block with "
    "kind, jobId, failedJobId, inventionId, invention (one paragraph, "
    "the dreamer's own description where possible), failedStage, "
    "failedAgentId, runIds, whatFailed (checkable claim), error "
    "(verbatim error / test output / observed behaviour — quoted, not "
    "summarised), evidence (checkable items), tried (what was already "
    "attempted), suspectedCause (a labelled hypothesis, or null — "
    "never invent one), acceptance, stoppedAt (epoch ms). Keep the "
    "whole output under the 8000-char run-output cap: evidence first, "
    "prose trimmed. Normal in-stage debugging of your own code is "
    "fine; this marker is for when the invention itself is what needs "
    "rethinking."
)


# --- Lineage ---------------------------------------------------------------

def load_lineage(path):
    """Load a lineage file. Raises on missing/unreadable/bad JSON."""
    with open(path, encoding="utf-8") as fh:
        data = json.load(fh)
    if not isinstance(data, dict):
        raise ValueError(f"lineage {path} is not a JSON object")
    return data


def list_inventions(lineage):
    """Inventions at inventions.entries[]: each {name, description}."""
    inv = lineage.get("inventions")
    if not isinstance(inv, dict):
        return []
    entries = inv.get("entries")
    if not isinstance(entries, list):
        return []
    out = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        name = entry.get("name")
        if not isinstance(name, str) or not name.strip():
            continue
        out.append({
            "name": name.strip(),
            "description": entry.get("description") or "",
            "entry": entry,
        })
    return out


def find_invention(lineage, name):
    """Find one invention by exact name (case-insensitive fallback)."""
    entries = list_inventions(lineage)
    for inv in entries:
        if inv["name"] == name:
            return inv
    lowered = name.lower()
    for inv in entries:
        if inv["name"].lower() == lowered:
            return inv
    raise ValueError(
        f"invention {name!r} not in lineage "
        f"(available: {', '.join(i['name'] for i in entries) or 'none'})"
    )


# --- Failure context -------------------------------------------------------

def slugify(name):
    """TestParityDriftMonitor -> testparitydriftmonitor (job-id safe)."""
    return re.sub(r"[^a-z0-9]+", "", name.lower())


def job_id_for(invention_name, failure=None):
    """job-dreamwork-<slug>; fix jobs get job-dreamwork-fix-<slug>."""
    slug = slugify(invention_name)
    if not slug:
        raise ValueError(f"cannot slugify invention name {invention_name!r}")
    if failure:
        return f"job-dreamwork-fix-{slug}"
    return f"job-dreamwork-{slug}"


def _failure_from_mapping(mapping):
    """Normalise any dict carrying failure keys into a FailureContext.

    Accepted keys (all optional except at least one of failed_invention
    / error / behaviour must be present to count as context):
    failed_invention, failed_stage, error, behaviour, source_job_id,
    source_dream_id, source_record_id, problem_dream_seed.
    """
    if not isinstance(mapping, dict):
        return None
    failed = mapping.get("failed_invention") or mapping.get("invention")
    stage = mapping.get("failed_stage") or mapping.get("stage")
    error = mapping.get("error")
    behaviour = mapping.get("behaviour") or mapping.get("behavior")
    if not any([failed, error, behaviour]):
        return None
    seed = mapping.get("problem_dream_seed") or mapping.get("problemDreamSeed")
    problem_dream = (mapping.get("problem_dream_id")
                     or mapping.get("problemDreamId")
                     or mapping.get("problem_dream"))
    return {
        "failed_invention": str(failed) if failed else None,
        "failed_stage": str(stage) if stage else None,
        "error": str(error) if error else None,
        "behaviour": str(behaviour) if behaviour else None,
        "source_job_id": mapping.get("source_job_id"),
        "source_dream_id": mapping.get("source_dream_id"),
        "source_record_id": mapping.get("source_record_id") or mapping.get("record_id"),
        "problem_dream_seed": str(seed) if seed else None,
        "problem_dream_id": str(problem_dream) if problem_dream else None,
    }


def extract_failure_context(lineage, invention_entry, cli_context=None):
    """Failure context for an invention, highest priority first.

    1. CLI-provided context (--failure-context JSON / flags).
    2. The invention entry's own failure fields.
    3. The lineage's top-level problem/failure block.
    4. The lineage's seed_source, when it carries failure keys
       (a problem-dream's seed_source names the failure it was
       seeded from).
    Returns None when nothing carries failure context: this invention
    is a fresh invention, not a fix.
    """
    if cli_context:
        ctx = _failure_from_mapping(cli_context)
        if ctx:
            return ctx
    entry = invention_entry.get("entry") or {}
    for key in ("failure", "fixes", "failed_invention", "problem"):
        val = entry.get(key)
        if isinstance(val, dict):
            ctx = _failure_from_mapping(val)
            if ctx:
                return ctx
        elif isinstance(val, str) and val.strip():
            # A bare string names the failed invention.
            return {
                "failed_invention": val.strip(),
                "failed_stage": None,
                "error": None,
                "behaviour": None,
                "source_job_id": None,
                "source_dream_id": None,
                "source_record_id": None,
            }
    for key in ("problem", "failure"):
        ctx = _failure_from_mapping(lineage.get(key))
        if ctx:
            return ctx
    ctx = _failure_from_mapping(lineage.get("seed_source"))
    if ctx:
        return ctx
    return None


def failure_context_from_record(record):
    """Build bridge failure context from a deploy failure record.

    A failure record (see deploy_on_approval.py, written to
    /opt/mem20/store/loop/failures/) carries exactly the fields the
    loop driver hands back: which invention failed, at which stage,
    with what error/behaviour. The bridge turns that into the context
    a fix job carries.
    """
    if not isinstance(record, dict):
        raise ValueError("failure record is not a JSON object")
    return _failure_from_mapping({
        "failed_invention": record.get("invention_id") or record.get("invention"),
        "failed_stage": record.get("stage"),
        "error": record.get("error"),
        "behaviour": record.get("behaviour"),
        "source_job_id": record.get("job_id"),
        "source_dream_id": record.get("dream_id"),
        "source_record_id": record.get("record_id"),
    })


# --- Job construction ------------------------------------------------------

def acceptance_criteria(invention, failure=None):
    """GOALS.md-style acceptance criteria for the job description."""
    criteria = [
        "The invention is implemented as real, working code — no stubs, "
        "no placeholders, no faked behaviour.",
        "Every claimed behaviour is verified by a real run: tests pass "
        "and the tool is called and returns a real result.",
        "No existing feature is removed or silently changed to make the "
        "new code fit.",
        "Decision points are recorded for the Reviewer (see the stage "
        "prompts): every decision is resolved inside the loop by the "
        "Reviewer or the system's own rules — none waits on anyone "
        "outside the loop, and none is left as an open question for "
        "a digest.",
        "The work is delivered as a staged patch via stage_patch (that "
        "staged patch is the commit); a chat reply alone counts as "
        "nothing delivered. Reply NO-CHANGE only when verified there "
        "is genuinely nothing to change.",
    ]
    if failure:
        failed = failure.get("failed_invention") or "the failed invention"
        criteria.insert(0,
            f"This job builds the dream's FIX for {failed}, which failed "
            f"at stage {failure.get('failed_stage') or 'unknown'}: "
            f"{failure.get('error') or failure.get('behaviour') or 'see failure record'}. "
            "Reproduce the failure first where possible, then build the "
            "fix the dream specifies. Do NOT blind-troubleshoot the old "
            "approach — the dream's fix is the design.")
    return criteria


def build_job(invention, dream_id, lineage_path, failure=None,
              stage_agents=None, now_ms=None):
    """Build the Teamz job record for one invention.

    The canonical 5-stage chain (spec §3.2): design (backend
    architect) -> build test-first (test automation engineer) ->
    implement smallest diff (minimal change engineer) -> upgrade,
    the gated command stage that runs the governed push (atlas) ->
    document (technical writer). managerAgentId is null: there is no
    team object in code, the team is this per-stage agent set in
    conv-build-room, overseen by agent-orchestrator / agent-reviewer /
    agent-triage. humanInput follows stageRequiresApproval: only the
    upgrade stage (flags requiresReview) is gated. Schedule is
    interval 60000, the proven one-off pattern.
    """
    now_ms = now_ms if now_ms is not None else int(time.time() * 1000)
    name = invention["name"]
    description = invention["description"] or ""
    job_id = job_id_for(name, failure)
    title = f"Build {name}"
    if failure:
        title = f"Build {name} (dream fix for {failure.get('failed_invention') or 'a failed invention'})"
    lines = [
        title,
        "",
        f"Implements dream invention {name} from dream {dream_id}.",
        "Dreamworks team: design agent-backend-architect, build "
        "agent-test-automation-engineer, implement "
        "agent-minimal-change-engineer, upgrade agent-atlas, document "
        "agent-technical-writer; oversight agent-orchestrator, "
        "agent-reviewer, agent-triage. Room conv-build-room.",
        "",
        "Invention (verbatim from the dream lineage):",
        description,
        "",
        "Acceptance criteria:",
    ]
    for criterion in acceptance_criteria(invention, failure):
        lines.append(f"- {criterion}")
    lines += [
        "",
        "Scope note: the governed push path serves the mem20 repo "
        "(/opt/mem20) only. If this invention's true home is another "
        "repo (for example mem20-ce, a separate repo), do NOT fake it "
        "into mem20 — stage a spec/design patch in /opt/mem20 naming "
        "the right home and interface, and say so in the document stage.",
        "",
        "Dream provenance:",
        f"- Dream: {dream_id}",
        f"- Invention: {name}",
        f"- Lineage: {lineage_path}",
    ]
    if failure:
        lines += [
            f"- Fix for failed invention: {failure.get('failed_invention') or 'unknown'}",
            f"- Failed at stage: {failure.get('failed_stage') or 'unknown'}",
            f"- Failure: {failure.get('error') or ''}"
            f"{' — ' + failure['behaviour'] if failure.get('behaviour') else ''}".strip(),
        ]
        if failure.get("source_job_id"):
            lines.append(f"- Failed invention job: {failure['source_job_id']}")
            lines.append(f"- failedJobId: {failure['source_job_id']}")
        if failure.get("source_record_id"):
            lines.append(f"- Failure record: {failure['source_record_id']}")
        if failure.get("problem_dream_id"):
            lines.append(f"- Problem dream: {failure['problem_dream_id']}")
        if failure.get("problem_dream_seed"):
            lines.append("- Problem-dream seed (the seed this fix was "
                         "dreamed from):")
            lines.append(failure["problem_dream_seed"])
    agents = dict(STAGE_AGENTS)
    if stage_agents:
        agents.update(stage_agents)
    fix_block = ""
    if failure:
        fix_block = (
            f"\n\nThis is a FIX job. The invention it fixes is "
            f"{failure.get('failed_invention') or 'unknown'}: it failed at "
            f"stage {failure.get('failed_stage') or 'unknown'} with "
            f"{failure.get('error') or failure.get('behaviour') or 'an unrecorded failure'}. "
            f"Behaviour observed: {failure.get('behaviour') or 'not recorded'}. "
            "First reproduce the failure if you can, then build the fix "
            "this dream specifies. Do NOT blind-troubleshoot the old "
            "approach: the dream's fix is the design, and a fix that "
            "cannot be built as specified must be reported as such, "
            "not silently substituted."
        )
    design_prompt = (
        f"Design the implementation of the dream invention {name} in the "
        f"mem20 repo (/opt/mem20). What it is: {description}"
        f"{fix_block}"
        "\n\nRead the current state of the repo where this invention "
        "belongs and write the design: what changes, what stays the same, "
        "the acceptance criteria for each change, what must not break, "
        "and the explicit non-goals. Keep it concrete — no feature may "
        "be dropped or faked to hit the design. If the invention's true "
        "home is the mem20-ce repo (a separate repo the governed push "
        "cannot serve), say so and design the spec/interface patch in "
        "/opt/mem20 instead — do not pretend the implementation lives "
        "in mem20. "
        f"{PROBLEM_DREAM_INSTRUCTION}"
        f"{REVIEWER_ROUTING}"
    )
    build_prompt = (
        f"Test-first for the design of dream invention {name}: write the "
        "tests / proof harness that define 'done' for this invention, "
        "plus scaffolding. No implementation yet. The tests must fail "
        "before the change and pass after it, and each test must name "
        "the acceptance criterion it proves. "
        f"{PROBLEM_DREAM_INSTRUCTION}"
        f"{REVIEWER_ROUTING}"
    )
    implement_prompt = (
        f"Implement the dream invention {name} in the mem20 repo "
        f"(/opt/mem20), following the design and the tests from the "
        "earlier stages. What it is: {description}"
        f"{fix_block}"
        "\n\nMake the smallest diff that makes the tests pass, in small "
        "verifiable steps, reporting exactly what changed file by file. "
        "Run the real checks (tests, and a live call of the new tool "
        "where one exists). Nothing counts as built until it has been "
        "called and returned a real result. Stage the work with the "
        "stage_patch tool (exact old text, exact new text, one file, "
        "one short commit message) using this job's id, which is in "
        "the runner context at the end of this prompt. Never stage a "
        "change to .github/, requirements.txt, secrets, or any "
        "history/dated record. If nothing is verifiably wrong or "
        "buildable, reply NO-CHANGE and stage nothing. "
        f"{PROBLEM_DREAM_INSTRUCTION}"
        f"{REVIEWER_ROUTING}"
    )
    return {
        "id": job_id,
        "name": title,
        "description": "\n".join(lines),
        "channelId": CHANNEL_ID,
        "managerAgentId": None,
        "stages": [
            {
                "stage": "design",
                "agentId": agents["design"],
                "prompt": design_prompt,
                "expectedOutput": (
                    "A design: the change list with acceptance criteria "
                    "per change, and the explicit non-goals."
                ),
                "contextStages": [],
                "humanInput": False,
            },
            {
                "stage": "build",
                "agentId": agents["build"],
                "prompt": build_prompt,
                "expectedOutput": (
                    "Tests that fail before the change and pass after it, "
                    "plus the harness to run them."
                ),
                "contextStages": ["design"],
                "humanInput": False,
            },
            {
                "stage": "implement",
                "agentId": agents["implement"],
                "prompt": implement_prompt,
                "expectedOutput": (
                    "Either NO-CHANGE, or the staged patch summary: file, "
                    "old text, new text, why."
                ),
                "contextStages": ["design", "build"],
                "humanInput": False,
            },
            {
                "stage": "upgrade",
                "agentId": agents["upgrade"],
                "prompt": (
                    "Push the staged change (if any) to GitHub through the "
                    "governed push script. This stage runs the allowlisted "
                    "command only — it never edits files itself. The push "
                    "happens only because the Reviewer approved this stage; "
                    "the script re-checks the approval, the branch, and the "
                    "diff before pushing."
                ),
                "expectedOutput": (
                    "The push record: the commit hash and remote main, or "
                    "NOTHING-TO-PUSH when no patch was staged."
                ),
                "contextStages": ["design", "implement"],
                "humanInput": True,
                "flags": {"requiresReview": True},
                "command": {"argv": list(PUSH_ARGV)},
            },
            {
                "stage": "document",
                "agentId": agents["document"],
                "prompt": (
                    "Write the report of this job from the design, "
                    "implement, and upgrade outputs: what changed, what "
                    "was pushed (commit hash, remote main) or why nothing "
                    "was pushed, what is unfinished, and which decisions are still "
                    "awaiting the Reviewer. Quote the push record; do not invent "
                    "findings. If the earlier stages report the "
                    "invention's acceptance criteria as not met, restate "
                    "their PROBLEM-DREAM report here as the job's "
                    "human-readable record — do not soften it into a "
                    "success."
                ),
                "expectedOutput": (
                    "A short report: the change (if any), the push record "
                    "with commit hash and remote main, unfinished work, "
                    "and decisions for the Reviewer."
                ),
                "contextStages": ["design", "implement", "upgrade"],
                "humanInput": False,
            },
        ],
        "currentStageIndex": 0,
        "status": "active",
        "schedule": dict(SCHEDULE),
        "enabled": True,
        "lastRunAt": None,
        "runs": [],
        "createdAt": now_ms,
        "updatedAt": now_ms,
        "cyclesCompleted": 0,
        "lastResetAt": None,
        "workdir": WORKDIR,
        "allowedCommands": [list(PUSH_ARGV)],
    }


# --- Validation (mirrors createJob in src/lib/jobs.ts) ---------------------

def validate_job(job, agent_ids):
    """Validate a job record the way the runner's loader will.

    Mirrors createJob: id form, name/channel present, stages in
    lifecycle order with no repeats, every stage assigned to a real
    agent with a real prompt and expected output, context stages
    earlier, command stages on the allowlist, valid schedule.
    Raises ValueError on the first problem. Returns the job unchanged.
    """
    if not isinstance(job, dict):
        raise ValueError("job record is not an object")
    job_id = job.get("id")
    if not isinstance(job_id, str) or not JOB_ID_RE.match(job_id):
        raise ValueError(f"bad job id: {job_id!r}")
    if not isinstance(job.get("name"), str) or not job["name"].strip():
        raise ValueError(f"job {job_id} needs a name")
    if not isinstance(job.get("channelId"), str) or not job["channelId"]:
        raise ValueError(f"job {job_id} needs a channelId")
    stages = job.get("stages")
    if not isinstance(stages, list) or not stages:
        raise ValueError(f"job {job_id} needs at least one stage")
    allowlist = job.get("allowedCommands") or []
    seen = set()
    prev_index = -1
    for stage in stages:
        name = stage.get("stage")
        if name not in PRODUCT_STAGES:
            raise ValueError(f"job {job_id}: unknown stage {name!r}")
        if name in seen:
            raise ValueError(f"job {job_id}: stage {name!r} appears twice")
        seen.add(name)
        idx = PRODUCT_STAGES.index(name)
        if idx <= prev_index:
            raise ValueError(
                f"job {job_id}: stages out of lifecycle order at {name!r}")
        prev_index = idx
        agent = stage.get("agentId")
        if not agent or agent not in agent_ids:
            raise ValueError(
                f"job {job_id}: stage {name!r} agent {agent!r} "
                "is not in the runner roster")
        if not isinstance(stage.get("prompt"), str) or not stage["prompt"].strip():
            raise ValueError(f"job {job_id}: stage {name!r} needs a prompt")
        if not isinstance(stage.get("expectedOutput"), str) or not stage["expectedOutput"].strip():
            raise ValueError(
                f"job {job_id}: stage {name!r} needs an expectedOutput")
        command = stage.get("command")
        if command is not None:
            argv = command.get("argv")
            if not isinstance(argv, list) or not argv:
                raise ValueError(
                    f"job {job_id}: stage {name!r} has an empty command argv")
            if argv not in allowlist:
                raise ValueError(
                    f"job {job_id}: stage {name!r} command {argv!r} "
                    "is not on the job's allowlist")
        for ctx in stage.get("contextStages") or []:
            if ctx not in seen:
                raise ValueError(
                    f"job {job_id}: stage {name!r} lists {ctx!r} as "
                    "context, which is not an earlier stage")
            if PRODUCT_STAGES.index(ctx) >= idx:
                raise ValueError(
                    f"job {job_id}: stage {name!r} cannot take context "
                    f"from {ctx!r} (not earlier)")
        # humanInput must match the governance rule, or the loader's
        # re-derivation would silently change the record.
        flags = stage.get("flags") or {}
        gated = (
            name in GATED_STAGES
            or flags.get("spendsMoney") is True
            or flags.get("publishesPublic") is True
            or flags.get("destructive") is True
            or flags.get("requiresReview") is True
        )
        if bool(stage.get("humanInput")) != gated:
            raise ValueError(
                f"job {job_id}: stage {name!r} humanInput "
                f"{stage.get('humanInput')!r} disagrees with the governance "
                f"rule (gated={gated})")
    schedule = job.get("schedule") or {}
    if schedule.get("kind") == "interval":
        every = schedule.get("everyMs")
        if not isinstance(every, int) or every < 1000:
            raise ValueError(
                f"job {job_id}: interval schedule must be at least 1000ms")
    elif schedule.get("kind") == "cron":
        if not isinstance(schedule.get("expr"), str) or not schedule["expr"]:
            raise ValueError(f"job {job_id}: cron schedule needs an expr")
    elif schedule.get("kind") != "manual":
        raise ValueError(f"job {job_id}: unknown schedule {schedule!r}")
    if schedule.get("kind") == "manual":
        raise ValueError(
            f"job {job_id}: manual jobs never fire on a runner tick "
            "(isJobDue) — a dream job must be interval or cron")
    return job


# --- Live state ------------------------------------------------------------

def load_state(state_path, retries=3):
    """Load runner state JSON (retry: the runner writes atomically, but
    a read can still race a rename on a busy tick)."""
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


def atomic_write(path, data):
    tmp = f"{path}.tmp.{os.getpid()}"
    with open(tmp, "w", encoding="utf-8") as fh:
        fh.write(json.dumps(data, indent=2) + "\n")
    os.replace(tmp, path)


def _systemctl(action, service, timeout=90):
    proc = subprocess.run(
        ["systemctl", action, service],
        capture_output=True, text=True, timeout=timeout)
    if proc.returncode != 0:
        raise RuntimeError(
            f"systemctl {action} {service} failed "
            f"(exit {proc.returncode}): "
            f"{(proc.stdout + proc.stderr).strip()[:300]}")
    return proc


def _wait_service_state(service, want_active, timeout=90):
    deadline = time.time() + timeout
    while time.time() < deadline:
        proc = subprocess.run(
            ["systemctl", "is-active", service],
            capture_output=True, text=True, timeout=10)
        state = proc.stdout.strip()
        if want_active and state == "active":
            return True
        if not want_active and state in ("inactive", "failed"):
            return True
        time.sleep(2)
    return False


def append_ledger(ledger_path, record):
    with open(ledger_path, "a", encoding="utf-8") as fh:
        fh.write(json.dumps(record) + "\n")


def create_job_in_state(job, state_path, ledger_path=None,
                        restart=True, dry_run=False):
    """Insert a validated job into live runner state.

    Stop runner -> back state up -> append job -> atomic write ->
    restart runner -> verify the job is present. On any failure after
    the stop, the runner is restarted again before the error surfaces,
    so a failed bridge run never leaves the runner down.
    Returns a summary dict. In dry-run mode nothing is touched: the
    job is validated against the live roster and the summary says
    what would happen.
    """
    state = load_state(state_path)
    agent_ids = {a.get("id") for a in state.get("agents", [])
                 if isinstance(a, dict) and a.get("id")}
    validate_job(job, agent_ids)
    if any(j.get("id") == job["id"] for j in state["jobs"]):
        raise ValueError(
            f"job {job['id']} already exists in runner state — refusing "
            "to insert a duplicate (a fix job uses "
            "job-dreamwork-fix-<slug> for this reason)")
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ")
    backup_path = f"{state_path}.bak-dream-bridge-{stamp}"
    summary = {
        "job_id": job["id"],
        "job_name": job["name"],
        "dry_run": dry_run,
        "backup_path": None if dry_run else backup_path,
        "runner_restarted": False,
        "verified_in_state": False,
    }
    if dry_run:
        return summary
    stopped = False
    try:
        _systemctl("stop", RUNNER_SERVICE)
        stopped = True
        if not _wait_service_state(RUNNER_SERVICE, want_active=False):
            raise RuntimeError(
                f"{RUNNER_SERVICE} did not stop within 90s — refusing "
                "to edit state under a live runner")
        # Re-read after the stop: the runner may have saved on shutdown.
        state = load_state(state_path)
        if any(j.get("id") == job["id"] for j in state["jobs"]):
            raise ValueError(
                f"job {job['id']} appeared in runner state while stopping "
                "— refusing to insert a duplicate")
        with open(state_path, "rb") as src, open(backup_path, "wb") as dst:
            dst.write(src.read())
        state["jobs"].append(job)
        atomic_write(state_path, state)
        if restart:
            _systemctl("start", RUNNER_SERVICE)
            stopped = False
            if not _wait_service_state(RUNNER_SERVICE, want_active=True):
                raise RuntimeError(
                    f"{RUNNER_SERVICE} did not come back active after "
                    "the state edit — check journalctl -u teamz-runner")
            summary["runner_restarted"] = True
        check = load_state(state_path)
        if not any(j.get("id") == job["id"] for j in check["jobs"]):
            raise RuntimeError(
                f"job {job['id']} not present in state after restart")
        summary["verified_in_state"] = True
        if ledger_path:
            append_ledger(ledger_path, {
                "ts": int(time.time() * 1000),
                "at": datetime.now(timezone.utc).isoformat(),
                "action": "job-created",
                "job_id": job["id"],
                "job_name": job["name"],
                "dream_id": _provenance(job["description"], "Dream"),
                "invention": _provenance(job["description"], "Invention"),
                "fix_for": _provenance(
                    job["description"], "Fix for failed invention"),
                "state_backup": backup_path,
            })
        return summary
    finally:
        if stopped:
            try:
                _systemctl("start", RUNNER_SERVICE)
            except Exception as err:  # noqa: BLE001 — report, don't mask
                print(f"WARNING: could not restart {RUNNER_SERVICE}: {err}",
                      file=sys.stderr)


def _provenance(description, key):
    for line in (description or "").splitlines():
        if line.startswith(f"- {key}: "):
            return line[len(f"- {key}: "):].strip()
    return None


# --- CLI -------------------------------------------------------------------

def _add_common(parser):
    parser.add_argument("--lineage", required=True,
                        help="path to the dream lineage.json")
    parser.add_argument("--invention", required=True,
                        help="invention name (inventions.entries[].name)")
    parser.add_argument("--stage-agent", action="append", default=[],
                        metavar="STAGE=AGENT",
                        help="override one stage's agent (repeatable, e.g. "
                             "--stage-agent implement=agent-qa-tester). "
                             "Defaults are the Dreamworks team (spec §3.2); "
                             "an override must exist on the runner roster.")
    parser.add_argument("--failure-context", default=None,
                        help="path to a JSON file with failure context "
                             "({failed_invention, failed_stage, error, "
                             "behaviour, source_job_id, ...})")
    parser.add_argument("--failure-record", default=None,
                        help="path to a deploy failure record JSON "
                             "(see deploy_on_approval.py); its invention, "
                             "stage, error and behaviour become the fix "
                             "job's failure context")
    parser.add_argument("--failed-invention", default=None)
    parser.add_argument("--failed-stage", default=None)
    parser.add_argument("--failure-error", default=None)
    parser.add_argument("--failure-behaviour", default=None)


def _stage_agent_overrides(args):
    """Parse --stage-agent STAGE=AGENT overrides into a dict."""
    overrides = {}
    for item in getattr(args, "stage_agent", []) or []:
        if "=" not in item:
            raise ValueError(
                f"--stage-agent {item!r} must be STAGE=AGENT")
        stage, agent = item.split("=", 1)
        if stage not in PRODUCT_STAGES:
            raise ValueError(f"--stage-agent: unknown stage {stage!r}")
        if not agent:
            raise ValueError(f"--stage-agent {item!r} needs an agent id")
        overrides[stage] = agent
    return overrides


def _cli_failure_context(args):
    """Merge CLI failure-context sources into one dict (or None)."""
    ctx = {}
    if args.failure_context:
        with open(args.failure_context, encoding="utf-8") as fh:
            loaded = json.load(fh)
        if not isinstance(loaded, dict):
            raise ValueError("--failure-context must be a JSON object")
        ctx.update(loaded)
    if args.failure_record:
        with open(args.failure_record, encoding="utf-8") as fh:
            record = json.load(fh)
        mapped = failure_context_from_record(record)
        if mapped:
            ctx.update({k: v for k, v in mapped.items() if v is not None})
    for key, val in (
            ("failed_invention", args.failed_invention),
            ("failed_stage", args.failed_stage),
            ("error", args.failure_error),
            ("behaviour", args.failure_behaviour)):
        if val:
            ctx[key] = val
    return ctx or None


def main(argv=None):
    parser = argparse.ArgumentParser(
        description="Bridge dream inventions into Teamz jobs.")
    sub = parser.add_subparsers(dest="command", required=True)

    p_list = sub.add_parser("list", help="list inventions in a lineage")
    p_list.add_argument("--lineage", required=True)

    p_build = sub.add_parser("build", help="print the job JSON (no state change)")
    _add_common(p_build)
    p_build.add_argument("--out", default=None,
                         help="write the job JSON here instead of stdout")

    p_create = sub.add_parser("create", help="create the job in live state")
    _add_common(p_create)
    p_create.add_argument("--state", default=DEFAULT_STATE_PATH)
    p_create.add_argument("--ledger", default=DEFAULT_LEDGER_PATH)
    p_create.add_argument("--no-restart", action="store_true",
                          help="stop the runner and edit state, but do not "
                               "restart it (for maintenance windows)")
    p_create.add_argument("--dry-run", action="store_true",
                          help="validate against the live roster and report "
                               "what would happen; touch nothing")

    p_fix = sub.add_parser(
        "from-failure",
        help="create a fix job from a failure record + a fix lineage")
    _add_common(p_fix)
    p_fix.add_argument("--state", default=DEFAULT_STATE_PATH)
    p_fix.add_argument("--ledger", default=DEFAULT_LEDGER_PATH)
    p_fix.add_argument("--no-restart", action="store_true")
    p_fix.add_argument("--dry-run", action="store_true")

    args = parser.parse_args(argv)
    try:
        lineage = load_lineage(args.lineage)
    except (OSError, ValueError) as err:
        print(f"dream-bridge: {err}", file=sys.stderr)
        return 1
    dream_id = lineage.get("dream_id") or "unknown-dream"
    if args.command == "list":
        entries = list_inventions(lineage)
        for inv in entries:
            print(f"- {inv['name']}")
        print(f"{len(entries)} invention(s) in dream {dream_id}")
        return 0
    try:
        invention = find_invention(lineage, args.invention)
    except ValueError as err:
        print(f"dream-bridge: {err}", file=sys.stderr)
        return 1
    try:
        cli_ctx = _cli_failure_context(args)
    except (OSError, ValueError) as err:
        print(f"dream-bridge: {err}", file=sys.stderr)
        return 1
    # --failure-record is the from-failure path's source of truth; the
    # plain create path honours it too when given.
    failure = extract_failure_context(lineage, invention, cli_ctx)
    if args.command == "from-failure" and not failure:
        print("dream-bridge: from-failure needs failure context: pass "
              "--failure-record, --failure-context, or --failed-invention",
              file=sys.stderr)
        return 1
    job = build_job(invention, dream_id, args.lineage, failure,
                    stage_agents=_stage_agent_overrides(args))
    if args.command == "build":
        text = json.dumps(job, indent=2)
        if args.out:
            with open(args.out, "w", encoding="utf-8") as fh:
                fh.write(text + "\n")
            print(f"wrote {args.out}")
        else:
            print(text)
        return 0
    # create / from-failure
    try:
        summary = create_job_in_state(
            job, args.state, ledger_path=args.ledger,
            restart=not args.no_restart, dry_run=args.dry_run)
    except (OSError, ValueError, RuntimeError) as err:
        print(f"dream-bridge: {err}", file=sys.stderr)
        return 1
    print(f"job {summary['job_id']} ({summary['job_name']})")
    if failure:
        print(f"fix job for failed invention "
              f"{failure.get('failed_invention') or 'unknown'} "
              f"(failed at stage {failure.get('failed_stage') or 'unknown'})")
    if summary["dry_run"]:
        print("dry run: validated against the live roster; state untouched")
    else:
        print(f"state backup: {summary['backup_path']}")
        print(f"runner restarted: {summary['runner_restarted']}")
        print(f"verified in state: {summary['verified_in_state']}")
    return 0


if __name__ == "__main__":
    sys.exit(main())

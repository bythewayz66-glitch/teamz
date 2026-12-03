"""Tests for ballot.py — first Teamz agent election (elect-20261203-001).

Run: python3 -m pytest scripts/panel-election/test_ballot.py -q
"""
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import ballot  # noqa: E402
import pytest  # noqa: E402

AGENT_IDS = {a for a, _s, _r in ballot.VOTERS} | {ballot.MANAGER_AGENT_ID}
VOTE_RE = re.compile(r"^\s*VOTE:\s*([a-z_]+)\s*=\s*(\S+)\s*$", re.MULTILINE)


def test_seven_voters():
    assert len(ballot.VOTERS) == 7
    assert len({a for a, _s, _r in ballot.VOTERS}) == 7


def test_contested_roles_six():
    assert ballot.CONTESTED_ROLES == [
        "systems_inventor", "skeptic", "product",
        "architect", "researcher", "critic",
    ]
    for role in ballot.CONTESTED_ROLES:
        assert len(ballot.CANDIDATES[role]) == 2
        providers = {p for p, _m in ballot.CANDIDATES[role]}
        assert providers == {"deepinfra", "openrouter"}


def test_uncontested_roles_not_voted():
    assert set(ballot.UNCONTESTED) == {"implementer", "synthesizer"}
    assert not set(ballot.UNCONTESTED) & set(ballot.CONTESTED_ROLES)


def test_every_seated_model_distinct():
    # panel.py assert_roster_valid enforces one model per role: the final
    # panel (any combination of per-role winners + the uncontested seats)
    # must never assign one model to two roles.
    all_models = [m for _p, m in ballot.UNCONTESTED.values()]
    for role in ballot.CONTESTED_ROLES:
        all_models += ballot.candidate_models(role)
    assert len(all_models) == len(set(all_models))


def test_gemini_excluded_from_candidates():
    for role, cands in ballot.CANDIDATES.items():
        for provider, model in cands:
            assert provider != "gemini", role
            assert "gemini" not in model.lower(), role


def test_ballot_prompt_lists_every_role_and_candidate():
    prompt = ballot.build_ballot_prompt("agent-atlas", "upgrades and maintains the built work")
    for role in ballot.CONTESTED_ROLES:
        assert role in prompt
        for _provider, model in ballot.CANDIDATES[role]:
            assert model in prompt
    # The example VOTE: lines are present for all six roles.
    votes = VOTE_RE.findall(prompt)
    assert {role for role, _model in votes} == set(ballot.CONTESTED_ROLES)


def test_ballot_prompt_names_gemini_exclusion():
    prompt = ballot.build_ballot_prompt("agent-reviewer", "judges the built work")
    assert "Gemini is therefore NOT a candidate" in prompt
    assert "503" in prompt


def test_job_shape():
    jobs = ballot.build_all_jobs(ts=1796260000000)
    assert len(jobs) == 7
    for job, (agent_id, short, _reason) in zip(jobs, ballot.VOTERS):
        assert job["id"] == "job-elect-panel-%s" % short
        assert ballot.JOB_ID_RE.match(job["id"])
        assert job["channelId"] == ballot.CHANNEL_ID
        assert job["managerAgentId"] == ballot.MANAGER_AGENT_ID
        assert job["status"] == "active"
        assert job["schedule"] == {"kind": "interval", "everyMs": 60000}
        assert job["enabled"] is True
        assert job["lastRunAt"] is None
        assert job["runs"] == []
        assert len(job["stages"]) == 1
        stage = job["stages"][0]
        assert stage["name"] == "design"
        # Regression (Dec 3, 2026): the runner deserializes on p.stage.
        # ballot.py used to emit only "name", so the runner dropped all
        # 107 ballot jobs as unreadable ("unknown stage undefined") and
        # the next checkpoint save wiped them from state.json.
        assert stage["stage"] == "design"
        assert stage["agentId"] == agent_id
        assert stage["prompt"]
        assert stage["expectedOutput"]
        assert stage["contextStages"] == []
        ballot.validate_job(job, AGENT_IDS)


def test_job_ids_unique():
    jobs = ballot.build_all_jobs()
    assert len({j["id"] for j in jobs}) == 7


def test_validate_rejects_bad_id():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["id"] = "bad id!"
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_unknown_agent():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["stages"][0]["agentId"] = "agent-does-not-exist"
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_empty_prompt():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["stages"][0]["prompt"] = ""
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_out_of_lifecycle_stage():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["stages"][0]["stage"] = "vote"
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_missing_stage_key():
    # Regression (Dec 3, 2026): a stage without "stage" is dropped by
    # the runner as unreadable, so validation must reject it here.
    job = ballot.build_job(*ballot.VOTERS[0])
    del job["stages"][0]["stage"]
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_repeated_stage():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["stages"].append(dict(job["stages"][0]))
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_validate_rejects_manual_schedule():
    job = ballot.build_job(*ballot.VOTERS[0])
    job["schedule"] = {"kind": "manual"}
    with pytest.raises(ValueError):
        ballot.validate_job(job, AGENT_IDS)


def test_short_for_agent_strips_prefix():
    assert ballot.short_for_agent("agent-backend-architect") == "backend-architect"
    assert ballot.short_for_agent("agent-ceo-assistant") == "ceo-assistant"
    assert ballot.short_for_agent("agent-a-b-c") == "a-b-c"


def test_short_for_agent_rejects_empty():
    with pytest.raises(ValueError):
        ballot.short_for_agent("agent-")


def test_build_remaining_jobs_skips_already_balloted():
    # State with 10 agents; the original 7 already have ballot jobs.
    state = {
        "agents": [{"id": a} for a, _s, _r in ballot.VOTERS]
        + [{"id": "agent-fleet-001"}, {"id": "agent-fleet-002"}, {"id": "agent-fleet-003"}],
        "jobs": ballot.build_all_jobs(ts=1796260000000),
    }
    jobs = ballot.build_remaining_jobs(state, ts=1796260000000)
    assert len(jobs) == 3
    assert {j["id"] for j in jobs} == {
        "job-elect-panel-fleet-001",
        "job-elect-panel-fleet-002",
        "job-elect-panel-fleet-003",
    }
    for job in jobs:
        assert job["stages"][0]["agentId"] in {
            "agent-fleet-001", "agent-fleet-002", "agent-fleet-003",
        }
        assert ballot.JOB_ID_RE.match(job["id"])
        ballot.validate_job(job, {a["id"] for a in state["agents"]} | {ballot.MANAGER_AGENT_ID})


def test_build_remaining_jobs_empty_when_all_balloted():
    state = {
        "agents": [{"id": a} for a, _s, _r in ballot.VOTERS],
        "jobs": ballot.build_all_jobs(ts=1796260000000),
    }
    assert ballot.build_remaining_jobs(state) == []


def test_build_remaining_jobs_keeps_original_voter_reasons():
    # The original 7 keep their specific reasons when rebuilt; the rest
    # get the fleet reason.
    state = {
        "agents": [{"id": a} for a, _s, _r in ballot.VOTERS] + [{"id": "agent-fleet-001"}],
        "jobs": [],
    }
    jobs = ballot.build_remaining_jobs(state, ts=1796260000000)
    assert len(jobs) == 8
    by_agent = {j["stages"][0]["agentId"]: j for j in jobs}
    assert "designs the dreamworks builds" in by_agent["agent-backend-architect"]["stages"][0]["prompt"]
    assert "member of the 107-agent Teamz fleet" in by_agent["agent-fleet-001"]["stages"][0]["prompt"]


def test_build_remaining_jobs_rejects_short_collision():
    # Two different agent ids mapping to the same short must raise, never
    # silently overwrite a ballot.
    state = {
        "agents": [{"id": "agent-foo-bar"}, {"id": "agent-foo_bar"}],
        "jobs": [],
    }
    # "agent-foo_bar" -> short "foo-bar" after sanitising; collides.
    with pytest.raises(ValueError):
        ballot.build_remaining_jobs(state)

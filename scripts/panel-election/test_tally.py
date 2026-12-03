"""Tests for tally.py — first Teamz agent election (elect-20261203-001).

Run: python3 -m pytest scripts/panel-election/test_tally.py -q
"""
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))

import ballot  # noqa: E402
import tally  # noqa: E402

CLEAN_BALLOT = """VOTE: systems_inventor=deepseek-ai/DeepSeek-V3.2
VOTE: skeptic=Qwen/Qwen3-235B-A22B-Instruct-2507
VOTE: product=meta-llama/Llama-3.3-70B-Instruct
VOTE: architect=deepseek-ai/DeepSeek-V3
VOTE: researcher=Qwen/Qwen3.8-27B
VOTE: critic=deepseek-ai/DeepSeek-V4.1-Flash
"""


def _run(run_id, output, status="ok"):
    return {
        "id": run_id, "jobId": "x", "stage": "design", "agentId": "agent-atlas",
        "prompt": "ballot", "status": status, "output": output,
        "conversationId": "c", "messageId": None, "startedAt": 1,
        "finishedAt": 2, "blockedReason": None, "approvalId": None,
        "kind": "prompt",
    }


def _job_with_runs(agent_id, short, runs):
    job = ballot.build_job(agent_id, short, "test voter", ts=1796260000000)
    job["runs"] = runs
    return job


def _state_with_ballots(ballot_texts):
    """ballot_texts: {agent_id: output text or None for no runs}."""
    jobs = []
    for agent_id, short, _reason in ballot.VOTERS:
        text = ballot_texts.get(agent_id)
        runs = [_run("run-%s" % short, text)] if text is not None else []
        jobs.append(_job_with_runs(agent_id, short, runs))
    return {"jobs": jobs, "agents": [{"id": a} for a, _s, _r in ballot.VOTERS]}


# --- parsing ---------------------------------------------------------------

def test_parse_clean_ballot():
    parsed = tally.parse_ballot(CLEAN_BALLOT)
    assert parsed["status"] == "valid"
    assert parsed["votes"] == {
        "systems_inventor": "deepseek-ai/DeepSeek-V3.2",
        "skeptic": "Qwen/Qwen3-235B-A22B-Instruct-2507",
        "product": "meta-llama/Llama-3.3-70B-Instruct",
        "architect": "deepseek-ai/DeepSeek-V3",
        "researcher": "Qwen/Qwen3.8-27B",
        "critic": "deepseek-ai/DeepSeek-V4.1-Flash",
    }
    assert parsed["abstentions"] == []
    assert parsed["invalid_lines"] == []


def test_parse_first_line_wins():
    text = (
        "VOTE: product=meta-llama/Llama-3.3-70B-Instruct\n"
        "VOTE: product=nvidia/nemotron-3.5-lightning:free\n"
    )
    parsed = tally.parse_ballot(text)
    assert parsed["votes"]["product"] == "meta-llama/Llama-3.3-70B-Instruct"
    assert len(parsed["invalid_lines"]) == 1
    assert "duplicate" in parsed["invalid_lines"][0]["reason"]
    assert parsed["abstentions"] == [
        "systems_inventor", "skeptic", "architect", "researcher", "critic",
    ]


def test_parse_non_candidate_model_does_not_count():
    text = "VOTE: product=gemini-flash-lite-latest\nVOTE: critic=deepseek-ai/DeepSeek-V4.1-Flash\n"
    parsed = tally.parse_ballot(text)
    assert parsed["votes"] == {"critic": "deepseek-ai/DeepSeek-V4.1-Flash"}
    assert parsed["abstentions"] == [
        "systems_inventor", "skeptic", "product", "architect", "researcher",
    ]
    assert "not a candidate" in parsed["invalid_lines"][0]["reason"]


def test_parse_uncontested_role_does_not_count():
    text = "VOTE: implementer=openai/gpt-oss-120b\nVOTE: critic=deepseek-ai/DeepSeek-V4.1-Flash\n"
    parsed = tally.parse_ballot(text)
    assert parsed["votes"] == {"critic": "deepseek-ai/DeepSeek-V4.1-Flash"}
    assert "not contested" in parsed["invalid_lines"][0]["reason"]


def test_parse_prose_only_is_invalid():
    parsed = tally.parse_ballot("I think DeepSeek is great and would like to vote for it.\n")
    assert parsed["status"] == "invalid"
    assert parsed["votes"] == {}
    assert parsed["abstentions"] == tally.CONTESTED_ROLES


def test_parse_tolerates_leading_whitespace_and_prose():
    text = "Here is my ballot:\n  VOTE: critic=nvidia/nemotron-3.5-super-vl:free\nThanks!\n"
    parsed = tally.parse_ballot(text)
    assert parsed["votes"] == {"critic": "nvidia/nemotron-3.5-super-vl:free"}


def test_first_ok_run_skips_dispatched_and_failed():
    job = _job_with_runs("agent-atlas", "atlas", [
        _run("r1", None, status="dispatched"),
        _run("r2", "bad", status="failed"),
        _run("r3", CLEAN_BALLOT, status="ok"),
        _run("r4", "VOTE: critic=nvidia/nemotron-3.5-super-vl:free", status="ok"),
    ])
    run = tally.first_ok_run(job)
    assert run["id"] == "r3"


def test_first_ok_run_none_when_no_ok_run():
    job = _job_with_runs("agent-atlas", "atlas", [_run("r1", None, status="dispatched")])
    assert tally.first_ok_run(job) is None


# --- tally math ------------------------------------------------------------

def _record_with_votes(votes_by_agent):
    record = tally.blank_record()
    for agent_id, votes in votes_by_agent.items():
        record["ballots"][agent_id] = {
            "job_id": "job-elect-panel-x", "run_id": "r", "status": "valid",
            "raw": "", "votes": votes, "invalid_lines": [],
            "abstentions": [], "recorded_at": "2026-12-03T00:00:00+00:00",
        }
    return record


def test_tally_plurality_and_margins():
    record = _record_with_votes({
        "agent-backend-architect": {"product": "meta-llama/Llama-3.3-70B-Instruct"},
        "agent-atlas": {"product": "meta-llama/Llama-3.3-70B-Instruct"},
        "agent-reviewer": {"product": "nvidia/nemotron-3.5-lightning:free"},
    })
    result = tally.compute_tally(record)
    assert result["product"]["winner"] == "meta-llama/Llama-3.3-70B-Instruct"
    assert result["product"]["winner_provider"] == "deepinfra"
    assert result["product"]["margin"] == 1
    assert result["product"]["tie"] is False
    assert result["product"]["defaulted"] is False


def test_tally_tie_goes_to_deepinfra():
    record = _record_with_votes({
        "agent-backend-architect": {"critic": "deepseek-ai/DeepSeek-V4.1-Flash"},
        "agent-atlas": {"critic": "nvidia/nemotron-3.5-super-vl:free"},
    })
    result = tally.compute_tally(record)
    assert result["critic"]["winner"] == "deepseek-ai/DeepSeek-V4.1-Flash"
    assert result["critic"]["tie"] is True
    assert result["critic"]["margin"] == 0


def test_tally_zero_votes_defaults_to_deepinfra():
    record = _record_with_votes({})
    result = tally.compute_tally(record)
    for role in tally.CONTESTED_ROLES:
        assert result[role]["winner"] == tally.CANDIDATES[role][0][1]
        assert result[role]["winner_provider"] == "deepinfra"
        assert result[role]["defaulted"] is True


def test_spend_guard_passes_for_allowed_providers():
    elected = {"providers": {r: "deepinfra" for r in tally.CONTESTED_ROLES}}
    assert tally.spend_guard(elected)["passed"] is True


def test_spend_guard_fails_for_other_providers():
    elected = {"providers": {"critic": "gemini", "product": "deepinfra"}}
    guard = tally.spend_guard(elected)
    assert guard["passed"] is False
    assert guard["violations"] == {"critic": "gemini"}


# --- tick / finalize (filesystem, no systemctl) ----------------------------

def test_tick_dry_run_partial(tmp_path, monkeypatch):
    state = _state_with_ballots({
        "agent-backend-architect": CLEAN_BALLOT,
        "agent-atlas": CLEAN_BALLOT,
        "agent-reviewer": "I abstain from everything, no votes here.\n",
    })
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    summary = tally.tick(state_path=str(state_path), dry_run=True)
    assert summary["recorded"] == 3
    assert summary["pending"] == 4
    assert summary["finalized"] is False
    assert not (tmp_path / "elect.json").exists()  # dry run writes nothing


def test_tick_dry_run_all_seven_would_finalize(tmp_path, monkeypatch):
    state = _state_with_ballots({a: CLEAN_BALLOT for a, _s, _r in ballot.VOTERS})
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    summary = tally.tick(state_path=str(state_path), dry_run=True)
    assert summary["recorded"] == 7
    assert summary["would_finalize"] is True
    assert summary["tally_preview"]["product"]["winner"] == "meta-llama/Llama-3.3-70B-Instruct"


def test_finalize_writes_record_and_elected_panel(tmp_path, monkeypatch):
    store = tmp_path / "store"
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(store / "elections"))
    monkeypatch.setattr(tally, "RECORD_PATH", str(store / "elections" / (tally.ELECTION_ID + ".json")))
    monkeypatch.setattr(tally, "ELECTED_PANEL_PATH", str(store / "elected-panel.json"))
    monkeypatch.setattr(tally, "disable_jobs", lambda ids, state_path=None: list(ids))
    state = _state_with_ballots({a: CLEAN_BALLOT for a, _s, _r in ballot.VOTERS})
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    summary = tally.tick(state_path=str(state_path), dry_run=False)
    assert summary["finalized"] is True
    assert summary["elected_panel"]["critic"] == "deepseek-ai/DeepSeek-V4.1-Flash"
    assert summary["elected_panel"]["implementer"] == "openai/gpt-oss-120b"
    assert summary["elected_panel"]["synthesizer"] == "zai-org/GLM-5.2"
    assert len(summary["elected_panel"]) == 8
    assert summary["spend_guard"]["passed"] is True
    record = json.loads((store / "elections" / (tally.ELECTION_ID + ".json")).read_text())
    assert record["status"] == "final"
    assert len(record["ballots"]) == 7
    assert record["ballots"]["agent-atlas"]["raw"] == CLEAN_BALLOT
    elected = json.loads((store / "elected-panel.json").read_text())
    assert elected["election_id"] == tally.ELECTION_ID
    assert elected["panel"] == summary["elected_panel"]
    assert elected["per_role"]["implementer"]["uncontested"] is True
    assert elected["per_role"]["critic"]["uncontested"] is False


def test_finalize_blocked_by_spend_guard(tmp_path, monkeypatch):
    # A candidate outside the allowed providers (hypothetical): the guard
    # must block the apply and leave the record open for the Reviewer.
    bad_candidates = dict(tally.CANDIDATES)
    bad_candidates["critic"] = [
        ("deepinfra", "deepseek-ai/DeepSeek-V4.1-Flash"),
        ("gemini", "gemini-flash-lite-latest"),
    ]
    monkeypatch.setattr(tally, "CANDIDATES", bad_candidates)
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTED_PANEL_PATH", str(tmp_path / "elected-panel.json"))
    record = _record_with_votes({
        a: {"critic": "gemini-flash-lite-latest"} for a, _s, _r in ballot.VOTERS
    })
    record, elected = tally.finalize(record)
    assert record["status"] == "blocked-spend-guard"
    assert elected is None
    assert record["spend_guard"]["passed"] is False
    assert not (tmp_path / "elected-panel.json").exists()

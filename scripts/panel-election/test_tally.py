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

# Playto's ballot: deepinfra for all six contested roles, with her reasons
# verbatim (Jesse order Dec 3 ~02:41 MST: 108 votes including hers).
PLAYTO_REASONS = (
    "DeepInfra is proven at the dreamer's call volume running the whole "
    "fleet; OpenRouter free's 50 req/day cap would throttle dreaming to "
    "~2-3 dreams/day; several free models were overloaded at the Dec 2 "
    "probe; cost ~$0.03-0.05/iteration from the existing $30 credit, no "
    "new spend."
)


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


def _state_with_agents(agent_ids, ballot_texts):
    """State with an arbitrary agent list; ballot_texts as above."""
    jobs = []
    for agent_id in agent_ids:
        short = ballot.short_for_agent(agent_id)
        text = ballot_texts.get(agent_id)
        runs = [_run("run-%s" % short, text)] if text is not None else []
        jobs.append(_job_with_runs(agent_id, short, runs))
    return {"jobs": jobs, "agents": [{"id": a} for a in agent_ids]}


def _write_playto_ballot(path):
    Path(path).write_text(json.dumps({
        "voter": "playto", "election_id": tally.ELECTION_ID,
        "raw": CLEAN_BALLOT, "reasons": PLAYTO_REASONS,
    }))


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
    run, source = tally.first_ok_run(job)
    assert run["id"] == "r3"
    assert source == "runs"


def test_first_ok_run_none_when_no_ok_run():
    job = _job_with_runs("agent-atlas", "atlas", [_run("r1", None, status="dispatched")])
    assert tally.first_ok_run(job) == (None, None)


def test_first_ok_run_falls_back_to_last_completed_run():
    """Regression (Dec 3, 2026): the runner auto-resets a recurring job
    when its last stage completes, clearing `runs` — so a completed
    ballot's vote lives only in `lastCompletedRun`. The tally must read it
    there instead of reporting the vote lost."""
    job = _job_with_runs("agent-atlas", "atlas", [])
    job["lastCompletedRun"] = _run("r9", CLEAN_BALLOT, status="ok")
    run, source = tally.first_ok_run(job)
    assert run["id"] == "r9"
    assert source == "lastCompletedRun"


def test_first_ok_run_prefers_live_run_over_last_completed():
    job = _job_with_runs("agent-atlas", "atlas", [_run("r3", CLEAN_BALLOT, status="ok")])
    job["lastCompletedRun"] = _run(
        "r9", "VOTE: critic=nvidia/nemotron-3.5-super-vl:free", status="ok")
    run, source = tally.first_ok_run(job)
    assert run["id"] == "r3"
    assert source == "runs"


def test_first_ok_run_ignores_failed_last_completed_run():
    job = _job_with_runs("agent-atlas", "atlas", [])
    job["lastCompletedRun"] = _run("r9", CLEAN_BALLOT, status="failed")
    assert tally.first_ok_run(job) == (None, None)


def test_first_ok_run_ignores_wrong_stage_last_completed_run():
    job = _job_with_runs("agent-atlas", "atlas", [])
    stale = _run("r9", CLEAN_BALLOT, status="ok")
    stale["stage"] = "build"
    job["lastCompletedRun"] = stale
    assert tally.first_ok_run(job) == (None, None)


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
    assert summary["pending"] == 105  # 108 expected - 3 recorded
    assert summary["finalized"] is False
    assert not (tmp_path / "elect.json").exists()  # dry run writes nothing


def test_tick_dry_run_seven_does_not_finalize(tmp_path, monkeypatch):
    """Regression: the expansion to 108 voters (Jesse order Dec 3 ~02:41
    MST) means seven votes in must NOT finalize. Early finalization at
    7 was possible until tally.py was updated; this test locks the fix."""
    state = _state_with_ballots({a: CLEAN_BALLOT for a, _s, _r in ballot.VOTERS})
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    summary = tally.tick(state_path=str(state_path), dry_run=True)
    assert summary["expected"] == 108
    assert summary["recorded"] == 7
    assert summary["pending"] == 101
    assert summary["finalized"] is False
    assert summary.get("would_finalize") is not True
    assert not (tmp_path / "elect.json").exists()


def test_playto_ballot_counted(tmp_path, monkeypatch):
    """Playto's ballot file counts exactly like any voter's ballot."""
    _write_playto_ballot(tmp_path / (tally.ELECTION_ID + ".playto.json"))
    state = _state_with_ballots({"agent-backend-architect": CLEAN_BALLOT})
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    monkeypatch.setattr(tally, "disable_jobs", lambda ids, state_path=None: list(ids))
    summary = tally.tick(state_path=str(state_path), dry_run=False)
    assert summary["recorded"] == 2
    assert summary["pending"] == 106
    assert summary["finalized"] is False
    assert "playto" in summary["newly_voted"]
    record = json.loads((tmp_path / "elect.json").read_text())
    playto = record["ballots"]["playto"]
    assert playto["source"] == "playto-ballot-file"
    assert playto["status"] == "valid"
    assert playto["votes"] == {
        "systems_inventor": "deepseek-ai/DeepSeek-V3.2",
        "skeptic": "Qwen/Qwen3-235B-A22B-Instruct-2507",
        "product": "meta-llama/Llama-3.3-70B-Instruct",
        "architect": "deepseek-ai/DeepSeek-V3",
        "researcher": "Qwen/Qwen3.8-27B",
        "critic": "deepseek-ai/DeepSeek-V4.1-Flash",
    }
    assert playto["reasons"] == PLAYTO_REASONS
    assert playto["abstentions"] == []
    assert record["voters"][-1] == "playto"
    assert len(record["voters"]) == 8  # 7 agents in this test state + playto


def test_tick_records_ballot_from_last_completed_run(tmp_path, monkeypatch):
    """End-to-end for the auto-reset bug (Dec 3, 2026): the ballot's runs
    were wiped when its single stage completed, so the vote lives only in
    `lastCompletedRun` — the tick must still record it and disable the
    job, exactly as it does for a live run."""
    state = _state_with_ballots({"agent-backend-architect": None})
    job = state["jobs"][0]
    job["lastCompletedRun"] = _run("run-backend-architect", CLEAN_BALLOT, status="ok")
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    monkeypatch.setattr(tally, "RECORD_PATH", str(tmp_path / "elect.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(tmp_path))
    monkeypatch.setattr(tally, "disable_jobs", lambda ids, state_path=None: list(ids))
    summary = tally.tick(state_path=str(state_path), dry_run=False)
    assert summary["recorded"] == 1
    assert "agent-backend-architect" in summary["newly_voted"]
    assert summary["disabled"] == ["job-elect-panel-backend-architect"]
    record = json.loads((tmp_path / "elect.json").read_text())
    entry = record["ballots"]["agent-backend-architect"]
    assert entry["status"] == "valid"
    assert entry["run_source"] == "lastCompletedRun"
    assert entry["votes"]["critic"] == "deepseek-ai/DeepSeek-V4.1-Flash"
    assert entry["abstentions"] == []


def test_tick_finalizes_at_108_including_playto(tmp_path, monkeypatch):
    """Full electorate: 107 agent ballots + Playto's file -> finalize."""
    agent_ids = ["agent-fleet-%03d" % i for i in range(1, 108)]
    state = _state_with_agents(agent_ids, {a: CLEAN_BALLOT for a in agent_ids})
    state_path = tmp_path / "state.json"
    state_path.write_text(json.dumps(state))
    store = tmp_path / "store"
    (store / "elections").mkdir(parents=True, exist_ok=True)
    _write_playto_ballot(store / "elections" / (tally.ELECTION_ID + ".playto.json"))
    monkeypatch.setattr(tally, "ELECTIONS_DIR", str(store / "elections"))
    monkeypatch.setattr(tally, "RECORD_PATH", str(store / "elections" / (tally.ELECTION_ID + ".json")))
    monkeypatch.setattr(tally, "ELECTED_PANEL_PATH", str(store / "elected-panel.json"))
    monkeypatch.setattr(tally, "disable_jobs", lambda ids, state_path=None: list(ids))
    summary = tally.tick(state_path=str(state_path), dry_run=False)
    assert summary["expected"] == 108
    assert summary["recorded"] == 108
    assert summary["pending"] == 0
    assert summary["finalized"] is True
    assert summary["elected_panel"]["critic"] == "deepseek-ai/DeepSeek-V4.1-Flash"
    assert summary["elected_panel"]["implementer"] == "openai/gpt-oss-120b"
    assert summary["elected_panel"]["synthesizer"] == "zai-org/GLM-5.2"
    assert len(summary["elected_panel"]) == 8
    assert summary["spend_guard"]["passed"] is True
    record = json.loads((store / "elections" / (tally.ELECTION_ID + ".json")).read_text())
    assert record["status"] == "final"
    assert len(record["ballots"]) == 108
    assert len(record["voters"]) == 108
    assert record["ballots"]["playto"]["raw"] == CLEAN_BALLOT
    assert record["ballots"]["playto"]["reasons"] == PLAYTO_REASONS
    assert record["ballots"]["agent-fleet-001"]["raw"] == CLEAN_BALLOT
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

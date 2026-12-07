#!/usr/bin/env python3
"""Tests for the dream bridge + approval-to-live wiring.

Stdlib unittest only. Run from the teamz repo root:
  python3 -m unittest discover -s scripts/dream-bridge -p "test_*.py"
No network, no systemctl, no live state: everything the tests touch
is a fixture or a temp dir (the GitHub-API recovery path takes an
injectable fetcher; the live-state insert path is exercised on jnet1,
not here).
"""

import copy
import hashlib
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import deploy_on_approval as deploy
import dream_bridge as bridge

NOW_MS = 1764728000000  # fixed write-time stamp for tests (never copied
# from a live job — spec §6: live jobs carry timestamps ~367 days ahead
# of the jnet1 clock, so tests use an explicit value instead).

LINEAGE = {
    "dream_id": "dream-20261202-174828-9c8ad6",
    "seed": "mem20 core edition 4.0 in seven languages",
    "inventions": {"entries": [
        {"name": "TestParityDriftMonitor",
         "description": "When porting 4.0 tests to Rust, subtle semantic "
                        "differences in float precision, string encoding, "
                        "or map iteration order will cause silent "
                        "divergences from the Python reference."},
        {"name": "ZeroCopyTestHarness",
         "description": "Running the 4.0 test suite against a new Rust "
                        "core requires high-fidelity verification."},
    ]},
}

AGENTS = {
    "agent-backend-architect", "agent-test-automation-engineer",
    "agent-minimal-change-engineer", "agent-atlas",
    "agent-technical-writer",
}

PUSHED_OUTPUT = (
    "PUSHED 290141d1e176fa3bab23603cc03950723536e46b "
    "docs/series/cartoon/index.html +1/-1 "
    "origin/main=290141d1e176fa3bab23603cc03950723536e46b "
    "approval=appr-mwy3y6bo-n4w081 job=job-push-path-verify"
)


def make_job():
    inv = bridge.find_invention(LINEAGE, "TestParityDriftMonitor")
    return bridge.build_job(inv, LINEAGE["dream_id"],
                            "/opt/mem20/store/dreams/dream-20261202-174828-9c8ad6/lineage.json",
                            now_ms=NOW_MS)


class TestLineage(unittest.TestCase):
    def test_list_inventions(self):
        invs = bridge.list_inventions(LINEAGE)
        self.assertEqual([i["name"] for i in invs],
                         ["TestParityDriftMonitor", "ZeroCopyTestHarness"])

    def test_find_invention_case_insensitive(self):
        inv = bridge.find_invention(LINEAGE, "testparitydriftmonitor")
        self.assertEqual(inv["name"], "TestParityDriftMonitor")

    def test_find_invention_missing(self):
        with self.assertRaises(ValueError):
            bridge.find_invention(LINEAGE, "NoSuchInvention")

    def test_slugify_and_job_id(self):
        self.assertEqual(bridge.slugify("TestParityDriftMonitor"),
                         "testparitydriftmonitor")
        self.assertEqual(
            bridge.job_id_for("TestParityDriftMonitor"),
            "job-dreamwork-testparitydriftmonitor")
        failure = {"failed_invention": "TestParityDriftMonitor"}
        self.assertEqual(
            bridge.job_id_for("TestParityDriftMonitor", failure),
            "job-dreamwork-fix-testparitydriftmonitor")


class TestFailureContext(unittest.TestCase):
    def test_cli_context_wins(self):
        entry = {"name": "X", "description": "d",
                 "entry": {"failure": {"failed_invention": "Old",
                                       "error": "old error"}}}
        cli = {"failed_invention": "New", "failed_stage": "deploy",
               "error": "new error"}
        ctx = bridge.extract_failure_context(LINEAGE, entry, cli)
        self.assertEqual(ctx["failed_invention"], "New")
        self.assertEqual(ctx["failed_stage"], "deploy")

    def test_entry_failure_dict(self):
        entry = {"name": "X", "description": "d", "entry": {
            "failure": {"failed_invention": "Old",
                        "failed_stage": "live-check",
                        "error": "health 500",
                        "behaviour": "health endpoint 500 after restart"}}}
        ctx = bridge.extract_failure_context(LINEAGE, entry, None)
        self.assertEqual(ctx["failed_invention"], "Old")
        self.assertEqual(ctx["failed_stage"], "live-check")
        self.assertEqual(ctx["behaviour"],
                         "health endpoint 500 after restart")

    def test_lineage_problem_block(self):
        lineage = dict(LINEAGE)
        lineage["problem"] = {"failed_invention": "Old",
                              "failed_stage": "implement",
                              "error": "premise wrong"}
        entry = {"name": "X", "description": "d", "entry": {}}
        ctx = bridge.extract_failure_context(lineage, entry, None)
        self.assertEqual(ctx["failed_invention"], "Old")

    def test_no_context_is_none(self):
        entry = {"name": "X", "description": "d", "entry": {}}
        self.assertIsNone(bridge.extract_failure_context(LINEAGE, entry, None))

    def test_failure_context_from_record(self):
        record = {
            "kind": "deploy-failure",
            "record_id": "fail-job-x-290141d1e176",
            "invention_id": "TestParityDriftMonitor",
            "dream_id": "dream-20261202-174828-9c8ad6",
            "stage": "live-check",
            "error": "GET /health -> HTTP 500",
            "behaviour": "mcp-server restarted but health 500",
            "job_id": "job-dreamwork-testparitydriftmonitor",
        }
        ctx = bridge.failure_context_from_record(record)
        self.assertEqual(ctx["failed_invention"], "TestParityDriftMonitor")
        self.assertEqual(ctx["failed_stage"], "live-check")
        self.assertEqual(ctx["source_job_id"],
                         "job-dreamwork-testparitydriftmonitor")
        self.assertEqual(ctx["source_record_id"], "fail-job-x-290141d1e176")


class TestBuildJob(unittest.TestCase):
    def test_canonical_five_stage_chain(self):
        job = make_job()
        self.assertEqual(job["id"], "job-dreamwork-testparitydriftmonitor")
        self.assertEqual(job["name"], "Build TestParityDriftMonitor")
        self.assertEqual(job["channelId"], "conv-build-room")
        self.assertIsNone(job["managerAgentId"])
        self.assertEqual(job["workdir"], "/opt/mem20")
        self.assertEqual(job["schedule"], {"kind": "interval",
                                           "everyMs": 60000})
        self.assertEqual(job["status"], "active")
        self.assertEqual(job["currentStageIndex"], 0)
        self.assertEqual(job["runs"], [])
        self.assertEqual(job["cyclesCompleted"], 0)
        self.assertIsNone(job["lastResetAt"])
        self.assertEqual(job["createdAt"], NOW_MS)
        self.assertEqual(job["updatedAt"], NOW_MS)
        self.assertEqual(
            job["allowedCommands"],
            [["sudo", "/opt/teamz-runner/push-mem20.py"]])
        stages = [(s["stage"], s["agentId"], s["contextStages"],
                   s["humanInput"]) for s in job["stages"]]
        self.assertEqual(stages, [
            ("design", "agent-backend-architect", [], False),
            ("build", "agent-test-automation-engineer", ["design"], False),
            ("implement", "agent-minimal-change-engineer",
             ["design", "build"], False),
            ("upgrade", "agent-atlas", ["design", "implement"], True),
            ("document", "agent-technical-writer",
             ["design", "implement", "upgrade"], False),
        ])
        upgrade = job["stages"][3]
        self.assertEqual(upgrade["flags"], {"requiresReview": True})
        self.assertEqual(upgrade["command"],
                         {"argv": ["sudo", "/opt/teamz-runner/push-mem20.py"]})
        # Invention text + provenance survive in the description.
        self.assertIn("TestParityDriftMonitor", job["description"])
        self.assertIn("float precision", job["description"])
        self.assertIn("- Dream: dream-20261202-174828-9c8ad6",
                      job["description"])
        self.assertIn("agent-orchestrator", job["description"])

    def test_problem_dream_marker_in_prompts(self):
        job = make_job()
        by_stage = {s["stage"]: s["prompt"] for s in job["stages"]}
        for stage in ("design", "build", "implement"):
            self.assertIn("PROBLEM-DREAM:", by_stage[stage])
            self.assertIn("suspectedCause", by_stage[stage])
        self.assertIn("PROBLEM-DREAM", by_stage["document"])

    def test_decision_routing_to_reviewer(self):
        job = make_job()
        by_stage = {s["stage"]: s["prompt"] for s in job["stages"]}
        # Every working stage routes decision points to the Reviewer.
        for stage in ("design", "build", "implement"):
            self.assertIn("Decisions for the Reviewer", by_stage[stage])
            self.assertIn("resolved internally", by_stage[stage])
            self.assertIn("no dreamz-related decision ever waits",
                          by_stage[stage])
        # The document stage reports what still awaits the Reviewer.
        self.assertIn("awaiting the Reviewer", by_stage["document"])
        self.assertIn("decisions for the Reviewer",
                      job["stages"][4]["expectedOutput"])
        # No stage prompt names Jesse at all: no dreamz decision can
        # be surfaced to him from a prompt. ("Jesse's rule" appears
        # only in code docstrings/comments as attribution, never in
        # a prompt — and the job description states the rule without
        # the name.) The word "digest" appears only inside the
        # prohibition itself ("never leave it as an open question
        # for a digest") — the prompt must carry that prohibition,
        # not merely avoid the word.
        for stage, prompt in by_stage.items():
            self.assertNotIn("Jesse", prompt, msg=stage)
            if stage in ("design", "build", "implement"):
                self.assertIn("never leave it as an open question "
                              "for a digest", prompt, msg=stage)
        # The routing rule is part of the job record itself. (Scoped
        # to the bridge-generated criteria block: the invention text
        # itself is verbatim from the dream and out of the bridge's
        # control, so it is not part of this assertion.)
        criteria = job["description"].split(
            "Acceptance criteria:")[1].split("Scope note:")[0]
        self.assertIn("resolved inside the loop", criteria)
        self.assertNotIn("Jesse", criteria)

    def test_fix_job_carries_failure_context(self):
        inv = bridge.find_invention(LINEAGE, "ZeroCopyTestHarness")
        failure = {
            "failed_invention": "TestParityDriftMonitor",
            "failed_stage": "live-check",
            "error": "GET /health -> HTTP 500",
            "behaviour": "mcp-server restarted but health 500",
            "source_job_id": "job-dreamwork-testparitydriftmonitor",
            "source_record_id": "fail-job-dreamwork-testparitydriftmonitor-290141d1e176",
            "problem_dream_id": "dream-20261202-999999-bbbbbb",
            "problem_dream_seed": "Problem dream: TestParityDriftMonitor ...",
        }
        job = bridge.build_job(inv, "dream-20261202-999999-aaaaaa",
                               "/tmp/lineage.json", failure, now_ms=NOW_MS)
        self.assertEqual(job["id"], "job-dreamwork-fix-zerocopytestharness")
        self.assertIn("- Fix for failed invention: TestParityDriftMonitor",
                      job["description"])
        self.assertIn("- Failed at stage: live-check", job["description"])
        self.assertIn("- failedJobId: job-dreamwork-testparitydriftmonitor",
                      job["description"])
        self.assertIn("- Problem dream: dream-20261202-999999-bbbbbb",
                      job["description"])
        self.assertIn("Problem dream: TestParityDriftMonitor",
                      job["description"])
        self.assertIn("Do NOT blind-troubleshoot the old approach",
                      job["stages"][2]["prompt"])
        bridge.validate_job(job, AGENTS)

    def test_validate_job_rejects_bad_shapes(self):
        good = make_job()
        bridge.validate_job(good, AGENTS)

        bad = copy.deepcopy(good)
        bad["stages"] = list(reversed(bad["stages"]))
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["stages"][2]["agentId"] = "agent-does-not-exist"
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["stages"][3]["command"] = {"argv": ["sudo", "rm", "-rf", "/"]}
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["schedule"] = {"kind": "manual"}
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["stages"][3]["humanInput"] = False
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["id"] = "not a job id"
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)

        bad = copy.deepcopy(good)
        bad["stages"][4]["contextStages"] = ["document"]
        with self.assertRaises(ValueError):
            bridge.validate_job(bad, AGENTS)


class TestDeployParsing(unittest.TestCase):
    def test_parse_push_output(self):
        self.assertEqual(
            deploy.parse_push_output(PUSHED_OUTPUT),
            {"sha": "290141d1e176fa3bab23603cc03950723536e46b",
             "file": "docs/series/cartoon/index.html", "kind": "pushed"})
        self.assertEqual(
            deploy.parse_push_output(
                "ALREADY-PUSHED: 290141d1e176fa3bab23603cc03950723536e46b "
                "docs/series/cartoon/index.html (job job-push-path-verify, "
                "approval appr-mwy3y6bo-n4w081)"),
            {"sha": "290141d1e176fa3bab23603cc03950723536e46b",
             "file": "docs/series/cartoon/index.html",
             "kind": "already-pushed"})
        self.assertIsNone(deploy.parse_push_output("NOTHING-TO-PUSH"))
        self.assertIsNone(deploy.parse_push_output(""))

    def test_check_sha_on_main(self):
        def ahead(path):
            self.assertIn("/compare/", path)
            return {"status": "ahead", "ahead_by": 5}
        ok, detail = deploy.check_sha_on_main(
            "290141d1e176fa3bab23603cc03950723536e46b", ahead)
        self.assertTrue(ok)
        self.assertIn("ancestor", detail)
        self.assertIn("5 commit", detail)

        def identical(path):
            return {"status": "identical", "ahead_by": 0}
        ok, _ = deploy.check_sha_on_main("a" * 40, identical)
        self.assertTrue(ok)

        def diverged(path):
            return {"status": "diverged", "ahead_by": 3, "behind_by": 2}
        ok, detail = deploy.check_sha_on_main("b" * 40, diverged)
        self.assertFalse(ok)
        self.assertIn("NOT in origin/main", detail)

        def broken(path):
            raise ValueError("boom")
        with self.assertRaises(RuntimeError):
            deploy.check_sha_on_main("c" * 40, broken)

    def test_service_for_path(self):
        self.assertEqual(deploy.service_for_path("mcp/mcp_server.py")[0],
                         "mcp-server.service")
        self.assertEqual(deploy.service_for_path("docs/foo.md")[2][0],
                         "no-restart")
        self.assertEqual(
            deploy.service_for_path("some/new/module.py")[2][0],
            "needs-service-decision")
        # An unmapped path's restart decision belongs to the Reviewer,
        # never to a generic human (decision-routing rule).
        self.assertIn("Reviewer",
                      deploy.service_for_path("some/new/module.py")[2][1])
        self.assertNotIn("human",
                         deploy.service_for_path("some/new/module.py")[2][1])

    def test_find_pushed_sha_via_api_fake_fetcher(self):
        def fetcher(path):
            self.assertIn("/commits?", path)
            return [
                {"sha": "aaaabbbbccccdddd" * 2 + "aaaa",
                 "commit": {"message": "unrelated change"}},
                {"sha": "290141d1e176fa3bab23603cc03950723536e46b",
                 "commit": {"message": "docs(cartoon): Episode 1\n\n"
                            "Pushed via the Teamz governed push path "
                            "(Reviewer approval appr-1, job "
                            "job-push-path-verify)."}},
            ]
        self.assertEqual(
            deploy.find_pushed_sha_via_api("job-push-path-verify", fetcher),
            "290141d1e176fa3bab23603cc03950723536e46b")
        self.assertIsNone(
            deploy.find_pushed_sha_via_api("job-nope", fetcher))


class TestDeployCandidates(unittest.TestCase):
    def _state_with_push(self):
        return {
            "agents": [{"id": a} for a in sorted(AGENTS)],
            "jobs": [{
                "id": "job-push-path-verify",
                "name": "Push-path verification",
                "description": "Build the dream invention X.",
                "stages": [],
                "runs": [{
                    "id": "run-1", "jobId": "job-push-path-verify",
                    "stage": "upgrade", "agentId": "agent-atlas",
                    "status": "ok", "output": PUSHED_OUTPUT,
                    "approvalId": "appr-mwy3y6bo-n4w081",
                }],
            }],
            "approvals": [{
                "id": "appr-mwy3y6bo-n4w081",
                "jobId": "job-push-path-verify", "stage": "upgrade",
                "status": "approved", "decidedBy": "reviewer",
                "consumedAt": 1795734103460,
            }],
        }

    def test_find_candidates_run_based(self):
        candidates, warnings = deploy.find_candidates(
            self._state_with_push())
        self.assertEqual(warnings, [])
        self.assertEqual(len(candidates), 1)
        cand = candidates[0]
        self.assertEqual(cand["sha"],
                         "290141d1e176fa3bab23603cc03950723536e46b")
        self.assertEqual(cand["file"], "docs/series/cartoon/index.html")
        self.assertFalse(cand["recovered"])

    def test_find_candidates_recovery_path(self):
        state = self._state_with_push()
        state["jobs"][0]["runs"] = []  # auto-reset wiped the run evidence
        fake_patch = {"jobId": "job-push-path-verify",
                      "file": "docs/series/cartoon/index.html",
                      "newText": "Episode 1 is in production"}
        fake_commits = [{
            "sha": "290141d1e176fa3bab23603cc03950723536e46b",
            "commit": {"message": "x (job job-push-path-verify)."}}]
        with mock.patch.object(
                deploy, "applied_patches_for_job",
                return_value=[fake_patch]), mock.patch.object(
                deploy, "find_pushed_sha_via_api",
                return_value="290141d1e176fa3bab23603cc03950723536e46b"):
            candidates, warnings = deploy.find_candidates(state)
        self.assertEqual(warnings, [])
        self.assertEqual(len(candidates), 1)
        self.assertTrue(candidates[0]["recovered"])
        self.assertEqual(candidates[0]["kind"], "recovered")

    def test_find_candidates_ignores_unconsumed(self):
        state = self._state_with_push()
        state["approvals"][0]["consumedAt"] = None
        candidates, _ = deploy.find_candidates(state)
        self.assertEqual(candidates, [])


class TestProcessCandidate(unittest.TestCase):
    def _candidate(self):
        return {
            "job": {"id": "job-push-path-verify",
                    "name": "Push-path verification"},
            "approval": {"id": "appr-mwy3y6bo-n4w081"},
            "sha": "290141d1e176fa3bab23603cc03950723536e46b",
            "file": "docs/series/cartoon/index.html",
            "kind": "pushed",
            "dream_id": None,
            "invention": None,
            "recovered": False,
        }

    def test_deployed_docs_no_restart(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(
                    deploy, "check_sha_on_main",
                    return_value=(True, "Verified: ancestor")), \
                mock.patch.object(
                    deploy, "applied_patch_for",
                    return_value={"newText": "Episode 1 is in production"}), \
                mock.patch.object(
                    deploy, "verify_checkout",
                    return_value=("landed", "md5", "file contains the text")):
            outcome, record, _ = deploy.process_candidate(
                self._candidate(), tmp, tmp, dry_run=True)
        self.assertEqual(outcome, "deployed")
        self.assertEqual(record["sha"],
                         "290141d1e176fa3bab23603cc03950723536e46b")
        self.assertTrue(any("No service restart needed" in line
                            for line in record["evidence"]))

    def test_superseded_is_deployed_not_failed(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(
                    deploy, "check_sha_on_main",
                    return_value=(True, "Verified: ancestor")), \
                mock.patch.object(
                    deploy, "applied_patch_for",
                    return_value={"newText": "Episode 1 is in production",
                                  "oldText": "no episode has been produced"}), \
                mock.patch.object(
                    deploy, "verify_checkout",
                    return_value=("superseded", "md5",
                                  "push landed, later edit replaced it")):
            outcome, record, _ = deploy.process_candidate(
                self._candidate(), tmp, tmp, dry_run=True)
        self.assertEqual(outcome, "deployed")
        self.assertTrue(record["title"].startswith("SUPERSEDED:"))

    def test_skip_on_transient_verify_failure(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(
                    deploy, "check_sha_on_main",
                    side_effect=RuntimeError(
                        "GitHub API compare lookup failed: boom")), \
                mock.patch.object(
                    deploy, "applied_patch_for",
                    return_value={"newText": "Episode 1 is in production"}), \
                mock.patch.object(
                    deploy, "verify_checkout",
                    return_value=("landed", "md5", "file contains the text")):
            outcome, record, extra = deploy.process_candidate(
                self._candidate(), tmp, tmp, dry_run=True)
        self.assertEqual(outcome, "skip")
        self.assertIsNone(record)
        self.assertIn("boom", extra)

    def test_failed_when_sha_not_on_main(self):
        with tempfile.TemporaryDirectory() as tmp, \
                mock.patch.object(
                    deploy, "check_sha_on_main",
                    return_value=(False,
                                  "pushed 290141d1e176 is NOT in "
                                  "origin/main")), \
                mock.patch.object(
                    deploy, "applied_patch_for",
                    return_value={"newText": "Episode 1 is in production"}), \
                mock.patch.object(
                    deploy, "verify_checkout",
                    return_value=("landed", "md5", "file contains the text")):
            outcome, record, _ = deploy.process_candidate(
                self._candidate(), tmp, tmp, dry_run=True)
        self.assertEqual(outcome, "failed")
        self.assertEqual(record["stage"], "verify-remote")
        self.assertEqual(record["next_action"], "problem-dream")


class TestRecords(unittest.TestCase):
    def _candidate(self):
        return {
            "job": {"id": "job-dreamwork-testparitydriftmonitor",
                    "name": "Build TestParityDriftMonitor"},
            "approval": {"id": "appr-1"},
            "sha": "290141d1e176fa3bab23603cc03950723536e46b",
            "file": "mcp/mcp_server.py",
            "kind": "pushed",
            "dream_id": "dream-20261202-174828-9c8ad6",
            "invention": "TestParityDriftMonitor",
            "recovered": False,
        }

    def test_deploy_record_matches_driver_schema(self):
        record = deploy.build_deploy_record(
            self._candidate(), ["evidence line"])
        # Exact DeployRecord fields the loop driver parses (loop-records).
        for field in ("record_id", "invention_id", "dream_id", "title",
                      "sha", "repo", "branch", "live_url", "evidence",
                      "landed_at"):
            self.assertIn(field, record)
        # Optional fields (loop-records.ts): always written explicitly.
        for field in ("live_marker", "fixes_problem_dream_id",
                      "parent_record_id", "job_id"):
            self.assertIn(field, record)
        self.assertEqual(record["repo"], "bythewayz66-glitch/mem20")
        self.assertEqual(record["branch"], "main")
        self.assertEqual(record["invention_id"], "TestParityDriftMonitor")
        self.assertEqual(record["job_id"],
                         "job-dreamwork-testparitydriftmonitor")

    def test_failure_record_schema_and_seed_cap(self):
        long_evidence = ["x" * 3000, "y" * 3000]
        record = deploy.build_failure_record(
            self._candidate(), "live-check",
            "GET /health -> HTTP 500",
            "mcp-server restarted but health 500", long_evidence,
            service="mcp-server.service")
        self.assertEqual(record["kind"], "deploy-failure")
        self.assertEqual(record["next_action"], "problem-dream")
        self.assertEqual(record["stage"], "live-check")
        self.assertEqual(record["service"], "mcp-server.service")
        seed = record["problem_dream_seed"]
        self.assertLessEqual(len(seed), 4000)
        self.assertIn("TestParityDriftMonitor", seed)
        self.assertIn("HTTP 500", seed)
        self.assertIn("live-check", seed)

    def test_already_recorded_dedupe(self):
        with tempfile.TemporaryDirectory() as tmp:
            deploys = os.path.join(tmp, "deploys")
            failures = os.path.join(tmp, "failures")
            os.makedirs(deploys)
            record = deploy.build_deploy_record(
                self._candidate(), ["evidence"])
            deploy.write_record(deploys, record)
            found = deploy.already_recorded(
                record["record_id"], deploys, failures)
            self.assertTrue(found.endswith(".json"))
            self.assertIsNone(deploy.already_recorded(
                "deploy-something-else", deploys, failures))

    def test_verify_checkout_and_copy(self):
        with tempfile.TemporaryDirectory() as tmp:
            target = os.path.join(tmp, "docs", "f.html")
            os.makedirs(os.path.dirname(target))
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("Episode 1 is in production")
            status, md5, _ = deploy.verify_checkout(
                "docs/f.html", "Episode 1 is in production",
                "no episode has been produced yet", mem20_root=tmp)
            self.assertEqual(status, "landed")
            self.assertEqual(
                md5, hashlib.md5(b"Episode 1 is in production").hexdigest())
            # Pushed text gone but old text gone too: superseded, not broken.
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("Episode 1 is live")
            status, _, detail = deploy.verify_checkout(
                "docs/f.html", "Episode 1 is in production",
                "no episode has been produced yet", mem20_root=tmp)
            self.assertEqual(status, "superseded")
            self.assertIn("superseded", detail)
            # Pushed text gone and old text still there: never landed.
            with open(target, "w", encoding="utf-8") as fh:
                fh.write("no episode has been produced yet")
            status, _, _ = deploy.verify_checkout(
                "docs/f.html", "Episode 1 is in production",
                "no episode has been produced yet", mem20_root=tmp)
            self.assertEqual(status, "missing")
            src = os.path.join(tmp, "src.txt")
            dst = os.path.join(tmp, "sub", "dst.txt")
            with open(src, "w", encoding="utf-8") as fh:
                fh.write("hello")
            md5_after, _ = deploy.copy_file_verified(src, dst)
            self.assertEqual(md5_after,
                             hashlib.md5(b"hello").hexdigest())


if __name__ == "__main__":
    unittest.main()

# Dreamworks — the team that builds dream inventions into real works

Defined Dec 2, 2026. The job contract (record shape, stages, pickup, failure handling) is
`~/workspace/your_files/dreamworks-team-job-spec.md` — this file is the team definition:
who the team is, where it works, and how jobs reach it. The runner never reads this file;
it only reads `/var/lib/teamz-runner/state.json`.

## There is no "team" object in Teamz

No `Team` type exists (`src/types.ts`), no `teams` key exists in `RunnerState`
(`scripts/runner-lib.ts`), and `loadRunnerState` strips unknown top-level state keys — so
a team cannot be stored in `state.json`. The Orchestrator and Reviewer are agents in the
roster, not modules (there is no `src/lib/orchestrator.ts` / `src/lib/reviewer.ts`).
A team in Teamz is therefore **a named set of agents + the room they work in + the jobs
that name them per stage**. That is what Dreamworks is.

## Members (verified live in state.json, Dec 2, 2026)

Room: the Build Room, `conv-build-room` — the only channel the runner knows (all 163 live
jobs, all 250 channel messages). No separate channel: a new channel id would hide the
team's work from the Orchestrator, the Reviewer flows, and the tab.

| Role | Agent id | Stage |
|---|---|---|
| Designer | `agent-backend-architect` | `design` |
| Tester (test-first) | `agent-test-automation-engineer` | `build` |
| Implementer | `agent-minimal-change-engineer` | `implement` |
| Pusher | `agent-atlas` | `upgrade` (command stage: `sudo /opt/teamz-runner/push-mem20.py`, gated `requiresReview`) |
| Documenter | `agent-technical-writer` | `document` |

Oversight: `agent-orchestrator` (triage / @mention assignment), `agent-reviewer` (sole
decider on gated stages), `agent-triage` (denial rework), `agent-qa-tester` (alternate
tester, via Orchestrator @mention — the lifecycle has no second test stage).

No new agents were created: the roles already exist in the live 107-agent fleet with the
right skills and permissions (`repo_read`, `room_read`, `stage_patch`; implementer/tester/
designer also `shell`). Duplicating them would add DeepInfra load for no capability.
`managerAgentId` stays `null` on dreamworks jobs (it is null on all 163 live jobs);
assignment is per-stage `agentId`. Canonical chain:
`design → build → implement → upgrade → document`
(minimal fallback: `implement → upgrade → document`, the dominant live pattern).

## How jobs reach the team

The invention→job bridge writes a `ProductJob` into `state.json` (stop runner, back state
up, restart, verify) whose stages name the members above by exact id. The runner picks
it up on its next tick (`isJobDue` → gate check → dispatch; 1 slot normally, 2 under
backlog). There is no team inbox or queue. Order: team first, job second.

## When an invention doesn't work — back to dreamz (Jesse, Dec 2, 2026)

Do NOT blind-troubleshoot a failed invention. Normal in-task debugging inside a stage is
fine; when the invention as a whole doesn't work or its acceptance fails, the team reports
the failure with evidence and stops: the stage output starts with
`PROBLEM-DREAM: <inventionId>` followed by the failure-report JSON (see the job spec §5.4:
invention, what failed, verbatim error/behaviour, evidence, what was already tried,
hypothesis labelled as hypothesis). The loop driver sets the job `status: "failed"` in
state (terminal — nothing in the runner ever sets `failed`, and a failed job never resumes)
and files the report as a problem-dream seed for dreamz. The fix returns as a **new**
invention → **new** job. This is distinct from the runner's own paths: stage retry (same
stage, next tick, uncapped — transient failures only), Reviewer denial → triage rework
(different agent, corrected assignment — assumes the invention is good), and transient
park (Reviewer unreachable). The problem-dream path assumes the invention is what needs
rethinking, so triage rework explicitly does not apply to it.

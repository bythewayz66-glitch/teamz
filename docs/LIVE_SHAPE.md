# Agent home against the live runner shape

What the 2026-11-28 live `/runner-state` showed (106 agents, 163 jobs) and what the home does about it.

- 161 of 163 jobs are **interval** jobs, not cron. `lastRunAt` is the tick the schedule last fired on, not proof of a run (91 active jobs have it set and no run on record).
- **Never-run** (no run on record): the trigger shows "waiting to run (never run)" and **no next-run time**.
- **Overdue** (`lastRunAt + interval` already past): "overdue by N hours". Again no invented next-run time. Warmth says "no next run time is known".
- **Run record** now also counts interval-job dispatches (ok / failed; in-flight ones are not counted) from the newest 10 runs the runner keeps per job. No "skipped" is estimated for interval jobs, since the runner's dispatch spacing gates them. The model also carries `neverRun` (interval jobs with no run on record); the home page does not render it yet, the per-trigger "never run" label already does.
- Fixture: `src/lib/__fixtures__/runner-live-2026-11-28.json` is a sanitised, compact copy of that dump (no prompts, descriptions, job names or run text; times are minutes before the capture; statuses o/f/d; see the comment in `src/lib/liveShape.test.ts` for the encoding). The test expands it and checks the behaviour above, including a hand count for one agent.

## Role field (endpoint)

`roleLine()` lives in `scripts/agent-endpoint/role-line.mjs`. The endpoint picks fields in `readRunnerState()`, so `role` is not sent until the wiring in `docs/patches/endpoint-role.patch` is applied to `agent.mjs` (one import, one line) and the endpoint is redeployed on jnet1. `git apply docs/patches/endpoint-role.patch` applies cleanly to main as of this PR and the result passes `node --check`; redeploy is the Reviewer's decision. It is a patch file rather than an edit to `agent.mjs` only because that file is 140 KB.

# Opportunity hounds (Dec 17, 2026)

Eight Teamz agents hunt CODE opportunities (improvements, upgrades, new
features) in Jesse's estate — no external gigs. Each files at most 3
qualified finds as need JSON in `/opt/mem20/store/loop/needs/opp-*.json`
with `source: "opportunity-hound:<agent-id>"`, or files nothing and
reports none qualified. mem20muse harmony tick imports the newest need
files into the fleetz room (`scan_teamz_needs`), Dreamz dreams them,
fleetz builds, Jesse gates spending/public/secrets.

| Cron (every 2h) | Agent | Lane |
|---|---|---|
| `:00` | Backend Architect | API surfaces & integration points |
| `:00` | Minimal Change Engineer | reusable patterns & refactors |
| `:15` | Bug Analysis Agent | dead code & defect patterns |
| `:15` | Technical Writer | docs & API-surface gaps |
| `:30` | QA Tester | test gaps |
| `:30` | Atlas | cross-project borrowable designs |
| `:45` | Test Automation Engineer | performance wins |
| `:45` | Growth Supervisor | missing features |

Cron definitions live in the runner state
(`/var/lib/teamz-runner/state.json`, `cron-hound-*`); charters live in
each agent's system prompt (roster: `runner-agents.json`; Test
Automation Engineer and Growth Supervisor are state-only agents).
Cron targets are numbered steps (dedupe grep → one lane candidate
grep → verify one file → file via the exact python3 template →
report) because at a 25-call budget the model ls-explores and never
files. Hunt dispatches get stated 10 / enforced 14 iterations
(`resolveIterationBudgets`).

## Provider layout (Jesse, Dec 17 00:01 MST)

Teamz (16 agents): NVIDIA NIM `nvidia/nemotron-3.5-lightning-30b-a3b`
primary, Pollinations fallback. DeepInfra is fleetz-only (6 slots,
Pollinations fallback) — do not move it back to Teamz.

Measured Dec 17: NVIDIA 429s hunt-sized calls after 3–7 calls at any
2–12.5s gap (bursty wall, shared by all Teamz through the agent
endpoint's serial per-provider queue). The endpoint therefore paces
NVIDIA at 12s and retries 429/5xx on the primary with 15/30/60s
backoff before falling over. The keyed Pollinations account had no
balance on Dec 17 (402, needs ~$0.0159): a balance 402 opens a 6h
circuit breaker so the primary error surfaces honestly instead of a
402 kill. Topping up Pollinations is Jesse's spending call.

Rate-limit events dedupe per agent+prompt for 30 minutes: before
that, every failed hunt recorded a fresh event, the runner rescue
resent it, and the fleet did 77 dispatches in one hour against the
rate wall.

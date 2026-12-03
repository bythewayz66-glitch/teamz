# Meeting attendance for senior Teamz agents

## The honest definition

**Async attendance, not a live join.** A senior agent "attends" a
meeting when it (1) receives the invite before the meeting and
returns what Jesse should get out of it, the questions to raise, and
the risks to watch — and (2) after the meeting, turns a real record
of what was said into decisions, owned actions, and open questions.
The agent is never in the live call and must never claim it was.
The brief prompt says so in its first line:
"ASYNC ATTENDANCE, NOT A LIVE JOIN."

## Why there is no live join

Checked Dec 2, 2026 — there is no path for an agent to hear or
speak in a live meeting, anywhere in the code:

- An agent's only input is a text prompt POSTed to its endpointUrl
  (`POST /chat` on jnet1's teamz-agent, port 8897); its only output
  is a text reply. No audio, no video, no Meet bot, no transcript
  reader exists in the Teamz code or in any connector.
- The 102-tool registry (`src/lib/tools.ts`) has no calendar, Meet,
  transcript, or recording tool.
- The runner on jnet1 holds no Google credentials. The connected
  Google Calendar lives on the Muse VM (`hatch_gws_cli`), not on
  jnet1 — so the calendar side of this capability runs on the Muse
  VM and only the dispatch runs on jnet1.
- A live presence would need a Meet bot + a media pipeline + a bot
  identity Jesse approves. That is a new build and a Jesse decision,
  not something this capability can quietly add. See "Gaps" below.

## Who counts as senior (pinned Dec 2, 2026)

Runner agents carry **no role or seniority field** — live state
keys are endpointUrl, id, memoryMethod, model, name, permissions,
provider, skills, systemPrompt. Rank is derived, in
`src/lib/seniorAgents.ts`:

| Agent | Why senior |
|---|---|
| `agent-orchestrator` | Loop role: the Orchestrator, hardcoded id in `scripts/runner-lib.ts` |
| `agent-reviewer` | Loop role: the Reviewer, sole approver of every gated stage (`src/lib/governance.ts`) |
| `agent-senior-project-manager` | Only live agent with a senior name prefix (`seniorityOf` = senior) |
| `agent-triage` | Triage gate: triage 5, orchestration 4 |
| `agent-keymaster` | Holds `reassign_agent` + `add_provider` — held by nobody else except the Orchestrator |
| `agent-ceo-assistant` | project-mgmt 5, orchestration 4, stage_patch + shell |
| `agent-zcorps-orchestrator` | Orchestrator for the Z Corps line; DREAM_ENROLLABLE |

7 of 107 live agents (state `/var/lib/teamz-runner/state.json`,
163 jobs, Dec 2, 2026). No live Lead or Principal exists
(`seniorityOf` over all 107 names finds one senior and nothing
higher). `stage_patch` + `shell` is held by 49 of 107, so it is
deliberately **not** a seniority signal on its own.

The default attending agent is the Senior Project Manager — the
only seniority-derived senior, with no runner-side dispatch gate.
The Orchestrator and Reviewer are never the silent default: the
Orchestrator's runner dispatches pass through the prompt-optimizer
→ Reviewer gate, and a direct brief bypasses it, so sending them a
brief must be an explicit per-meeting choice.

## How it works

```
Google Calendar (Muse VM, hatch_gws_cli)
        │  events list, next N days
        ▼
scripts/meeting-watch.ts  (npm run build:meeting-watch)
  - qualifiesForAttendance: future + timed + (attendees OR Meet link)
  - config gate: ~/workspace/meeting-watch/config.json, enabled=false
  - brief prompt: src/lib/meetingAttendance.ts (buildBriefPrompt)
        │  scp job JSON + ssh run (keepalives on: the relay drops idle tunnels)
        ▼
/opt/teamz-meeting-watch/meeting-dispatch.mjs  (on jnet1)
  - roster from live /var/lib/teamz-runner/state.json (real systemPrompt,
    skills, permissions, provider — never a hand copy)
  - POST http://127.0.0.1:8897/chat from localhost, same wire format
    as the runner's buildAgentRequest (Build Room channel, directed)
  - reply back over SSH stdout
        │
        ▼
~/workspace/meeting-watch/reply-<kind>-<agent>-<ts>.md + log.jsonl
```

Delivery of a brief/debrief **to Jesse** is a separate, approved
step and is not done by the watcher. Today the reply sits in the
log; Jesse decides the channel (Slack #mem20updates webhook,
Build Room message, or the daily digest).

Debrief (`--transcript <file> --event-id <id>`) dispatches a real
transcript/notes to the attending senior agent, or to the Meeting
Notes Specialist (`agent-meeting-notes-specialist`) — the only
non-senior the watcher may dispatch to. A calendar event alone is
never treated as a record of what was said (per the
meeting-follow-up skill; Google Meet transcripts land in the
organizer's Drive, attached to the event).

## Proof (Dec 2, 2026)

- Dry run: `node dist/meeting-watch.mjs --days 3` — live roster
  107 agents, 0 events, watch-only, dispatched nothing.
- Test dispatch: `node dist/meeting-watch.mjs --test-dispatch` —
  one synthetic TEST brief to the Senior Project Manager. jnet1
  agent log: `reply ok agent=Senior Project Manager chars=2452
  iterations=1 tools=none tokens=4671 … ms=26657`. Reply saved at
  `~/workspace/meeting-watch/reply-test-dispatch-agent-senior-project-manager-1796262340663.md`.
  The agent correctly identified the event as a synthetic test and
  refused to treat it as real.
- First attempt (direct POST through the relay) reached the agent —
  jnet1 log shows `reply ok … chars=2073` in 34s — but the reply
  was lost in transit when the relay tunnel dropped; that is why
  the POST now runs on jnet1. Its content survived in the agent's
  team memory on jnet1, but the reply text itself is unrecoverable.
- **No real invite has flowed yet.** Jesse's connected calendar
  (`bythewayz66@gmail.com`, primary — his only calendar) held zero
  events in the 30 days before Dec 2, 2026 and zero in the 14 days
  after. The first real meeting is still to come.

## The dreamz rule (Jesse, Dec 2, 2026)

Jesse makes **no more decisions about the dreamz system**. Dreamz
decisions resolve internally — by the Reviewer or by system rules —
never by Jesse, and never in a meeting. Meetings are for Jesse to
hear and attend, not a decision channel for dreamz.

This design touches that rule in exactly one place, and it is
guarded there: the Orchestrator and the Reviewer sit in the
dreamz → teamz → reviewer loop, so a meeting brief to either of
them could otherwise surface a dreamz item as a question for Jesse.
It cannot do that now — every brief and debrief prompt carries
`DREAMZ_DECISION_RULE` (`src/lib/meetingAttendance.ts`): no dreamz
decision comes to Jesse as a question, a talking point, or an
action; a dreamz item needing a decision is routed to the Reviewer
in one line. The rule is in the prompt itself (not just this doc)
because the prompt is the only instruction the dispatched agent
receives. A meeting *about* dreamz is still fine — Jesse hearing
status is attendance; Jesse being asked to decide is not.

## Gaps — what it needs from Jesse

1. **Which meetings.** The watcher is gated off (`enabled=false`)
   until Jesse says which meetings a senior agent should attend
   (all with attendees? only ones with a Meet link? specific ones?).
   His calendar is currently empty — he may not put meetings on
   Google Calendar at all, in which case the trigger has to be
   something else (him naming a meeting, or another calendar).
2. **Which calendar / account.** Only `bythewayz66@gmail.com`
   (primary) is connected for Calendar. If meetings live on
   another account, it needs linking first.
3. **Delivery channel.** Where should the brief go before the
   meeting — Slack #mem20updates, the Build Room, or the daily
   digest? And how far ahead (default: next 3 days, briefed when
   found — no lead-time rule yet)?
4. **Live presence, if he wants it.** A bot actually sitting in a
   Meet call needs a Meet bot + media pipeline + bot identity.
   Nothing in this build does that, and it must not be described
   as if it did.
5. **The transcript source.** Debriefs need a real record. Meet
   transcripts live in the organizer's Drive — if Jesse is not the
   organizer he may not be able to open the host's recording.

## Files

- `src/lib/seniorAgents.ts` + test — the pinned high-rank set.
- `src/lib/meetingAttendance.ts` + test — qualify, brief, debrief,
  and the runner wire format. 21 tests, green.
- `scripts/meeting-watch.ts` — the watcher (Muse VM).
- `scripts/meeting-dispatch.mjs` + `scripts/meeting-dispatch.test.mjs`
  — the jnet1 dispatcher + stub test (no jnet1, no model).
- `package.json` — `build:meeting-watch` (esbuild, same pattern as
  the other script builds).

## Enabling it (after Jesse answers 1–3)

```sh
# ~/workspace/meeting-watch/config.json: set enabled=true,
# optionally map event ids to agents in agentsByEvent.
cd ~/workspace/teamz && npm run build:meeting-watch
node dist/meeting-watch.mjs --days 3 --dispatch
```

To leave it watching on a schedule, add a cron that runs the
watcher (dry-run by default is harmless; `--dispatch` only sends
for meetings the config enables). No cron is installed yet —
installing one that auto-dispatches before Jesse picks the
meetings would cross the line this capability drew for itself.

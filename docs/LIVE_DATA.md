# Live data \u2014 how the Teamz UI talks to the real system

The Teamz frontend used to boot from a hand-written seed (`src/data/mock.ts`):
four invented agents (Scout, Atlas, Pixel, Sage) and a scripted Build Room
conversation. The 24/7 runner was merged in *afterwards*, so the first paint
was always staged data and the screen only became real after a poll. That is
what "the frontend looks staged" meant.

It no longer has a seed. The workspace **is** the runner's state.

## Data flow

```
browser \u2500\u2500GET /teamz/api/runner-state\u2500\u2500\u25b6 serve_teamz.py \u2500\u2500\u25b6 127.0.0.1:8897/runner-state
        \u2500\u2500GET /teamz/api/health\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u25b6                \u2500\u2500\u25b6 127.0.0.1:8897/health
        \u2500\u2500GET /teamz/api/usage\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u25b6                \u2500\u2500\u25b6 127.0.0.1:8897/usage
        \u2500\u2500GET /teamz/api/dreams\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u25b6                \u2500\u2500\u25b6 127.0.0.1:8897/runner-state (derived)
```

`deploy/serve_teamz.py` proxies exactly those GET paths, same-origin.
Nothing else under `/teamz/api/*` is proxied, and **`/chat` is never proxied** \u2014
it dispatches agents (shell, files, GitHub) and this server is public.

Why the proxy matters: the browser used to fetch `https://<host>:8897/runner-state`
directly. The tunnel never exposes port 8897, so every poll failed and the UI
fell back to its demo seed. Same-origin proxying is the fix.

## What the UI builds from a snapshot

`src/lib/liveWorkspace.ts` \u2014 pure, no fetch, no React:

| Runner field | Becomes |
|---|---|
| `agents[]` | the whole roster (id, name, model, provider, endpoint, prompt, skills) |
| `channelMessages[]` | Build Room messages, oldest first, deduped by id |
| \u2014 | one conversation: the Build Room, holding every live agent |

Rules the module enforces:

- **No invented agents.** The roster is exactly `runner.agents`. An empty
  roster returns `null` \u2014 the UI shows the offline gate, not an empty app.
- **No invented prompts.** `systemPrompt` and `skills` come from the runner's
  own state (see "Contract gaps" below). An agent whose record has no prompt
  reports `''` and the settings drawer says so; it never shows a placeholder
  as if it were real.
- **Deterministic tint.** Emoji and accent come from a hash of the agent id,
  so an agent keeps its colour across reloads instead of flickering.
- **Loopback rewrite.** The runner reports `http://127.0.0.1:8897/chat`; that
  is unreachable from a browser on another device, so a loopback host is
  rewritten to the host the UI was loaded from. Any other host is untouched.

## Connection states

`useWorkspace()` exposes `live: { status, fetchedAt, error }`:

| status | meaning | UI |
|---|---|---|
| `connecting` | first poll has not answered | "Connecting to the live runner\u2026" |
| `live` | last poll succeeded | normal app; nav pill solid "runner live" |
| `offline` | last poll failed | offline gate with the error + endpoint + Retry |

The nav pill reads the same state, so it can never claim "live" while the
screen is showing an offline gate. A failed poll keeps the last good data on
screen, labelled with its age \u2014 it never silently reverts to demo data.

## Upgrade path for existing browsers

A browser that still holds the old demo cast in `localStorage` is detected by
`isSeedWorkspace()` (the seed's agent ids are the tell) and reset to empty, so
the next poll rebuilds it from the runner. `resetWorkspace()` does the same
thing deliberately: drop local state, re-read the runner.

## Contract gaps (backend work, not faked in the UI)

These are things the UI would show if the runner exposed them. They are
**not** invented client-side:

1. ~~**`GET /runner-state` does not include agent system prompts or skills.**~~
   **Fixed in the UI server.** `deploy/serve_teamz.py` reads the runner's own
   `state.json` (`TEAMZ_RUNNER_STATE`, default
   `/var/lib/teamz-runner/state.json`) and adds `systemPrompt` and `skills`
   to each `runner.agents` entry on the way through \u2014 the same file
   `scripts/build-runner-state.mjs` writes from the roster. It is additive
   only: a field the summary already carries is left alone, and a missing or
   unreadable state file leaves the body untouched (the drawer then shows an
   empty prompt, which is honest). The settings drawer shows the real
   instructions, and `mergeRunnerAgents()` keeps them in sync on every poll.
   The agent service itself is unchanged \u2014 it is a 337 KB file deployed
   separately, and this needed no change there.
2. **`GET /health` is not proxied by the currently deployed server** (it
   answers 404). The UI treats that as "health unavailable" and hides the
   block. To fix: deploy the updated `deploy/serve_teamz.py` (it already
   lists `/teamz/api/health` in `PROXY_ROUTES`).
3. **There is no public write path to the runner.** Approvals, job control
   and agent edits are read-only from the browser by design. A write API
   would need auth before it could be exposed.

## Dream reports (`GET /teamz/api/dreams`)

The Build Room shows the Dream schedules and their run records, read-only.

- **Source.** The agent service has no `/dreams` route, and adding one would
  create a second source of truth. Instead `serve_teamz.py` reads
  `/runner-state` and returns only the cron jobs whose id starts with
  `cron-dream-`, each with its `runs` (`ts`, `ok`, `detail`) newest first.
  The browser has the same derivation as a local-dev fallback
  (`fetchDreams()` in `src/api/runnerState.ts`).
- **Rendering.** `src/components/DreamReports.tsx` parses a run's `detail`
  as a report when it is one (`changed`, `summary`, `findings[]`,
  `proposals[]`) and shows the summary, findings and proposals. When the
  detail is not a complete report \u2014 the runner keeps only a 200-character
  excerpt, so a long report is usually truncated \u2014 the excerpt is shown as
  recorded. A failed run is labelled **failed** with its reason; it is never
  hidden and never dressed up as a report.
- **Read-only.** A Dream proposes changes; it never edits an agent, and
  nothing in this panel writes. `POST /teamz/api/dreams` answers 405 and
  `/teamz/api/chat` still answers 404.

## Verifying

```bash
npm run typecheck          # tsc --noEmit
npx vitest run src/lib/liveWorkspace.test.ts src/lib/dreamReports.test.ts
npm run build
python3 -m py_compile deploy/serve_teamz.py
```

Against the live runner (16 agents, 20 channel messages, 153 jobs at the
last check), the sidebar lists 16 agents, the pill reads "runner live", and
no demo wording appears anywhere. With the runner unreachable, the screen
shows "The live runner is unreachable" and a Retry button.

The proxy was verified against a stub runner on 127.0.0.1:8897: `/teamz/api/dreams`
returned only the `cron-dream-*` job with its two runs, `/teamz/api/health`
answered 200, `runner.agents` carried `systemPrompt` and `skills`, POST to
`/teamz/api/dreams` answered 405, and POST to `/teamz/api/chat` answered 404.

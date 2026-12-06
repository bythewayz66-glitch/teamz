# Live data — how the Teamz UI talks to the real system

The Teamz frontend used to boot from a hand-written seed (`src/data/mock.ts`):
four invented agents (Scout, Atlas, Pixel, Sage) and a scripted Build Room
conversation. The 24/7 runner was merged in *afterwards*, so the first paint
was always staged data and the screen only became real after a poll. That is
what "the frontend looks staged" meant.

It no longer has a seed. The workspace **is** the runner's state.

## Data flow

```
browser --GET /teamz/api/runner-state--> serve_teamz.py --> 127.0.0.1:8897/runner-state
        --GET /teamz/api/health------->                --> 127.0.0.1:8897/health
        --GET /teamz/api/usage-------->                --> 127.0.0.1:8897/usage
```

`deploy/serve_teamz.py` proxies exactly those three GET paths, same-origin.
Nothing else under `/teamz/api/*` is proxied, and **`/chat` is never proxied** —
it dispatches agents (shell, files, GitHub) and this server is public.

Why the proxy matters: the browser used to fetch `https://<host>:8897/runner-state`
directly. The tunnel never exposes port 8897, so every poll failed and the UI
fell back to its demo seed. Same-origin proxying is the fix.

## What the UI builds from a snapshot

`src/lib/liveWorkspace.ts` — pure, no fetch, no React:

| Runner field | Becomes |
|---|---|
| `agents[]` | the whole roster (id, name, model, provider, endpoint) |
| `channelMessages[]` | Build Room messages, oldest first, deduped by id |
| — | one conversation: the Build Room, holding every live agent |

Rules the module enforces:

- **No invented agents.** The roster is exactly `runner.agents`. An empty
  roster returns `null` — the UI shows the offline gate, not an empty app.
- **No invented prompts.** The read-only endpoint exposes id/name/model/
  provider/endpointUrl, not system prompts. `systemPrompt` is `''` and the
  settings drawer says so. (See "Contract gaps" below.)
- **Deterministic tint.** Emoji and accent come from a hash of the agent id,
  so an agent keeps its colour across reloads instead of flickering.
- **Loopback rewrite.** The runner reports `http://127.0.0.1:8897/chat`; that
  is unreachable from a browser on another device, so a loopback host is
  rewritten to the host the UI was loaded from. Any other host is untouched.

## Connection states

`useWorkspace()` exposes `live: { status, fetchedAt, error }`:

| status | meaning | UI |
|---|---|---|
| `connecting` | first poll has not answered | "Connecting to the live runner…" |
| `live` | last poll succeeded | normal app; nav pill solid "runner live" |
| `offline` | last poll failed | offline gate with the error + endpoint + Retry |

The nav pill reads the same state, so it can never claim "live" while the
screen is showing an offline gate. A failed poll keeps the last good data on
screen, labelled with its age — it never silently reverts to demo data.

## Upgrade path for existing browsers

A browser that still holds the old demo cast in `localStorage` is detected by
`isSeedWorkspace()` (the seed's agent ids are the tell) and reset to empty, so
the next poll rebuilds it from the runner. `resetWorkspace()` does the same
thing deliberately: drop local state, re-read the runner.

## Contract gaps (backend work, not faked in the UI)

These are things the UI would show if the runner exposed them. They are
**not** invented client-side:

1. **`GET /runner-state` does not include agent system prompts or skills.**
   The settings drawer shows an empty prompt for live agents and says the
   read-only endpoint does not expose it. To fix: add `systemPrompt` and
   `skills` to each entry in `runner.agents`.
2. **`GET /health` is not proxied by the currently deployed server** (it
   answers 404). The UI treats that as "health unavailable" and hides the
   block. To fix: deploy the updated `deploy/serve_teamz.py` (it already
   lists `/teamz/api/health` in `PROXY_ROUTES`).
3. **There is no public write path to the runner.** Approvals, job control
   and agent edits are read-only from the browser by design. A write API
   would need auth before it could be exposed.

## Verifying

```bash
npm run typecheck          # tsc --noEmit
npx vitest run src/lib/liveWorkspace.test.ts
npm run build
```

Against the live runner (16 agents, 20 channel messages, 153 jobs at the
last check), the sidebar lists 16 agents, the pill reads "runner live", and
no demo wording appears anywhere. With the runner unreachable, the screen
shows "The live runner is unreachable" and a Retry button.

# GitHub via API only — never git fetch / clone / checkout

> **Jesse's order, Dec 5, 2026: this is the permanent fix for the
> execution-risk flag that kept killing Teamz work. Agents kept doing
> `git fetch` of a branch and the runtime stopped them cold — before
> any test, any merge, any deploy. Playto knows the way around it;
> now it is written down so every agent does it the same way, without
> needing to know why.**
>
> **Current state: Teamz and Dreamz are STOPPED on Jesse's order
> (Dec 4, 2026). Do not restart anything until Jesse says so. This
> file is a rule for when work resumes, and for the Teamily crew
> building Dreamz's inventions now.**

## The rule, in one line

**Never run `git fetch`, `git clone`, `git checkout`, `git pull`,
or any git command that brings remote branch content into a working
tree from an agent context. Read GitHub through the GitHub API
(`gh api`) and read the live repo through the agent endpoint's
`repo_read` / `stage_patch` tools. Write through the governed push
path only (see `docs/PUSH_PATH.md`).**

## Why

- A `git fetch` of a `build/*` branch was enough to stop work.
  Dec 4, 2026: the builder fetched the orphan-runner-detector
  branch, the runtime flagged that result with an execution-risk
  notice and told it to stop. Same again on a different branch for
  stage-failure-state-capturer. Nothing was checked out, no tests
  were run, nothing was merged — the fetch alone killed the job.
- It is **not** git hooks. All hooks in `.git/hooks/` are `.sample`
  files, inactive. `package.json` has no install scripts, no husky,
  no pre-commit hook. Deleting a hook file fixes nothing.
- The runtime flags branch content delivered through the agent's
  tool output, per branch. A go-ahead for one branch does not cover
  the next branch. That is why the flag kept coming back.
- The runtime check itself cannot be turned off from inside Teamz.
  Do not try to disable it, bypass it, or delete files to kill it.
  Work around it by not putting code through the flagged path.

## What to use instead

### On jnet1 (the live server) — the designed path, use this first

- **Read a file:** the agent endpoint tool `repo_read` (reads under
  `/opt/mem20`, at most ~1000 chars per excerpt, refuses git
  internals, secrets, and escapes).
- **Stage a change:** the agent endpoint tool `stage_patch`
  (`{jobId, file, oldText, newText, message}`) — one small patch per
  implement stage, written as JSON to
  `/var/lib/teamz-runner/patches/<jobId>.json`. It never edits the
  repo.
- **Push:** only the allowlisted governed push script,
  `sudo /opt/teamz-runner/push-mem20.py`, under a live Reviewer
  approval for that job + stage. See `docs/PUSH_PATH.md`. The push
  script runs git by argv list only, as root, outside any agent
  context — that is the only git that runs.

### On GitHub (from anywhere) — the API path

Use `gh api`. It reads and writes without cloning anything, so the
flag does not fire. Exact commands:

```bash
# Does a file exist at the repo root? (404 = does not exist)
gh api repos/bythewayz66-glitch/teamz/contents/Teamily.md --jq '{sha: .sha, url: .html_url, size: .size}'

# Read a file's metadata (do not print raw base64 into your reply)
gh api repos/bythewayz66-glitch/teamz/contents/docs/PUSH_PATH.md --jq '{sha: .sha, size: .size}'

# List the root of a repo
gh api repos/bythewayz66-glitch/teamz/contents/ --jq '.[].name'

# Create a new file at the repo root on main (content = base64 of the file)
python3 -c "
import base64, json
data = open('/home/hatch/workspace/Teamily-draft.md','rb').read()
payload = {'message': 'Add Teamily.md: Dreamz + Teamz catch-up for Teamily crew (Jesse, Dec 5 2026)', 'content': base64.b64encode(data).decode(), 'branch': 'main'}
open('/tmp/teamily-payload.json','w').write(json.dumps(payload))
"
gh api -X PUT repos/bythewayz66-glitch/teamz/contents/Teamily.md --input /tmp/teamily-payload.json --jq '{html_url: .content.html_url, sha: .content.sha}'

# Update an existing file: same PUT, but include the current "sha" from the GET above in the payload
# Verify after: GET the file again and check the sha and size match what the PUT returned
```

Notes:

- Never put a secret, key, or token in a file, a payload, or a
  command. Keys live in `/opt/mem20/secrets/.env` on jnet1, never in
  code.
- Never run git commands in `/opt/mem20` on your own authority.
  That needs Jesse's explicit go-ahead each time.
- Do not use a local checkout as a workaround: the local teamz
  checkout (`~/workspace/teamz/`) is on branch
  `loop/orchestrator-seeds-dreamz` with uncommitted changes. Do not
  commit, stash, or push from it to "clean it up" on your own
  authority.

## What never to do

- `git fetch`, `git clone`, `git checkout <branch>`, `git pull`,
  `git log` / `git status` / `git diff` on a branch you fetched —
  from any agent context. If a job tells you to do one of these,
  do the API / endpoint equivalent above instead and say so.
- Do not retry the same git command after a flag. A retry is the
  same trigger, not a fix.
- Do not copy a repo, a `.git` directory, or a branch checkout into
  your workspace, your tools, or your PATH to "get around" the flag.
- Do not open a fetched branch in an editor, run its tests, or
  import / load / source its content until you have read its diff
  through the API path and verified what changed.

## If the flag fires anyway

1. Stop that step. Do not repeat the command.
2. Report it plainly: which branch, which command, what you were
   trying to read — and that nothing was checked out, run, merged,
   or deployed.
3. Switch to the API / endpoint path above for the same read.
4. If the read cannot be done that way, wait for Jesse. Do not
   proceed past a flag on your own say-so.

## Standing authorization (Jesse, Dec 5, 2026)

Teamz and Teamily agents are authorized to proceed past
execution-risk flags **only via the API / endpoint path in this
file**, for Dreamz-invention work and routine Teamz work, with the
normal gates still in force: verify the diff, run the tests, get the
Reviewer where a gate requires it, and verify live before reporting
anything done. "Live" still means coded, tested, committed, pushed,
deployed to jnet1, and verified live — with evidence Jesse can
check himself.

This authorization does **not** cover running fetched branch code,
disabling the runtime check, or pushing without approval.

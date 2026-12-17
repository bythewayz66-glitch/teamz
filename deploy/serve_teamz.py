#!/usr/bin/env python3
"""Serve the Teamz production build (dist/) on jnet1.

The Vite build uses base '/teamz/' (GitHub Pages), so the app and its
assets live under /teamz/*. This stdlib-only server maps /teamz/* onto
dist/ and redirects / to /teamz/. No Node needed on the server.

It also proxies the runner's READ-ONLY state to the browser, same-origin:
GET /teamz/api/runner-state, GET /teamz/api/usage and GET /teamz/api/health
forward to the teamz-agent service on 127.0.0.1:8897. That is the whole fix
for the public UI showing demo data: the browser used to fetch the runner at
https://<host>:8897, a port the tunnel never exposes, so every poll failed
and the UI fell back to its 36-agent demo seed. Same-origin proxying keeps
the UI current with the runner on every 60s poll. The UI no longer has a
demo seed at all - an unreachable runner shows an explicit offline state.

Only those three exact GET paths are proxied. /chat is NEVER proxied:
it dispatches agents (shell, files, GitHub), and this server is public,
so exposing it would let anyone on the internet drive Jesse's fleet.
Anything else under /teamz/api/* answers 404.

Binds 0.0.0.0:8895 by default. Logs go to stderr (journald via the
systemd unit teamz-ui.service).

Env overrides: TEAMZ_DIST (default /opt/teamz-ui/dist),
TEAMZ_HOST (default 0.0.0.0), TEAMZ_PORT (default 8895),
TEAMZ_RUNNER_BASE (default http://127.0.0.1:8897),
TEAMZ_RUNNER_EVENTS (default /var/log/teamz-runner/runner-events.jsonl).

GET /teamz/api/liveness is served from THIS host, not proxied: the runner's
event log is a local file, and the fleet-health view needs its
`runner_gone` / `runner_back` tail to say whether the runner is up. Reading
it here keeps the 338 KB agent service untouched and adds no new service.
"""

import json
import os
import sys
import threading
import time
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

DIST = os.environ.get("TEAMZ_DIST", "/opt/teamz-ui/dist")
HOST = os.environ.get("TEAMZ_HOST", "0.0.0.0")
PORT = int(os.environ.get("TEAMZ_PORT", "8895"))
RUNNER_BASE = os.environ.get("TEAMZ_RUNNER_BASE", "http://127.0.0.1:8897")
# The runner's append-only event log. Same default the runner uses: a
# `runner-events.jsonl` next to the runner log.
RUNNER_EVENTS = os.environ.get(
    "TEAMZ_RUNNER_EVENTS", "/var/log/teamz-runner/runner-events.jsonl"
)
# How many liveness events the endpoint returns. The panel needs the tail to
# decide the current state; a long log must never bloat the response.
LIVENESS_TAIL = 50

# Public path -> runner path. Exact matches only; nothing else is proxied.
PROXY_ROUTES = {
    "/teamz/api/runner-state": "/runner-state",
    "/teamz/api/usage": "/usage",
    "/teamz/api/health": "/health",
}
DREAMS_PATH = "/teamz/api/dreams"
LIVENESS_PATH = "/teamz/api/liveness"
STATS_PATH = "/teamz/api/stats"
# Agentz merged into Teamz Dec 17 2026 (final phase). Read-only status
# of the agentz doors (desktop office, web gateway, bigpickle chat
# door) plus the fleetz-native backend view. GET only, loopback
# upstreams, short timeouts, fail-loud per door. The chat doors
# themselves are NEVER proxied (same law as /chat above): this server
# is public, agentz chat dispatches agents.
AGENTZ_PATH = "/teamz/api/agentz"
AGENTZ_DOORS = (
    ("desktop", os.environ.get("TEAMZ_AGENTZ_DESKTOP",
                               "http://127.0.0.1:18785"), "/health"),
    ("web", os.environ.get("TEAMZ_AGENTZ_WEB",
                           "http://127.0.0.1:18779"), "/status"),
    ("bigpickle", os.environ.get("TEAMZ_AGENTZ_BIGPICKLE",
                                 "http://127.0.0.1:4210"), "/status"),
)
AGENTZ_TIMEOUT_S = 5
# /fleetz reads the whole fleetz room state, slow under load; bounded
# separately and reported ok:false on timeout, never fabricated.
AGENTZ_FLEETZ_TIMEOUT_S = 20


def _agentz_fetch(url, timeout):
    req = Request(url, headers={"Accept": "application/json"})
    with urlopen(req, timeout=timeout) as res:
        return json.loads(res.read().decode("utf-8"))


def agentz_status(fetch=None):
    """Agentz-in-Teamz status: each door proven or named down."""
    fetch = fetch or _agentz_fetch
    doors = {}
    for name, base, path in AGENTZ_DOORS:
        try:
            doors[name] = {"ok": True, "base": base,
                           "status": fetch(base + path, AGENTZ_TIMEOUT_S)}
        except Exception as e:  # fail-loud per door, never invented
            doors[name] = {"ok": False, "base": base, "error": str(e)}
    desktop_base = dict((n, b) for n, b, _ in AGENTZ_DOORS)["desktop"]
    try:
        fleetz = fetch(desktop_base + "/fleetz", AGENTZ_FLEETZ_TIMEOUT_S)
        if not isinstance(fleetz, dict) or fleetz.get("ok") is not True:
            fleetz = {"ok": False,
                      "error": (fleetz or {}).get("error", "fleetz view not ok")}
    except Exception as e:
        fleetz = {"ok": False, "error": str(e)}
    return {"ok": all(d["ok"] for d in doors.values()),
            "home": "teamz", "doors": doors, "fleetz": fleetz}
DREAM_JOB_PREFIX = "cron-dream-"
# The runner serialises ~700 KB of state.json and takes 8-11 s under load.
# A 10 s ceiling made roughly half of every poll fail with 502 (measured
# 2026-12-07: 4/6 then 12/12 failures, each at exactly 10.2 s). 30 s leaves
# headroom for a cold serialise without letting a dead runner hang a request.
PROXY_TIMEOUT_S = 30
# One upstream fetch is shared by every request for this long. The UI polls
# every 60 s, so a 15 s cache removes duplicate serialises (and the 502s they
# caused) without ever serving data older than one poll interval.
STATE_CACHE_TTL_S = 15

# The runner's own state file. The agent service's /runner-state summary
# omits each agent's systemPrompt and skills, so the settings drawer had
# nothing to show. Rather than change the agent service (a 337 KB file that
# is deployed separately), this server reads the same state.json the runner
# writes and fills those two fields in on the way through. Read-only, and
# only ever additive: a field the summary already carries is left alone.
RUNNER_STATE_PATH = os.environ.get(
    "TEAMZ_RUNNER_STATE", "/var/lib/teamz-runner/state.json"
)

# Shared cache for the runner's /runner-state body. Guarded by a lock because
# ThreadingHTTPServer serves each request on its own thread: without it two
# concurrent polls would both serialise the 700 KB document.
_STATE_LOCK = threading.Lock()
_STATE_CACHE = {"body": None, "at": 0.0}


def _agent_prompts_from_state():
    """id -> (systemPrompt, skills) from the runner's state file.

    Returns an empty map when the file is missing or unreadable: the UI then
    shows an empty prompt, which is honest, rather than a placeholder.
    """
    try:
        with open(RUNNER_STATE_PATH, "r", encoding="utf-8") as fh:
            state = json.load(fh)
    except (OSError, ValueError):
        return {}
    out = {}
    for a in state.get("agents") if isinstance(state, dict) else []:
        if not isinstance(a, dict) or not isinstance(a.get("id"), str):
            continue
        prompt = a.get("systemPrompt") if isinstance(a.get("systemPrompt"), str) else ""
        skills = []
        for s in a.get("skills") if isinstance(a.get("skills"), list) else []:
            if isinstance(s, str) and s:
                skills.append(s)
            elif isinstance(s, dict):
                key = s.get("key") or s.get("name")
                if isinstance(key, str) and key:
                    skills.append(key)
        out[a["id"]] = (prompt, skills)
    return out


def _enrich_runner_state(body):
    """Add systemPrompt/skills to each runner.agents entry, in place.

    Returns the original bytes unchanged when the body is not the shape we
    expect, so a change upstream can never turn this proxy into an error.
    """
    try:
        payload = json.loads(body.decode("utf-8"))
    except (ValueError, UnicodeDecodeError):
        return body
    runner = payload.get("runner") if isinstance(payload, dict) else None
    agents = runner.get("agents") if isinstance(runner, dict) else None
    if not isinstance(agents, list):
        return body
    prompts = _agent_prompts_from_state()
    if not prompts:
        return body
    changed = False
    for a in agents:
        if not isinstance(a, dict) or not isinstance(a.get("id"), str):
            continue
        prompt, skills = prompts.get(a["id"], ("", []))
        if "systemPrompt" not in a:
            a["systemPrompt"] = prompt
            changed = True
        if "skills" not in a:
            a["skills"] = skills
            changed = True
    if not changed:
        return body
    return json.dumps(payload).encode("utf-8")


class Handler(SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=DIST, **kwargs)

    def send_response(self, code, message=None):
        super().send_response(code, message)
        # Cache policy. Jesse hit a stale render because the server sent
        # no Cache-Control at all (only Last-Modified), so browsers
        # heuristically cached index.html. index.html must be revalidated
        # on every load; hashed /assets/* files are immutable and safe to
        # cache for a year.
        if code != 200:
            return
        p = urlsplit(self.path).path
        if p == "/" or p.endswith("/") or p.endswith(".html"):
            self.send_header("Cache-Control", "no-cache")
        elif p.startswith("/assets/"):
            self.send_header("Cache-Control", "public, max-age=31536000, immutable")

    def _runner_state_bytes(self):
        """The runner's /runner-state body, cached for STATE_CACHE_TTL_S.

        Raises the same exceptions urlopen does so the caller can map them to
        a 502. The cache is what makes the endpoint reliable: the runner takes
        8-11 s to serialise ~700 KB, and without it every poll re-serialised
        and half of them hit the proxy timeout.
        """
        # The lock is held across the fetch on purpose: a cold cache with N
        # concurrent polls would otherwise serialise the 700 KB document N
        # times (measured: 6 parallel requests each took 9 s). Holding it
        # makes the first request fetch and the rest wait, then read the
        # cache - one upstream call per TTL, not one per request.
        with _STATE_LOCK:
            if (
                _STATE_CACHE["body"] is not None
                and time.monotonic() - _STATE_CACHE["at"] < STATE_CACHE_TTL_S
            ):
                return _STATE_CACHE["body"]
            req = Request(
                RUNNER_BASE + "/runner-state",
                headers={"Accept": "application/json"},
            )
            with urlopen(req, timeout=PROXY_TIMEOUT_S) as res:
                body = res.read()
            body = _enrich_runner_state(body)
            _STATE_CACHE["body"] = body
            _STATE_CACHE["at"] = time.monotonic()
            return body

    def _send_json(self, code, body):
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _proxy_runner(self, upstream_path):
        """Forward one read-only GET to the runner. Never proxies /chat."""
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        try:
            if upstream_path == "/runner-state":
                self._send_json(200, self._runner_state_bytes())
                return
            req = Request(
                RUNNER_BASE + upstream_path,
                headers={"Accept": "application/json"},
            )
            with urlopen(req, timeout=PROXY_TIMEOUT_S) as res:
                body = res.read()
                self.send_response(res.status)
                self.send_header(
                    "Content-Type",
                    res.headers.get("Content-Type", "application/json"),
                )
                self.send_header("Cache-Control", "no-cache")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
        except HTTPError as e:
            self._proxy_error(e.code, "runner answered HTTP %d" % e.code)
        except (URLError, TimeoutError, OSError) as e:
            self._proxy_error(502, "runner unreachable: %s" % e)

    def _proxy_dreams(self):
        """GET /teamz/api/dreams - the Dream reports, read-only.

        Derived from the runner's own state: every cron job whose id starts
        with `cron-dream-` is one enrolled agent's Dream schedule, and its
        `runs` are the record (ts, ok, detail). Nothing is invented: an
        agent with no Dream job simply does not appear.
        """
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        try:
            payload = json.loads(self._runner_state_bytes().decode("utf-8"))
        except HTTPError as e:
            self._proxy_error(e.code, "runner answered HTTP %d" % e.code)
            return
        except (URLError, TimeoutError, OSError) as e:
            self._proxy_error(502, "runner unreachable: %s" % e)
            return
        except ValueError as e:
            self._proxy_error(502, "runner state is not JSON: %s" % e)
            return

        runner = payload.get("runner") if isinstance(payload, dict) else None
        cron_jobs = runner.get("cronJobs") if isinstance(runner, dict) else None
        dreams = []
        for job in cron_jobs if isinstance(cron_jobs, list) else []:
            if not isinstance(job, dict):
                continue
            job_id = job.get("id")
            if not isinstance(job_id, str) or not job_id.startswith(DREAM_JOB_PREFIX):
                continue
            runs = []
            for run in job.get("runs") if isinstance(job.get("runs"), list) else []:
                if not isinstance(run, dict) or not isinstance(run.get("ts"), (int, float)):
                    continue
                runs.append(
                    {
                        "ts": run.get("ts"),
                        "ok": run.get("ok") is True,
                        "detail": run.get("detail") if isinstance(run.get("detail"), str) else "",
                    }
                )
            runs.sort(key=lambda r: r["ts"], reverse=True)
            dreams.append(
                {
                    "jobId": job_id,
                    "agentId": job.get("agentId") if isinstance(job.get("agentId"), str) else "",
                    "name": job.get("name") if isinstance(job.get("name"), str) else job_id,
                    "schedule": job.get("schedule") if isinstance(job.get("schedule"), str) else "",
                    "enabled": job.get("enabled") is True,
                    "lastRunAt": job.get("lastRunAt") if isinstance(job.get("lastRunAt"), (int, float)) else None,
                    "runs": runs,
                }
            )
        dreams.sort(key=lambda d: d["lastRunAt"] or 0, reverse=True)
        body = json.dumps({"ok": True, "dreams": dreams}).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _liveness(self):
        """The runner's `runner_gone` / `runner_back` tail, read locally.

        A missing or unreadable log is `ok: false` with the reason - never an
        empty list, which would read as "no outages". Only the two liveness
        event types are returned; every other event is skipped.
        """
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        try:
            with open(RUNNER_EVENTS, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()
        except OSError as e:
            self._proxy_error(
                200, "liveness log unreadable: %s" % e
            )
            return
        events = []
        for line in lines:
            line = line.strip()
            if not line:
                continue
            try:
                raw = json.loads(line)
            except ValueError:
                continue
            if not isinstance(raw, dict):
                continue
            if raw.get("event") not in ("runner_gone", "runner_back"):
                continue
            events.append(
                {
                    "type": raw.get("event"),
                    "at": raw.get("ts") if isinstance(raw.get("ts"), str) else None,
                    "reason": raw.get("reason"),
                    "since": raw.get("since"),
                    "quietMin": raw.get("quietMin"),
                    "serviceState": raw.get("serviceState"),
                    "downMs": raw.get("downMs"),
                    "goneReason": raw.get("goneReason"),
                }
            )
        body = json.dumps(
            {"ok": True, "path": RUNNER_EVENTS, "events": events[-LIVENESS_TAIL:]}
        ).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _stats(self):
        """GET /teamz/api/stats - the live numbers the UI header shows.

        A small, purpose-built projection of the runner's own state: agent
        count, job counts by status, run outcomes, pending approvals, cron
        jobs and the newest run time. It is ~1 KB, so it never hits the
        proxy timeout the full 700 KB document can, and it is derived only
        from real fields - a missing list counts as zero, never as invented
        data. `ok` is false when the runner is unreachable, with the reason.
        """
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        try:
            payload = json.loads(self._runner_state_bytes().decode("utf-8"))
        except HTTPError as e:
            self._proxy_error(e.code, "runner answered HTTP %d" % e.code)
            return
        except (URLError, TimeoutError, OSError) as e:
            self._proxy_error(502, "runner unreachable: %s" % e)
            return
        except ValueError as e:
            self._proxy_error(502, "runner state is not JSON: %s" % e)
            return

        runner = payload.get("runner") if isinstance(payload, dict) else None
        if not isinstance(runner, dict):
            runner = {}

        def as_list(key):
            v = runner.get(key)
            return v if isinstance(v, list) else []

        jobs = [j for j in as_list("jobs") if isinstance(j, dict)]
        by_status = {}
        runs_total = runs_ok = runs_failed = 0
        last_run_at = None
        for j in jobs:
            st = j.get("status")
            if isinstance(st, str):
                by_status[st] = by_status.get(st, 0) + 1
            for r in j.get("runs") if isinstance(j.get("runs"), list) else []:
                if not isinstance(r, dict):
                    continue
                runs_total += 1
                if r.get("status") == "ok":
                    runs_ok += 1
                elif r.get("status") == "failed":
                    runs_failed += 1
            lr = j.get("lastRunAt")
            if isinstance(lr, (int, float)) and (last_run_at is None or lr > last_run_at):
                last_run_at = lr

        approvals = [a for a in as_list("approvals") if isinstance(a, dict)]
        appr = {"pending": 0, "approved": 0, "denied": 0}
        for a in approvals:
            st = a.get("status")
            if st in appr:
                appr[st] += 1

        cron = [c for c in as_list("cronJobs") if isinstance(c, dict)]
        agents = [a for a in as_list("agents") if isinstance(a, dict)]

        body = json.dumps(
            {
                "ok": True,
                "generatedAt": int(time.time() * 1000),
                "agents": {"total": len(agents)},
                "jobs": {
                    "total": len(jobs),
                    "active": by_status.get("active", 0),
                    "paused": by_status.get("paused", 0),
                    "byStatus": by_status,
                },
                "runs": {
                    "total": runs_total,
                    "ok": runs_ok,
                    "failed": runs_failed,
                },
                "approvals": appr,
                "cronJobs": {
                    "total": len(cron),
                    "enabled": sum(1 for c in cron if c.get("enabled") is True),
                },
                "channelMessages": {"total": len(as_list("channelMessages"))},
                "lastRunAt": last_run_at,
            }
        ).encode("utf-8")
        self._send_json(200, body)

    def _agentz(self):
        """GET /teamz/api/agentz - agentz doors + fleetz view, read-only."""
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        body = json.dumps(agentz_status()).encode("utf-8")
        self._send_json(200, body)

    def _proxy_error(self, code, detail):
        body = json.dumps({"ok": False, "error": detail}).encode("utf-8")
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-cache")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def _route(self):
        """Rewrite the request path. Returns False if already answered."""
        raw = urlsplit(self.path)
        p = raw.path
        if p in ("/", ""):
            self.send_response(302)
            self.send_header("Location", "/teamz/")
            self.send_header("Content-Length", "0")
            self.end_headers()
            return False
        if p in PROXY_ROUTES:
            self._proxy_runner(PROXY_ROUTES[p])
            return False
        if p == DREAMS_PATH:
            self._proxy_dreams()
            return False
        if p == LIVENESS_PATH:
            self._liveness()
            return False
        if p == STATS_PATH:
            self._stats()
            return False
        if p == AGENTZ_PATH:
            self._agentz()
            return False
        if p.startswith("/teamz/api/"):
            # Deliberately no proxy here: only the two read-only routes
            # above exist, so /chat and anything else stays unreachable.
            self.send_error(404, "Not found")
            return False
        if p == "/teamz" or p.startswith("/teamz/"):
            rest = p[len("/teamz"):] or "/"
            self.path = rest + (("?" + raw.query) if raw.query else "")
            return True
        self.send_error(404, "Not found")
        return False


    def do_GET(self):
        if self._route():
            super().do_GET()

    def do_HEAD(self):
        if self._route():
            super().do_HEAD()

    def do_POST(self):
        # Static files do not accept POST. _route() answers the proxy
        # paths (405) and unknown /teamz/api/* paths (404) itself.
        if self._route():
            self.send_error(405, "Method not allowed")

    def list_directory(self, path):
        # No directory listings on a UI server.
        self.send_error(404, "Not found")

    def log_message(self, fmt, *args):
        sys.stderr.write("%s - %s\n" % (self.address_string(), fmt % args))


if __name__ == "__main__":
    if not os.path.isfile(os.path.join(DIST, "index.html")):
        sys.stderr.write("teamz dist not found at %s\n" % DIST)
        sys.exit(1)
    ThreadingHTTPServer((HOST, PORT), Handler).serve_forever()

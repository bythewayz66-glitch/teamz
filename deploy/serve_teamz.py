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
demo seed at all — an unreachable runner shows an explicit offline state.

Only those three exact GET paths are proxied. /chat is NEVER proxied:
it dispatches agents (shell, files, GitHub), and this server is public,
so exposing it would let anyone on the internet drive Jesse's fleet.
Anything else under /teamz/api/* answers 404.

Binds 0.0.0.0:8895 by default. Logs go to stderr (journald via the
systemd unit teamz-ui.service).

Env overrides: TEAMZ_DIST (default /opt/teamz-ui/dist),
TEAMZ_HOST (default 0.0.0.0), TEAMZ_PORT (default 8895),
TEAMZ_RUNNER_BASE (default http://127.0.0.1:8897).
"""

import json
import os
import sys
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

DIST = os.environ.get("TEAMZ_DIST", "/opt/teamz-ui/dist")
HOST = os.environ.get("TEAMZ_HOST", "0.0.0.0")
PORT = int(os.environ.get("TEAMZ_PORT", "8895"))
RUNNER_BASE = os.environ.get("TEAMZ_RUNNER_BASE", "http://127.0.0.1:8897")

# Public path -> runner path. Exact matches only; nothing else is proxied.
PROXY_ROUTES = {
    "/teamz/api/runner-state": "/runner-state",
    "/teamz/api/usage": "/usage",
    "/teamz/api/health": "/health",
}
PROXY_TIMEOUT_S = 10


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

    def _proxy_runner(self, upstream_path):
        """Forward one read-only GET to the runner. Never proxies /chat."""
        if self.command != "GET":
            self.send_error(405, "Method not allowed")
            return
        try:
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
        if p.startswith("/teamz/api/"):
            # Deliberately no proxy here: only the three read-only routes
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

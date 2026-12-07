#!/usr/bin/env bash
# Smoke-test the Teamz UI server's live-data endpoints.
#
# Run this ON jnet1 right after deploying serve_teamz.py, and again from
# anywhere against the public host. It answers one question: can a browser
# actually reach the runner's live stats?
#
#   bash deploy/smoke_teamz_api.sh                      # localhost:8895
#   bash deploy/smoke_teamz_api.sh https://teamz.mem20.com
#
# Exit code 0 only when every required endpoint is healthy. A 502 on
# /runner-state is the failure this script exists to catch: the runner
# serialises ~700 KB and used to exceed the proxy's 10 s timeout on roughly
# half of all polls (measured 2026-12-07: 12/12 failures).
set -uo pipefail

BASE="${1:-http://127.0.0.1:8895}"
BASE="${BASE%/}"
FAIL=0

# check <path> <expected-status> <label> [required]
check() {
  local path="$1" want="$2" label="$3" required="${4:-required}"
  local out code time
  out=$(curl -sS -o /tmp/teamz-smoke-body -w "%{http_code} %{time_total}" \
        --max-time 45 "$BASE$path" 2>/dev/null) || out="000 0"
  code="${out%% *}"
  time="${out##* }"
  if [[ "$code" == "$want" ]]; then
    printf '  OK   %-28s %s  %ss\n' "$label" "$code" "$time"
  else
    printf '  FAIL %-28s got %s want %s  %ss\n' "$label" "$code" "$want" "$time"
    [[ "$required" == "required" ]] && FAIL=1
  fi
}

echo "Teamz API smoke test against $BASE"

# The UI itself.
check "/teamz/" 200 "UI index"

# Live runner data. /runner-state is the big one; /stats is the small
# projection the header uses and must never time out.
check "/teamz/api/runner-state" 200 "runner-state (live)"
check "/teamz/api/stats" 200 "stats (live numbers)"
check "/teamz/api/usage" 200 "usage"
check "/teamz/api/dreams" 200 "dreams"
# Liveness answers 200 even when the log is missing (ok:false in the body),
# so a 200 here means the route exists; the body carries the real state.
check "/teamz/api/liveness" 200 "liveness"

# Safety: the dispatch endpoint must never be reachable from the public UI.
check "/teamz/api/chat" 404 "chat blocked (must be 404)"

# The stats body must be real JSON with ok:true, not an error envelope.
if curl -sS --max-time 45 "$BASE/teamz/api/stats" 2>/dev/null \
     | python3 -c 'import json,sys; d=json.load(sys.stdin); sys.exit(0 if d.get("ok") is True and "agents" in d else 1)' 2>/dev/null; then
  echo "  OK   stats body is live JSON (ok:true)"
else
  echo "  FAIL stats body is not live JSON"
  FAIL=1
fi

if [[ "$FAIL" -eq 0 ]]; then
  echo "RESULT: PASS"
else
  echo "RESULT: FAIL"
fi
exit "$FAIL"

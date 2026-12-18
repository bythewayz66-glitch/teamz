"""Fleetz-native backend client for agentz (Dec 17 2026).

Agentz work state lives in fleetz (mem20muse): room jobs, needs,
channels, agents and the hash-chained ledger, served by the
mem20muse room API. There is no board/column/card model here —
jobs carry owner/channel/status, needs are filed work intake,
and the chain is the record. Fail-loud: an unreachable fleetz
raises :class:`FleetzError`, never a fabricated empty room.
"""
from __future__ import annotations

import http.client
import json
import os
import urllib.error
import urllib.request
from typing import Optional

DEFAULT_FLEETZ = "http://100.87.46.34:8910"


class FleetzError(RuntimeError):
    """Fleetz is unreachable or refused the request."""


def _request(base: str, path: str, method: str = "GET",
             payload: Optional[dict] = None, timeout: float = 60.0):
    body = json.dumps(payload).encode("utf-8") if payload is not None else None
    req = urllib.request.Request(
        f"{base}{path}", data=body, method=method,
        headers={"Content-Type": "application/json"} if body else {})
    try:
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw = resp.read()
            return json.loads(raw) if raw else None
    except urllib.error.HTTPError as exc:
        detail = ""
        try:
            detail = json.loads(exc.read()).get("error", "")
        except Exception:  # noqa: BLE001
            pass
        raise FleetzError(
            f"fleetz HTTP {exc.code} {method} {path}: {detail}") from exc
    except urllib.error.URLError as exc:
        raise FleetzError(
            f"fleetz unreachable at {base}{path}: {exc.reason}") from exc
    except (OSError, http.client.HTTPException) as exc:
        # A peer/proxy that accepts then drops the connection raises
        # RemoteDisconnected/ConnectionResetError, not URLError. Same
        # meaning: fleetz is unreachable, never a crashed handler.
        raise FleetzError(
            f"fleetz unreachable at {base}{path}: {exc}") from exc


class Fleetz:
    """Thin client over the mem20muse room API (tailnet surface)."""

    def __init__(self, base: Optional[str] = None, timeout: float = 60.0):
        self.base = (base or os.environ.get("MEM20AGENTZ_FLEETZ_URL")
                     or DEFAULT_FLEETZ).rstrip("/")
        self.timeout = timeout

    def state(self) -> dict:
        return _request(self.base, "/api/state", timeout=self.timeout) or {}

    def view(self) -> dict:
        """Room summary for desktop/CLI: jobs, needs, channels, chain."""
        state = self.state()
        room = state.get("room") or {}
        jobs = room.get("jobs") or []
        by_status: dict[str, int] = {}
        for job in jobs:
            by_status[job.get("status", "?")] = \
                by_status.get(job.get("status", "?"), 0) + 1
        needs = room.get("needs") or []
        return {
            "ok": True,
            "chain": {"events": state.get("event_count"),
                      "ok": state.get("chain_ok"),
                      "head": (state.get("chain_head") or "")[:12]},
            "agents": len(room.get("agents") or []),
            "channels": [{"name": c.get("name"),
                          "members": len(c.get("members") or [])}
                         for c in room.get("channels") or []],
            "jobs": {"total": len(jobs), "by_status": by_status,
                     "recent": [{"job_number": j.get("job_number"),
                                 "owner": j.get("owner"),
                                 "channel": j.get("channel"),
                                 "status": j.get("status"),
                                 "goal": (j.get("goal") or "")[:120]}
                                for j in jobs[-25:]]},
            "needs": {"total": len(needs),
                      "filed": sum(1 for n in needs
                                   if n.get("status") == "filed"),
                      "recent": [{"need_id": n.get("need_id"),
                                  "source": n.get("source"),
                                  "status": n.get("status"),
                                  "text": (n.get("text") or "")[:160]}
                                 for n in needs[-25:]]},
            "throughput": room.get("throughput") or {},
        }

    def file_need(self, text: str, source: str = "agentz") -> dict:
        if not (text or "").strip():
            raise FleetzError("need text is required")
        return _request(self.base, "/api/needs", method="POST",
                        payload={"source": source, "text": text,
                                 "origin": "agentz"},
                        timeout=self.timeout) or {}

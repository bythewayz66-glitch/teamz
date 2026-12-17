"""Agentz-in-Teamz surface tests for serve_teamz.agentz_status.

Domain: all doors up + fleetz view ok. Edge: fleetz view not-ok is
reported, doors still proven. Failure: a dead door is named down with
its error, never fabricated up; chat is never proxied (no POST route).
"""
import importlib.util
import pathlib

_spec = importlib.util.spec_from_file_location(
    "serve_teamz", pathlib.Path(__file__).parent / "serve_teamz.py")
serve_teamz = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(serve_teamz)


def _fetch_ok(url, timeout):
    if url.endswith("/fleetz"):
        return {"ok": True, "chain": {"events": 1, "ok": True}}
    return {"ok": True, "service": "agentz"}


def test_all_doors_up_and_fleetz_ok():
    out = serve_teamz.agentz_status(fetch=_fetch_ok)
    assert out["ok"] is True and out["home"] == "teamz"
    assert set(out["doors"]) == {"desktop", "web", "bigpickle"}
    assert all(d["ok"] for d in out["doors"].values())
    assert out["fleetz"]["chain"]["events"] == 1


def test_fleetz_not_ok_reported_not_fabricated():
    def fetch(url, timeout):
        if url.endswith("/fleetz"):
            return {"ok": False, "error": "room slow"}
        return {"ok": True}
    out = serve_teamz.agentz_status(fetch=fetch)
    assert out["ok"] is True  # doors proven
    assert out["fleetz"] == {"ok": False, "error": "room slow"}


def test_dead_door_named_down():
    def fetch(url, timeout):
        if ":4210" in url:
            raise ConnectionRefusedError("refused")
        if url.endswith("/fleetz"):
            raise TimeoutError("slow room")
        return {"ok": True}
    out = serve_teamz.agentz_status(fetch=fetch)
    assert out["ok"] is False
    assert out["doors"]["bigpickle"]["ok"] is False
    assert "refused" in out["doors"]["bigpickle"]["error"]
    assert out["doors"]["desktop"]["ok"] is True
    assert out["fleetz"]["ok"] is False


def test_agentz_route_is_get_only_surface():
    assert serve_teamz.AGENTZ_PATH == "/teamz/api/agentz"
    # No chat proxy route exists for agentz doors.
    assert not any("chat" in p for p in serve_teamz.PROXY_ROUTES)
    assert serve_teamz.AGENTZ_PATH not in serve_teamz.PROXY_ROUTES

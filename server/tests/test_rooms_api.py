"""Rooms API integration tests (inline merge Item 1, Dec 17 2026).

The group-rooms subsystem's native Teamz surface: the FastAPI app serves
rooms/@mention routing over the same sqlite Store the CLI uses, so
cross-repo consumers (e.g. the shop provisioning notice) call Teamz
over HTTP instead of importing a mem20 package.
"""

from __future__ import annotations

import pytest
from fastapi.testclient import TestClient

from teamz_server.app import create_app
from teamz_server.group_rooms import Store


@pytest.fixture()
def client(tmp_path):
    app = create_app(rooms=Store(tmp_path / "rooms.sqlite"), probe_on_startup=False)
    return TestClient(app)


def test_room_lifecycle_and_mention_wake(client):
    assert client.post("/rooms", json={"name": "fulfilment", "topic": "paid orders"}).status_code == 200
    assert client.post("/rooms/fulfilment/join", json={"profile": "ops-bot", "kind": "agent"}).status_code == 200
    resp = client.post(
        "/rooms/fulfilment/messages",
        json={"sender": "shop", "text": "@ops-bot please fulfil ord-10."},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["ok"] is True and body["kind"] == "direct" and body["woken"] == ["ops-bot"]
    history = client.get("/rooms/fulfilment/history").json()
    assert [m["text"] for m in history["messages"]] == ["@ops-bot please fulfil ord-10."]
    export = client.get("/rooms/fulfilment/export").json()
    assert "**shop**: @ops-bot please fulfil ord-10." in export["markdown"]
    assert [r["name"] for r in client.get("/rooms").json()["rooms"]] == ["fulfilment"]


def test_unnamed_message_broadcasts_with_plan(client):
    client.post("/rooms", json={"name": "ops"})
    body = client.post(
        "/rooms/ops/messages", json={"sender": "jayson", "text": "please build the summary"}
    ).json()
    assert body["kind"] == "broadcast" and "build" in body["plan"]["actions"]


def test_failure_modes_are_loud(client):
    # unknown room: post/join 400, history/export 404 — never fake success
    assert client.post("/rooms/nope/messages", json={"sender": "x", "text": "hi"}).status_code == 400
    assert client.post("/rooms/nope/join", json={"profile": "x"}).status_code == 400
    assert client.get("/rooms/nope/history").status_code == 404
    assert client.get("/rooms/nope/export").status_code == 404
    # duplicate + bad name + empty message + empty export
    assert client.post("/rooms", json={"name": "ops"}).status_code == 200
    assert client.post("/rooms", json={"name": "ops"}).status_code == 400
    assert client.post("/rooms", json={"name": "bad name!"}).status_code == 400
    assert client.post("/rooms/ops/messages", json={"sender": "x", "text": "   "}).status_code == 400
    assert client.get("/rooms/ops/export").status_code == 400
    # bad kind rejected by model validation
    assert client.post("/rooms/ops/join", json={"profile": "x", "kind": "robot"}).status_code == 422

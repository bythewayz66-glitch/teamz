"""Teamz group rooms: humans and AI agents side by side in group chat.

Native Teamz home (inline merge Item 1, Dec 17 2026) for the rooms
subsystem formerly in the mem20 repo. Rooms carry a shared transcript
(sqlite ``Store``); ``@mentions`` wake named profiles (``route``);
unnamed requests parse into plans; ``Memory`` is the per-room recall
seam; ``export_markdown`` turns a transcript into a deliverable.
Cleanroom original: no Teamily code, markup, assets, or marks.

The sqlite schema is unchanged from the former home, so an existing
rooms database file opens here as-is (point ``TEAMZ_ROOMS_HOME`` /
``TEAMZ_ROOMS_DB`` at it).
"""

from __future__ import annotations

import re
import sqlite3
import time
from pathlib import Path
from typing import Callable, Optional


# --- store ---


class StoreError(RuntimeError):
    pass


_SCHEMA = """
CREATE TABLE IF NOT EXISTS rooms(
  name TEXT PRIMARY KEY,
  topic TEXT NOT NULL DEFAULT '',
  created REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS members(
  room TEXT NOT NULL,
  profile TEXT NOT NULL,
  kind TEXT NOT NULL,
  joined REAL NOT NULL,
  PRIMARY KEY(room, profile)
);
CREATE TABLE IF NOT EXISTS messages(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  room TEXT NOT NULL,
  sender TEXT NOT NULL,
  text TEXT NOT NULL,
  ts REAL NOT NULL
);
"""


class Store:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self._connect() as db:
            db.executescript(_SCHEMA)

    def _connect(self) -> sqlite3.Connection:
        db = sqlite3.connect(str(self.path), timeout=10)
        db.row_factory = sqlite3.Row
        return db

    def create_room(self, name: str, topic: str = "") -> dict:
        if not name or not name.replace("-", "").replace("_", "").isalnum():
            raise StoreError(f"bad room name {name!r}")
        try:
            with self._connect() as db:
                db.execute("INSERT INTO rooms(name,topic,created) VALUES(?,?,?)",
                           (name, topic, time.time()))
        except sqlite3.IntegrityError as exc:
            raise StoreError(f"room {name!r} exists") from exc
        return {"name": name, "topic": topic}

    def rooms(self) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT * FROM rooms ORDER BY name").fetchall()
        return [dict(r) for r in rows]

    def join(self, room: str, profile: str, kind: str = "agent") -> dict:
        if kind not in ("human", "agent"):
            raise StoreError(f"kind must be human|agent, got {kind!r}")
        with self._connect() as db:
            exists = db.execute("SELECT 1 FROM rooms WHERE name=?",
                                (room,)).fetchone()
            if not exists:
                raise StoreError(f"unknown room {room!r}")
            db.execute("INSERT OR IGNORE INTO members(room,profile,kind,joined)"
                       " VALUES(?,?,?,?)", (room, profile, kind, time.time()))
        return {"room": room, "profile": profile, "kind": kind}

    def members(self, room: str) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT profile,kind FROM members WHERE room=?",
                              (room,)).fetchall()
        return [dict(r) for r in rows]

    def post(self, room: str, sender: str, text: str) -> dict:
        if not text.strip():
            raise StoreError("empty message refused")
        with self._connect() as db:
            exists = db.execute("SELECT 1 FROM rooms WHERE name=?",
                                (room,)).fetchone()
            if not exists:
                raise StoreError(f"unknown room {room!r}")
            cur = db.execute("INSERT INTO messages(room,sender,text,ts)"
                             " VALUES(?,?,?,?)",
                             (room, sender, text, time.time()))
            rowid = cur.lastrowid
        return {"id": rowid, "room": room, "sender": sender, "text": text}

    def history(self, room: str, limit: int = 50) -> list[dict]:
        with self._connect() as db:
            rows = db.execute("SELECT id,sender,text,ts FROM messages"
                              " WHERE room=? ORDER BY id DESC LIMIT ?",
                              (room, limit)).fetchall()
        return [dict(r) for r in reversed(rows)]

    def find_profile(self, room: str, name: str) -> Optional[dict]:
        lowered = name.lower()
        for member in self.members(room):
            if member["profile"].lower() == lowered:
                return member
        return None
# --- router ---

_MENTION = re.compile(r"@([A-Za-z0-9_][A-Za-z0-9_.\-]*)")

_ACTION_WORDS = ("build", "make", "create", "fix", "write", "test", "review",
                 "plan", "design", "ship", "deploy", "summarize", "research")


def mentions(text: str) -> list[str]:
    """Profile names mentioned with @. Order-preserved, deduplicated."""
    seen: list[str] = []
    for match in _MENTION.finditer(text):
        name = match.group(1).rstrip(".")
        if name and name not in seen:
            seen.append(name)
    return seen


def parse_plan(text: str) -> dict:
    """Deterministic intent parse: action words + targets become steps."""
    lowered = text.lower()
    actions = [word for word in _ACTION_WORDS if word in lowered]
    words = [w.strip(".,!?;:") for w in text.split()]
    targets = [w for w in words if len(w) > 3 and w.lower() not in actions
               and not w.startswith("@")][:5]
    steps = [f"{action} {target}" for action in actions[:3]
             for target in targets[:2]] or ["acknowledge request"]
    return {"actions": actions, "targets": targets, "steps": steps}


def route(store, room: str, sender: str, text: str) -> dict:
    """Route a posted message. Returns a routing record (no side effects
    beyond the post itself; delivery is the caller's job)."""
    posted = store.post(room, sender, text)
    woken: list[dict] = []
    for name in mentions(text):
        member = store.find_profile(room, name)
        if member:
            woken.append(member)
    if woken:
        return {"kind": "direct", "message": posted, "woken": woken,
                "plan": None}
    return {"kind": "broadcast", "message": posted, "woken": [],
            "plan": parse_plan(text)}
# --- memory ---


class Memory:
    def __init__(self, recall: Optional[Callable] = None,
                 remember: Optional[Callable] = None) -> None:
        self._recall = recall or (lambda room, k=20: [])
        self._remember = remember or (lambda room, sender, text: None)
        self.mirror: list[dict] = []

    def recall(self, room: str, k: int = 20) -> list[dict]:
        try:
            hits = self._recall(room, k)
        except Exception:
            hits = []
        local = [m for m in self.mirror if m["room"] == room][-k:]
        return list(hits) + local

    def remember(self, room: str, sender: str, text: str) -> None:
        self.mirror.append({"room": room, "sender": sender, "text": text})
        try:
            self._remember(room, sender, text)
        except Exception:
            pass
# --- studio ---


def export_markdown(room: str, topic: str, messages: list[dict],
                    out_path: str | Path) -> Path:
    """Render a room transcript to a markdown file. Returns its path."""
    if not messages:
        raise ValueError("refusing to export an empty transcript")
    lines = [f"# {room}", ""]
    if topic:
        lines += [f"Topic: {topic}", ""]
    lines.append("## Transcript")
    lines.append("")
    for msg in messages:
        lines.append(f"- **{msg['sender']}**: {msg['text']}")
    lines += ["", f"_Exported {len(messages)} messages._", ""]
    path = Path(out_path)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text("\n".join(lines), encoding="utf-8")
    return path
__all__ = [
    "Store", "StoreError", "mentions", "parse_plan", "route",
    "Memory", "export_markdown",
]

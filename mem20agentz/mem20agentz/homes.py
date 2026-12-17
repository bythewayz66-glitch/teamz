"""Home resolution for agentz inside Teamz (Dec 17 2026 final merge).

Agentz source/identity lives in the Teamz repo (``mem20agentz/`` at the
repo root; deployed ``/opt/teamz-agentz/mem20agentz``). Its backends do
not move with it: the mem20 substrate/estate stays in mem20
(``/opt/mem20``) and the fleetz room/crewz/Slack relay stay in
mem20muse (``/opt/mem20muse``). Every root resolves env-first so a dev
checkout, the jnet1 deploy, and tests all name the same homes:

- ``TEAMZ_AGENTZ_ROOT`` — this project dir (holds ``mem20agentz/`` pkg)
- ``MEM20_ROOT`` — mem20 estate root (substrate, sibling subsystems)
- ``MEM20MUSE_ROOT`` — fleetz home (crewz source, room)
"""
from __future__ import annotations

import os
import pathlib

_HERE = pathlib.Path(__file__).resolve()


def agentz_root() -> pathlib.Path:
    """Project dir holding the ``mem20agentz`` package."""
    env = os.environ.get("TEAMZ_AGENTZ_ROOT")
    if env:
        return pathlib.Path(env)
    return _HERE.parents[1]


def _sibling(name: str) -> pathlib.Path | None:
    """Sibling checkout next to the Teamz repo or the mem20 estate."""
    for base in (_HERE.parents[2].parent, _HERE.parents[1].parent):
        cand = base / name
        if cand.is_dir():
            return cand
    return None


def mem20_root() -> pathlib.Path:
    """mem20 estate root: env, sibling checkout, deploy home, legacy.

    The legacy fallback (``parents[2]``) is the pre-merge monorepo
    layout ``<mem20>/mem20agentz/mem20agentz/homes.py``; it only wins
    when no env/sibling/deploy home exists.
    """
    env = os.environ.get("MEM20_ROOT")
    if env:
        return pathlib.Path(env)
    sib = _sibling("mem20")
    if sib is not None and (sib / "memory_engine").is_dir():
        return sib
    deploy = pathlib.Path("/opt/mem20")
    if deploy.is_dir():
        return deploy
    return _HERE.parents[2]


def mem20muse_root() -> pathlib.Path:
    """Fleetz home: env, sibling checkout, deploy home."""
    env = os.environ.get("MEM20MUSE_ROOT")
    if env:
        return pathlib.Path(env)
    sib = _sibling("mem20muse")
    if sib is not None:
        return sib
    return pathlib.Path("/opt/mem20muse")

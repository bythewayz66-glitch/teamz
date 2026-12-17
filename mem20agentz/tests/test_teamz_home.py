"""Agentz-in-Teamz home resolution (Dec 17 2026 final merge).

Domain: env wins, sibling/deploy homes resolve, fleetz stays fleetz.
Edge: empty env is not a home. Failure: a bogus MEM20_ROOT is honoured
verbatim (fail-loud downstream), never silently swapped for a guess.
"""
from __future__ import annotations

import os
import pathlib
from unittest import mock

from mem20agentz import homes
from mem20agentz.fleetz import Fleetz, FleetzError

import pytest


def test_env_wins_for_all_homes(tmp_path):
    env = {"TEAMZ_AGENTZ_ROOT": str(tmp_path / "a"),
           "MEM20_ROOT": str(tmp_path / "m"),
           "MEM20MUSE_ROOT": str(tmp_path / "u")}
    with mock.patch.dict(os.environ, env):
        assert homes.agentz_root() == tmp_path / "a"
        assert homes.mem20_root() == tmp_path / "m"
        assert homes.mem20muse_root() == tmp_path / "u"


def test_agentz_root_is_project_dir_holding_package():
    root = homes.agentz_root()
    assert (root / "mem20agentz" / "desktop.py").is_file()
    assert (root / "mem20agentz" / "fleetz.py").is_file()
    assert (root / "pyproject.toml").is_file()


def test_mem20_root_holds_substrate_when_resolved():
    root = homes.mem20_root()
    if root.name == "mem20" or (root / "memory_engine").is_dir():
        assert (root / "memory_engine").is_dir()


def test_empty_env_is_not_a_home():
    with mock.patch.dict(os.environ, {"MEM20_ROOT": ""}):
        assert homes.mem20_root() != pathlib.Path("")


def test_bogus_mem20_root_honoured_verbatim(tmp_path):
    bogus = tmp_path / "does-not-exist"
    with mock.patch.dict(os.environ, {"MEM20_ROOT": str(bogus)}):
        assert homes.mem20_root() == bogus


def test_fleetz_backend_stays_fleetz_native():
    # Agentz in Teamz still talks the fleetz-native API (slice 1 law);
    # crewz/Slack relay stay in fleetz, not re-homed here.
    assert Fleetz().base == "http://100.87.46.34:8910"
    with mock.patch.dict(os.environ,
                         {"MEM20AGENTZ_FLEETZ_URL": "http://127.0.0.1:9/"}):
        assert Fleetz().base == "http://127.0.0.1:9"


def test_fleetz_unreachable_fails_loud():
    client = Fleetz(base="http://127.0.0.1:9", timeout=2)
    with pytest.raises(FleetzError):
        client.view()
    with pytest.raises(FleetzError):
        client.file_need("   ")

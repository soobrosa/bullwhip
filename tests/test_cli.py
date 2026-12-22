"""Fast in-process tests for bullwhip.cli (demo and inspect)."""

import json
import sys
from pathlib import Path

from bullwhip import cli


def test_demo_and_inspect_round_trip(tmp_path, monkeypatch, capsys):
    outside_db = tmp_path / "outside.duckdb"
    monkeypatch.setenv("GITHUB_HEALTH_FIXTURE", "0")
    monkeypatch.setenv("DESTINATION__DUCKDB__CREDENTIALS", str(outside_db))
    monkeypatch.setenv("MAKEFLAGS", "--invalid-test-flag")

    target_dir = tmp_path / "demo-run"
    monkeypatch.setattr(sys, "argv", ["bullwhip", "demo", "--directory", str(target_dir), "--json"])
    assert cli.main() == 0
    out = capsys.readouterr()
    assert out.err == ""

    result = json.loads(out.out)
    assert Path(result["directory"]) == target_dir.resolve()
    assert result["ledger"]["records_loaded"] == 27
    assert result["ledger"]["errors"] == []
    assert result["ledger"]["tables"]["github_health"] == 6
    assert len(result["repos"]) == 6
    assert not outside_db.exists()

    watched = [
        Path(result["warehouse"]),
        Path(result["logs"]) / "attempt-00.log",
        Path(result["logs"]) / "timing_env.log",
        Path(result["logs"]) / "ledger.json",
        Path(result["logs"]) / "dag.json",
    ]
    mtimes = [f.stat().st_mtime_ns for f in watched]

    monkeypatch.setattr(sys, "argv", ["bullwhip", "inspect", str(target_dir), "--json"])
    assert cli.main() == 0
    inspected = capsys.readouterr()
    assert inspected.err == ""
    assert json.loads(inspected.out) == result
    assert [f.stat().st_mtime_ns for f in watched] == mtimes


def test_demo_refuses_existing_directory(tmp_path, monkeypatch, capsys):
    existing = tmp_path / "already-here"
    existing.mkdir()

    monkeypatch.setattr(sys, "argv", ["bullwhip", "demo", "--directory", str(existing), "--json"])
    assert cli.main() == 1
    out = capsys.readouterr()
    assert out.out == ""
    assert "File exists" in out.err


def test_inspect_missing_workspace_fails_cleanly(tmp_path, monkeypatch, capsys):
    missing = tmp_path / "missing"

    monkeypatch.setattr(sys, "argv", ["bullwhip", "inspect", str(missing), "--json"])
    assert cli.main() == 1
    out = capsys.readouterr()
    assert out.out == ""
    assert "bullwhip:" in out.err

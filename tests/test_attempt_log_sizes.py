"""Tests for tests/attempt_log_sizes.py."""

import datetime
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent))

import attempt_log_sizes  # noqa: E402


def _write_attempt_log(root: Path, day: str, size: int, name: str = "attempt-00.log") -> None:
    log_dir = root / "logs" / day
    log_dir.mkdir(parents=True, exist_ok=True)
    (log_dir / name).write_bytes(b"x" * size)


def test_fewer_than_five_days_exits_zero(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    for i in range(4):
        day = (datetime.date(2026, 9, 10) - datetime.timedelta(days=i)).isoformat()
        _write_attempt_log(tmp_path, day, 100 if i else 10000)

    monkeypatch.setattr(sys, "argv", ["attempt_log_sizes", "-d", "2026-09-10"])
    with pytest.raises(SystemExit) as exc:
        attempt_log_sizes.main()
    assert exc.value.code == 0


def test_within_median_band_exits_zero(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    target = datetime.date(2026, 9, 10)
    for i in range(5):
        day = (target - datetime.timedelta(days=i)).isoformat()
        _write_attempt_log(tmp_path, day, 1000)

    monkeypatch.setattr(sys, "argv", ["attempt_log_sizes", "-d", target.isoformat()])
    with pytest.raises(SystemExit) as exc:
        attempt_log_sizes.main()
    assert exc.value.code == 0


@pytest.mark.parametrize("today_size", [500, 1500])
def test_outside_median_band_exits_one(tmp_path, monkeypatch, capsys, today_size):
    monkeypatch.chdir(tmp_path)
    target = datetime.date(2026, 9, 10)
    for i in range(1, 6):
        day = (target - datetime.timedelta(days=i)).isoformat()
        _write_attempt_log(tmp_path, day, 1000)
    _write_attempt_log(tmp_path, target.isoformat(), today_size)

    monkeypatch.setattr(sys, "argv", ["attempt_log_sizes", "-d", target.isoformat()])
    with pytest.raises(SystemExit) as exc:
        attempt_log_sizes.main()
    assert exc.value.code == 1
    assert "Log size is below or above threshold" in capsys.readouterr().out


def test_date_flag_selects_target_date_not_today(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    target = datetime.date(2026, 9, 10)
    for i in range(1, 6):
        day = (target - datetime.timedelta(days=i)).isoformat()
        _write_attempt_log(tmp_path, day, 1000)
    _write_attempt_log(tmp_path, target.isoformat(), 100)
    # Today has normal logs, so forgetting -d would pass instead of failing.
    today = datetime.date.today()
    for i in range(5):
        _write_attempt_log(tmp_path, (today - datetime.timedelta(days=i)).isoformat(), 1000)

    monkeypatch.setattr(sys, "argv", ["attempt_log_sizes", "-d", target.isoformat()])
    with pytest.raises(SystemExit) as exc:
        attempt_log_sizes.main()
    assert exc.value.code == 1

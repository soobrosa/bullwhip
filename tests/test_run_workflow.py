"""Tests for pipeline/lib/run_workflow.sh."""

import datetime
import json
import os
import shutil
import subprocess
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parent.parent


def _setup_workspace(tmp_path: Path, *, fail_scaffold: bool = False) -> tuple[Path, Path]:
    lib_dir = tmp_path / "pipeline" / "lib"
    tests_dir = tmp_path / "tests"
    project_dir = tmp_path / "project"
    lib_dir.mkdir(parents=True)
    tests_dir.mkdir(parents=True)
    project_dir.mkdir(parents=True)

    for name in ("run_workflow.sh", "tracking_shell.py", "boilerplate.mk", "critical_path.py"):
        shutil.copy2(REPO_ROOT / "pipeline" / "lib" / name, lib_dir / name)
    (lib_dir / "tracking_shell.py").chmod(0o755)
    shutil.copy2(REPO_ROOT / "tests" / "attempt_log_sizes.py", tests_dir / "attempt_log_sizes.py")

    # Stub run_ledger.py so workflow tests don't require dlt-ops or a warehouse.
    (lib_dir / "run_ledger.py").write_text(
        "import argparse, json\n"
        "p = argparse.ArgumentParser()\n"
        "p.add_argument('--out', required=True)\n"
        "args, _ = p.parse_known_args()\n"
        "open(args.out, 'w').write(json.dumps({'runs': [], 'records_loaded': 0, 'tables': {}, 'errors': []}))\n",
        encoding="utf-8",
    )

    scaffold_cmd = "@echo failing >&2; exit 2" if fail_scaffold else "@echo scaffold ok"
    (project_dir / "Makefile").write_text(
        "include ../pipeline/lib/boilerplate.mk\n"
        "SHELL = ../pipeline/lib/tracking_shell.py --target $@ --date $(TODAY)\n"
        "scaffold::\n"
        f"\t{scaffold_cmd}\n"
        "backup::\n"
        "\t@echo backup ok\n"
        "cleanup::\n"
        "\t@echo cleanup ok\n",
        encoding="utf-8",
    )
    return tmp_path, project_dir


def _run_workflow(root: Path, **env_overrides: str) -> subprocess.CompletedProcess[str]:
    env = {
        "PATH": os.environ.get("PATH", "/usr/bin:/bin"),
        "BULLWHIP_PROJECT_DIR": "project",
        "BULLWHIP_TARGETS": "scaffold",
        "BULLWHIP_FAILURE_TARGETS": "backup",
        "BULLWHIP_NOTIFY": "none",
        "BULLWHIP_LIVE_UI": "0",
        **env_overrides,
    }
    return subprocess.run(
        ["bash", str(root / "pipeline/lib/run_workflow.sh")],
        cwd=root,
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
    )


def test_locked_file_skips_run(tmp_path):
    root, project = _setup_workspace(tmp_path)
    (project / "locked").touch()

    res = _run_workflow(root, BULLWHIP_DATE="2026-10-15")
    assert res.returncode == 0
    assert not (project / "logs").exists()


def test_successful_night_writes_artifacts_for_bullwhip_date(tmp_path):
    root, project = _setup_workspace(tmp_path)

    res = _run_workflow(root, BULLWHIP_DATE="2026-10-15", BULLWHIP_MAX_ATTEMPTS="0")
    assert res.returncode == 0, res.stderr + res.stdout

    night_dir = project / "logs" / "2026-10-15"
    status = json.loads((night_dir / "status.json").read_text(encoding="utf-8"))
    assert status["status"] == "finished"
    assert status["make_exit"] == 0
    assert status["attempt"] == 0
    assert (night_dir / "attempt-00.log").is_file()
    assert (night_dir / "timing_env.log").is_file()
    assert (night_dir / "ledger.json").is_file()
    assert (night_dir / "dag.json").is_file()
    assert json.loads((project / "logs" / "index.json").read_text(encoding="utf-8")) == ["2026-10-15"]


def test_fail_fast_vs_cron_retry_and_final_attempt(tmp_path):
    root, project = _setup_workspace(tmp_path, fail_scaffold=True)

    # Cron mode: non-final failure exits 0 so cron waits for the next tick.
    cron_try = _run_workflow(
        root, BULLWHIP_DATE="2026-10-15", BULLWHIP_MAX_ATTEMPTS="1", BULLWHIP_FAIL_FAST="0"
    )
    assert cron_try.returncode == 0
    status = json.loads((project / "logs/2026-10-15/status.json").read_text(encoding="utf-8"))
    assert status["make_exit"] > 0

    # Final attempt (attempt 1 == max_attempts 1): exits 1 and dumps logs.
    final_try = _run_workflow(
        root, BULLWHIP_DATE="2026-10-15", BULLWHIP_MAX_ATTEMPTS="1", BULLWHIP_FAIL_FAST="0"
    )
    assert final_try.returncode == 1
    assert "Final exit code was" in final_try.stdout
    assert (project / "logs/2026-10-15/attempt-01.log").is_file()

    # In-process runner mode: non-final failure with BULLWHIP_FAIL_FAST=1 exits 1 immediately.
    fast_try = _run_workflow(
        root, BULLWHIP_DATE="2026-10-16", BULLWHIP_MAX_ATTEMPTS="2", BULLWHIP_FAIL_FAST="1"
    )
    assert fast_try.returncode == 1


def test_final_attempt_checks_log_sizes_for_bullwhip_date(tmp_path):
    root, project = _setup_workspace(tmp_path)
    target = datetime.date(2026, 10, 15)
    for i in range(1, 6):
        past = (target - datetime.timedelta(days=i)).isoformat()
        d = project / "logs" / past
        d.mkdir(parents=True)
        (d / "attempt-00.log").write_bytes(b"x" * 20000)

    res = _run_workflow(root, BULLWHIP_DATE=target.isoformat(), BULLWHIP_MAX_ATTEMPTS="0")
    assert res.returncode == 1
    assert "Log size is below or above threshold" in res.stdout

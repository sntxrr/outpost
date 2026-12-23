"""Contract tests for Folio Columns-view `details` command."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import pytest

from conftest import err_response, ok_response, run_plugin_command


@pytest.mark.parametrize(
    ("sync_state", "display_label", "expected_label"),
    [
        ("available_offline", "Available Offline", "Available Offline"),
        ("online_only", "Online only", "Online only"),
        ("cached", "Auto-cached", "Auto-cached"),
        ("downloading", "Syncing", "Syncing"),
        ("uploading", "Syncing", "Syncing"),
        ("pending_changes", "Pending Changes", "Pending Changes"),
        ("conflict", "Sync Conflict", "Sync Conflict"),
        ("error", "Sync Error", "Sync Error"),
    ],
)
def test_details_reports_exact_outpost_sync_state(
    tmp_path: Path,
    make_ipc_server,
    sync_state: str,
    display_label: str,
    expected_label: str,
) -> None:
    mount = tmp_path / "Outpost Drive"
    target = str(mount / "Notes" / "plan.md")

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        assert req["v"] == 1
        assert req["method"] == "get_status_batch"
        assert req["params"] == {"paths": [target]}
        return ok_response(
            req,
            {
                "mountpoint": str(mount),
                "state_token": 4,
                "items": [
                    {
                        "path": target,
                        "rel_path": "Notes/plan.md",
                        "item_id": "drv_1",
                        "kind": "file",
                        "sync_state": sync_state,
                        "display_label": display_label,
                        "available_offline": sync_state == "available_offline",
                        "has_pending_changes": sync_state == "pending_changes",
                        "has_conflict": sync_state == "conflict",
                    }
                ],
            },
        )

    _, rt = make_ipc_server(handler)
    res = run_plugin_command(
        ["./details", target],
        env_overrides={"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout) == [["Outpost Drive", expected_label]]


@pytest.mark.parametrize("sync_state", ["outside_mount", "ignored"])
def test_details_returns_empty_list_for_outside_mount_and_ignored(
    tmp_path: Path,
    make_ipc_server,
    sync_state: str,
) -> None:
    mount = tmp_path / "Outpost Drive"
    target = str(mount / ".DS_Store")

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        return ok_response(
            req,
            {
                "mountpoint": str(mount),
                "state_token": 4,
                "items": [
                    {
                        "path": target,
                        "sync_state": sync_state,
                        "display_label": "Ignored",
                        "available_offline": False,
                        "has_pending_changes": False,
                        "has_conflict": False,
                    }
                ],
            },
        )

    _, rt = make_ipc_server(handler)
    res = run_plugin_command(
        ["./details", target],
        env_overrides={"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res.returncode == 0, res.stderr
    assert json.loads(res.stdout) == []


def test_details_handles_hostile_filenames_without_shell_interpolation(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    pwn_marker = tmp_path / "pwned"
    hostile_name = f"-rf 'a\"b' `touch {pwn_marker}` $(touch {pwn_marker}) $HOME\nline2.md"
    target = str(tmp_path / "Outpost Drive" / hostile_name)

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        return ok_response(
            req,
            {
                "mountpoint": str(tmp_path / "Outpost Drive"),
                "state_token": 11,
                "items": [
                    {
                        "path": req["params"]["paths"][0],
                        "sync_state": "available_offline",
                        "display_label": "Available Offline",
                        "available_offline": True,
                        "has_pending_changes": False,
                        "has_conflict": False,
                    }
                ],
            },
        )

    srv, rt = make_ipc_server(handler)
    res = run_plugin_command(
        ["./details", target],
        env_overrides={"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res.returncode == 0, res.stderr
    assert not pwn_marker.exists(), "hostile path triggered shell execution"
    assert srv.requests[0]["params"]["paths"] == [target]
    assert json.loads(res.stdout) == [["Outpost Drive", "Available Offline"]]


def test_details_returns_empty_array_when_daemon_unreachable_or_errors(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    empty_rt = tmp_path / "no-daemon"
    empty_rt.mkdir()
    res_offline = run_plugin_command(
        ["./details", str(tmp_path / "Outpost Drive" / "doc.md")],
        env_overrides={"XDG_RUNTIME_DIR": str(empty_rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res_offline.returncode == 0
    assert json.loads(res_offline.stdout) == []

    _, rt = make_ipc_server(lambda req: err_response(req, "internal", "boom"))
    res_err = run_plugin_command(
        ["./details", str(tmp_path / "Outpost Drive" / "doc.md")],
        env_overrides={"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res_err.returncode == 0
    assert json.loads(res_err.stdout) == []

    res_no_arg = run_plugin_command(
        ["./details"],
        env_overrides={"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res_no_arg.returncode == 0
    assert json.loads(res_no_arg.stdout) == []


def test_details_handles_non_utf8_filename_gracefully(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    import os
    import subprocess
    from conftest import PLUGIN_DIR

    _, rt = make_ipc_server(lambda req: ok_response(req, {"items": []}))
    env = os.environ.copy()
    env["XDG_RUNTIME_DIR"] = str(rt)
    env.pop("OUTPOST_DRIVE_SOCKET", None)

    bad_path = os.fsencode(str(tmp_path / "Outpost Drive")) + b"/caf\xe9.txt"
    proc = subprocess.run(
        [os.fsencode(str(PLUGIN_DIR / "details")), bad_path],
        cwd=str(PLUGIN_DIR),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=5.0,
        check=False,
    )
    assert proc.returncode == 0, proc.stderr.decode("utf-8", errors="replace")
    assert json.loads(proc.stdout.decode("utf-8")) == []


"""Contract tests for the Folio `poll` command (sidebar mark, conflict badge, state token)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from conftest import ok_response, run_plugin_command


def _daemon_status(
    mountpoint: str,
    *,
    mounted: bool = True,
    signed_in: bool = True,
    locked: bool = False,
    state: str = "idle",
    online: bool = True,
    paused: bool = False,
    pending_changes_count: int = 0,
    active_transfers: int = 0,
    conflicts_count: int = 0,
    state_token: int = 1,
) -> dict[str, Any]:
    return {
        "daemon_pid": 4242,
        "version": "0.1.0",
        "mountpoint": mountpoint,
        "mounted": mounted,
        "account": {
            "signed_in": signed_in,
            "instance_url": "https://outpost.example.test" if signed_in else None,
            "user_id": "usr_1" if signed_in else None,
            "locked": locked,
            "lock_reason": "password_changed" if locked else None,
        },
        "sync": {
            "state": state,
            "online": online,
            "paused": paused,
            "cursor_seq": 10,
            "pending_changes_count": pending_changes_count,
            "active_transfers": active_transfers,
            "conflicts_count": conflicts_count,
            "state_token": state_token,
            "last_error": None,
        },
        "tray_mode": {
            "configured_mode": "auto",
            "effective_show_generic_tray": False,
            "omarchy_active": True,
            "omarchy_shell_alive": True,
            "leased_plugins": [],
        },
    }


def test_poll_when_daemon_stopped_returns_empty_if_mount_missing_and_marks_if_present(
    tmp_path: Path,
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    missing_rt = tmp_path / "no-daemon"
    missing_rt.mkdir()

    env = {
        "HOME": str(home),
        "XDG_RUNTIME_DIR": str(missing_rt),
        "XDG_CONFIG_HOME": str(home / ".config"),
        "OUTPOST_DRIVE_SOCKET": None,
        "OUTPOST_DRIVE_CONFIG": None,
    }

    res_missing = run_plugin_command(["./poll"], env_overrides=env)
    assert res_missing.returncode == 0, res_missing.stderr
    assert json.loads(res_missing.stdout) == {}

    # When ~/Outpost Drive exists on disk, keep the calm sidebar icon with actions disabled.
    (home / "Outpost Drive").mkdir()
    res_present = run_plugin_command(["./poll"], env_overrides=env)
    assert res_present.returncode == 0, res_present.stderr
    body = json.loads(res_present.stdout)
    assert "items" not in body
    assert body["places"] == [{"path": "~/Outpost Drive", "icon": "outpost-drive.svg"}]
    assert body["actions"] == []
    assert isinstance(body["state"], str) and body["state"]


def test_poll_idle_syncing_offline_conflicts_and_monotonic_state_invalidation(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    home = tmp_path / "home"
    mount = home / "Outpost Drive"
    mount.mkdir(parents=True)

    current_status: dict[str, Any] = _daemon_status(str(mount), state="idle", state_token=5)

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        assert req["v"] == 1
        assert req["method"] == "get_status"
        return ok_response(req, current_status)

    _, rt = make_ipc_server(handler)
    env = {
        "HOME": str(home),
        "XDG_RUNTIME_DIR": str(rt),
        "OUTPOST_DRIVE_SOCKET": None,
    }

    # 1. Idle (no conflicts): calm monochrome icon, no status clutter, no resolve-conflicts.
    r_idle = run_plugin_command(["./poll"], env_overrides=env)
    assert r_idle.returncode == 0, r_idle.stderr
    idle_body = json.loads(r_idle.stdout)
    assert "items" not in idle_body
    assert idle_body["places"] == [{"path": "~/Outpost Drive", "icon": "outpost-drive.svg"}]
    assert idle_body["actions"] == [
        "make-available-offline",
        "free-up-space",
        "copy-share-link",
    ]
    assert "resolve-conflicts" not in idle_body["actions"]

    # 2. Monotonic state_token bump while still idle changes raw poll stdout bytes so
    #    Folio invalidates its details cache immediately.
    current_status = _daemon_status(str(mount), state="idle", state_token=6)
    r_idle_bumped = run_plugin_command(["./poll"], env_overrides=env)
    assert r_idle_bumped.returncode == 0
    assert r_idle_bumped.stdout != r_idle.stdout
    assert json.loads(r_idle_bumped.stdout)["state"] != idle_body["state"]

    # 3. Syncing state shows short quiet status and invalidates state token.
    current_status = _daemon_status(
        str(mount), state="syncing", active_transfers=2, state_token=7
    )
    r_syncing = run_plugin_command(["./poll"], env_overrides=env)
    assert r_syncing.returncode == 0
    syncing_body = json.loads(r_syncing.stdout)
    assert syncing_body["places"] == [
        {
            "path": "~/Outpost Drive",
            "icon": "outpost-drive.svg",
            "status": "syncing",
            "tone": "quiet",
        }
    ]
    assert syncing_body["state"] != json.loads(r_idle_bumped.stdout)["state"]

    # 4. Offline state shows short quiet offline status.
    current_status = _daemon_status(
        str(mount), state="offline", online=False, state_token=8
    )
    r_offline = run_plugin_command(["./poll"], env_overrides=env)
    assert r_offline.returncode == 0
    offline_body = json.loads(r_offline.stdout)
    assert offline_body["places"] == [
        {
            "path": "~/Outpost Drive",
            "icon": "outpost-drive.svg",
            "status": "offline",
            "tone": "quiet",
        }
    ]

    # 5. Single conflict switches dynamically to warning-triangle icon + tone: "warning"
    #    and enables "resolve-conflicts" action (with NO sidebar section/items).
    current_status = _daemon_status(
        str(mount), state="idle", conflicts_count=1, state_token=9
    )
    r_one_conflict = run_plugin_command(["./poll"], env_overrides=env)
    assert r_one_conflict.returncode == 0
    one_body = json.loads(r_one_conflict.stdout)
    assert "items" not in one_body
    assert one_body["places"] == [
        {
            "path": "~/Outpost Drive",
            "icon": "outpost-drive-conflict.svg",
            "status": "1 conflict",
            "tone": "warning",
        }
    ]
    assert "resolve-conflicts" in one_body["actions"]

    # 6. Multiple conflicts (even while syncing) keep warning-triangle badge & plural status.
    current_status = _daemon_status(
        str(mount), state="syncing", conflicts_count=3, state_token=10
    )
    r_multi_conflict = run_plugin_command(["./poll"], env_overrides=env)
    assert r_multi_conflict.returncode == 0
    multi_body = json.loads(r_multi_conflict.stdout)
    assert multi_body["places"] == [
        {
            "path": "~/Outpost Drive",
            "icon": "outpost-drive-conflict.svg",
            "status": ["%1 conflicts", 3],
            "tone": "warning",
        }
    ]
    assert "resolve-conflicts" in multi_body["actions"]
    assert multi_body["state"] != one_body["state"]


def test_poll_locked_and_custom_mountpoint_outside_home(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    home = tmp_path / "home"
    home.mkdir()
    custom_mount = tmp_path / "mnt" / "Outpost Drive"
    custom_mount.mkdir(parents=True)

    status = _daemon_status(
        str(custom_mount),
        mounted=False,
        signed_in=False,
        locked=True,
        state="locked",
        online=False,
        state_token=12,
    )
    _, rt = make_ipc_server(lambda req: ok_response(req, status))
    env = {
        "HOME": str(home),
        "XDG_RUNTIME_DIR": str(rt),
        "OUTPOST_DRIVE_SOCKET": None,
    }

    res = run_plugin_command(["./poll"], env_overrides=env)
    assert res.returncode == 0, res.stderr
    body = json.loads(res.stdout)
    assert body["places"] == [
        {
            "path": str(custom_mount),
            "icon": "outpost-drive.svg",
            "status": "locked",
            "tone": "warning",
        }
    ]
    assert body["actions"] == []

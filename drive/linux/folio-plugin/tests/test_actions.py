"""Contract tests for Folio right-click context menu `action` command."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import Any

from conftest import err_response, ok_response, run_plugin_command


def _status_entry(
    path: str,
    *,
    kind: str = "file",
    sync_state: str = "online_only",
    available_offline: bool = False,
    has_pending_changes: bool = False,
    has_conflict: bool = False,
) -> dict[str, Any]:
    return {
        "path": path,
        "rel_path": os.path.basename(path),
        "item_id": f"drv_{abs(hash(path)) % 10000}",
        "kind": kind,
        "sync_state": sync_state,
        "display_label": sync_state,
        "available_offline": available_offline,
        "has_pending_changes": has_pending_changes,
        "has_conflict": has_conflict,
    }


def test_make_available_offline_single_multiselect_and_hostile_paths(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    pwn_marker = tmp_path / "pwned-offline"
    p_single = str(mount / "Report 2026.pdf")
    p_already = str(mount / "Already.md")
    p_hostile = str(
        mount / f"-rf 'q' \"dq\" `touch {pwn_marker}` $(touch {pwn_marker}) $HOME\npart2.txt"
    )

    state_map = {
        p_single: _status_entry(p_single, sync_state="online_only", available_offline=False),
        p_already: _status_entry(
            p_already, sync_state="available_offline", available_offline=True
        ),
        p_hostile: _status_entry(p_hostile, sync_state="cached", available_offline=False),
    }

    performed: list[dict[str, Any]] = []

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        if req["method"] == "get_status_batch":
            items = [state_map[p] for p in req["params"]["paths"]]
            return ok_response(req, {"mountpoint": str(mount), "state_token": 2, "items": items})
        if req["method"] == "perform_action":
            performed.append(req["params"])
            return ok_response(
                req,
                {
                    "action": req["params"]["action"],
                    "affected": len(req["params"]["paths"]),
                },
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    # 1. Single file
    r1 = run_plugin_command(["./action", "make-available-offline", p_single], env_overrides=env)
    assert r1.returncode == 0, r1.stderr
    assert json.loads(r1.stdout) == {
        "notice": ["%1 marked Available Offline.", "Report 2026.pdf"]
    }
    assert performed[-1] == {"action": "make_available_offline", "paths": [p_single]}

    # 2. Mixed multi-select with hostile filename: skips already-offline item, zero shell eval.
    r2 = run_plugin_command(
        ["./action", "make-available-offline", p_already, p_single, p_hostile],
        env_overrides=env,
    )
    assert r2.returncode == 0, r2.stderr
    assert not pwn_marker.exists(), "hostile path triggered shell execution"
    assert performed[-1] == {
        "action": "make_available_offline",
        "paths": [p_single, p_hostile],
    }
    assert json.loads(r2.stdout) == {"notice": ["%1 items marked Available Offline.", 2]}

    # 3. Already Available Offline only -> calm notice, no perform_action call.
    before_count = len(performed)
    r3 = run_plugin_command(["./action", "make-available-offline", p_already], env_overrides=env)
    assert r3.returncode == 0, r3.stderr
    assert json.loads(r3.stdout) == {"notice": "Already Available Offline."}
    assert len(performed) == before_count


def test_free_up_space_respects_pending_changes_and_mixed_multiselect(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    p_cached = str(mount / "Slides.pdf")
    p_offline = str(mount / "Notes.md")
    p_pending = str(mount / "Draft.md")
    p_online = str(mount / "Archive.zip")

    state_map = {
        p_cached: _status_entry(p_cached, sync_state="cached", available_offline=False),
        p_offline: _status_entry(
            p_offline, sync_state="available_offline", available_offline=True
        ),
        p_pending: _status_entry(
            p_pending,
            sync_state="pending_changes",
            available_offline=True,
            has_pending_changes=True,
        ),
        p_online: _status_entry(p_online, sync_state="online_only", available_offline=False),
    }

    performed: list[dict[str, Any]] = []

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        if req["method"] == "get_status_batch":
            items = [state_map[p] for p in req["params"]["paths"]]
            return ok_response(req, {"mountpoint": str(mount), "state_token": 3, "items": items})
        if req["method"] == "perform_action":
            performed.append(req["params"])
            return ok_response(
                req,
                {
                    "action": req["params"]["action"],
                    "affected": len(req["params"]["paths"]),
                },
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    # 1. Single cached item -> frees space.
    r1 = run_plugin_command(["./action", "free-up-space", p_cached], env_overrides=env)
    assert r1.returncode == 0, r1.stderr
    assert performed[-1] == {"action": "free_up_space", "paths": [p_cached]}
    assert json.loads(r1.stdout) == {"notice": ["Freed up space for %1.", "Slides.pdf"]}

    # 2. Only pending-changes item -> blocked with explicit error, zero perform_action call.
    before_count = len(performed)
    r2 = run_plugin_command(["./action", "free-up-space", p_pending], env_overrides=env)
    assert r2.returncode == 1
    assert json.loads(r2.stdout) == {
        "error": "Wait for Pending Changes to finish syncing before freeing up space."
    }
    assert len(performed) == before_count

    # 3. Mixed multi-select: evicts cached + offline items while skipping pending item.
    r3 = run_plugin_command(
        ["./action", "free-up-space", p_cached, p_offline, p_pending],
        env_overrides=env,
    )
    assert r3.returncode == 0, r3.stderr
    assert performed[-1] == {"action": "free_up_space", "paths": [p_cached, p_offline]}
    assert json.loads(r3.stdout) == {
        "notice": ["Freed space for %1 items (%2 skipped with Pending Changes).", 2, 1]
    }

    # 4. Already Online only -> calm notice, no perform_action call.
    before_count = len(performed)
    r4 = run_plugin_command(["./action", "free-up-space", p_online], env_overrides=env)
    assert r4.returncode == 0, r4.stderr
    assert json.loads(r4.stdout) == {"notice": "Already Online only."}
    assert len(performed) == before_count


def test_copy_share_link_returns_folio_copy_payload_and_handles_errors(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    pwn_marker = tmp_path / "pwned-share"
    target = str(mount / f"Q1 'Plan' $(touch {pwn_marker}).md")
    fail_mode = {"fail": False}

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        assert req["method"] == "perform_action"
        assert req["params"] == {"action": "copy_share_link", "paths": [target]}
        if fail_mode["fail"]:
            return err_response(req, "invalid_request", "offline: cannot create Share Link")
        return ok_response(
            req,
            {
                "action": "copy_share_link",
                "affected": 1,
                "share_url": "https://outpost.example.test/s/abc123",
            },
        )

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    res = run_plugin_command(["./action", "copy-share-link", target], env_overrides=env)
    assert res.returncode == 0, res.stderr
    assert not pwn_marker.exists()
    body = json.loads(res.stdout)
    assert body["copy"] == "https://outpost.example.test/s/abc123"
    assert body["notice"] == ["Share Link for %1 copied.", os.path.basename(target)]

    fail_mode["fail"] = True
    res_err = run_plugin_command(["./action", "copy-share-link", target], env_overrides=env)
    assert res_err.returncode == 1
    err_body = json.loads(res_err.stdout)
    assert "copy" not in err_body
    assert err_body["error"] == [
        "Couldn't get a Share Link for %1: %2",
        os.path.basename(target),
        "offline: cannot create Share Link",
    ]


def test_resolve_conflicts_invokes_open_ui_in_isolated_session_without_passing_paths(
    tmp_path: Path,
) -> None:
    fake_bin = tmp_path / "bin"
    fake_bin.mkdir()
    capture = tmp_path / "open-ui-call.json"
    pwn_marker = tmp_path / "pwned-conflicts"

    fake_cli = fake_bin / "outpost-drive"
    fake_cli.write_text(
        f"""#!/usr/bin/env python3
import json, os, sys
if os.environ.get("FAKE_FAIL") == "1":
    sys.stderr.write("ui binary missing\\n")
    sys.exit(1)
with open({str(capture)!r}, "w", encoding="utf-8") as fh:
    json.dump({{"argv": sys.argv[1:], "sid": os.getsid(0), "pid": os.getpid()}}, fh)
""",
        encoding="utf-8",
    )
    os.chmod(fake_cli, stat.S_IRWXU | stat.S_IRGRP | stat.S_IXGRP | stat.S_IROTH | stat.S_IXOTH)

    hostile_1 = str(tmp_path / "Outpost Drive" / f"doc $(touch {pwn_marker}).md")
    hostile_2 = str(tmp_path / "Outpost Drive" / "two 'quotes'\nline2.md")
    env = {"PATH": f"{fake_bin}:{os.environ.get('PATH', '')}"}

    res = run_plugin_command(
        ["./action", "resolve-conflicts", hostile_1, hostile_2],
        env_overrides=env,
    )
    assert res.returncode == 0, res.stderr
    assert not pwn_marker.exists()
    assert json.loads(res.stdout) == {"notice": "Opened Outpost Drive conflicts."}

    recorded = json.loads(capture.read_text(encoding="utf-8"))
    assert recorded["argv"] == ["open-ui", "--tab", "conflicts"]
    # Must start in a fresh session (setsid) so spawned UI survives Folio's process-group SIGKILL.
    assert recorded["sid"] == recorded["pid"]

    res_fail = run_plugin_command(
        ["./action", "resolve-conflicts", hostile_1],
        env_overrides={**env, "FAKE_FAIL": "1"},
    )
    assert res_fail.returncode == 1
    assert json.loads(res_fail.stdout) == {
        "error": ["Couldn't open Outpost Drive conflicts: %1", "ui binary missing"]
    }


def test_action_reports_clean_error_when_daemon_unreachable(tmp_path: Path) -> None:
    empty_rt = tmp_path / "no-daemon"
    empty_rt.mkdir()
    res = run_plugin_command(
        ["./action", "make-available-offline", str(tmp_path / "Outpost Drive" / "a.md")],
        env_overrides={"XDG_RUNTIME_DIR": str(empty_rt), "OUTPOST_DRIVE_SOCKET": None},
    )
    assert res.returncode == 1
    assert json.loads(res.stdout) == {"error": "Outpost Drive daemon is not running."}


def test_zero_and_partial_affected_counts_report_error_and_shortfall(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    p1 = str(mount / "a.md")
    p2 = str(mount / "b.md")
    mode = {"affected": 0}

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        if req["method"] == "get_status_batch":
            return ok_response(
                req,
                {
                    "mountpoint": str(mount),
                    "state_token": 5,
                    "items": [
                        _status_entry(p, sync_state="cached", available_offline=False)
                        for p in req["params"]["paths"]
                    ],
                },
            )
        if req["method"] == "perform_action":
            return ok_response(
                req,
                {"action": req["params"]["action"], "affected": mode["affected"]},
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    # Zero affected -> error (exit 1), never "0 items ..." success.
    r_zero_off = run_plugin_command(["./action", "make-available-offline", p1], env_overrides=env)
    assert r_zero_off.returncode == 1
    assert json.loads(r_zero_off.stdout) == {
        "error": ["Couldn't mark %1 Available Offline.", "a.md"]
    }

    r_zero_free = run_plugin_command(["./action", "free-up-space", p1, p2], env_overrides=env)
    assert r_zero_free.returncode == 1
    assert json.loads(r_zero_free.stdout) == {
        "error": "Couldn't free up space for selected items."
    }

    # Partial affected -> explicit X of Y notice.
    mode["affected"] = 1
    r_part_off = run_plugin_command(
        ["./action", "make-available-offline", p1, p2], env_overrides=env
    )
    assert r_part_off.returncode == 0
    assert json.loads(r_part_off.stdout) == {
        "notice": ["Marked %1 of %2 items Available Offline.", 1, 2]
    }

    r_part_free = run_plugin_command(["./action", "free-up-space", p1, p2], env_overrides=env)
    assert r_part_free.returncode == 0
    assert json.loads(r_part_free.stdout) == {
        "notice": ["Freed up space for %1 of %2 items.", 1, 2]
    }


def test_free_up_space_forwards_online_only_folders_and_blocks_conflicts(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    folder = str(mount / "Project")
    conflict_file = str(mount / "Notes.md")
    already_online = str(mount / "Remote.zip")
    cached_file = str(mount / "Doc.pdf")

    state_map = {
        folder: _status_entry(
            folder, kind="folder", sync_state="online_only", available_offline=False
        ),
        conflict_file: _status_entry(
            conflict_file,
            kind="file",
            sync_state="conflict",
            available_offline=False,
            has_conflict=True,
        ),
        already_online: _status_entry(
            already_online, kind="file", sync_state="online_only", available_offline=False
        ),
        cached_file: _status_entry(
            cached_file, kind="file", sync_state="cached", available_offline=False
        ),
    }
    performed: list[dict[str, Any]] = []

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        if req["method"] == "get_status_batch":
            items = [state_map[p] for p in req["params"]["paths"]]
            return ok_response(req, {"mountpoint": str(mount), "state_token": 6, "items": items})
        if req["method"] == "perform_action":
            performed.append(req["params"])
            return ok_response(
                req,
                {"action": req["params"]["action"], "affected": len(req["params"]["paths"])},
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    # Folder reporting online_only must still be forwarded to free cached descendants.
    r_folder = run_plugin_command(["./action", "free-up-space", folder], env_overrides=env)
    assert r_folder.returncode == 0, r_folder.stderr
    assert performed[-1] == {"action": "free_up_space", "paths": [folder]}
    assert json.loads(r_folder.stdout) == {"notice": ["Freed up space for %1.", "Project"]}

    # File in conflict returns conflict error, never "Already Online only.".
    before = len(performed)
    r_conflict = run_plugin_command(
        ["./action", "free-up-space", conflict_file], env_overrides=env
    )
    assert r_conflict.returncode == 1
    assert json.loads(r_conflict.stdout) == {
        "error": "Resolve Sync Conflicts before freeing up space."
    }
    assert len(performed) == before

    # Multi-select where only 1 item is freed uses singular wording ("1 item", not "1 items").
    r_sing = run_plugin_command(
        ["./action", "free-up-space", already_online, cached_file], env_overrides=env
    )
    assert r_sing.returncode == 0, r_sing.stderr
    assert json.loads(r_sing.stdout) == {"notice": "Freed up space for 1 item."}


def test_action_chunks_large_selections_by_byte_budget_and_handles_non_utf8(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    import subprocess
    from conftest import PLUGIN_DIR

    mount = tmp_path / "Outpost Drive"
    long_dir = "segment-" + ("x" * 200)
    # 1,200 paths (~320 KB of paths alone, > 700 KB with response metadata)
    # must be chunked across multiple IPC frames without exceeding 1 MiB.
    paths = [str(mount / long_dir / f"file-{i:04d}-{'y' * 60}.txt") for i in range(1200)]

    status_batch_calls = 0
    action_batch_calls = 0

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        nonlocal status_batch_calls, action_batch_calls
        if req["method"] == "get_status_batch":
            status_batch_calls += 1
            return ok_response(
                req,
                {
                    "mountpoint": str(mount),
                    "state_token": 7,
                    "items": [
                        _status_entry(p, sync_state="online_only", available_offline=False)
                        for p in req["params"]["paths"]
                    ],
                },
            )
        if req["method"] == "perform_action":
            action_batch_calls += 1
            return ok_response(
                req,
                {"action": req["params"]["action"], "affected": len(req["params"]["paths"])},
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    r_big = run_plugin_command(["./action", "make-available-offline", *paths], env_overrides=env)
    assert r_big.returncode == 0, r_big.stderr
    assert json.loads(r_big.stdout) == {"notice": ["%1 items marked Available Offline.", 1200]}
    assert status_batch_calls > 1, "large selection must be split across multiple status batches"
    assert action_batch_calls >= 1

    # Non-UTF-8 filename must return clean JSON error (not an uncaught UnicodeEncodeError).
    raw_env = os.environ.copy()
    raw_env["XDG_RUNTIME_DIR"] = str(rt)
    raw_env.pop("OUTPOST_DRIVE_SOCKET", None)
    bad_path = os.fsencode(str(mount)) + b"/caf\xe9.txt"
    proc = subprocess.run(
        [os.fsencode(str(PLUGIN_DIR / "action")), b"make-available-offline", bad_path],
        cwd=str(PLUGIN_DIR),
        env=raw_env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        timeout=5.0,
        check=False,
    )
    assert proc.returncode == 1
    assert json.loads(proc.stdout.decode("utf-8")) == {"error": "File name isn't valid UTF-8."}

    # Unknown action uses Folio translatable template array.
    r_unk = run_plugin_command(["./action", "bogus-op", paths[0]], env_overrides=env)
    assert r_unk.returncode == 1
    assert json.loads(r_unk.stdout) == {"error": ["Unknown action: %1", "bogus-op"]}


def test_folio_target_env_dispatches_submenu_actions(
    tmp_path: Path,
    make_ipc_server,
) -> None:
    mount = tmp_path / "Outpost Drive"
    p_file = str(mount / "Spec.md")
    performed: list[dict[str, Any]] = []

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        if req["method"] == "get_status_batch":
            return ok_response(
                req,
                {
                    "mountpoint": str(mount),
                    "state_token": 9,
                    "items": [
                        _status_entry(p, sync_state="online_only", available_offline=False)
                        for p in req["params"]["paths"]
                    ],
                },
            )
        if req["method"] == "perform_action":
            performed.append(req["params"])
            if req["params"]["action"] == "copy_share_link":
                return ok_response(
                    req,
                    {
                        "action": "copy_share_link",
                        "affected": 1,
                        "share_url": "https://outpost.example.test/s/xyz789",
                    },
                )
            return ok_response(
                req,
                {
                    "action": req["params"]["action"],
                    "affected": len(req["params"]["paths"]),
                },
            )
        raise AssertionError(f"unexpected method: {req['method']}")

    _, rt = make_ipc_server(handler)
    base_env = {"XDG_RUNTIME_DIR": str(rt), "OUTPOST_DRIVE_SOCKET": None}

    r_off = run_plugin_command(
        ["./action", p_file],
        env_overrides={**base_env, "FOLIO_TARGET": "make-available-offline"},
    )
    assert r_off.returncode == 0, r_off.stderr
    assert json.loads(r_off.stdout) == {"notice": ["%1 marked Available Offline.", "Spec.md"]}
    assert performed[-1] == {"action": "make_available_offline", "paths": [p_file]}

    r_share = run_plugin_command(
        ["./action", p_file],
        env_overrides={**base_env, "FOLIO_TARGET": "copy-share-link"},
    )
    assert r_share.returncode == 0, r_share.stderr
    assert json.loads(r_share.stdout) == {
        "copy": "https://outpost.example.test/s/xyz789",
        "notice": ["Share Link for %1 copied.", "Spec.md"],
    }


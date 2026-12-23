"""Tests for state-aware multi-select context menus, clipboard copy, Resolve Conflict…, and hostile filenames."""

from __future__ import annotations

import json
import os
import stat
from pathlib import Path
from typing import Any

import pytest

from conftest import (
    FakeFileInfo,
    find_extension_class,
    load_shim_module,
    ok_response,
    pump_glib_until,
    status_entry,
)


def _menu_daemon_handler(
    mountpoint: str,
    states: dict[str, dict[str, Any]],
    *,
    share_urls: dict[str, str] | None = None,
    performed: list[dict[str, Any]] | None = None,
):
    urls = share_urls if share_urls is not None else {}
    perf = performed if performed is not None else []

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        method = req.get("method")
        params = req.get("params") or {}
        if method == "get_status":
            return ok_response(
                req,
                {
                    "daemon_pid": 4321,
                    "version": "0.1.0",
                    "mountpoint": mountpoint,
                    "mounted": True,
                    "account": {"signed_in": True, "locked": False},
                    "sync": {
                        "state": "idle",
                        "online": True,
                        "paused": False,
                        "cursor_seq": 5,
                        "pending_changes_count": 0,
                        "active_transfers": 0,
                        "conflicts_count": 0,
                        "state_token": 1,
                    },
                    "tray_mode": {
                        "configured_mode": "auto",
                        "effective_show_generic_tray": True,
                        "omarchy_active": False,
                        "omarchy_shell_alive": False,
                        "leased_plugins": [],
                    },
                },
            )
        if method == "register_roots":
            return ok_response(
                req,
                {
                    "client_id": params.get("client_id", ""),
                    "registered": params.get("roots", []),
                    "mountpoint": mountpoint,
                },
            )
        if method == "subscribe":
            return ok_response(req, {"subscribed": params.get("events", []), "current_seq": 1})
        if method == "get_status_batch":
            items = [
                states.get(
                    p,
                    status_entry(p, "outside_mount", rel_path="", item_id=None),
                )
                for p in params.get("paths", [])
            ]
            return ok_response(req, {"mountpoint": mountpoint, "state_token": 1, "items": items})
        if method == "perform_action":
            perf.append(params)
            action = params.get("action")
            paths = params.get("paths", [])
            if action == "copy_share_link" and paths:
                return ok_response(
                    req,
                    {
                        "action": action,
                        "affected": 1,
                        "share_url": urls.get(paths[0], "https://outpost.example/s/tok_default"),
                    },
                )
            return ok_response(req, {"action": action, "affected": len(paths)})
        return ok_response(req, {})

    return handler


def _labels(items: list[Any]) -> list[str]:
    return [i.label for i in items]


def _item_by_label(items: list[Any], label: str) -> Any:
    for item in items:
        if item.label == label:
            return item
    raise AssertionError(f"Menu item {label!r} not found in {_labels(items)}")


def test_state_aware_single_and_multiselect_menu_visibility_and_execution(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_online = f"{mount}/online.txt"
    p_cached = f"{mount}/cached.txt"
    p_offline = f"{mount}/offline.txt"
    p_pending = f"{mount}/pending.txt"
    p_conflict = f"{mount}/conflict.txt"
    p_folder = f"{mount}/Projects"
    p_ignored = f"{mount}/.DS_Store"

    states = {
        mount: status_entry(mount, "cached", rel_path="", item_id=None, kind="folder"),
        p_online: status_entry(p_online, "online_only", rel_path="online.txt", item_id="drv_1"),
        p_cached: status_entry(p_cached, "cached", rel_path="cached.txt", item_id="drv_2"),
        p_offline: status_entry(
            p_offline, "available_offline", rel_path="offline.txt", item_id="drv_3"
        ),
        p_pending: status_entry(
            p_pending,
            "pending_changes",
            rel_path="pending.txt",
            item_id="drv_4",
            available_offline=True,
            has_pending_changes=True,
        ),
        p_conflict: status_entry(
            p_conflict,
            "conflict",
            rel_path="conflict.txt",
            item_id="drv_5",
            available_offline=False,
            has_conflict=True,
        ),
        f"{mount}/local_conflict_no_id.txt": status_entry(
            f"{mount}/local_conflict_no_id.txt",
            "conflict",
            rel_path="local_conflict_no_id.txt",
            item_id=None,
            available_offline=False,
            has_conflict=True,
        ),
        p_folder: status_entry(
            p_folder, "online_only", rel_path="Projects", item_id="drv_6", kind="folder"
        ),
        p_ignored: status_entry(p_ignored, "ignored", rel_path=".DS_Store", item_id=None),
    }
    performed: list[dict[str, Any]] = []
    srv = make_mock_daemon(_menu_daemon_handler(mount, states, performed=performed))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    mod, fake_ns = load_shim_module(
        monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.1", reject_versions={"4.0"}
    )
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_root = FakeFileInfo(mount, is_dir=True)
        f_online = FakeFileInfo(p_online)
        f_cached = FakeFileInfo(p_cached)
        f_offline = FakeFileInfo(p_offline)
        f_pending = FakeFileInfo(p_pending)
        f_conflict = FakeFileInfo(p_conflict)
        f_local_conflict = FakeFileInfo(f"{mount}/local_conflict_no_id.txt")
        f_folder = FakeFileInfo(p_folder, is_dir=True)
        f_ignored = FakeFileInfo(p_ignored)

        for fi in (
            f_root,
            f_online,
            f_cached,
            f_offline,
            f_pending,
            f_conflict,
            f_local_conflict,
            f_folder,
            f_ignored,
        ):
            ext.update_file_info(fi)

        pump_glib_until(lambda: len(ext._controller._status_cache) >= len(states))

        # Single-item visibility checks
        assert _labels(ext.get_file_items([f_online])) == [
            "Make Available Offline",
            "Copy Share Link",
        ]
        assert _labels(ext.get_file_items([f_cached])) == [
            "Make Available Offline",
            "Free Up Space",
            "Copy Share Link",
        ]
        assert _labels(ext.get_file_items([f_offline])) == [
            "Free Up Space",
            "Copy Share Link",
        ]
        # Pending changes blocks Free Up Space even if available_offline=True.
        assert _labels(ext.get_file_items([f_pending])) == ["Copy Share Link"]
        # Conflict with server item_id shows Resolve Conflict… + Copy Share Link (blocks Free Up Space).
        assert _labels(ext.get_file_items([f_conflict])) == [
            "Make Available Offline",
            "Copy Share Link",
            "Resolve Conflict…",
        ]
        # Conflict WITHOUT server item_id hides Copy Share Link (matches daemon.rs:1614).
        assert _labels(ext.get_file_items([f_local_conflict])) == [
            "Make Available Offline",
            "Resolve Conflict…",
        ]
        assert _labels(ext.get_file_items([f_folder])) == [
            "Make Available Offline",
            "Copy Share Link",
        ]
        assert ext.get_file_items([f_ignored]) == []

        # Background items: mount root without conflict -> empty; subfolder -> state-aware.
        assert ext.get_background_items(f_root) == []
        assert _labels(ext.get_background_items(f_folder)) == [
            "Make Available Offline",
            "Copy Share Link",
        ]
        # 2-arg (window, folder) signature also works identically.
        assert _labels(ext.get_background_items(object(), f_folder)) == [
            "Make Available Offline",
            "Copy Share Link",
        ]

        # Multi-select: Copy Share Link MUST be hidden; Make Available Offline + Free Up Space
        # filter strictly to eligible paths!
        mixed = ext.get_file_items([f_online, f_cached, f_offline, f_pending, f_conflict])
        assert _labels(mixed) == [
            "Make Available Offline",
            "Free Up Space",
            "Resolve Conflict…",
        ]

        _item_by_label(mixed, "Make Available Offline").activate()
        pump_glib_until(lambda: len(performed) >= 1)
        assert performed[0]["action"] == "make_available_offline"
        assert set(performed[0]["paths"]) == {p_online, p_cached, p_conflict}

        _item_by_label(mixed, "Free Up Space").activate()
        pump_glib_until(lambda: len(performed) >= 2)
        assert performed[1]["action"] == "free_up_space"
        # Only cached + offline are clean & evictable (pending, conflict, online_only excluded!).
        assert set(performed[1]["paths"]) == {p_cached, p_offline}
    finally:
        ext.close()


def test_copy_share_link_uses_clipboard_helper_stdin_without_shell_injection(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    hostile_name = "quote's \"doc\"; $(touch pwn) `id` #hash ?q=1 %20.md"
    p_hostile = f"{mount}/{hostile_name}"
    hostile_url = "https://outpost.example/s/abc'def; $(touch /tmp/should-not-run)"

    states = {
        p_hostile: status_entry(
            p_hostile, "online_only", rel_path=hostile_name, item_id="drv_hostile"
        )
    }
    performed: list[dict[str, Any]] = []
    srv = make_mock_daemon(
        _menu_daemon_handler(
            mount, states, share_urls={p_hostile: hostile_url}, performed=performed
        )
    )
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    # Install a fake `wl-copy` binary on PATH that records argv and stdin to a JSON file.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    capture_file = tmp_path / "wl_copy_capture.json"
    wl_copy = bin_dir / "wl-copy"
    wl_copy.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        f"dst = {str(capture_file)!r}\n"
        "tmp = dst + '.tmp'\n"
        "with open(tmp, 'w', encoding='utf-8') as fh:\n"
        "    json.dump({'argv': sys.argv[1:], 'stdin': sys.stdin.read()}, fh)\n"
        "os.replace(tmp, dst)\n",
        encoding="utf-8",
    )
    wl_copy.chmod(stat.S_IRWXU)

    monkeypatch.setenv("WAYLAND_DISPLAY", "wayland-0")
    monkeypatch.delenv("DISPLAY", raising=False)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ.get('PATH', '')}")

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nemo.py", "Nemo", "3.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_hostile = FakeFileInfo(p_hostile)
        ext.update_file_info(f_hostile)
        pump_glib_until(lambda: p_hostile in ext._controller._status_cache)

        items = ext.get_file_items(object(), [f_hostile])
        _item_by_label(items, "Copy Share Link").activate()

        pump_glib_until(lambda: capture_file.exists())
        captured = json.loads(capture_file.read_text(encoding="utf-8"))
        assert captured["argv"] == []
        assert captured["stdin"] == hostile_url
        assert performed[-1] == {"action": "copy_share_link", "paths": [p_hostile]}
        assert not Path("/tmp/should-not-run").exists()
    finally:
        ext.close()


def test_resolve_conflict_spawns_open_ui_conflicts_in_new_session_without_paths(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_conflict = f"{mount}/report; $(id).docx"
    states = {
        p_conflict: status_entry(
            p_conflict, "conflict", rel_path="report; $(id).docx", item_id="drv_c1"
        )
    }
    srv = make_mock_daemon(_menu_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    # Install a fake `outpost-drive` executable on PATH to verify exact argv + start_new_session.
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    capture_file = tmp_path / "open_ui_capture.json"
    fake_cli = bin_dir / "outpost-drive"
    fake_cli.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        f"dst = {str(capture_file)!r}\n"
        "tmp = dst + '.tmp'\n"
        "with open(tmp, 'w', encoding='utf-8') as fh:\n"
        "    json.dump({'argv': sys.argv[1:], 'pid': os.getpid(), 'sid': os.getsid(0)}, fh)\n"
        "os.replace(tmp, dst)\n",
        encoding="utf-8",
    )
    fake_cli.chmod(stat.S_IRWXU)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ.get('PATH', '')}")

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_caja.py", "Caja", "2.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_conflict = FakeFileInfo(p_conflict)
        ext.update_file_info(f_conflict)
        pump_glib_until(lambda: p_conflict in ext._controller._status_cache)

        items = ext.get_file_items(object(), [f_conflict])
        _item_by_label(items, "Resolve Conflict…").activate()

        pump_glib_until(lambda: capture_file.exists())
        captured = json.loads(capture_file.read_text(encoding="utf-8"))
        assert captured["argv"] == ["open-ui", "--tab", "conflicts"]
        # start_new_session=True makes the spawned process its own session leader.
        assert captured["sid"] == captured["pid"]
        assert captured["sid"] != os.getsid(0)
    finally:
        ext.close()


def test_gdk4_clipboard_used_when_display_available(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    import sys
    import types

    from conftest import EXTENSION_DIR

    if str(EXTENSION_DIR) not in sys.path:
        sys.path.insert(0, str(EXTENSION_DIR))
    import outpost_drive_fm as fm

    copied: list[str] = []

    class _FakeClipboard:
        def set(self, text: str) -> None:
            copied.append(text)

    class _FakeDisplay:
        def get_clipboard(self) -> _FakeClipboard:
            return _FakeClipboard()

    class _FakeGdkDisplay:
        @staticmethod
        def get_default() -> _FakeDisplay:
            return _FakeDisplay()

    fake_gdk = types.ModuleType("gi.repository.Gdk")
    fake_gdk.Display = _FakeGdkDisplay  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "gi.repository.Gdk", fake_gdk)
    import gi.repository as gi_repo

    monkeypatch.setattr(gi_repo, "Gdk", fake_gdk, raising=False)

    assert fm.copy_text_to_clipboard("https://outpost.example/s/xyz") is True
    assert copied == ["https://outpost.example/s/xyz"]


def test_gdk3_clipboard_and_xclip_fallback_and_uri_only_fileinfo(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    import sys
    import types

    from conftest import EXTENSION_DIR

    if str(EXTENSION_DIR) not in sys.path:
        sys.path.insert(0, str(EXTENSION_DIR))
    import outpost_drive_fm as fm

    # 1. GTK3 clipboard path (Nemo 3.0 / Caja 2.0)
    gtk3_copied: list[tuple[str, int, bool]] = []

    class _FakeGtk3Clipboard:
        def set_text(self, text: str, length: int) -> None:
            gtk3_copied.append((text, length, False))

        def store(self) -> None:
            raise AssertionError("GTK3 clipboard.store() must not be called (can block UI thread)")

    class _FakeGtk3Display:
        pass

    class _FakeGdk3Display:
        @staticmethod
        def get_default() -> _FakeGtk3Display:
            return _FakeGtk3Display()

    fake_gdk3 = types.ModuleType("gi.repository.Gdk")
    fake_gdk3.Display = _FakeGdk3Display  # type: ignore[attr-defined]
    fake_gdk3.SELECTION_CLIPBOARD = "CLIPBOARD"  # type: ignore[attr-defined]
    fake_gtk3 = types.ModuleType("gi.repository.Gtk")

    class _FakeGtkClipboardCls:
        @staticmethod
        def get(selection: str) -> _FakeGtk3Clipboard:
            assert selection == "CLIPBOARD"
            return _FakeGtk3Clipboard()

    fake_gtk3.Clipboard = _FakeGtkClipboardCls  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "gi.repository.Gdk", fake_gdk3)
    monkeypatch.setitem(sys.modules, "gi.repository.Gtk", fake_gtk3)

    assert fm.copy_text_to_clipboard("https://outpost.example/s/gtk3") is True
    assert gtk3_copied == [("https://outpost.example/s/gtk3", -1, False)]

    # 2. X11 xclip fallback when Gdk has no default display
    class _NoDisplay:
        @staticmethod
        def get_default():
            return None

    fake_gdk_none = types.ModuleType("gi.repository.Gdk")
    fake_gdk_none.Display = _NoDisplay  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "gi.repository.Gdk", fake_gdk_none)
    monkeypatch.delenv("WAYLAND_DISPLAY", raising=False)
    monkeypatch.setenv("DISPLAY", ":99")

    bin_dir = tmp_path / "x11bin"
    bin_dir.mkdir()
    xclip_out = tmp_path / "xclip_capture.json"
    fake_xclip = bin_dir / "xclip"
    fake_xclip.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        f"dst = {str(xclip_out)!r}\n"
        "tmp = dst + '.tmp'\n"
        "with open(tmp, 'w', encoding='utf-8') as fh:\n"
        "    json.dump({'argv': sys.argv[1:], 'stdin': sys.stdin.read()}, fh)\n"
        "os.replace(tmp, dst)\n",
        encoding="utf-8",
    )
    fake_xclip.chmod(stat.S_IRWXU)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ.get('PATH', '')}")

    assert fm.copy_text_to_clipboard("https://outpost.example/s/x11") is True
    pump_glib_until(lambda: xclip_out.exists())
    xclip_data = json.loads(xclip_out.read_text(encoding="utf-8"))
    assert xclip_data == {
        "argv": ["-selection", "clipboard"],
        "stdin": "https://outpost.example/s/x11",
    }

    # 3. URI-only FileInfo (get_location() -> None) + conflicted mount-root background item
    mount = str(tmp_path / "Outpost Drive")
    p_space = f"{mount}/My Notes/Q1 Plan.md"
    states = {
        mount: status_entry(
            mount, "conflict", rel_path="", item_id=None, kind="folder", has_conflict=True
        ),
        p_space: status_entry(p_space, "available_offline", rel_path="My Notes/Q1 Plan.md"),
    }
    srv = make_mock_daemon(_menu_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_uri_only = FakeFileInfo(
            p_space,
            use_location=False,
            on_invalidate=lambda fi: ext.update_file_info(fi),
        )
        f_root = FakeFileInfo(mount, is_dir=True)
        ext.update_file_info(f_uri_only)
        ext.update_file_info(f_root)

        pump_glib_until(
            lambda: f_uri_only.emblems == ["emblem-outpost-available-offline-symbolic"]
            and mount in ext._controller._status_cache
        )
        # Mount root with conflicts exposes Resolve Conflict… only (no Copy Share Link).
        assert _labels(ext.get_background_items(f_root)) == ["Resolve Conflict…"]
    finally:
        ext.close()

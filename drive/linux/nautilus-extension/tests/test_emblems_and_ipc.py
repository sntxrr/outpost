"""Tests for non-blocking GLib IPC, emblem mapping, cache pruning, push invalidation, and reconnect.

Exercises the real `GLib.MainLoop` + `GLib.io_add_watch` over real AF_UNIX NDJSON sockets
with zero `time.sleep` calls.
"""

from __future__ import annotations

import gc
from pathlib import Path
from typing import Any

import pytest

from conftest import (
    FakeFileInfo,
    MockDaemonServer,
    find_extension_class,
    load_shim_module,
    ok_response,
    pump_glib_until,
    status_entry,
)


def _standard_daemon_handler(
    mountpoint: str,
    states: dict[str, dict[str, Any]],
    *,
    mounted: list[bool] | None = None,
    state_token: list[int] | None = None,
):
    is_mounted = mounted if mounted is not None else [True]
    tok = state_token if state_token is not None else [1]

    def handler(req: dict[str, Any]) -> dict[str, Any]:
        method = req.get("method")
        params = req.get("params") or {}
        if method == "get_status":
            return ok_response(
                req,
                {
                    "daemon_pid": 1234,
                    "version": "0.1.0",
                    "mountpoint": mountpoint,
                    "mounted": is_mounted[0],
                    "account": {"signed_in": True, "locked": False},
                    "sync": {
                        "state": "idle",
                        "online": True,
                        "paused": False,
                        "cursor_seq": 10,
                        "pending_changes_count": 0,
                        "active_transfers": 0,
                        "conflicts_count": 0,
                        "state_token": tok[0],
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
            return ok_response(
                req,
                {
                    "subscribed": params.get("events", []),
                    "current_seq": 1,
                },
            )
        if method == "get_status_batch":
            items = []
            for p in params.get("paths", []):
                if p in states:
                    items.append(states[p])
                else:
                    items.append(
                        status_entry(
                            p,
                            "outside_mount",
                            rel_path="",
                            item_id=None,
                        )
                    )
            return ok_response(
                req,
                {
                    "mountpoint": mountpoint,
                    "state_token": tok[0],
                    "items": items,
                },
            )
        return ok_response(req, {})

    return handler


def test_emblem_mapping_matches_ticket_1298_contract() -> None:
    import sys

    from conftest import EXTENSION_DIR

    if str(EXTENSION_DIR) not in sys.path:
        sys.path.insert(0, str(EXTENSION_DIR))
    import outpost_drive_fm as fm

    expected = [
        ("online_only", "emblem-outpost-online-only", "emblem-outpost-online-only-symbolic"),
        ("downloading", "emblem-outpost-downloading", "emblem-outpost-downloading-symbolic"),
        ("uploading", "emblem-outpost-uploading", "emblem-outpost-uploading-symbolic"),
        ("pending_changes", "emblem-outpost-uploading", "emblem-outpost-uploading-symbolic"),
        (
            "available_offline",
            "emblem-outpost-available-offline",
            "emblem-outpost-available-offline-symbolic",
        ),
        ("conflict", "emblem-outpost-conflict", "emblem-outpost-conflict-symbolic"),
        ("error", "emblem-outpost-conflict", "emblem-outpost-conflict-symbolic"),
        ("cached", None, None),
        ("ignored", None, None),
        ("outside_mount", None, None),
    ]
    for state, canonical, symbolic in expected:
        assert fm.emblem_for_state(state, symbolic=False) == canonical
        assert fm.emblem_for_state(state, symbolic=True) == symbolic

    assert fm.emblem_for_state("unknown_future_state", symbolic=True) is None
    assert fm.emblem_for_state(None, symbolic=True) is None


def test_handshake_zero_ipc_outside_mount_batched_emblems_and_live_push_invalidation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_online = f"{mount}/Notes/plan.md"
    p_cached = f"{mount}/Photos/cat.jpg"
    p_offline = f"{mount}/Docs/spec.pdf"
    p_conflict = f"{mount}/Docs/budget.xlsx"
    p_outside = str(tmp_path / "Elsewhere/secret.txt")

    states = {
        p_online: status_entry(p_online, "online_only", rel_path="Notes/plan.md"),
        p_cached: status_entry(p_cached, "cached", rel_path="Photos/cat.jpg"),
        p_offline: status_entry(p_offline, "available_offline", rel_path="Docs/spec.pdf"),
        p_conflict: status_entry(p_conflict, "conflict", rel_path="Docs/budget.xlsx"),
    }
    state_token = [1]
    srv: MockDaemonServer = make_mock_daemon(
        _standard_daemon_handler(mount, states, state_token=state_token)
    )
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    mod, fake_ns = load_shim_module(
        monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.1", reject_versions={"4.0"}
    )
    ext = find_extension_class(mod, fake_ns)()
    try:
        # 1. Wait for async connect + get_status + register_roots + subscribe handshake.
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        reg_reqs = [r for r in srv.requests if r.get("method") == "register_roots"]
        assert reg_reqs[-1]["params"]["roots"] == [mount]
        # Handshake MUST subscribe before get_status so startup mount transitions
        # are never missed, then register_roots narrows the subscription root filter.
        handshake_methods = [r.get("method") for r in srv.requests[:3]]
        assert handshake_methods == ["subscribe", "get_status", "register_roots"]

        # 2. Non-Outpost paths & non-file:// URIs must generate ZERO IPC traffic.
        before_count = len(srv.requests)
        f_outside = FakeFileInfo(p_outside)
        f_trash = FakeFileInfo(uri="trash:///foo.txt", scheme="trash")
        ext.update_file_info(f_outside)
        ext.update_file_info(f_trash)
        # Pump one idle turn to prove no batch was scheduled.
        done_tick = [False]
        from gi.repository import GLib

        GLib.idle_add(lambda: (done_tick.__setitem__(0, True), False)[1])
        pump_glib_until(lambda: done_tick[0])
        assert len(srv.requests) == before_count
        assert f_outside.emblems == []
        assert f_trash.emblems == []

        # 3. Browse 4 in-mount files: coalesced into ONE get_status_batch call.
        def _reapply(fi: FakeFileInfo) -> None:
            ext.update_file_info(fi)

        f_online = FakeFileInfo(p_online, on_invalidate=_reapply)
        f_cached = FakeFileInfo(p_cached, on_invalidate=_reapply)
        f_offline = FakeFileInfo(p_offline, on_invalidate=_reapply)
        f_conflict = FakeFileInfo(p_conflict, on_invalidate=_reapply)

        for fi in (f_online, f_cached, f_offline, f_conflict):
            ext.update_file_info(fi)

        pump_glib_until(
            lambda: (
                f_online.emblems == ["emblem-outpost-online-only-symbolic"]
                and f_offline.emblems == ["emblem-outpost-available-offline-symbolic"]
                and f_conflict.emblems == ["emblem-outpost-conflict-symbolic"]
            )
        )
        # Cached file MUST carry NO badge.
        assert f_cached.emblems == []
        batch_reqs = [r for r in srv.requests if r.get("method") == "get_status_batch"]
        assert len(batch_reqs) == 1
        assert set(batch_reqs[0]["params"]["paths"]) == {
            p_online,
            p_cached,
            p_offline,
            p_conflict,
        }

        # 4. Live push event (`item_status_changed`) transitions online_only -> uploading -> cached.
        states[p_online] = status_entry(p_online, "uploading", rel_path="Notes/plan.md")
        state_token[0] = 2
        srv.push_event("item_status_changed", {"state_token": 2, "paths": [p_online]})
        pump_glib_until(lambda: f_online.emblems == ["emblem-outpost-uploading-symbolic"])

        # Transition uploading -> cached clears badge via invalidate_extension_info()!
        prev_inv = f_online.invalidation_count
        states[p_online] = status_entry(p_online, "cached", rel_path="Notes/plan.md")
        state_token[0] = 3
        srv.push_event("item_status_changed", {"state_token": 3, "paths": [p_online]})
        pump_glib_until(
            lambda: f_online.invalidation_count > prev_inv and f_online.emblems == []
        )

        # 5. `resync_required` refreshes all live tracked files!
        states[p_cached] = status_entry(p_cached, "downloading", rel_path="Photos/cat.jpg")
        state_token[0] = 4
        srv.push_event("resync_required", {"skipped": 12})
        pump_glib_until(lambda: f_cached.emblems == ["emblem-outpost-downloading-symbolic"])
    finally:
        ext.close()


def test_is_gone_and_weakref_pruning_prevents_memory_leaks_and_skips_gone_invalidation(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_keep = f"{mount}/keep.txt"
    p_gone = f"{mount}/deleted.txt"
    p_gc = f"{mount}/navigated_away.txt"

    states = {
        p_keep: status_entry(p_keep, "online_only", rel_path="keep.txt"),
        p_gone: status_entry(p_gone, "online_only", rel_path="deleted.txt"),
        p_gc: status_entry(p_gc, "online_only", rel_path="navigated_away.txt"),
    }
    srv = make_mock_daemon(_standard_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nemo.py", "Nemo", "3.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_keep = FakeFileInfo(p_keep, on_invalidate=lambda fi: ext.update_file_info(fi))
        f_gone = FakeFileInfo(p_gone, on_invalidate=lambda fi: ext.update_file_info(fi))
        f_gc: FakeFileInfo | None = FakeFileInfo(p_gc)

        ext.update_file_info(f_keep)
        ext.update_file_info(f_gone)
        ext.update_file_info(f_gc)
        pump_glib_until(lambda: f_keep.emblems == ["emblem-outpost-online-only-symbolic"])
        pump_glib_until(lambda: f_gone.emblems == ["emblem-outpost-online-only-symbolic"])

        # Mark f_gone as gone and drop strong ref to f_gc (simulating directory navigation).
        gone_inv_before = f_gone.invalidation_count
        f_gone.mark_gone()
        f_gc = None
        gc.collect()

        # Push update for both keep & gone; gone must be pruned and NEVER invalidated again.
        states[p_keep] = status_entry(p_keep, "available_offline", rel_path="keep.txt")
        states[p_gone] = status_entry(p_gone, "conflict", rel_path="deleted.txt")
        srv.push_event("item_status_changed", {"state_token": 2, "paths": [p_keep, p_gone]})
        pump_glib_until(lambda: f_keep.emblems == ["emblem-outpost-available-offline-symbolic"])

        assert f_gone.invalidation_count == gone_inv_before
        ext._controller.prune_gone_files()
        assert p_keep in ext._controller._tracked_files
        assert p_gone not in ext._controller._tracked_files
        assert p_gone not in ext._controller._status_cache
        assert p_gc not in ext._controller._tracked_files
        assert p_gc not in ext._controller._status_cache
    finally:
        ext.close()


def test_clean_reconnect_and_emblem_recovery_on_daemon_restart(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_doc = f"{mount}/report.md"
    states = {p_doc: status_entry(p_doc, "online_only", rel_path="report.md")}

    srv = make_mock_daemon(_standard_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))
    # Speed up backoff solely for deterministic fast CI (still uses real GLib.timeout_add).
    monkeypatch.setenv("OUTPOST_DRIVE_IPC_INITIAL_BACKOFF_MS", "25")

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_caja.py", "Caja", "2.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )

        f_doc = FakeFileInfo(p_doc, on_invalidate=lambda fi: ext.update_file_info(fi))
        ext.update_file_info(f_doc)
        pump_glib_until(lambda: f_doc.emblems == ["emblem-outpost-online-only-symbolic"])

        # Stop daemon -> emblems clear cleanly on disconnect!
        srv.stop(unlink_socket=True)
        pump_glib_until(lambda: f_doc.emblems == [])

        # Restart daemon with updated state -> extension reconnects and restores emblem!
        states[p_doc] = status_entry(p_doc, "available_offline", rel_path="report.md")
        srv.requests.clear()
        srv.start()
        pump_glib_until(lambda: f_doc.emblems == ["emblem-outpost-available-offline-symbolic"])
        assert srv.connection_count >= 2
    finally:
        ext.close()


def test_oversized_frame_disconnects_cleanly_and_recovers(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    mount = str(tmp_path / "Outpost Drive")
    p_doc = f"{mount}/a.txt"
    states = {p_doc: status_entry(p_doc, "online_only", rel_path="a.txt")}

    srv = make_mock_daemon(_standard_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))
    monkeypatch.setenv("OUTPOST_DRIVE_IPC_INITIAL_BACKOFF_MS", "25")

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"get_status", "register_roots", "subscribe"}
        )
        initial_conns = srv.connection_count

        # Send a frame exceeding MAX_FRAME_BYTES (1 MiB) without newline.
        srv.push_raw(b"x" * (1024 * 1024 + 64))
        pump_glib_until(lambda: srv.connection_count > initial_conns)

        # After reconnecting cleanly, emblems still work!
        f_doc = FakeFileInfo(p_doc, on_invalidate=lambda fi: ext.update_file_info(fi))
        ext.update_file_info(f_doc)
        pump_glib_until(lambda: f_doc.emblems == ["emblem-outpost-online-only-symbolic"])
    finally:
        ext.close()


def test_real_gobject_fileinfo_survives_dropped_python_wrapper_and_prunes_on_destroy(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    """Regression test for Critic #1: PyGObject drops transient Python wrappers after
    `update_file_info` returns while the C `FileInfo` GObject remains alive in the
    file manager. `GObject.Object.weak_ref()` must track the underlying GObject."""
    import gi

    gi.require_version("Gio", "2.0")
    from gi.repository import Gio, GObject

    mount = str(tmp_path / "Outpost Drive")
    p_conflict = f"{mount}/conflict.md"
    p_online = f"{mount}/notes.md"
    states = {
        p_conflict: status_entry(
            p_conflict, "conflict", rel_path="conflict.md", item_id="drv_c"
        ),
        p_online: status_entry(
            p_online, "online_only", rel_path="notes.md", item_id="drv_o"
        ),
    }
    srv = make_mock_daemon(_standard_daemon_handler(mount, states))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))

    mod, fake_ns = load_shim_module(
        monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.1", reject_versions={"4.0"}
    )
    ext = find_extension_class(mod, fake_ns)()

    emblems_by_path: dict[str, list[str]] = {p_conflict: [], p_online: []}
    inv_counts: dict[str, int] = {p_conflict: 0, p_online: 0}

    # Attach real FileInfo-like methods onto real Gio.File GObjects held only by a
    # C-owned Gio.ListStore so Python wrappers are genuinely collected between calls.
    store = Gio.ListStore.new(GObject.Object)

    class _GObjectFileInfo(GObject.Object):
        def __init__(self, path: str) -> None:
            super().__init__()
            self._path = path
            self._gone = False

        def get_uri_scheme(self) -> str:
            return "file"

        def get_location(self) -> Gio.File:
            return Gio.File.new_for_path(self._path)

        def is_directory(self) -> bool:
            return False

        def is_gone(self) -> bool:
            return self._gone

        def add_emblem(self, name: str) -> None:
            emblems_by_path[self._path].append(name)

        def invalidate_extension_info(self) -> None:
            inv_counts[self._path] += 1
            emblems_by_path[self._path].clear()
            ext.update_file_info(self)

    try:
        pump_glib_until(
            lambda: {r.get("method") for r in srv.requests}
            >= {"subscribe", "get_status", "register_roots"}
        )

        # Keep GObjects alive ONLY in C-backed Gio.ListStore; drop all Python refs!
        for path in (p_conflict, p_online):
            obj = _GObjectFileInfo(path)
            store.append(obj)
            ext.update_file_info(obj)
            # Repeated update_file_info must deduplicate to 1 tracked ref per file.
            ext.update_file_info(obj)
            del obj
        gc.collect()

        assert len(ext._controller._tracked_files[p_conflict]) == 1
        assert len(ext._controller._tracked_files[p_online]) == 1

        pump_glib_until(
            lambda: emblems_by_path[p_conflict] == ["emblem-outpost-conflict-symbolic"]
            and emblems_by_path[p_online] == ["emblem-outpost-online-only-symbolic"]
        )

        # Menu for conflicted GObject file exposes Resolve Conflict… immediately.
        conflict_obj = store.get_item(0)
        labels = [item.label for item in ext.get_file_items([conflict_obj])]
        assert "Resolve Conflict…" in labels
        del conflict_obj
        gc.collect()

        # Destroy the underlying GObjects by emptying the C store -> pruned cleanly!
        store.remove_all()
        gc.collect()
        ext._controller.prune_gone_files()
        assert p_conflict not in ext._controller._tracked_files
        assert p_online not in ext._controller._tracked_files
        assert p_conflict not in ext._controller._status_cache
    finally:
        store.remove_all()
        ext.close()


def test_status_changed_counts_daemon_restart_token_reset_and_partial_batch_token(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    """Regression tests for Critic #2, #3, #6, and #7."""
    mount = str(tmp_path / "Outpost Drive")
    p_a = f"{mount}/a.md"
    p_b = f"{mount}/b.md"
    states = {
        p_a: status_entry(p_a, "uploading", rel_path="a.md", item_id="drv_a"),
        p_b: status_entry(p_b, "online_only", rel_path="b.md", item_id="drv_b"),
    }
    state_token = [500]
    fail_first_get_status = [True]

    base_handler = _standard_daemon_handler(mount, states, state_token=state_token)

    def flaky_startup_handler(req: dict[str, Any]) -> dict[str, Any]:
        # Critic #7: first get_status fails -> client must disconnect & retry cleanly.
        if req.get("method") == "get_status" and fail_first_get_status[0]:
            fail_first_get_status[0] = False
            return {
                "v": 1,
                "id": req.get("id"),
                "ok": False,
                "error": {"code": "not_ready", "message": "starting up"},
            }
        return base_handler(req)

    srv = make_mock_daemon(flaky_startup_handler)
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))
    monkeypatch.setenv("OUTPOST_DRIVE_IPC_INITIAL_BACKOFF_MS", "20")

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        # Critic #7: recovers automatically from failed initial get_status.
        pump_glib_until(lambda: ext._controller.mountpoint == mount and ext._controller.mounted)
        assert srv.connection_count >= 2

        f_a = FakeFileInfo(p_a, on_invalidate=lambda fi: ext.update_file_info(fi))
        f_b = FakeFileInfo(p_b, on_invalidate=lambda fi: ext.update_file_info(fi))
        ext.update_file_info(f_a)
        ext.update_file_info(f_b)
        pump_glib_until(
            lambda: f_a.emblems == ["emblem-outpost-uploading-symbolic"]
            and f_b.emblems == ["emblem-outpost-online-only-symbolic"]
        )

        # Critic #2: `status_changed` with SAME state_token (500) but conflicts_count 0 -> 1
        # MUST refresh badges (uploading -> conflict).
        states[p_a] = status_entry(p_a, "conflict", rel_path="a.md", item_id="drv_a")
        srv.push_event(
            "status_changed",
            {
                "state": "idle",
                "mounted": True,
                "state_token": 500,
                "pending_changes_count": 0,
                "conflicts_count": 1,
            },
        )
        pump_glib_until(lambda: f_a.emblems == ["emblem-outpost-conflict-symbolic"])

        # Critic #6: A partial get_status_batch (for p_c) returning state_token=501 MUST NOT
        # prevent a subsequent status_changed(state_token=501) from refreshing p_b!
        p_c = f"{mount}/c.md"
        states[p_c] = status_entry(p_c, "available_offline", rel_path="c.md", item_id="drv_c")
        states[p_b] = status_entry(p_b, "available_offline", rel_path="b.md", item_id="drv_b")
        state_token[0] = 501
        f_c = FakeFileInfo(p_c, on_invalidate=lambda fi: ext.update_file_info(fi))
        ext.update_file_info(f_c)
        pump_glib_until(lambda: f_c.emblems == ["emblem-outpost-available-offline-symbolic"])

        srv.push_event(
            "status_changed",
            {
                "state": "idle",
                "mounted": True,
                "state_token": 501,
                "pending_changes_count": 0,
                "conflicts_count": 1,
            },
        )
        pump_glib_until(lambda: f_b.emblems == ["emblem-outpost-available-offline-symbolic"])

        # Critic #3: Daemon restarts with state_token reset to 1 -> then advances to 2.
        srv.stop(unlink_socket=True)
        pump_glib_until(lambda: f_b.emblems == [])

        state_token[0] = 1
        states[p_b] = status_entry(p_b, "online_only", rel_path="b.md", item_id="drv_b")
        srv.start()
        pump_glib_until(lambda: f_b.emblems == ["emblem-outpost-online-only-symbolic"])

        state_token[0] = 2
        states[p_b] = status_entry(p_b, "downloading", rel_path="b.md", item_id="drv_b")
        srv.push_event(
            "status_changed",
            {
                "state": "syncing",
                "mounted": True,
                "state_token": 2,
                "pending_changes_count": 0,
                "conflicts_count": 1,
            },
        )
        pump_glib_until(lambda: f_b.emblems == ["emblem-outpost-downloading-symbolic"])
    finally:
        ext.close()


def test_tracked_cache_eviction_stays_bounded_without_full_scan_per_insert(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    make_mock_daemon,
) -> None:
    """Regression test for Critic #4: inserting past MAX_CACHE_ENTRIES evicts in O(1)."""
    import sys

    from conftest import EXTENSION_DIR

    if str(EXTENSION_DIR) not in sys.path:
        sys.path.insert(0, str(EXTENSION_DIR))
    import outpost_drive_fm as fm

    mount = str(tmp_path / "Outpost Drive")
    srv = make_mock_daemon(_standard_daemon_handler(mount, {}))
    monkeypatch.setenv("OUTPOST_DRIVE_SOCKET", str(srv.sock_path))
    monkeypatch.setattr(fm, "MAX_CACHE_ENTRIES", 64)
    monkeypatch.setattr(fm, "PRUNE_INTERVAL_INSERTIONS", 32)

    mod, fake_ns = load_shim_module(monkeypatch, "outpost_drive_nautilus.py", "Nautilus", "4.0")
    ext = find_extension_class(mod, fake_ns)()
    try:
        pump_glib_until(lambda: ext._controller.mountpoint == mount)

        prune_calls = 0
        orig_prune = ext._controller.prune_gone_files

        def counting_prune() -> None:
            nonlocal prune_calls
            prune_calls += 1
            orig_prune()

        monkeypatch.setattr(ext._controller, "prune_gone_files", counting_prune)

        refs = [FakeFileInfo(f"{mount}/file_{i}.txt") for i in range(120)]
        for fi in refs:
            ext._controller._track_file(fi._path, fi)

        assert len(ext._controller._tracked_files) <= 64
        # Must NOT prune on every insertion past cap (at most 120 // 32 == 3 full prunes).
        assert prune_calls <= 4
    finally:
        ext.close()

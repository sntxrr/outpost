"""Shared test fixtures for Outpost Drive Nautilus/Nemo/Caja extension tests.

Provides:
- Realistic fake `gi.repository` file-manager namespaces for:
  - GNOME Nautilus 4.0 (`get_file_items(files)`, `get_background_items(folder)`)
  - GNOME Nautilus 4.1 / Nautilus 49 (rejects `gi.require_version('Nautilus', '4.0')`!)
  - Cinnamon Nemo 3.0 (`get_file_items(window, files)`, `get_background_items(window, folder)`)
  - MATE Caja 2.0 (`get_file_items(window, files)`, `get_background_items(window, folder)`)
- Real non-blocking Unix-domain socket mock NDJSON daemon speaking `outpost-drive-ipc` v1,
  with push event broadcasting (`item_status_changed`, `status_changed`,
  `conflicts_changed`, `resync_required`) and clean stop/restart support.
- Deterministic event-driven `GLib.MainLoop` driver (zero `time.sleep` waits!).
"""

from __future__ import annotations

import importlib.util
import json
import os
import socket
import sys
import threading
import types
import warnings
from pathlib import Path
from typing import Any, Callable
from urllib.parse import quote

import gi
import pytest

gi.require_version("GLib", "2.0")
gi.require_version("GObject", "2.0")
with warnings.catch_warnings():
    # Ubuntu 24.04's PyGObject triggers an internal deprecation warning inside
    # gi/overrides/GLib.py while loading GLib itself under `pytest -W error`.
    warnings.filterwarnings(
        "ignore",
        message=r"GLib\.unix_signal_add_full is deprecated",
        category=Warning,
    )
    from gi.repository import GLib, GObject  # noqa: E402

EXTENSION_DIR = Path(__file__).resolve().parent.parent


class FakeGFile:
    """Minimal GIO GFile stub exposing `get_path()`."""

    def __init__(self, path: str | None) -> None:
        self._path = path

    def get_path(self) -> str | None:
        return self._path


class FakeFileInfo:
    """Realistic Nautilus/Nemo/Caja FileInfo stub with `is_gone()` & `invalidate_extension_info()`."""

    def __init__(
        self,
        path: str | None = None,
        *,
        uri: str | None = None,
        scheme: str | None = None,
        is_dir: bool = False,
        on_invalidate: Callable[["FakeFileInfo"], None] | None = None,
        use_location: bool = True,
    ) -> None:
        self._path = path
        if uri is not None:
            self._uri = uri
        elif path is not None:
            self._uri = "file://" + quote(path, safe="/")
        else:
            self._uri = "recent:///"
        if scheme is not None:
            self._scheme = scheme
        else:
            self._scheme = self._uri.split("://", 1)[0] if "://" in self._uri else ""
        self._is_dir = is_dir
        self._gone = False
        self._use_location = use_location
        self.emblems: list[str] = []
        self.invalidation_count: int = 0
        self._on_invalidate = on_invalidate

    def get_uri(self) -> str:
        return self._uri

    def get_uri_scheme(self) -> str:
        return self._scheme

    def get_location(self) -> FakeGFile | None:
        if not self._use_location:
            return None
        if self._scheme != "file" or self._path is None:
            return FakeGFile(None)
        return FakeGFile(self._path)

    def is_directory(self) -> bool:
        return self._is_dir

    def is_gone(self) -> bool:
        return self._gone

    def mark_gone(self) -> None:
        self._gone = True

    def add_emblem(self, emblem_name: str) -> None:
        self.emblems.append(emblem_name)

    def clear_emblems(self) -> None:
        self.emblems.clear()

    def invalidate_extension_info(self) -> None:
        self.invalidation_count += 1
        self.emblems.clear()
        if self._on_invalidate is not None:
            self._on_invalidate(self)


class FakeMenuItem:
    """Minimal Nautilus/Nemo/Caja MenuItem stub recording label/name/callbacks."""

    def __init__(
        self,
        *,
        name: str,
        label: str,
        tip: str = "",
        icon: str = "",
    ) -> None:
        self.name = name
        self.label = label
        self.tip = tip
        self.icon = icon
        self._signals: dict[str, list[tuple[Callable[..., Any], tuple[Any, ...]]]] = {}

    def connect(self, signal_name: str, callback: Callable[..., Any], *user_data: Any) -> int:
        self._signals.setdefault(signal_name, []).append((callback, user_data))
        return len(self._signals[signal_name])

    def activate(self) -> None:
        for cb, user_data in self._signals.get("activate", []):
            cb(self, *user_data)


def make_fake_fm_namespace(namespace_name: str, version: str) -> types.ModuleType:
    """Builds a realistic fake `Nautilus`, `Nemo`, or `Caja` GI namespace module."""
    mod = types.ModuleType(f"gi.repository.{namespace_name}")
    mod.__fm_version__ = version  # type: ignore[attr-defined]

    class InfoProvider:
        pass

    class MenuProvider:
        pass

    class OperationResult:
        COMPLETE = 0
        FAILED = 1
        IN_PROGRESS = 2

    mod.InfoProvider = InfoProvider  # type: ignore[attr-defined]
    mod.MenuProvider = MenuProvider  # type: ignore[attr-defined]
    mod.MenuItem = FakeMenuItem  # type: ignore[attr-defined]
    mod.OperationResult = OperationResult  # type: ignore[attr-defined]
    return mod


def load_shim_module(
    monkeypatch: pytest.MonkeyPatch,
    shim_filename: str,
    namespace_name: str,
    version: str,
    *,
    reject_versions: set[str] | None = None,
    module_alias: str | None = None,
) -> tuple[types.ModuleType, types.ModuleType]:
    """Loads a thin shim against a fake `gi.repository.<namespace_name>` module.

    If `reject_versions` is provided (e.g. `{"4.0"}` for Nautilus 4.1), any call to
    `gi.require_version(namespace_name, v)` for `v in reject_versions` raises
    `ValueError`, matching real PyGObject / Nautilus 49 failure behavior!
    """
    fake_ns = make_fake_fm_namespace(namespace_name, version)
    import gi.repository as gi_repo

    real_require_version = gi.require_version

    def guarded_require_version(ns: str, ver: str) -> None:
        if ns == namespace_name:
            if reject_versions and ver in reject_versions:
                raise ValueError(
                    f"Namespace {ns} is already loaded with version {version} (cannot require {ver})"
                )
            if ver != version:
                raise ValueError(
                    f"Namespace {ns} not available for version {ver} (loaded {version})"
                )
            return
        real_require_version(ns, ver)

    monkeypatch.setattr(gi, "require_version", guarded_require_version)
    monkeypatch.setattr(gi_repo, namespace_name, fake_ns, raising=False)
    monkeypatch.setitem(sys.modules, f"gi.repository.{namespace_name}", fake_ns)

    shim_path = EXTENSION_DIR / shim_filename
    mod_name = module_alias or f"_test_{shim_path.stem}_{version.replace('.', '_')}"
    spec = importlib.util.spec_from_file_location(mod_name, shim_path)
    assert spec is not None and spec.loader is not None
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    return mod, fake_ns


def find_extension_class(mod: types.ModuleType, fake_ns: types.ModuleType) -> type:
    """Finds the single GObject extension class exposed by a file-manager shim."""
    candidates = []
    for obj in vars(mod).values():
        if (
            isinstance(obj, type)
            and issubclass(obj, GObject.GObject)
            and issubclass(obj, fake_ns.InfoProvider)
            and issubclass(obj, fake_ns.MenuProvider)
        ):
            candidates.append(obj)
    assert len(candidates) == 1, f"Expected exactly 1 extension class, found {candidates}"
    return candidates[0]


def pump_glib_until(
    predicate: Callable[[], bool],
    *,
    timeout_ms: int = 3000,
) -> None:
    """Runs the default GLib MainContext until `predicate()` becomes True.

    Drives real GLib watches/idles/timeouts with zero `time.sleep` calls.
    """
    if predicate():
        return

    loop = GLib.MainLoop()
    timed_out = False
    idle_removed = False

    def _on_timeout() -> bool:
        nonlocal timed_out
        timed_out = True
        loop.quit()
        return False

    def _check_idle() -> bool:
        nonlocal idle_removed
        if predicate():
            idle_removed = True
            loop.quit()
            return False
        return True

    timeout_id = GLib.timeout_add(timeout_ms, _on_timeout)
    idle_id = GLib.idle_add(_check_idle)
    try:
        loop.run()
    finally:
        if not timed_out:
            GLib.source_remove(timeout_id)
        if not idle_removed:
            GLib.source_remove(idle_id)

    assert not timed_out and predicate(), f"Timed out after {timeout_ms}ms waiting for condition"


class MockDaemonServer:
    """Real AF_UNIX NDJSON IPC mock daemon supporting responses and live push events."""

    def __init__(
        self,
        sock_path: Path,
        handler: Callable[[dict[str, Any]], dict[str, Any] | None],
    ) -> None:
        self.sock_path = sock_path
        self.handler = handler
        self.requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._clients: list[socket.socket] = []
        self._stop_event = threading.Event()
        self._server_sock: socket.socket | None = None
        self._thread: threading.Thread | None = None
        self._seq = 0
        self.connection_count = 0

    def start(self) -> "MockDaemonServer":
        self.sock_path.parent.mkdir(parents=True, exist_ok=True)
        if self.sock_path.exists():
            self.sock_path.unlink()
        self._stop_event.clear()
        srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        srv.bind(str(self.sock_path))
        os.chmod(self.sock_path, 0o600)
        srv.listen(16)
        srv.settimeout(0.05)
        self._server_sock = srv
        self._thread = threading.Thread(target=self._serve, daemon=True)
        self._thread.start()
        return self

    def stop(self, *, unlink_socket: bool = True) -> None:
        self._stop_event.set()
        with self._lock:
            clients = list(self._clients)
            self._clients.clear()
        for c in clients:
            try:
                c.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
            try:
                c.close()
            except OSError:
                pass
        if self._server_sock is not None:
            try:
                self._server_sock.close()
            except OSError:
                pass
            self._server_sock = None
        if self._thread is not None:
            self._thread.join(timeout=2.0)
            self._thread = None
        if unlink_socket and self.sock_path.exists():
            try:
                self.sock_path.unlink()
            except OSError:
                pass

    def push_event(self, event_name: str, data: dict[str, Any]) -> None:
        """Broadcasts a `PushEventEnvelope` NDJSON line to all connected clients."""
        with self._lock:
            self._seq += 1
            payload = (
                json.dumps(
                    {"v": 1, "seq": self._seq, "event": event_name, "data": data},
                    separators=(",", ":"),
                    ensure_ascii=False,
                )
                + "\n"
            ).encode("utf-8")
            clients = list(self._clients)
        for c in clients:
            try:
                c.sendall(payload)
            except OSError:
                pass

    def push_raw(self, raw_bytes: bytes) -> None:
        """Sends raw bytes (e.g. partial/oversized/corrupt frame) asynchronously."""
        with self._lock:
            clients = list(self._clients)

        def _send_all() -> None:
            for c in clients:
                try:
                    c.settimeout(2.0)
                    c.sendall(raw_bytes)
                except OSError:
                    pass

        threading.Thread(target=_send_all, daemon=True).start()

    def _serve(self) -> None:
        assert self._server_sock is not None
        while not self._stop_event.is_set():
            try:
                conn, _ = self._server_sock.accept()
            except socket.timeout:
                continue
            except OSError:
                break
            with self._lock:
                self.connection_count += 1
                self._clients.append(conn)
            t = threading.Thread(target=self._handle_conn, args=(conn,), daemon=True)
            t.start()

    def _handle_conn(self, conn: socket.socket) -> None:
        buf = bytearray()
        conn.settimeout(0.05)
        try:
            while not self._stop_event.is_set():
                try:
                    chunk = conn.recv(65536)
                except socket.timeout:
                    continue
                except OSError:
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                while True:
                    nl = buf.find(b"\n")
                    if nl == -1:
                        break
                    raw_line = bytes(buf[:nl])
                    del buf[: nl + 1]
                    if not raw_line.strip():
                        continue
                    req = json.loads(raw_line.decode("utf-8"))
                    with self._lock:
                        self.requests.append(req)
                    resp = self.handler(req)
                    if resp is not None:
                        encoded = (
                            json.dumps(resp, separators=(",", ":"), ensure_ascii=False) + "\n"
                        ).encode("utf-8")
                        conn.sendall(encoded)
        except OSError:
            pass
        finally:
            with self._lock:
                if conn in self._clients:
                    self._clients.remove(conn)
            try:
                conn.close()
            except OSError:
                pass


def ok_response(req: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    return {"v": 1, "id": req.get("id"), "ok": True, "result": result}


def err_response(req: dict[str, Any], code: str, message: str) -> dict[str, Any]:
    return {
        "v": 1,
        "id": req.get("id"),
        "ok": False,
        "error": {"code": code, "message": message},
    }


def status_entry(
    path: str,
    sync_state: str,
    *,
    rel_path: str = "file.txt",
    item_id: str | None = "drv_1",
    kind: str = "file",
    available_offline: bool | None = None,
    has_pending_changes: bool | None = None,
    has_conflict: bool | None = None,
) -> dict[str, Any]:
    if available_offline is None:
        available_offline = sync_state == "available_offline"
    if has_pending_changes is None:
        has_pending_changes = sync_state in ("pending_changes", "uploading")
    if has_conflict is None:
        has_conflict = sync_state == "conflict"
    return {
        "path": path,
        "rel_path": rel_path,
        "item_id": item_id,
        "kind": kind,
        "sync_state": sync_state,
        "display_label": sync_state,
        "available_offline": available_offline,
        "has_pending_changes": has_pending_changes,
        "has_conflict": has_conflict,
    }


@pytest.fixture
def make_mock_daemon(tmp_path: Path):
    servers: list[MockDaemonServer] = []

    def _factory(
        handler: Callable[[dict[str, Any]], dict[str, Any] | None],
        *,
        sock_name: str = "ipc.sock",
    ) -> MockDaemonServer:
        sock_path = tmp_path / "run" / "outpost-drive" / sock_name
        srv = MockDaemonServer(sock_path, handler).start()
        servers.append(srv)
        return srv

    yield _factory

    for srv in servers:
        srv.stop()

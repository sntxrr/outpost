"""Shared Outpost Drive extension core for GNOME Nautilus, Cinnamon Nemo, and MATE Caja.

Implements:
- Canonical & GTK `-symbolic` hicolor emblem mapping matching Ticket #1298
  (`drive/linux/icons/README.md` / `outpost_drive_tray::emblems`).
- Non-blocking Unix-domain socket NDJSON IPC client over `GLib.io_add_watch`
  speaking `outpost-drive-ipc` v1 (`$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`).
- In-memory status cache + weakref-backed tracked `FileInfo` handles pruned via
  `file.is_gone()`, with live push invalidation via `file.invalidate_extension_info()`.
- State-aware multi-select context menus (`Make Available Offline`, `Free Up Space`,
  `Copy Share Link`, and `Resolve Conflict…`) with zero shell interpolation.
- Thin extension class factory supporting Nautilus 4.0, Nautilus 4.1 (Nautilus 49),
  Nemo 3.0, and Caja 2.0 via `*args` menu signatures.
"""

from __future__ import annotations

import errno
import json
import logging
import os
import shutil
import socket
import subprocess
import sys
import weakref
from collections import OrderedDict
from dataclasses import dataclass
from typing import Any, Callable
from urllib.parse import unquote, urlparse

import gi

try:
    gi.require_version("GLib", "2.0")
except ValueError:
    pass
try:
    gi.require_version("GObject", "2.0")
except ValueError:
    pass

from gi.repository import GLib, GObject  # noqa: E402

IPC_PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 1024 * 1024
MAX_WRITE_BUFFER_BYTES = 4 * 1024 * 1024
MAX_BATCH_PATHS = 2048
STATUS_BATCH_MAX_BYTES = 200 * 1024
ACTION_BATCH_MAX_BYTES = 450 * 1024
STATUS_ENTRY_OVERHEAD_BYTES = 320
MAX_CACHE_ENTRIES = 16384
MAX_PRE_CONNECT_FILES = MAX_CACHE_ENTRIES
MAX_READ_CHUNKS_PER_DISPATCH = 16
MAX_CLIPBOARD_BYTES = 16384
PRUNE_INTERVAL_INSERTIONS = 256
DEFAULT_INITIAL_BACKOFF_MS = 500
MAX_BACKOFF_MS = 15000

_logger = logging.getLogger("outpost_drive_fm")

SUBSCRIBED_EVENTS: list[str] = [
    "item_status_changed",
    "status_changed",
    "conflicts_changed",
    "resync_required",
]

# Canonical hicolor emblem mapping (matching Ticket #1298 / outpost-drive-tray/src/emblems.rs).
# `cached`, `ignored`, and `outside_mount` intentionally carry no emblem (None).
CANONICAL_EMBLEM_BY_STATE: dict[str, str | None] = {
    "online_only": "emblem-outpost-online-only",
    "downloading": "emblem-outpost-downloading",
    "uploading": "emblem-outpost-uploading",
    "pending_changes": "emblem-outpost-uploading",
    "available_offline": "emblem-outpost-available-offline",
    "conflict": "emblem-outpost-conflict",
    "error": "emblem-outpost-conflict",
    "cached": None,
    "ignored": None,
    "outside_mount": None,
}

# GTK `-symbolic` hicolor emblem mapping (consumed by Nautilus, Nemo, and Caja so GTK3/GTK4
# recolors emblems automatically for Light and Dark desktop themes).
SYMBOLIC_EMBLEM_BY_STATE: dict[str, str | None] = {
    state: (f"{name}-symbolic" if name is not None else None)
    for state, name in CANONICAL_EMBLEM_BY_STATE.items()
}


@dataclass(frozen=True)
class PathStatus:
    """Cached per-path sync metadata returned by `get_status_batch`."""

    path: str
    rel_path: str | None
    item_id: str | None
    kind: str | None
    sync_state: str
    available_offline: bool
    has_pending_changes: bool
    has_conflict: bool

    @classmethod
    def from_wire(cls, raw: dict[str, Any]) -> "PathStatus | None":
        raw_path = raw.get("path")
        if not isinstance(raw_path, str) or not raw_path:
            return None
        sync_state = str(raw.get("sync_state") or "outside_mount")
        rel = raw.get("rel_path")
        item_id = raw.get("item_id")
        kind = raw.get("kind")
        return cls(
            path=normalize_path(raw_path),
            rel_path=rel if isinstance(rel, str) else None,
            item_id=item_id if isinstance(item_id, str) and item_id else None,
            kind=kind if isinstance(kind, str) and kind else None,
            sync_state=sync_state,
            available_offline=bool(raw.get("available_offline", False)),
            has_pending_changes=bool(raw.get("has_pending_changes", False))
            or sync_state in ("pending_changes", "uploading"),
            has_conflict=bool(raw.get("has_conflict", False)) or sync_state == "conflict",
        )


def emblem_for_state(sync_state: str | None, *, symbolic: bool = True) -> str | None:
    """Maps a canonical `PathSyncState` string to its hicolor emblem name (or None)."""
    if not sync_state:
        return None
    table = SYMBOLIC_EMBLEM_BY_STATE if symbolic else CANONICAL_EMBLEM_BY_STATE
    return table.get(sync_state)


def resolve_socket_path() -> str | None:
    """Resolves `$OUTPOST_DRIVE_SOCKET` or `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`."""
    override = os.environ.get("OUTPOST_DRIVE_SOCKET", "")
    if override:
        return override
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR", "")
    if not runtime_dir or not os.path.isabs(runtime_dir):
        return None
    return os.path.join(runtime_dir, "outpost-drive", "ipc.sock")


def _initial_backoff_ms() -> int:
    raw = os.environ.get("OUTPOST_DRIVE_IPC_INITIAL_BACKOFF_MS", "")
    if raw:
        try:
            val = int(raw)
            return max(10, min(val, 5000))
        except ValueError:
            pass
    return DEFAULT_INITIAL_BACKOFF_MS


def validate_utf8_text(value: str) -> str | None:
    """Returns `value` if valid UTF-8 without NUL bytes, else None."""
    if not isinstance(value, str) or not value or "\x00" in value:
        return None
    try:
        value.encode("utf-8")
    except UnicodeEncodeError:
        return None
    return value


def normalize_path(path: str) -> str:
    """Normalizes an absolute POSIX path while preserving leading `/`."""
    return os.path.normpath(path)


def is_under_root(path: str, root: str) -> bool:
    """Returns True if `path` equals `root` or lies strictly beneath `root`."""
    norm_root = normalize_path(root).rstrip("/")
    norm_path = normalize_path(path)
    if not norm_root:
        return norm_path.startswith("/")
    return norm_path == norm_root or norm_path.startswith(norm_root + "/")


def chunk_paths(
    paths: list[str],
    *,
    max_items: int = MAX_BATCH_PATHS,
    max_bytes: int = STATUS_BATCH_MAX_BYTES,
    per_item_overhead: int = 0,
) -> list[list[str]]:
    """Splits `paths` into batches bounded by both item count and UTF-8 JSON byte budget."""
    chunks: list[list[str]] = []
    current: list[str] = []
    current_bytes = 256

    for path in paths:
        item_cost = (
            len(json.dumps(path, ensure_ascii=False).encode("utf-8")) + 1 + per_item_overhead
        )
        if current and (len(current) >= max_items or current_bytes + item_cost > max_bytes):
            chunks.append(current)
            current = []
            current_bytes = 256
        current.append(path)
        current_bytes += item_cost

    if current:
        chunks.append(current)
    return chunks


def extract_local_path(file_info: Any) -> str | None:
    """Extracts a validated UTF-8 local filesystem path from a FileInfo, or None."""
    if file_info is None:
        return None

    try:
        scheme_fn = getattr(file_info, "get_uri_scheme", None)
        if callable(scheme_fn):
            scheme = scheme_fn()
            if scheme != "file":
                return None
    except Exception:
        return None

    path: str | None = None
    try:
        get_loc = getattr(file_info, "get_location", None)
        if callable(get_loc):
            loc = get_loc()
            if loc is not None:
                get_path = getattr(loc, "get_path", None)
                if callable(get_path):
                    raw = get_path()
                    if isinstance(raw, str) and raw:
                        path = raw
    except Exception:
        path = None

    if path is None:
        try:
            get_uri = getattr(file_info, "get_uri", None)
            if callable(get_uri):
                uri = get_uri()
                if isinstance(uri, str) and uri.startswith("file://"):
                    try:
                        decoded, _ = GLib.filename_from_uri(uri)
                        if isinstance(decoded, str) and decoded:
                            path = decoded
                    except Exception:
                        parsed = urlparse(uri)
                        if parsed.scheme == "file" and parsed.path:
                            path = unquote(parsed.path)
        except Exception:
            return None

    if path is None or not os.path.isabs(path):
        return None
    valid = validate_utf8_text(path)
    if valid is None:
        return None
    return normalize_path(valid)


def _is_file_gone(file_info: Any) -> bool:
    try:
        fn = getattr(file_info, "is_gone", None)
        if callable(fn):
            return bool(fn())
    except Exception:
        return True
    return False


class _StrongRef:
    """Fallback wrapper when a FileInfo stub disables weak references."""

    __slots__ = ("_obj",)

    def __init__(self, obj: Any) -> None:
        self._obj = obj

    def __call__(self) -> Any:
        return self._obj


def _make_file_ref(file_info: Any) -> Callable[[], Any]:
    """Creates a weak reference tracking the underlying C GObject when available.

    In `nautilus-python` / `nemo-python` / `python-caja`, PyGObject creates a
    transient Python wrapper per callback that is released as soon as
    `update_file_info` returns. `GObject.Object.weak_ref()` tracks the underlying
    C GObject lifetime (surviving wrapper collection and expiring once the file
    manager destroys the `FileInfo`), falling back to Python `weakref.ref` for
    plain-Python test fakes.
    """
    gobject_weak_ref = getattr(file_info, "weak_ref", None)
    if callable(gobject_weak_ref):
        try:
            return gobject_weak_ref()
        except Exception:
            pass
    try:
        return weakref.ref(file_info)
    except TypeError:
        return _StrongRef(file_info)


def _same_file_obj(a: Any, b: Any) -> bool:
    if a is b:
        return True
    if isinstance(a, GObject.Object) and isinstance(b, GObject.Object):
        return bool(a == b)
    return False


_ACTIVE_CHILDREN: dict[int, subprocess.Popen[bytes]] = {}


def _spawn_detached(argv: list[str], *, stdin_bytes: bytes | None = None) -> bool:
    """Spawns a child process with fixed argv (zero shell) in a detached session and reaps it."""
    if not argv:
        return False
    try:
        proc: subprocess.Popen[bytes] = subprocess.Popen(
            argv,
            stdin=subprocess.PIPE if stdin_bytes is not None else subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            start_new_session=True,
            close_fds=True,
        )
    except OSError as exc:
        _logger.warning("Failed to spawn %s: %s", argv[0], exc)
        return False

    if stdin_bytes is not None and proc.stdin is not None:
        try:
            proc.stdin.write(stdin_bytes)
        except OSError:
            pass
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass

    _ACTIVE_CHILDREN[proc.pid] = proc

    def _on_child_exit(pid: int, status: int) -> None:
        child = _ACTIVE_CHILDREN.pop(pid, None)
        if child is not None:
            try:
                child.returncode = os.waitstatus_to_exitcode(status)
            except Exception:
                child.returncode = 0

    try:
        GLib.child_watch_add(GLib.PRIORITY_DEFAULT, proc.pid, _on_child_exit)
    except Exception:
        pass
    return True


def _try_gdk_clipboard(text: str, *, preferred_gdk_version: str | None = None) -> bool:
    """Attempts in-process GTK4 (`Gdk.Display.get_clipboard`) or GTK3 (`Gtk.Clipboard`) copy.

    Inspects already-loaded `Gdk` first; only calls `gi.require_version` with the host
    file manager's known GTK major (`"4.0"` for Nautilus, `"3.0"` for Nemo/Caja) when
    `Gdk` is not already loaded and a display environment variable is present.
    """
    gdk = sys.modules.get("gi.repository.Gdk")
    if gdk is None and (os.environ.get("DISPLAY") or os.environ.get("WAYLAND_DISPLAY")):
        try:
            repo = gi.Repository.get_default() if hasattr(gi, "Repository") else None
            already_loaded = repo is not None and "Gdk" in repo.get_loaded_namespaces()
            if not already_loaded and preferred_gdk_version:
                try:
                    gi.require_version("Gdk", preferred_gdk_version)
                except ValueError:
                    pass
                if preferred_gdk_version == "3.0":
                    try:
                        gi.require_version("Gtk", "3.0")
                    except ValueError:
                        pass
            if already_loaded or preferred_gdk_version:
                from gi.repository import Gdk as gdk  # type: ignore[no-redef]
        except Exception:
            gdk = None

    if gdk is None:
        return False

    try:
        display_cls = getattr(gdk, "Display", None)
        display = display_cls.get_default() if display_cls is not None else None
    except Exception:
        display = None

    if display is None:
        return False

    # GTK 4 (Nautilus 4.0 / 4.1)
    get_clipboard = getattr(display, "get_clipboard", None)
    if callable(get_clipboard):
        try:
            clipboard = get_clipboard()
            if clipboard is not None:
                if hasattr(clipboard, "set"):
                    clipboard.set(text)
                    return True
                content_cls = getattr(gdk, "ContentProvider", None)
                if content_cls is not None and hasattr(clipboard, "set_content"):
                    clipboard.set_content(content_cls.new_for_value(text))
                    return True
        except Exception:
            pass

    # GTK 3 (Nemo 3.0 / Caja 2.0): omit blocking `clipboard.store()` because the
    # host file manager process remains running and owns the clipboard selection.
    gtk = sys.modules.get("gi.repository.Gtk")
    if gtk is None and preferred_gdk_version == "3.0":
        try:
            from gi.repository import Gtk as gtk  # type: ignore[no-redef]
        except Exception:
            gtk = None
    if gtk is not None:
        try:
            clip_cls = getattr(gtk, "Clipboard", None)
            sel = getattr(gdk, "SELECTION_CLIPBOARD", None)
            if clip_cls is not None and sel is not None:
                clipboard = clip_cls.get(sel)
                if clipboard is not None:
                    clipboard.set_text(text, -1)
                    return True
        except Exception:
            pass

    return False


def copy_text_to_clipboard(text: str, *, preferred_gdk_version: str | None = None) -> bool:
    """Copies `text` to the desktop clipboard safely with zero shell interpolation."""
    valid = validate_utf8_text(text)
    if valid is None:
        return False
    encoded = valid.encode("utf-8")
    if len(encoded) > MAX_CLIPBOARD_BYTES:
        return False

    if _try_gdk_clipboard(valid, preferred_gdk_version=preferred_gdk_version):
        return True

    if os.environ.get("WAYLAND_DISPLAY"):
        wl_copy = shutil.which("wl-copy")
        if wl_copy:
            return _spawn_detached([wl_copy], stdin_bytes=encoded)

    if os.environ.get("DISPLAY"):
        xclip = shutil.which("xclip")
        if xclip:
            return _spawn_detached([xclip, "-selection", "clipboard"], stdin_bytes=encoded)
        xsel = shutil.which("xsel")
        if xsel:
            return _spawn_detached([xsel, "--clipboard", "--input"], stdin_bytes=encoded)

    _logger.warning("Unable to copy text to clipboard: no display or clipboard helper available")
    return False


def launch_resolve_conflicts() -> bool:
    """Launches `outpost-drive open-ui --tab conflicts` with fixed argv in a detached session."""
    ok = _spawn_detached(["outpost-drive", "open-ui", "--tab", "conflicts"])
    if not ok:
        _logger.warning("Unable to launch `outpost-drive open-ui --tab conflicts`")
    return ok


class GLibIpcClient:
    """Non-blocking Unix-domain socket NDJSON IPC client driven by `GLib.io_add_watch`.

    Never blocks the file-manager main loop on connect, send, or receive. Enforces
    strict frame-size and write-buffer bounds, drains `IO_IN` before `IO_HUP`,
    watches `IO_OUT` only when data is queued (or while connecting), and reconnects
    with exponential backoff via `GLib.timeout_add`.
    """

    def __init__(
        self,
        *,
        client_id: str,
        on_connected: Callable[[], None],
        on_disconnected: Callable[[], None],
        on_push_event: Callable[[str, dict[str, Any]], None],
        socket_path_resolver: Callable[[], str | None] = resolve_socket_path,
    ) -> None:
        self._client_id = client_id
        self._on_connected = on_connected
        self._on_disconnected = on_disconnected
        self._on_push_event = on_push_event
        self._socket_path_resolver = socket_path_resolver

        self._closed = False
        self._sock: socket.socket | None = None
        self._connecting = False
        self._connected = False

        self._io_watch_id: int | None = None
        self._watch_cond: Any = None
        self._watch_gen: int = 0
        self._reconnect_timer_id: int | None = None

        self._initial_backoff_ms = _initial_backoff_ms()
        self._backoff_ms = self._initial_backoff_ms

        self._read_buf = bytearray()
        self._write_buf = bytearray()
        self._req_seq = 0
        self._pending: dict[str, Callable[[bool, dict[str, Any] | None, dict[str, Any] | None], None]] = {}

    @property
    def is_connected(self) -> bool:
        return self._connected and self._sock is not None

    def start(self) -> None:
        if self._closed:
            return
        self._attempt_connect()

    def reset_backoff(self) -> None:
        self._backoff_ms = self._initial_backoff_ms

    def close(self) -> None:
        self._closed = True
        self._cancel_reconnect_timer()
        self._teardown_connection(notify=False, schedule_reconnect=False)

    def disconnect_and_reconnect(self) -> None:
        """Tears down the current socket and schedules an exponential-backoff reconnect."""
        if not self._closed:
            self._teardown_connection(notify=True, schedule_reconnect=True)

    def send_request(
        self,
        method: str,
        params: dict[str, Any] | None = None,
        on_response: Callable[[bool, dict[str, Any] | None, dict[str, Any] | None], None] | None = None,
    ) -> bool:
        if self._closed or not self.is_connected:
            return False

        self._req_seq += 1
        req_id = f"{self._client_id}-{self._req_seq}"
        envelope: dict[str, Any] = {
            "v": IPC_PROTOCOL_VERSION,
            "id": req_id,
            "method": method,
        }
        if params is not None:
            envelope["params"] = params

        try:
            encoded = (
                json.dumps(envelope, separators=(",", ":"), ensure_ascii=False) + "\n"
            ).encode("utf-8")
        except (TypeError, ValueError, UnicodeEncodeError):
            return False

        if len(encoded) > MAX_FRAME_BYTES:
            return False
        if len(self._write_buf) + len(encoded) > MAX_WRITE_BUFFER_BYTES:
            self._teardown_connection(notify=True, schedule_reconnect=True)
            return False

        if on_response is not None:
            self._pending[req_id] = on_response

        self._write_buf.extend(encoded)
        self._try_flush_writes()
        return self.is_connected

    def _cancel_reconnect_timer(self) -> None:
        if self._reconnect_timer_id is not None:
            GLib.source_remove(self._reconnect_timer_id)
            self._reconnect_timer_id = None

    def _schedule_reconnect(self) -> None:
        if self._closed or self._reconnect_timer_id is not None:
            return
        delay_ms = self._backoff_ms
        self._backoff_ms = min(self._backoff_ms * 2, MAX_BACKOFF_MS)

        def _on_timer() -> bool:
            self._reconnect_timer_id = None
            if not self._closed:
                self._attempt_connect()
            return False

        self._reconnect_timer_id = GLib.timeout_add(delay_ms, _on_timer)

    def _install_watch(self, cond: Any) -> None:
        if self._sock is None:
            return
        if self._io_watch_id is not None and self._watch_cond == cond:
            return
        if self._io_watch_id is not None:
            GLib.source_remove(self._io_watch_id)
            self._io_watch_id = None
        self._watch_gen += 1
        gen = self._watch_gen
        self._watch_cond = cond

        def _cb(_fd: Any, condition: Any) -> bool:
            if self._watch_gen != gen or self._closed or self._sock is None:
                return False
            self._on_io_event(condition, gen)
            return self._watch_gen == gen and not self._closed and self._sock is not None

        self._io_watch_id = GLib.io_add_watch(
            self._sock.fileno(),
            GLib.PRIORITY_DEFAULT,
            cond,
            _cb,
        )

    def _update_watch_for_buffers(self) -> None:
        if self._sock is None:
            return
        if self._connecting:
            self._install_watch(GLib.IO_OUT | GLib.IO_HUP | GLib.IO_ERR)
            return
        cond = GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR
        if self._write_buf:
            cond = cond | GLib.IO_OUT
        self._install_watch(cond)

    def _attempt_connect(self) -> None:
        if self._closed or self._sock is not None:
            return
        sock_path = self._socket_path_resolver()
        if not sock_path:
            self._schedule_reconnect()
            return

        sock: socket.socket | None = None
        try:
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.setblocking(False)
            err = sock.connect_ex(sock_path)
        except OSError:
            if sock is not None:
                try:
                    sock.close()
                except OSError:
                    pass
            self._schedule_reconnect()
            return

        if err == 0:
            self._sock = sock
            self._connecting = False
            self._connected = True
            self._update_watch_for_buffers()
            try:
                self._on_connected()
            except Exception:
                self._teardown_connection(notify=True, schedule_reconnect=True)
        elif err in (errno.EINPROGRESS, errno.EAGAIN, errno.EWOULDBLOCK):
            self._sock = sock
            self._connecting = True
            self._connected = False
            self._update_watch_for_buffers()
        else:
            try:
                sock.close()
            except OSError:
                pass
            self._schedule_reconnect()

    def _teardown_connection(self, *, notify: bool, schedule_reconnect: bool) -> None:
        was_connected = self._connected
        self._connecting = False
        self._connected = False
        self._watch_gen += 1
        self._watch_cond = 0

        # Always remove GLib IO watch BEFORE closing the socket FD.
        if self._io_watch_id is not None:
            GLib.source_remove(self._io_watch_id)
            self._io_watch_id = None

        sock = self._sock
        self._sock = None
        if sock is not None:
            try:
                sock.close()
            except OSError:
                pass

        self._read_buf.clear()
        self._write_buf.clear()
        pending = self._pending
        self._pending = {}

        for cb in pending.values():
            try:
                cb(False, None, {"code": "disconnected", "message": "IPC connection closed"})
            except Exception:
                pass

        if notify and was_connected:
            try:
                self._on_disconnected()
            except Exception:
                pass

        if schedule_reconnect and not self._closed:
            self._schedule_reconnect()

    def _try_flush_writes(self) -> None:
        if self._sock is None or not self._connected:
            return
        while self._write_buf:
            try:
                sent = self._sock.send(self._write_buf)
            except BlockingIOError:
                break
            except OSError:
                self._teardown_connection(notify=True, schedule_reconnect=True)
                return
            if sent <= 0:
                self._teardown_connection(notify=True, schedule_reconnect=True)
                return
            del self._write_buf[:sent]
        self._update_watch_for_buffers()

    def _on_io_event(self, condition: int, gen: int) -> None:
        if self._sock is None or self._watch_gen != gen:
            return

        if self._connecting:
            if condition & (GLib.IO_ERR | GLib.IO_HUP):
                self._teardown_connection(notify=False, schedule_reconnect=True)
                return
            if condition & GLib.IO_OUT:
                try:
                    so_err = self._sock.getsockopt(socket.SOL_SOCKET, socket.SO_ERROR)
                except OSError:
                    so_err = errno.ECONNREFUSED
                if so_err != 0:
                    self._teardown_connection(notify=False, schedule_reconnect=True)
                    return
                self._connecting = False
                self._connected = True
                self._update_watch_for_buffers()
                try:
                    self._on_connected()
                except Exception:
                    self._teardown_connection(notify=True, schedule_reconnect=True)
            return

        # Drain readable bytes BEFORE handling HUP so final responses are never lost.
        eof = False
        if condition & GLib.IO_IN:
            eof = self._drain_reads()
            if self._sock is None or self._watch_gen != gen:
                return

        if condition & GLib.IO_OUT and self._write_buf:
            self._try_flush_writes()
            if self._sock is None or self._watch_gen != gen:
                return

        if eof or (condition & (GLib.IO_HUP | GLib.IO_ERR)):
            self._teardown_connection(notify=True, schedule_reconnect=True)

    def _drain_reads(self) -> bool:
        if self._sock is None:
            return True

        eof = False
        frames: list[bytes] = []
        for _ in range(MAX_READ_CHUNKS_PER_DISPATCH):
            try:
                chunk = self._sock.recv(65536)
            except BlockingIOError:
                break
            except OSError:
                self._teardown_connection(notify=True, schedule_reconnect=True)
                return True
            if not chunk:
                eof = True
                break
            self._read_buf.extend(chunk)
            while True:
                nl = self._read_buf.find(b"\n")
                if nl == -1:
                    if len(self._read_buf) > MAX_FRAME_BYTES:
                        self._teardown_connection(notify=True, schedule_reconnect=True)
                        return True
                    break
                if nl > MAX_FRAME_BYTES:
                    self._teardown_connection(notify=True, schedule_reconnect=True)
                    return True
                frames.append(bytes(self._read_buf[:nl]))
                del self._read_buf[: nl + 1]

        for raw in frames:
            if not self.is_connected:
                return True
            if not raw.strip():
                continue
            self._dispatch_frame(raw)

        return eof

    def _dispatch_frame(self, raw: bytes) -> None:
        try:
            msg = json.loads(raw.decode("utf-8"))
        except (UnicodeDecodeError, json.JSONDecodeError):
            self._teardown_connection(notify=True, schedule_reconnect=True)
            return

        if not isinstance(msg, dict):
            return
        if msg.get("v") != IPC_PROTOCOL_VERSION:
            return

        if "event" in msg:
            event_name = msg.get("event")
            data = msg.get("data")
            if isinstance(event_name, str) and isinstance(data, dict):
                try:
                    self._on_push_event(event_name, data)
                except Exception:
                    pass
            return

        if "ok" in msg:
            req_id = msg.get("id")
            if isinstance(req_id, str):
                cb = self._pending.pop(req_id, None)
                if cb is not None:
                    ok = bool(msg.get("ok", False))
                    result = msg.get("result") if isinstance(msg.get("result"), dict) else None
                    error = msg.get("error") if isinstance(msg.get("error"), dict) else None
                    try:
                        cb(ok, result, error)
                    except Exception:
                        pass


class OutpostDriveController:
    """Manages daemon IPC state, bounded status cache, `FileInfo` tracking, and invalidation."""

    def __init__(
        self,
        *,
        fm_name: str,
        use_symbolic_emblems: bool = True,
        preferred_gdk_version: str | None = None,
        socket_path_resolver: Callable[[], str | None] = resolve_socket_path,
    ) -> None:
        self._fm_name = fm_name
        self._use_symbolic_emblems = use_symbolic_emblems
        self._preferred_gdk_version = preferred_gdk_version
        self._mountpoint: str | None = None
        self._mounted: bool = False
        self._last_state_token: int = 0
        self._last_sync_summary: tuple[str, int, int] | None = None

        self._status_cache: OrderedDict[str, PathStatus] = OrderedDict()
        self._tracked_files: OrderedDict[str, list[Callable[[], Any]]] = OrderedDict()
        self._pre_connect_files: OrderedDict[str, list[Callable[[], Any]]] = OrderedDict()
        self._insertions_since_prune: int = 0

        self._pending_status_paths: OrderedDict[str, None] = OrderedDict()
        self._inflight_status_paths: set[str] = set()
        self._batch_idle_id: int | None = None

        self._ipc = GLibIpcClient(
            client_id=f"outpost-drive-{fm_name}",
            on_connected=self._on_ipc_connected,
            on_disconnected=self._on_ipc_disconnected,
            on_push_event=self._on_ipc_push_event,
            socket_path_resolver=socket_path_resolver,
        )
        self._ipc.start()

    @property
    def mountpoint(self) -> str | None:
        return self._mountpoint

    @property
    def mounted(self) -> bool:
        return self._mounted

    @property
    def connected(self) -> bool:
        return self._ipc.is_connected

    def close(self) -> None:
        if self._batch_idle_id is not None:
            GLib.source_remove(self._batch_idle_id)
            self._batch_idle_id = None
        self._ipc.close()
        self._pending_status_paths.clear()
        self._inflight_status_paths.clear()
        self._status_cache.clear()
        self._tracked_files.clear()
        self._pre_connect_files.clear()

    def _on_ipc_connected(self) -> None:
        # Subscribe BEFORE calling `get_status` so mount/status transitions racing
        # with startup are never missed; `register_roots` narrows the subscription
        # once `get_status` reports the active mountpoint.
        self._ipc.send_request(
            "subscribe",
            {"events": list(SUBSCRIBED_EVENTS), "roots": []},
            on_response=self._on_subscribe_response,
        )

    def _on_subscribe_response(
        self,
        ok: bool,
        _result: dict[str, Any] | None,
        error: dict[str, Any] | None,
    ) -> None:
        if not ok:
            _logger.warning("IPC subscribe failed (%s); reconnecting", error)
            self._ipc.disconnect_and_reconnect()
            return
        self._ipc.send_request("get_status", on_response=self._on_get_status_response)

    def _on_get_status_response(
        self,
        ok: bool,
        result: dict[str, Any] | None,
        error: dict[str, Any] | None,
    ) -> None:
        if not ok or not isinstance(result, dict):
            _logger.warning("IPC get_status failed (%s); reconnecting", error)
            self._ipc.disconnect_and_reconnect()
            return

        raw_mp = result.get("mountpoint")
        if not isinstance(raw_mp, str) or not os.path.isabs(raw_mp):
            _logger.warning("IPC get_status returned invalid mountpoint %r; reconnecting", raw_mp)
            self._ipc.disconnect_and_reconnect()
            return

        self._ipc.reset_backoff()
        mp = normalize_path(raw_mp)
        self._mountpoint = mp
        self._mounted = bool(result.get("mounted", False))

        sync_info = result.get("sync")
        if isinstance(sync_info, dict):
            tok = sync_info.get("state_token")
            if isinstance(tok, int):
                # Assign directly (never max) so daemon restarts resetting state_token
                # to 1 do not suppress subsequent refreshes.
                self._last_state_token = tok
            self._last_sync_summary = (
                str(sync_info.get("state") or ""),
                int(sync_info.get("pending_changes_count") or 0),
                int(sync_info.get("conflicts_count") or 0),
            )

        self._ipc.send_request(
            "register_roots",
            {"client_id": f"outpost-drive-{self._fm_name}", "roots": [mp]},
            on_response=self._on_register_roots_response,
        )

        # Promote any FileInfos visited before the initial handshake finished,
        # discarding non-Outpost paths without ever sending them over IPC.
        pre_items = list(self._pre_connect_files.items())
        self._pre_connect_files.clear()
        for path, refs in pre_items:
            if not is_under_root(path, mp):
                continue
            for ref in refs:
                obj = ref()
                if obj is not None and not _is_file_gone(obj):
                    self._track_file(path, obj)

        # Drop tracked files outside the active mountpoint and refresh live ones.
        for tracked_path in list(self._tracked_files.keys()):
            if not is_under_root(tracked_path, mp):
                self._tracked_files.pop(tracked_path, None)
                self._status_cache.pop(tracked_path, None)

        self.prune_gone_files()
        if self._mounted and self._tracked_files:
            self._enqueue_status_refresh(list(self._tracked_files.keys()))

    def _on_register_roots_response(
        self,
        ok: bool,
        _result: dict[str, Any] | None,
        error: dict[str, Any] | None,
    ) -> None:
        if not ok:
            _logger.warning("IPC register_roots failed: %s", error)

    def _on_ipc_disconnected(self) -> None:
        self._pending_status_paths.clear()
        self._inflight_status_paths.clear()
        if self._batch_idle_id is not None:
            GLib.source_remove(self._batch_idle_id)
            self._batch_idle_id = None

        self._mounted = False
        self._last_state_token = 0
        self._last_sync_summary = None
        old_cache = self._status_cache
        self._status_cache = OrderedDict()

        # Invalidate live tracked files that previously displayed an emblem so stale
        # badges clear immediately when the daemon stops.
        self.prune_gone_files()
        for path, entry in old_cache.items():
            if emblem_for_state(entry.sync_state, symbolic=self._use_symbolic_emblems) is not None:
                self._invalidate_path(path)

    def _collect_ancestors(self, path: str, stop_root: str) -> list[str]:
        ancestors: list[str] = []
        cur = path
        while True:
            parent = os.path.dirname(cur)
            if not parent or parent == cur or not is_under_root(parent, stop_root):
                break
            ancestors.append(parent)
            if parent == stop_root:
                break
            cur = parent
        return ancestors

    def _on_ipc_push_event(self, event_name: str, data: dict[str, Any]) -> None:
        if self._mountpoint is None:
            return

        if event_name == "item_status_changed":
            raw_paths = data.get("paths")
            self.prune_gone_files()
            if not self._mounted or not self._tracked_files:
                return
            if not isinstance(raw_paths, list) or len(raw_paths) == 0:
                self._enqueue_status_refresh(list(self._tracked_files.keys()))
                return
            changed_set = {
                normalize_path(p) for p in raw_paths if isinstance(p, str) and os.path.isabs(p)
            }
            if not changed_set:
                return
            changed_ancestors: set[str] = set()
            for p in changed_set:
                changed_ancestors.update(self._collect_ancestors(p, self._mountpoint))

            affected: list[str] = []
            for tracked_path in self._tracked_files:
                if tracked_path in changed_set or tracked_path in changed_ancestors:
                    affected.append(tracked_path)
                    continue
                for anc in self._collect_ancestors(tracked_path, self._mountpoint):
                    if anc in changed_set:
                        affected.append(tracked_path)
                        break
            if affected:
                self._enqueue_status_refresh(affected)
            return

        if event_name == "resync_required":
            self.prune_gone_files()
            if self._mounted and self._tracked_files:
                self._enqueue_status_refresh(list(self._tracked_files.keys()))
            return

        if event_name == "status_changed":
            mounted = bool(data.get("mounted", self._mounted))
            tok = data.get("state_token")
            token_changed = isinstance(tok, int) and tok != self._last_state_token
            if isinstance(tok, int):
                self._last_state_token = tok

            summary = (
                str(data.get("state") or ""),
                int(data.get("pending_changes_count") or 0),
                int(data.get("conflicts_count") or 0),
            )
            summary_changed = self._last_sync_summary is not None and summary != self._last_sync_summary
            self._last_sync_summary = summary

            if not mounted:
                was_mounted = self._mounted
                self._mounted = False
                if was_mounted:
                    old_cache = self._status_cache
                    self._status_cache = OrderedDict()
                    self.prune_gone_files()
                    for path, entry in old_cache.items():
                        if (
                            emblem_for_state(
                                entry.sync_state, symbolic=self._use_symbolic_emblems
                            )
                            is not None
                        ):
                            self._invalidate_path(path)
                return

            became_mounted = not self._mounted
            self._mounted = True
            if became_mounted or token_changed or summary_changed:
                self.prune_gone_files()
                if self._tracked_files:
                    self._enqueue_status_refresh(list(self._tracked_files.keys()))
            return

        if event_name == "conflicts_changed":
            tok = data.get("state_token")
            if isinstance(tok, int):
                self._last_state_token = tok
            self.prune_gone_files()
            if self._mounted and self._tracked_files:
                self._enqueue_status_refresh(list(self._tracked_files.keys()))

    def _track_file(self, path: str, file_info: Any) -> None:
        refs = self._tracked_files.get(path)
        live_refs: list[Callable[[], Any]] = []
        already_tracked = False
        if refs is not None:
            for ref in refs:
                obj = ref()
                if obj is None or _is_file_gone(obj):
                    continue
                if _same_file_obj(obj, file_info):
                    already_tracked = True
                live_refs.append(ref)
        if not already_tracked:
            live_refs.append(_make_file_ref(file_info))
            self._insertions_since_prune += 1
        self._tracked_files[path] = live_refs
        self._tracked_files.move_to_end(path)

        # Enforce O(1) LRU cap on tracked files so >MAX_CACHE_ENTRIES folders never
        # trigger an O(N) full scan on every insertion.
        while len(self._tracked_files) > MAX_CACHE_ENTRIES:
            evicted_path, _ = self._tracked_files.popitem(last=False)
            self._status_cache.pop(evicted_path, None)
            self._pending_status_paths.pop(evicted_path, None)

        if self._insertions_since_prune >= PRUNE_INTERVAL_INSERTIONS:
            self.prune_gone_files()

    def _track_pre_connect(self, path: str, file_info: Any) -> None:
        refs = self._pre_connect_files.get(path)
        live_refs: list[Callable[[], Any]] = []
        already_tracked = False
        if refs is not None:
            for ref in refs:
                obj = ref()
                if obj is None or _is_file_gone(obj):
                    continue
                if _same_file_obj(obj, file_info):
                    already_tracked = True
                live_refs.append(ref)
        if not already_tracked:
            live_refs.append(_make_file_ref(file_info))
        self._pre_connect_files[path] = live_refs
        self._pre_connect_files.move_to_end(path)
        while len(self._pre_connect_files) > MAX_PRE_CONNECT_FILES:
            self._pre_connect_files.popitem(last=False)

    def prune_gone_files(self) -> None:
        """Drops garbage-collected and `is_gone()` FileInfo handles and their cache entries."""
        self._insertions_since_prune = 0
        dead_paths: list[str] = []
        for path, refs in list(self._tracked_files.items()):
            live = []
            for ref in refs:
                obj = ref()
                if obj is not None and not _is_file_gone(obj):
                    live.append(ref)
            if live:
                self._tracked_files[path] = live
            else:
                dead_paths.append(path)

        for path in dead_paths:
            self._tracked_files.pop(path, None)
            self._status_cache.pop(path, None)
            self._pending_status_paths.pop(path, None)

        while len(self._status_cache) > MAX_CACHE_ENTRIES:
            self._status_cache.popitem(last=False)

    def _invalidate_path(self, path: str) -> None:
        refs = self._tracked_files.get(path)
        if not refs:
            return
        live_refs: list[Callable[[], Any]] = []
        to_invalidate: list[Any] = []
        for ref in refs:
            obj = ref()
            if obj is None or _is_file_gone(obj):
                continue
            live_refs.append(ref)
            to_invalidate.append(obj)

        if live_refs:
            self._tracked_files[path] = live_refs
        else:
            self._tracked_files.pop(path, None)
            self._status_cache.pop(path, None)

        for obj in to_invalidate:
            if not _is_file_gone(obj):
                try:
                    obj.invalidate_extension_info()
                except Exception:
                    pass

    def _enqueue_status_refresh(self, paths: list[str]) -> None:
        if not self._ipc.is_connected or not self._mounted:
            return
        added = False
        for path in paths:
            if path in self._inflight_status_paths:
                # Keep it queued so a fresh query runs after the inflight one finishes
                # if a push event arrived mid-flight.
                self._pending_status_paths[path] = None
                added = True
                continue
            if path not in self._pending_status_paths:
                self._pending_status_paths[path] = None
                added = True
        if added and self._batch_idle_id is None:
            self._batch_idle_id = GLib.idle_add(self._flush_status_batch)

    def _flush_status_batch(self) -> bool:
        self._batch_idle_id = None
        if not self._ipc.is_connected or not self._mounted:
            self._pending_status_paths.clear()
            return False

        self.prune_gone_files()
        ready: list[str] = []
        deferred: list[str] = []
        for path in list(self._pending_status_paths.keys()):
            if path not in self._tracked_files:
                continue
            if path in self._inflight_status_paths:
                deferred.append(path)
            else:
                ready.append(path)
        self._pending_status_paths.clear()
        for path in deferred:
            self._pending_status_paths[path] = None

        if not ready:
            return False

        for chunk in chunk_paths(
            ready,
            max_items=MAX_BATCH_PATHS,
            max_bytes=STATUS_BATCH_MAX_BYTES,
            per_item_overhead=STATUS_ENTRY_OVERHEAD_BYTES,
        ):
            for p in chunk:
                self._inflight_status_paths.add(p)

            def _make_cb(batch_paths: list[str]):
                def _cb(
                    ok: bool,
                    result: dict[str, Any] | None,
                    _error: dict[str, Any] | None,
                ) -> None:
                    self._on_status_batch_response(batch_paths, ok, result)

                return _cb

            sent = self._ipc.send_request(
                "get_status_batch",
                {"paths": chunk},
                on_response=_make_cb(chunk),
            )
            if not sent:
                for p in chunk:
                    self._inflight_status_paths.discard(p)
                break

        return False

    def _on_status_batch_response(
        self,
        batch_paths: list[str],
        ok: bool,
        result: dict[str, Any] | None,
    ) -> None:
        for p in batch_paths:
            self._inflight_status_paths.discard(p)

        if ok and isinstance(result, dict):
            # Do NOT advance `_last_state_token` from a partial `get_status_batch`
            # reply; otherwise a subsequent `status_changed` event carrying that same
            # token would skip refreshing other tracked files.
            items = result.get("items")
            if isinstance(items, list):
                for raw in items:
                    if not isinstance(raw, dict):
                        continue
                    entry = PathStatus.from_wire(raw)
                    if entry is None:
                        continue
                    old = self._status_cache.get(entry.path)
                    self._status_cache[entry.path] = entry
                    self._status_cache.move_to_end(entry.path)
                    while len(self._status_cache) > MAX_CACHE_ENTRIES:
                        self._status_cache.popitem(last=False)

                    old_emblem = (
                        emblem_for_state(old.sync_state, symbolic=self._use_symbolic_emblems)
                        if old is not None
                        else None
                    )
                    new_emblem = emblem_for_state(
                        entry.sync_state, symbolic=self._use_symbolic_emblems
                    )
                    if old is None:
                        if new_emblem is not None:
                            self._invalidate_path(entry.path)
                    elif (
                        old_emblem != new_emblem
                        or old.sync_state != entry.sync_state
                        or old.available_offline != entry.available_offline
                        or old.has_pending_changes != entry.has_pending_changes
                        or old.has_conflict != entry.has_conflict
                    ):
                        self._invalidate_path(entry.path)

        # If more refreshes arrived while this batch was in flight, flush them now.
        if self._pending_status_paths and self._batch_idle_id is None and self._ipc.is_connected:
            self._batch_idle_id = GLib.idle_add(self._flush_status_batch)

    def update_file_info(self, file_info: Any) -> None:
        if file_info is None or _is_file_gone(file_info):
            return

        path = extract_local_path(file_info)
        if path is None:
            return

        if self._mountpoint is None:
            self._track_pre_connect(path, file_info)
            return

        if not is_under_root(path, self._mountpoint):
            return

        self._track_file(path, file_info)

        cached = self._status_cache.get(path)
        if cached is not None:
            self._status_cache.move_to_end(path)
            emblem = emblem_for_state(cached.sync_state, symbolic=self._use_symbolic_emblems)
            if emblem is not None:
                try:
                    file_info.add_emblem(emblem)
                except Exception:
                    pass
            return

        if self._ipc.is_connected and self._mounted:
            self._enqueue_status_refresh([path])

    def _provisional_status(self, path: str, file_info: Any) -> PathStatus:
        is_root = self._mountpoint is not None and path == self._mountpoint
        is_dir = False
        try:
            fn = getattr(file_info, "is_directory", None)
            if callable(fn):
                is_dir = bool(fn())
        except Exception:
            is_dir = is_root
        return PathStatus(
            path=path,
            rel_path="" if is_root else os.path.basename(path),
            item_id=None if is_root else "__pending_lookup__",
            kind="folder" if (is_root or is_dir) else "file",
            sync_state="cached" if is_root else "online_only",
            available_offline=False,
            has_pending_changes=False,
            has_conflict=False,
        )

    def _perform_batched_action(self, action_id: str, paths: list[str]) -> None:
        if not paths or not self._ipc.is_connected:
            return
        for chunk in chunk_paths(
            paths,
            max_items=MAX_BATCH_PATHS,
            max_bytes=ACTION_BATCH_MAX_BYTES,
        ):
            def _make_cb(affected_paths: list[str]):
                def _cb(
                    ok: bool,
                    _result: dict[str, Any] | None,
                    error: dict[str, Any] | None,
                ) -> None:
                    if not ok:
                        _logger.warning("IPC action %s failed: %s", action_id, error)
                        return
                    if self._mounted:
                        self._enqueue_status_refresh(affected_paths)

                return _cb

            self._ipc.send_request(
                "perform_action",
                {"action": action_id, "paths": chunk},
                on_response=_make_cb(chunk),
            )

    def _perform_copy_share_link(self, path: str) -> None:
        if not self._ipc.is_connected:
            return

        def _on_share_response(
            ok: bool,
            result: dict[str, Any] | None,
            error: dict[str, Any] | None,
        ) -> None:
            if not ok or not isinstance(result, dict):
                _logger.warning("IPC copy_share_link failed for %s: %s", path, error)
                return
            share_url = result.get("share_url")
            if isinstance(share_url, str) and share_url:
                copy_text_to_clipboard(
                    share_url, preferred_gdk_version=self._preferred_gdk_version
                )
            else:
                _logger.warning("IPC copy_share_link returned no share_url for %s", path)

        self._ipc.send_request(
            "perform_action",
            {"action": "copy_share_link", "paths": [path]},
            on_response=_on_share_response,
        )

    def build_menu_items(self, fm_module: Any, files: list[Any]) -> list[Any]:
        """Builds state-aware context menu items for `files` without blocking the UI thread."""
        if not files or not self._ipc.is_connected or not self._mounted or self._mountpoint is None:
            return []

        total_selected = len(files)
        actionable: list[PathStatus] = []
        uncached: list[str] = []
        seen_paths: set[str] = set()

        for file_info in files:
            if file_info is None or _is_file_gone(file_info):
                continue
            path = extract_local_path(file_info)
            if path is None or not is_under_root(path, self._mountpoint):
                continue
            if path in seen_paths:
                continue
            seen_paths.add(path)
            self._track_file(path, file_info)

            cached = self._status_cache.get(path)
            if cached is None:
                uncached.append(path)
                actionable.append(self._provisional_status(path, file_info))
            elif cached.sync_state not in ("outside_mount", "ignored"):
                actionable.append(cached)

        if uncached:
            self._enqueue_status_refresh(uncached)

        if not actionable:
            return []

        non_root = [
            e for e in actionable if e.path != self._mountpoint and (e.rel_path != "")
        ]

        menu_item_cls = fm_module.MenuItem
        items: list[Any] = []

        # 1. Make Available Offline
        offline_targets = [e.path for e in non_root if not e.available_offline]
        if offline_targets:
            item = menu_item_cls(
                name="OutpostDrive::make_available_offline",
                label="Make Available Offline",
                tip="Keep selected items downloaded on this device",
                icon=emblem_for_state("available_offline", symbolic=self._use_symbolic_emblems)
                or "",
            )
            item.connect(
                "activate",
                lambda *_a, targets=list(offline_targets): self._perform_batched_action(
                    "make_available_offline", targets
                ),
            )
            items.append(item)

        # 2. Free Up Space (only clean cached/offline items without pending changes or conflicts)
        evict_targets = [
            e.path
            for e in non_root
            if not e.has_pending_changes
            and not e.has_conflict
            and e.sync_state not in ("pending_changes", "uploading", "conflict")
            and (
                e.available_offline
                or e.sync_state in ("cached", "available_offline", "downloading")
            )
        ]
        if evict_targets:
            item = menu_item_cls(
                name="OutpostDrive::free_up_space",
                label="Free Up Space",
                tip="Remove local cached copies and keep items online only",
                icon=emblem_for_state("online_only", symbolic=self._use_symbolic_emblems) or "",
            )
            item.connect(
                "activate",
                lambda *_a, targets=list(evict_targets): self._perform_batched_action(
                    "free_up_space", targets
                ),
            )
            items.append(item)

        # 3. Copy Share Link (single non-root item with a known server item_id, matching daemon.rs)
        if total_selected == 1 and len(non_root) == 1:
            single = non_root[0]
            if single.item_id is not None:
                item = menu_item_cls(
                    name="OutpostDrive::copy_share_link",
                    label="Copy Share Link",
                    tip="Copy an Outpost Drive Share Link for this item",
                    icon="",
                )
                item.connect(
                    "activate",
                    lambda *_a, target=single.path: self._perform_copy_share_link(target),
                )
                items.append(item)

        # 4. Resolve Conflict… (only when selection includes conflicted item(s))
        if any(e.has_conflict or e.sync_state == "conflict" for e in actionable):
            item = menu_item_cls(
                name="OutpostDrive::resolve_conflicts",
                label="Resolve Conflict…",
                tip="Open Outpost Drive Conflicts to resolve sync conflicts",
                icon=emblem_for_state("conflict", symbolic=self._use_symbolic_emblems) or "",
            )
            item.connect("activate", lambda *_a: launch_resolve_conflicts())
            items.append(item)

        return items


_REGISTERED_GTYPE_NAMES: set[str] = set()


def _gtype_exists(name: str) -> bool:
    if name in _REGISTERED_GTYPE_NAMES:
        return True
    try:
        gtype = GObject.type_from_name(name)
        return gtype != GObject.TYPE_INVALID
    except RuntimeError:
        return False


def _unique_gtype_name(base_name: str) -> str:
    """Generates a non-colliding GType name (useful when multiple APIs load in one test process)."""
    candidate = base_name
    suffix = 2
    while _gtype_exists(candidate):
        candidate = f"{base_name}_{suffix}"
        suffix += 1
    _REGISTERED_GTYPE_NAMES.add(candidate)
    return candidate


def _extract_files_arg(args: tuple[Any, ...]) -> list[Any]:
    """Handles both `(files,)` (Nautilus 4.0/4.1) and `(window, files)` (Nautilus 3/Nemo/Caja)."""
    if len(args) == 1:
        raw = args[0]
    elif len(args) >= 2:
        raw = args[1]
    else:
        return []
    if raw is None:
        return []
    return list(raw)


def _extract_folder_arg(args: tuple[Any, ...]) -> Any | None:
    """Handles both `(folder,)` (Nautilus 4.0/4.1) and `(window, folder)` (Nautilus 3/Nemo/Caja)."""
    if len(args) == 1:
        return args[0]
    if len(args) >= 2:
        return args[1]
    return None


def create_extension_class(
    fm_module: Any,
    *,
    fm_name: str,
    class_name: str | None = None,
    use_symbolic_emblems: bool = True,
    preferred_gdk_version: str | None = None,
) -> type:
    """Builds a GObject InfoProvider + MenuProvider class bound to `fm_module`."""
    info_provider = fm_module.InfoProvider
    menu_provider = fm_module.MenuProvider
    op_complete = getattr(getattr(fm_module, "OperationResult", None), "COMPLETE", 0)
    cls_name = class_name or f"OutpostDrive{fm_name.title()}Extension"
    gtype_name = _unique_gtype_name(cls_name)

    class _OutpostDriveExtension(GObject.GObject, info_provider, menu_provider):  # type: ignore[misc]
        __gtype_name__ = gtype_name

        def __init__(self) -> None:
            GObject.GObject.__init__(self)
            self._fm_module = fm_module
            self._fm_name = fm_name
            self._use_symbolic_emblems = use_symbolic_emblems
            self._controller = OutpostDriveController(
                fm_name=fm_name,
                use_symbolic_emblems=use_symbolic_emblems,
                preferred_gdk_version=preferred_gdk_version,
            )

        def close(self) -> None:
            self._controller.close()

        def update_file_info(self, file: Any) -> Any:
            self._controller.update_file_info(file)
            return op_complete

        def get_file_items(self, *args: Any) -> list[Any]:
            files = _extract_files_arg(args)
            if not files:
                return []
            return self._controller.build_menu_items(self._fm_module, files)

        def get_background_items(self, *args: Any) -> list[Any]:
            folder = _extract_folder_arg(args)
            if folder is None:
                return []
            return self._controller.build_menu_items(self._fm_module, [folder])

    _OutpostDriveExtension.__name__ = cls_name
    _OutpostDriveExtension.__qualname__ = cls_name
    return _OutpostDriveExtension

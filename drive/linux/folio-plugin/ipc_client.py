"""Bounded NDJSON Unix-domain socket IPC client for Outpost Drive Folio plugin.

Speaks the versioned `outpost-drive-ipc` v1 wire protocol
(`drive/crates/outpost-drive-ipc/src/protocol.rs`) directly over
`$XDG_RUNTIME_DIR/outpost-drive/ipc.sock` (or `$OUTPOST_DRIVE_SOCKET`)
with strict frame-size, UTF-8, correlation-ID, and total-deadline bounds.
"""

from __future__ import annotations

import json
import os
import socket
import time
import uuid
from typing import Any

try:
    import tomllib  # Python 3.11+
except ImportError:  # pragma: no cover
    tomllib = None  # type: ignore[assignment]

IPC_PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 1024 * 1024
DEFAULT_MOUNT_DIR_NAME = "Outpost Drive"

CANONICAL_SYNC_LABELS: dict[str, str] = {
    "online_only": "Online only",
    "downloading": "Syncing",
    "uploading": "Syncing",
    "pending_changes": "Pending Changes",
    "available_offline": "Available Offline",
    "cached": "Auto-cached",
    "conflict": "Sync Conflict",
    "error": "Sync Error",
}


class IpcClientError(Exception):
    """Base error for local transport, encoding, timeout, or framing failures."""


class IpcUnreachableError(IpcClientError):
    """Raised when the daemon socket does not exist or refuses connections."""


class IpcTimeoutError(IpcClientError):
    """Raised when connecting, sending, or awaiting a reply exceeds the deadline."""


class IpcFrameTooLargeError(IpcClientError):
    """Raised when an IPC request or response exceeds MAX_FRAME_BYTES."""


class IpcEncodingError(IpcClientError):
    """Raised when a path or payload contains invalid UTF-8 (e.g. surrogate bytes)."""


class IpcProtocolError(IpcClientError):
    """Raised when the daemon closes early or returns malformed/mismatched NDJSON."""


class IpcRemoteError(Exception):
    """Raised when the daemon replies with `ok: false`."""

    def __init__(self, code: str, message: str) -> None:
        super().__init__(message)
        self.code = code
        self.message = message


def resolve_socket_path() -> str | None:
    """Resolves $OUTPOST_DRIVE_SOCKET or $XDG_RUNTIME_DIR/outpost-drive/ipc.sock."""
    override = os.environ.get("OUTPOST_DRIVE_SOCKET", "")
    if override:
        return override
    runtime_dir = os.environ.get("XDG_RUNTIME_DIR", "")
    if not runtime_dir or not os.path.isabs(runtime_dir):
        return None
    return os.path.join(runtime_dir, "outpost-drive", "ipc.sock")


def resolve_config_path() -> str | None:
    """Resolves $OUTPOST_DRIVE_CONFIG or $XDG_CONFIG_HOME/outpost-drive/config.toml."""
    override = os.environ.get("OUTPOST_DRIVE_CONFIG", "")
    if override:
        return override
    xdg_config = os.environ.get("XDG_CONFIG_HOME", "")
    if xdg_config and os.path.isabs(xdg_config):
        return os.path.join(xdg_config, "outpost-drive", "config.toml")
    home = os.environ.get("HOME", "")
    if home and os.path.isabs(home):
        return os.path.join(home, ".config", "outpost-drive", "config.toml")
    return None


def resolve_fallback_mountpoint() -> str | None:
    """Reads configured mountpoint from config.toml or falls back to ~/Outpost Drive."""
    cfg_path = resolve_config_path()
    if cfg_path and tomllib is not None and os.path.isfile(cfg_path):
        try:
            with open(cfg_path, "rb") as fh:
                data = tomllib.load(fh)
            mp = data.get("mountpoint")
            if isinstance(mp, str) and mp:
                return os.path.expanduser(mp)
        except OSError:
            pass
        except ValueError:
            pass

    home = os.environ.get("HOME", "")
    if home and os.path.isabs(home):
        return os.path.join(home, DEFAULT_MOUNT_DIR_NAME)
    return None


def format_place_path(mountpoint: str) -> str:
    """Formats a mountpoint for Folio `places`, using `~/` when under $HOME."""
    norm_mp = os.path.normpath(mountpoint)
    home = os.environ.get("HOME", "")
    if home and os.path.isabs(home):
        norm_home = os.path.normpath(home)
        if norm_mp == norm_home:
            return "~"
        prefix = norm_home.rstrip("/") + "/"
        if norm_mp.startswith(prefix):
            return "~/" + norm_mp[len(prefix) :]
    return norm_mp


def validate_utf8_text(value: str) -> str:
    """Ensures `value` contains no lone UTF-16 surrogates from surrogateescape argv."""
    try:
        value.encode("utf-8")
    except UnicodeEncodeError as exc:
        raise IpcEncodingError("File name isn't valid UTF-8.") from exc
    return value


def _remaining_timeout(deadline: float) -> float:
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise IpcTimeoutError("IPC request timed out")
    return remaining


def ipc_request(
    method: str,
    params: dict[str, Any] | None = None,
    *,
    timeout: float = 2.0,
) -> dict[str, Any]:
    """Sends one NDJSON request over the daemon Unix socket and returns `result`."""
    sock_path = resolve_socket_path()
    if not sock_path:
        raise IpcUnreachableError("XDG_RUNTIME_DIR is unset or relative")

    req_id = f"folio-{uuid.uuid4().hex[:12]}"
    envelope: dict[str, Any] = {
        "v": IPC_PROTOCOL_VERSION,
        "id": req_id,
        "method": method,
    }
    if params is not None:
        envelope["params"] = params

    try:
        encoded = (json.dumps(envelope, separators=(",", ":"), ensure_ascii=False) + "\n").encode(
            "utf-8"
        )
    except UnicodeEncodeError as exc:
        raise IpcEncodingError("File name isn't valid UTF-8.") from exc

    if len(encoded) > MAX_FRAME_BYTES:
        raise IpcFrameTooLargeError("IPC request exceeds maximum frame size")

    deadline = time.monotonic() + max(timeout, 0.05)

    try:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    except OSError as exc:
        raise IpcUnreachableError(f"failed to create Unix socket: {exc}") from exc

    try:
        sock.settimeout(_remaining_timeout(deadline))
        try:
            sock.connect(sock_path)
        except (FileNotFoundError, ConnectionRefusedError, PermissionError) as exc:
            raise IpcUnreachableError(f"daemon socket unreachable: {exc}") from exc

        view = memoryview(encoded)
        sent = 0
        while sent < len(encoded):
            sock.settimeout(_remaining_timeout(deadline))
            n = sock.send(view[sent:])
            if n <= 0:
                raise IpcProtocolError("IPC socket closed during send")
            sent += n

        buf = bytearray()
        while True:
            sock.settimeout(_remaining_timeout(deadline))
            chunk = sock.recv(65536)
            if not chunk:
                break
            nl_idx = chunk.find(b"\n")
            if nl_idx != -1:
                if len(buf) + nl_idx > MAX_FRAME_BYTES:
                    raise IpcFrameTooLargeError("IPC response exceeds maximum frame size")
                buf.extend(chunk[:nl_idx])
                break
            if len(buf) + len(chunk) > MAX_FRAME_BYTES:
                raise IpcFrameTooLargeError("IPC response exceeds maximum frame size")
            buf.extend(chunk)
    except IpcClientError:
        raise
    except (socket.timeout, TimeoutError) as exc:
        raise IpcTimeoutError(f"IPC request timed out: {exc}") from exc
    except OSError as exc:
        raise IpcProtocolError(f"IPC socket I/O error: {exc}") from exc
    finally:
        try:
            sock.close()
        except OSError:
            pass

    if not buf:
        raise IpcProtocolError("empty IPC response")

    try:
        resp = json.loads(buf.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise IpcProtocolError(f"invalid JSON response from daemon: {exc}") from exc

    if not isinstance(resp, dict):
        raise IpcProtocolError("daemon response is not a JSON object")
    if resp.get("v") != IPC_PROTOCOL_VERSION:
        raise IpcProtocolError(f"unsupported IPC protocol version: {resp.get('v')!r}")

    ok = bool(resp.get("ok", False))
    resp_id = resp.get("id")
    if ok:
        if resp_id != req_id:
            raise IpcProtocolError("mismatched IPC response correlation id")
    else:
        if resp_id not in (None, req_id):
            raise IpcProtocolError("mismatched IPC error correlation id")
        err = resp.get("error") or {}
        code = str(err.get("code") or "ipc_error")
        message = str(err.get("message") or "IPC request failed")
        raise IpcRemoteError(code, message)

    result = resp.get("result")
    if not isinstance(result, dict):
        raise IpcProtocolError("daemon response missing object result")
    return result

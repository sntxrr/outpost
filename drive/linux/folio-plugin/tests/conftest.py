"""Shared test fixtures for Outpost Drive Folio ("folio": 1) plugin contract tests.

Provides a real Unix-domain NDJSON IPC server speaking the exact v1
`outpost-drive-ipc` wire protocol (`drive/crates/outpost-drive-ipc/src/protocol.rs`)
with deterministic synchronization (zero `time.sleep` waits).
"""

from __future__ import annotations

import json
import os
import select
import socket
import subprocess
import threading
from pathlib import Path
from typing import Any, Callable

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
IPC_PROTOCOL_VERSION = 1
MAX_FRAME_BYTES = 1024 * 1024


class LiveIpcServer:
    """Real Unix-domain NDJSON server speaking outpost-drive-ipc v1."""

    def __init__(
        self,
        socket_path: Path,
        handler: Callable[[dict[str, Any]], dict[str, Any] | None],
    ) -> None:
        self.socket_path = socket_path
        self.handler = handler
        self.requests: list[dict[str, Any]] = []
        self._lock = threading.Lock()
        self._stop_r, self._stop_w = os.pipe()
        self._ready = threading.Event()
        self._sock: socket.socket | None = None
        self._thread = threading.Thread(target=self._serve, daemon=True)

    def start(self) -> "LiveIpcServer":
        self.socket_path.parent.mkdir(parents=True, exist_ok=True)
        os.chmod(self.socket_path.parent, 0o700)
        if self.socket_path.exists():
            self.socket_path.unlink()
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.bind(str(self.socket_path))
        os.chmod(self.socket_path, 0o600)
        sock.listen(16)
        sock.setblocking(False)
        self._sock = sock
        self._thread.start()
        assert self._ready.wait(timeout=5.0), "IPC server thread did not start"
        return self

    def close(self) -> None:
        try:
            os.write(self._stop_w, b"x")
        except OSError:
            pass
        self._thread.join(timeout=5.0)
        if self._sock is not None:
            try:
                self._sock.close()
            except OSError:
                pass
        for fd in (self._stop_r, self._stop_w):
            try:
                os.close(fd)
            except OSError:
                pass
        if self.socket_path.exists():
            try:
                self.socket_path.unlink()
            except OSError:
                pass

    def _serve(self) -> None:
        assert self._sock is not None
        self._ready.set()
        while True:
            readable, _, _ = select.select([self._sock, self._stop_r], [], [])
            if self._stop_r in readable:
                break
            if self._sock in readable:
                try:
                    conn, _ = self._sock.accept()
                except OSError:
                    continue
                t = threading.Thread(target=self._handle_conn, args=(conn,), daemon=True)
                t.start()

    def _handle_conn(self, conn: socket.socket) -> None:
        with conn:
            conn.settimeout(5.0)
            buf = bytearray()
            while True:
                try:
                    chunk = conn.recv(65536)
                except OSError:
                    break
                if not chunk:
                    break
                buf.extend(chunk)
                while b"\n" in buf:
                    idx = buf.index(b"\n")
                    raw = bytes(buf[:idx]).strip()
                    del buf[: idx + 1]
                    if not raw:
                        continue
                    req = json.loads(raw.decode("utf-8"))
                    with self._lock:
                        self.requests.append(req)
                    resp = self.handler(req)
                    if resp is None:
                        # Handler intentionally withholds response (e.g. stall test).
                        return
                    payload = (json.dumps(resp, separators=(",", ":")) + "\n").encode("utf-8")
                    try:
                        conn.sendall(payload)
                    except OSError:
                        return


def ok_response(req: dict[str, Any], result: dict[str, Any]) -> dict[str, Any]:
    return {
        "v": IPC_PROTOCOL_VERSION,
        "id": req.get("id"),
        "ok": True,
        "result": result,
    }


def err_response(req: dict[str, Any], code: str, message: str) -> dict[str, Any]:
    return {
        "v": IPC_PROTOCOL_VERSION,
        "id": req.get("id"),
        "ok": False,
        "error": {"code": code, "message": message},
    }


def run_plugin_command(
    command: list[str],
    *,
    env_overrides: dict[str, str | None] | None = None,
    timeout: float = 10.0,
) -> subprocess.CompletedProcess[str]:
    """Runs a Folio plugin command identically to Folio's Plugins::execute."""
    env = os.environ.copy()
    env["FOLIO_PLUGIN_DIR"] = str(PLUGIN_DIR)
    env["FOLIO_LANGUAGE"] = "en"
    if env_overrides:
        for k, v in env_overrides.items():
            if v is None:
                env.pop(k, None)
            else:
                env[k] = v

    prog = command[0]
    if "/" in prog and not os.path.isabs(prog):
        resolved = str((PLUGIN_DIR / prog).resolve())
        argv = [resolved, *command[1:]]
    else:
        argv = list(command)

    return subprocess.run(
        argv,
        cwd=str(PLUGIN_DIR),
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        timeout=timeout,
        check=False,
    )


@pytest.fixture
def make_ipc_server(tmp_path: Path):
    servers: list[LiveIpcServer] = []

    def _factory(
        handler: Callable[[dict[str, Any]], dict[str, Any] | None],
        *,
        runtime_dir: Path | None = None,
    ) -> tuple[LiveIpcServer, Path]:
        rt = runtime_dir or (tmp_path / f"run-{len(servers)}")
        sock_path = rt / "outpost-drive" / "ipc.sock"
        srv = LiveIpcServer(sock_path, handler).start()
        servers.append(srv)
        return srv, rt

    yield _factory

    for srv in servers:
        srv.close()

"""Live integration test exercising the shared Nautilus/Nemo/Caja GLib async IPC client
against a real compiled `outpost-drive daemon` 0600 NDJSON Unix-domain socket
(Ticket #1301 / ADR-0039).

Synchronizes strictly on systemd `NOTIFY_SOCKET` (`READY=1`) and GLib main-loop events
with zero `time.sleep` waits.
"""

from __future__ import annotations

import os
import select
import signal
import socket
import stat
import subprocess
from pathlib import Path
from typing import Any

import pytest

from conftest import (
    EXTENSION_DIR,
    find_extension_class,
    load_shim_module,
    pump_glib_until,
)


def _resolve_outpost_drive_bin() -> Path:
    env_bin = os.environ.get("OUTPOST_DRIVE_BIN", "")
    if env_bin:
        p = Path(env_bin)
        assert p.is_file() and os.access(p, os.X_OK), f"OUTPOST_DRIVE_BIN not executable: {p}"
        return p

    target_dir = Path(
        os.environ.get("CARGO_TARGET_DIR") or (EXTENSION_DIR.parents[2] / "drive/target")
    )
    candidate = target_dir / "debug" / "outpost-drive"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return candidate

    pytest.skip("outpost-drive binary not built; run drive/ci/08-nautilus.sh to build and execute")


def _wait_for_sd_notify_ready(notify_sock: socket.socket, proc: subprocess.Popen[str]) -> None:
    notify_sock.setblocking(False)
    checks = 0
    while True:
        readable, _, _ = select.select([notify_sock], [], [], 10.0)
        if not readable:
            rc = proc.poll()
            if rc is None:
                proc.terminate()
                try:
                    _, stderr = proc.communicate(timeout=5.0)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    _, stderr = proc.communicate(timeout=5.0)
            else:
                stderr = proc.stderr.read() if proc.stderr else ""
            raise AssertionError(
                f"timed out waiting for outpost-drive daemon READY=1 (rc={rc}): {stderr}"
            )
        msg = notify_sock.recv(4096).decode("utf-8", errors="replace")
        if "READY=1" in msg.splitlines():
            return
        checks += 1
        assert checks < 64, f"unexpected sd_notify stream without READY=1: {msg!r}"


def test_extension_async_ipc_against_live_outpost_drive_daemon_socket(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    drive_bin = _resolve_outpost_drive_bin()

    home = tmp_path / "home"
    mount = home / "Outpost Drive"
    mount.mkdir(parents=True)
    rt = tmp_path / "run"
    rt.mkdir(mode=0o700)

    sock_path = rt / "outpost-drive" / "ipc.sock"
    notify_path = rt / "notify.sock"
    notify_sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    notify_sock.bind(str(notify_path))

    daemon_env = os.environ.copy()
    daemon_env.update(
        {
            "HOME": str(home),
            "XDG_RUNTIME_DIR": str(rt),
            "XDG_CONFIG_HOME": str(home / ".config"),
            "XDG_DATA_HOME": str(home / ".local" / "share"),
            "XDG_CACHE_HOME": str(home / ".cache"),
            "NOTIFY_SOCKET": str(notify_path),
            "OUTPOST_DRIVE_TRAY": "never",
        }
    )
    daemon_env.pop("OUTPOST_DRIVE_SOCKET", None)

    proc = subprocess.Popen(
        [
            str(drive_bin),
            "--socket",
            str(sock_path),
            "daemon",
            "--mountpoint",
            str(mount),
            "--no-dbus",
            "--no-sleep-listener",
        ],
        env=daemon_env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )

    ext = None
    try:
        _wait_for_sd_notify_ready(notify_sock, proc)

        st = sock_path.stat()
        assert stat.S_ISSOCK(st.st_mode)
        assert stat.S_IMODE(st.st_mode) == 0o600

        # Resolve strictly via XDG_RUNTIME_DIR/outpost-drive/ipc.sock (no override).
        monkeypatch.delenv("OUTPOST_DRIVE_SOCKET", raising=False)
        monkeypatch.setenv("XDG_RUNTIME_DIR", str(rt))

        mod, fake_ns = load_shim_module(
            monkeypatch,
            "outpost_drive_nautilus.py",
            "Nautilus",
            "4.1",
            reject_versions={"4.0"},
        )
        ext = find_extension_class(mod, fake_ns)()

        # Extension connects asynchronously via GLib.io_add_watch and learns mountpoint.
        pump_glib_until(lambda: ext._controller.mountpoint == str(mount))
        assert ext._controller.connected is True

        # Send a real batched status query over the live GLib IPC socket and verify
        # canonical emblem parity with the Rust daemon's response.
        p_in = str(mount / "Notes" / "readme.md")
        p_ignored = str(mount / ".DS_Store")
        p_outside = str(tmp_path / "other.txt")
        batch_result: list[dict[str, Any]] = []

        def _on_batch(ok: bool, res: dict[str, Any] | None, _err: dict[str, Any] | None) -> None:
            assert ok and isinstance(res, dict)
            batch_result.append(res)

        assert ext._controller._ipc.send_request(
            "get_status_batch",
            {"paths": [p_in, p_ignored, p_outside]},
            on_response=_on_batch,
        )
        pump_glib_until(lambda: len(batch_result) == 1)

        import sys

        if str(EXTENSION_DIR) not in sys.path:
            sys.path.insert(0, str(EXTENSION_DIR))
        import outpost_drive_fm as fm

        by_path = {item["path"]: item for item in batch_result[0]["items"]}
        assert by_path[p_outside]["sync_state"] == "outside_mount"
        assert fm.emblem_for_state(by_path[p_outside]["sync_state"], symbolic=True) is None

        assert by_path[p_ignored]["sync_state"] == "ignored"
        assert fm.emblem_for_state(by_path[p_ignored]["sync_state"], symbolic=True) is None

        in_entry = by_path[p_in]
        assert in_entry["sync_state"] == "online_only"
        assert in_entry["emblem"] == "emblem-outpost-online-only"
        assert fm.emblem_for_state(in_entry["sync_state"], symbolic=False) == in_entry["emblem"]
        assert (
            fm.emblem_for_state(in_entry["sync_state"], symbolic=True)
            == f"{in_entry['emblem']}-symbolic"
        )

        # Clean SIGTERM shutdown of the daemon triggers clean disconnect on the GLib watch.
        proc.send_signal(signal.SIGTERM)
        proc.communicate(timeout=10.0)
        pump_glib_until(lambda: not ext._controller.connected)
    finally:
        if ext is not None:
            ext.close()
        notify_sock.close()
        if proc.poll() is None:
            proc.terminate()
            try:
                proc.communicate(timeout=5.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.communicate(timeout=5.0)
        for pipe in (proc.stdout, proc.stderr):
            if pipe is not None and not pipe.closed:
                pipe.close()

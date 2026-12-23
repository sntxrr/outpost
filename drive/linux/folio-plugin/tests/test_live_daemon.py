"""Live integration tests exercising the Folio plugin against a real compiled
`outpost-drive daemon` 0600 NDJSON Unix-domain socket (Ticket #1297 / ADR-0039).

Synchronizes strictly on systemd `NOTIFY_SOCKET` (`READY=1`) and atomic FIFO
signaling — zero `time.sleep` waits.
"""

from __future__ import annotations

import json
import os
import select
import signal
import socket
import stat
import subprocess
import sys
import threading
from pathlib import Path

import pytest

from conftest import PLUGIN_DIR, run_plugin_command


def _resolve_outpost_drive_bin() -> Path:
    env_bin = os.environ.get("OUTPOST_DRIVE_BIN", "")
    if env_bin:
        p = Path(env_bin)
        assert p.is_file() and os.access(p, os.X_OK), f"OUTPOST_DRIVE_BIN not executable: {p}"
        return p

    target_dir = Path(os.environ.get("CARGO_TARGET_DIR") or (PLUGIN_DIR.parents[2] / "drive/target"))
    candidate = target_dir / "debug" / "outpost-drive"
    if candidate.is_file() and os.access(candidate, os.X_OK):
        return candidate

    pytest.skip("outpost-drive binary not built; run drive/ci/05-folio.sh to build and execute")


def _wait_for_sd_notify_ready(notify_sock: socket.socket, proc: subprocess.Popen[str]) -> None:
    notify_sock.setblocking(False)
    deadline_fd_checks = 0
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
        deadline_fd_checks += 1
        assert deadline_fd_checks < 64, f"unexpected sd_notify stream without READY=1: {msg!r}"


def test_plugin_end_to_end_against_live_outpost_drive_daemon_socket(tmp_path: Path) -> None:
    drive_bin = _resolve_outpost_drive_bin()

    home = tmp_path / "home"
    mount = home / "Outpost Drive"
    mount.mkdir(parents=True)
    rt = tmp_path / "run"
    rt.mkdir(mode=0o700)
    cfg_home = home / ".config"
    data_home = home / ".local" / "share"
    cache_home = home / ".cache"

    sock_path = rt / "outpost-drive" / "ipc.sock"
    notify_path = rt / "notify.sock"
    notify_sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
    notify_sock.bind(str(notify_path))

    daemon_env = os.environ.copy()
    daemon_env.update(
        {
            "HOME": str(home),
            "XDG_RUNTIME_DIR": str(rt),
            "XDG_CONFIG_HOME": str(cfg_home),
            "XDG_DATA_HOME": str(data_home),
            "XDG_CACHE_HOME": str(cache_home),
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

    try:
        _wait_for_sd_notify_ready(notify_sock, proc)

        # Verify daemon bound a real 0600 Unix domain socket.
        st = sock_path.stat()
        assert stat.S_ISSOCK(st.st_mode)
        assert stat.S_IMODE(st.st_mode) == 0o600

        # Prepare a PATH containing the real compiled `outpost-drive` binary.
        bin_dir = tmp_path / "bin"
        bin_dir.mkdir()
        os.symlink(drive_bin, bin_dir / "outpost-drive")

        # Prepare a stub Offline Manager UI binary synchronized via a named FIFO (zero sleep).
        ui_fifo = tmp_path / "ui-args.fifo"
        os.mkfifo(ui_fifo)
        ui_bin = tmp_path / "stub-outpost-drive-ui"
        ui_bin.write_text(
            f"""#!/usr/bin/env python3
import json, sys
with open({str(ui_fifo)!r}, "w", encoding="utf-8") as fh:
    json.dump(sys.argv[1:], fh)
""",
            encoding="utf-8",
        )
        os.chmod(ui_bin, 0o755)

        plugin_env = {
            "HOME": str(home),
            "XDG_RUNTIME_DIR": str(rt),
            "XDG_CONFIG_HOME": str(cfg_home),
            "OUTPOST_DRIVE_SOCKET": None,
            "OUTPOST_DRIVE_CONFIG": None,
            "OUTPOST_DRIVE_UI_BIN": str(ui_bin),
            "PATH": f"{bin_dir}:{os.environ.get('PATH', '')}",
        }

        # 1. `poll` against real daemon socket.
        r_poll = run_plugin_command(["./poll"], env_overrides=plugin_env)
        assert r_poll.returncode == 0, r_poll.stderr
        poll_body = json.loads(r_poll.stdout)
        assert "items" not in poll_body
        assert poll_body["places"] == [
            {
                "path": "~/Outpost Drive",
                "icon": "outpost-drive.svg",
                "status": "signed out",
                "tone": "quiet",
            }
        ]
        assert poll_body["actions"] == []
        assert ":1:signed_out:0:" in poll_body["state"]
        assert poll_body["state"].startswith(f"{proc.pid}:1:signed_out:0:")

        # 2. `details` against real daemon socket (in-mount, ignored, outside-mount, hostile path).
        r_in_mount = run_plugin_command(
            ["./details", str(mount / "Notes" / "hello.md")],
            env_overrides=plugin_env,
        )
        assert r_in_mount.returncode == 0, r_in_mount.stderr
        assert json.loads(r_in_mount.stdout) == [["Outpost Drive", "Online only"]]

        r_ignored = run_plugin_command(
            ["./details", str(mount / ".DS_Store")],
            env_overrides=plugin_env,
        )
        assert r_ignored.returncode == 0, r_ignored.stderr
        assert json.loads(r_ignored.stdout) == []

        r_outside = run_plugin_command(
            ["./details", str(tmp_path / "outside.md")],
            env_overrides=plugin_env,
        )
        assert r_outside.returncode == 0, r_outside.stderr
        assert json.loads(r_outside.stdout) == []

        r_hostile = run_plugin_command(
            ["./details", str(mount / "weird 'quote' $(echo hi)\nfile.md")],
            env_overrides=plugin_env,
        )
        assert r_hostile.returncode == 0, r_hostile.stderr
        assert json.loads(r_hostile.stdout) == [["Outpost Drive", "Online only"]]

        # 3. `action` error/status paths against real live signed-out daemon socket.
        r_offline_act = run_plugin_command(
            ["./action", "make-available-offline", str(mount / "Notes" / "hello.md")],
            env_overrides=plugin_env,
        )
        assert r_offline_act.returncode == 1
        offline_err = json.loads(r_offline_act.stdout)["error"]
        assert offline_err[0] == "Couldn't mark items Available Offline: %1"
        assert "not signed in" in offline_err[1].lower()

        r_free_act = run_plugin_command(
            ["./action", "free-up-space", str(mount / "Notes" / "hello.md")],
            env_overrides=plugin_env,
        )
        assert r_free_act.returncode == 0
        assert json.loads(r_free_act.stdout) == {"notice": "Already Online only."}

        r_share_act = run_plugin_command(
            ["./action", "copy-share-link", str(mount / "Notes" / "hello.md")],
            env_overrides=plugin_env,
        )
        assert r_share_act.returncode == 1
        share_err = json.loads(r_share_act.stdout)["error"]
        assert share_err[0] == "Couldn't get a Share Link for %1: %2"
        assert share_err[1] == "hello.md"
        assert "not signed in" in share_err[2].lower()

        # 4. `action resolve-conflicts` invokes the real `outpost-drive open-ui --tab conflicts`
        #    binary which talks to the real daemon socket and spawns stub UI with `--tab conflicts`.
        ui_args_box: list[list[str]] = []

        def _read_fifo() -> None:
            with open(ui_fifo, "r", encoding="utf-8") as fh:
                ui_args_box.append(json.loads(fh.read()))

        reader = threading.Thread(target=_read_fifo, daemon=True)
        reader.start()

        r_resolve = run_plugin_command(
            ["./action", "resolve-conflicts", str(mount / "Notes" / "hello.md")],
            env_overrides=plugin_env,
        )
        assert r_resolve.returncode == 0, r_resolve.stderr
        assert json.loads(r_resolve.stdout) == {"notice": "Opened Outpost Drive conflicts."}

        reader.join(timeout=5.0)
        assert ui_args_box, "stub Offline Manager UI was not spawned by outpost-drive open-ui"
        assert ui_args_box[0] == ["--tab", "conflicts", "--socket", str(sock_path)]
    finally:
        notify_sock.close()
        if proc.poll() is None:
            proc.send_signal(signal.SIGTERM)
            try:
                proc.wait(timeout=10.0)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait(timeout=5.0)

    assert proc.returncode == 0, f"daemon did not exit cleanly on SIGTERM: {proc.stderr.read()}"


def test_ipc_client_enforces_bounded_timeout_and_strict_correlation_id(tmp_path: Path) -> None:
    sys.path.insert(0, str(PLUGIN_DIR))
    try:
        import ipc_client
    finally:
        sys.path.remove(str(PLUGIN_DIR))

    # 1. Stalling peer triggers IpcTimeoutError (distinct from IpcUnreachableError).
    rt = tmp_path / "stall-rt"
    sock_path = rt / "outpost-drive" / "ipc.sock"
    sock_path.parent.mkdir(parents=True, mode=0o700)

    srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv.bind(str(sock_path))
    srv.listen(4)
    release = threading.Event()
    accepted = threading.Event()

    def _stall_server() -> None:
        conn, _ = srv.accept()
        accepted.set()
        with conn:
            conn.recv(4096)
            release.wait(timeout=5.0)

    t = threading.Thread(target=_stall_server, daemon=True)
    t.start()

    old_sock = os.environ.get("OUTPOST_DRIVE_SOCKET")
    os.environ["OUTPOST_DRIVE_SOCKET"] = str(sock_path)
    try:
        with pytest.raises(ipc_client.IpcTimeoutError):
            ipc_client.ipc_request("get_status", timeout=0.25)
        assert accepted.wait(timeout=5.0), "stalling server never accepted connection"
    finally:
        release.set()
        t.join(timeout=5.0)
        srv.close()

    # 2. Successful response with null/mismatched id is rejected as IpcProtocolError.
    bad_sock = rt / "outpost-drive" / "bad-id.sock"
    srv2 = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    srv2.bind(str(bad_sock))
    srv2.listen(4)

    def _bad_id_server() -> None:
        conn, _ = srv2.accept()
        with conn:
            conn.recv(4096)
            conn.sendall(b'{"v":1,"id":null,"ok":true,"result":{}}\n')

    t2 = threading.Thread(target=_bad_id_server, daemon=True)
    t2.start()
    os.environ["OUTPOST_DRIVE_SOCKET"] = str(bad_sock)
    try:
        with pytest.raises(ipc_client.IpcProtocolError):
            ipc_client.ipc_request("get_status", timeout=2.0)
    finally:
        t2.join(timeout=5.0)
        srv2.close()
        if old_sock is None:
            os.environ.pop("OUTPOST_DRIVE_SOCKET", None)
        else:
            os.environ["OUTPOST_DRIVE_SOCKET"] = old_sock

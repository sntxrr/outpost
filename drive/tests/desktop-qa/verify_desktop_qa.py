#!/usr/bin/env python3
"""Automated Linux container desktop-QA verification harness (Ticket #1306 / ADR-0039).

Runs against a REAL compiled `outpost` HTTPS server, a REAL compiled `outpost-drive`
FUSE3 daemon mounted over `/dev/fuse`, and REAL Linux `/proc/<pid>/cmdline` inspection
to prove every automated desktop-QA invariant end-to-end:

  1. Fixture seeding completeness (>10 MiB PNG/JPEG/PDF/MP4, Notes/.obsidian/ via
     Local Disk + rescan + honest REST API `external_tool` probe, local ignored
     `.git/` + editor lock/swap files staying strictly local-only, and a real live
     2-device conflict with authentic `"QA Remote Laptop"` attribution).
  2. Proactive `$XDG_CACHE_HOME/thumbnails/{normal,large}/` pre-population on
     FUSE `readdir` (valid PNGs with CRC-32, FreeDesktop <=128px / <=256px sizing,
     plain uncompressed `tEXt` `Thumb::URI` / `Thumb::MTime` / `Thumb::Size`, `0600`
     files / `0700` dirs) with ZERO full-file hydration of >10 MiB `online_only` files.
  3. Cold >10 MiB thumbnailer guard via REAL `/proc/<pid>/cmdline`:
     - Simulated Dolphin (`kioworker .../kio/thumbnail.so thumbnail`) blocked past
       256 KiB with `EIO` (never hydrates) while block 0 header sniff succeeds
     - Simulated GNOME/Nautilus (`bwrap ... glycin-loaders` and
       `bwrap ... gdk-pixbuf-thumbnailer`) blocked past 256 KiB with `EIO`
     - Ordinary Dolphin file copy (`kioworker .../kio/file.so file`) SUCCEEDS past
       256 KiB and returns the exact verifiable 256 KiB marker bytes!
  4. Indexer exclusions: `$XDG_CONFIG_HOME/baloofilerc` automatically excludes the
     mountpoint on mount, and virtual root `.trackerignore` is 0-byte read-only
     (`0444`, `EROFS` on write/unlink) and never synced to the server.
  5. Multi-select daemon IPC actions (`Available Offline`, `Free Up Space`,
     `Copy Share Link`), live push transitions, live Folio plugin (`poll` & `details`)
     warning-triangle conflict state, and conflict resolution back to healthy state.
  6. Omarchy plugin lease (`com.tumbleweedlabs.outpost-drive`) automatically
     suppressing generic SNI tray (`tray_mode.effective_show_generic_tray == False`),
     routing `open_ui --tab conflicts` to `omarchy_panel`, and restoring generic
     tray immediately on lease release.

ZERO `time.sleep` waits: synchronizes strictly on `"listening with TLS"`, systemd
`NOTIFY_SOCKET` `READY=1`, IPC NDJSON push subscriptions, and Linux `inotify` +
`select.select`.

Note: Live visual/hardware checks on physical KDE Plasma (Dolphin), GNOME (Nautilus),
and Omarchy (Folio + omarchy-shell) desktops are documented in `RUNBOOK.md` and
remain mandatory before tagging `drive-v1.0.0`.
"""

from __future__ import annotations

import argparse
import ctypes
import errno
import hashlib
import json
import os
import re
import select
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

import fixtures  # noqa: E402
import seed_qa_workspace as qa  # noqa: E402

TEST_PASSPHRASE = "desktop-qa-passphrase-never-in-argv"
LOCAL_DEVICE_NAME = "QA Linux Desktop"
REMOTE_DEVICE_NAME = "QA Remote Laptop"

# Linux inotify constants
_IN_NONBLOCK = 0o0004000
_IN_CLOEXEC = 0o2000000
_IN_CLOSE_WRITE = 0x00000008
_IN_MOVED_TO = 0x00000080
_IN_CREATE = 0x00000100

# Tiny compiled ELF probe binary so `subprocess.run(fake_argv, executable=probe_bin)`
# exposes the EXACT real-world Dolphin / bwrap / glycin argv in `/proc/<pid>/cmdline`
# and performs an exact `pread(2)` syscall at offset 0 or 256 KiB against `/dev/fuse`.
_READ_PROBE_C_SOURCE = r"""
#define _POSIX_C_SOURCE 200809L
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int copy_entire_file(const char *src_path, const char *dst_path) {
    int in_fd = open(src_path, O_RDONLY);
    if (in_fd < 0) {
        int e = errno;
        printf("{\"ok\":false,\"stage\":\"open_src\",\"errno\":%d,\"strerror\":\"%s\"}\n", e, strerror(e));
        return 0;
    }
    int out_fd = open(dst_path, O_WRONLY | O_CREAT | O_TRUNC, 0600);
    if (out_fd < 0) {
        int e = errno;
        close(in_fd);
        printf("{\"ok\":false,\"stage\":\"open_dst\",\"errno\":%d,\"strerror\":\"%s\"}\n", e, strerror(e));
        return 0;
    }
    unsigned char buf[65536];
    unsigned long long total = 0;
    for (;;) {
        ssize_t n = read(in_fd, buf, sizeof(buf));
        if (n == 0) {
            break;
        }
        if (n < 0) {
            int e = errno;
            close(in_fd);
            close(out_fd);
            printf("{\"ok\":false,\"stage\":\"read\",\"errno\":%d,\"strerror\":\"%s\"}\n", e, strerror(e));
            return 0;
        }
        ssize_t written = 0;
        while (written < n) {
            ssize_t w = write(out_fd, buf + written, (size_t)(n - written));
            if (w < 0) {
                int e = errno;
                close(in_fd);
                close(out_fd);
                printf("{\"ok\":false,\"stage\":\"write\",\"errno\":%d,\"strerror\":\"%s\"}\n", e, strerror(e));
                return 0;
            }
            written += w;
        }
        total += (unsigned long long)n;
    }
    close(in_fd);
    close(out_fd);
    printf("{\"ok\":true,\"copied_bytes\":%llu}\n", total);
    return 0;
}

int main(int argc, char **argv) {
    (void)argc;
    (void)argv;
    const char *path = getenv("QA_PROBE_FILE");
    const char *copy_out = getenv("QA_PROBE_COPY_OUT");
    if (path && copy_out && copy_out[0] != '\0') {
        return copy_entire_file(path, copy_out);
    }

    const char *off_s = getenv("QA_PROBE_OFFSET");
    const char *len_s = getenv("QA_PROBE_LEN");
    if (!path || !off_s || !len_s) {
        fprintf(stderr, "missing QA_PROBE_FILE/OFFSET/LEN\n");
        return 2;
    }
    long long offset = strtoll(off_s, NULL, 10);
    size_t length = (size_t)strtoull(len_s, NULL, 10);
    if (length > 65536) {
        fprintf(stderr, "length too large\n");
        return 2;
    }

    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        int e = errno;
        printf("{\"ok\":false,\"stage\":\"open\",\"errno\":%d,\"strerror\":\"%s\"}\n", e, strerror(e));
        return 0;
    }

    unsigned char *buf = malloc(length > 0 ? length : 1);
    if (!buf) {
        close(fd);
        return 3;
    }

    ssize_t n = pread(fd, buf, length, (off_t)offset);
    int saved_errno = errno;
    close(fd);

    if (n < 0) {
        free(buf);
        printf("{\"ok\":false,\"stage\":\"pread\",\"errno\":%d,\"strerror\":\"%s\"}\n",
               saved_errno, strerror(saved_errno));
        return 0;
    }

    printf("{\"ok\":true,\"n\":%zd,\"hex\":\"", n);
    for (ssize_t i = 0; i < n; i++) {
        printf("%02x", buf[i]);
    }
    printf("\"}\n");
    free(buf);
    return 0;
}
"""


def _compile_read_probe(work_dir: Path) -> Path:
    src = work_dir / "qa_read_probe.c"
    out = work_dir / "qa_read_probe"
    src.write_text(_READ_PROBE_C_SOURCE, encoding="utf-8")
    proc = subprocess.run(
        ["cc", "-O2", "-Wall", "-Wextra", "-Werror", "-o", str(out), str(src)],
        capture_output=True,
        text=True,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"failed to compile read probe helper:\n{proc.stderr}")
    return out


def _run_probe_as_argv(
    probe_bin: Path,
    fake_argv: list[str],
    target_file: Path,
    offset: int,
    length: int,
) -> dict[str, Any]:
    env = os.environ.copy()
    env.update(
        {
            "QA_PROBE_FILE": str(target_file),
            "QA_PROBE_OFFSET": str(offset),
            "QA_PROBE_LEN": str(length),
        }
    )
    proc = subprocess.run(
        fake_argv,
        executable=str(probe_bin),
        env=env,
        capture_output=True,
        text=True,
        timeout=20.0,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"read probe exited {proc.returncode} for argv={fake_argv!r}: stderr={proc.stderr!r}"
        )
    return dict(json.loads(proc.stdout))


def _run_copy_probe_as_argv(
    probe_bin: Path,
    fake_argv: list[str],
    src_file: Path,
    dst_file: Path,
) -> dict[str, Any]:
    env = os.environ.copy()
    env.update(
        {
            "QA_PROBE_FILE": str(src_file),
            "QA_PROBE_COPY_OUT": str(dst_file),
        }
    )
    proc = subprocess.run(
        fake_argv,
        executable=str(probe_bin),
        env=env,
        capture_output=True,
        text=True,
        timeout=30.0,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"copy probe exited {proc.returncode} for argv={fake_argv!r}: stderr={proc.stderr!r}"
        )
    return dict(json.loads(proc.stdout))


class InotifyWatcher:
    """Zero-sleep Linux inotify watcher using libc + select.select."""

    def __init__(self) -> None:
        self._libc = ctypes.CDLL("libc.so.6", use_errno=True)
        self._libc.inotify_init1.argtypes = [ctypes.c_int]
        self._libc.inotify_init1.restype = ctypes.c_int
        self._libc.inotify_add_watch.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]
        self._libc.inotify_add_watch.restype = ctypes.c_int
        fd = self._libc.inotify_init1(_IN_NONBLOCK | _IN_CLOEXEC)
        if fd < 0:
            err = ctypes.get_errno()
            raise OSError(err, os.strerror(err))
        self._fd = fd
        self._watched: set[Path] = set()

    def watch_dir(self, path: Path) -> None:
        if path in self._watched or not path.is_dir():
            return
        wd = self._libc.inotify_add_watch(
            self._fd,
            os.fsencode(path),
            _IN_CREATE | _IN_MOVED_TO | _IN_CLOSE_WRITE,
        )
        if wd < 0:
            err = ctypes.get_errno()
            raise OSError(err, f"inotify_add_watch({path}): {os.strerror(err)}")
        self._watched.add(path)

    def wait_for_event(self, deadline: float) -> None:
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("inotify wait deadline expired")
        readable, _, _ = select.select([self._fd], [], [], remaining)
        if readable:
            try:
                os.read(self._fd, 65536)
            except BlockingIOError:
                pass

    def close(self) -> None:
        if self._fd >= 0:
            try:
                os.close(self._fd)
            except OSError:
                pass
            self._fd = -1

    def __enter__(self) -> InotifyWatcher:
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()


def _wait_for_thumbnails_inotify(
    xdg_cache_home: Path,
    expected_paths: list[Path],
    *,
    timeout: float = 20.0,
) -> None:
    """Waits via Linux inotify + select.select (zero `time.sleep`) until every path in
    `expected_paths` exists as a non-empty regular file under `$XDG_CACHE_HOME/thumbnails/`.
    """
    thumbs_root = xdg_cache_home / "thumbnails"
    normal_dir = thumbs_root / "normal"
    large_dir = thumbs_root / "large"
    deadline = time.monotonic() + timeout

    with InotifyWatcher() as watcher:
        while True:
            for d in (xdg_cache_home, thumbs_root, normal_dir, large_dir):
                watcher.watch_dir(d)
            if all(p.is_file() and p.stat().st_size > 0 for p in expected_paths):
                return
            try:
                watcher.wait_for_event(deadline)
            except TimeoutError:
                present = (
                    sorted(str(p.relative_to(xdg_cache_home)) for p in thumbs_root.rglob("*"))
                    if thumbs_root.exists()
                    else []
                )
                missing = [str(p.relative_to(xdg_cache_home)) for p in expected_paths if not p.is_file()]
                raise TimeoutError(
                    f"timed out waiting for XDG thumbnails; missing={missing!r}, present={present!r}"
                ) from None


def _wait_for_sd_notify_ready(
    notify_sock: socket.socket,
    proc: subprocess.Popen[Any],
    stderr_log_path: Path,
    timeout: float = 20.0,
) -> None:
    notify_sock.setblocking(False)
    pidfd: int | None = None
    if hasattr(os, "pidfd_open"):
        try:
            pidfd = os.pidfd_open(proc.pid)
        except OSError:
            pidfd = None
    deadline = time.monotonic() + timeout
    try:
        while True:
            rc = proc.poll()
            if rc is not None:
                stderr = (
                    stderr_log_path.read_text(encoding="utf-8", errors="replace")
                    if stderr_log_path.is_file()
                    else ""
                )
                raise RuntimeError(
                    f"outpost-drive daemon exited before READY=1 (rc={rc}):\n{stderr}"
                )
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                stderr = (
                    stderr_log_path.read_text(encoding="utf-8", errors="replace")
                    if stderr_log_path.is_file()
                    else ""
                )
                raise TimeoutError(
                    f"timed out waiting for outpost-drive READY=1 (rc={proc.poll()}):\n{stderr}"
                )
            watch_fds: list[Any] = [notify_sock]
            if pidfd is not None:
                watch_fds.append(pidfd)
            readable, _, _ = select.select(watch_fds, [], [], remaining)
            if notify_sock in readable:
                msg = notify_sock.recv(4096).decode("utf-8", errors="replace")
                if "READY=1" in msg.splitlines():
                    return
    finally:
        if pidfd is not None:
            try:
                os.close(pidfd)
            except OSError:
                pass


def _is_mounted_in_mountinfo(mountpoint: Path) -> bool:
    target = str(mountpoint).replace(" ", r"\040")
    content = Path("/proc/self/mountinfo").read_text(encoding="utf-8", errors="replace")
    for line in content.splitlines():
        fields = line.split()
        if len(fields) >= 5 and fields[4] == target:
            return True
    return False


def _run_cli_json(
    drive_bin: Path,
    env: dict[str, str],
    socket_path: Path,
    config_path: Path,
    args: list[str],
    *,
    stdin_text: str | None = None,
) -> dict[str, Any]:
    cmd = [
        str(drive_bin),
        "--socket",
        str(socket_path),
        "--config",
        str(config_path),
        "--json",
        *args,
    ]
    proc = subprocess.run(
        cmd,
        env=env,
        input=stdin_text,
        capture_output=True,
        text=True,
        timeout=30.0,
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(
            f"outpost-drive {' '.join(args)} failed (rc={proc.returncode}):\n"
            f"stdout: {proc.stdout}\nstderr: {proc.stderr}"
        )
    return dict(json.loads(proc.stdout))


def _live_cli_login(
    drive_bin: Path,
    env: dict[str, str],
    socket_path: Path,
    config_path: Path,
    api: qa.OutpostApiClient,
    ca_cert_path: Path,
    mountpoint: Path,
    device_name: str,
) -> dict[str, Any]:
    """Runs real `outpost-drive login --no-browser --allow-file-keystore --passphrase-stdin`
    and approves the printed OAuth PKCE URL synchronously from the test web session.
    """
    proc = subprocess.Popen(
        [
            str(drive_bin),
            "--socket",
            str(socket_path),
            "--config",
            str(config_path),
            "--json",
            "login",
            "--server",
            api.base_url,
            "--ca-cert",
            str(ca_cert_path),
            "--mountpoint",
            str(mountpoint),
            "--user-id",
            api.user_id,
            "--device-name",
            device_name,
            "--no-browser",
            "--allow-file-keystore",
            "--passphrase-stdin",
        ],
        env=env,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    assert proc.stdin is not None and proc.stdout is not None and proc.stderr is not None
    try:
        proc.stdin.write(f"{TEST_PASSPHRASE}\n")
        proc.stdin.flush()
        proc.stdin.close()
        proc.stdin = None

        # Wait on complete lines from stdout/stderr until the authorize URL is printed (zero sleep).
        url_re = re.compile(r"(https://\S+/api/v1/oauth/authorize\?\S+)")
        auth_url = ""
        stdout_chunks: list[str] = []
        stderr_chunks: list[str] = []
        out_line_buf = ""
        err_line_buf = ""

        deadline = time.monotonic() + 20.0
        out_fd = proc.stdout.fileno()
        err_fd = proc.stderr.fileno()
        os.set_blocking(out_fd, False)
        os.set_blocking(err_fd, False)
        active_fds = [out_fd, err_fd]

        while not auth_url and active_fds:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise TimeoutError(
                    "timed out waiting for login authorize URL\n"
                    f"stdout={''.join(stdout_chunks)!r}\nstderr={''.join(stderr_chunks)!r}"
                )
            readable, _, _ = select.select(active_fds, [], [], remaining)
            for fd in list(readable):
                try:
                    data = os.read(fd, 8192).decode("utf-8", errors="replace")
                except BlockingIOError:
                    continue
                if not data:
                    active_fds.remove(fd)
                    continue
                if fd == out_fd:
                    stdout_chunks.append(data)
                    out_line_buf += data
                    while "\n" in out_line_buf:
                        line, out_line_buf = out_line_buf.split("\n", 1)
                        m = url_re.search(line)
                        if m:
                            auth_url = m.group(1)
                            break
                else:
                    stderr_chunks.append(data)
                    err_line_buf += data
                    while "\n" in err_line_buf:
                        line, err_line_buf = err_line_buf.split("\n", 1)
                        m = url_re.search(line)
                        if m:
                            auth_url = m.group(1)
                            break
                if auth_url:
                    break

        if not auth_url:
            raise RuntimeError(
                f"login closed output before printing authorize URL (rc={proc.poll()}): "
                f"stdout={''.join(stdout_chunks)!r} stderr={''.join(stderr_chunks)!r}"
            )

        # Approve consent in a worker thread while reading remaining login stdout.
        approve_err: list[Exception] = []

        def _approve() -> None:
            try:
                api.approve_oauth_authorize_url(auth_url, hit_callback=True)
            except Exception as exc:
                approve_err.append(exc)

        t = threading.Thread(target=_approve, daemon=True)
        t.start()

        os.set_blocking(out_fd, True)
        os.set_blocking(err_fd, True)
        rem_out, rem_err = proc.communicate(timeout=20.0)
        t.join(timeout=10.0)
        if approve_err:
            raise RuntimeError(f"OAuth approval failed: {approve_err[0]}") from approve_err[0]
        full_out = "".join(stdout_chunks) + rem_out
        full_err = "".join(stderr_chunks) + rem_err
        if proc.returncode != 0:
            raise RuntimeError(
                f"outpost-drive login failed (rc={proc.returncode}):\nstdout={full_out}\nstderr={full_err}"
            )
        # Parse the JSON object emitted by `--json login` (skipping any non-JSON URL prompt lines).
        for line in reversed(full_out.splitlines()):
            stripped = line.strip()
            if not stripped.startswith("{"):
                continue
            try:
                parsed = json.loads(stripped)
            except json.JSONDecodeError:
                continue
            if isinstance(parsed, dict) and "signed_in" in parsed:
                return parsed
        raise RuntimeError(f"login --json output missing JSON payload: {full_out!r}")
    finally:
        qa.stop_process(proc)


def _assert_valid_xdg_thumbnail(
    thumb_path: Path,
    *,
    expected_uri: str,
    expected_mtime: int,
    expected_size: int,
    max_edge: int,
    expect_real_server_thumb: bool,
) -> fixtures.ParsedPngThumbnail:
    assert thumb_path.is_file(), f"missing XDG thumbnail PNG: {thumb_path}"
    file_mode = stat.S_IMODE(thumb_path.stat().st_mode)
    dir_mode = stat.S_IMODE(thumb_path.parent.stat().st_mode)
    assert file_mode == 0o600, f"{thumb_path} expected mode 0600, got {oct(file_mode)}"
    assert dir_mode == 0o700, f"{thumb_path.parent} expected mode 0700, got {oct(dir_mode)}"

    parsed = fixtures.parse_and_validate_png(thumb_path.read_bytes())
    assert 0 < parsed.width <= max_edge, f"{thumb_path} width={parsed.width} > {max_edge}"
    assert 0 < parsed.height <= max_edge, f"{thumb_path} height={parsed.height} > {max_edge}"
    assert not parsed.has_compressed_thumb_chunks, (
        f"{thumb_path} MUST use plain uncompressed tEXt chunks (no zTXt/iTXt Thumb::*)"
    )
    assert parsed.text_chunks.get(fixtures.THUMB_TEXT_URI) == expected_uri, (
        f"{thumb_path} Thumb::URI mismatch: got {parsed.text_chunks.get(fixtures.THUMB_TEXT_URI)!r}, "
        f"want {expected_uri!r}"
    )
    assert parsed.text_chunks.get(fixtures.THUMB_TEXT_MTIME) == str(expected_mtime), (
        f"{thumb_path} Thumb::MTime mismatch: got {parsed.text_chunks.get(fixtures.THUMB_TEXT_MTIME)!r}, "
        f"want {expected_mtime!r}"
    )
    assert parsed.text_chunks.get(fixtures.THUMB_TEXT_SIZE) == str(expected_size), (
        f"{thumb_path} Thumb::Size mismatch: got {parsed.text_chunks.get(fixtures.THUMB_TEXT_SIZE)!r}, "
        f"want {expected_size!r}"
    )
    if expect_real_server_thumb:
        assert not parsed.is_fallback_icon, (
            f"{thumb_path} unexpectedly carried Outpost::ThumbnailFallback marker instead of real thumbnail"
        )
    return parsed


def run_verification(outpost_bin: Path, outpost_drive_bin: Path, repo_root: Path) -> None:
    if not os.path.exists("/dev/fuse"):
        raise RuntimeError("/dev/fuse is required for automated desktop-QA verification")

    work_dir = Path(tempfile.mkdtemp(prefix="outpost-desktop-qa-e2e-"))
    server = qa.LocalOutpostServer(outpost_bin, work_dir=work_dir / "server")
    (work_dir / "server").mkdir(parents=True, exist_ok=True)
    daemon_proc: subprocess.Popen[bytes] | None = None
    daemon_stderr_fh: Any = None
    daemon_stderr_path = work_dir / "daemon-stderr.log"
    notify_sock: socket.socket | None = None
    api: qa.OutpostApiClient | None = None
    remote_token: str | None = None
    failed = False

    home = work_dir / "home"
    mountpoint = home / "Outpost Drive"
    xdg_cache = work_dir / "xdg-cache"
    xdg_data = work_dir / "xdg-data"
    xdg_config = work_dir / "xdg-config"
    xdg_runtime = work_dir / "xdg-runtime"
    for d in (home, xdg_cache, xdg_data, xdg_config, xdg_runtime):
        d.mkdir(parents=True, exist_ok=True)
    os.chmod(xdg_runtime, 0o700)

    config_path = xdg_config / "outpost-drive" / "config.toml"
    socket_path = xdg_runtime / "outpost-drive" / "ipc.sock"
    notify_path = xdg_runtime / "notify.sock"
    shell_json_path = xdg_config / "omarchy" / "shell.json"

    try:
        print("==> [1/7] Booting live compiled outpost HTTPS server and seeding QA fixtures")
        api = server.start()
        seed_res, remote_token = qa.seed_server_fixtures(
            api,
            remote_device_name=REMOTE_DEVICE_NAME,
            server_data_dir=server.data_dir,
        )

        # Verify honest `.obsidian` server-API behavior + local-disk rescan completeness.
        assert seed_res.obsidian_api_probe_status == 422, (
            f"expected REST POST /api/v1/drive/items/folders(.obsidian) to return 422 "
            f"(invalid_name / external_tool policy in internal/drive/local.go), got "
            f"{seed_res.obsidian_api_probe_status}: {seed_res.obsidian_api_probe_body!r}"
        )
        assert "invalid_name" in seed_res.obsidian_api_probe_body
        assert seed_res.obsidian_seeding_mode == "local_disk_rescan"
        assert set(seed_res.obsidian_seeded_paths) == set(fixtures.OBSIDIAN_VAULT_FILES.keys())
        for rel, meta in seed_res.large_media.items():
            assert meta["size_bytes"] > 10 * 1024 * 1024, f"{rel} must exceed 10 MiB"

        # Compile tiny real-cmdline read probe helper.
        probe_bin = _compile_read_probe(work_dir)

        # Pre-seed an existing user exclusion in baloofilerc to prove idempotent preservation.
        baloofilerc_path = xdg_config / "baloofilerc"
        baloofilerc_path.write_text(
            "[Basic Settings]\nIndexing-Enabled=true\n\n"
            "[General]\nexclude folders[$e]=$HOME/Downloads/\n",
            encoding="utf-8",
        )

        # Prepare isolated XDG env for CLI & daemon (no host keyring/DBus leakage).
        base_env = os.environ.copy()
        for k in ("CREDENTIALS_DIRECTORY", "OUTPOST_DRIVE_TRAY", "DBUS_SESSION_BUS_ADDRESS", "OUTPOST_DRIVE_SOCKET", "OUTPOST_DRIVE_CONFIG"):
            base_env.pop(k, None)
        base_env.update(
            {
                "HOME": str(home),
                "XDG_CACHE_HOME": str(xdg_cache),
                "XDG_DATA_HOME": str(xdg_data),
                "XDG_CONFIG_HOME": str(xdg_config),
                "XDG_RUNTIME_DIR": str(xdg_runtime),
                "OUTPOST_QA_PASSPHRASE": TEST_PASSPHRASE,
            }
        )

        print("==> [2/7] Signing in real outpost-drive CLI via PKCE and mounting live FUSE3 daemon")
        login_json = _live_cli_login(
            outpost_drive_bin,
            base_env,
            socket_path,
            config_path,
            api,
            server.ca_cert_path,
            mountpoint,
            LOCAL_DEVICE_NAME,
        )
        assert login_json["signed_in"] is True
        assert login_json["user_id"] == api.user_id

        notify_sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        notify_sock.bind(str(notify_path))

        daemon_env = base_env.copy()
        daemon_env["NOTIFY_SOCKET"] = str(notify_path)
        daemon_stderr_fh = open(daemon_stderr_path, "wb")
        daemon_proc = subprocess.Popen(
            [
                str(outpost_drive_bin),
                "--socket",
                str(socket_path),
                "--config",
                str(config_path),
                "daemon",
                "--mountpoint",
                str(mountpoint),
                "--allow-file-keystore",
                "--passphrase-env",
                "OUTPOST_QA_PASSPHRASE",
                "--no-dbus",
                "--no-sleep-listener",
                "--tray-mode",
                "auto",
                "--omarchy-shell-json",
                str(shell_json_path),
            ],
            env=daemon_env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=daemon_stderr_fh,
        )
        _wait_for_sd_notify_ready(notify_sock, daemon_proc, daemon_stderr_path)
        assert _is_mounted_in_mountinfo(mountpoint), f"mountpoint {mountpoint} not found in /proc/self/mountinfo"

        # Wait strictly on observable IPC push events until initial snapshot synced into FUSE.
        with qa.IpcSubscription(socket_path, events=["status_changed", "item_status_changed"]) as sub:
            sync_deadline = time.monotonic() + 25.0
            while True:
                st = _run_cli_json(outpost_drive_bin, base_env, socket_path, config_path, ["status"])
                ready = (
                    st["mounted"] is True
                    and st["sync"]["online"] is True
                    and (mountpoint / fixtures.LARGE_PNG_REL).is_file()
                    and (mountpoint / "Notes/.obsidian/app.json").is_file()
                    and (mountpoint / fixtures.CONFLICT_FILE_REL).is_file()
                )
                if ready:
                    break
                remaining = sync_deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"timed out waiting for initial daemon sync: status={st!r}")
                sub.next_event(timeout=remaining)

        # Verify `.obsidian/` notes synced cleanly through FUSE.
        for rel_path, expected_bytes in fixtures.OBSIDIAN_VAULT_FILES.items():
            actual = (mountpoint / rel_path).read_bytes()
            assert actual == expected_bytes, f"FUSE content mismatch for {rel_path}"

        # Seed local-only ignored files (.git/ + lock/swap) inside mounted Drive and verify
        # ZERO Pending Changes and ZERO server uploads!
        local_ignored = qa.seed_local_ignored_files(mountpoint)
        assert len(local_ignored) == len(fixtures.LOCAL_IGNORED_FILES)
        for rel_path, expected_bytes in fixtures.LOCAL_IGNORED_FILES.items():
            assert (mountpoint / rel_path).read_bytes() == expected_bytes

        # Sync now and verify ignored files never hit Pending Changes or the server.
        _run_cli_json(outpost_drive_bin, base_env, socket_path, config_path, ["sync", "now"])
        st_after_ignored = _run_cli_json(outpost_drive_bin, base_env, socket_path, config_path, ["status"])
        assert st_after_ignored["sync"]["pending_changes_count"] == 0, (
            f"ignored files created Pending Changes: {st_after_ignored['sync']!r}"
        )
        srv_paths = {
            item["path"]
            for item in api.list_drive_items_recursive(show_hidden=True, bearer_token=remote_token)
            if item.get("path")
        }
        assert "Notes/.obsidian/app.json" in srv_paths
        assert "Notes/.obsidian/.hidden-plugin-state" in srv_paths
        for forbidden in (".git", ".~lock.", ".DS_Store", "draft.swp", "notes.md~", "#autosave.md#", ".trackerignore"):
            leaked = [p for p in srv_paths if forbidden in p]
            assert not leaked, f"ignored/virtual pattern {forbidden!r} leaked to server: {leaked!r}"

        print("==> [3/7] Verifying $XDG_CACHE_HOME/thumbnails/ pre-population with ZERO >10 MiB hydration")
        # Trigger real FUSE `readdir` on `DesktopQA/LargeMedia/` so ThumbnailReadGuard
        # pre-populates valid XDG PNG thumbnails for >10 MiB PNG & JPEG without hydrating!
        media_entries = sorted(os.listdir(mountpoint / fixtures.LARGE_MEDIA_DIR))
        assert media_entries == ["large-camera.jpg", "large-clip.mp4", "large-manual.pdf", "large-photo.png"]

        png_fuse = mountpoint / fixtures.LARGE_PNG_REL
        jpg_fuse = mountpoint / fixtures.LARGE_JPEG_REL
        pdf_fuse = mountpoint / fixtures.LARGE_PDF_REL
        mp4_fuse = mountpoint / fixtures.LARGE_MP4_REL

        png_uri = fixtures.file_uri_for_path(png_fuse)
        jpg_uri = fixtures.file_uri_for_path(jpg_fuse)
        assert "Outpost%20Drive/DesktopQA/LargeMedia/large-photo.png" in png_uri

        expected_real_thumbs = [
            xdg_cache / "thumbnails" / "normal" / fixtures.thumbnail_md5_filename(png_uri),
            xdg_cache / "thumbnails" / "large" / fixtures.thumbnail_md5_filename(png_uri),
            xdg_cache / "thumbnails" / "normal" / fixtures.thumbnail_md5_filename(jpg_uri),
            xdg_cache / "thumbnails" / "large" / fixtures.thumbnail_md5_filename(jpg_uri),
        ]
        _wait_for_thumbnails_inotify(xdg_cache, expected_real_thumbs, timeout=20.0)

        for fuse_path, uri in ((png_fuse, png_uri), (jpg_fuse, jpg_uri)):
            st_media = fuse_path.stat()
            assert st_media.st_size > 10 * 1024 * 1024
            assert st_media.st_blocks == 0, (
                f"proactive thumbnail pre-population MUST NOT hydrate >10 MiB {fuse_path.name} "
                f"(st_blocks={st_media.st_blocks})"
            )
            _assert_valid_xdg_thumbnail(
                xdg_cache / "thumbnails" / "normal" / fixtures.thumbnail_md5_filename(uri),
                expected_uri=uri,
                expected_mtime=int(st_media.st_mtime),
                expected_size=st_media.st_size,
                max_edge=fixtures.FREEDESKTOP_NORMAL_MAX_EDGE,
                expect_real_server_thumb=True,
            )
            _assert_valid_xdg_thumbnail(
                xdg_cache / "thumbnails" / "large" / fixtures.thumbnail_md5_filename(uri),
                expected_uri=uri,
                expected_mtime=int(st_media.st_mtime),
                expected_size=st_media.st_size,
                max_edge=fixtures.FREEDESKTOP_LARGE_MAX_EDGE,
                expect_real_server_thumb=True,
            )

        cache_before_guard = _run_cli_json(
            outpost_drive_bin, base_env, socket_path, config_path, ["cache", "status"]
        )
        assert cache_before_guard["auto_cache_bytes"] <= 64 * 1024, (
            f"expected zero >10 MiB hydration in auto-cache before guard test, got {cache_before_guard!r}"
        )

        print("==> [4/7] Verifying cold >10 MiB thumbnailer guard via REAL /proc/<pid>/cmdline")
        # 4A. Simulated KDE Dolphin thumbnailer: `kioworker .../kio/thumbnail.so thumbnail`
        #     - Block 0 read (offset 0, 16 bytes) succeeds (magic header sniff)
        #     - Deep read at 256 KiB returns EIO (errno=5) on PNG, PDF, and MP4!
        kio_thumb_argv = [
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/thumbnail.so",
            "thumbnail",
            "local:/run/user/1000/dolphin-qa.1.kioworker.socket",
        ]
        head_pdf = _run_probe_as_argv(probe_bin, kio_thumb_argv, pdf_fuse, 0, 8)
        assert head_pdf["ok"] is True and bytes.fromhex(head_pdf["hex"]) == b"%PDF-1.4", (
            f"expected block 0 header sniff to succeed: {head_pdf!r}"
        )
        for guarded_file in (png_fuse, pdf_fuse, mp4_fuse):
            res = _run_probe_as_argv(
                probe_bin, kio_thumb_argv, guarded_file, fixtures.CACHE_BLOCK_SIZE, 64
            )
            assert res["ok"] is False and res["errno"] == errno.EIO, (
                f"kioworker thumbnail.so past 256 KiB on {guarded_file.name} MUST fail with EIO, got {res!r}"
            )

        # 4B. Simulated GNOME/Nautilus sandboxed thumbnailers (`bwrap` + `glycin-loaders` & `gdk-pixbuf-thumbnailer`)
        bwrap_glycin_argv = [
            "/usr/bin/bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--unshare-all",
            "--die-with-parent",
            "--",
            "/usr/libexec/glycin-loaders/2+/glycin-image-rs",
            "--dbus-fd",
            "12",
        ]
        for guarded_file in (jpg_fuse, pdf_fuse):
            res = _run_probe_as_argv(
                probe_bin, bwrap_glycin_argv, guarded_file, fixtures.CACHE_BLOCK_SIZE, 64
            )
            assert res["ok"] is False and res["errno"] == errno.EIO, (
                f"bwrap glycin-loaders past 256 KiB on {guarded_file.name} MUST fail with EIO, got {res!r}"
            )

        bwrap_gdk_argv = [
            "bwrap",
            "--ro-bind",
            "/usr",
            "/usr",
            "--unshare-all",
            "--",
            "/usr/bin/gdk-pixbuf-thumbnailer",
            "-s",
            "256",
            str(mp4_fuse),
            "/tmp/out.png",
        ]
        res_gdk = _run_probe_as_argv(
            probe_bin, bwrap_gdk_argv, mp4_fuse, fixtures.CACHE_BLOCK_SIZE, 64
        )
        assert res_gdk["ok"] is False and res_gdk["errno"] == errno.EIO, (
            f"bwrap gdk-pixbuf-thumbnailer past 256 KiB on large-clip.mp4 MUST fail with EIO, got {res_gdk!r}"
        )

        # Verify large PNG, JPEG, and MP4 remained unhydrated (st_blocks == 0)!
        for unhydrated in (png_fuse, jpg_fuse, mp4_fuse):
            assert unhydrated.stat().st_blocks == 0, (
                f"guarded thumbnailers MUST NOT hydrate {unhydrated.name} "
                f"(st_blocks={unhydrated.stat().st_blocks})"
            )

        # 4C. Ordinary KDE Dolphin file copy (`kioworker .../kio/file.so file`):
        #     MUST SUCCEED across the ENTIRE >10 MiB file and match exact size & SHA-256!
        kio_file_copy_argv = [
            "/usr/lib/kf6/kioworker",
            "/usr/lib/qt6/plugins/kf6/kio/file.so",
            "file",
            "local:/run/user/1000/dolphin-qa.2.kioworker.socket",
        ]
        copied_pdf_path = work_dir / "dolphin-copy-large-manual.pdf"
        copy_res = _run_copy_probe_as_argv(probe_bin, kio_file_copy_argv, pdf_fuse, copied_pdf_path)
        assert copy_res["ok"] is True, f"ordinary kioworker file.so full copy MUST succeed: {copy_res!r}"
        expected_pdf = fixtures.generate_large_pdf()
        copied_bytes = copied_pdf_path.read_bytes()
        assert copy_res["copied_bytes"] == len(expected_pdf) == len(copied_bytes), (
            f"copied PDF size mismatch: got {len(copied_bytes)}, want {len(expected_pdf)}"
        )
        assert hashlib.sha256(copied_bytes).hexdigest() == hashlib.sha256(expected_pdf).hexdigest(), (
            "ordinary kioworker file.so copied PDF SHA-256 mismatch"
        )

        print("==> [5/7] Verifying KDE baloofilerc exclusion & GNOME virtual .trackerignore")
        baloo_text = baloofilerc_path.read_text(encoding="utf-8")
        assert "$HOME/Downloads/" in baloo_text, f"baloofilerc lost existing user exclusion:\n{baloo_text}"
        assert "$HOME/Outpost Drive/" in baloo_text or str(mountpoint) in baloo_text, (
            f"baloofilerc missing Outpost Drive mount exclusion:\n{baloo_text}"
        )

        trackerignore = mountpoint / ".trackerignore"
        ti_stat = trackerignore.stat()
        assert ti_stat.st_size == 0 and ti_stat.st_blocks == 0
        assert stat.S_IMODE(ti_stat.st_mode) == 0o444
        assert trackerignore.read_bytes() == b""
        try:
            trackerignore.write_bytes(b"mutated")
            raise AssertionError(".trackerignore must be read-only (EROFS)")
        except OSError as exc:
            assert exc.errno == errno.EROFS, f"expected EROFS writing .trackerignore, got {exc}"
        try:
            trackerignore.unlink()
            raise AssertionError("unlinking .trackerignore must fail with EROFS")
        except OSError as exc:
            assert exc.errno == errno.EROFS, f"expected EROFS unlinking .trackerignore, got {exc}"

        print("==> [6/7] Verifying multi-select IPC actions, live 2-device conflict, and Folio plugin integration")
        multi_paths = [
            str(mountpoint / rel) for rel in sorted(fixtures.MULTI_SELECT_FILES.keys())
        ]
        batch_before = qa.ipc_call(socket_path, "get_status_batch", {"paths": multi_paths})
        assert batch_before["ok"] is True
        assert all(it["sync_state"] == "online_only" for it in batch_before["result"]["items"])

        # Multi-select get_actions: Make Available Offline enabled, Copy Share Link omitted/disabled on multi-select.
        actions_multi = qa.ipc_call(socket_path, "get_actions", {"paths": multi_paths})
        assert actions_multi["ok"] is True
        action_map = {a["id"]: a for a in actions_multi["result"]["actions"]}
        assert action_map["make_available_offline"]["enabled"] is True
        assert "copy_share_link" not in action_map or action_map["copy_share_link"]["enabled"] is False

        # Single-select get_actions: Copy Share Link enabled.
        actions_single = qa.ipc_call(socket_path, "get_actions", {"paths": [multi_paths[0]]})
        assert actions_single["ok"] is True
        single_map = {a["id"]: a for a in actions_single["result"]["actions"]}
        assert single_map["copy_share_link"]["enabled"] is True

        # Multi-select Make Available Offline via IPC -> wait strictly on observable IPC push events!
        with qa.IpcSubscription(socket_path, events=["status_changed", "item_status_changed"]) as sub:
            perf_off = qa.ipc_call(
                socket_path,
                "perform_action",
                {"action": "make_available_offline", "paths": multi_paths},
            )
            assert perf_off["ok"] is True and perf_off["result"]["affected"] == 3

            off_deadline = time.monotonic() + 20.0
            while True:
                batch_now = qa.ipc_call(socket_path, "get_status_batch", {"paths": multi_paths})
                if all(it["sync_state"] == "available_offline" for it in batch_now["result"]["items"]):
                    assert all(
                        it["emblem"] == "emblem-outpost-available-offline"
                        for it in batch_now["result"]["items"]
                    )
                    break
                remaining = off_deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError(f"timed out waiting for multi-select available_offline: {batch_now!r}")
                sub.next_event(timeout=remaining)

        # Multi-select Free Up Space via IPC -> back to online_only + st_blocks == 0.
        perf_free = qa.ipc_call(
            socket_path,
            "perform_action",
            {"action": "free_up_space", "paths": multi_paths},
        )
        assert perf_free["ok"] is True and perf_free["result"]["affected"] == 3
        batch_freed = qa.ipc_call(socket_path, "get_status_batch", {"paths": multi_paths})
        assert all(it["sync_state"] == "online_only" for it in batch_freed["result"]["items"])
        for p in multi_paths:
            assert Path(p).stat().st_blocks == 0

        # Single-select Copy Share Link via IPC -> live Share Link URL returned & downloaded!
        perf_share = qa.ipc_call(
            socket_path,
            "perform_action",
            {"action": "copy_share_link", "paths": [multi_paths[0]]},
        )
        assert perf_share["ok"] is True
        share_url = perf_share["result"].get("share_url") or ""
        assert share_url.startswith(api.base_url), f"unexpected share_url: {perf_share!r}"
        share_token = share_url.rstrip("/").rsplit("/", 1)[-1]
        public_dl = api.request(
            "GET",
            f"/api/v1/public/shares/{share_token}/download",
            use_cookie=False,
        )
        assert public_dl.status == 200, (
            f"public Share Link download failed ({public_dl.status}): "
            f"{public_dl.body.decode('utf-8', 'replace')}"
        )
        expected_alpha = fixtures.MULTI_SELECT_FILES[f"{fixtures.MULTI_SELECT_DIR}/alpha.txt"]
        assert public_dl.body == expected_alpha, "public Share Link download content mismatch"

        # Trigger real live 2-device conflict with `"QA Remote Laptop"` attribution.
        conflict = qa.trigger_live_two_device_conflict(
            api,
            remote_bearer_token=remote_token,
            mountpoint=mountpoint,
            socket_path=socket_path,
        )
        assert conflict["reason"] == "version_conflict"
        assert conflict["server_device_name"] == REMOTE_DEVICE_NAME
        assert conflict["server_source"] == "drive"
        assert conflict.get("local_modified_at") and conflict.get("server_modified_at")

        # Verify via CLI `outpost-drive conflicts list --json`.
        cli_conflicts = _run_cli_json(
            outpost_drive_bin, base_env, socket_path, config_path, ["conflicts", "list"]
        )
        assert len(cli_conflicts["conflicts"]) == 1
        assert cli_conflicts["conflicts"][0]["id"] == conflict["id"]
        assert cli_conflicts["conflicts"][0]["server_device_name"] == REMOTE_DEVICE_NAME

        # Local version MUST stay live on disk (zero silent sibling clutter!).
        local_conflict_bytes = (mountpoint / fixtures.CONFLICT_FILE_REL).read_bytes()
        assert b"Local Linux Desktop Edit" in local_conflict_bytes
        server_copy_path = Path(conflict["server_copy_abs_path"])
        assert b"QA Remote Laptop Edit" in server_copy_path.read_bytes()

        # Verify real Folio plugin scripts (`poll` & `details`) against the live conflicted daemon!
        folio_dir = repo_root / "drive" / "linux" / "folio-plugin"
        folio_env = base_env.copy()
        folio_env["OUTPOST_DRIVE_SOCKET"] = str(socket_path)
        folio_poll = subprocess.run(
            [str(folio_dir / "poll")],
            cwd=str(folio_dir),
            env=folio_env,
            capture_output=True,
            text=True,
            timeout=10.0,
            check=True,
        )
        poll_json = json.loads(folio_poll.stdout)
        assert poll_json["places"][0]["icon"] == "outpost-drive-conflict.svg"
        assert poll_json["places"][0]["tone"] == "warning"
        assert any(a == "resolve-conflicts" for a in poll_json["actions"])

        folio_details_conflict = subprocess.run(
            [str(folio_dir / "details"), str(mountpoint / fixtures.CONFLICT_FILE_REL)],
            cwd=str(folio_dir),
            env=folio_env,
            capture_output=True,
            text=True,
            timeout=10.0,
            check=True,
        )
        assert json.loads(folio_details_conflict.stdout) == [["Outpost Drive", "Sync Conflict"]]

        folio_details_large = subprocess.run(
            [str(folio_dir / "details"), str(png_fuse)],
            cwd=str(folio_dir),
            env=folio_env,
            capture_output=True,
            text=True,
            timeout=10.0,
            check=True,
        )
        assert json.loads(folio_details_large.stdout) == [["Outpost Drive", "Online only"]]

        print("==> [7/7] Verifying Omarchy plugin lease tray suppression, open-ui routing, and conflict resolution")
        # Acquire Omarchy plugin lease over a persistent subscribed socket.
        omarchy_sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        omarchy_sock.settimeout(10.0)
        omarchy_sock.connect(str(socket_path))
        try:
            omarchy_fh = omarchy_sock.makefile("rwb", buffering=0)

            def _omarchy_rpc(frame: dict[str, Any]) -> dict[str, Any]:
                omarchy_fh.write((json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8"))
                while True:
                    line = omarchy_fh.readline()
                    assert line, "EOF on Omarchy IPC socket"
                    msg = json.loads(line.decode("utf-8"))
                    if msg.get("id") == frame["id"]:
                        return dict(msg)

            lease_resp = _omarchy_rpc(
                {
                    "v": 1,
                    "id": "qa-omarchy-lease",
                    "method": "lease_plugin",
                    "params": {
                        "plugin_id": "com.tumbleweedlabs.outpost-drive",
                        "kind": "omarchy_shell",
                        "ttl_secs": 60,
                    },
                }
            )
            assert lease_resp["ok"] is True
            assert lease_resp["result"]["active"] is True
            assert lease_resp["result"]["tray_mode"]["omarchy_active"] is True
            assert lease_resp["result"]["tray_mode"]["effective_show_generic_tray"] is False

            sub_resp = _omarchy_rpc(
                {
                    "v": 1,
                    "id": "qa-omarchy-sub",
                    "method": "subscribe",
                    "params": {
                        "events": ["open_ui_requested", "tray_mode_changed", "conflicts_changed"]
                    },
                }
            )
            assert sub_resp["ok"] is True

            # Trigger `open_ui` with `tab: conflicts` (same call Folio's `Resolve conflicts` makes)
            # -> routes to `omarchy_panel` AND pushes `open_ui_requested` on the Omarchy socket!
            open_resp = qa.ipc_call(socket_path, "open_ui", {"tab": "conflicts"})
            assert open_resp["ok"] is True
            assert open_resp["result"]["handled_by"] == "omarchy_panel"
            assert open_resp["result"]["omarchy_leased"] is True
            assert open_resp["result"]["tab"] == "conflicts"

            # Wait for pushed `open_ui_requested` event on Omarchy's subscribed socket.
            push_deadline = time.monotonic() + 10.0
            got_open_ui_push = False
            while not got_open_ui_push:
                rem = push_deadline - time.monotonic()
                if rem <= 0:
                    raise TimeoutError("timed out waiting for open_ui_requested push event")
                readable, _, _ = select.select([omarchy_sock], [], [], rem)
                if not readable:
                    continue
                ev = json.loads(omarchy_fh.readline().decode("utf-8"))
                if ev.get("event") == "open_ui_requested":
                    assert ev["data"]["tab"] == "conflicts"
                    got_open_ui_push = True

            # Resolve the live conflict (`keep_both`) and verify conflicts drop to 0 + Folio clears warning!
            res_conflict = qa.ipc_call(
                socket_path,
                "resolve_conflict",
                {"conflict_id": conflict["id"], "resolution": "keep_both"},
            )
            assert res_conflict["ok"] is True and res_conflict["result"]["resolved_count"] == 1

            after_conflicts = _run_cli_json(
                outpost_drive_bin, base_env, socket_path, config_path, ["conflicts", "list"]
            )
            assert after_conflicts["conflicts"] == []

            folio_poll_after = subprocess.run(
                [str(folio_dir / "poll")],
                cwd=str(folio_dir),
                env=folio_env,
                capture_output=True,
                text=True,
                timeout=10.0,
                check=True,
            )
            poll_after_json = json.loads(folio_poll_after.stdout)
            assert poll_after_json["places"][0]["icon"] == "outpost-drive.svg"
            assert poll_after_json["places"][0].get("tone") != "warning"

            # Release Omarchy lease -> generic SNI tray immediately re-enables!
            rel_resp = _omarchy_rpc(
                {
                    "v": 1,
                    "id": "qa-omarchy-release",
                    "method": "lease_plugin",
                    "params": {
                        "plugin_id": "com.tumbleweedlabs.outpost-drive",
                        "release": True,
                    },
                }
            )
            assert rel_resp["ok"] is True
            assert rel_resp["result"]["active"] is False
            assert rel_resp["result"]["tray_mode"]["omarchy_active"] is False
            assert rel_resp["result"]["tray_mode"]["effective_show_generic_tray"] is True
        finally:
            omarchy_sock.close()

        print("==> All 7 automated desktop-QA verification stages PASSED cleanly!")
        print(
            "    Reminder: Real-hardware visual/DE sign-off on KDE Plasma (Dolphin), GNOME (Nautilus),\n"
            "    and Omarchy 4.6+ (Folio + omarchy-shell) is still required via drive/tests/desktop-qa/RUNBOOK.md\n"
            "    before tagging drive-v1.0.0."
        )
    except Exception:
        failed = True
        raise
    finally:
        if api is not None and remote_token is not None:
            api.revoke_oauth_token(remote_token)
        if notify_sock is not None:
            notify_sock.close()
        if daemon_proc is not None:
            if daemon_proc.poll() is None:
                daemon_proc.send_signal(signal.SIGTERM)
                try:
                    daemon_proc.wait(timeout=10.0)
                except subprocess.TimeoutExpired:
                    daemon_proc.kill()
                    daemon_proc.wait(timeout=5.0)
        if daemon_stderr_fh is not None:
            try:
                daemon_stderr_fh.close()
            except OSError:
                pass
        if (failed or (daemon_proc is not None and daemon_proc.returncode not in (0, None))) and daemon_stderr_path.is_file():
            err_txt = daemon_stderr_path.read_text(encoding="utf-8", errors="replace").strip()
            if err_txt:
                rc_str = daemon_proc.returncode if daemon_proc is not None else "n/a"
                print(f"daemon stderr (rc={rc_str}):\n{err_txt}", file=sys.stderr)
        if _is_mounted_in_mountinfo(mountpoint):
            subprocess.run(["fusermount3", "-u", "-z", str(mountpoint)], check=False)
        server.stop(remove_workdir=False)
        shutil.rmtree(work_dir, ignore_errors=True)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(
        description="Automated Linux container end-to-end verification for Outpost Drive desktop QA (#1306)."
    )
    parser.add_argument("--outpost-bin", required=True, help="Path to compiled `outpost` server binary")
    parser.add_argument("--outpost-drive-bin", required=True, help="Path to compiled `outpost-drive` binary")
    args = parser.parse_args(argv)

    repo_root = Path(__file__).resolve().parents[3]
    run_verification(
        outpost_bin=Path(args.outpost_bin).resolve(),
        outpost_drive_bin=Path(args.outpost_drive_bin).resolve(),
        repo_root=repo_root,
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

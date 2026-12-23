"""Contract, security-baseline, static QML safety, and live IPC tests for the
Outpost Drive Omarchy 4.6+ omarchy-shell plugin (Ticket #1299 / ADR-0039).
"""

from __future__ import annotations

import json
import os
import re
import select
import socket
import subprocess
import tempfile
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest

PLUGIN_DIR = Path(__file__).resolve().parent.parent
MANIFEST_PATH = PLUGIN_DIR / "manifest.json"
I18N_EN_PATH = PLUGIN_DIR / "i18n" / "en.json"
ICONS_DIR = PLUGIN_DIR / "icons"

VALID_BAR_SECTIONS = {"left", "centerBegin", "center", "centerEnd", "tray", "right"}
KIND_TO_ENTRYPOINT = {
    "bar": "bar",
    "bar-widget": "barWidget",
    "menu": "menu",
    "overlay": "overlay",
    "panel": "panel",
    "service": "service",
}

BINARY_MAGICS = (
    b"\x7fELF",      # ELF
    b"MZ",           # PE
    b"\xfe\xed\xfa\xce",
    b"\xfe\xed\xfa\xcf",
    b"\xce\xfa\xed\xfe",
    b"\xcf\xfa\xed\xfe",
    b"\xca\xfe\xba\xbe",
)

# Omarchy Marketplace Automated Security Baseline forbidden runtime tokens.
FORBIDDEN_RUNTIME_PATTERNS = [
    (r"\bsudo\b", "sudo reference"),
    (r"\bpkexec\b", "pkexec reference"),
    (r"\bsudoers\b", "sudoers reference"),
    (r"\bNOPASSWD\b", "NOPASSWD reference"),
    (r"\bsystemctl\b", "systemctl call"),
    (r"\bsystemd-run\b", "systemd-run call"),
    (r"\bcurl\b[^|\n]*\|", "curl-pipe-shell"),
    (r"\bwget\b[^|\n]*\|", "wget-pipe-shell"),
    (r"\b(?:ba|z|da)?sh\s+-c\b", "shell -c interpolation"),
    (r"['\"](?:ba|z|da)?sh['\"]\s*,\s*['\"]-c['\"]", "argv shell -c interpolation"),
    (r"\bcargo\s+install\b", "cargo install"),
]

FORBIDDEN_FILENAME_SUBSTRINGS = ("install", "installer", "setup", "uninstall")

FORBIDDEN_VOCABULARY = (
    "pinned file",
    "offline pin",
    "outbound queue",
)


def _iter_runtime_files() -> list[Path]:
    files: list[Path] = []
    for path in sorted(PLUGIN_DIR.rglob("*")):
        rel = path.relative_to(PLUGIN_DIR)
        if rel.parts[0] in ("tests", ".git", "__pycache__"):
            continue
        if path.is_file():
            files.append(path)
    return files


def _iter_runtime_qml_files() -> list[Path]:
    return [p for p in _iter_runtime_files() if p.suffix == ".qml"]


def test_manifest_matches_omarchy_v1_schema_and_validate_rules() -> None:
    """Mirrors omarchy-plugin-validate and shell/services/PluginRegistry.qml."""
    assert MANIFEST_PATH.is_file(), f"missing {MANIFEST_PATH}"
    manifest = json.loads(MANIFEST_PATH.read_text(encoding="utf-8"))
    assert isinstance(manifest, dict)

    # Exact JSON integer 1 (not bool, not string "1")
    assert type(manifest.get("schemaVersion")) is int
    assert manifest["schemaVersion"] == 1

    for field in ("id", "name", "version", "kinds", "entryPoints"):
        assert field in manifest, f"manifest missing required field {field!r}"

    plugin_id = manifest["id"]
    assert plugin_id == "com.tumbleweedlabs.outpost-drive"
    assert re.match(r"^[A-Za-z0-9][A-Za-z0-9._-]*$", plugin_id)
    assert ".." not in plugin_id
    assert not plugin_id.startswith("omarchy.")

    kinds = manifest["kinds"]
    assert isinstance(kinds, list) and len(kinds) > 0
    assert set(kinds) == {"service", "bar-widget"}

    entry_points = manifest["entryPoints"]
    assert isinstance(entry_points, dict)
    for kind in kinds:
        ep_key = KIND_TO_ENTRYPOINT[kind]
        assert ep_key in entry_points, f"kind {kind!r} requires entryPoints.{ep_key}"

    for key, ep in entry_points.items():
        assert isinstance(ep, str) and len(ep) > 0
        assert "\n" not in ep and "\r" not in ep
        assert not ep.startswith("/")
        assert ".." not in ep and "\\" not in ep
        target = PLUGIN_DIR / ep
        assert target.is_file(), f"entryPoints.{key} file not found: {ep}"

    bar_widget = manifest.get("barWidget")
    assert isinstance(bar_widget, dict)
    assert bar_widget.get("defaultSection") in VALID_BAR_SECTIONS
    assert bar_widget.get("allowMultiple") is False
    assert isinstance(bar_widget.get("displayName"), str) and bar_widget["displayName"]

    # Zero symlinks anywhere inside the plugin folder (including tests/).
    symlinks = [
        str(p.relative_to(PLUGIN_DIR))
        for p in PLUGIN_DIR.rglob("*")
        if p.is_symlink()
    ]
    assert symlinks == [], f"symlinks forbidden by omarchy plugin validate: {symlinks}"


def test_marketplace_automated_security_baseline() -> None:
    """Enforces omacom/omarchy-plugin-marketplace SECURITY.md zero-finding baseline."""
    runtime_files = _iter_runtime_files()
    assert len(runtime_files) > 0
    assert len(runtime_files) <= 1000

    total_bytes = 0
    for path in runtime_files:
        rel = path.relative_to(PLUGIN_DIR).as_posix()
        lower_name = path.name.lower()
        for bad_sub in FORBIDDEN_FILENAME_SUBSTRINGS:
            assert bad_sub not in lower_name, (
                f"Marketplace baseline flags setup/installer filename {rel!r}"
            )
        assert not lower_name.endswith(".service"), f"systemd unit forbidden: {rel}"

        raw = path.read_bytes()
        assert len(raw) <= 512 * 1024, f"file exceeds 512 KiB scan limit: {rel}"
        total_bytes += len(raw)

        for magic in BINARY_MAGICS:
            assert not raw.startswith(magic), f"bundled executable binary forbidden: {rel}"

        # No executable helper scripts bundled inside runtime plugin dir.
        mode = path.stat().st_mode
        assert (mode & 0o111) == 0, f"runtime file must not be executable: {rel}"

        if path.suffix in (".qml", ".js", ".json", ".md", ".svg", ".txt"):
            text = raw.decode("utf-8")
            for pattern, label in FORBIDDEN_RUNTIME_PATTERNS:
                match = re.search(pattern, text)
                assert match is None, (
                    f"Marketplace baseline violation ({label}) in {rel}: {match.group(0)!r}"
                )

    assert total_bytes <= 8 * 1024 * 1024


def test_svg_icons_are_monochrome_24x24_current_color_and_safe() -> None:
    expected = {
        "outpost-drive.svg",
        "outpost-drive-conflict.svg",
        "outpost-drive-syncing.svg",
        "outpost-drive-paused.svg",
    }
    assert ICONS_DIR.is_dir(), f"missing {ICONS_DIR}"
    present = {p.name for p in ICONS_DIR.glob("*.svg")}
    assert expected.issubset(present), f"missing expected SVGs: {expected - present}"

    for svg_path in sorted(ICONS_DIR.glob("*.svg")):
        text = svg_path.read_text(encoding="utf-8")
        assert "currentColor" in text, f"{svg_path.name} must use currentColor"
        assert "<script" not in text.lower()
        assert "href=" not in text.lower()
        root = ET.fromstring(text)
        assert root.attrib.get("viewBox") == "0 0 24 24", f"{svg_path.name} viewBox != 0 0 24 24"
        assert root.attrib.get("width") == "24"
        assert root.attrib.get("height") == "24"


def _extract_brace_blocks(source: str, head_pattern: str) -> list[tuple[int, str]]:
    """Extracts top-level blocks starting with `head_pattern` followed by `{ ... }`."""
    results: list[tuple[int, str]] = []
    for m in re.finditer(head_pattern, source):
        brace_start = source.find("{", m.end() - 1)
        if brace_start == -1:
            continue
        depth = 0
        in_str: str | None = None
        escaped = False
        i = brace_start
        while i < len(source):
            ch = source[i]
            if in_str:
                if escaped:
                    escaped = False
                elif ch == "\\":
                    escaped = True
                elif ch == in_str:
                    in_str = None
            else:
                if ch in ('"', "'"):
                    in_str = ch
                elif ch == "/" and i + 1 < len(source) and source[i + 1] == "/":
                    nl = source.find("\n", i)
                    i = len(source) if nl == -1 else nl
                elif ch == "{":
                    depth += 1
                elif ch == "}":
                    depth -= 1
                    if depth == 0:
                        line_no = source[: m.start()].count("\n") + 1
                        results.append((line_no, source[brace_start : i + 1]))
                        break
            i += 1
    return results


def test_every_qml_text_uses_plain_text_and_style_duration_and_valid_i18n() -> None:
    qml_files = _iter_runtime_qml_files()
    assert len(qml_files) >= 3, "expected Service.qml, Panel.qml, and view QML files"

    catalog = json.loads(I18N_EN_PATH.read_text(encoding="utf-8"))
    assert isinstance(catalog, dict) and len(catalog) > 0

    for qml_path in qml_files:
        rel = qml_path.relative_to(PLUGIN_DIR).as_posix()
        src = qml_path.read_text(encoding="utf-8")

        # 1. No RichText / StyledText / AutoText anywhere in runtime QML.
        assert "Text.RichText" not in src, f"RichText forbidden in {rel}"
        assert "Text.StyledText" not in src, f"StyledText forbidden in {rel}"
        assert "Text.AutoText" not in src, f"AutoText forbidden in {rel}"

        # 2. Every raw `Text { ... }` block must explicitly set `textFormat: Text.PlainText`.
        for line_no, block in _extract_brace_blocks(src, r"(?<![A-Za-z0-9_])Text\s*\{"):
            assert re.search(r"\btextFormat\s*:\s*Text\.PlainText\b", block), (
                f"{rel}:{line_no}: Text block missing explicit `textFormat: Text.PlainText`"
            )

        # 3. Every `*Animation { ... }` duration must use `Style.duration(...)`, never bare numbers.
        for line_no, block in _extract_brace_blocks(src, r"\b[A-Za-z0-9_]*Animation\s*\{"):
            for dm in re.finditer(r"\bduration\s*:\s*([^\n;\}]+)", block):
                expr = dm.group(1).strip()
                assert "Style.duration(" in expr, (
                    f"{rel}:{line_no}: Animation duration must use Style.duration(...), got {expr!r}"
                )

        # 4. Every `strings.t("...")` / `i18nStrings.t("...")` and `.tn(...)` key must exist in i18n/en.json.
        for tm in re.finditer(r'\b(?:strings|i18nStrings)\.t\(\s*"([^"]+)"', src):
            key = tm.group(1)
            assert key in catalog, f"{rel}: missing i18n/en.json key {key!r}"
            assert isinstance(catalog[key], str) and catalog[key], (
                f"i18n/en.json key {key!r} must be a non-empty string"
            )
        for tnm in re.finditer(r'\b(?:strings|i18nStrings)\.tn\(\s*"([^"]+)"', src):
            key = tnm.group(1)
            assert key in catalog, f"{rel}: missing plural i18n/en.json key {key!r}"
            entry = catalog[key]
            assert isinstance(entry, dict) and "one" in entry and "other" in entry, (
                f"i18n/en.json plural key {key!r} must define 'one' and 'other'"
            )

    # 5. Canonical Outpost vocabulary check across i18n/en.json and README.md.
    for text_path in [I18N_EN_PATH, PLUGIN_DIR / "README.md"]:
        if not text_path.is_file():
            continue
        lower = text_path.read_text(encoding="utf-8").lower()
        for bad_term in FORBIDDEN_VOCABULARY:
            assert bad_term not in lower, (
                f"{text_path.name} uses forbidden legacy vocabulary {bad_term!r}"
            )


def test_live_daemon_ipc_accepts_plugin_lease_and_subscribe_frames() -> None:
    """End-to-end wire check against the real outpost-drive daemon when OUTPOST_DRIVE_BIN is set."""
    bin_path = os.environ.get("OUTPOST_DRIVE_BIN")
    if not bin_path or not os.path.isfile(bin_path):
        pytest.skip("OUTPOST_DRIVE_BIN not set; run via drive/ci/04-omarchy.sh for live IPC proof")

    with tempfile.TemporaryDirectory(prefix="outpost-omarchy-ipc-") as tmp:
        tmp_path = Path(tmp)
        runtime_dir = tmp_path / "run"
        runtime_dir.mkdir(mode=0o700)
        sock_path = runtime_dir / "ipc.sock"
        notify_path = runtime_dir / "notify.sock"
        notify_sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
        notify_sock.bind(str(notify_path))
        cfg_path = tmp_path / "config.toml"
        cfg_path.write_text('mountpoint = "' + str(tmp_path / "mnt") + '"\n', encoding="utf-8")

        env = os.environ.copy()
        env["XDG_RUNTIME_DIR"] = str(runtime_dir)
        env["XDG_CONFIG_HOME"] = str(tmp_path / "cfg")
        env["XDG_DATA_HOME"] = str(tmp_path / "data")
        env["XDG_CACHE_HOME"] = str(tmp_path / "cache")
        env["NOTIFY_SOCKET"] = str(notify_path)

        proc = subprocess.Popen(
            [
                bin_path,
                "--socket",
                str(sock_path),
                "--config",
                str(cfg_path),
                "daemon",
                "--no-dbus",
                "--no-sleep-listener",
                "--tray-mode",
                "auto",
            ],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
            text=True,
        )
        try:
            # Synchronize strictly on systemd NOTIFY_SOCKET READY=1 (zero sleep waits).
            notify_sock.setblocking(False)
            ready = False
            for _ in range(64):
                readable, _, _ = select.select([notify_sock], [], [], 10.0)
                if not readable:
                    rc = proc.poll()
                    stderr = proc.stderr.read() if (rc is not None and proc.stderr) else ""
                    raise AssertionError(
                        f"timed out waiting for daemon READY=1 (rc={rc}): {stderr}"
                    )
                msg = notify_sock.recv(4096).decode("utf-8", errors="replace")
                if "READY=1" in msg.splitlines():
                    ready = True
                    break
            assert ready, "daemon never sent READY=1"

            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(2.0)
            sock.connect(str(sock_path))

            try:
                f = sock.makefile("rwb", buffering=0)

                def send_and_recv(frame: dict) -> dict:
                    line = (json.dumps(frame, separators=(",", ":")) + "\n").encode("utf-8")
                    f.write(line)
                    raw = f.readline()
                    assert raw, "EOF waiting for daemon response"
                    return json.loads(raw.decode("utf-8"))

                # 1. Lease plugin with exact Service.qml payload -> suppresses generic SNI tray!
                lease_resp = send_and_recv(
                    {
                        "v": 1,
                        "id": "omarchy-lease-1",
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

                # 2. Subscribe to push events on the SAME multiplexed socket.
                sub_resp = send_and_recv(
                    {
                        "v": 1,
                        "id": "omarchy-sub-1",
                        "method": "subscribe",
                        "params": {
                            "events": [
                                "status_changed",
                                "conflicts_changed",
                                "revocation",
                                "update_changed",
                                "tray_mode_changed",
                                "open_ui_requested",
                                "resync_required",
                            ]
                        },
                    }
                )
                assert sub_resp["ok"] is True

                # 3. Get status on the same connection.
                status_resp = send_and_recv(
                    {"v": 1, "id": "omarchy-status-1", "method": "get_status"}
                )
                assert status_resp["ok"] is True
                assert status_resp["result"]["tray_mode"]["omarchy_active"] is True

                # 4. Trigger open_ui from a second client -> verify open_ui targets omarchy_panel
                #    AND delivers open_ui_requested push event on Service.qml's socket!
                with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as caller:
                    caller.settimeout(2.0)
                    caller.connect(str(sock_path))
                    cf = caller.makefile("rwb", buffering=0)
                    cf.write(
                        (
                            json.dumps(
                                {
                                    "v": 1,
                                    "id": "caller-open-1",
                                    "method": "open_ui",
                                    "params": {"tab": "conflicts"},
                                }
                            )
                            + "\n"
                        ).encode("utf-8")
                    )
                    caller_resp = json.loads(cf.readline().decode("utf-8"))
                    assert caller_resp["ok"] is True
                    assert caller_resp["result"]["handled_by"] == "omarchy_panel"
                    assert caller_resp["result"]["omarchy_leased"] is True
                    assert caller_resp["result"]["tab"] == "conflicts"

                # Read push event on Service.qml's subscribed socket.
                push_raw = f.readline()
                push_msg = json.loads(push_raw.decode("utf-8"))
                assert push_msg.get("event") == "open_ui_requested"
                assert push_msg["data"]["tab"] == "conflicts"

                # 5. Explicit lease release -> generic SNI tray immediately re-enables!
                rel_resp = send_and_recv(
                    {
                        "v": 1,
                        "id": "omarchy-release-1",
                        "method": "lease_plugin",
                        "params": {
                            "plugin_id": "com.tumbleweedlabs.outpost-drive",
                            "release": True,
                        },
                    }
                )
                # Skip any interleaved tray_mode_changed push event until our response arrives.
                while "ok" not in rel_resp:
                    rel_resp = json.loads(f.readline().decode("utf-8"))
                assert rel_resp["ok"] is True
                assert rel_resp["result"]["active"] is False
                assert rel_resp["result"]["tray_mode"]["effective_show_generic_tray"] is True
            finally:
                sock.close()
        finally:
            notify_sock.close()
            proc.terminate()
            try:
                proc.wait(timeout=5)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

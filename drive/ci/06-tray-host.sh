#!/usr/bin/env bash
# Shared hicolor emblem SVG validation, dbusmenu unit/integration tests,
# headless no-DBus resilience, and live private dbus-daemon ksni SNI +
# Omarchy tray_mode suppression tests (Ticket #1298 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

echo "==> Validating shared hicolor SVGs (emblems, symbolic tray icons, app icon)"
python3 - "$repo_root/drive/linux/icons/hicolor/scalable" <<'PY'
import pathlib
import re
import sys
import xml.etree.ElementTree as ET

root = pathlib.Path(sys.argv[1])

expected_emblems = [
    "emblem-outpost-online-only.svg",
    "emblem-outpost-downloading.svg",
    "emblem-outpost-uploading.svg",
    "emblem-outpost-available-offline.svg",
    "emblem-outpost-conflict.svg",
]
expected_status = [
    "outpost-drive-symbolic.svg",
    "outpost-drive-syncing-symbolic.svg",
    "outpost-drive-warning-symbolic.svg",
    "outpost-drive-paused-symbolic.svg",
]
expected_apps = [
    "outpost-drive.svg",
]

emblems_dir = root / "emblems"
status_dir = root / "status"
apps_dir = root / "apps"

actual_emblems = sorted(p.name for p in emblems_dir.glob("*.svg"))
if actual_emblems != sorted(expected_emblems):
    raise SystemExit(
        f"emblems directory mismatch: expected {sorted(expected_emblems)}, got {actual_emblems}"
    )

actual_status = sorted(p.name for p in status_dir.glob("*.svg"))
if actual_status != sorted(expected_status):
    raise SystemExit(
        f"status directory mismatch: expected {sorted(expected_status)}, got {actual_status}"
    )

actual_apps = sorted(p.name for p in apps_dir.glob("*.svg"))
if actual_apps != sorted(expected_apps):
    raise SystemExit(
        f"apps directory mismatch: expected {sorted(expected_apps)}, got {actual_apps}"
    )

hardcoded_color_re = re.compile(
    r"(#[0-9a-fA-F]{3,8}\b|\brgba?\s*\(|\bhsla?\s*\()", re.IGNORECASE
)
allowed_paint_values = {"none", "currentcolor", "transparent", "inherit"}

def validate_svg(path: pathlib.Path, require_theme_aware: bool) -> None:
    raw = path.read_text(encoding="utf-8")
    tree = ET.fromstring(raw)
    if not tree.tag.endswith("svg"):
        raise SystemExit(f"{path}: root element is not <svg>")
    view_box = tree.attrib.get("viewBox", "").strip()
    if len(view_box.split()) != 4:
        raise SystemExit(f"{path}: missing or invalid viewBox={view_box!r}")

    if require_theme_aware:
        if "currentColor" not in raw:
            raise SystemExit(f"{path}: theme-aware SVG must use currentColor")
        if 'id="current-color-scheme"' not in raw:
            raise SystemExit(
                f"{path}: theme-aware SVG must declare KDE <style id=\"current-color-scheme\">"
            )
        if hardcoded_color_re.search(raw):
            raise SystemExit(
                f"{path}: theme-aware SVG must not contain hardcoded hex/rgb/hsl colors"
            )
        for elem in tree.iter():
            for attr in ("fill", "stroke", "color"):
                val = elem.attrib.get(attr)
                if val is not None and val.strip().lower() not in allowed_paint_values:
                    raise SystemExit(
                        f"{path}: disallowed hardcoded {attr}={val!r} on theme-aware SVG"
                    )

for name in expected_emblems:
    validate_svg(emblems_dir / name, require_theme_aware=True)
for name in expected_status:
    validate_svg(status_dir / name, require_theme_aware=True)
for name in expected_apps:
    validate_svg(apps_dir / name, require_theme_aware=False)

print(
    f"Validated {len(expected_emblems)} emblems, {len(expected_status)} symbolic tray icons, and {len(expected_apps)} app icon."
)
PY

if ! command -v dbus-run-session >/dev/null 2>&1; then
    echo "06-tray-host: dbus-run-session is required for live ksni D-Bus tests" >&2
    exit 1
fi

echo "==> Running outpost-drive-tray unit tests and headless no-DBus test"
env -u DBUS_SESSION_BUS_ADDRESS cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-tray

echo "==> Running live private dbus-daemon ksni SNI + dbusmenu integration tests"
dbus-run-session -- cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-tray \
    --test dbus_tray_integration \
    -- --ignored --test-threads=1

echo "==> Running live private dbus-daemon tray_mode.rs Omarchy auto-suppression integration tests"
dbus-run-session -- cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --test tray_mode_dbus_integration \
    -- --ignored --test-threads=1

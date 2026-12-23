#!/usr/bin/env bash
# Shared hicolor emblem SVG validation (including librsvg GNOME/GTK3 symbolic
# recoloring pixel checks), dbusmenu unit/integration tests, headless no-DBus
# resilience, and live private dbus-daemon ksni SNI + Omarchy tray_mode
# suppression tests (Ticket #1298 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

echo "==> Validating shared hicolor SVGs (emblems, -symbolic emblems, symbolic tray icons, app icon)"
python3 - "$repo_root/drive/linux/icons/hicolor/scalable" <<'PY'
import pathlib
import re
import sys
import warnings
import xml.etree.ElementTree as ET

warnings.filterwarnings("ignore", category=DeprecationWarning)
import gi
gi.require_version("Rsvg", "2.0")
from gi.repository import Rsvg

root = pathlib.Path(sys.argv[1])

expected_emblems = [
    "emblem-outpost-online-only.svg",
    "emblem-outpost-online-only-symbolic.svg",
    "emblem-outpost-downloading.svg",
    "emblem-outpost-downloading-symbolic.svg",
    "emblem-outpost-uploading.svg",
    "emblem-outpost-uploading-symbolic.svg",
    "emblem-outpost-available-offline.svg",
    "emblem-outpost-available-offline-symbolic.svg",
    "emblem-outpost-conflict.svg",
    "emblem-outpost-conflict-symbolic.svg",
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

# Simulated GNOME Shell dark-panel CSS (recolors fills) and GTK3 symbolic CSS (recolors fills, strips strokes).
css_wrappers = {
    "gnome_shell_dark": b"svg, g, path, rect, circle, polygon { fill: #ffffff; }",
    "gtk3_symbolic_dark": b"* { color: #ffffff; fill: #ffffff !important; stroke: none !important; }",
}
kde_dark_scheme_css = (
    ".ColorScheme-Text { color: #eff0f1; }\n"
    ".ColorScheme-NegativeText { color: #da4453; }"
)
kde_style_re = re.compile(
    r'(<style\s+id="current-color-scheme"[^>]*>)(.*?)(</style>)',
    re.DOTALL,
)

def render_and_check_pixels(path: pathlib.Path, mode: str, css: bytes | None, svg_bytes: bytes | None = None) -> None:
    if svg_bytes is not None:
        handle = Rsvg.Handle.new_from_data(svg_bytes)
    else:
        handle = Rsvg.Handle.new_from_file(str(path))
    if css is not None and not handle.set_stylesheet(css):
        raise SystemExit(f"{path}: librsvg rejected {mode} stylesheet")
    pixbuf = handle.get_pixbuf()
    if pixbuf is None:
        raise SystemExit(f"{path}: librsvg returned empty pixbuf under {mode}")
    n_channels = pixbuf.get_n_channels()
    if n_channels != 4:
        raise SystemExit(f"{path}: expected RGBA pixbuf, got {n_channels} channels")
    width = pixbuf.get_width()
    height = pixbuf.get_height()
    rowstride = pixbuf.get_rowstride()
    pixels = pixbuf.get_pixels()

    visible_px = 0
    bright_px = 0
    dark_px = 0
    for y in range(height):
        row = pixels[y * rowstride : y * rowstride + width * 4]
        for x in range(0, width * 4, 4):
            r, g, b, a = row[x], row[x + 1], row[x + 2], row[x + 3]
            if a >= 128:
                visible_px += 1
                if r >= 180 or g >= 180 or b >= 180:
                    bright_px += 1
                if r < 40 and g < 40 and b < 40:
                    dark_px += 1

    if visible_px == 0:
        raise SystemExit(f"{path}: rendered completely transparent under {mode}")
    if mode in ("gnome_shell_dark", "gtk3_symbolic_dark"):
        if bright_px == 0 or dark_px > 0:
            raise SystemExit(
                f"{path}: broken symbolic recoloring under {mode} "
                f"(visible={visible_px}, bright={bright_px}, dark={dark_px})"
            )
    elif mode == "kde_dark_scheme":
        if bright_px == 0 or dark_px > 0:
            raise SystemExit(
                f"{path}: KDE KIconLoader dark scheme recoloring failed under {mode} "
                f"(visible={visible_px}, bright={bright_px}, dark={dark_px})"
            )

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
            # Reject SVG strokes on emblems and -symbolic SVGs so GNOME Shell and GTK3
            # symbolic recoloring (fill-only / stroke: none) never break geometry.
            stroke = elem.attrib.get("stroke")
            if stroke is not None and stroke.strip().lower() != "none":
                raise SystemExit(
                    f"{path}: disallowed stroke={stroke!r} on theme-aware/symbolic SVG (use filled paths)"
                )
            for attr in ("fill", "color"):
                val = elem.attrib.get(attr)
                if val is not None and val.strip().lower() not in allowed_paint_values:
                    raise SystemExit(
                        f"{path}: disallowed hardcoded {attr}={val!r} on theme-aware SVG"
                    )
        for mode, css in css_wrappers.items():
            render_and_check_pixels(path, mode, css)
        # Simulate KDE KIconLoader replacing <style id="current-color-scheme">...</style>.
        kde_svg, count = kde_style_re.subn(rf"\1{kde_dark_scheme_css}\3", raw)
        if count != 1:
            raise SystemExit(f"{path}: expected exactly one current-color-scheme style block")
        render_and_check_pixels(path, "kde_dark_scheme", None, svg_bytes=kde_svg.encode("utf-8"))
    else:
        handle = Rsvg.Handle.new_from_file(str(path))
        if handle.get_pixbuf() is None:
            raise SystemExit(f"{path}: librsvg failed to render app icon")

for name in expected_emblems:
    validate_svg(emblems_dir / name, require_theme_aware=True)
for name in expected_status:
    validate_svg(status_dir / name, require_theme_aware=True)
for name in expected_apps:
    validate_svg(apps_dir / name, require_theme_aware=False)

print(
    f"Validated & rendered {len(expected_emblems)} emblems (5 canonical + 5 -symbolic), "
    f"{len(expected_status)} symbolic tray icons, and {len(expected_apps)} app icon."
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

#!/usr/bin/env bash
# Offline Manager Tauri v2 UI verification suite (Ticket #1300 / ADR-0039):
# - Static CSP, capability, XSS (no innerHTML), and ADR-0039 vocabulary checks
# - Frontend component, state, Light/Dark token, dialog, and IPC client tests (Node test runner)
# - Rust src-tauri fmt, clippy (-D warnings), real Linux libwebkit2gtk-4.1 compilation,
#   live outpost-drive-ipc socket tests, and compiled-binary single-instance + lazy
#   spawn/destroy lifecycle tests
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
tray_dir="$repo_root/drive/tray"
tauri_dir="$tray_dir/src-tauri"

echo "==> Verifying Tauri v2 security config, capabilities, and UI invariants"
python3 - "$tray_dir" <<'PY'
import json
import pathlib
import re
import sys

tray = pathlib.Path(sys.argv[1])
conf = json.loads((tray / "src-tauri" / "tauri.conf.json").read_text(encoding="utf-8"))
caps = json.loads((tray / "src-tauri" / "capabilities" / "default.json").read_text(encoding="utf-8"))

assert conf.get("identifier") == "com.tumbleweedlabs.outpost-drive.ui", "unexpected Tauri identifier"
assert conf.get("build", {}).get("frontendDist") == "../ui", "frontendDist must point to ../ui"

csp = conf.get("app", {}).get("security", {}).get("csp") or ""
assert csp, "Tauri CSP must be configured"
assert "unsafe-inline" not in csp, f"CSP must not allow unsafe-inline: {csp}"
assert "unsafe-eval" not in csp, f"CSP must not allow unsafe-eval: {csp}"
assert "default-src 'self'" in csp, f"CSP must enforce default-src 'self': {csp}"

assert caps.get("windows") == ["main"], "capabilities must be scoped strictly to main window"

ui_dir = tray / "ui"
forbidden_vocab = re.compile(r"\b(pinned file|offline pin|outbound queue|ignore tls)\b", re.IGNORECASE)
for path in sorted(ui_dir.glob("*")):
    if not path.is_file():
        continue
    text = path.read_text(encoding="utf-8")
    if path.suffix in {".js", ".mjs", ".html"}:
        assert "innerHTML" not in text, f"{path.name} must never use innerHTML"
        assert "outerHTML" not in text, f"{path.name} must never use outerHTML"
        assert "insertAdjacentHTML" not in text, f"{path.name} must never use insertAdjacentHTML"
    match = forbidden_vocab.search(text)
    assert not match, f"{path.name} contains forbidden vocabulary: {match.group(0)!r}"

lockfile = tray / "src-tauri" / "Cargo.lock"
assert lockfile.is_file(), "drive/tray/src-tauri/Cargo.lock must exist (self-contained)"
print("Tauri v2 security, CSP, capabilities, and UI invariants verified.")
PY

echo "==> Running Offline Manager frontend component, theme, and IPC tests (Node $(node --version))"
(cd "$tray_dir" && node --test tests/*.test.mjs)

echo "==> Running Rust src-tauri fmt, clippy (-D warnings), cargo deny, check, and real-IPC / binary lifecycle tests"
cd -- "$tauri_dir"
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
if command -v cargo-deny >/dev/null 2>&1; then
    echo "==> Running cargo deny --locked check on drive/tray/src-tauri"
    cargo deny --locked --config "$tauri_dir/deny.toml" check
elif [[ ${CI:-} == "true" || ${CI:-} == "1" || ${OUTPOST_DRIVE_IN_CONTAINER:-0} == "1" ]]; then
    echo "07-tray-ui: cargo-deny is required in CI and the Linux test container" >&2
    exit 1
fi
cargo check --locked --bins
cargo test --locked

if command -v Xvfb >/dev/null 2>&1; then
    echo "==> Running real Tauri v2 + WebKitGTK 4.1 window spawn/focus/destroy test under Xvfb"
    xvfb_tmp=$(mktemp -d "${TMPDIR:-/tmp}/outpost-tray-xvfb.XXXXXX")
    xvfb_fifo="$xvfb_tmp/display.fifo"
    mkfifo "$xvfb_fifo"
    xvfb_pid=""
    cleanup_xvfb() {
        if [[ -n $xvfb_pid ]]; then
            kill "$xvfb_pid" 2>/dev/null || true
            wait "$xvfb_pid" 2>/dev/null || true
        fi
        rm -rf -- "$xvfb_tmp"
    }
    trap cleanup_xvfb EXIT

    # Open FIFO read-write on fd 3 so Xvfb -displayfd writes the ready display number
    # without any sleep/polling race.
    exec 3<>"$xvfb_fifo"
    Xvfb -displayfd 3 -screen 0 1280x800x24 -nolisten tcp -noreset >/dev/null 2>&1 &
    xvfb_pid=$!
    read -r -t 10 display_num <&3
    exec 3>&-

    DISPLAY=":${display_num}" \
    OUTPOST_DRIVE_UI_REAL_WINDOW_TEST=1 \
        cargo test --locked \
            --test binary_single_instance \
            real_tauri_window_boots_focuses_single_instance_and_destroys_cleanly_under_xvfb \
            -- --nocapture
else
    echo "07-tray-ui: Xvfb is required for real Tauri window lifecycle verification" >&2
    exit 1
fi

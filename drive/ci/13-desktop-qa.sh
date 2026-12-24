#!/usr/bin/env bash
# End-to-end automated Linux desktop-QA verification harness (Ticket #1306 / ADR-0039):
#   - shellcheck on this script
#   - Python syntax check & pytest unit suite for synthetic >10 MiB fixture generators
#   - live compiled `outpost` HTTPS server + live `/dev/fuse` `outpost-drive` daemon check:
#       * >10 MiB PNG/JPEG/PDF/MP4 seeding + Notes/.obsidian/ + local-only .git/ & lock files
#       * $XDG_CACHE_HOME/thumbnails/ pre-population with zero >10 MiB hydration
#       * real /proc/<pid>/cmdline thumbnailer guards (kioworker thumbnail.so, bwrap glycin-loaders,
#         bwrap gdk-pixbuf-thumbnailer) vs ordinary kioworker file.so copy succeeding
#       * baloofilerc exclusion & read-only virtual .trackerignore
#       * multi-select IPC actions, live 2-device conflict, Folio poll/details, and Omarchy tray_mode suppression
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

qa_dir="$repo_root/drive/tests/desktop-qa"

echo "==> Linting drive/ci/13-desktop-qa.sh with shellcheck"
shellcheck "$repo_root/drive/ci/13-desktop-qa.sh"

echo "==> Checking Python syntax for desktop-QA harness scripts"
PYTHONDONTWRITEBYTECODE=1 python3 - "$qa_dir" <<'PY'
import pathlib
import sys

qa_dir = pathlib.Path(sys.argv[1])
for name in ("fixtures.py", "seed_qa_workspace.py", "verify_desktop_qa.py", "test_fixtures.py"):
    path = qa_dir / name
    compile(path.read_text(encoding="utf-8"), str(path), "exec")
PY

echo "==> Running synthetic fixture & PNG validator unit tests"
PYTHONDONTWRITEBYTECODE=1 pytest -v \
    -o cache_dir=/tmp/outpost-desktop-qa-pytest-cache \
    "$qa_dir/test_fixtures.py"

if [[ ! -c /dev/fuse ]]; then
    echo "13-desktop-qa: /dev/fuse device is required for live FUSE3 desktop-QA verification" >&2
    exit 1
fi

tmp_dir=""
cleanup() {
    if [[ -n $tmp_dir && -d $tmp_dir ]]; then
        rm -rf -- "$tmp_dir"
    fi
}
trap cleanup EXIT

outpost_bin="${OUTPOST_BIN:-}"
if [[ -z $outpost_bin ]]; then
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-desktop-qa.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live desktop-QA verification"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "13-desktop-qa: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Building outpost-drive binary"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/target}"
outpost_drive_bin="$target_dir/debug/outpost-drive"
if [[ ! -x $outpost_drive_bin ]]; then
    echo "13-desktop-qa: built binary not found at $outpost_drive_bin" >&2
    exit 1
fi

echo "==> Running live FUSE3 desktop-QA verification against compiled outpost + outpost-drive"
PYTHONDONTWRITEBYTECODE=1 python3 "$qa_dir/verify_desktop_qa.py" \
    --outpost-bin "$outpost_bin" \
    --outpost-drive-bin "$outpost_drive_bin"

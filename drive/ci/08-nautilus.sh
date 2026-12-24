#!/usr/bin/env bash
# Shared GNOME Nautilus (4.0 & 4.1), Cinnamon Nemo (3.0), and MATE Caja (2.0)
# Python extension compatibility, non-blocking GLib IPC, multi-select menu,
# and live daemon socket integration checks (Ticket #1301 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

ext_dir="$repo_root/drive/linux/nautilus-extension"

echo "==> Linting drive/ci/08-nautilus.sh with shellcheck"
shellcheck "$repo_root/drive/ci/08-nautilus.sh"

echo "==> Verifying extension Python syntax and zero hardcoded Nautilus 4.0 pins"
PYTHONDONTWRITEBYTECODE=1 python3 - "$ext_dir" <<'PY'
import pathlib
import re
import sys

ext_dir = pathlib.Path(sys.argv[1])
expected = [
    "outpost_drive_fm.py",
    "outpost_drive_nautilus.py",
    "outpost_drive_nemo.py",
    "outpost_drive_caja.py",
]
forbidden = re.compile(r"""gi\.require_version\s*\(\s*['"]Nautilus['"]\s*,\s*['"]4\.0['"]\s*\)""")

for name in expected:
    path = ext_dir / name
    if not path.is_file():
        raise SystemExit(f"08-nautilus: missing expected file {path}")
    text = path.read_text(encoding="utf-8")
    compile(text, str(path), "exec")
    if forbidden.search(text):
        raise SystemExit(f"08-nautilus: forbidden hardcoded Nautilus 4.0 require_version in {path}")

print(f"Compiled and checked {len(expected)} extension files cleanly.")
PY

echo "==> Building outpost-drive binary for live IPC daemon tests"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/target}"
outpost_drive_bin="$target_dir/debug/outpost-drive"
if [[ ! -x $outpost_drive_bin ]]; then
    echo "08-nautilus: built binary not found at $outpost_drive_bin" >&2
    exit 1
fi

echo "==> Running Nautilus 4.0/4.1, Nemo 3.0, and Caja 2.0 pytest suite"
# Fail on any warning emitted by our extension or tests while avoiding false
# failures from upstream Python 3.14 / PyGObject / pytest deprecations.
PYTHONDONTWRITEBYTECODE=1 \
    OUTPOST_DRIVE_BIN="$outpost_drive_bin" \
    pytest -v \
        -W "error::Warning:outpost_drive_.*" \
        -W "error::Warning:test_.*" \
        -W "error::Warning:conftest" \
        -o cache_dir=/tmp/outpost-nautilus-pytest-cache "$ext_dir/tests"

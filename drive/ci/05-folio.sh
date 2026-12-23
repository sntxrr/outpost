#!/usr/bin/env bash
# Folio ("folio": 1) plugin contract, permissions, SVG/JSON/i18n validation,
# and live outpost-drive daemon Unix-socket integration checks (Ticket #1297 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

plugin_dir="$repo_root/drive/linux/folio-plugin"

echo "==> Linting drive/ci/05-folio.sh with shellcheck"
shellcheck "$repo_root/drive/ci/05-folio.sh"

echo "==> Verifying Folio plugin permissions (0755 scripts, non-group/world-writable)"
for script in poll action details; do
    mode=$(stat -c '%a' "$plugin_dir/$script")
    if [[ $mode != "755" ]]; then
        echo "05-folio: $plugin_dir/$script must be mode 0755, got $mode" >&2
        exit 1
    fi
done

while IFS= read -r -d '' bad_path; do
    echo "05-folio: group/world-writable path rejected by Folio security model: $bad_path" >&2
    exit 1
done < <(find "$plugin_dir" -perm /022 -print0)

echo "==> Building outpost-drive binary for live IPC daemon tests"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/target}"
outpost_drive_bin="$target_dir/debug/outpost-drive"
if [[ ! -x $outpost_drive_bin ]]; then
    echo "05-folio: built binary not found at $outpost_drive_bin" >&2
    exit 1
fi

echo "==> Running Folio JSON contract & live daemon socket test suite"
PYTHONDONTWRITEBYTECODE=1 \
    OUTPOST_DRIVE_BIN="$outpost_drive_bin" \
    pytest -v -o cache_dir=/tmp/outpost-folio-pytest-cache "$plugin_dir/tests"

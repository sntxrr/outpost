#!/usr/bin/env bash
# End-to-end live_sync integration tests for outpost-drive-core against a
# compiled local `outpost` binary over direct HTTPS with a custom test CA
# (Ticket #1286 / ADR-0039): recursive tree sync under mid-listing renames,
# page-1 X-Outpost-Latest-Seq delta catch-up, 410 sync_cursor_expired recovery,
# live SSE updates, and signed wipe-vs-lock revocation classification.
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

tmp_dir=""
cleanup() {
    if [[ -n $tmp_dir && -d $tmp_dir ]]; then
        rm -rf -- "$tmp_dir"
    fi
}
trap cleanup EXIT

outpost_bin="${OUTPOST_BIN:-}"
if [[ -z $outpost_bin ]]; then
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-live-sync.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live_sync"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "01-core: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Running outpost-drive-core live_sync integration tests over HTTPS"
OUTPOST_BIN="$outpost_bin" cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-core \
    --test live_sync \
    -- --ignored --nocapture

echo "==> Running outpost-drive-core live_content integration tests over HTTPS"
OUTPOST_BIN="$outpost_bin" cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-core \
    --test live_content \
    -- --ignored --nocapture

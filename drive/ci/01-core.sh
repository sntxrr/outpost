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
    echo "==> Building local ./cmd/outpost binary for live core tests"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "01-core: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

outpost_fakes3_bin="${OUTPOST_FAKES3_BIN:-}"
if [[ -z $outpost_fakes3_bin ]]; then
    if [[ -z $tmp_dir ]]; then
        tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-live-sync.XXXXXX")
    fi
    outpost_fakes3_bin="$tmp_dir/outpost-fakes3"
    echo "==> Building local ./cmd/outpost-fakes3 binary for live fake-S3 tests"
    CGO_ENABLED=0 go build -o "$outpost_fakes3_bin" ./cmd/outpost-fakes3
elif [[ ! -x $outpost_fakes3_bin ]]; then
    echo "01-core: OUTPOST_FAKES3_BIN is not executable: $outpost_fakes3_bin" >&2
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

echo "==> Running outpost-drive-core live_offline integration tests (Local Disk & fake-S3) over HTTPS"
OUTPOST_BIN="$outpost_bin" OUTPOST_FAKES3_BIN="$outpost_fakes3_bin" cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-core \
    --test live_offline \
    -- --ignored --nocapture

echo "==> Running outpost-drive-core live_shares_updates integration tests over HTTPS"
OUTPOST_BIN="$outpost_bin" cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-core \
    --test live_shares_updates \
    -- --ignored --nocapture

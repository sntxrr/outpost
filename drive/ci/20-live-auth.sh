#!/usr/bin/env bash
# End-to-end live_auth integration test against a compiled local `outpost` binary
# over direct HTTPS with a custom test CA (Ticket #1281 / ADR-0039).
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
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-live-auth.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live_auth"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "20-live-auth: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Running outpost-drive-core live_auth integration test over HTTPS"
OUTPOST_BIN="$outpost_bin" cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-core \
    --test live_auth \
    -- --ignored --nocapture

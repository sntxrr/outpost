#!/usr/bin/env bash
# End-to-end live terminal integration test exercising EVERY outpost-drive CLI verb
# against a real mounted `outpost-drive daemon` and compiled local `outpost` HTTPS
# server (Ticket #1296 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

if [[ ! -c /dev/fuse ]]; then
    echo "03-cli: /dev/fuse device is required for live CLI + FUSE3 daemon tests" >&2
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
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-cli.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live CLI integration tests"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "03-cli: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Building outpost-drive binary"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

echo "==> Running end-to-end live CLI verb integration harness"
OUTPOST_BIN="$outpost_bin" cargo run \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --features test-harness \
    --bin outpost-drive-cli-harness

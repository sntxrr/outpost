#!/usr/bin/env bash
# End-to-end real /dev/fuse integration test harness for outpost-drive-fuse
# against a compiled local `outpost` HTTPS server (Ticket #1293 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

if [[ ! -c /dev/fuse ]]; then
    echo "02-fuse: /dev/fuse device is required for FUSE3 integration tests" >&2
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
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-fuse.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live FUSE3 tests"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "02-fuse: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Clippy check on outpost-drive-fuse (with test-harness feature)"
cargo clippy \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-fuse \
    --features test-harness \
    --all-targets \
    -- -D warnings

echo "==> Running real /dev/fuse integration harness against live outpost HTTPS server"
OUTPOST_BIN="$outpost_bin" cargo run \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-fuse \
    --features test-harness \
    --bin outpost-drive-fuse-harness

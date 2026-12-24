#!/usr/bin/env bash
# End-to-end live Linux daemon, 0600 NDJSON IPC, sd_notify(READY=1) post-mount,
# tray_mode suppression, SIGTERM unmount, and lock/wipe revocation unmount harness
# against a compiled local `outpost` HTTPS server (Ticket #1295 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

if [[ ! -c /dev/fuse ]]; then
    echo "03-daemon: /dev/fuse device is required for live daemon FUSE3 tests" >&2
    exit 1
fi

# Verify packaging unit and single .desktop launcher invariants.
systemd_unit="$repo_root/drive/packaging/systemd/outpost-drive.service"
desktop_file="$repo_root/drive/packaging/desktop/outpost-drive.desktop"

if [[ ! -f $systemd_unit ]]; then
    echo "03-daemon: missing systemd unit $systemd_unit" >&2
    exit 1
fi
if [[ ! -f $desktop_file ]]; then
    echo "03-daemon: missing desktop launcher $desktop_file" >&2
    exit 1
fi

grep -q '^Type=notify$' "$systemd_unit"
grep -q '^WantedBy=default.target$' "$systemd_unit"
grep -q '^TimeoutStopSec=15s$' "$systemd_unit"
if grep -Ev '^[[:space:]]*#' "$systemd_unit" | grep -q 'network-online\.target'; then
    echo "03-daemon: systemd unit must start offline-first without network-online.target" >&2
    exit 1
fi

grep -q '^Name=Outpost Drive$' "$desktop_file"
grep -q '^Exec=outpost-drive open-ui$' "$desktop_file"
desktop_count=$(find "$repo_root/drive/packaging/desktop" -maxdepth 1 -name '*.desktop' | wc -l | tr -d ' ')
if [[ $desktop_count != "1" ]]; then
    echo "03-daemon: expected exactly 1 .desktop launcher, found $desktop_count" >&2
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
    tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-drive-daemon.XXXXXX")
    outpost_bin="$tmp_dir/outpost"
    echo "==> Building local ./cmd/outpost binary for live daemon tests"
    CGO_ENABLED=0 go build -o "$outpost_bin" ./cmd/outpost
elif [[ ! -x $outpost_bin ]]; then
    echo "03-daemon: OUTPOST_BIN is not executable: $outpost_bin" >&2
    exit 1
fi

echo "==> Clippy check on outpost-drive-cli (with test-harness feature)"
cargo clippy \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --features test-harness \
    --all-targets \
    -- -D warnings

echo "==> Building outpost-drive binary"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

echo "==> Running live Linux daemon + IPC + sd_notify + lock/wipe revocation harness"
OUTPOST_BIN="$outpost_bin" cargo run \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --features test-harness \
    --bin outpost-drive-daemon-harness

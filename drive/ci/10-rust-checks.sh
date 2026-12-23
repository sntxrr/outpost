#!/usr/bin/env bash
# Rust workspace quality, unit test, license, and security advisory gate for
# Outpost Drive (executed automatically by CI drive-checks and linux-test-env.sh).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root/drive"

echo "==> cargo fmt --all -- --check"
cargo fmt --all -- --check

echo "==> cargo clippy --workspace --all-targets -- -D warnings"
cargo clippy --workspace --all-targets -- -D warnings

echo "==> cargo test --workspace --lib"
cargo test --workspace --lib

echo "==> cargo deny check (licenses, advisories, bans, sources)"
cargo deny check

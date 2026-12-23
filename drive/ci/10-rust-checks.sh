#!/usr/bin/env bash
# Rust workspace quality, test, license, and security advisory gate for
# Outpost Drive (executed automatically by CI drive-checks and linux-test-env.sh).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root/drive"

echo "==> cargo fmt --all -- --check"
cargo fmt --all -- --check

echo "==> cargo clippy --locked --workspace --all-targets -- -D warnings"
cargo clippy --locked --workspace --all-targets -- -D warnings

echo "==> cargo test --locked --workspace"
cargo test --locked --workspace

echo "==> cargo deny --locked check (licenses, advisories, bans, sources)"
cargo deny --locked check

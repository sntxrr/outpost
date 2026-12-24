#!/usr/bin/env bash
# Fast CI verification for Outpost Drive's two-edge compatibility harness
# (ADR-0039 / ADR-0037 / Ticket #1303): shellcheck, syntax checks, unit tests
# for floor tag resolution & capability filtering, workflow security guards,
# and live-repo tag-resolution smoke check.
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd -P)
cd -- "$repo_root"

scripts=(
    drive/tests/compat/select-floor-tag.sh
    drive/tests/compat/run-compat.sh
    drive/tests/compat/test-compat.sh
    drive/ci/11-compat.sh
)

echo "==> Checking shell syntax and shellcheck on Drive compat scripts"
bash -n "${scripts[@]}"
if command -v shellcheck >/dev/null 2>&1; then
    shellcheck "${scripts[@]}"
elif [[ -n ${CI:-} ]]; then
    echo "11-compat: shellcheck is required in CI" >&2
    exit 1
else
    echo "11-compat: shellcheck not found; skipping lint (CI runs it)" >&2
fi

echo "==> Checking Python syntax on Drive compat helpers"
python3 -I -c '
import ast, sys
for path in sys.argv[1:]:
    with open(path, "r", encoding="utf-8") as fh:
        ast.parse(fh.read(), filename=path)
' drive/tests/compat/probe-meta.py drive/tests/compat/filter-tests.py

echo "==> Running Drive two-edge compat unit tests and workflow guards"
drive/tests/compat/test-compat.sh

echo "==> Verifying live-repo floor tag resolution exits cleanly"
if git -C "$repo_root" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
    drive/tests/compat/select-floor-tag.sh --edge drive --repo-dir "$repo_root" >/dev/null
    drive/tests/compat/select-floor-tag.sh --edge server --repo-dir "$repo_root" >/dev/null
else
    echo "11-compat: skipping live-repo git tag smoke check (linked worktree .git unavailable inside container)"
fi

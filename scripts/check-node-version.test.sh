#!/usr/bin/env bash
# Exercises scripts/check-node-version against throwaway fixture repositories.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-node-version"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-node-version-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

make_fixture_repo() {
    local dir=$1
    mkdir -p "$dir/scripts" "$dir/web" "$dir/mobile" "$dir/.github/workflows"
    cp -- "$script" "$dir/scripts/check-node-version"
    chmod +x "$dir/scripts/check-node-version"
    printf '26\n' >"$dir/.node-version"
    cat >"$dir/Dockerfile" <<'EOF'
FROM --platform=$BUILDPLATFORM node:26-trixie-slim AS web-build
EOF
    printf '{"name":"outpost-web","engines":{"node":">=26 <27"}}\n' >"$dir/web/package.json"
    printf '{"name":"outpost-mobile","engines":{"node":">=26 <27"}}\n' >"$dir/mobile/package.json"
    cat >"$dir/.github/workflows/ci.yml" <<'EOF'
jobs:
  test:
    steps:
      - uses: actions/setup-node@v6
        with:
          node-version-file: .node-version
EOF
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_passes_when_all_sources_match() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"

    local out
    out=$("$t/repo/scripts/check-node-version" 2>&1)
    assert_contains "$out" "Node version sync check passed"
}

test_accepts_full_semver_in_node_version() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    printf '26.13.1\n' >"$t/repo/.node-version"

    local out
    out=$("$t/repo/scripts/check-node-version" 2>&1)
    assert_contains "$out" "major=26"
}

test_fails_when_dockerfile_major_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/Dockerfile" <<'EOF'
FROM --platform=$BUILDPLATFORM node:24-trixie-slim AS web-build
EOF

    local out status=0
    out=$("$t/repo/scripts/check-node-version" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when Dockerfile uses node:24"
    assert_contains "$out" "Dockerfile uses node:24-trixie-slim"
}

test_fails_when_package_engines_drifts() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    printf '{"name":"outpost-mobile","engines":{"node":">=24 <25"}}\n' >"$t/repo/mobile/package.json"

    local out status=0
    out=$("$t/repo/scripts/check-node-version" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when mobile/package.json engines.node drifts"
    assert_contains "$out" "mobile/package.json engines.node"
}

test_fails_when_web_package_engines_missing() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    printf '{"name":"outpost-web"}\n' >"$t/repo/web/package.json"

    local out status=0
    out=$("$t/repo/scripts/check-node-version" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when web/package.json omits engines.node"
    assert_contains "$out" "web/package.json is missing engines.node"
}

test_fails_when_workflow_hardcodes_node_version() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/.github/workflows/ci.yml" <<'EOF'
jobs:
  test:
    steps:
      - uses: actions/setup-node@v6
        with:
          node-version: 26
EOF

    local out status=0
    out=$("$t/repo/scripts/check-node-version" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when workflow hardcodes node-version"
    assert_contains "$out" "actions/setup-node must use"
}

test_fails_when_named_workflow_step_hardcodes_node_version() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    cat >"$t/repo/.github/workflows/ci.yml" <<'EOF'
jobs:
  test:
    steps:
      - name: Set up Node
        uses: actions/setup-node@v6
        with:
          node-version: 26
EOF

    local out status=0
    out=$("$t/repo/scripts/check-node-version" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when named setup-node step hardcodes node-version"
    assert_contains "$out" "actions/setup-node must use"
}

test_rejects_unknown_args() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"

    local status=0
    "$t/repo/scripts/check-node-version" --bogus >/dev/null 2>&1 || status=$?
    ((status == 2)) || fail "expected exit 2 for unknown arg; got $status"
}

lint
run test_passes_when_all_sources_match
run test_accepts_full_semver_in_node_version
run test_fails_when_dockerfile_major_drifts
run test_fails_when_package_engines_drifts
run test_fails_when_web_package_engines_missing
run test_fails_when_workflow_hardcodes_node_version
run test_fails_when_named_workflow_step_hardcodes_node_version
run test_rejects_unknown_args

if ((failures > 0)); then
    printf '%d check-node-version test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-node-version tests passed"

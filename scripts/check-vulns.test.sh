#!/usr/bin/env bash
# Exercises scripts/check-vulns with stand-in go and npm binaries so it runs
# fast with no network access. Run with `make test-check-vulns`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-vulns"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-vulns-test.XXXXXX")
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
    mkdir -p "$dir/scripts" "$dir/web" "$dir/mobile"
    cp -- "$script" "$dir/scripts/check-vulns"
    chmod +x "$dir/scripts/check-vulns"
    printf 'module example.test/outpost\n\ngo 1.27.3\n' >"$dir/go.mod"
    printf '{"name":"outpost-web","lockfileVersion":3}\n' >"$dir/web/package-lock.json"
    printf '{"name":"outpost-mobile","lockfileVersion":3}\n' >"$dir/mobile/package-lock.json"
}

make_fake_bin() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go PWD=$PWD CGO_ENABLED=${CGO_ENABLED:-} $*" >>"$FAKE_LOG"
if [[ -n ${FAKE_GO_MSG:-} ]]; then
    echo "$FAKE_GO_MSG"
fi
exit "${FAKE_GO_EXIT:-0}"
EOF
    cat >"$bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "npm PWD=$PWD $*" >>"$FAKE_LOG"
prefix=""
if [[ ${1:-} == "--prefix" && -n ${2:-} ]]; then
    prefix="$2"
fi
if [[ $prefix == "web" ]]; then
    msg="${FAKE_WEB_NPM_MSG:-${FAKE_NPM_MSG:-}}"
    code="${FAKE_WEB_NPM_EXIT:-${FAKE_NPM_EXIT:-0}}"
elif [[ $prefix == "mobile" ]]; then
    msg="${FAKE_MOBILE_NPM_MSG:-${FAKE_NPM_MSG:-}}"
    code="${FAKE_MOBILE_NPM_EXIT:-${FAKE_NPM_EXIT:-0}}"
else
    msg="${FAKE_NPM_MSG:-}"
    code="${FAKE_NPM_EXIT:-0}"
fi
if [[ -n $msg ]]; then
    echo "$msg"
fi
exit "$code"
EOF
    chmod +x "$bin/go" "$bin/npm"
    : >"$log"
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

test_passes_when_all_three_scans_clean() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    mkdir -p "$t/caller"
    out=$(
        cd "$t/caller"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            FAKE_GO_MSG="No vulnerabilities found." \
            FAKE_WEB_NPM_MSG="web found 0 vulnerabilities" \
            FAKE_MOBILE_NPM_MSG="mobile found 0 vulnerabilities" \
            "$t/repo/scripts/check-vulns" 2>&1
    )
    assert_contains "$out" "No vulnerabilities found."
    assert_contains "$out" "web found 0 vulnerabilities"
    assert_contains "$out" "mobile found 0 vulnerabilities"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "go PWD=$t/repo CGO_ENABLED=0 run golang.org/x/vuln/cmd/govulncheck@v1.10.0 -mode=source -scan=symbol ./cmd/outpost"
    assert_contains "$log" "npm PWD=$t/repo --prefix web audit --omit=dev --package-lock-only"
    assert_contains "$log" "npm PWD=$t/repo --prefix mobile audit --omit=dev --package-lock-only"
}

test_fails_when_go_scan_finds_reachable_vuln_and_still_runs_web_and_mobile_audits() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=3 FAKE_GO_MSG="Vulnerability #1: GO-2026-0001" \
        FAKE_NPM_EXIT=0 FAKE_NPM_MSG="found 0 vulnerabilities" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when govulncheck exits 3"
    assert_contains "$out" "Vulnerability #1: GO-2026-0001"
    assert_contains "$out" "found 0 vulnerabilities"
    assert_contains "$out" "go exit 3, web exit 0, mobile exit 0"
    local log
    log=$(cat "$t/log")
    assert_contains "$log" "npm PWD=$t/repo --prefix web audit --omit=dev --package-lock-only"
    assert_contains "$log" "npm PWD=$t/repo --prefix mobile audit --omit=dev --package-lock-only"
}

test_fails_when_web_audit_finds_vuln_and_still_runs_mobile_audit() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=0 FAKE_GO_MSG="No vulnerabilities found." \
        FAKE_WEB_NPM_EXIT=1 FAKE_WEB_NPM_MSG="1 high severity web vulnerability" \
        FAKE_MOBILE_NPM_EXIT=0 FAKE_MOBILE_NPM_MSG="mobile found 0 vulnerabilities" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when web npm audit fails"
    assert_contains "$out" "1 high severity web vulnerability"
    assert_contains "$out" "mobile found 0 vulnerabilities"
    assert_contains "$out" "go exit 0, web exit 1, mobile exit 0"
    assert_contains "$(cat "$t/log")" "npm PWD=$t/repo --prefix mobile audit --omit=dev --package-lock-only"
}

test_fails_when_mobile_audit_finds_vuln() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=0 FAKE_GO_MSG="No vulnerabilities found." \
        FAKE_WEB_NPM_EXIT=0 FAKE_WEB_NPM_MSG="web found 0 vulnerabilities" \
        FAKE_MOBILE_NPM_EXIT=2 FAKE_MOBILE_NPM_MSG="1 high severity mobile vulnerability" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when mobile npm audit fails"
    assert_contains "$out" "web found 0 vulnerabilities"
    assert_contains "$out" "1 high severity mobile vulnerability"
    assert_contains "$out" "go exit 0, web exit 0, mobile exit 2"
}

test_fails_when_all_three_scans_fail() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        FAKE_GO_EXIT=3 FAKE_GO_MSG="GO-VULN" \
        FAKE_WEB_NPM_EXIT=1 FAKE_WEB_NPM_MSG="WEB-VULN" \
        FAKE_MOBILE_NPM_EXIT=4 FAKE_MOBILE_NPM_MSG="MOBILE-VULN" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?

    ((status != 0)) || fail "expected non-zero exit when all three scans fail"
    assert_contains "$out" "GO-VULN"
    assert_contains "$out" "WEB-VULN"
    assert_contains "$out" "MOBILE-VULN"
    assert_contains "$out" "go exit 3, web exit 1, mobile exit 4"
}

test_rejects_unknown_args_and_missing_files() {
    local t="$scratch/$current"
    make_fixture_repo "$t/repo"
    make_fake_bin "$t/bin" "$t/log"

    local status=0
    PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/check-vulns" --bogus >/dev/null 2>&1 || status=$?
    ((status == 2)) || fail "expected exit 2 for unknown flag; got $status"

    rm "$t/repo/mobile/package-lock.json"
    local out
    status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when mobile/package-lock.json is missing"
    assert_contains "$out" "mobile/package-lock.json"

    rm "$t/repo/web/package-lock.json"
    status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$t/repo/scripts/check-vulns" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when web/package-lock.json is missing"
    assert_contains "$out" "web/package-lock.json"
}

lint
run test_passes_when_all_three_scans_clean
run test_fails_when_go_scan_finds_reachable_vuln_and_still_runs_web_and_mobile_audits
run test_fails_when_web_audit_finds_vuln_and_still_runs_mobile_audit
run test_fails_when_mobile_audit_finds_vuln
run test_fails_when_all_three_scans_fail
run test_rejects_unknown_args_and_missing_files

if ((failures > 0)); then
    printf '%d check-vulns test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-vulns tests passed"

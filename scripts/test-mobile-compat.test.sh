#!/usr/bin/env bash
# Exercises scripts/test-mobile-compat.sh (ADR-0037 two-edge compatibility CI)
# against throwaway git repositories and stand-in go/npm binaries, plus verifies
# workflow tag guards in .github/workflows/publish-release.yml,
# .github/workflows/mobile-release.yml, and .github/workflows/release.yml.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/test-mobile-compat.sh"

lint() {
    bash -n "$script" "${BASH_SOURCE[0]}"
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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/test-mobile-compat-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_eq() {
    local got=$1 want=$2 msg=${3:-value mismatch}
    [[ $got == "$want" ]] || fail "$msg: expected '$want'; got '$got'"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

# Stand-in `go` and `npm` binaries that log invocations and write tiny markers
# into built binaries so tests prove WHICH git tag/worktree each binary or test
# suite came from without invoking the real toolchain.
make_fake_toolchain() {
    local bin=$1 log=$2
    mkdir -p "$bin"
    cat >"$bin/go" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
echo "go PWD=$PWD $*" >>"$FAKE_LOG"
if [[ ${1:-} == build ]]; then
    out=""
    pkg=""
    tags=""
    shift
    while (($# > 0)); do
        case "$1" in
            -o)
                out=$2
                shift 2
                ;;
            -tags)
                tags=$2
                shift 2
                ;;
            *)
                pkg=$1
                shift
                ;;
        esac
    done
    if [[ -n ${FAKE_GO_FAIL_PKG:-} && $pkg == "$FAKE_GO_FAIL_PKG" ]]; then
        echo "simulated go build failure for $pkg" >&2
        exit 1
    fi
    version="unknown"
    if [[ -f "$PWD/TAG_MARKER" ]]; then
        version=$(cat "$PWD/TAG_MARKER")
    fi
    mkdir -p "$(dirname -- "$out")"
    cat >"$out" <<BIN
#!/usr/bin/env bash
echo "built_from=$version pkg=$pkg${tags:+ tags=$tags}"
BIN
    chmod +x "$out"
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/go"

    cat >"$bin/npm" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
prefix=""
args=("$@")
i=0
while ((i < ${#args[@]})); do
    if [[ ${args[i]} == --prefix ]]; then
        prefix=${args[i + 1]}
        i=$((i + 2))
    else
        i=$((i + 1))
    fi
done
marker="none"
if [[ -n $prefix && -f "$prefix/../TAG_MARKER" ]]; then
    marker=$(cat "$prefix/../TAG_MARKER")
fi
outpost_info="unset"
if [[ -n ${OUTPOST_BIN:-} && -x ${OUTPOST_BIN:-} ]]; then
    outpost_info=$("$OUTPOST_BIN")
fi
fakemail_info="unset"
if [[ -n ${OUTPOST_FAKEMAIL_BIN:-} && -x ${OUTPOST_FAKEMAIL_BIN:-} ]]; then
    fakemail_info=$("$OUTPOST_FAKEMAIL_BIN")
fi
relay_info="unset"
if [[ -n ${OUTPOST_PUSH_RELAY_BIN:-} && -x ${OUTPOST_PUSH_RELAY_BIN:-} ]]; then
    relay_info=$("$OUTPOST_PUSH_RELAY_BIN")
fi
fakepush_info="unset"
if [[ -n ${OUTPOST_FAKEPUSH_BIN:-} && -x ${OUTPOST_FAKEPUSH_BIN:-} ]]; then
    fakepush_info=$("$OUTPOST_FAKEPUSH_BIN")
fi
fakes3_info="unset"
if [[ -n ${OUTPOST_FAKES3_BIN:-} && -x ${OUTPOST_FAKES3_BIN:-} ]]; then
    fakes3_info=$("$OUTPOST_FAKES3_BIN")
fi
printf 'npm args=[%s] suite_marker=%s OUTPOST_BIN=(%s) FAKEMAIL=(%s) RELAY=(%s) FAKEPUSH=(%s) FAKES3=(%s)\n' \
    "$*" "$marker" "$outpost_info" "$fakemail_info" "$relay_info" "$fakepush_info" "$fakes3_info" >>"$FAKE_LOG"

if [[ $* == *" ci"* || $* == *" install"* ]]; then
    mkdir -p "$prefix/node_modules"
    exit 0
fi
if [[ $* == *"run build"* ]]; then
    mkdir -p "$prefix/build"
    exit 0
fi
if [[ -n ${FAKE_NPM_EXIT:-} && $* == *"test:integration"* ]]; then
    echo "simulated integration test failure" >&2
    exit "$FAKE_NPM_EXIT"
fi
exit 0
EOF
    chmod +x "$bin/npm"
    : >"$log"
}

new_repo() {
    local dir=$1
    mkdir -p "$dir/mobile/src/auth" "$dir/cmd/outpost" "$dir/cmd/outpost-fakemail"
    cd "$dir"
    git init -q -b main
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgSign false
    cat >"$dir/mobile/src/auth/compatibility.ts" <<'EOF'
export const DEFAULT_MIN_REQUIRED_SERVER_VERSION = '1.0.4';
EOF
    printf '{"name":"outpost-mobile","scripts":{"test:integration":"echo ok"}}\n' >"$dir/mobile/package.json"
    printf '{"name":"outpost-mobile","lockfileVersion":3}\n' >"$dir/mobile/package-lock.json"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost/main.go"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost-fakemail/main.go"
}

commit_and_tag() {
    local repo=$1 marker=$2 tag=$3 epoch=$4 annotated=${5:-0}
    printf '%s\n' "$marker" >"$repo/TAG_MARKER"
    git -C "$repo" add -A
    GIT_AUTHOR_DATE="@${epoch} +0000" GIT_COMMITTER_DATE="@${epoch} +0000" \
        git -C "$repo" commit -q -m "release $marker"
    if [[ -n $tag ]]; then
        if ((annotated == 1)); then
            GIT_COMMITTER_DATE="@${epoch} +0000" \
                git -C "$repo" tag -a "$tag" -m "Release $tag"
        else
            git -C "$repo" tag "$tag"
        fi
    fi
}

run() {
    current=$1
    local status
    printf '... %s\n' "$current"
    set +e
    (
        set -e
        unset OUTPOST_BIN OUTPOST_FAKEMAIL_BIN OUTPOST_PUSH_RELAY_BIN OUTPOST_FAKEPUSH_BIN OUTPOST_FAKES3_BIN
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_app_edge_noop_before_v104_and_ignores_prereleases() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v0.1.0-alpha $((now - 86400 * 100))
v1.0.0 $((now - 86400 * 60))
v1.0.2 $((now - 86400 * 30))
v1.0.3-beta.4 $((now - 86400 * 10))
v1.0.4-rc.1 $((now - 86400 * 5))
v1.0.4-beta.1 $((now - 86400 * 2))
mobile-v1.0.4 $((now - 86400 * 1))
push-relay-v1.0.4 $((now - 86400 * 1))
EOF
    local out err
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "app edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "v1.0.4"
}

test_app_edge_selects_oldest_supported_semver_within_12m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    # Mix multi-digit patch semver (v1.0.10 vs v1.0.4) and prereleases.
    cat >"$t/tags.txt" <<EOF
v1.0.3 $((now - 86400 * 220))
v1.0.4-rc.1 $((now - 86400 * 190))
v1.0.4 $((now - 86400 * 180))
v1.0.10 $((now - 86400 * 100))
v1.1.0 $((now - 86400 * 10))
v1.2.0-rc.1 $((now - 86400 * 5))
EOF
    local out
    # All eligible tags are <365d old: pick oldest eligible (v1.0.4, proving numeric semver vs v1.0.10).
    out=$("$script" --edge app --resolve-only --min-server-version 1.0.4 --now "$now" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.4" "app edge should pick lowest stable semver >= v1.0.4 when all tags are within 12 months"

    # At now + 200d: v1.0.4 is 380d old (<= cutoff) while v1.0.10 is 300d old (> cutoff).
    # An Admin who last updated 350d ago is still running v1.0.4, so the edge is STILL v1.0.4!
    local later=$((now + 86400 * 200))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.4" "app edge must keep v1.0.4 while it was the newest release at the 12-month cutoff"

    # At now + 300d: both v1.0.4 (480d) and v1.0.10 (400d) are <= cutoff, while v1.1.0 is 310d old.
    # The release current at the 365-day cutoff is v1.0.10!
    local later2=$((now + 86400 * 300))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$later2" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.0.10" "app edge should advance to v1.0.10 once v1.0.10 was current at the 365-day cutoff"

    # If ALL eligible tags are older than 365 days, pick the newest release at/before cutoff (v1.1.0).
    local much_later=$((now + 86400 * 600))
    out=$("$script" --edge app --resolve-only --min-server-version v1.0.4 --now "$much_later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.1.0" "app edge should pick newest eligible tag when all tags predate the 365-day cutoff"
}

test_server_edge_noop_before_mobile_tag_and_ignores_prereleases() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v1.0.4 $((now - 86400 * 20))
push-relay-v1.0.0 $((now - 86400 * 10))
mobile-v0.0.0-dev.abc1234 $((now - 86400 * 5))
mobile-v1.0.0-rc.1 $((now - 86400 * 3))
mobile-v1.0.0-beta.2 $((now - 86400 * 1))
EOF
    local out err
    out=$("$script" --edge server --resolve-only --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "server edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "mobile-v"
}

test_server_edge_selects_oldest_supported_mobile_tag_within_6m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v1.0.4 $((now - 86400 * 150))
mobile-v1.0.0 $((now - 86400 * 220))
mobile-v1.2.0 $((now - 86400 * 190))
mobile-v1.10.0 $((now - 86400 * 20))
mobile-v1.1.0-rc.1 $((now - 86400 * 185))
EOF
    local out
    # At now (cutoff = now - 180d): mobile-v1.0.0 (220d) and mobile-v1.2.0 (190d) are <= cutoff,
    # while mobile-v1.10.0 is 20d old. Newest stable release at the 180-day cutoff is mobile-v1.2.0!
    out=$("$script" --edge server --resolve-only --now "$now" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "mobile-v1.2.0" "server edge should pick newest stable release current at the 180-day cutoff (mobile-v1.2.0)"

    # When all mobile-v* tags are older than 180 days, pick the highest semver (mobile-v1.10.0).
    local much_later=$((now + 86400 * 300))
    out=$("$script" --edge server --resolve-only --now "$much_later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "mobile-v1.10.0" "server edge should pick newest mobile-v* tag when all predate 6-month cutoff"
}

test_app_edge_executes_against_synthetic_repo_worktree_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Tag v1.0.4 (annotated) without push-relay/fakepush, then advance main with push-relay/fakepush.
    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    mkdir -p "$t/repo/cmd/outpost-push-relay" "$t/repo/cmd/outpost-fakepush" "$t/repo/cmd/outpost-fakes3"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-push-relay/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakepush/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakes3/main.go"
    commit_and_tag "$t/repo" "current-mobile-head" "v1.1.0" $((now - 86400 * 1)) 0

    # Pre-seed an unrelated OUTPOST_BIN to verify --edge app ignores it and builds v1.0.4.
    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" OUTPOST_BIN="/nonexistent/stale" \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "v1.0.4"

    local log
    log=$(cat "$t/log")
    # Current mobile suite runs against server binary built from v1.0.4 worktree,
    # while companion test fixtures are built from current repo HEAD to match the suite.
    assert_contains "$log" "suite_marker=current-mobile-head"
    assert_contains "$log" "OUTPOST_BIN=(built_from=server-v1.0.4 pkg=./cmd/outpost)"
    assert_contains "$log" "FAKEMAIL=(built_from=current-mobile-head pkg=./cmd/outpost-fakemail)"
    assert_contains "$log" "RELAY=(built_from=current-mobile-head pkg=./cmd/outpost-push-relay)"
    assert_contains "$log" "FAKEPUSH=(built_from=current-mobile-head pkg=./cmd/outpost-fakepush)"
    assert_contains "$log" "FAKES3=(built_from=current-mobile-head pkg=./cmd/outpost-fakes3)"

    # Verify temporary git worktree was cleaned up completely.
    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after app-edge run"
}

test_server_edge_executes_against_synthetic_repo_worktree_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Tag mobile-v1.0.0, then advance server HEAD with new companion binaries.
    commit_and_tag "$t/repo" "mobile-v1.0.0-suite" "mobile-v1.0.0" $((now - 86400 * 20)) 1
    mkdir -p "$t/repo/cmd/outpost-push-relay" "$t/repo/cmd/outpost-fakepush"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-push-relay/main.go"
    printf 'package main\nfunc main() {}\n' >"$t/repo/cmd/outpost-fakepush/main.go"
    commit_and_tag "$t/repo" "candidate-server-head" "mobile-v1.1.0" $((now - 86400 * 2)) 0

    # Provide an explicit candidate server binary (as release.yml does).
    cat >"$t/candidate-outpost" <<'EOF'
#!/usr/bin/env bash
echo "candidate-release-binary"
EOF
    chmod +x "$t/candidate-outpost"

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge server --repo-dir "$t/repo" --outpost-bin "$t/candidate-outpost" --now "$now" 2>&1)
    assert_contains "$out" "mobile-v1.0.0"

    local log
    log=$(cat "$t/log")
    # Oldest supported mobile tag's suite runs against the candidate server binary;
    # fixtures present at mobile-v1.0.0 come from that tag, missing ones fall back to candidate HEAD.
    assert_contains "$log" "suite_marker=mobile-v1.0.0-suite"
    assert_contains "$log" "OUTPOST_BIN=(candidate-release-binary)"
    assert_contains "$log" "FAKEMAIL=(built_from=mobile-v1.0.0-suite pkg=./cmd/outpost-fakemail)"
    assert_contains "$log" "RELAY=(built_from=candidate-server-head pkg=./cmd/outpost-push-relay)"
    assert_contains "$log" "FAKEPUSH=(built_from=candidate-server-head pkg=./cmd/outpost-fakepush)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after server-edge run"
}

test_server_edge_executes_when_all_mobile_tags_predate_window() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    # Single mobile-v1.0.0 tag 300 days old (>180d window) must still check out
    # and run cleanly without stdout log contamination in target_tag.
    commit_and_tag "$t/repo" "old-mobile-v1.0.0" "mobile-v1.0.0" $((now - 86400 * 300)) 1
    commit_and_tag "$t/repo" "candidate-server" "" $((now - 86400 * 1)) 0

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge server --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "mobile-v1.0.0"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=old-mobile-v1.0.0"
    assert_contains "$log" "OUTPOST_BIN=(built_from=candidate-server pkg=./cmd/outpost)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after pre-window fallback run"
}

test_cleans_up_worktree_even_when_integration_tests_fail() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 5)) 0
    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_NPM_EXIT=1 \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when integration tests fail; got: $out"
    assert_contains "$out" "simulated integration test failure"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed even on test failure"
}

test_reads_floor_from_compatibility_ts_and_validates_cli_args() {
    local t="$scratch/$current"
    new_repo "$t/repo"
    local now=1800000000

    # Bump floor in compatibility.ts to 1.2.0 and ensure v1.0.4 / v1.1.0 are skipped!
    cat >"$t/repo/mobile/src/auth/compatibility.ts" <<'EOF'
export const DEFAULT_MIN_REQUIRED_SERVER_VERSION = '1.2.0';
EOF
    commit_and_tag "$t/repo" "v1.0.4" "v1.0.4" $((now - 86400 * 20)) 0
    commit_and_tag "$t/repo" "v1.1.0" "v1.1.0" $((now - 86400 * 10)) 0
    local out
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>"$t/stderr")
    assert_eq "$out" "" "should no-op when tags are below compatibility.ts floor 1.2.0"
    assert_contains "$(cat "$t/stderr")" "v1.2.0"

    commit_and_tag "$t/repo" "v1.2.0" "v1.2.0" $((now - 86400 * 1)) 0
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>/dev/null)
    assert_eq "$out" "v1.2.0" "should select v1.2.0 once floor tag from compatibility.ts exists"

    local status=0
    "$script" --edge invalid >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --edge should exit 2"

    status=0
    "$script" --edge app --min-server-version v1.0.4-rc.1 >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "prerelease --min-server-version should exit 2"

    # If compatibility.ts exists but drops/renames DEFAULT_MIN_REQUIRED_SERVER_VERSION, fail loudly.
    printf 'export const RENAMED_FLOOR = "1.2.0";\n' >"$t/repo/mobile/src/auth/compatibility.ts"
    status=0
    out=$("$script" --edge app --repo-dir "$t/repo" --resolve-only --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when compatibility.ts lacks DEFAULT_MIN_REQUIRED_SERVER_VERSION"
    assert_contains "$out" "could not parse DEFAULT_MIN_REQUIRED_SERVER_VERSION"
}

test_server_edge_builds_candidate_from_repo_when_no_bin_given() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "mobile-v1.0.0-suite" "mobile-v1.0.0" $((now - 86400 * 10)) 0
    commit_and_tag "$t/repo" "candidate-server-built" "" $((now - 86400 * 1)) 0

    (
        cd "$t/repo/mobile"
        PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
            "$script" --edge server --now "$now" >/dev/null
    )

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=mobile-v1.0.0-suite"
    assert_contains "$log" "OUTPOST_BIN=(built_from=candidate-server-built pkg=./cmd/outpost)"
    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after subdirectory run"
}

add_fake_maestro_runner() {
    local repo=$1
    mkdir -p "$repo/scripts" "$repo/cmd/outpost-seed" "$repo/web"
    printf 'package main\nfunc main() {}\n' >"$repo/cmd/outpost-seed/main.go"
    printf '{"name":"outpost-web","scripts":{"build":"echo ok"}}\n' >"$repo/web/package.json"
    printf '{"name":"outpost-web","lockfileVersion":3}\n' >"$repo/web/package-lock.json"
    cat >"$repo/scripts/run-mobile-e2e.sh" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
outpost_info="unset"
seed_info="unset"
args=("$@")
i=0
while ((i < ${#args[@]})); do
    case "${args[i]}" in
        --outpost-bin)
            outpost_info=$("${args[i + 1]}")
            i=$((i + 2))
            ;;
        --seed-bin)
            seed_info=$("${args[i + 1]}")
            i=$((i + 2))
            ;;
        *)
            i=$((i + 1))
            ;;
    esac
done
printf 'maestro-runner args=[%s] OUTPOST=(%s) SEED=(%s)\n' "$*" "$outpost_info" "$seed_info" >>"$FAKE_LOG"
if [[ -n ${FAKE_MAESTRO_EXIT:-} ]]; then
    echo "simulated maestro compat-smoke failure" >&2
    exit "$FAKE_MAESTRO_EXIT"
fi
EOF
    chmod +x "$repo/scripts/run-mobile-e2e.sh"
}

test_app_edge_runs_maestro_compat_smoke_alongside_node_suite() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    add_fake_maestro_runner "$t/repo"
    local now=1800000000

    # No tag >= floor yet -> clean no-op even with --maestro-platform ios.
    commit_and_tag "$t/repo" "server-v1.0.3" "v1.0.3" $((now - 86400 * 20)) 0
    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app --maestro-platform ios --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "no-op"
    assert_eq "$(cat "$t/log")" "" "no-op must not invoke go, npm, or maestro runner"

    # Once v1.0.4 exists, run BOTH Node live-TLS integration AND Maestro compat-smoke.
    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    commit_and_tag "$t/repo" "current-mobile-head" "v1.1.0" $((now - 86400 * 1)) 0

    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app --maestro-platform ios --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "v1.0.4"
    assert_contains "$out" "compat-smoke"

    local log
    log=$(cat "$t/log")
    # Node integration suite ran against floor v1.0.4 server built with -tags webui.
    assert_contains "$log" "test:integration"
    assert_contains "$log" "suite_marker=current-mobile-head"
    assert_contains "$log" "OUTPOST_BIN=(built_from=server-v1.0.4 pkg=./cmd/outpost tags=webui)"
    # Maestro compat-smoke ran against the SAME floor v1.0.4 server + floor seed binary.
    assert_contains "$log" "maestro-runner args=["
    assert_contains "$log" "--platform ios"
    assert_contains "$log" "--include-tags compat-smoke"
    assert_contains "$log" "--test-suite-name mobile-compat-app-ios"
    assert_contains "$log" "OUTPOST=(built_from=server-v1.0.4 pkg=./cmd/outpost tags=webui)"
    assert_contains "$log" "SEED=(built_from=server-v1.0.4 pkg=./cmd/outpost-seed)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after app-edge maestro run"
}

test_app_edge_maestro_only_forwards_flags_validates_args_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    add_fake_maestro_runner "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "server-v1.0.4" "v1.0.4" $((now - 86400 * 10)) 1
    commit_and_tag "$t/repo" "current-mobile-head" "" $((now - 86400 * 1)) 0

    touch "$t/app-release.apk"

    PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$script" --edge app \
        --repo-dir "$t/repo" \
        --now "$now" \
        --maestro-platform android \
        --maestro-only \
        --maestro-app-path "$t/app-release.apk" \
        --maestro-skip-build \
        --maestro-device emulator-5554 \
        --maestro-artifacts-dir "$t/art" \
        --maestro-junit-out "$t/junit.xml" >/dev/null

    local log
    log=$(cat "$t/log")
    assert_not_contains "$log" "test:integration"
    assert_contains "$log" "maestro-runner args=["
    assert_contains "$log" "--platform android"
    assert_contains "$log" "--include-tags compat-smoke"
    assert_contains "$log" "--app-path $t/app-release.apk"
    assert_contains "$log" "--skip-build"
    assert_contains "$log" "--device emulator-5554"
    assert_contains "$log" "--artifacts-dir $t/art"
    assert_contains "$log" "--junit-out $t/junit.xml"

    # Failure in Maestro compat-smoke must propagate non-zero and still clean up worktree.
    local status=0 out=""
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_MAESTRO_EXIT=1 \
        "$script" --edge app --repo-dir "$t/repo" --now "$now" \
        --maestro-platform android --maestro-only 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when maestro compat-smoke fails"
    assert_contains "$out" "simulated maestro compat-smoke failure"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed even on maestro failure"

    # CLI validation for invalid maestro option combinations.
    status=0
    "$script" --edge server --maestro-platform ios >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--maestro-platform with --edge server must exit 2"

    status=0
    "$script" --edge app --maestro-platform web >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --maestro-platform must exit 2"

    status=0
    "$script" --edge app --maestro-only >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--maestro-only without --maestro-platform must exit 2"
}

test_publish_release_workflow_rejects_non_server_tags() {
    local wf="$root/.github/workflows/publish-release.yml"
    [[ -f $wf ]] || fail "missing $wf"

    # Confirm publish-release.yml only triggers on published releases and manual
    # dispatch, never on tag pushes.
    local on_block
    on_block=$(awk '
        /^on:/ { in_on=1; next }
        in_on && /^[^[:space:]#]/ { exit }
        in_on { print }
    ' "$wf")
    assert_contains "$on_block" "release:"
    assert_contains "$on_block" "workflow_dispatch:"
    assert_not_contains "$on_block" "push:"

    # Extract the real `Check the tag` bash script from publish-release.yml and
    # execute it directly so any drift in the workflow's tag guard fails here.
    local guard_script
    guard_script=$(awk '
        /^[[:space:]]*-[[:space:]]*name:[[:space:]]*Check the tag[[:space:]]*$/ { found=1; next }
        found && /^[[:space:]]*run:[[:space:]]*\|[[:space:]]*$/ { in_run=1; next }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { print ""; next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { exit }
            print substr($0, indent + 1)
        }
    ' "$wf")
    [[ -n $guard_script ]] || fail "could not extract 'Check the tag' script from $wf"

    local bad_tag out status
    for bad_tag in \
        "mobile-v1.0.0" \
        "mobile-v1.0.0-rc.1" \
        "mobile-v0.1.0" \
        "push-relay-v1.0.0" \
        "push-relay-v1.0.0-rc.1" \
        "v1.0" \
        ""; do
        status=0
        out=$(TAG="$bad_tag" bash -euo pipefail -c "$guard_script" 2>&1) || status=$?
        ((status != 0)) || fail "publish-release.yml tag guard unexpectedly accepted '$bad_tag'"
        assert_contains "$out" "is not a release tag"
    done

    local good_tag
    for good_tag in "v1.0.0" "v1.0.4" "v1.0.4-rc.1" "v2.10.3"; do
        status=0
        out=$(TAG="$good_tag" bash -euo pipefail -c "$guard_script" 2>&1) || status=$?
        ((status == 0)) || fail "publish-release.yml tag guard rejected valid server tag '$good_tag': $out"
    done
}

test_publish_release_keeps_prereleases_off_release_tag() {
    local wf="$root/.github/workflows/publish-release.yml"
    local promote_step
    promote_step=$(awk '
        /^      - name: Point release at the multi-arch manifest in GHCR$/ { in_step=1; print; next }
        in_step && (/^      - / || /^  [A-Za-z0-9_-]+:/) { exit }
        in_step { print }
    ' "$wf")
    assert_contains "$promote_step" "--target release"
    assert_contains "$promote_step" "if: \${{ !contains(env.TAG, '-') }}"

    # Prereleases still reach the ops dispatch, which must not be gated.
    local dispatch_block
    dispatch_block=$(extract_job_block "$wf" "dispatch")
    assert_contains "$dispatch_block" "needs: image"
    assert_not_contains "$dispatch_block" "contains(env.TAG"
}

extract_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

test_release_workflows_wire_two_edge_compatibility_gates() {
    local mobile_wf="$root/.github/workflows/mobile-release.yml"
    local server_wf="$root/.github/workflows/release.yml"
    [[ -f $mobile_wf ]] || fail "missing $mobile_wf"
    [[ -f $server_wf ]] || fail "missing $server_wf"

    local mobile_body server_body mobile_compat_job server_compat_job
    mobile_body=$(cat "$mobile_wf")
    server_body=$(cat "$server_wf")
    mobile_compat_job=$(extract_job_block "$mobile_wf" "mobile-compat")
    server_compat_job=$(extract_job_block "$server_wf" "mobile-compat")

    assert_contains "$mobile_body" 'tags: ["mobile-v*"]'
    assert_not_contains "$mobile_body" "gh release create"

    # Verify the mobile-compat job itself in mobile-release.yml fetches tags and invokes --edge app.
    assert_contains "$mobile_compat_job" "scripts/test-mobile-compat.sh --edge app"
    assert_contains "$mobile_compat_job" "fetch-depth: 0"
    assert_contains "$mobile_compat_job" "fetch-tags: true"
    assert_not_contains "$mobile_compat_job" "if: false"

    # Both signing jobs in mobile-release.yml must gate on mobile-compat and mobile-e2e.
    local release_ios_job release_android_job ios_native_job mobile_e2e_job
    release_ios_job=$(extract_job_block "$mobile_wf" "release-ios")
    release_android_job=$(extract_job_block "$mobile_wf" "release-android")
    ios_native_job=$(extract_job_block "$mobile_wf" "ios-native-checks")
    mobile_e2e_job=$(extract_job_block "$mobile_wf" "mobile-e2e")
    assert_contains "$mobile_e2e_job" "uses: ./.github/workflows/mobile-e2e.yml"
    assert_contains "$mobile_e2e_job" "contents: read"
    assert_contains "$mobile_e2e_job" "issues: write"
    assert_contains "$mobile_e2e_job" "actions: read"
    assert_contains "$mobile_e2e_job" "enable_flake_reporting: false"
    assert_contains "$ios_native_job" "runs-on: macos-26"
    assert_contains "$release_ios_job" "runs-on: macos-26"
    assert_contains "$release_ios_job" "mobile-compat"
    assert_contains "$release_ios_job" "mobile-e2e"
    assert_contains "$release_android_job" "mobile-compat"
    assert_contains "$release_android_job" "mobile-e2e"

    assert_contains "$server_body" 'tags: ["v*"]'

    # Verify the mobile-compat job itself in release.yml fetches tags and invokes --edge server.
    assert_contains "$server_compat_job" "scripts/test-mobile-compat.sh --edge server --outpost-bin"
    assert_contains "$server_compat_job" "fetch-depth: 0"
    assert_contains "$server_compat_job" "fetch-tags: true"
    assert_not_contains "$server_compat_job" "if: false"

    local server_release_job
    server_release_job=$(extract_job_block "$server_wf" "release")
    assert_contains "$server_release_job" "mobile-compat"
}

test_maestro_and_ci_workflows_wire_e2e_flakes_and_fakes3() {
    local e2e_wf="$root/.github/workflows/mobile-e2e.yml"
    local ci_wf="$root/.github/workflows/ci.yml"
    [[ -f $e2e_wf ]] || fail "missing $e2e_wf"
    [[ -f $ci_wf ]] || fail "missing $ci_wf"

    local e2e_body android_job ios_job flakes_job ci_mobile_job ci_native_job
    e2e_body=$(cat "$e2e_wf")
    android_job=$(extract_job_block "$e2e_wf" "maestro-android")
    ios_job=$(extract_job_block "$e2e_wf" "maestro-ios")
    flakes_job=$(extract_job_block "$e2e_wf" "report-flakes")
    ci_mobile_job=$(extract_job_block "$ci_wf" "mobile-checks")
    ci_native_job=$(extract_job_block "$ci_wf" "mobile-native-tests")

    # mobile-e2e.yml triggers: nightly schedule, PR label mobile-e2e, manual dispatch, and workflow_call.
    assert_contains "$e2e_body" "schedule:"
    assert_contains "$e2e_body" "pull_request:"
    assert_contains "$e2e_body" "workflow_dispatch:"
    assert_contains "$e2e_body" "workflow_call:"
    assert_contains "$e2e_body" "mobile-e2e"
    assert_contains "$e2e_body" "enable_flake_reporting:"
    # GitHub Actions preserves the caller's triggering event_name inside reusable workflows,
    # so mobile-e2e.yml must NEVER branch on github.event_name == 'workflow_call'.
    assert_not_contains "$e2e_body" "github.event_name == 'workflow_call'"
    assert_not_contains "$e2e_body" "github.event_name != 'workflow_call'"

    # Android KVM (ubuntu-latest) + iOS (macos-26, Xcode 26 / Swift 6.2+) jobs invoke scripts/run-mobile-e2e.sh,
    # check out inputs.ref directly, use shared scripts/write-maestro-flake-status.py,
    # and upload screenshots/logs on failure with 7-day retention.
    assert_contains "$android_job" "runs-on: ubuntu-latest"
    assert_contains "$android_job" "ref: \${{ inputs.ref }}"
    assert_contains "$android_job" "scripts/run-mobile-e2e.sh"
    assert_contains "$android_job" "scripts/write-maestro-flake-status.py"
    assert_contains "$android_job" "retention-days: 7"
    assert_contains "$android_job" "failure()"
    # reactivecircus/android-emulator-runner@v2 splits multiline `script` inputs
    # line-by-line and executes each line with `/usr/bin/sh -c`, so the workflow
    # must pass a single-line command rather than a YAML block scalar.
    assert_not_contains "$android_job" "script: |"
    assert_contains "$android_job" "script: bash -euo pipefail \"\${RUNNER_TEMP}/run-android-e2e.sh\""

    assert_contains "$ios_job" "runs-on: macos-26"
    assert_contains "$ios_job" "ref: \${{ inputs.ref }}"
    assert_contains "$ios_job" "scripts/run-mobile-e2e.sh"
    assert_contains "$ios_job" "scripts/write-maestro-flake-status.py"
    assert_contains "$ios_job" "retention-days: 7"
    assert_contains "$ios_job" "failure()"

    # Nightly report-flakes job runs scripts/report-flakes, enforces --dry-run off main,
    # and is gated by enable_flake_reporting so mobile-release.yml dispatch never runs it.
    assert_contains "$flakes_job" "enable_flake_reporting == true"
    assert_contains "$flakes_job" "scripts/report-flakes"
    assert_contains "$flakes_job" 'refs/heads/main'
    assert_contains "$flakes_job" "--dry-run"

    # Verify scripts/write-maestro-flake-status.py generates valid status.json + copies junit XML.
    local helper="$root/scripts/write-maestro-flake-status.py"
    [[ -f $helper ]] || fail "missing $helper"
    local tmp_art tmp_flake
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    printf '<testsuite name="mobile-e2e-android" tests="1" failures="0"/>\n' >"$tmp_art/maestro-junit.xml"
    printf 'gradle error line\n' >"$tmp_art/android-gradle.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome failure \
        --test-outcome skipped \
        --build-log android-gradle.log
    [[ -f $tmp_flake/maestro-junit.xml ]] || fail "expected copied maestro-junit.xml"
    [[ -f $tmp_flake/status.json ]] || fail "expected generated status.json"
    local status_body
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" '"suite": "mobile-e2e-android"'
    assert_contains "$status_body" '"platform": "android"'
    assert_contains "$status_body" '"status": "failure"'
    assert_contains "$status_body" 'Android APK build failed before Maestro ran'
    assert_contains "$status_body" 'gradle error line'
    rm -rf "$tmp_art" "$tmp_flake"

    # When the build succeeded and the test step failed, write-maestro-flake-status.py
    # must prefer e2e-runner.log and never attach the successful build log as failure output.
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    printf 'successful gradle build output\n' >"$tmp_art/android-gradle.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome success \
        --test-outcome failure \
        --build-log android-gradle.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_not_contains "$status_body" 'successful gradle build output'

    printf 'maestro runner failure line\n' >"$tmp_art/e2e-runner.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-android \
        --platform android \
        --job-status failure \
        --build-outcome success \
        --test-outcome failure \
        --build-log android-gradle.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" 'maestro runner failure line'
    assert_not_contains "$status_body" 'successful gradle build output'
    rm -rf "$tmp_art" "$tmp_flake"

    # When a build log has an `error:` more than 120 lines before EOF (e.g., xcodebuild
    # emitting hundreds of trailing `note:` lines), preserve the error lines in output.
    tmp_art=$(mktemp -d)
    tmp_flake=$(mktemp -d)
    {
        printf 'xcodebuild: error: Could not resolve package dependencies:\n'
        printf '  package apple is using Swift tools version 6.2.0\n'
        local idx
        for ((idx = 1; idx <= 150; idx++)); do
            printf 'note: Disabling previews %d\n' "$idx"
        done
        printf '** BUILD FAILED **\n'
    } >"$tmp_art/ios-xcodebuild.log"
    python3 -I "$helper" \
        --artifacts-dir "$tmp_art" \
        --flake-dir "$tmp_flake" \
        --suite mobile-e2e-ios \
        --platform ios \
        --job-status failure \
        --build-outcome failure \
        --test-outcome skipped \
        --build-log ios-xcodebuild.log
    status_body=$(cat "$tmp_flake/status.json")
    assert_contains "$status_body" 'Could not resolve package dependencies'
    assert_contains "$status_body" 'Swift tools version 6.2.0'
    assert_contains "$status_body" '** BUILD FAILED **'
    rm -rf "$tmp_art" "$tmp_flake"

    # ci.yml mobile-checks prebuilds outpost-fakes3 and exports OUTPOST_FAKES3_BIN,
    # and mobile-native-tests stays aligned on macos-26 with mobile-release.yml.
    assert_contains "$ci_mobile_job" "./cmd/outpost-fakes3"
    assert_contains "$ci_mobile_job" "OUTPOST_FAKES3_BIN:"
    assert_contains "$ci_native_job" "runs-on: macos-26"
}

lint
run test_app_edge_noop_before_v104_and_ignores_prereleases
run test_app_edge_selects_oldest_supported_semver_within_12m_window
run test_server_edge_noop_before_mobile_tag_and_ignores_prereleases
run test_server_edge_selects_oldest_supported_mobile_tag_within_6m_window
run test_app_edge_executes_against_synthetic_repo_worktree_and_cleans_up
run test_server_edge_executes_against_synthetic_repo_worktree_and_cleans_up
run test_server_edge_executes_when_all_mobile_tags_predate_window
run test_cleans_up_worktree_even_when_integration_tests_fail
run test_reads_floor_from_compatibility_ts_and_validates_cli_args
run test_server_edge_builds_candidate_from_repo_when_no_bin_given
run test_app_edge_runs_maestro_compat_smoke_alongside_node_suite
run test_app_edge_maestro_only_forwards_flags_validates_args_and_cleans_up
run test_publish_release_workflow_rejects_non_server_tags
run test_publish_release_keeps_prereleases_off_release_tag
run test_release_workflows_wire_two_edge_compatibility_gates
run test_maestro_and_ci_workflows_wire_e2e_flakes_and_fakes3

if ((failures > 0)); then
    printf '%d test-mobile-compat test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "test-mobile-compat tests passed"

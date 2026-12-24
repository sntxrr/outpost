#!/usr/bin/env bash
# Exercises Outpost Drive two-edge compatibility scripts (ADR-0039 / ADR-0037 / Ticket #1303):
#   - drive/tests/compat/select-floor-tag.sh
#   - drive/tests/compat/filter-tests.py
#   - drive/tests/compat/run-compat.sh
#   - .github/workflows/drive-compat.yml
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../../.." && pwd -P)
compat_dir="$root/drive/tests/compat"
select_script="$compat_dir/select-floor-tag.sh"
filter_script="$compat_dir/filter-tests.py"
probe_script="$compat_dir/probe-meta.py"
run_script="$compat_dir/run-compat.sh"
manifest_file="$compat_dir/capabilities-manifest.json"

scratch=$(mktemp -d "${TMPDIR:-/tmp}/drive-compat-test.XXXXXX")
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

new_repo() {
    local dir=$1
    mkdir -p "$dir/drive/crates/outpost-drive-core/src" \
        "$dir/drive/crates/outpost-drive-core/tests" \
        "$dir/cmd/outpost" \
        "$dir/cmd/outpost-fakes3" \
        "$dir/internal/httpapi"
    (
        cd "$dir"
        git init -q -b main
        git config user.email test@example.test
        git config user.name Test
        git config commit.gpgsign false
        git config tag.gpgSign false
    )
    cat >"$dir/drive/crates/outpost-drive-core/src/updates.rs" <<'EOF'
pub const MIN_DRIVE_SERVER_VERSION: &str = "1.1.0";
EOF
    printf '[workspace]\nmembers = ["crates/outpost-drive-core"]\n' >"$dir/drive/Cargo.toml"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost/main.go"
    printf 'package main\nfunc main() {}\n' >"$dir/cmd/outpost-fakes3/main.go"
    printf 'package httpapi\n// pre-drive server\n' >"$dir/internal/httpapi/meta.go"
}

mark_repo_drive_capable() {
    local dir=$1
    cat >"$dir/internal/httpapi/meta.go" <<'EOF'
package httpapi

const (
	driveCapability = "drive_oauth"
	driveProtoField = "drive_protocol_revision"
)
EOF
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
        unset OUTPOST_BIN OUTPOST_FAKES3_BIN
        "$current"
    )
    status=$?
    set -e
    if ((status != 0)); then
        printf 'FAIL %s\n' "$current" >&2
        failures=$((failures + 1))
    fi
}

test_drive_edge_noop_before_floor_and_ignores_prereleases() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v0.1.0-alpha $((now - 86400 * 100))
v1.0.0 $((now - 86400 * 60))
v1.0.4 $((now - 86400 * 30))
v1.0.5-beta.1 $((now - 86400 * 10))
v1.1.0-rc.1 $((now - 86400 * 5))
v1.1.0-beta.2 $((now - 86400 * 2))
v01.1.0 $((now - 86400 * 1))
mobile-v1.1.0 $((now - 86400 * 1))
drive-v1.1.0 $((now - 86400 * 1))
push-relay-v1.1.0 $((now - 86400 * 1))
EOF
    local out err
    out=$("$select_script" --edge drive --min-server-version v1.1.0 --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "drive edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "v1.1.0"
}

test_drive_edge_selects_oldest_supported_semver_within_12m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000
    cat >"$t/tags.txt" <<EOF
v1.0.4 $((now - 86400 * 220))
v1.1.0-rc.1 $((now - 86400 * 190))
v1.1.0 $((now - 86400 * 180))
v1.1.10 $((now - 86400 * 100))
v1.2.0 $((now - 86400 * 10))
v1.3.0-rc.1 $((now - 86400 * 5))
EOF
    local out
    # All eligible tags are <365d old: pick oldest eligible (v1.1.0, proving numeric semver vs v1.1.10).
    out=$("$select_script" --edge drive --min-server-version 1.1.0 --now "$now" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.1.0" "drive edge should pick lowest stable semver >= v1.1.0 when all tags are within 12 months"

    # At now + 200d: v1.1.0 is 380d old (<= cutoff) while v1.1.10 is 300d old (> cutoff).
    # An Admin who last updated 350d ago is still running v1.1.0, so floor stays v1.1.0.
    local later=$((now + 86400 * 200))
    out=$("$select_script" --edge drive --min-server-version v1.1.0 --now "$later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.1.0" "drive edge must keep v1.1.0 while it was the newest release at the 12-month cutoff"

    # At now + 300d: v1.1.0 (480d) and v1.1.10 (400d) are <= cutoff, v1.2.0 is 310d old.
    # Release current at 365d cutoff is v1.1.10.
    local later2=$((now + 86400 * 300))
    out=$("$select_script" --edge drive --min-server-version v1.1.0 --now "$later2" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.1.10" "drive edge should advance to v1.1.10 once v1.1.10 was current at the 365-day cutoff"

    # If ALL eligible tags predate the 365-day cutoff, pick newest eligible (v1.2.0).
    local much_later=$((now + 86400 * 600))
    out=$("$select_script" --edge drive --min-server-version v1.1.0 --now "$much_later" --tags-file "$t/tags.txt" 2>/dev/null)
    assert_eq "$out" "v1.2.0" "drive edge should pick newest eligible tag when all tags predate 365-day cutoff"
}

test_drive_edge_requires_drive_capabilities_in_git_tag_tree_and_reads_updates_rs() {
    local t="$scratch/$current"
    new_repo "$t/repo"
    local now=1800000000

    # Tag v1.0.5 WITH drive_oauth/drive_protocol_revision below floor v1.1.0 -> warns on stderr!
    local out
    mark_repo_drive_capable "$t/repo"
    commit_and_tag "$t/repo" "drive-capable-v1.0.5" "v1.0.5" $((now - 86400 * 25)) 1
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>"$t/stderr")
    assert_eq "$out" "" "v1.0.5 below floor v1.1.0 should still be excluded"
    assert_contains "$(cat "$t/stderr")" "WARNING:"
    assert_contains "$(cat "$t/stderr")" "v1.0.5"

    # Reset back to non-Drive and tag v1.1.0 WITHOUT drive_oauth / drive_protocol_revision -> must be skipped!
    printf 'package httpapi\n// pre-drive server\n' >"$t/repo/internal/httpapi/meta.go"
    commit_and_tag "$t/repo" "pre-drive-v1.1.0" "v1.1.0" $((now - 86400 * 20)) 1
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>"$t/stderr")
    assert_eq "$out" "" "drive edge must skip v1.1.0 when tag tree lacks drive_oauth/drive_protocol_revision"
    assert_contains "$(cat "$t/stderr")" "no-op"

    # Tag v1.1.1 WITH drive_oauth and drive_protocol_revision -> selected!
    mark_repo_drive_capable "$t/repo"
    commit_and_tag "$t/repo" "drive-capable-v1.1.1" "v1.1.1" $((now - 86400 * 10)) 1
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>/dev/null)
    assert_eq "$out" "v1.1.1" "drive edge must select first Drive-capable server tag v1.1.1"

    # Raise MIN_DRIVE_SERVER_VERSION in updates.rs to 1.2.0 -> v1.1.1 is skipped until v1.2.0 exists.
    printf 'pub const MIN_DRIVE_SERVER_VERSION: &str = "1.2.0";\n' \
        >"$t/repo/drive/crates/outpost-drive-core/src/updates.rs"
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>"$t/stderr")
    assert_eq "$out" "" "drive edge must respect MIN_DRIVE_SERVER_VERSION from updates.rs"

    commit_and_tag "$t/repo" "drive-capable-v1.2.0" "v1.2.0" $((now - 86400 * 1)) 0
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>/dev/null)
    assert_eq "$out" "v1.2.0" "drive edge should select v1.2.0 once floor tag exists"

    # If updates.rs drops/renames MIN_DRIVE_SERVER_VERSION, fail loudly.
    printf 'pub const RENAMED_MIN_VERSION: &str = "1.2.0";\n' \
        >"$t/repo/drive/crates/outpost-drive-core/src/updates.rs"
    local status=0
    out=$("$select_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when updates.rs lacks MIN_DRIVE_SERVER_VERSION"
    assert_contains "$out" "MIN_DRIVE_SERVER_VERSION"
}

test_server_edge_noop_and_selects_oldest_supported_drive_tag_within_6m_window() {
    local t="$scratch/$current"
    mkdir -p "$t"
    local now=1800000000

    # No final drive-v* tag yet -> clean no-op.
    cat >"$t/tags.txt" <<EOF
v1.1.0 $((now - 86400 * 30))
mobile-v1.0.0 $((now - 86400 * 20))
push-relay-v1.0.0 $((now - 86400 * 10))
drive-v0.1.0-rc.1 $((now - 86400 * 5))
drive-v0.1.0-beta.2 $((now - 86400 * 2))
drive-v01.0.0 $((now - 86400 * 1))
EOF
    local out err
    out=$("$select_script" --edge server --now "$now" --tags-file "$t/tags.txt" 2>"$t/stderr")
    err=$(cat "$t/stderr")
    assert_eq "$out" "" "server edge stdout should be empty on no-op"
    assert_contains "$err" "no-op"
    assert_contains "$err" "drive-v"

    # Multiple drive-v* tags spanning the 6-month (180-day) cutoff.
    cat >"$t/tags2.txt" <<EOF
v1.1.0 $((now - 86400 * 250))
drive-v0.1.0 $((now - 86400 * 220))
drive-v0.2.0 $((now - 86400 * 190))
drive-v0.10.0 $((now - 86400 * 20))
drive-v0.3.0-rc.1 $((now - 86400 * 185))
EOF
    # At now (cutoff = now - 180d): drive-v0.1.0 (220d) and drive-v0.2.0 (190d) are <= cutoff,
    # drive-v0.10.0 is 20d old -> newest stable release at 180d cutoff is drive-v0.2.0.
    out=$("$select_script" --edge server --now "$now" --tags-file "$t/tags2.txt" 2>/dev/null)
    assert_eq "$out" "drive-v0.2.0" "server edge should pick newest stable drive-v* at 180-day cutoff"

    # When all tags are within 180 days, pick oldest eligible (drive-v0.1.0).
    local earlier=$((now - 86400 * 100))
    out=$("$select_script" --edge server --now "$earlier" --tags-file "$t/tags2.txt" 2>/dev/null)
    assert_eq "$out" "drive-v0.1.0" "server edge should pick oldest drive-v* when all tags are within 180 days"

    # When all tags predate 180 days, pick highest semver (drive-v0.10.0, proving numeric semver).
    local much_later=$((now + 86400 * 300))
    out=$("$select_script" --edge server --now "$much_later" --tags-file "$t/tags2.txt" 2>/dev/null)
    assert_eq "$out" "drive-v0.10.0" "server edge should pick highest semver when all drive-v* tags predate 180-day cutoff"
}

test_select_floor_tag_cli_validation() {
    local status=0
    "$select_script" --edge invalid >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --edge should exit 2"

    status=0
    "$select_script" --edge drive --min-server-version v1.1.0-rc.1 >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "prerelease --min-server-version should exit 2"

    status=0
    "$select_script" --edge server --min-server-version v1.1.0 >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--min-server-version with --edge server should exit 2"

    status=0
    "$select_script" --edge drive --window-days -5 >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "negative --window-days should exit 2"

    # Missing --tags-file must fail loudly (exit non-zero), NEVER silently no-op.
    status=0
    local out
    out=$("$select_script" --edge drive --tags-file "$scratch/does-not-exist.txt" 2>&1) || status=$?
    ((status != 0)) || fail "missing --tags-file must fail loudly instead of no-op"
    assert_contains "$out" "tags file not found"
}

test_select_floor_tag_survives_branch_with_same_name_as_tag() {
    local t="$scratch/$current"
    new_repo "$t/repo"
    local now=1800000000
    commit_and_tag "$t/repo" "drive-v0.1.0" "drive-v0.1.0" $((now - 86400 * 10)) 1
    # Create a branch with the exact same name as the tag; refname:strip=2 must still match.
    git -C "$t/repo" branch "drive-v0.1.0"
    local out
    out=$("$select_script" --edge server --repo-dir "$t/repo" --now "$now" 2>/dev/null)
    assert_eq "$out" "drive-v0.1.0" "branch sharing tag name must not hide drive-v0.1.0 tag"
}

test_filter_runs_all_wave1_suites_when_all_capabilities_present() {
    local t="$scratch/$current"
    mkdir -p "$t"
    cat >"$t/meta.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "min_drive_protocol_revision": 1,
  "warn_drive_protocol_revision": 1,
  "capabilities": [
    "drive_content_sha256",
    "drive_device_attribution",
    "drive_mutation_preconditions",
    "drive_oauth",
    "drive_recursive_list",
    "external_lookups_preference"
  ]
}
EOF
    local plan
    plan=$(python3 -I "$filter_script" --meta "$t/meta.json" --manifest "$manifest_file" --drive-dir "$root/drive")
    local run_count skip_count run_tests
    run_count=$(printf '%s' "$plan" | jq -r '.run | length')
    skip_count=$(printf '%s' "$plan" | jq -r '.skip | length')
    run_tests=$(printf '%s' "$plan" | jq -r '[.run[].test] | join(",")')
    assert_eq "$run_count" "5" "all 5 Wave 1 suites must run when all capabilities are advertised"
    assert_eq "$skip_count" "0" "zero suites should be skipped when all capabilities are advertised"
    assert_contains "$run_tests" "live_auth"
    assert_contains "$run_tests" "live_sync"
    assert_contains "$run_tests" "live_content"
    assert_contains "$run_tests" "live_offline"
    assert_contains "$run_tests" "live_shares_updates"
}

test_filter_skips_newer_capability_tests_without_affecting_baseline_flows() {
    local t="$scratch/$current"
    mkdir -p "$t"
    cat >"$t/meta.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "min_drive_protocol_revision": 1,
  "warn_drive_protocol_revision": 1,
  "capabilities": [
    "drive_content_sha256",
    "drive_device_attribution",
    "drive_mutation_preconditions",
    "drive_oauth",
    "drive_recursive_list",
    "external_lookups_preference"
  ]
}
EOF
    cat >"$t/manifest.json" <<'EOF'
{
  "baseline_capabilities": [
    "drive_oauth",
    "drive_recursive_list",
    "drive_mutation_preconditions",
    "drive_device_attribution",
    "drive_content_sha256",
    "external_lookups_preference"
  ],
  "suites": [
    {
      "package": "outpost-drive-core",
      "test": "live_auth",
      "baseline": true,
      "required_capabilities": ["drive_oauth"],
      "needs_fakes3": false
    },
    {
      "package": "outpost-drive-core",
      "test": "live_sync",
      "baseline": true,
      "required_capabilities": ["drive_oauth", "drive_recursive_list"],
      "needs_fakes3": false
    },
    {
      "package": "outpost-drive-core",
      "test": "live_content",
      "baseline": true,
      "required_capabilities": ["drive_oauth", "drive_recursive_list", "drive_content_sha256"],
      "needs_fakes3": false
    },
    {
      "package": "outpost-drive-core",
      "test": "live_offline",
      "baseline": true,
      "required_capabilities": ["drive_oauth", "drive_recursive_list", "drive_mutation_preconditions", "drive_device_attribution"],
      "needs_fakes3": true
    },
    {
      "package": "outpost-drive-core",
      "test": "live_shares_updates",
      "baseline": true,
      "required_capabilities": ["drive_oauth", "external_lookups_preference"],
      "needs_fakes3": false
    },
    {
      "package": "outpost-drive-core",
      "test": "live_sync",
      "test_name": "live_delta_v2_cursors",
      "baseline": false,
      "required_capabilities": ["drive_oauth", "drive_delta_v2"],
      "needs_fakes3": false
    },
    {
      "package": "outpost-drive-core",
      "test": "live_future_comments",
      "baseline": false,
      "required_capabilities": ["drive_oauth", "drive_future_comments"],
      "needs_fakes3": false
    }
  ]
}
EOF
    local plan
    plan=$(python3 -I "$filter_script" --meta "$t/meta.json" --manifest "$t/manifest.json")
    assert_eq "$(printf '%s' "$plan" | jq -r '.run | length')" "5" "all 5 baseline suites must run"
    assert_eq "$(printf '%s' "$plan" | jq -r '.skip | length')" "2" "only the 2 newer capability entries should skip"
    local skipped_caps sync_excludes
    skipped_caps=$(printf '%s' "$plan" | jq -r '[.skip[].missing_capabilities[]] | sort | join(",")')
    assert_eq "$skipped_caps" "drive_delta_v2,drive_future_comments" \
        "skipped entries must list exact missing capabilities"
    sync_excludes=$(printf '%s' "$plan" | jq -r '.run[] | select(.test == "live_sync" and .test_name == null) | .exclude_tests | join(",")')
    assert_eq "$sync_excludes" "live_delta_v2_cursors" \
        "whole-file live_sync run must exclude separately declared test_name"

    # With --forbid-skips (server/current edge), any missing non-baseline capability must fail loudly.
    local forbid_out forbid_status=0
    forbid_out=$(python3 -I "$filter_script" --meta "$t/meta.json" --manifest "$t/manifest.json" --forbid-skips 2>&1) || forbid_status=$?
    ((forbid_status != 0)) || fail "--forbid-skips must reject capability skips"
    assert_contains "$forbid_out" "drive_delta_v2"
}

test_filter_fails_loudly_on_missing_baseline_capability_or_invalid_protocol() {
    local t="$scratch/$current"
    mkdir -p "$t"

    # Missing a Wave 1 baseline capability (drive_mutation_preconditions) must FAIL, never silently skip.
    cat >"$t/missing-baseline.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "capabilities": [
    "drive_content_sha256",
    "drive_device_attribution",
    "drive_oauth",
    "drive_recursive_list"
  ]
}
EOF
    local out status=0
    out=$(python3 -I "$filter_script" --meta "$t/missing-baseline.json" --manifest "$manifest_file" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when baseline capability drive_mutation_preconditions is missing"
    assert_contains "$out" "drive_mutation_preconditions"

    # drive_protocol_revision == 0 must fail loudly.
    cat >"$t/zero-proto.json" <<'EOF'
{
  "server_version": "1.0.4",
  "drive_protocol_revision": 0,
  "capabilities": ["drive_oauth", "drive_recursive_list", "drive_mutation_preconditions", "drive_device_attribution", "drive_content_sha256"]
}
EOF
    status=0
    out=$(python3 -I "$filter_script" --meta "$t/zero-proto.json" --manifest "$manifest_file" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when drive_protocol_revision is 0"
    assert_contains "$out" "drive_protocol_revision"

    # A non-baseline manifest that skips everything (0 suites executed) must fail loudly.
    cat >"$t/all-skipped-manifest.json" <<'EOF'
{
  "baseline_capabilities": ["drive_oauth"],
  "suites": [
    {
      "package": "outpost-drive-core",
      "test": "live_future_only",
      "baseline": false,
      "required_capabilities": ["drive_oauth", "drive_future_only"],
      "needs_fakes3": false
    }
  ]
}
EOF
    cat >"$t/minimal-meta.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "capabilities": ["drive_oauth"]
}
EOF
    status=0
    out=$(python3 -I "$filter_script" --meta "$t/minimal-meta.json" --manifest "$t/all-skipped-manifest.json" 2>&1) || status=$?
    ((status != 0)) || fail "expected failure when 0 suites would execute"
    assert_contains "$out" "zero"

    # Missing external_lookups_preference (a Wave 1 / v1.0.4 baseline capability) must fail loudly.
    cat >"$t/missing-ext-lookups.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "capabilities": [
    "drive_content_sha256",
    "drive_device_attribution",
    "drive_mutation_preconditions",
    "drive_oauth",
    "drive_recursive_list"
  ]
}
EOF
    status=0
    out=$(python3 -I "$filter_script" --meta "$t/missing-ext-lookups.json" --manifest "$manifest_file" 2>&1) || status=$?
    ((status != 0)) || fail "missing external_lookups_preference must fail loudly"
    assert_contains "$out" "external_lookups_preference"

    # Empty baseline_capabilities list must fail loudly.
    cat >"$t/empty-baseline.json" <<'EOF'
{
  "baseline_capabilities": [],
  "suites": [
    {"package": "outpost-drive-core", "test": "live_auth", "baseline": true, "required_capabilities": ["drive_oauth"]}
  ]
}
EOF
    status=0
    out=$(python3 -I "$filter_script" --meta "$t/minimal-meta.json" --manifest "$t/empty-baseline.json" 2>&1) || status=$?
    ((status != 0)) || fail "empty baseline_capabilities must fail loudly"
    assert_contains "$out" "non-empty"

    # --allow-missing-files must STILL fail loudly if a baseline test file is missing.
    mkdir -p "$t/partial-drive/crates/outpost-drive-core/tests"
    printf '// only auth\n' >"$t/partial-drive/crates/outpost-drive-core/tests/live_auth.rs"
    cat >"$t/full-meta.json" <<'EOF'
{
  "server_version": "1.1.0",
  "drive_protocol_revision": 1,
  "capabilities": [
    "drive_content_sha256",
    "drive_device_attribution",
    "drive_mutation_preconditions",
    "drive_oauth",
    "drive_recursive_list",
    "external_lookups_preference"
  ]
}
EOF
    status=0
    out=$(python3 -I "$filter_script" --meta "$t/full-meta.json" --manifest "$manifest_file" \
        --drive-dir "$t/partial-drive" --allow-missing-files 2>&1) || status=$?
    ((status != 0)) || fail "--allow-missing-files must never skip missing baseline files"
    assert_contains "$out" "live_sync"
}

test_capabilities_manifest_tracks_all_live_integration_tests() {
    [[ -f $manifest_file ]] || fail "missing $manifest_file"
    local f base listed
    listed=$(jq -r '[.suites[].test] | unique | join("\n")' "$manifest_file")
    for f in "$root"/drive/crates/outpost-drive-core/tests/live_*.rs; do
        [[ -f $f ]] || continue
        base=$(basename -- "$f" .rs)
        printf '%s\n' "$listed" | grep -Fxq "$base" ||
            fail "live integration test '$base' is missing from capabilities-manifest.json"
    done
}

test_probe_meta_handles_https_server_and_failures() {
    local t="$scratch/$current"
    mkdir -p "$t"

    # Fake outpost binary serving HTTPS /api/v1/meta using OUTPOST_TLS_CERT_FILE/KEY_FILE.
    cat >"$t/fake-outpost" <<'EOF'
#!/usr/bin/env python3
import http.server
import json
import os
import signal
import ssl
import sys

if len(sys.argv) < 2 or sys.argv[1] != "serve":
    sys.exit(2)

host, port_s = os.environ["OUTPOST_LISTEN_ADDR"].rsplit(":", 1)
cert = os.environ["OUTPOST_TLS_CERT_FILE"]
key = os.environ["OUTPOST_TLS_KEY_FILE"]

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/v1/meta":
            body = json.dumps({
                "server_version": "1.1.0-fake",
                "drive_protocol_revision": 1,
                "min_drive_protocol_revision": 1,
                "warn_drive_protocol_revision": 1,
                "capabilities": [
                    "drive_oauth",
                    "drive_recursive_list",
                    "drive_mutation_preconditions",
                    "drive_device_attribution",
                    "drive_content_sha256"
                ],
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, fmt, *args):
        pass

httpd = http.server.HTTPServer((host, int(port_s)), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile=cert, keyfile=key)
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)

def handle_term(signum, frame):
    sys.exit(0)

signal.signal(signal.SIGTERM, handle_term)
print(json.dumps({"msg": "listening with TLS", "addr": f"{host}:{httpd.server_port}"}), flush=True)
httpd.serve_forever()
EOF
    chmod +x "$t/fake-outpost"

    local out
    # Verify probe-meta ignores HTTPS_PROXY for loopback probes.
    out=$(HTTPS_PROXY="http://127.0.0.1:1" ALL_PROXY="http://127.0.0.1:1" \
        python3 -I "$probe_script" --outpost-bin "$t/fake-outpost")
    assert_eq "$(printf '%s' "$out" | jq -r '.server_version')" "1.1.0-fake" "probe-meta must return live /api/v1/meta JSON"
    assert_eq "$(printf '%s' "$out" | jq -r '.drive_protocol_revision')" "1" "probe-meta must return drive_protocol_revision"

    # Failing binary must exit non-zero cleanly.
    cat >"$t/broken-outpost" <<'EOF'
#!/usr/bin/env bash
echo "simulated startup crash" >&2
exit 1
EOF
    chmod +x "$t/broken-outpost"
    local status=0 err=""
    err=$(python3 -I "$probe_script" --outpost-bin "$t/broken-outpost" 2>&1) || status=$?
    ((status != 0)) || fail "expected probe-meta failure on crashing binary"
    assert_contains "$err" "simulated startup crash"
}

# Stand-in `go` and `cargo` binaries that log invocations and emit fake
# HTTPS-capable `outpost` / marker `outpost-fakes3` executables so tests prove
# WHICH git tag/worktree each binary and Cargo suite came from.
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
    shift
    while (($# > 0)); do
        case "$1" in
            -o)
                out=$2
                shift 2
                ;;
            *)
                pkg=$1
                shift
                ;;
        esac
    done
    version="unknown"
    if [[ -f "$PWD/TAG_MARKER" ]]; then
        version=$(cat "$PWD/TAG_MARKER")
    fi
    caps_json='["drive_oauth","drive_recursive_list","drive_mutation_preconditions","drive_device_attribution","drive_content_sha256","external_lookups_preference"]'
    if [[ -f "$PWD/FAKE_CAPS.json" ]]; then
        caps_json=$(cat "$PWD/FAKE_CAPS.json")
    fi
    mkdir -p "$(dirname -- "$out")"
    cat >"$out" <<BIN
#!/usr/bin/env python3
import http.server, json, os, signal, ssl, sys
if len(sys.argv) >= 2 and sys.argv[1] == "--which-marker":
    print("built_from=${version} pkg=${pkg}")
    sys.exit(0)
if len(sys.argv) < 2 or sys.argv[1] != "serve":
    print("built_from=${version} pkg=${pkg}")
    sys.exit(0)
host, port_s = os.environ["OUTPOST_LISTEN_ADDR"].rsplit(":", 1)
cert = os.environ["OUTPOST_TLS_CERT_FILE"]
key = os.environ["OUTPOST_TLS_KEY_FILE"]
caps = json.loads('''${caps_json}''')
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/api/v1/meta":
            body = json.dumps({
                "server_version": "${version}",
                "drive_protocol_revision": 1,
                "min_drive_protocol_revision": 1,
                "warn_drive_protocol_revision": 1,
                "capabilities": caps,
            }).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, fmt, *args):
        pass
httpd = http.server.HTTPServer((host, int(port_s)), H)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile=cert, keyfile=key)
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)
signal.signal(signal.SIGTERM, lambda s, f: sys.exit(0))
print(json.dumps({"msg": "listening with TLS", "addr": f"{host}:{httpd.server_port}"}), flush=True)
httpd.serve_forever()
BIN
    chmod +x "$out"
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/go"

    cat >"$bin/cargo" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
manifest=""
pkg=""
test_name=""
is_list=0
args=("$@")
i=0
while ((i < ${#args[@]})); do
    case "${args[i]}" in
        --manifest-path)
            manifest=${args[i + 1]}
            i=$((i + 2))
            ;;
        --package)
            pkg=${args[i + 1]}
            i=$((i + 2))
            ;;
        --test)
            test_name=${args[i + 1]}
            i=$((i + 2))
            ;;
        --list)
            is_list=1
            i=$((i + 1))
            ;;
        *)
            i=$((i + 1))
            ;;
    esac
done
if ((is_list == 1)); then
    if [[ -n ${FAKE_CARGO_LIST_EMPTY:-} ]]; then
        echo "0 tests, 0 benchmarks"
        exit 0
    fi
    printf '%s_case: test\n\n1 test, 0 benchmarks\n' "${test_name:-fake}"
    exit 0
fi
suite_marker="none"
if [[ -n $manifest ]]; then
    repo_candidate=$(cd -- "$(dirname -- "$manifest")/.." && pwd -P)
    if [[ -f "$repo_candidate/TAG_MARKER" ]]; then
        suite_marker=$(cat "$repo_candidate/TAG_MARKER")
    fi
fi
outpost_info="unset"
if [[ -n ${OUTPOST_BIN:-} && -x ${OUTPOST_BIN:-} ]]; then
    outpost_info=$("$OUTPOST_BIN" --which-marker)
fi
fakes3_info="unset"
if [[ -n ${OUTPOST_FAKES3_BIN:-} && -x ${OUTPOST_FAKES3_BIN:-} ]]; then
    fakes3_info=$("$OUTPOST_FAKES3_BIN" --which-marker)
fi
printf 'cargo cwd=%s args=[%s] suite_marker=%s pkg=%s test=%s OUTPOST_BIN=(%s) FAKES3=(%s) CAPS=(%s) PROTO=(%s)\n' \
    "$PWD" "$*" "$suite_marker" "$pkg" "$test_name" "$outpost_info" "$fakes3_info" \
    "${OUTPOST_DRIVE_COMPAT_SERVER_CAPABILITIES:-}" "${OUTPOST_DRIVE_COMPAT_PROTOCOL_REVISION:-}" >>"$FAKE_LOG"
if [[ -n ${FAKE_CARGO_EXIT:-} ]]; then
    echo "simulated cargo integration test failure" >&2
    exit "$FAKE_CARGO_EXIT"
fi
exit 0
EOF
    chmod +x "$bin/cargo"
    : >"$log"
}

seed_drive_test_files() {
    local dir=$1
    local t
    for t in live_auth live_sync live_content live_offline live_shares_updates; do
        printf '// stub %s\n' "$t" >"$dir/drive/crates/outpost-drive-core/tests/${t}.rs"
    done
    mkdir -p "$dir/drive/tests/compat"
    cp "$manifest_file" "$dir/drive/tests/compat/capabilities-manifest.json"
}

test_run_compat_drive_edge_noop_before_floor_tag() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "pre-drive-v1.0.4" "v1.0.4" $((now - 86400 * 30)) 1
    commit_and_tag "$t/repo" "non-drive-v1.1.0" "v1.1.0" $((now - 86400 * 10)) 1

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$run_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "no-op"
    assert_eq "$(cat "$t/log")" "" "no-op must not invoke go or cargo"
}

test_run_compat_drive_edge_builds_floor_server_filters_capabilities_and_cleans_up() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    mark_repo_drive_capable "$t/repo"
    local now=1800000000

    # Floor server v1.1.0 advertises all Wave 1 baseline capabilities (not drive_future_cap or drive_delta_v2).
    printf '["drive_oauth","drive_recursive_list","drive_mutation_preconditions","drive_device_attribution","drive_content_sha256","external_lookups_preference"]\n' \
        >"$t/repo/FAKE_CAPS.json"
    commit_and_tag "$t/repo" "server-v1.1.0" "v1.1.0" $((now - 86400 * 10)) 1

    # Advance current checkout with BOTH a separate newer file AND a named test inside live_sync.
    printf '// stub future\n' >"$t/repo/drive/crates/outpost-drive-core/tests/live_future_cap.rs"
    jq '.suites += [
      {
        "package": "outpost-drive-core",
        "test": "live_sync",
        "test_name": "live_delta_v2_cursors",
        "baseline": false,
        "required_capabilities": ["drive_oauth", "drive_delta_v2"],
        "needs_fakes3": false
      },
      {
        "package": "outpost-drive-core",
        "test": "live_future_cap",
        "baseline": false,
        "required_capabilities": ["drive_oauth", "drive_future_cap"],
        "needs_fakes3": false
      }
    ]' "$manifest_file" >"$t/repo/drive/tests/compat/capabilities-manifest.json"
    commit_and_tag "$t/repo" "current-drive-head" "v1.2.0" $((now - 86400 * 1)) 0

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" OUTPOST_BIN="/nonexistent/stale" \
        "$run_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "v1.1.0"
    assert_contains "$out" "SKIP outpost-drive-core::live_sync::live_delta_v2_cursors"
    assert_contains "$out" "drive_delta_v2"
    assert_contains "$out" "SKIP outpost-drive-core::live_future_cap"
    assert_contains "$out" "drive_future_cap"
    assert_contains "$out" "executed=5 skipped=2"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "cwd=$t/repo/drive "
    assert_contains "$log" "suite_marker=current-drive-head pkg=outpost-drive-core test=live_auth OUTPOST_BIN=(built_from=server-v1.1.0 pkg=./cmd/outpost)"
    # Whole-file live_sync run MUST pass --include-ignored --exact --skip live_delta_v2_cursors!
    assert_contains "$log" "--test live_sync -- --include-ignored --exact --skip live_delta_v2_cursors --nocapture"
    assert_contains "$log" "suite_marker=current-drive-head pkg=outpost-drive-core test=live_content OUTPOST_BIN=(built_from=server-v1.1.0 pkg=./cmd/outpost)"
    assert_contains "$log" "suite_marker=current-drive-head pkg=outpost-drive-core test=live_offline OUTPOST_BIN=(built_from=server-v1.1.0 pkg=./cmd/outpost) FAKES3=(built_from=current-drive-head pkg=./cmd/outpost-fakes3)"
    assert_contains "$log" "suite_marker=current-drive-head pkg=outpost-drive-core test=live_shares_updates OUTPOST_BIN=(built_from=server-v1.1.0 pkg=./cmd/outpost)"
    assert_not_contains "$log" "test=live_future_cap"
    # Verify named test itself was NOT invoked separately.
    assert_not_contains "$log" "--exact live_delta_v2_cursors"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after drive-edge run"
}

test_run_compat_fails_loudly_when_suite_matches_zero_tests() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    mark_repo_drive_capable "$t/repo"
    commit_and_tag "$t/repo" "current-zero" "" 1800000000 0

    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_CARGO_LIST_EMPTY=1 \
        "$run_script" --edge current --repo-dir "$t/repo" 2>&1) || status=$?
    ((status != 0)) || fail "run-compat must fail loudly when cargo --list matches 0 tests"
    assert_contains "$out" "matched 0 tests"
}

test_run_compat_server_edge_runs_oldest_drive_tag_against_candidate_server() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    mark_repo_drive_capable "$t/repo"
    local now=1800000000

    printf '["drive_oauth","drive_recursive_list","drive_mutation_preconditions","drive_device_attribution","drive_content_sha256","external_lookups_preference"]\n' \
        >"$t/repo/FAKE_CAPS.json"
    commit_and_tag "$t/repo" "drive-v0.1.0-suite" "drive-v0.1.0" $((now - 86400 * 20)) 1
    commit_and_tag "$t/repo" "candidate-server-head" "drive-v0.2.0" $((now - 86400 * 1)) 0

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$run_script" --edge server --repo-dir "$t/repo" --now "$now" 2>&1)
    assert_contains "$out" "drive-v0.1.0"
    assert_contains "$out" "executed=5 skipped=0"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=drive-v0.1.0-suite pkg=outpost-drive-core test=live_auth OUTPOST_BIN=(built_from=candidate-server-head pkg=./cmd/outpost)"
    assert_contains "$log" "suite_marker=drive-v0.1.0-suite pkg=outpost-drive-core test=live_offline OUTPOST_BIN=(built_from=candidate-server-head pkg=./cmd/outpost) FAKES3=(built_from=drive-v0.1.0-suite pkg=./cmd/outpost-fakes3)"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed after server-edge run"
}

test_run_compat_cleans_up_worktree_on_test_failure() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    mark_repo_drive_capable "$t/repo"
    local now=1800000000

    commit_and_tag "$t/repo" "server-v1.1.0" "v1.1.0" $((now - 86400 * 5)) 1
    local out status=0
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" FAKE_CARGO_EXIT=1 \
        "$run_script" --edge drive --repo-dir "$t/repo" --now "$now" 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when cargo tests fail"
    assert_contains "$out" "simulated cargo integration test failure"

    local wt_count
    wt_count=$(git -C "$t/repo" worktree list --porcelain | grep -c '^worktree ')
    assert_eq "$wt_count" "1" "temp git worktree must be removed even on test failure"
}

test_run_compat_current_edge_and_cli_validation() {
    local t="$scratch/$current"
    make_fake_toolchain "$t/bin" "$t/log"
    new_repo "$t/repo"
    seed_drive_test_files "$t/repo"
    mark_repo_drive_capable "$t/repo"
    printf '["drive_oauth","drive_recursive_list","drive_mutation_preconditions","drive_device_attribution","drive_content_sha256","external_lookups_preference"]\n' \
        >"$t/repo/FAKE_CAPS.json"
    commit_and_tag "$t/repo" "current-self-test" "" 1800000000 0

    local out
    out=$(PATH="$t/bin:$PATH" FAKE_LOG="$t/log" \
        "$run_script" --edge current --repo-dir "$t/repo" 2>&1)
    assert_contains "$out" "executed=5 skipped=0"

    local log
    log=$(cat "$t/log")
    assert_contains "$log" "suite_marker=current-self-test pkg=outpost-drive-core test=live_offline OUTPOST_BIN=(built_from=current-self-test pkg=./cmd/outpost) FAKES3=(built_from=current-self-test pkg=./cmd/outpost-fakes3)"

    local status=0
    "$run_script" --edge invalid >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "invalid --edge must exit 2"

    status=0
    "$run_script" --edge drive --outpost-bin /bin/true >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--outpost-bin with --edge drive must exit 2"

    status=0
    "$run_script" --edge current --resolve-only >/dev/null 2>&1 || status=$?
    assert_eq "$status" "2" "--resolve-only with --edge current must exit 2"
}

extract_job_block() {
    local wf=$1 job=$2
    awk -v job="$job" '
        $0 ~ "^  " job ":[[:space:]]*$" { in_job=1; print; next }
        in_job && /^  [A-Za-z0-9_-]+:[[:space:]]*$/ { exit }
        in_job { print }
    ' "$wf"
}

test_drive_compat_workflow_guards_pinning_and_security() {
    local wf="$root/.github/workflows/drive-compat.yml"
    [[ -f $wf ]] || fail "missing $wf"

    local body unit_job drive_job server_job current_job
    body=$(cat "$wf")
    unit_job=$(extract_job_block "$wf" "compat-unit-tests")
    drive_job=$(extract_job_block "$wf" "drive-edge")
    server_job=$(extract_job_block "$wf" "server-edge")
    current_job=$(extract_job_block "$wf" "current-self-test")

    # Triggers, concurrency isolation per edge/ref, and reusable workflow hygiene.
    assert_contains "$body" "schedule:"
    assert_contains "$body" "pull_request:"
    assert_contains "$body" "workflow_dispatch:"
    assert_contains "$body" "workflow_call:"
    assert_contains "$body" "contents: read"
    assert_contains "$body" "inputs.edge || 'all'"
    assert_contains "$body" "inputs.ref || github.ref"
    assert_not_contains "$body" "contents: write"
    assert_not_contains "$body" "github.event_name == 'workflow_call'"
    assert_not_contains "$body" "github.event_name != 'workflow_call'"

    # compat-unit-tests validates edge input and fetches tags.
    assert_contains "$unit_job" "Validate edge input"
    assert_contains "$unit_job" "fetch-tags: true"

    # Every `uses:` action must be pinned to a full 40-hex commit SHA.
    local uses_line ref
    while IFS= read -r uses_line; do
        ref=$(printf '%s' "$uses_line" | sed -E 's/^[[:space:]-]*uses:[[:space:]]*//; s/[[:space:]]*#.*$//')
        [[ $ref =~ ^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+@[0-9a-f]{40}$ ]] ||
            fail "unpinned action in drive-compat.yml: '$ref' (must pin to 40-char commit SHA)"
    done < <(grep -E '^[[:space:]-]*uses:[[:space:]]*' "$wf")

    # Verify both edges fetch full history + tags, disable credential persistence,
    # resolve floor tags first, and invoke drive/tests/compat/run-compat.sh.
    assert_contains "$drive_job" "persist-credentials: false"
    assert_contains "$drive_job" "fetch-depth: 0"
    assert_contains "$drive_job" "fetch-tags: true"
    assert_contains "$drive_job" "drive/tests/compat/select-floor-tag.sh"
    assert_contains "$drive_job" "drive/tests/compat/run-compat.sh"
    assert_contains "$drive_job" "--edge drive"

    assert_contains "$server_job" "persist-credentials: false"
    assert_contains "$server_job" "fetch-depth: 0"
    assert_contains "$server_job" "fetch-tags: true"
    assert_contains "$server_job" "drive/tests/compat/select-floor-tag.sh"
    assert_contains "$server_job" "drive/tests/compat/run-compat.sh"
    assert_contains "$server_job" "--edge server"

    # current-self-test must run automatically on PRs and nightly schedule as well as edge=current.
    assert_contains "$current_job" "inputs.edge == 'current'"
    assert_contains "$current_job" "github.event_name == 'pull_request'"
    assert_contains "$current_job" "github.event_name == 'schedule'"
    assert_contains "$current_job" "drive/tests/compat/run-compat.sh --edge current"

    # Guard against GitHub Actions script injection across BOTH single-line and multi-line run: blocks.
    local bad_interp
    bad_interp=$(awk '
        /^[[:space:]]*run:[[:space:]]*[|>][+-]?[[:space:]]*$/ { in_run=1; indent=0; next }
        /^[[:space:]]*run:[[:space:]]*/ {
            if ($0 ~ /\$\{\{[[:space:]]*(inputs\.|github\.event\.|github\.head_ref)/) { print NR ":" $0 }
            next
        }
        in_run {
            if ($0 ~ /^[[:space:]]*$/) { next }
            match($0, /^[[:space:]]*/)
            if (indent == 0) { indent = RLENGTH }
            if (RLENGTH < indent) { in_run=0; next }
            if ($0 ~ /\$\{\{[[:space:]]*(inputs\.|github\.event\.|github\.head_ref)/) { print NR ":" $0 }
        }
    ' "$wf")
    assert_eq "$bad_interp" "" "must pass inputs/event fields via env:, never interpolate directly in run:"

    # Verify drive/ci/11-compat.sh exists and is executable.
    local ci_script="$root/drive/ci/11-compat.sh"
    [[ -x $ci_script ]] || fail "missing executable $ci_script"
}

run test_drive_edge_noop_before_floor_and_ignores_prereleases
run test_drive_edge_selects_oldest_supported_semver_within_12m_window
run test_drive_edge_requires_drive_capabilities_in_git_tag_tree_and_reads_updates_rs
run test_server_edge_noop_and_selects_oldest_supported_drive_tag_within_6m_window
run test_select_floor_tag_cli_validation
run test_select_floor_tag_survives_branch_with_same_name_as_tag
run test_filter_runs_all_wave1_suites_when_all_capabilities_present
run test_filter_skips_newer_capability_tests_without_affecting_baseline_flows
run test_filter_fails_loudly_on_missing_baseline_capability_or_invalid_protocol
run test_capabilities_manifest_tracks_all_live_integration_tests
run test_probe_meta_handles_https_server_and_failures
run test_run_compat_drive_edge_noop_before_floor_tag
run test_run_compat_drive_edge_builds_floor_server_filters_capabilities_and_cleans_up
run test_run_compat_fails_loudly_when_suite_matches_zero_tests
run test_run_compat_server_edge_runs_oldest_drive_tag_against_candidate_server
run test_run_compat_cleans_up_worktree_on_test_failure
run test_run_compat_current_edge_and_cli_validation
run test_drive_compat_workflow_guards_pinning_and_security

if ((failures > 0)); then
    printf '%d drive-compat test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "drive-compat tests passed"

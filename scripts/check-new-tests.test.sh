#!/usr/bin/env bash
# Exercises scripts/check-new-tests against temporary repositories where a
# branch adds or changes Go tests and Chromium scenarios. Run with
# `make test-check-new-tests`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/check-new-tests"
under_load="$root/scripts/under-load"

lint() {
    if ! shellcheck --version >/dev/null 2>&1; then
        if [[ -n ${CI:-} ]]; then
            echo "shellcheck is required in CI" >&2
            exit 1
        fi
        echo "shellcheck not found; skipping lint (CI runs it)" >&2
        return
    fi
    shellcheck "$script" "$under_load" "${BASH_SOURCE[0]}"
}

scratch=$(mktemp -d "${TMPDIR:-/tmp}/check-new-tests-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    return 1
}

assert_eq() {
    [[ $1 == "$2" ]] || fail "expected '$2', got '$1'"
}

assert_contains() {
    [[ $1 == *"$2"* ]] || fail "expected output to contain '$2'; got: $1"
}

# Edits a file in place with a sed script. GNU and BSD sed disagree about
# `sed -i`, so write a copy and move it over the original instead.
edit() {
    sed "$1" "$2" >"$2.edit"
    mv -- "$2.edit" "$2"
}

commit() {
    git add -A
    git commit -q -m "$1"
}

# A Go module whose main holds pkg/a_test.go with a helper, TestMain and
# three tests, with `branch` checked out from there.
new_repo() {
    t="$scratch/$current"
    mkdir -p "$t/pkg" "$t/web/e2e"
    cd "$t"
    git init -q -b main
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    printf 'module example.test/m\n\ngo 1.22\n' >go.mod
    printf 'package pkg\n\nfunc Double(n int) int { return 2 * n }\n' >pkg/pkg.go
    cat >pkg/a_test.go <<'EOF'
package pkg

import (
	"os"
	"testing"
)

func helper() int { return 1 }

func TestMain(m *testing.M) {
	os.Exit(m.Run())
}

func TestOne(t *testing.T) {
	if Double(1) != 2 {
		t.Fatal("one")
	}
}

func TestTwo(t *testing.T) {
	if Double(2) != 4 {
		t.Fatal("two")
	}
	if helper() != 1 {
		t.Fatal("helper")
	}
}

func TestThree(t *testing.T) {
	if Double(3) != 6 {
		t.Fatal("three")
	}
}
EOF
    echo "test('smoke', () => {});" >web/e2e/smoke.e2e.ts
    commit base
    git checkout -q -b branch
}

pids=()
names=()

run() {
    local name=$1
    names+=("$name")
    (
        set -e
        current=$name
        "$name"
    ) >"$scratch/$name.log" 2>&1 &
    pids+=($!)
}

wait_all() {
    local i status
    for i in "${!pids[@]}"; do
        status=0
        wait "${pids[$i]}" || status=$?
        if ((status != 0)); then
            printf 'FAIL %s\n' "${names[$i]}" >&2
            cat "$scratch/${names[$i]}.log" >&2
            failures=$((failures + 1))
        fi
    done
}

test_nothing_changed() {
    new_repo
    echo "# notes" >README.md
    commit docs
    out=$("$script" main)
    assert_contains "$out" "no Go tests or Chromium scenarios changed since main"
    assert_eq "$("$script" --list main)" "$out"
}

test_lists_only_changed_test() {
    new_repo
    edit 's/t.Fatal("two")/t.Fatalf("two: %d", Double(2))/' pkg/a_test.go
    commit change
    assert_eq "$("$script" --list main)" "go ./pkg TestTwo"
}

test_includes_uncommitted_and_untracked() {
    new_repo
    edit 's/t.Fatal("one")/t.Fatal("first")/' pkg/a_test.go
    mkdir -p other
    printf 'package other\n\nimport "testing"\n\nfunc TestNew(t *testing.T) {}\n\nfunc Test_under(t *testing.T) {}\n\nfunc Testlower(t *testing.T) {}\n' >other/new_test.go
    assert_eq "$("$script" --list main)" "go ./other TestNew Test_under
go ./pkg TestOne"
}

test_deletion_inside_and_whole_test() {
    new_repo
    # Drops the helper check from TestTwo and all of TestThree.
    # BSD sed has no \t escape, so the closing brace pattern gets a real tab.
    edit '/if helper() != 1 {/,/^'$'\t''}$/d; /^func TestThree/,/^}$/d' pkg/a_test.go
    commit delete
    assert_eq "$("$script" --list main)" "go ./pkg TestTwo"
}

test_ignores_helpers_testmain_and_testdata() {
    new_repo
    edit 's/return 1 }/return 1 + 0 }/; s/os.Exit(m.Run())/os.Exit(m.Run() + 0)/' pkg/a_test.go
    mkdir -p pkg/testdata
    printf 'package x\n\nimport "testing"\n\nfunc TestFixture(t *testing.T) {}\n' >pkg/testdata/x_test.go
    commit helpers
    out=$("$script" --list main)
    assert_contains "$out" "no Go tests or Chromium scenarios changed"
}

test_lists_changed_e2e() {
    new_repo
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    echo "export const x = 1;" >web/e2e/helper.ts
    commit e2e
    assert_eq "$("$script" --list main)" "e2e web/e2e/smoke.e2e.ts"
}

test_uses_merge_base() {
    new_repo
    git checkout -q main
    edit 's/t.Fatal("three")/t.Fatal("3")/' pkg/a_test.go
    commit main-moves
    git checkout -q branch
    edit 's/t.Fatal("one")/t.Fatal("1")/' pkg/a_test.go
    commit branch-change
    assert_eq "$("$script" --list main)" "go ./pkg TestOne"
}

test_catches_state_leaking_test() {
    new_repo
    # Passes once in a fresh process, fails as soon as it runs a second time.
    cat >pkg/state_test.go <<'EOF2'
package pkg

import "testing"

var calls int

func TestAssumesFreshState(t *testing.T) {
	calls++
	if calls != 1 {
		t.Fatalf("calls = %d, want 1", calls)
	}
}
EOF2
    commit state
    if out=$("$script" main 2>&1); then
        fail "expected a state-leaking test to fail; got: $out"
    fi
    assert_contains "$out" "FAIL  ./pkg  TestAssumesFreshState"
    assert_contains "$out" "failed: TestAssumesFreshState"
    assert_contains "$out" "reproduce: go test -race -count=5 -shuffle="
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
    if [[ $out =~ -shuffle=([0-9]+) ]]; then :; else fail "expected a numeric shuffle seed; got: $out"; fi
}

test_passes_stable_test() {
    new_repo
    edit 's/t.Fatal("two")/t.Fatal("2")/' pkg/a_test.go
    commit stable
    out=$("$script" main 2>&1)
    assert_contains "$out" "PASS  ./pkg  TestTwo  (and under load: 4 copies, GOMAXPROCS=2, every core busy)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"
}

test_catches_test_that_fails_under_load() {
    new_repo
    # Passes in the first run and fails in the loaded one, which is the only
    # run that holds each copy to two cores.
    cat >pkg/load_test.go <<'EOF2'
package pkg

import (
	"runtime"
	"testing"
)

func TestNeedsIdleMachine(t *testing.T) {
	if runtime.GOMAXPROCS(0) == 2 {
		t.Fatal("too slow on a busy machine")
	}
}

func TestFineAnywhere(t *testing.T) {}
EOF2
    commit load
    if out=$(GOMAXPROCS=3 "$script" main 2>&1); then
        fail "expected a test that fails under load to fail the check; got: $out"
    fi
    assert_contains "$out" "FAIL  ./pkg  TestFineAnywhere TestNeedsIdleMachine  (under load; passed on an idle machine)"
    assert_contains "$out" "      failed: TestNeedsIdleMachine"
    assert_contains "$out" "reproduce: run this check again; the failure came from 4 copies side by side"
    if [[ $out =~ one\ copy:\ GOMAXPROCS=2\ scripts/under-load\ go\ test\ -race\ -count=1\ -shuffle=[0-9]+\ -run ]]; then :; else
        fail "expected a one-copy command with a numeric shuffle seed; got: $out"
    fi
    assert_contains "$out" "--- FAIL: TestNeedsIdleMachine"
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
}

test_names_changed_test_that_did_not_run() {
    new_repo
    printf '//go:build nosuchtag\n\npackage pkg\n\nimport "testing"\n\nfunc TestElsewhere(t *testing.T) {}\n' >pkg/elsewhere_test.go
    printf 'package pkg\n\nimport "testing"\n\nfunc TestHere(t *testing.T) {}\n' >pkg/here_test.go
    commit mixed
    out=$("$script" main 2>&1)
    assert_contains "$out" "PASS  ./pkg  TestElsewhere TestHere"
    assert_contains "$out" "      did not run on $(go env GOOS): TestElsewhere  (check build constraints)"

    out=$("$script" --fast main 2>&1)
    assert_contains "$out" "PASS  ./pkg  TestElsewhere TestHere  (-race -count=3 -shuffle=on)"
    assert_contains "$out" "      did not run on $(go env GOOS): TestElsewhere  (check build constraints)"
}

# Puts stand-ins for make and npm first on PATH. The make one logs its
# arguments to $t/make.calls; the npm one appends CI's value and its
# arguments to $t/npm.calls, and fails a run made with CI set when
# $t/fail-loaded exists.
stub_browser_tools() {
    mkdir -p "$t/bin"
    cat >"$t/bin/make" <<EOF2
#!/bin/sh
echo "\$*" >>"$t/make.calls"
exit 0
EOF2
    cat >"$t/bin/npm" <<EOF2
#!/bin/sh
echo "CI=\${CI:-} \$*" >>"$t/npm.calls"
if [ -n "\${CI:-}" ] && [ -e "$t/fail-loaded" ]; then exit 1; fi
exit 0
EOF2
    chmod +x "$t/bin/make" "$t/bin/npm"
}

test_reruns_changed_e2e_under_load() {
    new_repo
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    commit e2e
    stub_browser_tools
    out=$(CI='' PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts
CI=1 --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=3, and under load with CI's timeouts)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"

    : >"$t/fail-loaded"
    if out=$(CI='' PATH="$t/bin:$PATH" "$script" main 2>&1); then
        fail "expected a scenario that fails under load to fail the check; got: $out"
    fi
    assert_contains "$out" "FAIL  web/e2e/smoke.e2e.ts  (under load; passed on an idle machine)"
    assert_contains "$out" "reproduce: CI=1 scripts/under-load npm --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts"
    assert_contains "$out" "Result: FAIL (1 of 1 runs failed)"
}

test_under_load_runs_command_and_stops() {
    new_repo
    # The busy loops are children of under-load, so its own exit ends them:
    # a loop left running would keep this command substitution open.
    out=$(UNDER_LOAD_CORES=2 "$under_load" echo ran)
    assert_eq "$out" "ran"
    status=0
    UNDER_LOAD_CORES=2 "$under_load" sh -c 'exit 7' || status=$?
    assert_eq "$status" "7"
    if out=$("$under_load" 2>&1); then
        fail "expected usage failure with no command; got: $out"
    fi
    assert_contains "$out" "Usage: scripts/under-load"
}

test_reports_test_that_cannot_run_here() {
    new_repo
    # A build constraint keeps the file out of this platform's build.
    printf '//go:build nosuchtag\n\npackage pkg\n\nimport "testing"\n\nfunc TestElsewhere(t *testing.T) {}\n' >pkg/elsewhere_test.go
    commit tagged
    out=$("$script" main 2>&1)
    assert_contains "$out" "NONE  ./pkg  TestElsewhere  (no test ran on"
    assert_contains "$out" "Result: PASS (0 of 1 runs passed, 1 ran no test)"
}

test_unknown_ref() {
    new_repo
    if out=$("$script" no-such-ref 2>&1); then
        fail "expected failure for an unknown ref; got: $out"
    fi
    assert_contains "$out" "unknown ref: no-such-ref"
}

test_fast_mode_go_and_e2e() {
    new_repo
    # Counts executions and fails if loaded_go_run constrains GOMAXPROCS to 2.
    cat >pkg/fast_test.go <<'EOF2'
package pkg

import (
	"os"
	"runtime"
	"testing"
)

func TestFastMode(t *testing.T) {
	if runtime.GOMAXPROCS(0) == 2 {
		t.Fatal("loaded_go_run should not run under --fast")
	}
	f, err := os.OpenFile(os.Getenv("FAST_COUNT_FILE"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	if _, err := f.WriteString("run\n"); err != nil {
		t.Fatal(err)
	}
}
EOF2
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    commit fast
    stub_browser_tools

    out=$(FAST_COUNT_FILE="$t/go.runs" CI='' GOMAXPROCS=3 PATH="$t/bin:$PATH" "$script" --fast main 2>&1)
    assert_eq "$(wc -l <"$t/go.runs" | tr -d ' ')" "3"
    assert_eq "$(cat "$t/make.calls")" "build-binary"
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=2 e2e/smoke.e2e.ts"
    assert_contains "$out" "go test -race -count=3 -shuffle=on -run '^("
    assert_contains "$out" "PASS  ./pkg  TestFastMode  (-race -count=3 -shuffle=on)"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=2)"
    assert_contains "$out" "Result: PASS (2 of 2 runs passed)"
    if [[ $out == *"under load"* ]]; then
        fail "expected --fast to skip under-load pass; got: $out"
    fi

    # A failing Go test under --fast reports -count=3 in its reproduce command.
    cat >pkg/fail_fast_test.go <<'EOF2'
package pkg

import "testing"

func TestFastFails(t *testing.T) {
	t.Fatal("boom")
}
EOF2
    if out=$(FAST_COUNT_FILE="$t/go.runs" CI='' GOMAXPROCS=3 PATH="$t/bin:$PATH" "$script" --fast --no-build main 2>&1); then
        fail "expected failing Go test under --fast to fail; got: $out"
    fi
    assert_contains "$out" "FAIL  ./pkg  TestFastFails TestFastMode"
    assert_contains "$out" "      failed: TestFastFails"
    assert_contains "$out" "reproduce: go test -race -count=3 -shuffle="
}

test_no_build_skips_make() {
    new_repo
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    commit e2e
    stub_browser_tools

    out=$(CI='' PATH="$t/bin:$PATH" "$script" --no-build main 2>&1)
    if [[ -e $t/make.calls ]]; then
        fail "expected --no-build to skip make; got calls: $(cat "$t/make.calls")"
    fi
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts
CI=1 --prefix web run test:e2e -- --repeat-each=3 e2e/smoke.e2e.ts"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=3, existing binary, and under load with CI's timeouts)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"

    rm -f "$t/npm.calls"
    out=$(CI='' PATH="$t/bin:$PATH" "$script" --fast --no-build main 2>&1)
    if [[ -e $t/make.calls ]]; then
        fail "expected --fast --no-build to skip make; got calls: $(cat "$t/make.calls")"
    fi
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=2 e2e/smoke.e2e.ts"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=2, existing binary)"
    assert_contains "$out" "Result: PASS (1 of 1 runs passed)"
}

test_mixed_flag_order_and_usage() {
    new_repo
    edit 's/t.Fatal("two")/t.Fatal("2")/' pkg/a_test.go
    echo "test('more', () => {});" >>web/e2e/smoke.e2e.ts
    commit both
    stub_browser_tools

    # Reversed flag order: --no-build before --fast.
    out=$(CI='' PATH="$t/bin:$PATH" "$script" --no-build --fast main 2>&1)
    if [[ -e $t/make.calls ]]; then
        fail "expected --no-build --fast to skip make; got calls: $(cat "$t/make.calls")"
    fi
    assert_eq "$(cat "$t/npm.calls")" "CI= --prefix web run test:e2e -- --repeat-each=2 e2e/smoke.e2e.ts"
    assert_contains "$out" "PASS  ./pkg  TestTwo  (-race -count=3 -shuffle=on)"
    assert_contains "$out" "PASS  web/e2e/smoke.e2e.ts  (--repeat-each=2, existing binary)"
    assert_contains "$out" "Result: PASS (2 of 2 runs passed)"

    # --list mixed with --fast and --no-build in any order prints the list and runs nothing.
    rm -f "$t/npm.calls" "$t/make.calls"
    expected_list="go ./pkg TestTwo
e2e web/e2e/smoke.e2e.ts"
    assert_eq "$(PATH="$t/bin:$PATH" "$script" --fast --list --no-build main)" "$expected_list"
    assert_eq "$(PATH="$t/bin:$PATH" "$script" --no-build --list --fast main)" "$expected_list"
    assert_eq "$(PATH="$t/bin:$PATH" "$script" --list --no-build --fast main)" "$expected_list"
    if [[ -e $t/make.calls || -e $t/npm.calls ]]; then
        fail "expected --list with other flags not to invoke make or npm"
    fi

    # End-of-options separator works and unknown refs still report unknown ref.
    assert_eq "$("$script" --list -- main)" "$expected_list"
    if out=$("$script" -- no-such-ref 2>&1); then
        fail "expected failure for unknown ref after --; got: $out"
    fi
    assert_contains "$out" "unknown ref: no-such-ref"

    # Unknown flag, missing base ref, and flags after base ref fail with usage (exit 2).
    local status
    for bad in "--bogus main" "--fast" "main --fast" "--fast main extra"; do
        status=0
        # shellcheck disable=SC2086 # intentional word splitting of test argv cases
        out=$("$script" $bad 2>&1) || status=$?
        assert_eq "$status" "2"
        assert_contains "$out" "Usage: scripts/check-new-tests [--list] [--fast] [--no-build] <base-ref>"
    done
}

lint
run test_nothing_changed
run test_lists_only_changed_test
run test_includes_uncommitted_and_untracked
run test_deletion_inside_and_whole_test
run test_ignores_helpers_testmain_and_testdata
run test_lists_changed_e2e
run test_uses_merge_base
run test_catches_state_leaking_test
run test_passes_stable_test
run test_catches_test_that_fails_under_load
run test_names_changed_test_that_did_not_run
run test_reruns_changed_e2e_under_load
run test_under_load_runs_command_and_stops
run test_reports_test_that_cannot_run_here
run test_unknown_ref
run test_fast_mode_go_and_e2e
run test_no_build_skips_make
run test_mixed_flag_order_and_usage
wait_all

if ((failures > 0)); then
    printf '%d check-new-tests test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "check-new-tests tests passed"

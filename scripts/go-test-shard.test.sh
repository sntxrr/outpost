#!/usr/bin/env bash
# Checks scripts/go-test-shard against a throwaway Go module: its slices
# cover every test exactly once, a slice runs only its own tests, and bad
# input is refused. Run with `make test-go-test-shard`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/go-test-shard"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/go-test-shard-test.XXXXXX")
trap 'rm -rf -- "$scratch"' EXIT
failures=0

fail() {
    printf 'FAIL: %s\n' "$*" >&2
    failures=$((failures + 1))
}

lint

mkdir -p "$scratch/mod/pkg"
cd "$scratch/mod"
cat >go.mod <<'MOD'
module example.test/shard

go 1.24
MOD
cat >pkg/pkg_test.go <<'GO'
package pkg

import (
	"fmt"
	"testing"
)

func TestAlpha(t *testing.T)   {}
func TestBravo(t *testing.T)   {}
func TestCharlie(t *testing.T) {}
func TestDelta(t *testing.T)   {}
func TestEcho(t *testing.T)    {}
func TestÉclair(t *testing.T)  {}
func TestAlphabet(t *testing.T) {
	t.Run("sub", func(t *testing.T) {})
}
func FuzzFoxtrot(f *testing.F) { f.Fuzz(func(t *testing.T, s string) {}) }
func Example_golf() {
	fmt.Println("golf")
	// Output: golf
}
GO

want=$(printf '%s\n' Example_golf FuzzFoxtrot TestAlpha TestAlphabet TestBravo TestCharlie TestDelta TestEcho TestÉclair)

# An uneven slice count (2 slices for 9 tests: 5 + 4) covers the modulo split,
# disjointness, and completeness without running go test -list 15 times.
got=""
for i in 1 2; do
    got+=$("$script" --list ./pkg/ "$i/2")$'\n'
done
got=$(printf '%s' "$got" | LC_ALL=C sort)
[[ $got == "$want" ]] || fail "2 slices listed: $(echo "$got" | tr '\n' ' ')"

# A slice runs its own tests and no others, and a name that starts another
# name (TestAlpha, TestAlphabet) does not pull the longer one in.
mine=$("$script" --list ./pkg/ 1/4 | LC_ALL=C sort)
ran=$("$script" ./pkg/ 1/4 -v 2>/dev/null | sed -n -E 's/^=== RUN +([^[:space:]/]+)$/\1/p' | LC_ALL=C sort -u)
[[ $ran == "$mine" ]] || fail "slice 1/4 ran '$(echo "$ran" | tr '\n' ' ')', listed '$(echo "$mine" | tr '\n' ' ')'"

# A failing test fails its slice.
cat >pkg/fail_test.go <<'GO'
package pkg

import "testing"

func TestZulu(t *testing.T) { t.Fatal("boom") }
GO
if "$script" ./pkg/ 1/1 >/dev/null 2>&1; then
    fail "a slice with a failing test passed"
fi
printf 'package pkg\n' >pkg/fail_test.go

# Bad input is refused: one regex failure (0/4) and one out-of-range index (5/4).
for bad in "0/4" "5/4"; do
    if "$script" --list ./pkg/ "$bad" >/dev/null 2>&1; then
        fail "accepted slice '$bad'"
    fi
done
if "$script" --list ./pkg/ 10/10 >/dev/null 2>&1; then
    fail "accepted an empty slice (10 of 10 with 9 tests)"
fi
if "$script" --list ./missing/ 1/2 >/dev/null 2>&1; then
    fail "accepted a package that does not exist"
fi

# Package-level slicing (--packages) covers every non-excluded package once,
# runs only the packages in its slice, and enforces exact-one exclusion.
mkdir -p "$scratch/mod/alpha" "$scratch/mod/bravo" "$scratch/mod/charlie" "$scratch/mod/skipme"
for name in alpha bravo charlie skipme; do
    cat >"$scratch/mod/$name/${name}_test.go" <<GO
package $name

import "testing"

func Test_${name}(t *testing.T) {}
GO
done

want_pkgs=$(printf '%s\n' example.test/shard/alpha example.test/shard/bravo example.test/shard/charlie example.test/shard/pkg)
got_pkgs=""
for i in 1 2 3; do
    got_pkgs+=$("$script" --packages --list --exclude /skipme "$i/3")$'\n'
done
got_pkgs=$(printf '%s' "$got_pkgs" | LC_ALL=C sort)
[[ $got_pkgs == "$want_pkgs" ]] || fail "3 package slices listed: $(echo "$got_pkgs" | tr '\n' ' ')"

# Multiple --exclude flags each remove exactly one package.
want_multi=$(printf '%s\n' example.test/shard/bravo example.test/shard/charlie example.test/shard/pkg)
got_multi=$("$script" --packages --list --exclude /skipme --exclude=/alpha 1/1 | LC_ALL=C sort)
[[ $got_multi == "$want_multi" ]] || fail "multiple --exclude listed: $(echo "$got_multi" | tr '\n' ' ')"
if "$script" --packages --list --exclude /skipme --exclude /skipme 1/1 >/dev/null 2>&1; then
    fail "accepted duplicate --exclude matching 0 remaining packages"
fi

mine_pkgs=$("$script" --packages --list --exclude /skipme 1/2 | LC_ALL=C sort)
ran_pkgs=$("$script" --packages --exclude /skipme 1/2 -v 2>/dev/null | sed -n -E 's/^ok[[:space:]]+([^[:space:]]+).*/\1/p' | LC_ALL=C sort -u)
[[ $ran_pkgs == "$mine_pkgs" ]] || fail "package slice 1/2 ran '$(echo "$ran_pkgs" | tr '\n' ' ')', listed '$(echo "$mine_pkgs" | tr '\n' ' ')'"

if "$script" --packages --list --exclude /doesnotexist 1/2 >/dev/null 2>&1; then
    fail "accepted --exclude matching 0 packages"
fi
if "$script" --packages --list --exclude /skipme 5/5 >/dev/null 2>&1; then
    fail "accepted an empty package slice (5 of 5 with 4 packages)"
fi
if "$script" --list --exclude /skipme ./pkg/ 1/2 >/dev/null 2>&1; then
    fail "accepted --exclude without --packages"
fi

if ((failures)); then
    printf '%d check(s) failed\n' "$failures" >&2
    exit 1
fi
echo "go-test-shard: all checks passed"

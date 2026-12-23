#!/usr/bin/env bash
# Exercises scripts/pre-pr against throwaway git repositories and stand-in
# binaries so blast-radius selection, pre-flight guards, and run-all-steps
# reporting are verified cleanly with no network access. Run with
# `make test-pre-pr`.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/pre-pr"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/pre-pr-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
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

assert_not_contains() {
    [[ $1 != *"$2"* ]] || fail "expected output not to contain '$2'; got: $1"
}

commit() {
    git add -A
    git commit -q -m "$1"
}

# Creates a throwaway git repo with a Go module, representative packages,
# migrations, and representative web/e2e/*.e2e.ts files, tagged v1.0.0 on main
# with `branch` checked out from main.
new_repo() {
    t="$scratch/$current"
    mkdir -p \
        "$t/internal/leaf" \
        "$t/internal/mid" \
        "$t/internal/top" \
        "$t/internal/app" \
        "$t/internal/unrelated" \
        "$t/internal/testhelper" \
        "$t/internal/intconsumer" \
        "$t/internal/extconsumer" \
        "$t/internal/db/migrations" \
        "$t/internal/db/dbtest" \
        "$t/internal/db/other" \
        "$t/web/src/contacts" \
        "$t/web/src/calendar" \
        "$t/web/src/drive" \
        "$t/web/src/mail" \
        "$t/web/src/notes" \
        "$t/web/src/tasks" \
        "$t/web/src/admin" \
        "$t/web/src/account" \
        "$t/web/src/settings" \
        "$t/web/src/shares" \
        "$t/web/src/workbench" \
        "$t/web/src/notifications" \
        "$t/web/src/components" \
        "$t/web/src/shortcuts" \
        "$t/web/src/appearance" \
        "$t/web/src/shell" \
        "$t/web/public" \
        "$t/web/e2e" \
        "$t/docs"
    cd "$t"
    git init -q -b main
    git config user.email test@example.test
    git config user.name Test
    git config commit.gpgsign false
    git config tag.gpgSign false

    printf 'module example.test/outpost\n\ngo 1.22\n' >go.mod

    printf 'package leaf\n\nfunc Value() int { return 1 }\n' >internal/leaf/leaf.go
    cat >internal/leaf/leaf_test.go <<'EOF'
package leaf

import "testing"

func TestLeaf(t *testing.T) {
	if Value() != 1 {
		t.Fatal("bad")
	}
}
EOF
    mkdir -p internal/leaf/testdata
    printf 'fixture\n' >internal/leaf/testdata/sample.txt

    cat >internal/mid/mid.go <<'EOF'
package mid

import "example.test/outpost/internal/leaf"

func Value() int { return leaf.Value() + 1 }
EOF

    cat >internal/top/top.go <<'EOF'
package top

import "example.test/outpost/internal/mid"

func Value() int { return mid.Value() + 1 }
EOF

    cat >internal/app/app.go <<'EOF'
package app

import "example.test/outpost/internal/mid"

func Value() int { return mid.Value() }
EOF

    printf 'package unrelated\n\nfunc Value() int { return 42 }\n' >internal/unrelated/unrelated.go

    printf 'package testhelper\n\nfunc Helper() int { return 7 }\n' >internal/testhelper/helper.go

    printf 'package intconsumer\n\nfunc Value() int { return 1 }\n' >internal/intconsumer/intconsumer.go
    cat >internal/intconsumer/intconsumer_test.go <<'EOF'
package intconsumer

import (
	"testing"

	"example.test/outpost/internal/testhelper"
)

func TestInternalImport(t *testing.T) {
	if testhelper.Helper() != 7 {
		t.Fatal("bad helper")
	}
}
EOF

    printf 'package extconsumer\n\nfunc Value() int { return 1 }\n' >internal/extconsumer/extconsumer.go
    cat >internal/extconsumer/extconsumer_test.go <<'EOF'
package extconsumer_test

import (
	"testing"

	"example.test/outpost/internal/extconsumer"
	"example.test/outpost/internal/testhelper"
)

func TestExternalImport(t *testing.T) {
	if extconsumer.Value()+testhelper.Helper() != 8 {
		t.Fatal("bad")
	}
}
EOF

    printf 'package db\n\nfunc Open() int { return 1 }\n' >internal/db/db.go
    printf 'CREATE TABLE t1 (id INT);\n' >internal/db/migrations/00001_init.sql
    cat >internal/db/dbtest/dbtest.go <<'EOF'
package dbtest

import "example.test/outpost/internal/db"

func Seed() int { return db.Open() }
EOF
    cat >internal/db/other/other.go <<'EOF'
package other

import "example.test/outpost/internal/db"

func Use() int { return db.Open() }
EOF

    local specs=(
        drafts unified-search shell-rail workspace-header universal-create pillar-switcher
        contacts contacts-trash carddav mail-contacts
        calendar calendar-drag birthdays caldav caldav-connections google-calendar tasks-calendar mail-calendar
        drive drive-markdown drive-uploads mail-drive mail-drive-attach storage
        mail mail-compose mail-rules mail-oauth
        notes note-links note-templates
        tasks tasks-dialog tasks-waiting
        admin-users admin-settings
        account settings profile security password-fields master-key-download
        shares workbench notifications ui-kit shortcuts
    )
    local s
    for s in "${specs[@]}"; do
        printf "test('%s', () => {});\n" "$s" >"web/e2e/${s}.e2e.ts"
    done
    printf 'export const harness = true;\n' >web/e2e/instance.ts
    printf 'export default async function globalSetup() {}\n' >web/e2e/global-setup.ts
    printf 'export const oidc = true;\n' >web/e2e/fake-oidc.ts
    printf 'export const s3 = true;\n' >web/e2e/s3-fixture.ts
    printf 'export default {};\n' >web/playwright.config.ts
    printf '{"name":"web"}\n' >web/package.json
    printf '{"name":"web","lockfileVersion":3}\n' >web/package-lock.json
    printf 'export default {};\n' >web/vite.config.ts
    printf '<!doctype html>\n' >web/index.html
    printf '{}\n' >web/tsconfig.json
    printf 'icon\n' >web/public/favicon.svg
    printf 'export const guard = true;\n' >web/src/contacts/use-contact-draft-guard.ts
    printf 'body {}\n' >web/src/styles.css
    printf '# Repo\n' >README.md
    printf '# Guide\n' >docs/guide.md

    commit "initial base"
    git tag v1.0.0
    git checkout -q -b branch
}

# Installs stand-in make, go, npm, and scripts/check-new-tests into $t/bin and
# $t/scripts. Real `go list` calls are forwarded to the real `go` binary so
# package graph resolution runs for real while `go test` is logged/controlled.
# FAIL_MAKE_TARGETS accepts a space-separated list of targets to fail.
stub_tools() {
    local real_go
    real_go=$(command -v go)
    mkdir -p "$t/bin" "$t/scripts"
    : >"$t/calls.log"

    cat >"$t/bin/make" <<EOF
#!/usr/bin/env bash
echo "make \$*" >>"$t/calls.log"
for target in \${FAIL_MAKE_TARGETS:-}; do
    if [[ "\$1" == "\$target" ]]; then
        exit 1
    fi
done
exit 0
EOF

    cat >"$t/bin/go" <<EOF
#!/usr/bin/env bash
if [[ "\${1:-}" == "list" ]]; then
    exec "$real_go" "\$@"
fi
echo "go \$*" >>"$t/calls.log"
if [[ "\${1:-}" == "build" && -n \${FAIL_GO_BUILD:-} ]]; then
    exit 1
fi
if [[ "\${1:-}" == "test" && -n \${FAIL_GO_TEST:-} ]]; then
    exit 1
fi
exit 0
EOF

    cat >"$t/bin/npm" <<EOF
#!/usr/bin/env bash
if [[ -n \${OUTPOST_BIN:-} ]]; then
    echo "OUTPOST_BIN=\${OUTPOST_BIN} npm \$*" >>"$t/calls.log"
else
    echo "npm \$*" >>"$t/calls.log"
fi
if [[ -n \${FAIL_NPM:-} ]]; then
    exit 1
fi
if [[ "\$*" == *"--prefix mobile run test:integration"* && -n \${FAIL_MOBILE_INT:-} ]]; then
    exit 1
fi
exit 0
EOF

    cat >"$t/scripts/check-new-tests" <<EOF
#!/usr/bin/env bash
echo "check-new-tests \$*" >>"$t/calls.log"
if [[ -n \${FAIL_CHECK_NEW_TESTS:-} ]]; then
    exit 1
fi
exit 0
EOF

    chmod +x "$t/bin/make" "$t/bin/go" "$t/bin/npm" "$t/scripts/check-new-tests"
}

# Extracts the single plan line for a bracketed step tag like [go-test].
plan_line() {
    local output=$1 tag=$2
    printf '%s\n' "$output" | grep -F "  [${tag}]" || true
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

test_go_changes_and_direct_reverse_deps() {
    new_repo
    # Editing internal/leaf production code selects leaf + direct importer mid,
    # not transitive top or app.
    printf 'package leaf\n\nfunc Value() int { return 2 }\n' >internal/leaf/leaf.go
    commit "change leaf"

    local out go_line app_line e2e_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$go_line" "./internal/leaf"
    assert_contains "$go_line" "./internal/mid"
    assert_not_contains "$go_line" "./internal/top"
    assert_not_contains "$go_line" "./internal/app"
    assert_not_contains "$go_line" "./internal/unrelated"
    assert_contains "$app_line" "(skip: ./internal/app not affected)"
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"

    # Editing internal/mid selects mid + top in [go-test] and triggers [go-app] contract tests.
    git reset -q --hard main
    printf 'package mid\n\nimport "example.test/outpost/internal/leaf"\n\nfunc Value() int { return leaf.Value() + 2 }\n' >internal/mid/mid.go
    commit "change mid"

    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    assert_contains "$go_line" "./internal/mid"
    assert_contains "$go_line" "./internal/top"
    assert_not_contains "$go_line" "./internal/app"
    assert_contains "$app_line" "TestOpenAPIWorkspaceIDIsolation|TestAdminContentPrivacy|TestOpenAPIAdminAccess"
    assert_contains "$app_line" "./internal/app"

    # Editing only *_test.go or testdata/ selects the owning package ONLY and
    # does NOT fan out to importing packages (such as mid).
    git reset -q --hard main
    printf '\n// test comment\n' >>internal/leaf/leaf_test.go
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/leaf"
    assert_not_contains "$go_line" "./internal/mid"

    git reset -q --hard main
    printf 'updated fixture\n' >internal/leaf/testdata/sample.txt
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/leaf"
    assert_not_contains "$go_line" "./internal/mid"

    # Changing go.mod warns clearly that third-party dependency graphs are not expanded.
    git reset -q --hard main
    printf '\n// bump\n' >>go.mod
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: go.mod/go.sum changed"
}

test_test_only_reverse_deps() {
    new_repo
    printf 'package testhelper\n\nfunc Helper() int { return 8 }\n' >internal/testhelper/helper.go
    commit "change test-only helper"

    local out go_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/testhelper"
    assert_contains "$go_line" "./internal/intconsumer"
    assert_contains "$go_line" "./internal/extconsumer"
    assert_not_contains "$go_line" "./internal/unrelated"
    assert_not_contains "$go_line" "./internal/leaf"
}

test_migrations_include_internal_db_tree() {
    new_repo
    # Untracked migration file selects ./internal/db/... without fanning out to unrelated packages.
    printf 'CREATE TABLE t2 (id INT);\n' >internal/db/migrations/00002_second.sql

    local out go_line e2e_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$go_line" "./internal/db/..."
    assert_not_contains "$go_line" "./internal/db/dbtest"
    assert_not_contains "$go_line" "./internal/unrelated"
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"

    # Committed migration + internal/db/db.go deduplicates ./internal/db/* into ./internal/db/...
    # while still selecting direct reverse-dependents outside internal/db/.
    mkdir -p internal/dbuser
    cat >internal/dbuser/user.go <<'EOF'
package dbuser

import "example.test/outpost/internal/db"

func Run() int { return db.Open() }
EOF
    git checkout -q main
    git add internal/dbuser/user.go
    git commit -q -m "add dbuser"
    git checkout -q branch
    git merge -q --no-edit main
    printf 'package db\n\nfunc Open() int { return 2 }\n' >internal/db/db.go
    commit "migration and db change"

    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    assert_contains "$go_line" "./internal/db/..."
    assert_contains "$go_line" "./internal/dbuser"
    assert_not_contains "$go_line" "./internal/db/dbtest"
    assert_not_contains "$go_line" "./internal/db/other"
}

test_8ac37dd5_replay_contacts_selects_drafts() {
    new_repo
    # Replay of commit 8ac37dd5: changing web/src/contacts/use-contact-draft-guard.ts
    # must select drafts.e2e.ts alongside the cross-pillar and contacts specs.
    printf 'export const guard = false;\n' >web/src/contacts/use-contact-draft-guard.ts
    commit "replay 8ac37dd5"

    local out e2e_line go_line
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    go_line=$(plan_line "$out" "go-test")

    assert_contains "$go_line" "(skip: no affected Go packages)"
    # Cross-pillar set
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/unified-search.e2e.ts"
    assert_contains "$e2e_line" "e2e/shell-rail.e2e.ts"
    assert_contains "$e2e_line" "e2e/workspace-header.e2e.ts"
    assert_contains "$e2e_line" "e2e/universal-create.e2e.ts"
    assert_contains "$e2e_line" "e2e/pillar-switcher.e2e.ts"
    # Contacts + related specs
    assert_contains "$e2e_line" "e2e/contacts.e2e.ts"
    assert_contains "$e2e_line" "e2e/contacts-trash.e2e.ts"
    assert_contains "$e2e_line" "e2e/carddav.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-contacts.e2e.ts"
    # Unrelated pillars stay out
    assert_not_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/drive.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/tasks.e2e.ts"
    assert_not_contains "$out" "WARNING:"
}

test_pillar_mappings_and_unknown_dir_warning() {
    new_repo
    local out e2e_line

    # calendar/ -> calendar*, birthdays, caldav*, google-calendar, tasks-calendar, mail-calendar + cross-pillar
    printf 'export const cal = 1;\n' >web/src/calendar/view.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/calendar-drag.e2e.ts"
    assert_contains "$e2e_line" "e2e/birthdays.e2e.ts"
    assert_contains "$e2e_line" "e2e/caldav.e2e.ts"
    assert_contains "$e2e_line" "e2e/caldav-connections.e2e.ts"
    assert_contains "$e2e_line" "e2e/google-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-calendar.e2e.ts"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/drive.e2e.ts"
    rm -f web/src/calendar/view.tsx

    # drive/ -> drive*, mail-drive*, storage
    printf 'export const drv = 1;\n' >web/src/drive/tree.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/drive.e2e.ts"
    assert_contains "$e2e_line" "e2e/drive-uploads.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-drive.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-drive-attach.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/contacts.e2e.ts"
    rm -f web/src/drive/tree.tsx

    # mail/, notes/, tasks/, shares/, workbench/, admin/ (including storage.e2e.ts)
    printf 'export const m = 1;\n' >web/src/mail/inbox.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/mail.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-compose.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/notes.e2e.ts"
    rm -f web/src/mail/inbox.tsx

    printf 'export const n = 1;\n' >web/src/notes/editor.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-links.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-templates.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/tasks.e2e.ts"
    rm -f web/src/notes/editor.tsx

    printf 'export const tk = 1;\n' >web/src/tasks/list.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/tasks.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-waiting.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/shares.e2e.ts"
    rm -f web/src/tasks/list.tsx

    printf 'export const sh = 1;\n' >web/src/shares/link.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/shares.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/workbench.e2e.ts"
    rm -f web/src/shares/link.tsx

    printf 'export const wb = 1;\n' >web/src/workbench/panel.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/shares.e2e.ts"
    rm -f web/src/workbench/panel.tsx

    printf 'export const ad = 1;\n' >web/src/admin/storage.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_contains "$e2e_line" "e2e/admin-settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    rm -f web/src/admin/storage.tsx

    # account/ -> account, settings, profile, security, password-fields, master-key-download
    printf 'export const acc = 1;\n' >web/src/account/profile.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/account.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/profile.e2e.ts"
    assert_contains "$e2e_line" "e2e/security.e2e.ts"
    assert_contains "$e2e_line" "e2e/password-fields.e2e.ts"
    assert_contains "$e2e_line" "e2e/master-key-download.e2e.ts"
    rm -f web/src/account/profile.tsx

    # settings/ cross-pillar pages pull in their pillar specs in addition to settings specs.
    printf 'export const mr = 1;\n' >web/src/settings/mail-rules.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-rules.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-oauth.e2e.ts"
    rm -f web/src/settings/mail-rules.tsx

    printf 'export const st = 1;\n' >web/src/settings/storage.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    rm -f web/src/settings/storage.tsx

    printf 'export const nt = 1;\n' >web/src/settings/notifications.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    rm -f web/src/settings/notifications.tsx

    printf 'export const sc = 1;\n' >web/src/settings/calendar.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/calendar.e2e.ts"
    rm -f web/src/settings/calendar.tsx

    printf 'export const sn = 1;\n' >web/src/settings/notes.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/notes.e2e.ts"
    rm -f web/src/settings/notes.tsx

    printf 'export const sd = 1;\n' >web/src/settings/sync-dav.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/caldav.e2e.ts"
    assert_contains "$e2e_line" "e2e/carddav.e2e.ts"
    assert_contains "$e2e_line" "e2e/google-calendar.e2e.ts"
    rm -f web/src/settings/sync-dav.tsx

    # notifications/, components/, shortcuts/
    printf 'export const n = 1;\n' >web/src/notifications/bell.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    rm -f web/src/notifications/bell.tsx

    printf 'export const c = 1;\n' >web/src/components/button.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    rm -f web/src/components/button.tsx

    printf 'export const k = 1;\n' >web/src/shortcuts/keys.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    rm -f web/src/shortcuts/keys.ts

    # appearance/ and top-level web/src/styles.css include settings.e2e.ts (Surface styles).
    printf 'export const th = 1;\n' >web/src/appearance/theme.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/appearance/theme.ts

    printf 'body { color: red; }\n' >web/src/styles.css
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_not_contains "$out" "WARNING:"
    git checkout -q -- web/src/styles.css

    # Known shared dir (shell/) -> fallback set, NO warning.
    printf 'export const s = 1;\n' >web/src/shell/rail.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    assert_not_contains "$out" "WARNING:"
    rm -f web/src/shell/rail.tsx

    # Top-level web build inputs (vite.config.ts, index.html, public/) select cross-pillar + fallback.
    printf '// vite\n' >>web/vite.config.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    git checkout -q -- web/vite.config.ts

    # Unknown web/src/<dir>/ -> fallback set + clear WARNING.
    mkdir -p web/src/mystery
    printf 'export const m = 1;\n' >web/src/mystery/page.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$out" "WARNING: unmapped web/src/mystery/ directory"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
}

test_e2e_harness_and_package_json_select_all() {
    new_repo
    local f out e2e_line
    for f in \
        web/e2e/instance.ts \
        web/e2e/global-setup.ts \
        web/e2e/fake-oidc.ts \
        web/playwright.config.ts \
        web/package.json \
        web/package-lock.json; do
        git reset -q --hard main
        printf '// changed\n' >>"$f"
        out=$("$script" --list main 2>&1)
        e2e_line=$(plan_line "$out" "e2e")
        assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    done

    # s3-fixture.ts selects admin-users + storage without forcing full suite.
    git reset -q --hard main
    printf '// changed\n' >>web/e2e/s3-fixture.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/admin-users.e2e.ts"
    assert_contains "$e2e_line" "e2e/storage.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"

    # A Surface manifest file selects the Surface scenarios in settings.e2e.ts.
    git reset -q --hard main
    mkdir -p web/e2e/surface-manifest
    printf '// changed\n' >>web/e2e/surface-manifest/tasks.ts
    git add web/e2e/surface-manifest/tasks.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$e2e_line" "e2e/settings.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
}

test_missing_v1_tag_fails_oasdiff_and_continues() {
    new_repo
    # Remove v1.0.0; keep a prerelease tag and a branch named v1.0.0 to prove
    # only refs/tags/v1.0.0 satisfies the guard.
    git tag -d v1.0.0 >/dev/null
    git tag v1.0.0-rc.1
    git branch v1.0.0
    printf 'docs tweak\n' >>README.md
    commit "docs tweak"

    local out status=0
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: refs/tags/v1.0.0 is missing locally"
    assert_contains "$(plan_line "$out" "oasdiff")" "WILL FAIL: missing refs/tags/v1.0.0"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when refs/tags/v1.0.0 is missing; got: $out"
    assert_contains "$out" "WARNING: refs/tags/v1.0.0 is missing locally"
    assert_contains "$(plan_line "$out" "oasdiff")" "WILL FAIL: missing refs/tags/v1.0.0"
    assert_contains "$out" "refs/tags/v1.0.0 does not exist locally"
    assert_contains "$out" "FAIL  oasdiff"
    assert_contains "$out" "PASS  ci-go-vet"
    assert_contains "$out" "PASS  ci-contract-checks"
    assert_contains "$out" "PASS  check-new-tests (--fast --no-build)"
    assert_contains "$out" "Result: FAIL (1 of 4 steps failed)"

    local calls
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_contains "$calls" "make ci-contract-checks"
    assert_not_contains "$calls" "make oasdiff"
    assert_contains "$calls" "check-new-tests --fast --no-build main"
}

test_docs_only_diff() {
    new_repo
    printf 'updated docs\n' >>README.md
    printf 'more docs\n' >>docs/guide.md
    commit "docs only"

    local out go_line app_line e2e_line
    out=$("$script" --list main 2>&1)
    go_line=$(plan_line "$out" "go-test")
    app_line=$(plan_line "$out" "go-app")
    e2e_line=$(plan_line "$out" "e2e")
    assert_contains "$go_line" "(skip: no affected Go packages)"
    assert_contains "$app_line" "(skip: ./internal/app not affected)"
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_contains "$out" "Result: PASS (4 of 4 steps passed)"
    local calls
    calls=$(cat "$t/calls.log")
    assert_eq "$calls" "make ci-go-vet
make ci-contract-checks
make oasdiff BASE=main
check-new-tests --fast --no-build main"
}

test_ancestor_warning() {
    new_repo
    git checkout -q main
    printf 'main moved\n' >>README.md
    commit "main moves ahead"
    git checkout -q branch

    local out
    out=$("$script" --list main 2>&1)
    assert_contains "$out" "WARNING: main is not an ancestor of HEAD"

    # Also verify default origin/main ref warning when origin/main exists.
    git update-ref refs/remotes/origin/main main
    out=$("$script" --list 2>&1)
    assert_contains "$out" "WARNING: origin/main is not an ancestor of HEAD"

    # Merging main clears both warnings.
    git merge -q --no-edit main
    out=$("$script" --list main 2>&1)
    assert_not_contains "$out" "is not an ancestor of HEAD"
    out=$("$script" --list 2>&1)
    assert_not_contains "$out" "is not an ancestor of HEAD"
}

test_execution_reuses_binary_and_runs_all_steps_on_failure() {
    new_repo
    printf 'package mid\n\nimport "example.test/outpost/internal/leaf"\n\nfunc Value() int { return leaf.Value() + 3 }\n' >internal/mid/mid.go
    printf 'export const guard = false;\n' >web/src/contacts/use-contact-draft-guard.ts
    commit "go and frontend change"

    stub_tools
    local out calls
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_contains "$out" "Result: PASS (7 of 7 steps passed)"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-go-vet"
    assert_contains "$calls" "make ci-contract-checks"
    assert_contains "$calls" "make oasdiff BASE=main"
    assert_not_contains "$calls" "make build-binary"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 ./internal/mid ./internal/top"
    assert_contains "$calls" "go test -race -gcflags=modernc.org/...=-d=checkptr=0 -run ^(TestOpenAPIWorkspaceIDIsolation|TestAdminContentPrivacy|TestOpenAPIAdminAccess)$ ./internal/app"
    assert_contains "$calls" "npm --prefix web run test:e2e -- "
    assert_contains "$calls" "e2e/drafts.e2e.ts"
    assert_contains "$calls" "e2e/contacts.e2e.ts"
    # check-new-tests runs last with --fast --no-build.
    assert_eq "$(tail -n 1 "$t/calls.log")" "check-new-tests --fast --no-build main"

    # Failure path: ci-go-vet and E2E both fail, yet EVERY step runs and is summarized.
    : >"$t/calls.log"
    local status=0
    out=$(FAIL_MAKE_TARGETS=ci-go-vet FAIL_NPM=1 PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when steps fail; got: $out"
    assert_contains "$out" "FAIL  ci-go-vet"
    assert_contains "$out" "PASS  ci-contract-checks"
    assert_contains "$out" "PASS  oasdiff"
    assert_contains "$out" "PASS  go-test  (2 package(s))"
    assert_contains "$out" "PASS  go-app  (OpenAPI/admin contract tests)"
    assert_contains "$out" "FAIL  e2e  (10 spec(s))"
    assert_contains "$out" "PASS  check-new-tests (--fast --no-build)"
    assert_contains "$out" "Result: FAIL (2 of 7 steps failed)"
    assert_eq "$(tail -n 1 "$t/calls.log")" "check-new-tests --fast --no-build main"

    # When ci-contract-checks fails, fallback make build-binary runs once before E2E.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-contract-checks PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-contract-checks fails; got: $out"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make build-binary"
    assert_contains "$calls" "npm --prefix web run test:e2e -- "
    assert_contains "$out" "FAIL  ci-contract-checks"
    assert_contains "$out" "PASS  e2e  (10 spec(s))"
    assert_contains "$out" "Result: FAIL (1 of 7 steps failed)"

    # If both ci-contract-checks and fallback build-binary fail while an E2E file
    # changed, neither E2E nor check-new-tests runs against a missing/stale binary.
    printf "test('more', () => {});\n" >>web/e2e/contacts.e2e.ts
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS="ci-contract-checks build-binary" PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when fallback build-binary fails; got: $out"
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make build-binary"
    assert_not_contains "$calls" "npm --prefix web run test:e2e"
    assert_not_contains "$calls" "check-new-tests"
    assert_contains "$out" "FAIL  e2e  (10 spec(s); make build-binary failed)"
    assert_contains "$out" "FAIL  check-new-tests (--fast --no-build; make build-binary failed)"
    assert_contains "$out" "Result: FAIL (3 of 7 steps failed)"
}

test_usage_unknown_ref_and_subdirectory() {
    new_repo
    local out status

    status=0
    out=$("$script" --help 2>&1) || status=$?
    assert_eq "$status" "0"
    assert_contains "$out" "Usage: scripts/pre-pr [--list] [<base-ref>]"

    for bad in "--bogus" "--list main extra" "main extra"; do
        status=0
        # shellcheck disable=SC2086 # intentional word splitting of test argv cases
        out=$("$script" $bad 2>&1) || status=$?
        assert_eq "$status" "2"
        assert_contains "$out" "Usage: scripts/pre-pr [--list] [<base-ref>]"
    done

    status=0
    out=$("$script" --list no-such-ref 2>&1) || status=$?
    assert_eq "$status" "1"
    assert_contains "$out" "unknown ref: no-such-ref"

    # Running from a subdirectory still resolves repo root cleanly.
    printf 'package leaf\n\nfunc Value() int { return 9 }\n' >internal/leaf/leaf.go
    out=$(
        cd internal/leaf
        "$script" --list main 2>&1
    )
    assert_contains "$(plan_line "$out" "go-test")" "./internal/leaf"
    assert_contains "$(plan_line "$out" "go-test")" "./internal/mid"
}

test_packages_and_mobile_mappings() {
    new_repo
    local out e2e_line mobile_line calls

    # packages/api-client/src/* selects cross-pillar + shared web E2E and mobile checks.
    mkdir -p packages/api-client/src packages/design-tokens/src mobile/src
    printf 'export const x = 1;\n' >packages/api-client/src/client.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_contains "$e2e_line" "e2e/shortcuts.e2e.ts"
    assert_contains "$e2e_line" "e2e/notifications.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-mobile-checks"
    assert_contains "$out" "PASS  ci-mobile-checks"

    # When mobile/package.json exists without mobile/node_modules, fail with an actionable hint.
    printf '{"name":"outpost-mobile"}\n' >mobile/package.json
    : >"$t/calls.log"
    local status=0
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when mobile/node_modules is missing; got: $out"
    assert_contains "$out" "npm --prefix mobile ci"
    assert_contains "$out" "FAIL  ci-mobile-checks"
    assert_not_contains "$(cat "$t/calls.log")" "make ci-mobile-checks"
    rm -f mobile/package.json
    rm -f packages/api-client/src/client.ts

    # packages/api-client/package.json selects all web E2E specs + mobile checks.
    printf '{"name":"@outpost/api-client"}\n' >packages/api-client/package.json
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "npm --prefix web run test:e2e (all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -f packages/api-client/package.json

    # packages/design-tokens/* selects mobile checks without web E2E specs.
    printf 'export const tokens = {};\n' >packages/design-tokens/src/index.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -f packages/design-tokens/src/index.ts

    # packages/notes-editor-core/* selects Notes, Tasks dialog, Workbench, Drive Markdown, Mail compose + cross-pillar web E2E and mobile checks without warnings.
    mkdir -p packages/notes-editor-core/src
    printf 'export const editor = 1;\n' >packages/notes-editor-core/src/index.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-links.e2e.ts"
    assert_contains "$e2e_line" "e2e/note-templates.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-dialog.e2e.ts"
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_contains "$e2e_line" "e2e/drive-markdown.e2e.ts"
    assert_contains "$e2e_line" "e2e/mail-compose.e2e.ts"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/calendar.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -rf packages/notes-editor-core

    # packages/tasks-quick-add/* selects tasks + workbench + cross-pillar web E2E and mobile checks without warnings.
    mkdir -p packages/tasks-quick-add/src
    printf 'export const parse = 1;\n' >packages/tasks-quick-add/src/index.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "e2e/tasks.e2e.ts"
    assert_contains "$e2e_line" "e2e/tasks-waiting.e2e.ts"
    assert_contains "$e2e_line" "e2e/workbench.e2e.ts"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/universal-create.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/notes.e2e.ts"
    assert_not_contains "$e2e_line" "e2e/mail.e2e.ts"
    assert_not_contains "$e2e_line" "(all specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -rf packages/tasks-quick-add

    # mobile/* selects mobile checks without web E2E specs.
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$e2e_line" "(skip: no affected E2E specs)"
    assert_contains "$mobile_line" "make ci-mobile-checks"
    assert_not_contains "$out" "WARNING:"
    rm -f mobile/src/app.tsx

    # Unknown packages/<pkg>/* falls back to cross-pillar + shared web E2E + mobile checks and warns.
    mkdir -p packages/future-pkg/src
    printf 'export const future = 1;\n' >packages/future-pkg/src/index.ts
    out=$("$script" --list main 2>&1)
    e2e_line=$(plan_line "$out" "e2e")
    mobile_line=$(plan_line "$out" "mobile")
    assert_contains "$out" "WARNING: unmapped packages/future-pkg/ directory"
    assert_contains "$e2e_line" "e2e/drafts.e2e.ts"
    assert_contains "$e2e_line" "e2e/ui-kit.e2e.ts"
    assert_contains "$mobile_line" "make ci-mobile-checks"
}

test_mobile_integration_selection_and_binary_reuse() {
    new_repo
    mkdir -p mobile/src mobile/node_modules packages/api-client/src internal/auth internal/sync internal/httpapi
    printf 'package auth\n\nfunc Ok() bool { return true }\n' >internal/auth/auth.go
    printf 'package sync\n\nfunc Ok() bool { return true }\n' >internal/sync/sync.go
    printf 'package httpapi\n\nfunc Ok() bool { return true }\n' >internal/httpapi/api.go
    commit "add auth sync httpapi packages"
    git checkout -q main
    git merge -q --no-edit branch
    git checkout -q branch

    local out mobile_line int_line calls status

    # 1. Unrelated Go package does NOT select mobile integration.
    printf 'package leaf\n\nfunc Value() int { return 99 }\n' >internal/leaf/leaf.go
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "(skip: mobile integration not affected)"
    git checkout -q -- internal/leaf/leaf.go

    # 2. Server auth/sync/httpapi changes select [mobile-int] when mobile/node_modules exists,
    #    without triggering [mobile] (ci-mobile-checks).
    local pkg_file
    for pkg_file in internal/auth/auth.go internal/sync/sync.go internal/httpapi/api.go; do
        printf '\n// mobile integration trigger\n' >>"$pkg_file"
        out=$("$script" --list main 2>&1)
        mobile_line=$(plan_line "$out" "mobile")
        int_line=$(plan_line "$out" "mobile-int")
        assert_contains "$mobile_line" "(skip: mobile not affected)"
        assert_contains "$int_line" "npm --prefix mobile run test:integration"
        git checkout -q -- "$pkg_file"
    done

    # 3. Missing mobile/node_modules skips [mobile-int] cleanly when only server auth changed.
    rmdir mobile/node_modules
    printf '\n// mobile integration trigger\n' >>internal/auth/auth.go
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "(skip: mobile/node_modules not installed)"
    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    assert_not_contains "$(cat "$t/calls.log")" "test:integration"
    assert_contains "$out" "Result: PASS"
    git checkout -q -- internal/auth/auth.go
    mkdir -p mobile/node_modules

    # 4. mobile/* change + mobile/node_modules + executable ./outpost reuses ./outpost via OUTPOST_BIN.
    printf 'export const screen = 1;\n' >mobile/src/app.tsx
    printf '#!/usr/bin/env bash\nexit 0\n' >outpost
    chmod +x outpost
    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-mobile-checks"
    assert_contains "$calls" "OUTPOST_BIN=$t/outpost npm --prefix mobile run test:integration"
    assert_not_contains "$calls" "go build -o "
    assert_contains "$out" "PASS  mobile-integration"

    # 5. When ./outpost is absent (or ci-contract-checks failed), builds once via go build and passes OUTPOST_BIN.
    rm -f outpost
    : >"$t/calls.log"
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "go build -o "
    assert_contains "$calls" " ./cmd/outpost"
    assert_contains "$calls" "npm --prefix mobile run test:integration"
    assert_contains "$out" "PASS  mobile-integration"

    # 6. Failure in mobile integration is reported without aborting remaining steps.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MOBILE_INT=1 PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when mobile integration fails; got: $out"
    assert_contains "$out" "FAIL  mobile-integration"
    assert_contains "$(cat "$t/calls.log")" "check-new-tests --fast --no-build main"

    # 7. packages/api-client/* also triggers [mobile-int] when mobile/node_modules exists.
    rm -f mobile/src/app.tsx
    printf 'export const client = 1;\n' >packages/api-client/src/client.ts
    out=$("$script" --list main 2>&1)
    int_line=$(plan_line "$out" "mobile-int")
    assert_contains "$int_line" "npm --prefix mobile run test:integration"
}

test_drive_selection_and_execution() {
    new_repo
    local out drive_line calls status

    # Unrelated change skips [drive].
    printf 'docs tweak\n' >>README.md
    out=$("$script" --list main 2>&1)
    drive_line=$(plan_line "$out" "drive")
    assert_contains "$drive_line" "(skip: drive not affected)"
    git checkout -q -- README.md

    # Changing a file under drive/ selects [drive] -> make ci-drive-checks without web E2E or Go.
    mkdir -p drive/crates/outpost-drive-core/src
    printf 'pub fn ping() {}\n' >drive/crates/outpost-drive-core/src/lib.rs
    out=$("$script" --list main 2>&1)
    drive_line=$(plan_line "$out" "drive")
    assert_contains "$drive_line" "make ci-drive-checks"
    assert_contains "$(plan_line "$out" "go-test")" "(skip: no affected Go packages)"
    assert_contains "$(plan_line "$out" "e2e")" "(skip: no affected E2E specs)"

    stub_tools
    out=$(PATH="$t/bin:$PATH" "$script" main 2>&1)
    calls=$(cat "$t/calls.log")
    assert_contains "$calls" "make ci-drive-checks"
    assert_contains "$out" "PASS  ci-drive-checks"
    assert_contains "$out" "Result: PASS (5 of 5 steps passed)"

    # Failure in ci-drive-checks is reported without aborting remaining steps.
    : >"$t/calls.log"
    status=0
    out=$(FAIL_MAKE_TARGETS=ci-drive-checks PATH="$t/bin:$PATH" "$script" main 2>&1) || status=$?
    ((status != 0)) || fail "expected non-zero exit when ci-drive-checks fails; got: $out"
    assert_contains "$out" "FAIL  ci-drive-checks"
    assert_contains "$(cat "$t/calls.log")" "check-new-tests --fast --no-build main"
}

lint
run test_go_changes_and_direct_reverse_deps
run test_test_only_reverse_deps
run test_migrations_include_internal_db_tree
run test_8ac37dd5_replay_contacts_selects_drafts
run test_pillar_mappings_and_unknown_dir_warning
run test_e2e_harness_and_package_json_select_all
run test_missing_v1_tag_fails_oasdiff_and_continues
run test_docs_only_diff
run test_ancestor_warning
run test_execution_reuses_binary_and_runs_all_steps_on_failure
run test_usage_unknown_ref_and_subdirectory
run test_packages_and_mobile_mappings
run test_mobile_integration_selection_and_binary_reuse
run test_drive_selection_and_execution
wait_all

if ((failures > 0)); then
    printf '%d pre-pr test(s) failed\n' "$failures" >&2
    exit 1
fi
echo "pre-pr tests passed"

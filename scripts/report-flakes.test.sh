#!/usr/bin/env bash
# Exercises scripts/report-flakes against fixture Go -json logs, Playwright JSON
# reports, shard status files, and a stateful stand-in `gh` CLI so parsing,
# canonical keys, shard-failure detection, exact-prefix deduplication,
# per-run idempotency, N/N regression tagging, --dry-run, and the >10 failure
# spam cap are verified with no network access. Run with `make test-report-flakes`.
set -euo pipefail

# Isolate tests from GitHub Actions runner env vars (e.g. GITHUB_REPOSITORY
# would otherwise populate --repo in the no-repo --dry-run test).
unset GITHUB_REPOSITORY GITHUB_RUN_ID GITHUB_SHA GITHUB_SERVER_URL

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/report-flakes"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/report-flakes-test.XXXXXX")
scratch=$(cd -- "$scratch" && pwd -P)
trap 'rm -rf -- "$scratch"' EXIT

# Stateful stand-in `gh` binary supporting `issue list`, `issue view`,
# `issue create`, and `issue comment` against $MOCK_GH_STATE and logging every
# call to $MOCK_GH_LOG.
mock_bin="$scratch/mock-bin"
mkdir -p "$mock_bin"
cat >"$mock_bin/gh" <<'EOF'
#!/usr/bin/env python3
import json
import os
import sys


def load_state(path: str) -> dict:
    if os.path.exists(path):
        with open(path, "r", encoding="utf-8") as fh:
            return json.load(fh)
    return {"next_number": 1, "issues": []}


def save_state(path: str, state: dict) -> None:
    tmp = path + ".tmp"
    with open(tmp, "w", encoding="utf-8") as fh:
        json.dump(state, fh, ensure_ascii=False, indent=2)
    os.replace(tmp, path)


def main() -> int:
    state_path = os.environ["MOCK_GH_STATE"]
    log_path = os.environ["MOCK_GH_LOG"]
    argv = sys.argv[1:]
    with open(log_path, "a", encoding="utf-8") as lfh:
        lfh.write(json.dumps(argv) + "\n")

    if len(argv) < 2 or argv[0] != "issue":
        print(f"mock gh: unsupported command: {argv}", file=sys.stderr)
        return 2

    sub = argv[1]
    rest = argv[2:]
    fail_sub = os.environ.get("MOCK_GH_FAIL_SUBCOMMAND", "")
    if fail_sub and sub == fail_sub:
        print(f"mock gh: injected failure for {sub}", file=sys.stderr)
        return 1
    state = load_state(state_path)

    if sub == "list":
        if "--search" in rest or "-S" in rest:
            print("mock gh: forbidden --search flag used", file=sys.stderr)
            return 2
        want_state = "open"
        want_labels = []
        limit = 30
        i = 0
        while i < len(rest):
            tok = rest[i]
            if tok == "--state":
                want_state = rest[i + 1]
                i += 2
            elif tok == "--label":
                want_labels.append(rest[i + 1])
                i += 2
            elif tok == "--limit":
                limit = int(rest[i + 1])
                i += 2
            elif tok in ("--repo", "-R", "--json"):
                i += 2
            else:
                i += 1
        out = []
        for iss in state["issues"]:
            if want_state != "all" and iss.get("state", "open") != want_state:
                continue
            iss_labels = set(iss.get("labels") or [])
            if any(lbl not in iss_labels for lbl in want_labels):
                continue
            out.append({"number": iss["number"], "title": iss["title"]})
        print(json.dumps(out[:limit]))
        return 0

    if sub == "view":
        number = int(rest[0])
        for iss in state["issues"]:
            if iss["number"] == number:
                print(
                    json.dumps(
                        {
                            "body": iss.get("body", ""),
                            "comments": iss.get("comments", []),
                        }
                    )
                )
                return 0
        print(f"mock gh: issue #{number} not found", file=sys.stderr)
        return 1

    if sub == "create":
        repo = "owner/repo"
        title = ""
        body = ""
        labels = []
        i = 0
        while i < len(rest):
            tok = rest[i]
            if tok in ("--repo", "-R"):
                repo = rest[i + 1]
                i += 2
            elif tok == "--title":
                title = rest[i + 1]
                i += 2
            elif tok == "--label":
                labels.append(rest[i + 1])
                i += 2
            elif tok == "--body":
                body = rest[i + 1]
                i += 2
            elif tok == "--body-file":
                with open(rest[i + 1], "r", encoding="utf-8") as bfh:
                    body = bfh.read()
                i += 2
            else:
                i += 1
        num = state["next_number"]
        state["next_number"] = num + 1
        state["issues"].append(
            {
                "number": num,
                "state": "open",
                "title": title,
                "labels": labels,
                "body": body,
                "comments": [],
            }
        )
        save_state(state_path, state)
        print(f"https://github.com/{repo}/issues/{num}")
        return 0

    if sub == "comment":
        number = int(rest[0])
        body = ""
        i = 1
        while i < len(rest):
            tok = rest[i]
            if tok in ("--repo", "-R"):
                i += 2
            elif tok == "--body":
                body = rest[i + 1]
                i += 2
            elif tok == "--body-file":
                with open(rest[i + 1], "r", encoding="utf-8") as bfh:
                    body = bfh.read()
                i += 2
            else:
                i += 1
        for iss in state["issues"]:
            if iss["number"] == number:
                iss.setdefault("comments", []).append({"body": body})
                save_state(state_path, state)
                return 0
        print(f"mock gh: issue #{number} not found", file=sys.stderr)
        return 1

    print(f"mock gh: unsupported subcommand: {sub}", file=sys.stderr)
    return 2


sys.exit(main())
EOF
chmod +x "$mock_bin/gh"

failures=0
current=""

fail() {
    printf 'FAIL %s: %s\n' "$current" "$*" >&2
    exit 1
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

init_case() {
    t="$scratch/$current"
    mkdir -p "$t"
    state_file="$t/gh_state.json"
    log_file="$t/gh_calls.log"
    printf '{"next_number":1,"issues":[]}\n' >"$state_file"
    : >"$log_file"
}

run_report() {
    PATH="$mock_bin:$PATH" \
        MOCK_GH_STATE="$state_file" \
        MOCK_GH_LOG="$log_file" \
        "$script" \
        --go-module github.com/tumbleweedlabs/outpost \
        --repo tumbleweedlabs/outpost \
        "$@"
}

py_eval() {
    python3 -I - "$state_file" "$log_file" "$1" <<'PY'
import json, sys
state_path, log_path, expr = sys.argv[1], sys.argv[2], sys.argv[3]
with open(state_path, "r", encoding="utf-8") as fh:
    state = json.load(fh)
with open(log_path, "r", encoding="utf-8") as fh:
    calls = [json.loads(line) for line in fh if line.strip()]
issues = state["issues"]
by_num = {i["number"]: i for i in issues}
by_title = {i["title"]: i for i in issues}
val = eval(expr, {"__builtins__": __builtins__}, {
    "state": state,
    "issues": issues,
    "by_num": by_num,
    "by_title": by_title,
    "calls": calls,
})
if isinstance(val, (dict, list)):
    print(json.dumps(val))
else:
    print(val)
PY
}

# 1. Passing run produces zero issues and does not invoke gh at all.
test_no_failures_skips_gh() {
    init_case
    cat >"$t/go-rest-1.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/id"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/id","Output":"-test.shuffle 12345\n"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/id","Test":"TestNewID"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/id","Test":"TestNewID"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/id"}
EOF
    cat >"$t/e2e-1.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "login.e2e.ts",
      "file": "login.e2e.ts",
      "specs": [
        {
          "title": "signs in",
          "ok": true,
          "tests": [
            {"status": "expected", "results": [{"status": "passed"}]},
            {"status": "expected", "results": [{"status": "passed"}]}
          ]
        }
      ]
    }
  ],
  "errors": []
}
EOF
    cat >"$t/status.json" <<'EOF'
{"suite":"e2e","shard":"1/10","status":"success","exit_code":0,"report":"e2e-1.playwright.json"}
EOF
    out=$(run_report --run-id 100 --go-log "$t/go-rest-1.go.json" --shard-status "$t/status.json")
    assert_contains "$out" "no test or shard failures detected"
    assert_eq "$(py_eval 'len(calls)')" "0"
    assert_eq "$(py_eval 'len(issues)')" "0"
}

# 2. Go -json parsing: merges parent + nested failing subtests, captures shuffle
# seed, and distinguishes intermittent flake (1/2) from real regression (2/2).
test_go_subtests_seed_and_regression_flag() {
    init_case
    cat >"$t/go-app-1.go.json" <<'EOF'
go-test-shard: slice 1/4 runs 2 tests
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/calendar"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Output":"-test.shuffle 1797212834059943000\n"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1/deep"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1/deep","Output":"    sync_test.go:42: assertion mismatch\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1/deep"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak","Output":"    break_test.go:11: expected 200 got 500\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync/sub1"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestCalendarSync"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak","Output":"    break_test.go:11: expected 200 got 500\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar","Test":"TestHardBreak"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/calendar"}
EOF
    run_report --run-id 1001 --sha deadbeef --run-url https://github.com/tumbleweedlabs/outpost/actions/runs/1001 \
        --go-log "$t/go-app-1.go.json" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "2"
    assert_eq "$(py_eval 'issues[0]["title"]')" "Flaky test: internal/calendar.TestCalendarSync"
    assert_eq "$(py_eval 'issues[1]["title"]')" "Flaky test: internal/calendar.TestHardBreak"
    assert_eq "$(py_eval 'issues[0]["labels"]')" '["bug", "needs-triage"]'

    body0=$(py_eval 'issues[0]["body"]')
    assert_contains "$body0" "Intermittent flake (failed 1/2 repeats)"
    assert_contains "$body0" "1797212834059943000"
    assert_contains "$body0" "\`sub1/deep\`"
    assert_contains "$body0" "assertion mismatch"
    assert_contains "$body0" "<!-- flake-run:1001:internal/calendar.TestCalendarSync -->"
    assert_not_contains "$body0" "Likely real regression"

    body1=$(py_eval 'issues[1]["body"]')
    assert_contains "$body1" "Likely real regression on \`main\`"
    assert_contains "$body1" "failed 2/2 repeats"
    assert_contains "$body1" "<!-- flake-run:1001:internal/calendar.TestHardBreak -->"
}

# 3. Go package-level panic (no Test field), timeout while test is running, and
# build-fail are all handled without dropping failures.
test_go_package_panic_timeout_and_build_fail() {
    init_case
    cat >"$t/go-rest-1.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/db"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/db","Output":"panic: TestMain boom\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/db"}
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/jobs"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/jobs","Test":"TestStuckWorker"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/jobs","Test":"TestStuckWorker","Output":"panic: test timed out after 30m0s\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/jobs"}
{"Action":"build-output","ImportPath":"github.com/tumbleweedlabs/outpost/internal/broken [github.com/tumbleweedlabs/outpost/internal/broken.test]","Output":"internal/broken/x_test.go:4:2: undefined: missingSym\n"}
{"Action":"build-fail","ImportPath":"github.com/tumbleweedlabs/outpost/internal/broken [github.com/tumbleweedlabs/outpost/internal/broken.test]"}
EOF
    run_report --run-id 1002 --go-log "$t/go-rest-1.go.json" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "3"
    assert_eq "$(py_eval '"Flaky test: internal/db (package)" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: internal/broken (package)" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: internal/jobs.TestStuckWorker" in by_title')" "True"

    db_body=$(py_eval 'by_title["Flaky test: internal/db (package)"]["body"]')
    assert_contains "$db_body" "panic: TestMain boom"
    assert_contains "$db_body" "<!-- flake-run:1002:internal/db (package) -->"

    broken_body=$(py_eval 'by_title["Flaky test: internal/broken (package)"]["body"]')
    assert_contains "$broken_body" "undefined: missingSym"

    stuck_body=$(py_eval 'by_title["Flaky test: internal/jobs.TestStuckWorker"]["body"]')
    assert_contains "$stuck_body" "test timed out after 30m0s"
}

# 4. Separate go-app shards testing the same package preserve each shard's own
# -test.shuffle seed without clobbering.
test_go_per_shard_seeds_isolated() {
    init_case
    cat >"$t/go-app-1.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/app","Output":"-test.shuffle 111111\n"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestAlpha"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestAlpha"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    cat >"$t/go-app-2.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/app","Output":"-test.shuffle 222222\n"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestBeta"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestBeta"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    run_report --run-id 1003 --go-log "$t/go-app-1.go.json" --go-log "$t/go-app-2.go.json" >/dev/null

    alpha_body=$(py_eval 'by_title["Flaky test: internal/app.TestAlpha"]["body"]')
    beta_body=$(py_eval 'by_title["Flaky test: internal/app.TestBeta"]["body"]')
    assert_contains "$alpha_body" "111111"
    assert_not_contains "$alpha_body" "222222"
    assert_contains "$beta_body" "222222"
    assert_not_contains "$beta_body" "111111"
}

# 5. Playwright JSON parsing: canonical keys with no line numbers, nested
# describes, path normalization, ANSI stripping, and 1/3 flake vs 3/3 regression.
test_playwright_keys_nested_describes_and_regression() {
    init_case
    cat >"$t/e2e-1.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "admin-users.e2e.ts",
      "file": "admin-users.e2e.ts",
      "line": 0,
      "column": 0,
      "suites": [
        {
          "title": "Users & invites",
          "file": "admin-users.e2e.ts",
          "line": 12,
          "column": 6,
          "suites": [
            {
              "title": "desktop",
              "file": "admin-users.e2e.ts",
              "line": 20,
              "column": 8,
              "specs": [
                {
                  "title": "restores focus",
                  "file": "admin-users.e2e.ts",
                  "line": 42,
                  "column": 3,
                  "ok": false,
                  "tests": [
                    {
                      "status": "unexpected",
                      "results": [
                        {
                          "status": "failed",
                          "errors": [{"stack": "\u001b[31mError: expected focus\u001b[0m"}]
                        }
                      ]
                    },
                    {
                      "status": "unexpected",
                      "results": [{"status": "failed", "errors": [{"message": "expected focus"}]}]
                    },
                    {
                      "status": "unexpected",
                      "results": [{"status": "failed", "errors": [{"message": "expected focus"}]}]
                    }
                  ]
                }
              ]
            }
          ]
        }
      ]
    },
    {
      "title": "/home/runner/work/outpost/outpost/web/e2e/shortcuts.e2e.ts",
      "file": "/home/runner/work/outpost/outpost/web/e2e/shortcuts.e2e.ts",
      "specs": [
        {
          "title": "opens note on n",
          "line": 781,
          "column": 5,
          "ok": false,
          "tests": [
            {"status": "expected", "results": [{"status": "passed"}]},
            {"status": "unexpected", "results": [{"status": "timedOut", "error": {"message": "Timeout 15000ms"}}]},
            {"status": "expected", "results": [{"status": "passed"}]}
          ]
        }
      ]
    }
  ],
  "errors": []
}
EOF
    run_report --run-id 1004 --playwright-json "$t/e2e-1.playwright.json" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "2"
    expected_nested="Flaky test: web/e2e/admin-users.e2e.ts › Users & invites › desktop › restores focus"
    expected_flat="Flaky test: web/e2e/shortcuts.e2e.ts › opens note on n"
    assert_eq "$(py_eval "'''$expected_nested''' in by_title")" "True"
    assert_eq "$(py_eval "'''$expected_flat''' in by_title")" "True"

    nested_body=$(py_eval "by_title['''$expected_nested''']['body']")
    assert_contains "$nested_body" "Likely real regression on \`main\`"
    assert_contains "$nested_body" "failed 3/3 repeats"
    assert_contains "$nested_body" "Error: expected focus"
    assert_not_contains "$nested_body" $'\x1b['
    assert_not_contains "$nested_body" ":42"
    assert_contains "$nested_body" "<!-- flake-run:1004:web/e2e/admin-users.e2e.ts › Users & invites › desktop › restores focus -->"

    flat_body=$(py_eval "by_title['''$expected_flat''']['body']")
    assert_contains "$flat_body" "Intermittent flake (failed 1/3 repeats)"
    assert_contains "$flat_body" "Timeout 15000ms"
    assert_not_contains "$flat_body" ":781"
}

# 6. Failed shards/slices with no test report (missing file, cancellation,
# malformed JSON, missing expected shard, failed job with zero artifacts) emit
# infrastructure/slice-failure items; failed shard WITH a parsed test failure
# does not double-report an infra failure.
test_missing_report_shard_and_job_failures() {
    init_case
    mkdir -p "$t/artifacts/e2e-3" "$t/artifacts/go-app-2" "$t/artifacts/e2e-4" "$t/artifacts/go-rest-1" "$t/artifacts/go-app-1"

    # Missing report file referenced by failed shard.
    cat >"$t/artifacts/e2e-3/status.json" <<'EOF'
{"suite":"e2e","shard":"3/10","status":"failure","exit_code":1,"report":"e2e-3.playwright.json","reason":"globalSetup crashed"}
EOF

    # Cancelled shard with no report at all.
    cat >"$t/artifacts/go-app-2/status.json" <<'EOF'
{"suite":"go-app","shard":"2/4","status":"cancelled"}
EOF

    # Failed shard with malformed Playwright JSON.
    printf '{not valid json\n' >"$t/artifacts/e2e-4/e2e-4.playwright.json"
    cat >"$t/artifacts/e2e-4/status.json" <<'EOF'
{"suite":"e2e","shard":"4/10","status":"failure","exit_code":1,"report":"e2e-4.playwright.json"}
EOF

    # Passing go-rest 1/2 while expecting 2 shards -> 2/2 is missing.
    cat >"$t/artifacts/go-rest-1/status.json" <<'EOF'
{"suite":"go-rest","shard":"1/2","status":"success","exit_code":0}
EOF

    # Failed go-app 1/4 WITH a real test failure -> should report test only, NOT infra/go-app/1/4.
    cat >"$t/artifacts/go-app-1/go-app-1.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestRealFail"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestRealFail"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    cat >"$t/artifacts/go-app-1/status.json" <<'EOF'
{"suite":"go-app","shard":"1/4","status":"failure","exit_code":1,"report":"go-app-1.go.json"}
EOF

    run_report --run-id 1005 \
        --artifacts-dir "$t/artifacts" \
        --expect-shards "go-rest=2" \
        --job-result "e2e-orphan=failure" \
        --job-result "go-app=failure" >/dev/null

    assert_eq "$(py_eval '"Flaky test: infra/e2e/3/10" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/go-app/2/4" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/e2e/4/10" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/go-rest/2/2" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/e2e-orphan" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: internal/app.TestRealFail" in by_title')" "True"
    # go-app had failures already recorded, so no generic infra/go-app or infra/go-app/1/4.
    assert_eq "$(py_eval '"Flaky test: infra/go-app" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: infra/go-app/1/4" in by_title')" "False"

    e2e3_body=$(py_eval 'by_title["Flaky test: infra/e2e/3/10"]["body"]')
    assert_contains "$e2e3_body" "globalSetup crashed"
    assert_contains "$e2e3_body" "<!-- flake-run:1005:infra/e2e/3/10 -->"

    e2e4_body=$(py_eval 'by_title["Flaky test: infra/e2e/4/10"]["body"]')
    assert_contains "$e2e4_body" "malformed Playwright JSON"
}

# 7. Exact-prefix deduplication via `gh issue list --state open --label bug
# --json number,title --limit 200` (no search), avoiding partial-word collisions.
test_exact_prefix_dedupe_no_collision() {
    init_case
    cat >"$state_file" <<'EOF'
{
  "next_number": 30,
  "issues": [
    {
      "number": 10,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestSyncExtra",
      "body": "different test",
      "comments": []
    },
    {
      "number": 11,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestSync — intermittent CI timeout",
      "body": "suffixed open issue",
      "comments": []
    },
    {
      "number": 12,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestSync",
      "body": "exact match open issue",
      "comments": []
    },
    {
      "number": 20,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: web/e2e/notes.e2e.ts › Editor › saves draft and closes",
      "body": "different e2e test",
      "comments": []
    },
    {
      "number": 21,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: web/e2e/notes.e2e.ts › Editor › saves draft — toolbar race",
      "body": "suffixed e2e issue",
      "comments": []
    },
    {
      "number": 22,
      "state": "closed",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestClosed",
      "body": "closed issue must not match",
      "comments": []
    }
  ]
}
EOF
    cat >"$t/go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSync"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSync"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestClosed"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestClosed"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    cat >"$t/pw.json" <<'EOF'
{
  "suites": [
    {
      "title": "notes.e2e.ts",
      "file": "notes.e2e.ts",
      "suites": [
        {
          "title": "Editor",
          "file": "notes.e2e.ts",
          "specs": [
            {
              "title": "saves draft",
              "ok": false,
              "tests": [
                {"status": "unexpected", "results": [{"status": "failed", "error": {"message": "boom"}}]},
                {"status": "expected", "results": [{"status": "passed"}]}
              ]
            }
          ]
        }
      ]
    }
  ]
}
EOF
    # Also verify `uploads` does NOT match `uploads (drag and drop)` (non-em-dash separator).
    cat >"$t/pw_uploads.json" <<'EOF'
{
  "suites": [
    {
      "title": "drive.e2e.ts",
      "file": "drive.e2e.ts",
      "specs": [
        {
          "title": "uploads",
          "ok": false,
          "tests": [
            {"status": "unexpected", "results": [{"status": "failed", "error": {"message": "upload err"}}]},
            {"status": "expected", "results": [{"status": "passed"}]}
          ]
        }
      ]
    }
  ]
}
EOF
    python3 -I - "$state_file" <<'PY'
import json, sys
with open(sys.argv[1], "r", encoding="utf-8") as fh:
    st = json.load(fh)
st["issues"].append({
    "number": 23,
    "state": "open",
    "labels": ["bug"],
    "title": "Flaky test: web/e2e/drive.e2e.ts › uploads (drag and drop)",
    "body": "different test with parens",
    "comments": [],
})
with open(sys.argv[1], "w", encoding="utf-8") as fh:
    json.dump(st, fh)
PY
    run_report --run-id 2001 --go-log "$t/go.json" --playwright-json "$t/pw.json" --playwright-json "$t/pw_uploads.json" >/dev/null

    # Exact-prefix list call used --state open --label bug --json number,title --limit 200.
    list_call=$(py_eval 'calls[0]')
    assert_contains "$list_call" '"--state", "open"'
    assert_contains "$list_call" '"--label", "bug"'
    assert_contains "$list_call" '"--json", "number,title"'
    assert_contains "$list_call" '"--limit", "200"'

    # TestSync matched exact #12 (not #10 TestSyncExtra, and preferred #12 over suffixed #11).
    assert_eq "$(py_eval 'len(by_num[10]["comments"])')" "0"
    assert_eq "$(py_eval 'len(by_num[11]["comments"])')" "0"
    assert_eq "$(py_eval 'len(by_num[12]["comments"])')" "1"

    # Playwright "saves draft" matched suffixed #21 (not #20 "saves draft and closes").
    assert_eq "$(py_eval 'len(by_num[20]["comments"])')" "0"
    assert_eq "$(py_eval 'len(by_num[21]["comments"])')" "1"

    # Playwright "uploads" did NOT match #23 "uploads (drag and drop)" and created a new issue.
    assert_eq "$(py_eval 'len(by_num[23]["comments"])')" "0"
    assert_eq "$(py_eval '"Flaky test: web/e2e/drive.e2e.ts › uploads" in by_title')" "True"

    # Closed #22 was ignored, so TestClosed opened a fresh issue #30.
    assert_eq "$(py_eval '30 in by_num')" "True"
    assert_eq "$(py_eval 'by_num[30]["title"]')" "Flaky test: internal/app.TestClosed"
}

# 8. Strict idempotency via <!-- flake-run:<run_id>:<key> --> in both body and
# comments across reruns.
test_idempotent_rerun_body_and_comments() {
    init_case
    cat >"$t/go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/mail"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestSnooze"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestSnooze"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestSnooze"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/mail","Test":"TestSnooze"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/mail"}
EOF
    # First run creates issue #1 with marker in body.
    run_report --run-id 555 --go-log "$t/go.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "0"
    assert_contains "$(py_eval 'by_num[1]["body"]')" "<!-- flake-run:555:internal/mail.TestSnooze -->"

    # Rerun with same run-id skips posting (marker already in body).
    out=$(run_report --run-id 555 --go-log "$t/go.json")
    assert_contains "$out" "skip #1"
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "0"

    # Next night with new run-id posts one comment containing the new marker.
    run_report --run-id 556 --go-log "$t/go.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "1"
    assert_contains "$(py_eval 'by_num[1]["comments"][0]["body"]')" "<!-- flake-run:556:internal/mail.TestSnooze -->"

    # Rerun of run 556 skips posting (marker already in comments).
    out=$(run_report --run-id 556 --go-log "$t/go.json")
    assert_contains "$out" "skip #1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "1"
}

# 9. Mass-failure spam guard: 10 distinct failures file 10 individual issues;
# >10 (11+) distinct failures open or update ONE summary issue (also idempotent).
test_mass_failure_spam_guard() {
    init_case
    # First check boundary: exactly 10 failures -> 10 individual issues.
    : >"$t/ten.go.json"
    printf '{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}\n' >>"$t/ten.go.json"
    for i in 1 2 3 4 5 6 7 8 9 10; do
        printf '{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTen%d"}\n' "$i" >>"$t/ten.go.json"
        printf '{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTen%d"}\n' "$i" >>"$t/ten.go.json"
    done
    printf '{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}\n' >>"$t/ten.go.json"

    run_report --run-id 700 --go-log "$t/ten.go.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "10"

    # Reset state and test 11 distinct failures -> 1 single mass-failure summary issue.
    printf '{"next_number":1,"issues":[]}\n' >"$state_file"
    : >"$log_file"
    cp "$t/ten.go.json" "$t/eleven.go.json"
    {
        printf '{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}\n'
        printf '{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestEleven"}\n'
        printf '{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestEleven"}\n'
        printf '{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}\n'
    } >>"$t/eleven.go.json"

    run_report --run-id 777 --go-log "$t/eleven.go.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'by_num[1]["title"]')" "Flaky test: nightly mass failure"
    summary_body=$(py_eval 'by_num[1]["body"]')
    assert_contains "$summary_body" "11 distinct failures"
    assert_contains "$summary_body" "internal/app.TestTen1"
    assert_contains "$summary_body" "internal/drive.TestEleven"
    assert_contains "$summary_body" "<!-- flake-run:777:nightly-mass-failure -->"

    # Rerun of mass failure with same run-id is strictly idempotent.
    out=$(run_report --run-id 777 --go-log "$t/eleven.go.json")
    assert_contains "$out" "skip #1"
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "0"

    # Next mass-failure run updates the existing summary issue via comment.
    run_report --run-id 778 --go-log "$t/eleven.go.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "1"
    assert_eq "$(py_eval 'len(by_num[1]["comments"])')" "1"
    assert_contains "$(py_eval 'by_num[1]["comments"][0]["body"]')" "<!-- flake-run:778:nightly-mass-failure -->"
}

# 10. --dry-run prints planned create/comment/skip actions and never writes.
test_dry_run_never_writes() {
    init_case
    cat >"$state_file" <<'EOF'
{
  "next_number": 50,
  "issues": [
    {
      "number": 41,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestCommentMe",
      "body": "previous failure",
      "comments": []
    },
    {
      "number": 42,
      "state": "open",
      "labels": ["bug"],
      "title": "Flaky test: internal/app.TestSkipMe",
      "body": "already logged\n<!-- flake-run:888:internal/app.TestSkipMe -->",
      "comments": []
    }
  ]
}
EOF
    cat >"$t/go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestCreateMe"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestCreateMe"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestCommentMe"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestCommentMe"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSkipMe"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestSkipMe"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    out=$(run_report --run-id 888 --dry-run --go-log "$t/go.json")
    assert_contains "$out" "[dry-run] create: Flaky test: internal/app.TestCreateMe"
    assert_contains "$out" "[dry-run] comment #41: Flaky test: internal/app.TestCommentMe"
    assert_contains "$out" "[dry-run] skip #42: Flaky test: internal/app.TestSkipMe"

    # Verify zero create/comment calls reached mock gh.
    write_calls=$(py_eval 'sum(1 for c in calls if len(c) >= 2 and c[1] in ("create", "comment"))')
    assert_eq "$write_calls" "0"
    assert_eq "$(py_eval 'len(issues)')" "2"
    assert_eq "$(py_eval 'len(by_num[41]["comments"])')" "0"

    # Also confirm --dry-run without --repo works with zero gh calls at all.
    : >"$log_file"
    out_norepo=$(PATH="$mock_bin:$PATH" MOCK_GH_STATE="$state_file" MOCK_GH_LOG="$log_file" \
        "$script" --go-module github.com/tumbleweedlabs/outpost --run-id 889 --dry-run --go-log "$t/go.json" 2>&1)
    assert_contains "$out_norepo" "[dry-run] create: Flaky test: internal/app.TestCreateMe"
    assert_eq "$(py_eval 'len(calls)')" "0"
}

# 11. --artifacts-dir discovery deduplicates files also passed explicitly so
# repeat counts are never double-counted.
test_artifacts_dir_no_double_parse() {
    init_case
    mkdir -p "$t/dl/nightly-go-app-1"
    cat >"$t/dl/nightly-go-app-1/go-app-1.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOnce"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOnce"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOnce"}
{"Action":"pass","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOnce"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    cat >"$t/dl/nightly-go-app-1/status.json" <<'EOF'
{"suite":"go-app","shard":"1/4","status":"failure","exit_code":1,"report":"go-app-1.go.json"}
EOF
    run_report --run-id 999 \
        --artifacts-dir "$t/dl" \
        --go-log "$t/dl/nightly-go-app-1/go-app-1.go.json" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "1"
    body=$(py_eval 'by_num[1]["body"]')
    assert_contains "$body" "failed 1/2 repeats"
    assert_contains "$body" "\`go-app 1/4\`"
}

# 12. Go timeout or panic with paused t.Parallel() tests blames ONLY the hung
# or panicking test (never paused parallel tests) and flags the abort as a
# likely real regression on main.
test_go_parallel_timeout_and_panic_blame() {
    init_case
    cat >"$t/timeout.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestP1"}
{"Action":"pause","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestP1"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestP2"}
{"Action":"pause","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestP2"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestHang"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestHang","Output":"panic: test timed out after 30m0s\n"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestHang","Output":"\trunning tests:\n"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestHang","Output":"\t\tTestHang (30m0s)\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    cat >"$t/panic.go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestP3"}
{"Action":"pause","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestP3"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestBoom"}
{"Action":"output","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestBoom","Output":"panic: nil pointer dereference [recovered, repanicked]\n"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/drive","Test":"TestBoom"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/drive"}
EOF
    run_report --run-id 1101 --go-log "$t/timeout.go.json" --go-log "$t/panic.go.json" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "2"
    assert_eq "$(py_eval '"Flaky test: internal/app.TestHang" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: internal/drive.TestBoom" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: internal/app.TestP1" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: internal/app.TestP2" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: internal/drive.TestP3" in by_title')" "False"

    hang_body=$(py_eval 'by_title["Flaky test: internal/app.TestHang"]["body"]')
    assert_contains "$hang_body" "Likely real regression on \`main\`"
    assert_contains "$hang_body" "panic/timeout"

    boom_body=$(py_eval 'by_title["Flaky test: internal/drive.TestBoom"]["body"]')
    assert_contains "$boom_body" "Likely real regression on \`main\`"
}

# 13. Playwright interrupted results, global error key consistency, standalone
# corrupt Go log, and string exit_code in status.json.
test_playwright_interrupted_global_error_and_corrupt_go_log() {
    init_case
    mkdir -p "$t/art/e2e-5" "$t/art/e2e-6" "$t/art/go-rest-3"

    # Interrupted Playwright shard should emit ONE infra/e2e/5/10 item, NOT blame TestInnocent.
    cat >"$t/art/e2e-5/e2e-5.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "mail.e2e.ts",
      "file": "mail.e2e.ts",
      "specs": [
        {
          "title": "reads inbox",
          "ok": false,
          "tests": [
            {"status": "unexpected", "results": [{"status": "interrupted"}]}
          ]
        }
      ]
    }
  ],
  "errors": []
}
EOF
    cat >"$t/art/e2e-5/status.json" <<'EOF'
{"suite":"e2e","shard":"5/10","status":"cancelled","exit_code":"143","report":"e2e-5.playwright.json"}
EOF

    # Playwright global error uses canonical infra/e2e/6/10 key (no spaces).
    cat >"$t/art/e2e-6/e2e-6.playwright.json" <<'EOF'
{
  "suites": [],
  "errors": [{"message": "Error: globalSetup failed to start outpost"}]
}
EOF
    cat >"$t/art/e2e-6/status.json" <<'EOF'
{"suite":"e2e","shard":"6/10","status":"failure","exit_code":"1","report":"e2e-6.playwright.json"}
EOF

    # String exit_code "1" alone (without status field) marks shard as failed.
    cat >"$t/art/go-rest-3/status.json" <<'EOF'
{"suite":"go-rest","shard":"3/4","exit_code":"1"}
EOF

    # Standalone Go log with no JSON events emits infra failure instead of silent 0.
    printf 'fatal: go toolchain failed before emitting json\n' >"$t/bad-go.json"

    run_report --run-id 1102 --artifacts-dir "$t/art" --go-log "$t/bad-go.json" >/dev/null

    assert_eq "$(py_eval '"Flaky test: web/e2e/mail.e2e.ts › reads inbox" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: infra/e2e/5/10" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/e2e/6/10" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/go-rest/3/4" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/go/bad-go.json" in by_title')" "True"
    assert_contains "$(py_eval 'by_title["Flaky test: infra/e2e/5/10"]["body"]')" "interrupted"
    assert_contains "$(py_eval 'by_title["Flaky test: infra/go/bad-go.json"]["body"]')" "go toolchain failed"
}

# 14. Failed gh issue create exits non-zero while still attempting all items.
test_gh_write_failure_exits_nonzero() {
    init_case
    cat >"$t/go.json" <<'EOF'
{"Action":"start","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOne"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestOne"}
{"Action":"run","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTwo"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app","Test":"TestTwo"}
{"Action":"fail","Package":"github.com/tumbleweedlabs/outpost/internal/app"}
EOF
    rc=0
    MOCK_GH_FAIL_SUBCOMMAND=create run_report --run-id 1103 --go-log "$t/go.json" >/dev/null 2>&1 || rc=$?
    assert_eq "$rc" "1"
    create_calls=$(py_eval 'sum(1 for c in calls if len(c) >= 2 and c[1] == "create")')
    assert_eq "$create_calls" "2"
}

# 15. Playwright --repeat-each repeats distributed across shards aggregate into failed/N.
test_playwright_cross_shard_repeat_aggregation() {
    init_case
    mkdir -p "$t/dl/flake-e2e-3" "$t/dl/flake-e2e-7" "$t/dl/flake-e2e-10"

    # Shard 3: FlakyTest fails (1/3), MixedTest has 1 pass + 1 fail on same shard,
    # BrokenTest fails (1/3), CleanTest passes.
    cat >"$t/dl/flake-e2e-3/e2e-3.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "tasks-reminders.e2e.ts",
      "file": "tasks-reminders.e2e.ts",
      "specs": [
        {
          "title": "flaky across shards",
          "ok": false,
          "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": "dialog timeout"}}]}]
        },
        {
          "title": "mixed same shard and cross shard",
          "ok": false,
          "tests": [
            {"status": "expected", "results": [{"status": "passed"}]},
            {"status": "unexpected", "results": [{"status": "failed", "error": {"message": "second repeat failed"}}]}
          ]
        },
        {
          "title": "broken on every shard",
          "ok": false,
          "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": "hard crash"}}]}]
        },
        {
          "title": "always passes",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed"}]}]
        }
      ]
    }
  ]
}
EOF
    cat >"$t/dl/flake-e2e-3/status.json" <<'EOF'
{"suite":"e2e","shard":"3/10","status":"failure","exit_code":1,"report":"e2e-3.playwright.json","kind":"playwright"}
EOF

    # Shard 7: FlakyTest passes, MixedTest passes (now 1/3 total), BrokenTest fails (2/3).
    cat >"$t/dl/flake-e2e-7/e2e-7.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "tasks-reminders.e2e.ts",
      "file": "tasks-reminders.e2e.ts",
      "specs": [
        {
          "title": "flaky across shards",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed"}]}]
        },
        {
          "title": "mixed same shard and cross shard",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed"}]}]
        },
        {
          "title": "broken on every shard",
          "ok": false,
          "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": "hard crash"}}]}]
        }
      ]
    }
  ]
}
EOF
    cat >"$t/dl/flake-e2e-7/status.json" <<'EOF'
{"suite":"e2e","shard":"7/10","status":"failure","exit_code":1,"report":"e2e-7.playwright.json","kind":"playwright"}
EOF

    # Shard 10: FlakyTest passes, BrokenTest fails (3/3).
    cat >"$t/dl/flake-e2e-10/e2e-10.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "tasks-reminders.e2e.ts",
      "file": "tasks-reminders.e2e.ts",
      "specs": [
        {
          "title": "flaky across shards",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed"}]}]
        },
        {
          "title": "broken on every shard",
          "ok": false,
          "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": "hard crash"}}]}]
        }
      ]
    }
  ]
}
EOF
    cat >"$t/dl/flake-e2e-10/status.json" <<'EOF'
{"suite":"e2e","shard":"10/10","status":"failure","exit_code":1,"report":"e2e-10.playwright.json","kind":"playwright"}
EOF

    # Standalone --playwright-json (no status.json) with a passing repeat for
    # a test that failed in another standalone report.
    cat >"$t/standalone-fail.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "mail-html.e2e.ts",
      "file": "mail-html.e2e.ts",
      "specs": [
        {
          "title": "standalone cross file flake",
          "ok": false,
          "tests": [{"status": "unexpected", "results": [{"status": "failed", "error": {"message": "reload timeout"}}]}]
        }
      ]
    }
  ]
}
EOF
    cat >"$t/standalone-pass.playwright.json" <<'EOF'
{
  "suites": [
    {
      "title": "mail-html.e2e.ts",
      "file": "mail-html.e2e.ts",
      "specs": [
        {
          "title": "standalone cross file flake",
          "ok": true,
          "tests": [{"status": "expected", "results": [{"status": "passed"}]}]
        }
      ]
    }
  ]
}
EOF

    run_report --run-id 1104 --artifacts-dir "$t/dl" \
        --playwright-json "$t/standalone-fail.playwright.json" \
        --playwright-json "$t/standalone-pass.playwright.json" >/dev/null
    assert_eq "$(py_eval 'len(issues)')" "4"

    flaky_body=$(py_eval 'by_title["Flaky test: web/e2e/tasks-reminders.e2e.ts › flaky across shards"]["body"]')
    assert_contains "$flaky_body" "Intermittent flake (failed 1/3 repeats)"
    assert_contains "$flaky_body" "1/3 failed"
    # Passing shards (7/10, 10/10) should not clutter the failing shard list.
    assert_contains "$flaky_body" "\`e2e 3/10\`"
    assert_not_contains "$flaky_body" 'e2e 7/10'
    assert_not_contains "$flaky_body" 'e2e 10/10'

    mixed_body=$(py_eval 'by_title["Flaky test: web/e2e/tasks-reminders.e2e.ts › mixed same shard and cross shard"]["body"]')
    assert_contains "$mixed_body" "Intermittent flake (failed 1/3 repeats)"
    assert_contains "$mixed_body" "1/3 failed"
    assert_contains "$mixed_body" "\`e2e 3/10\`"
    assert_not_contains "$mixed_body" 'e2e 7/10'

    broken_body=$(py_eval 'by_title["Flaky test: web/e2e/tasks-reminders.e2e.ts › broken on every shard"]["body"]')
    assert_contains "$broken_body" "Likely real regression on \`main\` (failed 3/3 repeats)"
    assert_contains "$broken_body" "3/3 failed"

    standalone_body=$(py_eval 'by_title["Flaky test: web/e2e/mail-html.e2e.ts › standalone cross file flake"]["body"]')
    assert_contains "$standalone_body" "Intermittent flake (failed 1/2 repeats)"
    assert_contains "$standalone_body" "1/2 failed"
}

# 16. Maestro JUnit XML parsing: platform-scoped canonical keys (iOS vs Android),
# passing XML skips gh, failure details + ANSI stripping + reproduce hint,
# cross-run flake (1/2) vs regression (2/2), and exact-prefix deduplication.
test_maestro_junit_parsing_and_repeat_aggregation() {
    init_case

    # Passing iOS JUnit XML should produce zero issues and zero gh calls.
    cat >"$t/pass-ios.maestro.xml" <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="mobile-e2e-ios" device="iPhone 16 Pro" tests="2" failures="0" time="45.2">
    <testcase id="01-auth-https-signin" name="01-auth-https-signin" classname="01-auth-https-signin" file="mobile/maestro/01-auth-https-signin.yaml" time="25.0" status="SUCCESS">
      <properties>
        <property name="tags" value="showcase,compat-smoke"/>
      </properties>
    </testcase>
    <testcase id="02-six-app-navigation" name="02-six-app-navigation" classname="02-six-app-navigation" file="mobile/maestro/02-six-app-navigation.yaml" time="20.2" status="SUCCESS"/>
  </testsuite>
</testsuites>
EOF
    out=$(run_report --run-id 1200 --maestro-junit "$t/pass-ios.maestro.xml")
    assert_contains "$out" "no test or shard failures detected"
    assert_eq "$(py_eval 'len(calls)')" "0"
    assert_eq "$(py_eval 'len(issues)')" "0"

    # Failing iOS + Android JUnit reports discovered via --artifacts-dir with status.json.
    # - 05-app-lock fails on iOS (1/1) while passing on Android -> must stay iOS-only (no cross-platform pass bleed).
    # - 01-auth-https-signin fails on Android run 1 and passes on Android run 2 -> 1/2 Intermittent flake.
    # - 03-unified-search fails on Android run 1 AND run 2 -> 2/2 Likely real regression.
    mkdir -p "$t/art/flake-mobile-e2e-ios" "$t/art/flake-mobile-e2e-android-1" "$t/art/flake-mobile-e2e-android-2"

    cat >"$t/art/flake-mobile-e2e-ios/maestro-junit.xml" <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="mobile-e2e-ios" device="iPhone 16 Pro" tests="2" failures="1" time="90.0">
    <testcase id="01-auth-https-signin" name="01-auth-https-signin" classname="01-auth-https-signin" file="/Users/runner/work/outpost/outpost/mobile/maestro/01-auth-https-signin.yaml" time="30.0" status="SUCCESS"/>
    <testcase id="05-app-lock" name="05-app-lock" classname="05-app-lock" file="/Users/runner/work/outpost/outpost/mobile/maestro/05-app-lock.yaml" time="60.0" status="ERROR">
      <failure type="AssertionError" message="Element not visible: app-lock-shield">Assertion is false: &#27;[31m"app-lock-shield" is visible&#27;[0m</failure>
    </testcase>
  </testsuite>
</testsuites>
EOF
    cat >"$t/art/flake-mobile-e2e-ios/status.json" <<'EOF'
{"suite":"mobile-e2e-ios","status":"failure","exit_code":1,"report":"maestro-junit.xml","kind":"maestro","platform":"ios"}
EOF

    cat >"$t/art/flake-mobile-e2e-android-1/maestro-junit.xml" <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<testsuite name="mobile-e2e-android" device="emulator-5554" tests="3" failures="2" time="110.0">
  <testcase id="01-auth-https-signin" name="01-auth-https-signin" classname="01-auth-https-signin" time="40.0" status="ERROR">
    <failure>Timed out waiting for "Sign in to Outpost"</failure>
  </testcase>
  <testcase id="03-unified-search" name="03-unified-search" classname="03-unified-search" time="35.0" status="ERROR">
    <error message="No search result matched Kyoto">Search results list remained empty</error>
  </testcase>
  <testcase id="05-app-lock" name="05-app-lock" classname="05-app-lock" time="35.0" status="SUCCESS"/>
</testsuite>
EOF
    cat >"$t/art/flake-mobile-e2e-android-1/status.json" <<'EOF'
{"suite":"mobile-e2e-android","shard":"1/2","status":"failure","exit_code":1,"report":"maestro-junit.xml","kind":"maestro","platform":"android"}
EOF

    cat >"$t/art/flake-mobile-e2e-android-2/maestro-junit.xml" <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<testsuite name="mobile-e2e-android" device="emulator-5554" tests="3" failures="1" time="100.0">
  <testcase id="01-auth-https-signin" name="01-auth-https-signin" classname="01-auth-https-signin" time="30.0" status="SUCCESS"/>
  <testcase id="03-unified-search" name="03-unified-search" classname="03-unified-search" time="35.0" status="ERROR">
    <error message="No search result matched Kyoto">Search results list remained empty</error>
  </testcase>
  <testcase id="05-app-lock" name="05-app-lock" classname="05-app-lock" time="35.0" status="SUCCESS"/>
</testsuite>
EOF
    cat >"$t/art/flake-mobile-e2e-android-2/status.json" <<'EOF'
{"suite":"mobile-e2e-android","shard":"2/2","status":"failure","exit_code":1,"report":"maestro-junit.xml","kind":"maestro","platform":"android"}
EOF

    run_report --run-id 1201 --sha cafebabe --run-url https://github.com/tumbleweedlabs/outpost/actions/runs/1201 \
        --artifacts-dir "$t/art" \
        --job-result "mobile-e2e-ios=failure" \
        --job-result "mobile-e2e-android=failure" >/dev/null

    assert_eq "$(py_eval 'len(issues)')" "3"
    ios_title="Flaky test: mobile/maestro/ios › 05-app-lock"
    android_flake_title="Flaky test: mobile/maestro/android › 01-auth-https-signin"
    android_reg_title="Flaky test: mobile/maestro/android › 03-unified-search"
    assert_eq "$(py_eval "'''$ios_title''' in by_title")" "True"
    assert_eq "$(py_eval "'''$android_flake_title''' in by_title")" "True"
    assert_eq "$(py_eval "'''$android_reg_title''' in by_title")" "True"
    # No spurious infra issues since test failures were parsed for both suites.
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-ios" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-android" in by_title')" "False"

    ios_body=$(py_eval "by_title['''$ios_title''']['body']")
    assert_contains "$ios_body" "**Suite:** Maestro E2E"
    assert_contains "$ios_body" "Failed 1/1 run"
    assert_contains "$ios_body" "Element not visible: app-lock-shield"
    assert_not_contains "$ios_body" $'\x1b['
    assert_contains "$ios_body" "scripts/run-mobile-e2e.sh --platform ios --flows mobile/maestro/05-app-lock.yaml"
    assert_contains "$ios_body" "<!-- flake-run:1201:mobile/maestro/ios › 05-app-lock -->"

    android_flake_body=$(py_eval "by_title['''$android_flake_title''']['body']")
    assert_contains "$android_flake_body" "Intermittent flake (failed 1/2 repeats)"
    assert_contains "$android_flake_body" "1/2 failed"
    assert_contains "$android_flake_body" "scripts/run-mobile-e2e.sh --platform android --flows mobile/maestro/01-auth-https-signin.yaml"
    assert_contains "$android_flake_body" "<!-- flake-run:1201:mobile/maestro/android › 01-auth-https-signin -->"

    android_reg_body=$(py_eval "by_title['''$android_reg_title''']['body']")
    assert_contains "$android_reg_body" "Likely real regression on \`main\` (failed 2/2 repeats)"
    assert_contains "$android_reg_body" "2/2 failed"
    assert_contains "$android_reg_body" "No search result matched Kyoto"

    # Re-running with the same run-id is strictly idempotent.
    out=$(run_report --run-id 1201 --artifacts-dir "$t/art")
    assert_contains "$out" "skip #"
    assert_eq "$(py_eval 'len(issues)')" "3"
}

# 17. Maestro malformed XML, cancelled flows, and missing JUnit XML on failed
# jobs emit infra failures without blaming innocent cancelled flows.
test_maestro_malformed_cancelled_and_missing_reports() {
    init_case
    mkdir -p "$t/art/ios-malformed" "$t/art/android-cancelled" "$t/art/ios-missing"

    printf '<testsuites><broken\n' >"$t/art/ios-malformed/maestro-junit.xml"
    cat >"$t/art/ios-malformed/status.json" <<'EOF'
{"suite":"mobile-e2e-ios","shard":"1/2","status":"failure","exit_code":1,"report":"maestro-junit.xml","kind":"maestro"}
EOF

    cat >"$t/art/android-cancelled/maestro-junit.xml" <<'EOF'
<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="mobile-e2e-android" tests="1" failures="0">
    <testcase id="04-external-deep-link" name="04-external-deep-link" classname="04-external-deep-link" status="CANCELLED"/>
  </testsuite>
</testsuites>
EOF
    cat >"$t/art/android-cancelled/status.json" <<'EOF'
{"suite":"mobile-e2e-android","status":"cancelled","exit_code":143,"report":"maestro-junit.xml","kind":"maestro"}
EOF

    cat >"$t/art/ios-missing/status.json" <<'EOF'
{"suite":"mobile-e2e-ios","shard":"2/2","status":"failure","exit_code":1,"report":"maestro-junit.xml","kind":"maestro","reason":"xcodebuild failed"}
EOF

    run_report --run-id 1202 --artifacts-dir "$t/art" \
        --job-result "mobile-e2e-orphan=failure" >/dev/null

    assert_eq "$(py_eval '"Flaky test: mobile/maestro/android › 04-external-deep-link" in by_title')" "False"
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-ios/1/2" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-ios/2/2" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-android" in by_title')" "True"
    assert_eq "$(py_eval '"Flaky test: infra/mobile-e2e-orphan" in by_title')" "True"

    assert_contains "$(py_eval 'by_title["Flaky test: infra/mobile-e2e-ios/1/2"]["body"]')" "malformed Maestro JUnit XML"
    assert_contains "$(py_eval 'by_title["Flaky test: infra/mobile-e2e-ios/2/2"]["body"]')" "xcodebuild failed"
    assert_contains "$(py_eval 'by_title["Flaky test: infra/mobile-e2e-android"]["body"]')" "cancelled"
}

run_case() {
    current=$1
    local rc=0
    # Run inside a subshell outside `if`/`||` so `set -e` stays active on every assertion.
    set +e
    (
        set -euo pipefail
        "$1"
    )
    rc=$?
    set -e
    if ((rc == 0)); then
        printf 'PASS %s\n' "$1"
    else
        failures=$((failures + 1))
    fi
}

lint

run_case test_no_failures_skips_gh
run_case test_go_subtests_seed_and_regression_flag
run_case test_go_package_panic_timeout_and_build_fail
run_case test_go_per_shard_seeds_isolated
run_case test_playwright_keys_nested_describes_and_regression
run_case test_missing_report_shard_and_job_failures
run_case test_exact_prefix_dedupe_no_collision
run_case test_idempotent_rerun_body_and_comments
run_case test_mass_failure_spam_guard
run_case test_dry_run_never_writes
run_case test_artifacts_dir_no_double_parse
run_case test_go_parallel_timeout_and_panic_blame
run_case test_playwright_interrupted_global_error_and_corrupt_go_log
run_case test_gh_write_failure_exits_nonzero
run_case test_playwright_cross_shard_repeat_aggregation
run_case test_maestro_junit_parsing_and_repeat_aggregation
run_case test_maestro_malformed_cancelled_and_missing_reports

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
printf 'All report-flakes tests passed.\n'

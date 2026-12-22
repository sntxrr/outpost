#!/usr/bin/env bash
# Exercises scripts/run-mobile-e2e.sh against real OpenSSL ECDSA cert generation,
# a real local TLS stand-in server, and stand-in xcrun/adb/maestro binaries to
# verify CLI parsing, cert SANs/EKU, Showcase seeding, HTTPS readiness polling,
# CA trust wiring, JUnit/artifacts forwarding, and clean EXIT teardown.
set -euo pipefail

root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
script="$root/scripts/run-mobile-e2e.sh"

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

scratch=$(mktemp -d "${TMPDIR:-/tmp}/run-mobile-e2e-test.XXXXXX")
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

run_case() {
    current=$1
    shift
    if (set -e; "$@"); then
        printf 'PASS %s\n' "$current"
    else
        failures=$((failures + 1))
    fi
}

make_fake_binaries() {
    local bin=$1 state_dir=$2
    mkdir -p "$bin" "$state_dir"

    cat >"$bin/outpost-seed" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'outpost-seed %s\n' "$*" >>"$FAKE_LOG"
data_dir=""
showcase=0
while (($# > 0)); do
    case "$1" in
        -showcase|--showcase) showcase=1; shift ;;
        -data-dir|--data-dir) data_dir=$2; shift 2 ;;
        *) shift ;;
    esac
done
((showcase == 1)) || { echo "expected -showcase" >&2; exit 1; }
[[ -n $data_dir ]] || { echo "expected -data-dir" >&2; exit 1; }
mkdir -p "$data_dir"
printf 'seeded\n' >"$data_dir/showcase.marker"
EOF
    chmod +x "$bin/outpost-seed"

    # Real local HTTPS server in Python so the runner's curl --cacert readiness
    # check actually validates the generated ECDSA CA + leaf cert + SANs.
    cat >"$bin/outpost" <<'EOF'
#!/usr/bin/env python3
import http.server
import os
import signal
import ssl
import sys
from pathlib import Path

with open(os.environ["FAKE_LOG"], "a", encoding="utf-8") as fh:
    fh.write(f"outpost {' '.join(sys.argv[1:])} addr={os.environ.get('OUTPOST_LISTEN_ADDR','')} url={os.environ.get('OUTPOST_PUBLIC_URL','')}\n")

state_dir = Path(os.environ["FAKE_STATE_DIR"])
(state_dir / "server.pid").write_text(str(os.getpid()), encoding="utf-8")

# Save copies of the TLS cert/chain so the test can inspect SANs and verify chain.
cert_file = os.environ["OUTPOST_TLS_CERT_FILE"]
key_file = os.environ["OUTPOST_TLS_KEY_FILE"]
(state_dir / "server-cert.pem").write_text(Path(cert_file).read_text(encoding="utf-8"), encoding="utf-8")

addr = os.environ["OUTPOST_LISTEN_ADDR"]
host, port_str = addr.rsplit(":", 1)

class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/readyz":
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(b'{"status":"ok"}\n')
        else:
            self.send_response(404)
            self.end_headers()
    def log_message(self, format, *args):
        pass

httpd = http.server.ThreadingHTTPServer((host, int(port_str)), Handler)
ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
ctx.load_cert_chain(certfile=cert_file, keyfile=key_file)
httpd.socket = ctx.wrap_socket(httpd.socket, server_side=True)

def handle_term(_signum, _frame):
    raise SystemExit(0)

signal.signal(signal.SIGTERM, handle_term)
signal.signal(signal.SIGINT, handle_term)

try:
    httpd.serve_forever()
except SystemExit:
    pass
finally:
    httpd.server_close()
EOF
    chmod +x "$bin/outpost"

    cat >"$bin/xcrun" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'xcrun %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == simctl && ${2:-} == list && ${3:-} == devices && ${4:-} == booted ]]; then
    cat <<'OUT'
== Devices ==
-- iOS 18.1 --
    iPhone 16 Pro (021BC9B0-4670-4400-8F15-18876077AEF4) (Booted)
OUT
    exit 0
fi
if [[ ${1:-} == simctl && ${2:-} == keychain && ${4:-} == add-root-cert ]]; then
    cp -- "$5" "$FAKE_STATE_DIR/ios-ca.pem"
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/xcrun"

    cat >"$bin/adb" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'adb %s\n' "$*" >>"$FAKE_LOG"
if [[ ${1:-} == devices ]]; then
    cat <<'OUT'
List of devices attached
10.0.0.106:42007	device
emulator-5554	device
OUT
    exit 0
fi
if [[ ${1:-} == -s && ${3:-} == push ]]; then
    cp -- "$4" "$FAKE_STATE_DIR/android-ca.pem"
    exit 0
fi
if [[ ${1:-} == -s && ${3:-} == shell && ${4:-} == "locksettings get-disabled" ]]; then
    printf 'true\n'
    exit 0
fi
exit 0
EOF
    chmod +x "$bin/adb"

    cat >"$bin/maestro" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'maestro %s\n' "$*" >>"$FAKE_LOG"
out_file=""
while (($# > 0)); do
    case "$1" in
        --output)
            out_file=$2
            shift 2
            ;;
        *)
            shift
            ;;
    esac
done
if [[ -n $out_file ]]; then
    mkdir -p "$(dirname -- "$out_file")"
    cat >"$out_file" <<'XML'
<?xml version='1.0' encoding='UTF-8'?>
<testsuites>
  <testsuite name="mobile-e2e" tests="1" failures="0">
    <testcase name="showcase-smoke" classname="showcase-smoke" time="1.0" />
  </testsuite>
</testsuites>
XML
fi
if [[ ${FAKE_MAESTRO_EXIT:-0} != 0 ]]; then
    exit "$FAKE_MAESTRO_EXIT"
fi
EOF
    chmod +x "$bin/maestro"
}

test_cli_validation() {
    local rc=0 out=""
    out=$("$script" --help 2>&1) || rc=$?
    assert_eq "$rc" 0 "--help exit code"
    assert_contains "$out" "--platform"
    assert_contains "$out" "--flows"
    assert_contains "$out" "--junit-out"
    assert_contains "$out" "--artifacts-dir"
    assert_contains "$out" "--outpost-bin"
    assert_contains "$out" "--seed-bin"
    assert_contains "$out" "--skip-build"

    rc=0
    out=$("$script" 2>&1) || rc=$?
    assert_eq "$rc" 2 "missing --platform exit code"

    rc=0
    out=$("$script" --platform web 2>&1) || rc=$?
    assert_eq "$rc" 2 "invalid --platform exit code"

    rc=0
    out=$("$script" --platform ios --unknown-flag 2>&1) || rc=$?
    assert_eq "$rc" 2 "unknown flag exit code"
}

test_ios_runner_e2e_certs_and_teardown() {
    local case_dir="$scratch/ios-case"
    local fake_bin="$case_dir/bin"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/junit/ios.xml"
    local flow_file="$case_dir/smoke.yaml"
    mkdir -p "$case_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    "$script" \
        --platform ios \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out"

    [[ -f $junit_out ]] || fail "missing JUnit XML at $junit_out"
    [[ -f "$artifacts_dir/outpost-server.log" ]] || fail "missing server log in artifacts dir"
    [[ -f "$state_dir/ios-ca.pem" ]] || fail "iOS CA cert was not added to simulator keychain"
    [[ -f "$state_dir/server-cert.pem" ]] || fail "server cert was not passed to outpost"

    # Verify ECDSA CA + leaf cert chain and required SANs / EKU with real openssl.
    openssl verify -CAfile "$state_dir/ios-ca.pem" "$state_dir/server-cert.pem" >/dev/null ||
        fail "leaf cert did not verify against CA"
    local leaf_text
    leaf_text=$(openssl x509 -in "$state_dir/server-cert.pem" -noout -text)
    assert_contains "$leaf_text" "id-ecPublicKey"
    assert_contains "$leaf_text" "DNS:localhost"
    assert_contains "$leaf_text" "IP Address:127.0.0.1"
    assert_contains "$leaf_text" "IP Address:10.0.2.2"
    assert_contains "$leaf_text" "TLS Web Server Authentication"

    local log_text
    log_text=$(cat "$log_file")
    assert_contains "$log_text" "outpost-seed -showcase"
    assert_contains "$log_text" "xcrun simctl keychain 021BC9B0-4670-4400-8F15-18876077AEF4 add-root-cert"
    assert_contains "$log_text" "maestro test"
    assert_contains "$log_text" "--udid 021BC9B0-4670-4400-8F15-18876077AEF4"
    assert_contains "$log_text" "--format JUNIT"
    assert_contains "$log_text" "--output $junit_out"
    assert_contains "$log_text" "OUTPOST_INSTANCE_URL=https://localhost:"
    assert_contains "$log_text" "OUTPOST_HTTP_URL=http://localhost:"
    assert_contains "$log_text" "OUTPOST_APP_ID=com.tumbleweedlabs.outpost.dev"
    assert_contains "$log_text" "OUTPOST_USER_EMAIL=maya@linhome.example"

    # Verify server process was cleanly terminated on EXIT.
    local srv_pid
    srv_pid=$(cat "$state_dir/server.pid")
    if kill -0 "$srv_pid" 2>/dev/null; then
        fail "outpost server pid $srv_pid still running after script exit"
    fi
}

test_android_runner_device_selection_tags_and_failure_teardown() {
    local case_dir="$scratch/android-case"
    local fake_bin="$case_dir/bin"
    local log_file="$case_dir/calls.log"
    local state_dir="$case_dir/state"
    local artifacts_dir="$case_dir/artifacts"
    local junit_out="$case_dir/android.junit.xml"
    local flow_file="$case_dir/smoke.yaml"
    mkdir -p "$case_dir"
    printf 'appId: com.tumbleweedlabs.outpost.dev\n---\n- launchApp\n' >"$flow_file"
    make_fake_binaries "$fake_bin" "$state_dir"

    local rc=0
    PATH="$fake_bin:$PATH" \
    FAKE_LOG="$log_file" \
    FAKE_STATE_DIR="$state_dir" \
    FAKE_MAESTRO_EXIT=1 \
    "$script" \
        --platform android \
        --skip-build \
        --outpost-bin "$fake_bin/outpost" \
        --seed-bin "$fake_bin/outpost-seed" \
        --flows "$flow_file" \
        --include-tags compat-smoke \
        --artifacts-dir "$artifacts_dir" \
        --junit-out "$junit_out" || rc=$?

    assert_eq "$rc" 1 "maestro failure exit code must propagate"

    local log_text
    log_text=$(cat "$log_file")
    assert_contains "$log_text" "adb -s emulator-5554 reverse tcp:"
    assert_not_contains "$log_text" "10.0.0.106:42007"
    assert_contains "$log_text" "adb -s emulator-5554 root"
    assert_contains "$log_text" "/data/misc/user/0/cacerts-added/"
    assert_contains "$log_text" "--udid emulator-5554"
    assert_contains "$log_text" "--include-tags compat-smoke"
    # Teardown must run even on Maestro failure.
    assert_contains "$log_text" "adb -s emulator-5554 reverse --remove tcp:"
    assert_contains "$log_text" "rm -f /data/misc/user/0/cacerts-added/"

    local srv_pid
    srv_pid=$(cat "$state_dir/server.pid")
    if kill -0 "$srv_pid" 2>/dev/null; then
        fail "outpost server pid $srv_pid still running after failed maestro exit"
    fi
}

run_case "cli_validation" test_cli_validation
run_case "ios_runner_e2e_certs_and_teardown" test_ios_runner_e2e_certs_and_teardown
run_case "android_runner_device_selection_tags_and_failure_teardown" test_android_runner_device_selection_tags_and_failure_teardown
run_case "shellcheck_and_syntax" lint

if ((failures > 0)); then
    printf '%d test(s) failed\n' "$failures" >&2
    exit 1
fi
printf 'All run-mobile-e2e tests passed.\n'

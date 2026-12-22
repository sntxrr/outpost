#!/usr/bin/env bash
# Self-contained local HTTPS Showcase runner for Outpost's Maestro E2E suite.
#
# Spins up a real compiled `outpost` binary seeded with the deterministic
# Showcase Workspace (Maya Lin) behind a throwaway ECDSA local CA + leaf cert
# (SANs: localhost, 127.0.0.1, 10.0.2.2), trusts the CA on the target iOS
# Simulator or Android Emulator, builds/installs the development variant app
# (`com.tumbleweedlabs.outpost.dev`) unless `--skip-build` or `--app-path` is
# given, executes Maestro flows with JUnit XML output, and tears down cleanly
# on EXIT.
set -euo pipefail

readonly APP_ID="com.tumbleweedlabs.outpost.dev"
readonly SHOWCASE_EMAIL="maya@linhome.example"
readonly SHOWCASE_PASSWORD="outpost-showcase-password-123"
readonly DEFAULT_ANDROID_LOCK_PIN="1234"

platform=""
outpost_bin_arg=""
seed_bin_arg=""
app_path_arg=""
device_arg=""
port_arg=""
junit_out_arg=""
artifacts_dir_arg=""
test_suite_name=""
skip_build=0
shutdown_device=0
flows=()
include_tags=()
exclude_tags=()

repo_dir=""
work_dir=""
artifacts_dir=""
junit_out=""
device_id=""
port=""
server_pid=""
booted_by_script=0
android_reverse_added=0
android_ca_remote_path=""
android_chrome_flags_created=0
android_pin_set=0

die() {
    printf 'run-mobile-e2e: %s\n' "$*" >&2
    exit 1
}

bad_arg() {
    printf 'run-mobile-e2e: %s\n' "$*" >&2
    usage
    exit 2
}

log_info() {
    printf '[run-mobile-e2e] %s\n' "$*"
}

usage() {
    cat >&2 <<'EOF'
Usage: scripts/run-mobile-e2e.sh --platform <ios|android> [options]

Options:
  --platform <ios|android>   Required. Target mobile platform.
  --flows <path>             Repeatable. Maestro flow file or directory to run
                             (default: mobile/maestro).
  --include-tags <tags>      Repeatable. Forward --include-tags to Maestro.
  --exclude-tags <tags>      Repeatable. Forward --exclude-tags to Maestro.
  --junit-out <file>         JUnit XML report output path
                             (default: <artifacts-dir>/maestro-junit.xml).
  --artifacts-dir <dir>      Directory for Maestro output and server logs
                             (default: <repo>/tmp/mobile-e2e-<platform>).
  --test-suite-name <name>   JUnit test suite name
                             (default: mobile-e2e-<platform>).
  --outpost-bin <path>       Prebuilt outpost binary (built with -tags webui).
                             Overrides OUTPOST_BIN.
  --seed-bin <path>          Prebuilt outpost-seed binary.
                             Overrides OUTPOST_SEED_BIN.
  --app-path <path>          Prebuilt .app (iOS Simulator) or .apk (Android)
                             to install instead of compiling mobile/.
  --skip-build               Skip compiling and installing the mobile app.
  --device <id>              Explicit iOS Simulator UDID or Android adb serial.
  --port <port>              Local HTTPS port (default: random free port).
  --shutdown-device          Shut down the simulator/emulator on exit even if
                             it was already booted before this script ran.
  -h, --help                 Show this help text and exit.
EOF
}

abs_path() {
    local p=$1
    local dir base
    dir=$(cd -- "$(dirname -- "$p")" && pwd -P)
    base=$(basename -- "$p")
    printf '%s/%s\n' "$dir" "$base"
}

require_cmd() {
    command -v "$1" >/dev/null 2>&1 || die "required command not found: $1"
}

find_maestro() {
    if command -v maestro >/dev/null 2>&1; then
        command -v maestro
        return 0
    fi
    if [[ -x "${HOME:-}/.maestro/bin/maestro" ]]; then
        printf '%s\n' "${HOME}/.maestro/bin/maestro"
        return 0
    fi
    die "maestro CLI not found in PATH or ~/.maestro/bin/maestro"
}

pick_free_port() {
    if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()'
        return 0
    fi
    if command -v node >/dev/null 2>&1; then
        node -e 'const net = require("node:net"); const s = net.createServer(); s.listen(0, "127.0.0.1", () => { console.log(s.address().port); s.close(); });'
        return 0
    fi
    die "python3 or node is required to allocate a free local TCP port"
}

url_encode() {
    local raw=$1
    if command -v python3 >/dev/null 2>&1; then
        python3 -c 'import sys, urllib.parse; print(urllib.parse.quote(sys.argv[1], safe=""))' "$raw"
        return 0
    fi
    node -e 'console.log(encodeURIComponent(process.argv[1]))' "$raw"
}

cleanup() {
    local exit_code=$?

    if [[ -n $server_pid ]]; then
        if kill -0 "$server_pid" 2>/dev/null; then
            kill -TERM "$server_pid" 2>/dev/null || true
            local i=0
            while ((i < 20)) && kill -0 "$server_pid" 2>/dev/null; do
                sleep 0.2
                i=$((i + 1))
            done
            if kill -0 "$server_pid" 2>/dev/null; then
                kill -KILL "$server_pid" 2>/dev/null || true
            fi
        fi
        wait "$server_pid" 2>/dev/null || true
    fi

    if [[ $platform == android && -n $device_id ]]; then
        if ((android_reverse_added == 1)) && [[ -n $port ]]; then
            adb -s "$device_id" reverse --remove "tcp:${port}" >/dev/null 2>&1 || true
        fi
        if [[ -n $android_ca_remote_path ]]; then
            adb -s "$device_id" shell "rm -f ${android_ca_remote_path}" >/dev/null 2>&1 || true
        fi
        if ((android_chrome_flags_created == 1)); then
            adb -s "$device_id" shell "rm -f /data/local/tmp/chrome-command-line" >/dev/null 2>&1 || true
        fi
        if ((android_pin_set == 1)); then
            adb -s "$device_id" shell "locksettings clear --old ${DEFAULT_ANDROID_LOCK_PIN}" >/dev/null 2>&1 || true
        fi
        if ((booted_by_script == 1 || shutdown_device == 1)); then
            adb -s "$device_id" emu kill >/dev/null 2>&1 || true
        fi
    fi

    if [[ $platform == ios && -n $device_id ]]; then
        if ((booted_by_script == 1 || shutdown_device == 1)); then
            xcrun simctl shutdown "$device_id" >/dev/null 2>&1 || true
        fi
    fi

    if [[ -n $work_dir ]]; then
        rm -rf -- "$work_dir"
    fi

    exit "$exit_code"
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

# Generates a throwaway ECDSA P-256 local CA + 2-day TLS leaf cert with
# SANs DNS:localhost, IP:127.0.0.1, IP:10.0.2.2 and EKU serverAuth (compliant
# with iOS 13+ and Android Conscrypt/Chrome requirements).
generate_local_tls_certs() {
    local cert_dir=$1
    mkdir -p "$cert_dir"

    local ca_suffix
    ca_suffix=$(openssl rand -hex 6)

    cat >"$cert_dir/ca.cnf" <<EOF
[req]
distinguished_name = dn
x509_extensions = v3_ca
prompt = no

[dn]
CN = Outpost Local E2E CA ${ca_suffix}

[v3_ca]
basicConstraints = critical, CA:TRUE
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
EOF

    cat >"$cert_dir/leaf.cnf" <<'EOF'
[req]
distinguished_name = dn
req_extensions = v3_req
prompt = no

[dn]
CN = localhost

[v3_req]
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = serverAuth
subjectAltName = DNS:localhost, IP:127.0.0.1, IP:10.0.2.2
EOF

    openssl ecparam -name prime256v1 -genkey -noout -out "$cert_dir/ca.key"
    openssl req -x509 -new -sha256 -days 7 \
        -key "$cert_dir/ca.key" \
        -config "$cert_dir/ca.cnf" \
        -out "$cert_dir/ca.crt"

    openssl ecparam -name prime256v1 -genkey -noout -out "$cert_dir/server.key"
    openssl req -new -sha256 \
        -key "$cert_dir/server.key" \
        -config "$cert_dir/leaf.cnf" \
        -out "$cert_dir/server.csr"

    openssl x509 -req -sha256 -days 2 \
        -in "$cert_dir/server.csr" \
        -CA "$cert_dir/ca.crt" \
        -CAkey "$cert_dir/ca.key" \
        -CAcreateserial \
        -extfile "$cert_dir/leaf.cnf" \
        -extensions v3_req \
        -out "$cert_dir/server.crt"

    cat "$cert_dir/server.crt" "$cert_dir/ca.crt" >"$cert_dir/server-chain.crt"
}

ensure_outpost_binaries() {
    local bin_dir=$1
    mkdir -p "$bin_dir"

    if [[ -n $outpost_bin_arg ]]; then
        [[ -x $outpost_bin_arg ]] || die "--outpost-bin is not executable: $outpost_bin_arg"
        outpost_bin=$(abs_path "$outpost_bin_arg")
    elif [[ -n ${OUTPOST_BIN:-} ]]; then
        [[ -x $OUTPOST_BIN ]] || die "OUTPOST_BIN is not executable: $OUTPOST_BIN"
        outpost_bin=$(abs_path "$OUTPOST_BIN")
    else
        require_cmd go
        require_cmd npm
        if [[ ! -d "$repo_dir/web/build" ]]; then
            if [[ ! -d "$repo_dir/web/node_modules" ]]; then
                log_info "Installing web dependencies (npm --prefix web ci)..."
                npm --prefix "$repo_dir/web" ci
            fi
            log_info "Building embedded web UI (npm --prefix web run build)..."
            npm --prefix "$repo_dir/web" run build
        fi
        outpost_bin="$bin_dir/outpost"
        log_info "Compiling outpost (-tags webui) -> $outpost_bin"
        (cd -- "$repo_dir" && CGO_ENABLED=0 go build -tags webui -o "$outpost_bin" ./cmd/outpost)
    fi

    if [[ -n $seed_bin_arg ]]; then
        [[ -x $seed_bin_arg ]] || die "--seed-bin is not executable: $seed_bin_arg"
        seed_bin=$(abs_path "$seed_bin_arg")
    elif [[ -n ${OUTPOST_SEED_BIN:-} ]]; then
        [[ -x $OUTPOST_SEED_BIN ]] || die "OUTPOST_SEED_BIN is not executable: $OUTPOST_SEED_BIN"
        seed_bin=$(abs_path "$OUTPOST_SEED_BIN")
    else
        require_cmd go
        seed_bin="$bin_dir/outpost-seed"
        log_info "Compiling outpost-seed -> $seed_bin"
        (cd -- "$repo_dir" && go build -o "$seed_bin" ./cmd/outpost-seed)
    fi
}

seed_and_start_https_server() {
    local data_dir=$1 cert_dir=$2 server_log=$3

    log_info "Seeding Showcase Workspace (Maya Lin) in $data_dir..."
    OUTPOST_DATA_DIR="$data_dir" \
        "$seed_bin" -showcase -data-dir "$data_dir" -quiet

    log_info "Starting outpost serve over HTTPS on https://localhost:${port}..."
    OUTPOST_LISTEN_ADDR="127.0.0.1:${port}" \
    OUTPOST_PUBLIC_URL="https://localhost:${port}" \
    OUTPOST_DATA_DIR="$data_dir" \
    OUTPOST_TLS_CERT_FILE="$cert_dir/server-chain.crt" \
    OUTPOST_TLS_KEY_FILE="$cert_dir/server.key" \
    OUTPOST_BOOTSTRAP_ADMIN_EMAIL="" \
    OUTPOST_BOOTSTRAP_ADMIN_PASSWORD="" \
        "$outpost_bin" serve >"$server_log" 2>&1 &
    server_pid=$!

    local attempts=0
    while ((attempts < 60)); do
        if ! kill -0 "$server_pid" 2>/dev/null; then
            printf 'run-mobile-e2e: outpost server exited prematurely. Server log:\n' >&2
            cat "$server_log" >&2 || true
            die "outpost server failed to start"
        fi
        if curl --cacert "$cert_dir/ca.crt" --connect-timeout 2 --max-time 3 -fsS "https://localhost:${port}/readyz" >/dev/null 2>&1; then
            log_info "Outpost HTTPS server is ready at https://localhost:${port}"
            return 0
        fi
        sleep 0.5
        attempts=$((attempts + 1))
    done

    printf 'run-mobile-e2e: timed out waiting for https://localhost:%s/readyz. Server log:\n' "$port" >&2
    cat "$server_log" >&2 || true
    die "outpost HTTPS server did not become ready"
}

resolve_ios_simulator() {
    require_cmd xcrun

    if [[ -n $device_arg ]]; then
        device_id=$device_arg
        if ! xcrun simctl list devices booted | grep -q "$device_id"; then
            log_info "Booting requested iOS Simulator $device_id..."
            xcrun simctl boot "$device_id"
            xcrun simctl bootstatus "$device_id" -b
            booted_by_script=1
        fi
        return 0
    fi

    local booted_udid
    booted_udid=$(xcrun simctl list devices booted | sed -nE 's/.*iPhone[^()]*\(([0-9A-Fa-f-]{36})\) \(Booted\).*/\1/p' | head -n 1 || true)
    if [[ -z $booted_udid ]]; then
        booted_udid=$(xcrun simctl list devices booted | sed -nE 's/.*\(([0-9A-Fa-f-]{36})\) \(Booted\).*/\1/p' | head -n 1 || true)
    fi
    if [[ -n $booted_udid ]]; then
        device_id=$booted_udid
        log_info "Using already-booted iOS Simulator: $device_id"
        return 0
    fi

    local candidate_udid
    candidate_udid=$(xcrun simctl list devices available | sed -nE 's/.*iPhone (16|17|18)[^()]*\(([0-9A-Fa-f-]{36})\) \(Shutdown\).*/\2/p' | head -n 1 || true)
    if [[ -z $candidate_udid ]]; then
        candidate_udid=$(xcrun simctl list devices available | sed -nE 's/.*iPhone[^()]*\(([0-9A-Fa-f-]{36})\) \(Shutdown\).*/\2/p' | head -n 1 || true)
    fi
    [[ -n $candidate_udid ]] || die "no available iPhone Simulator found"

    device_id=$candidate_udid
    log_info "Booting iOS Simulator: $device_id"
    xcrun simctl boot "$device_id"
    xcrun simctl bootstatus "$device_id" -b
    booted_by_script=1
}

prepare_ios_device_and_app() {
    local cert_dir=$1

    resolve_ios_simulator

    log_info "Trusting throwaway ECDSA CA on iOS Simulator $device_id..."
    xcrun simctl keychain "$device_id" add-root-cert "$cert_dir/ca.crt"

    if ((skip_build == 1)); then
        log_info "Skipping iOS app build/install (--skip-build)"
        return 0
    fi

    local app_bundle=""
    if [[ -n $app_path_arg ]]; then
        [[ -d $app_path_arg ]] || die "--app-path does not exist for iOS: $app_path_arg"
        app_bundle=$(abs_path "$app_path_arg")
    else
        require_cmd npx
        require_cmd pod
        require_cmd xcodebuild
        local mobile_dir="$repo_dir/mobile"
        if [[ ! -d "$mobile_dir/node_modules" ]]; then
            log_info "Installing mobile dependencies..."
            npm --prefix "$mobile_dir" ci
        fi
        log_info "Running expo prebuild for iOS development variant..."
        (cd -- "$mobile_dir" && APP_VARIANT=development npx expo prebuild --platform ios --clean --no-install)
        log_info "Running pod install..."
        (cd -- "$mobile_dir/ios" && pod install)
        local derived_data="$work_dir/ios-derived-data"
        log_info "Building OutpostDev (Release, iphonesimulator) via xcodebuild..."
        xcodebuild \
            -workspace "$mobile_dir/ios/OutpostDev.xcworkspace" \
            -scheme OutpostDev \
            -configuration Release \
            -sdk iphonesimulator \
            -destination "id=$device_id" \
            -derivedDataPath "$derived_data" \
            ONLY_ACTIVE_ARCH=YES \
            CODE_SIGN_IDENTITY="-" \
            CODE_SIGNING_REQUIRED=NO \
            DEVELOPMENT_TEAM="" \
            build >"$artifacts_dir/ios-xcodebuild.log" 2>&1 || {
                tail -n 60 "$artifacts_dir/ios-xcodebuild.log" >&2 || true
                die "xcodebuild failed (full log: $artifacts_dir/ios-xcodebuild.log)"
            }
        app_bundle="$derived_data/Build/Products/Release-iphonesimulator/OutpostDev.app"
        [[ -d $app_bundle ]] || die "expected built app bundle not found at $app_bundle"
    fi

    log_info "Installing $app_bundle onto iOS Simulator $device_id..."
    xcrun simctl terminate "$device_id" "$APP_ID" >/dev/null 2>&1 || true
    xcrun simctl uninstall "$device_id" "$APP_ID" >/dev/null 2>&1 || true
    xcrun simctl install "$device_id" "$app_bundle"
}

resolve_android_emulator() {
    require_cmd adb

    if [[ -n $device_arg ]]; then
        device_id=$device_arg
        return 0
    fi

    # Select strictly emulator-* devices so physical phones connected over USB/Wi-Fi are never touched.
    local emu_serial
    emu_serial=$(adb devices | awk '$1 ~ /^emulator-/ && $2 == "device" { print $1; exit }')
    if [[ -n $emu_serial ]]; then
        device_id=$emu_serial
        log_info "Using running Android Emulator: $device_id"
        return 0
    fi

    require_cmd emulator
    local avd_name
    avd_name=$(emulator -list-avds | head -n 1 || true)
    [[ -n $avd_name ]] || die "no running Android emulator and no AVDs available"

    log_info "Booting Android Emulator AVD: $avd_name..."
    emulator -avd "$avd_name" -no-audio -no-boot-anim -no-snapshot-save >"$artifacts_dir/android-emulator.log" 2>&1 &
    booted_by_script=1

    local wait_attempts=0
    while ((wait_attempts < 120)); do
        emu_serial=$(adb devices | awk '$1 ~ /^emulator-/ && $2 == "device" { print $1; exit }')
        if [[ -n $emu_serial ]]; then
            local boot_completed
            boot_completed=$(adb -s "$emu_serial" shell getprop sys.boot_completed 2>/dev/null | tr -d '\r' || true)
            if [[ $boot_completed == "1" ]]; then
                device_id=$emu_serial
                log_info "Android Emulator booted: $device_id"
                return 0
            fi
        fi
        sleep 2
        wait_attempts=$((wait_attempts + 1))
    done

    die "timed out waiting for Android Emulator AVD $avd_name to finish booting"
}

prepare_android_device_and_app() {
    local cert_dir=$1

    resolve_android_emulator

    local ca_hash
    ca_hash=$(openssl x509 -inform PEM -subject_hash_old -in "$cert_dir/ca.crt" | head -n 1)
    [[ -n $ca_hash ]] || die "could not compute OpenSSL subject_hash_old for local CA"

    log_info "Trusting throwaway ECDSA CA (${ca_hash}.0) in Android user cert store on $device_id..."
    adb -s "$device_id" root >/dev/null 2>&1 || true
    adb -s "$device_id" wait-for-device
    adb -s "$device_id" shell "mkdir -p /data/misc/user/0/cacerts-added"
    android_ca_remote_path="/data/misc/user/0/cacerts-added/${ca_hash}.0"
    adb -s "$device_id" push "$cert_dir/ca.crt" "$android_ca_remote_path" >/dev/null
    adb -s "$device_id" shell "chmod 644 ${android_ca_remote_path}"
    adb -s "$device_id" shell "am broadcast -a android.security.action.TRUST_STORE_CHANGED" >/dev/null 2>&1 || true

    log_info "Forwarding tcp:${port} -> tcp:${port} via adb reverse on $device_id..."
    adb -s "$device_id" reverse "tcp:${port}" "tcp:${port}"
    android_reverse_added=1

    # Suppress Chrome First Run Experience dialogs during Browser OAuth Custom Tabs
    # and pin our throwaway ECDSA leaf SPKI hash so Chrome Custom Tabs trusts the
    # ephemeral local HTTPS server on Android 14+ (userdebug) without disabling TLS
    # verification globally. Outpost itself verifies the CA via network_security_config.xml.
    local leaf_spki
    leaf_spki=$(openssl x509 -in "$cert_dir/server.crt" -pubkey -noout | openssl pkey -pubin -outform DER | openssl dgst -sha256 -binary | openssl enc -base64)
    if ! adb -s "$device_id" shell "test -f /data/local/tmp/chrome-command-line" >/dev/null 2>&1; then
        adb -s "$device_id" shell "printf '_ --no-first-run --no-default-browser-check --disable-fre --ignore-certificate-errors-spki-list=%s\n' '${leaf_spki}' > /data/local/tmp/chrome-command-line && chmod 644 /data/local/tmp/chrome-command-line" >/dev/null 2>&1 || true
        android_chrome_flags_created=1
    fi
    adb -s "$device_id" shell "am force-stop com.android.chrome" >/dev/null 2>&1 || true
    # Release any competing UiAutomation instrumentation (e.g. agent-device snapshot helper).
    adb -s "$device_id" shell "am force-stop com.callstack.agentdevice.snapshothelper" >/dev/null 2>&1 || true

    # Ensure a test device PIN is enrolled so Android App Lock can verify & unlock end-to-end.
    local lock_disabled
    lock_disabled=$(adb -s "$device_id" shell "locksettings get-disabled" 2>/dev/null | tr -d '\r' || true)
    if [[ $lock_disabled == "true" ]]; then
        if adb -s "$device_id" shell "locksettings set-pin ${DEFAULT_ANDROID_LOCK_PIN}" >/dev/null 2>&1; then
            android_pin_set=1
            log_info "Configured temporary Android emulator PIN for App Lock E2E verification"
        fi
    fi

    if ((skip_build == 1)); then
        log_info "Skipping Android app build/install (--skip-build)"
        return 0
    fi

    local apk_path=""
    if [[ -n $app_path_arg ]]; then
        [[ -f $app_path_arg ]] || die "--app-path does not exist for Android: $app_path_arg"
        apk_path=$(abs_path "$app_path_arg")
    else
        require_cmd npx
        local mobile_dir="$repo_dir/mobile"
        if [[ ! -d "$mobile_dir/node_modules" ]]; then
            log_info "Installing mobile dependencies..."
            npm --prefix "$mobile_dir" ci
        fi
        log_info "Running expo prebuild for Android development variant..."
        (cd -- "$mobile_dir" && APP_VARIANT=development OUTPOST_REQUIRE_GOOGLE_SERVICES=0 npx expo prebuild --platform android --clean --no-install)
        log_info "Building OutpostDev Android release APK via Gradle..."
        (cd -- "$mobile_dir/android" && ./gradlew :app:assembleRelease) >"$artifacts_dir/android-gradle.log" 2>&1 || {
            tail -n 60 "$artifacts_dir/android-gradle.log" >&2 || true
            die "Gradle :app:assembleRelease failed (full log: $artifacts_dir/android-gradle.log)"
        }
        apk_path="$mobile_dir/android/app/build/outputs/apk/release/app-release.apk"
        [[ -f $apk_path ]] || die "expected built APK not found at $apk_path"
    fi

    log_info "Installing $apk_path onto Android Emulator $device_id..."
    adb -s "$device_id" uninstall "$APP_ID" >/dev/null 2>&1 || true
    adb -s "$device_id" install -r "$apk_path"
}

while (($# > 0)); do
    case "$1" in
        --platform)
            (($# >= 2)) || bad_arg "--platform requires a value"
            platform=$2
            shift 2
            ;;
        --flows)
            (($# >= 2)) || bad_arg "--flows requires a value"
            flows+=("$2")
            shift 2
            ;;
        --include-tags)
            (($# >= 2)) || bad_arg "--include-tags requires a value"
            include_tags+=("$2")
            shift 2
            ;;
        --exclude-tags)
            (($# >= 2)) || bad_arg "--exclude-tags requires a value"
            exclude_tags+=("$2")
            shift 2
            ;;
        --junit-out)
            (($# >= 2)) || bad_arg "--junit-out requires a value"
            junit_out_arg=$2
            shift 2
            ;;
        --artifacts-dir)
            (($# >= 2)) || bad_arg "--artifacts-dir requires a value"
            artifacts_dir_arg=$2
            shift 2
            ;;
        --test-suite-name)
            (($# >= 2)) || bad_arg "--test-suite-name requires a value"
            test_suite_name=$2
            shift 2
            ;;
        --outpost-bin)
            (($# >= 2)) || bad_arg "--outpost-bin requires a value"
            outpost_bin_arg=$2
            shift 2
            ;;
        --seed-bin)
            (($# >= 2)) || bad_arg "--seed-bin requires a value"
            seed_bin_arg=$2
            shift 2
            ;;
        --app-path)
            (($# >= 2)) || bad_arg "--app-path requires a value"
            app_path_arg=$2
            shift 2
            ;;
        --skip-build)
            skip_build=1
            shift
            ;;
        --device)
            (($# >= 2)) || bad_arg "--device requires a value"
            device_arg=$2
            shift 2
            ;;
        --port)
            (($# >= 2)) || bad_arg "--port requires a value"
            port_arg=$2
            shift 2
            ;;
        --shutdown-device)
            shutdown_device=1
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            bad_arg "unexpected argument: $1"
            ;;
    esac
done

if [[ $platform != ios && $platform != android ]]; then
    bad_arg "--platform must be 'ios' or 'android'"
fi

require_cmd openssl
require_cmd curl
maestro_bin=$(find_maestro)

repo_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)

if [[ -n $artifacts_dir_arg ]]; then
    mkdir -p "$artifacts_dir_arg"
    artifacts_dir=$(cd -- "$artifacts_dir_arg" && pwd -P)
else
    artifacts_dir="$repo_dir/tmp/mobile-e2e-${platform}"
    mkdir -p "$artifacts_dir"
fi

if [[ -n $junit_out_arg ]]; then
    mkdir -p "$(dirname -- "$junit_out_arg")"
    junit_out=$(abs_path "$junit_out_arg")
else
    junit_out="$artifacts_dir/maestro-junit.xml"
fi

if [[ -z $test_suite_name ]]; then
    test_suite_name="mobile-e2e-${platform}"
fi

if ((${#flows[@]} == 0)); then
    flows=("$repo_dir/mobile/maestro")
fi

for f in "${flows[@]}"; do
    [[ -e $f ]] || die "Maestro flow path does not exist: $f"
done

if [[ -n $port_arg ]]; then
    [[ $port_arg =~ ^[0-9]+$ ]] || bad_arg "--port must be a positive integer: $port_arg"
    port=$port_arg
else
    port=$(pick_free_port)
fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-mobile-e2e-${platform}.XXXXXX")
work_dir=$(cd -- "$work_dir" && pwd -P)

cert_dir="$work_dir/certs"
data_dir="$work_dir/data"
bin_dir="$work_dir/bin"
server_log="$artifacts_dir/outpost-server.log"

outpost_bin=""
seed_bin=""

ensure_outpost_binaries "$bin_dir"
generate_local_tls_certs "$cert_dir"
seed_and_start_https_server "$data_dir" "$cert_dir" "$server_log"

app_lock_mode="unenrolled"
app_lock_pin=""

if [[ $platform == ios ]]; then
    prepare_ios_device_and_app "$cert_dir"
    app_lock_mode="ios-auto"
    app_lock_pin="$DEFAULT_ANDROID_LOCK_PIN"
else
    prepare_android_device_and_app "$cert_dir"
    if ((android_pin_set == 1)); then
        app_lock_mode="pin"
        app_lock_pin="$DEFAULT_ANDROID_LOCK_PIN"
    fi
fi

instance_url="https://localhost:${port}"
http_url="http://localhost:${port}"
encoded_instance=$(url_encode "$instance_url")
deep_link_task_url="${APP_ID}://open?path=%2Ftasks%2FT-01&instance=${encoded_instance}"
deep_link_mismatch_url="${APP_ID}://open?path=%2Ftasks%2FT-01&instance=https%3A%2F%2Fother.example.invalid"

maestro_output_dir="$artifacts_dir/maestro"
mkdir -p "$maestro_output_dir"

maestro_args=(
    test
    --udid "$device_id"
    --format JUNIT
    --output "$junit_out"
    --test-suite-name "$test_suite_name"
    --test-output-dir "$maestro_output_dir"
    --no-ansi
    -e "OUTPOST_APP_ID=${APP_ID}"
    -e "OUTPOST_INSTANCE_URL=${instance_url}"
    -e "OUTPOST_HTTP_URL=${http_url}"
    -e "OUTPOST_USER_EMAIL=${SHOWCASE_EMAIL}"
    -e "OUTPOST_USER_PASSWORD=${SHOWCASE_PASSWORD}"
    -e "OUTPOST_DEEP_LINK_TASK_URL=${deep_link_task_url}"
    -e "OUTPOST_DEEP_LINK_MISMATCH_URL=${deep_link_mismatch_url}"
    -e "OUTPOST_APP_LOCK_MODE=${app_lock_mode}"
    -e "OUTPOST_APP_LOCK_PIN=${app_lock_pin}"
)

if ((${#include_tags[@]} > 0)); then
    for tag in "${include_tags[@]}"; do
        maestro_args+=(--include-tags "$tag")
    done
fi

if ((${#exclude_tags[@]} > 0)); then
    for tag in "${exclude_tags[@]}"; do
        maestro_args+=(--exclude-tags "$tag")
    done
fi

for f in "${flows[@]}"; do
    maestro_args+=("$f")
done

log_info "Running Maestro flows on ${platform} (${device_id}) against ${instance_url}..."
MAESTRO_CLI_NO_ANALYTICS=1 \
MAESTRO_CLI_ANALYSIS_NOTIFICATION_DISABLED=true \
    "$maestro_bin" "${maestro_args[@]}"

log_info "Maestro E2E suite passed on ${platform}. JUnit XML: ${junit_out}"

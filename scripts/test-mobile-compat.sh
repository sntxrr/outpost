#!/usr/bin/env bash
# ADR-0037 two-edge mobile/server compatibility CI gate.
#
#   --edge app     Builds the oldest supported final server release starting at
#                  v1.0.4 (within the 12-month ADR-0037 window) in a temporary
#                  git worktree and runs the current checkout's
#                  mobile/tests/integration suite (and, when --maestro-platform
#                  is given, the focused Maestro --include-tags compat-smoke
#                  suite) against it. Clean logged no-op (exit 0) until a final
#                  stable server tag >= floor exists.
#
#   --edge server  Checks out the oldest supported final mobile-v* tag (within
#                  the 6-month ADR-0037 window) in a temporary git worktree and
#                  runs that tag's mobile/tests/integration suite against the
#                  candidate server binary. Clean logged no-op (exit 0) until
#                  the first final mobile-v* tag exists.
set -euo pipefail

readonly default_min_server_version="v1.0.4"
readonly default_app_window_days=365
readonly default_server_window_days=180
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly script_dir

edge=""
repo_dir=""
min_server_version=""
window_days=""
now_epoch=""
outpost_bin_arg=""
tags_file=""
resolve_only=0
maestro_platform=""
maestro_only=0
maestro_app_path=""
maestro_skip_build=0
maestro_device=""
maestro_artifacts_dir=""
maestro_junit_out=""

tmp_dir=""
wt_dir=""

die() {
    printf 'test-mobile-compat: %s\n' "$*" >&2
    exit 1
}

bad_arg() {
    printf 'test-mobile-compat: %s\n' "$*" >&2
    usage
    exit 2
}

log_info() {
    if ((resolve_only == 1)); then
        printf '%s\n' "$*" >&2
    else
        printf '%s\n' "$*"
    fi
}

usage() {
    cat >&2 <<'EOF'
Usage: scripts/test-mobile-compat.sh --edge <app|server> [options]

Options:
  --edge <app|server>          Required. Compatibility edge to verify.
  --repo-dir <path>            Git repository root (default: git top-level of cwd).
  --min-server-version <ver>   Minimum final server version floor for --edge app
                               (default: DEFAULT_MIN_REQUIRED_SERVER_VERSION in
                               mobile/src/auth/compatibility.ts, or v1.0.4).
  --window-days <days>         ADR-0037 release-date support window in days
                               (default: 365 for app, 180 for server; 0 disables
                               the date cutoff).
  --now <unix-seconds>         Reference UTC Unix timestamp for window evaluation
                               (default: current UTC time).
  --outpost-bin <path>         Candidate outpost binary for --edge server
                               (default: $OUTPOST_BIN, or built from --repo-dir).
  --resolve-only               Print the resolved tag (or empty on no-op) to
                               stdout and exit 0 without building or running tests.
  --tags-file <path>           Read newline-delimited '<tag> <unix-epoch>' records
                               instead of querying git tags (requires --resolve-only).
  --maestro-platform <ios|android>
                               App edge only. Also run the focused Maestro
                               compat-smoke suite (--include-tags compat-smoke)
                               against the floor server binary.
  --maestro-only               Skip the live-TLS Node integration suite and run
                               only Maestro compat-smoke (requires --maestro-platform).
  --maestro-app-path <path>    Forward --app-path to scripts/run-mobile-e2e.sh.
  --maestro-skip-build         Forward --skip-build to scripts/run-mobile-e2e.sh.
  --maestro-device <id>        Forward --device to scripts/run-mobile-e2e.sh.
  --maestro-artifacts-dir <dir> Forward --artifacts-dir to scripts/run-mobile-e2e.sh.
  --maestro-junit-out <file>   Forward --junit-out to scripts/run-mobile-e2e.sh.
  -h, --help                   Show this help text and exit.
EOF
}

cleanup() {
    if [[ -n $wt_dir && -n $repo_dir ]]; then
        git -C "$repo_dir" worktree remove --force "$wt_dir" >/dev/null 2>&1 || true
        git -C "$repo_dir" worktree prune >/dev/null 2>&1 || true
    fi
    if [[ -n $tmp_dir ]]; then
        rm -rf -- "$tmp_dir"
    fi
}

trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

abs_path() {
    local p=$1
    local dir base
    dir=$(cd -- "$(dirname -- "$p")" && pwd -P)
    base=$(basename -- "$p")
    printf '%s/%s\n' "$dir" "$base"
}

normalize_final_server_version() {
    local raw=$1
    if [[ $raw =~ ^v?([0-9]+)\.([0-9]+)\.([0-9]+)$ ]]; then
        printf 'v%d.%d.%d\n' "$((10#${BASH_REMATCH[1]}))" "$((10#${BASH_REMATCH[2]}))" "$((10#${BASH_REMATCH[3]}))"
        return 0
    fi
    return 1
}

read_default_floor_from_repo() {
    local dir=$1
    local compat_file="$dir/mobile/src/auth/compatibility.ts"
    local line raw
    if [[ -f $compat_file ]]; then
        while IFS= read -r line; do
            if [[ $line =~ DEFAULT_MIN_REQUIRED_SERVER_VERSION[[:space:]]*=[[:space:]]*[\'\"]([0-9]+\.[0-9]+\.[0-9]+)[\'\"] ]]; then
                raw=${BASH_REMATCH[1]}
                normalize_final_server_version "$raw"
                return 0
            fi
        done <"$compat_file"
        die "could not parse DEFAULT_MIN_REQUIRED_SERVER_VERSION from $compat_file"
    fi
    printf '%s\n' "$default_min_server_version"
}

# Compares two version strings with identical prefix (vX.Y.Z or mobile-vX.Y.Z).
# Echoes -1 if $1 < $2, 0 if equal, 1 if $1 > $2.
compare_semver() {
    local a=$1 b=$2
    local a_ver=${a#mobile-}
    local b_ver=${b#mobile-}
    a_ver=${a_ver#v}
    b_ver=${b_ver#v}

    local a_maj a_min a_pat b_maj b_min b_pat
    IFS='.' read -r a_maj a_min a_pat <<<"$a_ver"
    IFS='.' read -r b_maj b_min b_pat <<<"$b_ver"

    a_maj=$((10#$a_maj))
    a_min=$((10#$a_min))
    a_pat=$((10#$a_pat))
    b_maj=$((10#$b_maj))
    b_min=$((10#$b_min))
    b_pat=$((10#$b_pat))

    if ((a_maj != b_maj)); then
        ((a_maj < b_maj)) && printf '%s\n' -1 || printf '%s\n' 1
        return 0
    fi
    if ((a_min != b_min)); then
        ((a_min < b_min)) && printf '%s\n' -1 || printf '%s\n' 1
        return 0
    fi
    if ((a_pat != b_pat)); then
        ((a_pat < b_pat)) && printf '%s\n' -1 || printf '%s\n' 1
        return 0
    fi
    printf '%s\n' 0
}

collect_tag_records() {
    if [[ -n $tags_file ]]; then
        [[ -f $tags_file ]] || die "tags file not found: $tags_file"
        cat -- "$tags_file"
        return 0
    fi
    git -C "$repo_dir" for-each-ref --format='%(refname:short) %(creatordate:unix)' refs/tags
}

resolve_target_tag() {
    local pattern floor_ver
    if [[ $edge == app ]]; then
        pattern='^v([0-9]+)\.([0-9]+)\.([0-9]+)$'
        floor_ver=$min_server_version
    else
        pattern='^mobile-v([0-9]+)\.([0-9]+)\.([0-9]+)$'
        floor_ver=""
    fi

    local cutoff=0
    if ((window_days > 0)); then
        cutoff=$((now_epoch - window_days * 86400))
    fi

    # ADR-0037 support window:
    # - The supported edge is the release that was current at the cutoff date:
    #   the highest-semver eligible tag released on or before (now - window).
    # - Before any eligible tag is that old (or when --window-days 0 disables
    #   date windowing), the supported edge is the oldest (lowest-semver)
    #   eligible tag.
    local best_at_or_before_cutoff=""
    local best_oldest_eligible=""
    local eligible_count=0

    local line tag epoch cmp
    while IFS= read -r line || [[ -n $line ]]; do
        # Skip blank lines and comments.
        [[ -n $line && $line != \#* ]] || continue
        read -r tag epoch _ <<<"$line"
        [[ -n ${tag:-} && -n ${epoch:-} ]] || continue
        [[ $epoch =~ ^[0-9]+$ ]] || continue
        [[ $tag =~ $pattern ]] || continue

        if [[ -z $tags_file ]]; then
            git -C "$repo_dir" rev-parse --verify --quiet "refs/tags/${tag}^{commit}" >/dev/null || continue
        fi

        if [[ -n $floor_ver ]]; then
            cmp=$(compare_semver "$tag" "$floor_ver")
            if ((cmp < 0)); then
                continue
            fi
        fi

        eligible_count=$((eligible_count + 1))

        if [[ -z $best_oldest_eligible ]]; then
            best_oldest_eligible=$tag
        else
            cmp=$(compare_semver "$tag" "$best_oldest_eligible")
            if ((cmp < 0)); then
                best_oldest_eligible=$tag
            fi
        fi

        if ((window_days > 0 && epoch <= cutoff)); then
            if [[ -z $best_at_or_before_cutoff ]]; then
                best_at_or_before_cutoff=$tag
            else
                cmp=$(compare_semver "$tag" "$best_at_or_before_cutoff")
                if ((cmp > 0)); then
                    best_at_or_before_cutoff=$tag
                fi
            fi
        fi
    done < <(collect_tag_records)

    if ((eligible_count == 0)); then
        printf '\n'
        return 0
    fi

    if [[ -n $best_at_or_before_cutoff ]]; then
        printf '%s\n' "$best_at_or_before_cutoff"
        return 0
    fi

    printf '%s\n' "$best_oldest_eligible"
}

ensure_mobile_deps() {
    local mobile_dir=$1
    [[ -f "$mobile_dir/package.json" ]] || die "missing mobile/package.json at $mobile_dir"
    if [[ -d "$mobile_dir/node_modules" ]]; then
        return 0
    fi
    if [[ -f "$mobile_dir/package-lock.json" ]]; then
        log_info "mobile-compat ($edge edge): installing mobile dependencies via npm ci in $mobile_dir"
        npm --prefix "$mobile_dir" ci
    else
        log_info "mobile-compat ($edge edge): installing mobile dependencies via npm install in $mobile_dir"
        npm --prefix "$mobile_dir" install
    fi
}

build_go_binary() {
    local src_dir=$1 pkg=$2 out_path=$3
    shift 3
    log_info "mobile-compat ($edge edge): building $pkg from $src_dir -> $out_path"
    (cd -- "$src_dir" && go build "$@" -o "$out_path" "$pkg")
    [[ -x $out_path ]] || die "built binary is not executable: $out_path"
}

ensure_web_build() {
    local web_dir=$1
    [[ -f "$web_dir/package.json" ]] || return 0
    if [[ -d "$web_dir/build" ]]; then
        return 0
    fi
    if [[ ! -d "$web_dir/node_modules" ]]; then
        if [[ -f "$web_dir/package-lock.json" ]]; then
            log_info "mobile-compat ($edge edge): installing web dependencies via npm ci in $web_dir"
            npm --prefix "$web_dir" ci
        else
            log_info "mobile-compat ($edge edge): installing web dependencies via npm install in $web_dir"
            npm --prefix "$web_dir" install
        fi
    fi
    log_info "mobile-compat ($edge edge): building embedded web UI in $web_dir"
    npm --prefix "$web_dir" run build
}

run_maestro_smoke() {
    local outpost_bin=$1
    local seed_bin=$2

    local runner_script="$repo_dir/scripts/run-mobile-e2e.sh"
    if [[ ! -x $runner_script ]]; then
        runner_script="$script_dir/run-mobile-e2e.sh"
    fi
    [[ -x $runner_script ]] || die "Maestro E2E runner is not executable: $runner_script"

    local runner_args=(
        --platform "$maestro_platform"
        --include-tags compat-smoke
        --outpost-bin "$outpost_bin"
        --test-suite-name "mobile-compat-app-${maestro_platform}"
    )
    [[ -n $seed_bin ]] && runner_args+=(--seed-bin "$seed_bin")
    [[ -n $maestro_app_path ]] && runner_args+=(--app-path "$maestro_app_path")
    ((maestro_skip_build == 1)) && runner_args+=(--skip-build)
    [[ -n $maestro_device ]] && runner_args+=(--device "$maestro_device")
    [[ -n $maestro_artifacts_dir ]] && runner_args+=(--artifacts-dir "$maestro_artifacts_dir")
    [[ -n $maestro_junit_out ]] && runner_args+=(--junit-out "$maestro_junit_out")

    log_info "mobile-compat (app edge): running focused Maestro compat-smoke (${maestro_platform}) against ${target_tag}"
    "$runner_script" "${runner_args[@]}"
}

run_integration_suite() {
    local mobile_dir=$1
    local outpost_bin=$2
    local fakemail_bin=$3
    local relay_bin=$4
    local fakepush_bin=$5
    local fakes3_bin=$6

    local env_args=(
        -u OUTPOST_BIN
        -u OUTPOST_FAKEMAIL_BIN
        -u OUTPOST_PUSH_RELAY_BIN
        -u OUTPOST_FAKEPUSH_BIN
        -u OUTPOST_FAKES3_BIN
        "OUTPOST_BIN=$outpost_bin"
    )
    [[ -n $fakemail_bin ]] && env_args+=("OUTPOST_FAKEMAIL_BIN=$fakemail_bin")
    [[ -n $relay_bin ]] && env_args+=("OUTPOST_PUSH_RELAY_BIN=$relay_bin")
    [[ -n $fakepush_bin ]] && env_args+=("OUTPOST_FAKEPUSH_BIN=$fakepush_bin")
    [[ -n $fakes3_bin ]] && env_args+=("OUTPOST_FAKES3_BIN=$fakes3_bin")

    log_info "mobile-compat ($edge edge): running mobile integration tests in $mobile_dir against $outpost_bin"
    env "${env_args[@]}" npm --prefix "$mobile_dir" run test:integration
}

while (($# > 0)); do
    case "$1" in
        --edge)
            (($# >= 2)) || bad_arg "--edge requires a value"
            edge=$2
            shift 2
            ;;
        --repo-dir)
            (($# >= 2)) || bad_arg "--repo-dir requires a value"
            repo_dir=$2
            shift 2
            ;;
        --min-server-version)
            (($# >= 2)) || bad_arg "--min-server-version requires a value"
            min_server_version=$2
            shift 2
            ;;
        --window-days)
            (($# >= 2)) || bad_arg "--window-days requires a value"
            window_days=$2
            shift 2
            ;;
        --now)
            (($# >= 2)) || bad_arg "--now requires a value"
            now_epoch=$2
            shift 2
            ;;
        --outpost-bin)
            (($# >= 2)) || bad_arg "--outpost-bin requires a value"
            outpost_bin_arg=$2
            shift 2
            ;;
        --tags-file)
            (($# >= 2)) || bad_arg "--tags-file requires a value"
            tags_file=$2
            shift 2
            ;;
        --resolve-only)
            resolve_only=1
            shift
            ;;
        --maestro-platform)
            (($# >= 2)) || bad_arg "--maestro-platform requires a value"
            maestro_platform=$2
            shift 2
            ;;
        --maestro-only)
            maestro_only=1
            shift
            ;;
        --maestro-app-path)
            (($# >= 2)) || bad_arg "--maestro-app-path requires a value"
            maestro_app_path=$2
            shift 2
            ;;
        --maestro-skip-build)
            maestro_skip_build=1
            shift
            ;;
        --maestro-device)
            (($# >= 2)) || bad_arg "--maestro-device requires a value"
            maestro_device=$2
            shift 2
            ;;
        --maestro-artifacts-dir)
            (($# >= 2)) || bad_arg "--maestro-artifacts-dir requires a value"
            maestro_artifacts_dir=$2
            shift 2
            ;;
        --maestro-junit-out)
            (($# >= 2)) || bad_arg "--maestro-junit-out requires a value"
            maestro_junit_out=$2
            shift 2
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

if [[ $edge != app && $edge != server ]]; then
    bad_arg "--edge must be 'app' or 'server'"
fi

if [[ -n $tags_file && $resolve_only -ne 1 ]]; then
    bad_arg "--tags-file requires --resolve-only"
fi

if [[ -z $window_days ]]; then
    if [[ $edge == app ]]; then
        window_days=$default_app_window_days
    else
        window_days=$default_server_window_days
    fi
fi
[[ $window_days =~ ^[0-9]+$ ]] || bad_arg "--window-days must be a non-negative integer: $window_days"

if [[ -z $now_epoch ]]; then
    now_epoch=$(date -u +%s)
fi
[[ $now_epoch =~ ^[0-9]+$ ]] || bad_arg "--now must be a non-negative integer Unix timestamp: $now_epoch"

if [[ -n $repo_dir ]]; then
    [[ -d $repo_dir ]] || die "repo directory does not exist: $repo_dir"
    repo_dir=$(git -C "$repo_dir" rev-parse --show-toplevel) || die "not a git repository: $repo_dir"
elif [[ -z $tags_file ]]; then
    repo_dir=$(git rev-parse --show-toplevel) || die "not inside a git repository"
fi

if [[ $edge == app ]]; then
    if [[ -n $min_server_version ]]; then
        min_server_version=$(normalize_final_server_version "$min_server_version") ||
            bad_arg "--min-server-version must be a final stable semver like v1.0.4: $min_server_version"
    elif [[ -n $repo_dir ]]; then
        min_server_version=$(read_default_floor_from_repo "$repo_dir")
    else
        min_server_version=$default_min_server_version
    fi
else
    if [[ -n $min_server_version ]]; then
        bad_arg "--min-server-version is only valid with --edge app"
    fi
fi

if [[ -n $outpost_bin_arg && $edge != server ]]; then
    bad_arg "--outpost-bin is only valid with --edge server"
fi

if [[ -n $maestro_platform ]]; then
    if [[ $edge != app ]]; then
        bad_arg "--maestro-platform is only valid with --edge app"
    fi
    if [[ $maestro_platform != ios && $maestro_platform != android ]]; then
        bad_arg "--maestro-platform must be 'ios' or 'android': $maestro_platform"
    fi
fi

if [[ -z $maestro_platform ]] && ((maestro_only == 1 || maestro_skip_build == 1)) ||
    [[ -z $maestro_platform && (-n $maestro_app_path || -n $maestro_device || -n $maestro_artifacts_dir || -n $maestro_junit_out) ]]; then
    bad_arg "--maestro-only and --maestro-* options require --maestro-platform"
fi

if [[ -n $outpost_bin_arg ]]; then
    [[ -x $outpost_bin_arg ]] || die "--outpost-bin is not executable: $outpost_bin_arg"
    outpost_bin_arg=$(abs_path "$outpost_bin_arg")
fi

target_tag=$(resolve_target_tag)

if [[ -z $target_tag ]]; then
    if [[ $edge == app ]]; then
        log_info "mobile-compat (app edge): no final stable server tag >= $min_server_version found; clean no-op"
    else
        log_info "mobile-compat (server edge): no final stable mobile-v* tag found; clean no-op"
    fi
    exit 0
fi

if ((resolve_only == 1)); then
    log_info "mobile-compat ($edge edge): resolved target tag $target_tag"
    printf '%s\n' "$target_tag"
    exit 0
fi

log_info "mobile-compat ($edge edge): resolved oldest supported tag $target_tag"

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/mobile-compat-${edge}.XXXXXX")
tmp_dir=$(cd -- "$tmp_dir" && pwd -P)
wt_dir="$tmp_dir/worktree"
bin_dir="$tmp_dir/bin"
mkdir -p "$bin_dir"

git -C "$repo_dir" worktree add --quiet --detach "$wt_dir" "refs/tags/${target_tag}^{commit}" >/dev/null

outpost_bin=""
fakemail_bin=""
relay_bin=""
fakepush_bin=""
fakes3_bin=""

if [[ $edge == app ]]; then
    [[ -d "$wt_dir/cmd/outpost" ]] || die "floor tag $target_tag does not contain ./cmd/outpost"
    outpost_bin="$bin_dir/outpost"
    seed_bin=""
    if [[ -n $maestro_platform ]]; then
        ensure_web_build "$wt_dir/web"
        build_go_binary "$wt_dir" "./cmd/outpost" "$outpost_bin" -tags webui
        seed_src=""
        if [[ -d "$wt_dir/cmd/outpost-seed" ]]; then
            seed_src=$wt_dir
        elif [[ -d "$repo_dir/cmd/outpost-seed" ]]; then
            seed_src=$repo_dir
        fi
        if [[ -n $seed_src ]]; then
            seed_bin="$bin_dir/outpost-seed"
            build_go_binary "$seed_src" "./cmd/outpost-seed" "$seed_bin"
        fi
    else
        build_go_binary "$wt_dir" "./cmd/outpost" "$outpost_bin"
    fi

    if ((maestro_only == 0)); then
        # Build companion test fixtures from the current checkout ($repo_dir) so
        # their flags and control APIs always match the current mobile test suite,
        # falling back to $wt_dir only if absent in $repo_dir.
        for spec in \
            "outpost-fakemail:fakemail_bin" \
            "outpost-push-relay:relay_bin" \
            "outpost-fakepush:fakepush_bin" \
            "outpost-fakes3:fakes3_bin"; do
            cmd_name=${spec%%:*}
            var_name=${spec##*:}
            src_dir=""
            if [[ -d "$repo_dir/cmd/$cmd_name" ]]; then
                src_dir=$repo_dir
            elif [[ -d "$wt_dir/cmd/$cmd_name" ]]; then
                src_dir=$wt_dir
            fi
            if [[ -n $src_dir ]]; then
                out_path="$bin_dir/$cmd_name"
                build_go_binary "$src_dir" "./cmd/$cmd_name" "$out_path"
                printf -v "$var_name" '%s' "$out_path"
            fi
        done

        ensure_mobile_deps "$repo_dir/mobile"
        run_integration_suite "$repo_dir/mobile" \
            "$outpost_bin" "$fakemail_bin" "$relay_bin" "$fakepush_bin" "$fakes3_bin"
    fi

    if [[ -n $maestro_platform ]]; then
        run_maestro_smoke "$outpost_bin" "$seed_bin"
    fi
else
    if [[ -n $outpost_bin_arg ]]; then
        outpost_bin=$outpost_bin_arg
    elif [[ -n ${OUTPOST_BIN:-} ]]; then
        [[ -x $OUTPOST_BIN ]] || die "OUTPOST_BIN is not executable: $OUTPOST_BIN"
        outpost_bin=$(abs_path "$OUTPOST_BIN")
    else
        [[ -d "$repo_dir/cmd/outpost" ]] || die "candidate repo $repo_dir does not contain ./cmd/outpost"
        outpost_bin="$bin_dir/outpost"
        build_go_binary "$repo_dir" "./cmd/outpost" "$outpost_bin"
    fi

    # Build companion test fixtures from the checked-out mobile tag ($wt_dir)
    # when not pre-supplied via env, so fixture flags and control APIs match
    # that tag's mobile/tests/integration harness, falling back to $repo_dir.
    for spec in \
        "OUTPOST_FAKEMAIL_BIN:outpost-fakemail:fakemail_bin" \
        "OUTPOST_PUSH_RELAY_BIN:outpost-push-relay:relay_bin" \
        "OUTPOST_FAKEPUSH_BIN:outpost-fakepush:fakepush_bin" \
        "OUTPOST_FAKES3_BIN:outpost-fakes3:fakes3_bin"; do
        IFS=':' read -r env_var cmd_name var_name <<<"$spec"
        existing=${!env_var:-}
        if [[ -n $existing ]]; then
            [[ -x $existing ]] || die "$env_var is not executable: $existing"
            printf -v "$var_name" '%s' "$(abs_path "$existing")"
        else
            src_dir=""
            if [[ -d "$wt_dir/cmd/$cmd_name" ]]; then
                src_dir=$wt_dir
            elif [[ -d "$repo_dir/cmd/$cmd_name" ]]; then
                src_dir=$repo_dir
            fi
            if [[ -n $src_dir ]]; then
                out_path="$bin_dir/$cmd_name"
                build_go_binary "$src_dir" "./cmd/$cmd_name" "$out_path"
                printf -v "$var_name" '%s' "$out_path"
            fi
        fi
    done

    ensure_mobile_deps "$wt_dir/mobile"
    run_integration_suite "$wt_dir/mobile" \
        "$outpost_bin" "$fakemail_bin" "$relay_bin" "$fakepush_bin" "$fakes3_bin"
fi

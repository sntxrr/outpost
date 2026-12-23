#!/usr/bin/env bash
# ADR-0039 / ADR-0037 two-edge Outpost Drive compatibility harness (Ticket #1303).
#
#   --edge drive    Resolves the oldest supported Drive-capable final server tag
#                   (vX.Y.Z within the 12-month window), compiles ./cmd/outpost
#                   in a temporary git worktree, probes GET /api/v1/meta over
#                   direct HTTPS, filters out only non-baseline tests requiring
#                   capabilities newer than the floor server, and runs the
#                   current checkout's live-TLS integration suites against it.
#                   Clean no-op (exit 0) until the first Drive-capable tag exists.
#
#   --edge server   Resolves the oldest supported final drive-v* tag (within the
#                   6-month window), checks it out in a temporary git worktree,
#                   probes the candidate server's GET /api/v1/meta over HTTPS,
#                   and runs that older client's live-TLS integration suites
#                   against the candidate ./cmd/outpost binary. Clean no-op
#                   (exit 0) until the first final drive-v* tag exists.
#
#   --edge current  Probes and runs the full live-TLS compatibility harness
#                   against a compiled current ./cmd/outpost binary so the
#                   harness is proven green before the first floor tag is cut.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)
readonly script_dir
readonly select_script="$script_dir/select-floor-tag.sh"
readonly probe_script="$script_dir/probe-meta.py"
readonly filter_script="$script_dir/filter-tests.py"
readonly default_manifest="$script_dir/capabilities-manifest.json"

edge=""
repo_dir=""
min_server_version=""
window_days=""
now_epoch=""
outpost_bin_arg=""
fakes3_bin_arg=""
manifest_arg=""
tags_file=""
resolve_only=0

tmp_dir=""
wt_dir=""

die() {
    printf 'drive-compat: %s\n' "$*" >&2
    exit 1
}

bad_arg() {
    printf 'drive-compat: %s\n' "$*" >&2
    usage
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: drive/tests/compat/run-compat.sh --edge <drive|server|current> [options]

Options:
  --edge <drive|server|current> Required. Compatibility edge to verify.
  --repo-dir <path>             Git repository root (default: git top-level of cwd).
  --min-server-version <ver>    Minimum final server version floor for --edge drive.
  --window-days <days>          Support window in days (default: 365 drive, 180 server).
  --now <unix-seconds>          Reference UTC Unix timestamp for window evaluation.
  --outpost-bin <path>          Candidate outpost binary for --edge server or current
                                (default: $OUTPOST_BIN, or compiled from --repo-dir).
  --outpost-fakes3-bin <path>   Optional prebuilt outpost-fakes3 binary for --edge server or current.
  --manifest <path>             Optional capabilities-manifest.json override.
  --resolve-only                Print the resolved floor tag (or empty on no-op) to
                                stdout and exit 0 without building or running tests.
  --tags-file <path>            Read '<tag> <unix-epoch>' records (requires --resolve-only).
  -h, --help                    Show this help text and exit.
EOF
}

cleanup() {
    if [[ -n $wt_dir && -n $repo_dir ]]; then
        git -C "$repo_dir" worktree remove --force "$wt_dir" >/dev/null 2>&1 || true
    fi
    if [[ -n $tmp_dir && -d $tmp_dir ]]; then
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

build_go_binary() {
    local src_dir=$1 pkg=$2 out_path=$3
    printf 'drive-compat (%s edge): building %s from %s -> %s\n' "$edge" "$pkg" "$src_dir" "$out_path"
    (cd -- "$src_dir" && CGO_ENABLED=0 go build -o "$out_path" "$pkg")
    [[ -x $out_path ]] || die "built binary is not executable: $out_path"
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
        --outpost-fakes3-bin)
            (($# >= 2)) || bad_arg "--outpost-fakes3-bin requires a value"
            fakes3_bin_arg=$2
            shift 2
            ;;
        --manifest)
            (($# >= 2)) || bad_arg "--manifest requires a value"
            manifest_arg=$2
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
        -h | --help)
            usage
            exit 0
            ;;
        *)
            bad_arg "unexpected argument: $1"
            ;;
    esac
done

if [[ $edge != drive && $edge != server && $edge != current ]]; then
    bad_arg "--edge must be 'drive', 'server', or 'current'"
fi

if [[ -n $tags_file && $resolve_only -ne 1 ]]; then
    bad_arg "--tags-file requires --resolve-only"
fi

if ((resolve_only == 1)) && [[ $edge == current ]]; then
    bad_arg "--resolve-only is only valid with --edge drive or --edge server"
fi

if [[ -n $min_server_version && $edge != drive ]]; then
    bad_arg "--min-server-version is only valid with --edge drive"
fi

if [[ (-n $outpost_bin_arg || -n $fakes3_bin_arg) && $edge == drive ]]; then
    bad_arg "--outpost-bin and --outpost-fakes3-bin are only valid with --edge server or --edge current"
fi

if [[ -n $repo_dir ]]; then
    [[ -d $repo_dir ]] || die "repo directory does not exist: $repo_dir"
    if [[ $edge == current ]]; then
        repo_dir=$(cd -- "$repo_dir" && pwd -P)
    else
        repo_dir=$(git -C "$repo_dir" rev-parse --show-toplevel) || die "not a git repository: $repo_dir"
    fi
elif [[ $edge == current ]]; then
    if repo_dir=$(git rev-parse --show-toplevel 2>/dev/null); then
        :
    else
        repo_dir=$(cd -- "$script_dir/../../.." && pwd -P)
    fi
elif [[ -z $tags_file ]]; then
    repo_dir=$(git rev-parse --show-toplevel) || die "not inside a git repository"
fi

if [[ -n $outpost_bin_arg ]]; then
    [[ -x $outpost_bin_arg ]] || die "--outpost-bin is not executable: $outpost_bin_arg"
    outpost_bin_arg=$(abs_path "$outpost_bin_arg")
fi

if [[ -n $fakes3_bin_arg ]]; then
    [[ -x $fakes3_bin_arg ]] || die "--outpost-fakes3-bin is not executable: $fakes3_bin_arg"
    fakes3_bin_arg=$(abs_path "$fakes3_bin_arg")
fi

if [[ -n $manifest_arg ]]; then
    [[ -f $manifest_arg ]] || die "--manifest file not found: $manifest_arg"
    manifest_arg=$(abs_path "$manifest_arg")
fi

target_tag="current"
if [[ $edge == drive || $edge == server ]]; then
    select_args=(--edge "$edge")
    [[ -n $repo_dir ]] && select_args+=(--repo-dir "$repo_dir")
    [[ -n $min_server_version ]] && select_args+=(--min-server-version "$min_server_version")
    [[ -n $window_days ]] && select_args+=(--window-days "$window_days")
    [[ -n $now_epoch ]] && select_args+=(--now "$now_epoch")
    [[ -n $tags_file ]] && select_args+=(--tags-file "$tags_file")

    target_tag=$("$select_script" "${select_args[@]}")
    if [[ -z $target_tag ]]; then
        exit 0
    fi
    if ((resolve_only == 1)); then
        printf '%s\n' "$target_tag"
        exit 0
    fi
fi

tmp_dir=$(mktemp -d "${TMPDIR:-/tmp}/drive-compat-${edge}.XXXXXX")
tmp_dir=$(cd -- "$tmp_dir" && pwd -P)
bin_dir="$tmp_dir/bin"
mkdir -p "$bin_dir"

outpost_bin=""
fakes3_bin=""
drive_dir=""
manifest_path=""
allow_missing_files=0

if [[ $edge == drive ]]; then
    wt_dir="$tmp_dir/worktree"
    git -C "$repo_dir" worktree add --quiet --detach "$wt_dir" "refs/tags/${target_tag}^{commit}" >/dev/null
    [[ -d "$wt_dir/cmd/outpost" ]] || die "floor server tag $target_tag does not contain ./cmd/outpost"

    outpost_bin="$bin_dir/outpost"
    build_go_binary "$wt_dir" "./cmd/outpost" "$outpost_bin"

    # Companion fake-S3 fixture comes from the current checkout so its flags/API
    # match the current Drive test suite, falling back to the tag worktree only if absent.
    if [[ -d "$repo_dir/cmd/outpost-fakes3" ]]; then
        fakes3_bin="$bin_dir/outpost-fakes3"
        build_go_binary "$repo_dir" "./cmd/outpost-fakes3" "$fakes3_bin"
    elif [[ -d "$wt_dir/cmd/outpost-fakes3" ]]; then
        fakes3_bin="$bin_dir/outpost-fakes3"
        build_go_binary "$wt_dir" "./cmd/outpost-fakes3" "$fakes3_bin"
    fi

    drive_dir="$repo_dir/drive"
    if [[ -n $manifest_arg ]]; then
        manifest_path=$manifest_arg
    elif [[ -f "$repo_dir/drive/tests/compat/capabilities-manifest.json" ]]; then
        manifest_path="$repo_dir/drive/tests/compat/capabilities-manifest.json"
    else
        manifest_path=$default_manifest
    fi
elif [[ $edge == server ]]; then
    wt_dir="$tmp_dir/worktree"
    git -C "$repo_dir" worktree add --quiet --detach "$wt_dir" "refs/tags/${target_tag}^{commit}" >/dev/null
    [[ -f "$wt_dir/drive/Cargo.toml" ]] || die "floor Drive tag $target_tag does not contain drive/Cargo.toml"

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

    if [[ -n $fakes3_bin_arg ]]; then
        fakes3_bin=$fakes3_bin_arg
    elif [[ -n ${OUTPOST_FAKES3_BIN:-} ]]; then
        [[ -x $OUTPOST_FAKES3_BIN ]] || die "OUTPOST_FAKES3_BIN is not executable: $OUTPOST_FAKES3_BIN"
        fakes3_bin=$(abs_path "$OUTPOST_FAKES3_BIN")
    elif [[ -d "$wt_dir/cmd/outpost-fakes3" ]]; then
        fakes3_bin="$bin_dir/outpost-fakes3"
        build_go_binary "$wt_dir" "./cmd/outpost-fakes3" "$fakes3_bin"
    elif [[ -d "$repo_dir/cmd/outpost-fakes3" ]]; then
        fakes3_bin="$bin_dir/outpost-fakes3"
        build_go_binary "$repo_dir" "./cmd/outpost-fakes3" "$fakes3_bin"
    fi

    drive_dir="$wt_dir/drive"
    if [[ -n $manifest_arg ]]; then
        manifest_path=$manifest_arg
    elif [[ -f "$wt_dir/drive/tests/compat/capabilities-manifest.json" ]]; then
        manifest_path="$wt_dir/drive/tests/compat/capabilities-manifest.json"
    else
        manifest_path=$default_manifest
        allow_missing_files=1
    fi
else
    # --edge current: prove the entire compat harness end-to-end against current checkout.
    if [[ -n $outpost_bin_arg ]]; then
        outpost_bin=$outpost_bin_arg
    elif [[ -n ${OUTPOST_BIN:-} ]]; then
        [[ -x $OUTPOST_BIN ]] || die "OUTPOST_BIN is not executable: $OUTPOST_BIN"
        outpost_bin=$(abs_path "$OUTPOST_BIN")
    else
        [[ -d "$repo_dir/cmd/outpost" ]] || die "repo $repo_dir does not contain ./cmd/outpost"
        outpost_bin="$bin_dir/outpost"
        build_go_binary "$repo_dir" "./cmd/outpost" "$outpost_bin"
    fi

    if [[ -n $fakes3_bin_arg ]]; then
        fakes3_bin=$fakes3_bin_arg
    elif [[ -n ${OUTPOST_FAKES3_BIN:-} ]]; then
        [[ -x $OUTPOST_FAKES3_BIN ]] || die "OUTPOST_FAKES3_BIN is not executable: $OUTPOST_FAKES3_BIN"
        fakes3_bin=$(abs_path "$OUTPOST_FAKES3_BIN")
    elif [[ -d "$repo_dir/cmd/outpost-fakes3" ]]; then
        fakes3_bin="$bin_dir/outpost-fakes3"
        build_go_binary "$repo_dir" "./cmd/outpost-fakes3" "$fakes3_bin"
    fi

    drive_dir="$repo_dir/drive"
    if [[ -n $manifest_arg ]]; then
        manifest_path=$manifest_arg
    elif [[ -f "$repo_dir/drive/tests/compat/capabilities-manifest.json" ]]; then
        manifest_path="$repo_dir/drive/tests/compat/capabilities-manifest.json"
    else
        manifest_path=$default_manifest
    fi
fi

[[ -f "$drive_dir/Cargo.toml" ]] || die "missing drive/Cargo.toml at $drive_dir"

meta_json="$tmp_dir/meta.json"
plan_json="$tmp_dir/plan.json"

printf 'drive-compat (%s edge): probing live HTTPS GET /api/v1/meta on %s\n' "$edge" "$outpost_bin"
python3 -I "$probe_script" --outpost-bin "$outpost_bin" >"$meta_json"

filter_args=(
    --meta "$meta_json"
    --manifest "$manifest_path"
    --drive-dir "$drive_dir"
)
if ((allow_missing_files == 1)); then
    filter_args+=(--allow-missing-files)
fi
if [[ $edge == server || $edge == current ]]; then
    filter_args+=(--forbid-skips)
fi

python3 -I "$filter_script" "${filter_args[@]}" >"$plan_json"

server_version=$(jq -r '.server_version' "$plan_json")
drive_proto=$(jq -r '.drive_protocol_revision' "$plan_json")
caps_csv=$(jq -r '.server_capabilities | join(",")' "$plan_json")
expected_run_count=$(jq -r '.run | length' "$plan_json")

printf 'drive-compat (%s edge): target=%s server_version=%s drive_protocol_revision=%s capabilities=[%s]\n' \
    "$edge" "$target_tag" "$server_version" "$drive_proto" "$caps_csv"

skip_rows=()
skip_data=$(jq -r '.skip[] | [.package, .test, (.test_name // ""), .reason] | join("\u001f")' "$plan_json")
if [[ -n $skip_data ]]; then
    while IFS= read -r row; do
        [[ -n $row ]] && skip_rows+=("$row")
    done <<<"$skip_data"
fi

skipped_count=0
for row in "${skip_rows[@]+"${skip_rows[@]}"}"; do
    IFS=$'\x1f' read -r s_pkg s_test s_name s_reason <<<"$row"
    [[ -n $s_pkg ]] || continue
    label="${s_pkg}::${s_test}"
    [[ -n $s_name ]] && label="${label}::${s_name}"
    printf 'drive-compat (%s edge): SKIP %s (%s)\n' "$edge" "$label" "$s_reason"
    skipped_count=$((skipped_count + 1))
done

run_rows=()
run_data=$(jq -r '.run[] | [.package, .test, (.test_name // ""), (.needs_fakes3 | tostring), ((.exclude_tests // []) | join(","))] | join("\u001f")' "$plan_json")
if [[ -n $run_data ]]; then
    while IFS= read -r row; do
        [[ -n $row ]] && run_rows+=("$row")
    done <<<"$run_data"
fi

executed_count=0
for row in "${run_rows[@]+"${run_rows[@]}"}"; do
    IFS=$'\x1f' read -r r_pkg r_test r_name r_fakes3 r_exclude_csv <<<"$row"
    [[ -n $r_pkg ]] || continue
    label="${r_pkg}::${r_test}"
    [[ -n $r_name ]] && label="${label}::${r_name}"

    env_args=(
        -u OUTPOST_BIN
        -u OUTPOST_FAKES3_BIN
        "OUTPOST_BIN=$outpost_bin"
        "OUTPOST_DRIVE_COMPAT_SERVER_CAPABILITIES=$caps_csv"
        "OUTPOST_DRIVE_COMPAT_PROTOCOL_REVISION=$drive_proto"
    )
    if [[ $r_fakes3 == "true" ]]; then
        [[ -n $fakes3_bin ]] || die "suite $label requires outpost-fakes3 binary, but none was found"
        env_args+=("OUTPOST_FAKES3_BIN=$fakes3_bin")
    fi

    libtest_filter_args=(--include-ignored)
    if [[ -n $r_name ]]; then
        libtest_filter_args+=(--exact "$r_name")
    elif [[ -n $r_exclude_csv ]]; then
        libtest_filter_args+=(--exact)
        IFS=',' read -r -a excluded_names <<<"$r_exclude_csv"
        for ex in "${excluded_names[@]}"; do
            [[ -n $ex ]] && libtest_filter_args+=(--skip "$ex")
        done
    fi

    list_args=(
        test
        --locked
        --manifest-path "$drive_dir/Cargo.toml"
        --package "$r_pkg"
        --test "$r_test"
        --
        --list
        "${libtest_filter_args[@]}"
    )

    list_out=$( (cd -- "$drive_dir" && env "${env_args[@]}" cargo "${list_args[@]}" </dev/null) )
    matched_tests=$(printf '%s\n' "$list_out" | grep -Ec ': test$' || true)
    if ((matched_tests < 1)); then
        die "suite $label matched 0 tests (refusing vacuous pass); --list output:\n$list_out"
    fi

    cargo_args=(
        test
        --locked
        --manifest-path "$drive_dir/Cargo.toml"
        --package "$r_pkg"
        --test "$r_test"
        --
        "${libtest_filter_args[@]}"
        --nocapture
    )

    printf 'drive-compat (%s edge): RUN %s (%d test(s))\n' "$edge" "$label" "$matched_tests"
    (cd -- "$drive_dir" && env "${env_args[@]}" cargo "${cargo_args[@]}" </dev/null)
    executed_count=$((executed_count + 1))
done

if ((executed_count != expected_run_count)); then
    die "executed suite count ($executed_count) did not match planned count ($expected_run_count)"
fi

printf 'drive-compat (%s edge): summary target=%s server_version=%s drive_protocol_revision=%s executed=%d skipped=%d\n' \
    "$edge" "$target_tag" "$server_version" "$drive_proto" "$executed_count" "$skipped_count"

#!/usr/bin/env bash
# Resolves the oldest supported floor release tag for Outpost Drive two-edge
# compatibility CI (ADR-0039 / ADR-0037 / Ticket #1303).
#
#   --edge drive   Resolves the oldest supported final Drive-capable server tag
#                  (vX.Y.Z >= MIN_DRIVE_SERVER_VERSION, advertising drive_oauth
#                  and drive_protocol_revision, within the 12-month / 365-day
#                  window). Prints empty stdout and exits 0 (clean no-op) until
#                  the first Drive-capable final server tag exists.
#
#   --edge server  Resolves the oldest supported final Outpost Drive release tag
#                  (drive-vX.Y.Z within the 6-month / 180-day window). Prints
#                  empty stdout and exits 0 (clean no-op) until the first final
#                  drive-v* tag exists.
set -euo pipefail

readonly default_min_server_version="v1.1.0"
readonly default_drive_window_days=365
readonly default_server_window_days=180

edge=""
repo_dir=""
min_server_version=""
window_days=""
now_epoch=""
tags_file=""
skip_capability_tag_check=0

die() {
    printf 'select-floor-tag: %s\n' "$*" >&2
    exit 1
}

bad_arg() {
    printf 'select-floor-tag: %s\n' "$*" >&2
    usage
    exit 2
}

usage() {
    cat >&2 <<'EOF'
Usage: drive/tests/compat/select-floor-tag.sh --edge <drive|server> [options]

Options:
  --edge <drive|server>        Required. Compatibility edge to resolve.
  --repo-dir <path>            Git repository root (default: git top-level of cwd).
  --min-server-version <ver>   Minimum final server version floor for --edge drive
                               (default: MIN_DRIVE_SERVER_VERSION in
                               drive/crates/outpost-drive-core/src/updates.rs, or v1.1.0).
  --window-days <days>         Support window in days (default: 365 for drive,
                               180 for server; 0 disables the date cutoff).
  --now <unix-seconds>         Reference UTC Unix timestamp for window evaluation
                               (default: current UTC time).
  --tags-file <path>           Read newline-delimited '<tag> <unix-epoch>' records
                               instead of querying git tags.
  --skip-capability-tag-check  Skip git-tree verification of drive_oauth /
                               drive_protocol_revision on --edge drive.
  -h, --help                   Show this help text and exit.
EOF
}

normalize_final_server_version() {
    local raw=$1
    if [[ $raw =~ ^v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]; then
        printf 'v%s.%s.%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}" "${BASH_REMATCH[3]}"
        return 0
    fi
    return 1
}

read_default_floor_from_repo() {
    local dir=$1
    local updates_file="$dir/drive/crates/outpost-drive-core/src/updates.rs"
    local line raw
    if [[ -f $updates_file ]]; then
        while IFS= read -r line; do
            if [[ $line =~ MIN_DRIVE_SERVER_VERSION:[[:space:]]*\&str[[:space:]]*=[[:space:]]*\"([^\"]+)\" ]]; then
                raw=${BASH_REMATCH[1]}
                normalize_final_server_version "$raw" ||
                    die "invalid MIN_DRIVE_SERVER_VERSION '$raw' in $updates_file"
                return 0
            fi
        done <"$updates_file"
        die "could not parse MIN_DRIVE_SERVER_VERSION from $updates_file"
    fi
    printf '%s\n' "$default_min_server_version"
}

# Compares two final semver strings with identical prefix (vX.Y.Z or drive-vX.Y.Z).
# Prints -1 if $1 < $2, 0 if equal, 1 if $1 > $2.
compare_semver() {
    local a=$1 b=$2
    local a_ver=${a#drive-}
    local b_ver=${b#drive-}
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
    git -C "$repo_dir" for-each-ref --format='%(refname:strip=2) %(creatordate:unix)' refs/tags
}

git_grep_tag() {
    local tag=$1 needle=$2
    local err_out status=0
    err_out=$(git -C "$repo_dir" grep -q "$needle" "refs/tags/${tag}^{commit}" -- internal/ api/openapi.json 2>&1) || status=$?
    if ((status == 0)); then
        return 0
    elif ((status == 1)); then
        return 1
    fi
    die "git grep failed while inspecting tag $tag for $needle (exit $status): $err_out"
}

tag_advertises_drive_support() {
    local tag=$1
    git_grep_tag "$tag" '"drive_oauth"' && git_grep_tag "$tag" '"drive_protocol_revision"'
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
        --tags-file)
            (($# >= 2)) || bad_arg "--tags-file requires a value"
            tags_file=$2
            shift 2
            ;;
        --skip-capability-tag-check)
            skip_capability_tag_check=1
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

if [[ $edge != drive && $edge != server ]]; then
    bad_arg "--edge must be 'drive' or 'server'"
fi

if [[ -z $window_days ]]; then
    if [[ $edge == drive ]]; then
        window_days=$default_drive_window_days
    else
        window_days=$default_server_window_days
    fi
fi
[[ $window_days =~ ^[0-9]+$ ]] || bad_arg "--window-days must be a non-negative integer: $window_days"

if [[ -z $now_epoch ]]; then
    now_epoch=$(date -u +%s)
fi
[[ $now_epoch =~ ^[0-9]+$ ]] || bad_arg "--now must be a non-negative integer Unix timestamp: $now_epoch"

if [[ $edge == drive ]]; then
    if [[ -n $min_server_version ]]; then
        min_server_version=$(normalize_final_server_version "$min_server_version") ||
            bad_arg "--min-server-version must be a final stable semver like v1.1.0: $min_server_version"
    fi
else
    if [[ -n $min_server_version ]]; then
        bad_arg "--min-server-version is only valid with --edge drive"
    fi
fi

if [[ -n $repo_dir ]]; then
    [[ -d $repo_dir ]] || die "repo directory does not exist: $repo_dir"
    repo_dir=$(git -C "$repo_dir" rev-parse --show-toplevel) || die "not a git repository: $repo_dir"
elif [[ -z $tags_file ]]; then
    repo_dir=$(git rev-parse --show-toplevel) || die "not inside a git repository"
fi

if [[ $edge == drive && -z $min_server_version ]]; then
    if [[ -n $repo_dir ]]; then
        min_server_version=$(read_default_floor_from_repo "$repo_dir")
    else
        min_server_version=$default_min_server_version
    fi
fi

if [[ $edge == drive ]]; then
    pattern='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
    floor_ver=$min_server_version
else
    pattern='^drive-v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
    floor_ver=""
fi

cutoff=0
if ((window_days > 0)); then
    cutoff=$((now_epoch - window_days * 86400))
fi

# ADR-0037 / ADR-0039 support window:
# - The supported edge is the release that was current at the cutoff date:
#   the highest-semver eligible tag released on or before (now - window).
# - Before any eligible tag is that old (or when --window-days 0 disables
#   date windowing), the supported edge is the oldest (lowest-semver)
#   eligible tag.
best_at_or_before_cutoff=""
best_oldest_eligible=""
eligible_count=0
below_floor_drive_tag=""

tag_records=$(collect_tag_records)

while IFS= read -r line || [[ -n $line ]]; do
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
            if [[ $edge == drive && -z $tags_file && $skip_capability_tag_check -eq 0 ]]; then
                if tag_advertises_drive_support "$tag"; then
                    if [[ -z $below_floor_drive_tag ]] || (($(compare_semver "$tag" "$below_floor_drive_tag") < 0)); then
                        below_floor_drive_tag=$tag
                    fi
                fi
            fi
            continue
        fi
    fi

    if [[ $edge == drive && -z $tags_file && $skip_capability_tag_check -eq 0 ]]; then
        if ! tag_advertises_drive_support "$tag"; then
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
done <<<"$tag_records"

if ((eligible_count == 0)); then
    if [[ $edge == drive ]]; then
        if [[ -n $below_floor_drive_tag ]]; then
            printf 'WARNING: drive-compat (drive edge): tag %s advertises Drive support but is below floor %s (MIN_DRIVE_SERVER_VERSION); update updates.rs if Drive shipped earlier\n' \
                "$below_floor_drive_tag" "$min_server_version" >&2
        fi
        printf 'drive-compat (drive edge): no final Drive-capable server tag >= %s found; clean no-op\n' "$min_server_version" >&2
    else
        printf 'drive-compat (server edge): no final drive-v* tag found; clean no-op\n' >&2
    fi
    exit 0
fi

resolved=$best_oldest_eligible
if [[ -n $best_at_or_before_cutoff ]]; then
    resolved=$best_at_or_before_cutoff
fi

printf 'drive-compat (%s edge): resolved floor tag %s\n' "$edge" "$resolved" >&2
printf '%s\n' "$resolved"

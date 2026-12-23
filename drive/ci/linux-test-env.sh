#!/usr/bin/env bash
# Reproducible Linux Docker/Colima test container harness for Outpost Drive.
#
# Mounts the repository at /workspace with persistent named Docker volumes for
# Cargo registry/git and Go build/module caches, a per-worktree Cargo target
# volume (so sibling worktrees never share stale build artifacts), and forwards
# /dev/fuse (with SYS_ADMIN) whenever the Linux Docker VM exposes it.
#
# Usage:
#   drive/ci/linux-test-env.sh                  # Build image (if needed) and run all drive/ci checks
#   drive/ci/linux-test-env.sh --build          # Force rebuild the container image
#   drive/ci/linux-test-env.sh --shell          # Open an interactive bash shell in the container
#   drive/ci/linux-test-env.sh -- <cmd...>      # Run an arbitrary command inside the container
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../.." && pwd)
dockerfile="$script_dir/Dockerfile"

usage() {
    cat >&2 <<'EOF'
Usage: drive/ci/linux-test-env.sh [options] [-- <command...>]

Options:
  --build         Force rebuild of the Linux test container image.
  --ci            Run all executable drive/ci/*.sh check scripts inside the container (default when no command is given).
  --shell         Start an interactive bash shell inside the container.
  --no-fuse       Do not pass --device /dev/fuse or --cap-add SYS_ADMIN.
  -h, --help      Show this help text and exit.
EOF
}

force_build=0
mode="ci"
enable_fuse=1
cmd=()

while (($# > 0)); do
    case "$1" in
        --build)
            force_build=1
            shift
            ;;
        --ci)
            mode="ci"
            shift
            ;;
        --shell)
            mode="shell"
            shift
            ;;
        --no-fuse)
            enable_fuse=0
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        --)
            shift
            cmd=("$@")
            mode="exec"
            break
            ;;
        -*)
            echo "linux-test-env: unknown option: $1" >&2
            usage
            exit 2
            ;;
        *)
            cmd=("$@")
            mode="exec"
            break
            ;;
    esac
done

if ! command -v docker >/dev/null 2>&1; then
    echo "linux-test-env: docker is required (start Colima or Docker Desktop first)." >&2
    exit 1
fi

go_version=$(awk '$1 == "go" { print $2; exit }' "$repo_root/go.mod")
if [[ -z $go_version ]]; then
    echo "linux-test-env: could not read Go version from $repo_root/go.mod" >&2
    exit 1
fi

rust_toolchain=$(awk -F'"' '/^channel[[:space:]]*=/ { print $2; exit }' "$repo_root/drive/rust-toolchain.toml")
if [[ -z $rust_toolchain ]]; then
    echo "linux-test-env: could not read Rust channel from $repo_root/drive/rust-toolchain.toml" >&2
    exit 1
fi

short_sha256() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum | cut -c1-12
    else
        shasum -a 256 | cut -c1-12
    fi
}

# Tag the image by a short hash of Dockerfile + pinned Go/Rust versions so edits
# rebuild automatically without clobbering unrelated checkouts.
image_hash=$(
    {
        printf '%s\n%s\n' "$go_version" "$rust_toolchain"
        cat "$dockerfile"
    } | short_sha256
)
image_tag="outpost-drive-test-env:${image_hash}"

if ((force_build)) || ! docker image inspect "$image_tag" >/dev/null 2>&1; then
    echo "==> Building Linux test container image ${image_tag} (Go ${go_version}, Rust ${rust_toolchain})" >&2
    docker build \
        --build-arg "GO_VERSION=${go_version}" \
        --build-arg "RUST_TOOLCHAIN=${rust_toolchain}" \
        -t "$image_tag" \
        -f "$dockerfile" \
        "$script_dir"
fi

# Shared download caches stay fast across worktrees, while CARGO_TARGET_DIR is
# scoped per worktree path hash so sibling worktrees mounted at /workspace never
# reuse stale compiled artifacts from another branch.
repo_hash=$(printf '%s' "$repo_root" | short_sha256)
cargo_registry_vol="${OUTPOST_DRIVE_CARGO_REGISTRY_VOL:-outpost-drive-cargo-registry}"
cargo_git_vol="${OUTPOST_DRIVE_CARGO_GIT_VOL:-outpost-drive-cargo-git}"
cargo_target_vol="${OUTPOST_DRIVE_CARGO_TARGET_VOL:-outpost-drive-cargo-target-${repo_hash}}"
go_cache_vol="${OUTPOST_DRIVE_GO_CACHE_VOL:-outpost-drive-go-cache}"

docker_args=(
    run --rm
    -v "${repo_root}:/workspace"
    -v "${cargo_registry_vol}:/usr/local/cargo/registry"
    -v "${cargo_git_vol}:/usr/local/cargo/git"
    -v "${cargo_target_vol}:/cache/cargo-target"
    -v "${go_cache_vol}:/cache/go-cache"
    -e "GOPATH=/cache/go-cache/pkg"
    -e "GOCACHE=/cache/go-cache/build"
    -e "CARGO_TARGET_DIR=/cache/cargo-target"
    -e "OUTPOST_DRIVE_IN_CONTAINER=1"
    -e "LANG=C.UTF-8"
    -e "LC_ALL=C.UTF-8"
    -w /workspace
)

if [[ -n ${RUST_BACKTRACE:-} ]]; then
    docker_args+=(-e "RUST_BACKTRACE=${RUST_BACKTRACE}")
fi

# Forward /dev/fuse when available in the Docker Linux kernel (Colima / Linux hosts).
if ((enable_fuse)); then
    if docker run --rm --device /dev/fuse --cap-add SYS_ADMIN "$image_tag" test -c /dev/fuse >/dev/null 2>&1; then
        docker_args+=(--device /dev/fuse --cap-add SYS_ADMIN --security-opt apparmor:unconfined)
    else
        echo "linux-test-env: /dev/fuse unavailable in Docker VM; continuing without FUSE device passthrough." >&2
    fi
fi

if [[ $mode == "shell" ]]; then
    if [[ -t 0 && -t 1 ]]; then
        docker_args+=(-it)
    fi
    exec docker "${docker_args[@]}" "$image_tag" bash
elif [[ $mode == "exec" ]]; then
    if [[ -t 0 && -t 1 ]]; then
        docker_args+=(-it)
    fi
    exec docker "${docker_args[@]}" "$image_tag" "${cmd[@]}"
else
    # Run all executable drive/ci/*.sh check scripts in sorted order (excluding this harness).
    exec docker "${docker_args[@]}" "$image_tag" bash -euo pipefail -c '
        found=0
        for script in drive/ci/*.sh; do
            [ -f "$script" ] || continue
            base=$(basename "$script")
            [ "$base" = "linux-test-env.sh" ] && continue
            [ -x "$script" ] || continue
            found=1
            echo "==> Running $script"
            "$script"
        done
        if [ "$found" -eq 0 ]; then
            echo "No executable check scripts found under drive/ci/." >&2
            exit 1
        fi
    '
fi

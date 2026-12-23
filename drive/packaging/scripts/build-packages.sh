#!/usr/bin/env bash
# Builds real split .deb and/or .rpm packages via nfpm from staged split trees
# (Ticket #1304 / ADR-0039). Reused by drive/ci/10-packaging.sh and #1305 release CI.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../../.." && pwd)
nfpm_dir="$repo_root/drive/packaging/nfpm"

usage() {
    cat >&2 <<'EOF'
Usage: build-packages.sh [options]

Options:
  --format <deb|rpm>         Required package format to build.
  --stage-dir <dir>          Required directory containing staged split trees from stage-split-trees.sh.
  --output-dir <dir>         Required output directory for built .deb / .rpm files.
  --version <ver>            Package upstream version (default: workspace version in drive/Cargo.toml).
  --release <rel>            Package release number (default: 1).
  --distro-tag <tag>         Optional distro suffix appended to release (e.g. deb13, ubuntu24.04, fc42).
  --arch <amd64|arm64>       Target Go/Debian arch for native packages (default: host arch).
  --packages <csv>           Comma-separated subset of packages to build
                             (default: all 6 split packages).
  -h, --help                 Show this help text and exit.
EOF
}

format=""
stage_dir=""
output_dir=""
version=""
release="1"
distro_tag=""
arch=""
packages_csv="outpost-drive,outpost-drive-tray,outpost-drive-dolphin,outpost-drive-nautilus,outpost-drive-nemo,outpost-drive-caja"

while (($# > 0)); do
    case "$1" in
        --format)
            format="${2:-}"
            shift 2
            ;;
        --stage-dir)
            stage_dir="${2:-}"
            shift 2
            ;;
        --output-dir)
            output_dir="${2:-}"
            shift 2
            ;;
        --version)
            version="${2:-}"
            shift 2
            ;;
        --release)
            release="${2:-}"
            shift 2
            ;;
        --distro-tag)
            distro_tag="${2:-}"
            shift 2
            ;;
        --arch)
            arch="${2:-}"
            shift 2
            ;;
        --packages)
            packages_csv="${2:-}"
            shift 2
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "build-packages: unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

if [[ $format != "deb" && $format != "rpm" ]]; then
    echo "build-packages: --format must be 'deb' or 'rpm'" >&2
    usage
    exit 2
fi

if [[ -z $stage_dir || ! -d $stage_dir ]]; then
    echo "build-packages: --stage-dir must point to an existing directory" >&2
    exit 2
fi

if [[ -z $output_dir ]]; then
    echo "build-packages: --output-dir is required" >&2
    exit 2
fi

if ! command -v nfpm >/dev/null 2>&1; then
    echo "build-packages: nfpm is required on PATH" >&2
    exit 1
fi

if [[ -z $version ]]; then
    version=$(awk -F'"' '/^version[[:space:]]*=/ { print $2; exit }' "$repo_root/drive/Cargo.toml")
    if [[ -z $version ]]; then
        echo "build-packages: could not read workspace version from drive/Cargo.toml" >&2
        exit 1
    fi
fi

if [[ -z $arch ]]; then
    case "$(uname -m)" in
        x86_64 | amd64) arch="amd64" ;;
        aarch64 | arm64) arch="arm64" ;;
        *)
            echo "build-packages: unsupported host arch $(uname -m)" >&2
            exit 1
            ;;
    esac
fi

case "$arch" in
    x86_64) arch="amd64" ;;
    aarch64) arch="arm64" ;;
    amd64 | arm64) ;;
    *)
        echo "build-packages: --arch must be amd64/x86_64 or arm64/aarch64 (got: $arch)" >&2
        exit 2
        ;;
esac

effective_release="$release"
if [[ -n $distro_tag ]]; then
    if [[ $format == "deb" ]]; then
        effective_release="${release}~${distro_tag}"
    else
        effective_release="${release}.${distro_tag}"
    fi
fi

# Normalize SemVer prerelease separators (`0.2.0-beta.1` -> `0.2.0~beta.1`) before
# calling nfpm so the package's own Version and sibling subpackages' exact
# `outpost-drive (= ...)` / `outpost-drive = ...` constraints match identically.
pkg_version="$version"
if [[ $pkg_version == *-* ]]; then
    tilde='~'
    pkg_version="${pkg_version/-/$tilde}"
fi

mkdir -p "$output_dir"
stage_dir_abs=$(cd -- "$stage_dir" && pwd)
output_dir_abs=$(cd -- "$output_dir" && pwd)

# Detect the highest required GLIBC_* symbol version from the staged core binary
# so `.deb` (`libc6 (>= X.Y)`) and `.rpm` (`glibc >= X.Y`) declare an accurate floor.
min_glibc="2.34"
core_staged_bin="$stage_dir_abs/outpost-drive/usr/bin/outpost-drive"
if [[ -f $core_staged_bin ]] && command -v readelf >/dev/null 2>&1; then
    detected_glibc=$(
        readelf -V "$core_staged_bin" 2>/dev/null \
            | grep -oE 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' \
            | sed 's/^GLIBC_//' \
            | sort -Vu \
            | tail -n 1 || true
    )
    if [[ -n $detected_glibc ]]; then
        min_glibc="$detected_glibc"
    fi
fi

render_tmp=$(mktemp -d "${TMPDIR:-/tmp}/outpost-nfpm-render.XXXXXX")
cleanup() {
    rm -rf -- "$render_tmp"
}
trap cleanup EXIT

full_version="${pkg_version}-${effective_release}"

IFS=',' read -r -a requested_packages <<<"$packages_csv"
for pkg in "${requested_packages[@]}"; do
    cfg="$nfpm_dir/${pkg}.yaml"
    if [[ ! -f $cfg ]]; then
        echo "build-packages: missing nfpm spec $cfg" >&2
        exit 1
    fi
    if [[ ! -d "$stage_dir_abs/$pkg/usr" ]]; then
        echo "build-packages: missing staged tree $stage_dir_abs/$pkg/usr" >&2
        exit 1
    fi

    rendered_cfg="$render_tmp/${pkg}.yaml"
    python3 - "$cfg" "$rendered_cfg" "$nfpm_dir" \
        "$pkg_version" "$effective_release" "$full_version" "$arch" "$stage_dir_abs" "$min_glibc" <<'PY'
import pathlib
import sys

src, dst, nfpm_dir, ver, rel, full_ver, arch, stage_dir, min_glibc = sys.argv[1:10]
text = pathlib.Path(src).read_text(encoding="utf-8")
replacements = {
    "${OUTPOST_DRIVE_VERSION}": ver,
    "${OUTPOST_DRIVE_RELEASE}": rel,
    "${OUTPOST_DRIVE_FULL_VERSION}": full_ver,
    "${OUTPOST_DRIVE_ARCH}": arch,
    "${OUTPOST_DRIVE_STAGE_DIR}": stage_dir,
    "${OUTPOST_DRIVE_MIN_GLIBC}": min_glibc,
    "./scripts/": f"{nfpm_dir}/scripts/",
}
for k, v in replacements.items():
    text = text.replace(k, v)
if "${OUTPOST_DRIVE_" in text:
    raise SystemExit(f"build-packages: unexpanded placeholder remained in {src}")
pathlib.Path(dst).write_text(text, encoding="utf-8")
PY

    echo "==> Packaging ${pkg} (${format}, version ${full_version})"
    nfpm package --config "$rendered_cfg" --packager "$format" --target "$output_dir_abs/"
done

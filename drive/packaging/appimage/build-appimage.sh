#!/usr/bin/env bash
# Builds a portable Outpost Drive AppDir and Type 2 AppImage bundling:
#   - outpost-drive (CLI + FUSE3 daemon)
#   - outpost-drive-ui (lazy-spawned Offline Manager UI)
#   - shared hicolor icons, .desktop launcher, systemd unit template, AppStream metadata, and AppRun
#
# Runs completely headless with zero FUSE requirement inside the build environment
# by generating a SquashFS payload via mksquashfs and prepending a pinned AppImage
# Type 2 runtime binary (Ticket #1304 / ADR-0039). Explicitly no Flatpak.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../../.." && pwd)

usage() {
    cat >&2 <<'EOF'
Usage: build-appimage.sh [options]

Options:
  --core-bin <path>       Required path to compiled outpost-drive binary.
  --tray-bin <path>       Required path to compiled outpost-drive-ui binary.
  --output-dir <dir>      Required destination directory for AppImage / AppDir artifacts.
  --version <ver>         Package version (default: workspace version in drive/Cargo.toml).
  --arch <x86_64|aarch64> Target architecture (default: host uname -m).
  --runtime <path>        Path to AppImage Type 2 runtime binary (default: $APPIMAGE_RUNTIME
                          or /usr/local/share/outpost-drive-ci/runtime-<arch>).
  --max-glibc <X.Y>       Optional maximum allowed GLIBC symbol version in bundled binaries
                          (used by release CI to enforce oldest-supported-distro portability).
  --appdir-only           Stage and validate OutpostDrive.AppDir without assembling .AppImage.
  --keep-appdir           Retain OutpostDrive.AppDir inside --output-dir alongside .AppImage.
  -h, --help              Show this help text and exit.
EOF
}

core_bin=""
tray_bin=""
output_dir=""
version=""
arch=""
runtime_bin="${APPIMAGE_RUNTIME:-}"
max_glibc=""
appdir_only=0
keep_appdir=0

while (($# > 0)); do
    case "$1" in
        --core-bin)
            core_bin="${2:-}"
            shift 2
            ;;
        --tray-bin)
            tray_bin="${2:-}"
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
        --arch)
            arch="${2:-}"
            shift 2
            ;;
        --runtime)
            runtime_bin="${2:-}"
            shift 2
            ;;
        --max-glibc)
            max_glibc="${2:-}"
            shift 2
            ;;
        --appdir-only)
            appdir_only=1
            shift
            ;;
        --keep-appdir)
            keep_appdir=1
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "build-appimage: unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

if [[ -z $core_bin || ! -f $core_bin ]]; then
    echo "build-appimage: --core-bin must point to an existing outpost-drive binary" >&2
    exit 2
fi
if [[ -z $tray_bin || ! -f $tray_bin ]]; then
    echo "build-appimage: --tray-bin must point to an existing outpost-drive-ui binary" >&2
    exit 2
fi
if [[ -z $output_dir ]]; then
    echo "build-appimage: --output-dir is required" >&2
    exit 2
fi

if [[ -z $version ]]; then
    version=$(awk -F'"' '/^version[[:space:]]*=/ { print $2; exit }' "$repo_root/drive/Cargo.toml")
    if [[ -z $version ]]; then
        echo "build-appimage: could not determine version from drive/Cargo.toml" >&2
        exit 1
    fi
fi

if [[ -z $arch ]]; then
    arch=$(uname -m)
fi
case "$arch" in
    amd64 | x86_64) arch="x86_64" ;;
    arm64 | aarch64) arch="aarch64" ;;
    *)
        echo "build-appimage: unsupported architecture: $arch" >&2
        exit 2
        ;;
esac

if command -v readelf >/dev/null 2>&1; then
    for check_bin in "$core_bin" "$tray_bin"; do
        bin_max_glibc=$(
            readelf -V "$check_bin" 2>/dev/null \
                | grep -oE 'GLIBC_[0-9]+\.[0-9]+(\.[0-9]+)?' \
                | sed 's/^GLIBC_//' \
                | sort -Vu \
                | tail -n 1 || true
        )
        if [[ -n $bin_max_glibc ]]; then
            echo "==> $(basename "$check_bin") max GLIBC symbol version: ${bin_max_glibc}"
            if [[ -n $max_glibc ]]; then
                highest=$(printf '%s\n%s\n' "$max_glibc" "$bin_max_glibc" | sort -V | tail -n 1)
                if [[ $highest != "$max_glibc" ]]; then
                    echo "build-appimage: $(basename "$check_bin") requires GLIBC_${bin_max_glibc}, exceeding --max-glibc ${max_glibc}" >&2
                    exit 1
                fi
            fi
        fi
    done
fi

mkdir -p "$output_dir"
output_dir_abs=$(cd -- "$output_dir" && pwd)

work_dir=""
cleanup() {
    if [[ -n $work_dir && -d $work_dir ]]; then
        rm -rf -- "$work_dir"
    fi
}
trap cleanup EXIT

if ((appdir_only || keep_appdir)); then
    appdir="$output_dir_abs/OutpostDrive.AppDir"
    rm -rf -- "$appdir"
else
    work_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-appimage.XXXXXX")
    appdir="$work_dir/OutpostDrive.AppDir"
fi

mkdir -p "$appdir"

# 1. Entrypoint, top-level .desktop, icon, and .DirIcon required by the AppImage specification.
install -Dm0755 "$script_dir/AppRun" "$appdir/AppRun"
install -Dm0644 "$repo_root/drive/packaging/desktop/outpost-drive.desktop" \
    "$appdir/outpost-drive.desktop"
install -Dm0644 "$repo_root/drive/linux/icons/hicolor/scalable/apps/outpost-drive.svg" \
    "$appdir/outpost-drive.svg"
ln -sfn "outpost-drive.svg" "$appdir/.DirIcon"

# 2. Bundled CLI/daemon + lazy-spawned Offline Manager UI binaries.
install -Dm0755 "$core_bin" "$appdir/usr/bin/outpost-drive"
install -Dm0755 "$tray_bin" "$appdir/usr/bin/outpost-drive-ui"

# 3. Desktop entry, systemd unit reference, hicolor icons, AppStream metadata, and license.
install -Dm0644 "$repo_root/drive/packaging/desktop/outpost-drive.desktop" \
    "$appdir/usr/share/applications/outpost-drive.desktop"
install -Dm0644 "$repo_root/drive/packaging/systemd/outpost-drive.service" \
    "$appdir/usr/lib/systemd/user/outpost-drive.service"
install -Dm0644 "$script_dir/com.tumbleweedlabs.outpost-drive.appdata.xml" \
    "$appdir/usr/share/metainfo/com.tumbleweedlabs.outpost-drive.appdata.xml"
install -Dm0644 "$repo_root/LICENSE" \
    "$appdir/usr/share/licenses/outpost-drive/LICENSE"

icon_src="$repo_root/drive/linux/icons/hicolor/scalable"
for category in apps emblems status; do
    for svg in "$icon_src/$category"/*.svg; do
        [[ -f $svg ]] || continue
        install -Dm0644 "$svg" \
            "$appdir/usr/share/icons/hicolor/scalable/${category}/$(basename "$svg")"
    done
done

if ((appdir_only)); then
    echo "==> Staged AppDir at $appdir"
    exit 0
fi

if [[ -z $runtime_bin ]]; then
    default_runtime="/usr/local/share/outpost-drive-ci/runtime-${arch}"
    if [[ -f $default_runtime ]]; then
        runtime_bin="$default_runtime"
    fi
fi

if [[ -z $runtime_bin || ! -f $runtime_bin ]]; then
    echo "build-appimage: Type 2 runtime binary not found (pass --runtime <path> or set APPIMAGE_RUNTIME)" >&2
    exit 1
fi

if ! command -v mksquashfs >/dev/null 2>&1; then
    echo "build-appimage: mksquashfs (squashfs-tools) is required to assemble the AppImage" >&2
    exit 1
fi

if [[ -z $work_dir ]]; then
    work_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-appimage.XXXXXX")
fi
squashfs_img="$work_dir/payload.squashfs"
appimage_out="$output_dir_abs/Outpost-Drive-${version}-${arch}.AppImage"

# Build root-owned SquashFS payload without requiring /dev/fuse. Pin timestamps
# via SOURCE_DATE_EPOCH (defaulting to 0) so output is reproducible across builds.
squashfs_epoch="${SOURCE_DATE_EPOCH:-0}"
mksquashfs "$appdir" "$squashfs_img" \
    -root-owned \
    -noappend \
    -comp zstd \
    -mkfs-time "$squashfs_epoch" \
    -all-time "$squashfs_epoch" \
    -no-progress >/dev/null

# Prepend the Type 2 ELF runtime directly to the SquashFS payload.
cat "$runtime_bin" "$squashfs_img" >"$appimage_out"
chmod 0755 "$appimage_out"

echo "==> Built portable AppImage at $appimage_out"

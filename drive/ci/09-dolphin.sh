#!/usr/bin/env bash
# KDE Dolphin Qt6/KF6 KOverlayIconPlugin + KAbstractFileItemActionPlugin
# CMake/Ninja build, static zero-blocking guard, staged install + ldd + plugin-load
# verification, and offscreen QtTest/CTest suite (Ticket #1302 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

# Check for required Qt6/KF6 CMake packages. Inside the Linux test container
# (`OUTPOST_DRIVE_IN_CONTAINER=1` or `OUTPOST_LINUX_TEST_ENV=1`), missing Qt6/KF6
# packages fail immediately with exit 1. On a bare Linux host without KF6
# development packages (such as ubuntu-latest CI), re-exec inside the pinned
# KF6 test container when Docker is available, or fail loudly with exit 1
# (never silently skip).
has_cmake_pkg() {
    local pkg=$1
    compgen -G "/usr/lib*/cmake/${pkg}/${pkg}Config.cmake" >/dev/null 2>&1 \
        || compgen -G "/usr/lib/*-linux-gnu/cmake/${pkg}/${pkg}Config.cmake" >/dev/null 2>&1 \
        || compgen -G "/usr/share/${pkg}/cmake/${pkg}Config.cmake" >/dev/null 2>&1
}

missing_qt6_kf6_pkgs() {
    local missing=()
    local pkg
    for pkg in ECM Qt6 KF6CoreAddons KF6KIO; do
        if ! has_cmake_pkg "$pkg"; then
            missing+=("$pkg")
        fi
    done
    if ((${#missing[@]} > 0)); then
        printf '%s\n' "${missing[*]}"
        return 1
    fi
    return 0
}

in_container=0
if [[ ${OUTPOST_DRIVE_IN_CONTAINER:-0} == "1" || ${OUTPOST_LINUX_TEST_ENV:-0} == "1" ]]; then
    in_container=1
fi

if ! missing_pkgs=$(missing_qt6_kf6_pkgs); then
    if ((in_container)); then
        echo "09-dolphin: required Qt6/KF6 CMake packages missing inside Linux test container: ${missing_pkgs}" >&2
        exit 1
    fi
    if command -v docker >/dev/null 2>&1; then
        echo "==> Qt6/KF6 development packages missing on host (${missing_pkgs}); delegating to drive/ci/linux-test-env.sh"
        exec "$repo_root/drive/ci/linux-test-env.sh" --no-fuse -- drive/ci/09-dolphin.sh
    fi
    if [[ ${CI:-} == "true" || ${CI:-} == "1" ]]; then
        echo "09-dolphin: required Qt6/KF6 CMake packages missing in CI (${missing_pkgs}) and docker is unavailable" >&2
        exit 1
    fi
    echo "09-dolphin: required Qt6/KF6 CMake packages not found (${missing_pkgs}) and docker is unavailable" >&2
    exit 1
fi

plugin_src="$repo_root/drive/linux/dolphin-plugin"
build_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-dolphin-build.XXXXXX")
stage_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-dolphin-stage.XXXXXX")
cleanup() {
    rm -rf "$build_dir" "$stage_dir"
}
trap cleanup EXIT

echo "==> Linting drive/ci/09-dolphin.sh with shellcheck"
shellcheck "$repo_root/drive/ci/09-dolphin.sh"

echo "==> Verifying zero blocking waitFor* / QEventLoop::exec / sleep calls in plugin sources"
if grep -rnE \
    '\b(waitForConnected|waitForReadyRead|waitForBytesWritten|waitForDisconnected|waitForFinished|waitForStarted|QEventLoop|QThread::(m|u)?sleep|sleep|usleep|nanosleep)\b' \
    "$plugin_src/src"; then
    echo "09-dolphin: blocking call forbidden on Dolphin UI thread!" >&2
    exit 1
fi

echo "==> Configuring KDE Dolphin Qt6/KF6 plugin with CMake + Ninja"
cmake -S "$plugin_src" -B "$build_dir" -G Ninja \
    -DCMAKE_BUILD_TYPE=RelWithDebInfo \
    -DBUILD_TESTING=ON

echo "==> Building Dolphin plugin targets"
cmake --build "$build_dir"

echo "==> Running CTest suite under QT_QPA_PLATFORM=offscreen"
QT_QPA_PLATFORM=offscreen ctest --test-dir "$build_dir" --output-on-failure --verbose

echo "==> Verifying staged KDE/KF6 plugin installation layout, relocatable RUNPATH, ldd, and dynamic load"
cmake --install "$build_dir" --prefix "$stage_dir"

overlay_so=$(find "$stage_dir" -type f -path '*/kf6/overlayicon/outpostdriveoverlayplugin.so' | head -n 1)
action_so=$(find "$stage_dir" -type f -path '*/kf6/kfileitemaction/outpostdrivefileitemaction.so' | head -n 1)
helper_so=$(find "$stage_dir" -type f -path '*/outpost-drive/liboutpost_drive_dolphin_ipc.so.*' | head -n 1)

for artifact in "$overlay_so" "$action_so" "$helper_so"; do
    if [[ -z $artifact || ! -f $artifact ]]; then
        echo "09-dolphin: expected staged install artifact missing!" >&2
        find "$stage_dir" -ls >&2
        exit 1
    fi
done

if command -v readelf >/dev/null 2>&1; then
    for plugin_so in "$overlay_so" "$action_so"; do
        if ! readelf -d "$plugin_so" | grep -qE 'R(UN)?PATH.*[$]ORIGIN/.*outpost-drive'; then
            echo "09-dolphin: $plugin_so missing relocatable \$ORIGIN outpost-drive RUNPATH/RPATH" >&2
            readelf -d "$plugin_so" >&2
            exit 1
        fi
    done
    if ! readelf -d "$helper_so" | grep -q 'NODELETE'; then
        echo "09-dolphin: $helper_so missing NODELETE flag" >&2
        readelf -d "$helper_so" >&2
        exit 1
    fi
elif ((in_container)) || [[ ${CI:-} == "true" || ${CI:-} == "1" ]]; then
    echo "09-dolphin: readelf is required in CI and the Linux test container to verify RUNPATH and NODELETE" >&2
    exit 1
fi

for plugin_so in "$overlay_so" "$action_so"; do
    ldd_out=$(ldd "$plugin_so")
    if grep -q "not found" <<<"$ldd_out"; then
        echo "09-dolphin: unresolved shared library in staged $plugin_so:" >&2
        echo "$ldd_out" >&2
        exit 1
    fi
    if ! grep -q "$stage_dir/.*outpost-drive/liboutpost_drive_dolphin_ipc.so" <<<"$ldd_out"; then
        echo "09-dolphin: staged $plugin_so did not resolve staged liboutpost_drive_dolphin_ipc.so:" >&2
        echo "$ldd_out" >&2
        exit 1
    fi
done

staged_plugin_root=$(dirname -- "$(dirname -- "$(dirname -- "$action_so")")")
QT_QPA_PLATFORM=offscreen \
    OUTPOST_TEST_OVERLAY_PLUGIN_PATH="$overlay_so" \
    "$build_dir/bin/test_overlay_plugin" loadsCompiledKf6OverlayIconPluginModule
QT_QPA_PLATFORM=offscreen \
    OUTPOST_TEST_ACTION_PLUGIN_PATH="$action_so" \
    OUTPOST_TEST_PLUGIN_ROOT_DIR="$staged_plugin_root" \
    "$build_dir/bin/test_action_plugin" kioKFileItemActionsDiscoversPluginOnTextFileFolderAndMixedSelection

echo "==> KDE Dolphin Qt6/KF6 plugin build, relocatable install, KIO discovery, and unit tests passed!"

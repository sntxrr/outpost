#!/usr/bin/env bash
# KDE Dolphin Qt6/KF6 KOverlayIconPlugin + KAbstractFileItemActionPlugin
# CMake/Ninja build, static zero-blocking guard, install layout verification,
# and offscreen QtTest/CTest suite (Ticket #1302 / ADR-0039).
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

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

echo "==> Verifying staged KDE/KF6 plugin installation layout and private helper RPATH"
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
        if ! readelf -d "$plugin_so" | grep -qE 'R(UN)?PATH.*outpost-drive'; then
            echo "09-dolphin: $plugin_so missing private outpost-drive RUNPATH/RPATH" >&2
            readelf -d "$plugin_so" >&2
            exit 1
        fi
    done
fi

echo "==> KDE Dolphin Qt6/KF6 plugin build, install layout, and unit tests passed!"

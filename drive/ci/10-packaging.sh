#!/usr/bin/env bash
# End-to-end Linux split packaging & install docs verification suite (Ticket #1304 / ADR-0039):
#   - shellcheck on all packaging scripts + bash -n on AUR PKGBUILD + desktop-file-validate
#   - systemd unit & canonical docs/outpost-drive-install.md checks
#   - builds real compiled outpost-drive, outpost-drive-ui, and KDE Dolphin Qt6/KF6 plugins
#   - builds and programmatically inspects all 6 split .deb packages (dpkg-deb --info/--contents)
#   - builds and programmatically inspects all 6 split .rpm packages (rpm -qp --requires/--list)
#   - validates AUR split PKGBUILD, rendered .SRCINFO, and Arch omarchy-plugin split tree
#   - builds and executes a real Type 2 AppImage (APPIMAGE_EXTRACT_AND_RUN=1 smoke checks)
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

has_kf6_kio() {
    compgen -G "/usr/lib*/cmake/KF6KIO/KF6KIOConfig.cmake" >/dev/null 2>&1 \
        || compgen -G "/usr/lib/*-linux-gnu/cmake/KF6KIO/KF6KIOConfig.cmake" >/dev/null 2>&1
}

has_packaging_tools() {
    has_kf6_kio \
        && command -v nfpm >/dev/null 2>&1 \
        && command -v dpkg-deb >/dev/null 2>&1 \
        && command -v rpm >/dev/null 2>&1 \
        && command -v mksquashfs >/dev/null 2>&1 \
        && command -v desktop-file-validate >/dev/null 2>&1 \
        && command -v shellcheck >/dev/null 2>&1
}

if [[ ${OUTPOST_DRIVE_IN_CONTAINER:-0} != "1" ]] && ! has_packaging_tools; then
    if command -v docker >/dev/null 2>&1; then
        echo "==> Packaging toolchain incomplete on host; delegating to drive/ci/linux-test-env.sh"
        exec "$repo_root/drive/ci/linux-test-env.sh" --no-fuse -- drive/ci/10-packaging.sh
    fi
    echo "10-packaging: missing required packaging tools and docker is unavailable" >&2
    exit 1
fi

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/outpost-packaging-test.XXXXXX")
cleanup() {
    rm -rf -- "$work_dir"
}
trap cleanup EXIT

echo "==> Linting packaging shell scripts with shellcheck and checking PKGBUILD syntax"
shellcheck \
    "$repo_root/drive/ci/10-packaging.sh" \
    "$repo_root/drive/packaging/scripts/stage-split-trees.sh" \
    "$repo_root/drive/packaging/scripts/build-packages.sh" \
    "$repo_root/drive/packaging/scripts/render-aur-srcinfo.sh" \
    "$repo_root/drive/packaging/nfpm/scripts/postinstall-core.sh" \
    "$repo_root/drive/packaging/nfpm/scripts/postremove-core.sh" \
    "$repo_root/drive/packaging/appimage/AppRun" \
    "$repo_root/drive/packaging/appimage/build-appimage.sh"

bash -n "$repo_root/drive/packaging/aur/PKGBUILD"
desktop-file-validate "$repo_root/drive/packaging/desktop/outpost-drive.desktop"

echo "==> Verifying systemd unit and docs/outpost-drive-install.md invariants"
systemd_unit="$repo_root/drive/packaging/systemd/outpost-drive.service"
grep -q '^KillMode=process$' "$systemd_unit"
grep -q '^Type=notify$' "$systemd_unit"
grep -q '^WantedBy=default.target$' "$systemd_unit"
grep -q '^TimeoutStopSec=15s$' "$systemd_unit"
if grep -Ev '^[[:space:]]*#' "$systemd_unit" | grep -q 'network-online\.target'; then
    echo "10-packaging: systemd unit must remain offline-first (no network-online.target)" >&2
    exit 1
fi

python3 - "$repo_root/docs/outpost-drive-install.md" "$repo_root/drive/linux/omarchy-plugin/README.md" <<'PY'
import pathlib
import re
import sys

install_doc = pathlib.Path(sys.argv[1]).read_text(encoding="utf-8")
omarchy_readme = pathlib.Path(sys.argv[2]).read_text(encoding="utf-8")

required_markers = [
    "Arch Linux",
    "Omarchy",
    "Debian",
    "Ubuntu",
    "Fedora",
    "AppImage",
    "Flatpak",
    "systemctl --user enable --now outpost-drive.service",
    "systemd 256+",
    "loginctl enable-linger",
    "--ca-cert",
    "--allow-file-keystore",
    "--passphrase-env",
    "outpost-drive-tray",
    "outpost-drive-dolphin",
    "outpost-drive-nautilus",
    "outpost-drive-nemo",
    "outpost-drive-caja",
    "/usr/share/folio/plugins/outpost-drive/",
    "/usr/share/outpost-drive/strata/",
    "Strata",
    "/usr/share/outpost-drive/omarchy-plugin/",
    "omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable",
    "omarchy plugin remove com.tumbleweedlabs.outpost-drive",
    "Available Offline",
    "Free Up Space",
    "Pending Changes",
]
for marker in required_markers:
    assert marker in install_doc, f"docs/outpost-drive-install.md missing required content: {marker!r}"

forbidden_vocab = re.compile(r"\b(pinned file|offline pin|outbound queue)\b", re.IGNORECASE)
m = forbidden_vocab.search(install_doc)
assert not m, f"docs/outpost-drive-install.md contains forbidden vocabulary: {m.group(0)!r}"

omarchy_cmd = "omarchy plugin add https://github.com/tumbleweedlabs/omarchy-outpost-drive-plugin.git --enable"
assert omarchy_cmd in omarchy_readme, "omarchy-plugin README missing canonical install command"
print("systemd unit and docs/outpost-drive-install.md checks passed.")
PY

echo "==> Building outpost-drive CLI/daemon and outpost-drive-ui binaries"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

cargo build \
    --locked \
    --manifest-path "$repo_root/drive/tray/src-tauri/Cargo.toml" \
    --bin outpost-drive-ui

core_target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/target}"
tray_target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/tray/src-tauri/target}"
core_bin="$core_target_dir/debug/outpost-drive"
tray_bin="$tray_target_dir/debug/outpost-drive-ui"

if [[ ! -x $core_bin ]]; then
    echo "10-packaging: compiled outpost-drive binary not found at $core_bin" >&2
    exit 1
fi
if [[ ! -x $tray_bin ]]; then
    echo "10-packaging: compiled outpost-drive-ui binary not found at $tray_bin" >&2
    exit 1
fi

echo "==> Verifying compiled binary ELF NEEDED hygiene (zero Qt/GTK/WebKit in outpost-drive)"
core_needed=$(readelf -d "$core_bin" | awk '/\(NEEDED\)/ { print $NF }')
if grep -qiE '(libqt|libkf6|libgtk|libwebkit|libgdk|libsoup)' <<<"$core_needed"; then
    echo "10-packaging: outpost-drive binary must have zero Qt/GTK/WebKit NEEDED deps:" >&2
    echo "$core_needed" >&2
    exit 1
fi
tray_needed=$(readelf -d "$tray_bin" | awk '/\(NEEDED\)/ { print $NF }')
if ! grep -qiE 'libwebkit2gtk-4\.1' <<<"$tray_needed"; then
    echo "10-packaging: expected outpost-drive-ui to link libwebkit2gtk-4.1:" >&2
    echo "$tray_needed" >&2
    exit 1
fi

echo "==> Building KDE Dolphin Qt6/KF6 plugin for Debian/Arch and Fedora/RPM install layouts"
dolphin_deb_build="$work_dir/dolphin-deb-build"
dolphin_deb_stage="$work_dir/dolphin-deb-stage"
cmake -S "$repo_root/drive/linux/dolphin-plugin" -B "$dolphin_deb_build" -G Ninja \
    -DCMAKE_BUILD_TYPE=RelWithDebInfo \
    -DCMAKE_INSTALL_PREFIX=/usr \
    -DBUILD_TESTING=OFF
cmake --build "$dolphin_deb_build"
DESTDIR="$dolphin_deb_stage" cmake --install "$dolphin_deb_build"

dolphin_rpm_build="$work_dir/dolphin-rpm-build"
dolphin_rpm_stage="$work_dir/dolphin-rpm-stage"
cmake -S "$repo_root/drive/linux/dolphin-plugin" -B "$dolphin_rpm_build" -G Ninja \
    -DCMAKE_BUILD_TYPE=RelWithDebInfo \
    -DCMAKE_INSTALL_PREFIX=/usr \
    -DKDE_INSTALL_LIBDIR=lib64 \
    -DKDE_INSTALL_PLUGINDIR=lib64/qt6/plugins \
    -DBUILD_TESTING=OFF
cmake --build "$dolphin_rpm_build"
DESTDIR="$dolphin_rpm_stage" cmake --install "$dolphin_rpm_build"

version=$(awk -F'"' '/^version[[:space:]]*=/ { print $2; exit }' "$repo_root/drive/Cargo.toml")

echo "==> Staging and building all 6 split .deb packages"
deb_stage="$work_dir/stage-deb"
deb_out="$work_dir/out-deb"
"$repo_root/drive/packaging/scripts/stage-split-trees.sh" \
    --output-dir "$deb_stage" \
    --core-bin "$core_bin" \
    --tray-bin "$tray_bin" \
    --dolphin-stage-dir "$dolphin_deb_stage"

"$repo_root/drive/packaging/scripts/build-packages.sh" \
    --format deb \
    --stage-dir "$deb_stage" \
    --output-dir "$deb_out" \
    --version "$version" \
    --release 1 \
    --distro-tag deb13

echo "==> Staging and building all 6 split .rpm packages"
rpm_stage="$work_dir/stage-rpm"
rpm_out="$work_dir/out-rpm"
"$repo_root/drive/packaging/scripts/stage-split-trees.sh" \
    --output-dir "$rpm_stage" \
    --core-bin "$core_bin" \
    --tray-bin "$tray_bin" \
    --dolphin-stage-dir "$dolphin_rpm_stage"

"$repo_root/drive/packaging/scripts/build-packages.sh" \
    --format rpm \
    --stage-dir "$rpm_stage" \
    --output-dir "$rpm_out" \
    --version "$version" \
    --release 1 \
    --distro-tag fc42

echo "==> Staging Arch split tree (with Omarchy plugin copy) and rendering AUR .SRCINFO"
arch_stage="$work_dir/stage-arch"
aur_out="$work_dir/out-aur"
"$repo_root/drive/packaging/scripts/stage-split-trees.sh" \
    --output-dir "$arch_stage" \
    --core-bin "$core_bin" \
    --tray-bin "$tray_bin" \
    --dolphin-stage-dir "$dolphin_deb_stage" \
    --include-omarchy-plugin

# Verify omitting --sha256 fails closed when PKGBUILD template has SKIP.
if "$repo_root/drive/packaging/scripts/render-aur-srcinfo.sh" \
    --output-dir "$work_dir/out-aur-should-fail" \
    --version "$version" \
    --pkgrel 1 >/dev/null 2>&1; then
    echo "10-packaging: render-aur-srcinfo.sh should refuse unverified SKIP without explicit --sha256" >&2
    exit 1
fi

# Verify relative --output-dir works cleanly (including makepkg path resolution).
(
    cd "$work_dir"
    "$repo_root/drive/packaging/scripts/render-aur-srcinfo.sh" \
        --output-dir "out-aur" \
        --version "$version" \
        --pkgrel 1 \
        --sha256 0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
)

echo "==> Verifying prerelease SemVer normalization across split .deb and .rpm packages"
pre_deb_out="$work_dir/out-deb-pre"
pre_rpm_out="$work_dir/out-rpm-pre"
"$repo_root/drive/packaging/scripts/build-packages.sh" \
    --format deb \
    --stage-dir "$deb_stage" \
    --output-dir "$pre_deb_out" \
    --version "0.2.0-beta.1" \
    --release 1 \
    --distro-tag deb13 \
    --packages outpost-drive,outpost-drive-tray

"$repo_root/drive/packaging/scripts/build-packages.sh" \
    --format rpm \
    --stage-dir "$rpm_stage" \
    --output-dir "$pre_rpm_out" \
    --version "0.2.0-beta.1" \
    --release 1 \
    --distro-tag fc42 \
    --packages outpost-drive,outpost-drive-tray

echo "==> Programmatically asserting .deb, .rpm, prerelease, and AUR split package contents, metadata, and linkage"
python3 - "$deb_out" "$rpm_out" "$arch_stage" "$aur_out" "$work_dir" "$version" "$pre_deb_out" "$pre_rpm_out" <<'PY'
import pathlib
import re
import subprocess
import sys

deb_out = pathlib.Path(sys.argv[1])
rpm_out = pathlib.Path(sys.argv[2])
arch_stage = pathlib.Path(sys.argv[3])
aur_out = pathlib.Path(sys.argv[4])
work_dir = pathlib.Path(sys.argv[5])
version = sys.argv[6]
pre_deb_out = pathlib.Path(sys.argv[7])
pre_rpm_out = pathlib.Path(sys.argv[8])

EXPECTED_PKGS = [
    "outpost-drive",
    "outpost-drive-tray",
    "outpost-drive-dolphin",
    "outpost-drive-nautilus",
    "outpost-drive-nemo",
    "outpost-drive-caja",
]

EXPECTED_HICOLOR_SVGS = {
    "/usr/share/icons/hicolor/scalable/apps/outpost-drive.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-available-offline.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-available-offline-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-conflict.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-conflict-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-downloading.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-downloading-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-online-only.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-online-only-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-uploading.svg",
    "/usr/share/icons/hicolor/scalable/emblems/emblem-outpost-uploading-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/status/outpost-drive-paused-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/status/outpost-drive-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/status/outpost-drive-syncing-symbolic.svg",
    "/usr/share/icons/hicolor/scalable/status/outpost-drive-warning-symbolic.svg",
}

EXPECTED_FOLIO_EXECS = {
    "/usr/share/folio/plugins/outpost-drive/poll",
    "/usr/share/folio/plugins/outpost-drive/action",
    "/usr/share/folio/plugins/outpost-drive/details",
}

EXPECTED_FOLIO_DATA = {
    "/usr/share/folio/plugins/outpost-drive/ipc_client.py",
    "/usr/share/folio/plugins/outpost-drive/manifest.json",
    "/usr/share/folio/plugins/outpost-drive/outpost-drive.svg",
    "/usr/share/folio/plugins/outpost-drive/outpost-drive-conflict.svg",
    "/usr/share/folio/plugins/outpost-drive/i18n/en.json",
}

EXPECTED_STRATA_EXECS = {
    "/usr/share/outpost-drive/strata/actions/outpost-make-available-offline/run.sh",
    "/usr/share/outpost-drive/strata/actions/outpost-free-up-space/run.sh",
    "/usr/share/outpost-drive/strata/actions/outpost-copy-share-link/run.sh",
    "/usr/share/outpost-drive/strata/actions/outpost-resolve-conflicts/run.sh",
}

EXPECTED_STRATA_DATA = {
    "/usr/share/outpost-drive/strata/plugin/manifest.toml",
    "/usr/share/outpost-drive/strata/plugin/init.luau",
    "/usr/share/outpost-drive/strata/plugin/README.md",
    "/usr/share/outpost-drive/strata/plugin/locales/en.json",
    "/usr/share/outpost-drive/strata/actions/README.md",
    "/usr/share/outpost-drive/strata/actions/outpost-make-available-offline/action.toml",
    "/usr/share/outpost-drive/strata/actions/outpost-free-up-space/action.toml",
    "/usr/share/outpost-drive/strata/actions/outpost-copy-share-link/action.toml",
    "/usr/share/outpost-drive/strata/actions/outpost-resolve-conflicts/action.toml",
}

FORBIDDEN_DE_DEP_RE = re.compile(
    r"(qt6|kf6|gtk|webkit|nautilus|nemo|caja|dolphin|kio|kcoreaddons)",
    re.IGNORECASE,
)

FORBIDDEN_PACKAGED_PATH_RE = re.compile(
    r"(/tests/|/test_[^/]+\.(py|cpp|mjs|qml)$|__pycache__|\.pyc$)",
    re.IGNORECASE,
)


def run(cmd: list[str]) -> str:
    return subprocess.check_output(cmd, text=True)


def assert_no_test_or_pycache_paths(pkg_label: str, paths: set[str]) -> None:
    for p in sorted(paths):
        assert not FORBIDDEN_PACKAGED_PATH_RE.search(p), (
            f"{pkg_label} packaged forbidden test/cache file: {p}"
        )


def parse_deb_fields(deb_path: pathlib.Path) -> dict[str, str]:
    raw = run(["dpkg-deb", "--field", str(deb_path)])
    fields: dict[str, str] = {}
    last_key = ""
    for line in raw.splitlines():
        if line.startswith(" ") and last_key:
            fields[last_key] += "\n" + line.strip()
        elif ":" in line:
            k, v = line.split(":", 1)
            fields[k.strip()] = v.strip()
            last_key = k.strip()
    return fields


def parse_deb_contents(deb_path: pathlib.Path) -> dict[str, str]:
    raw = run(["dpkg-deb", "--contents", str(deb_path)])
    entries: dict[str, str] = {}
    for line in raw.splitlines():
        parts = line.split()
        if len(parts) < 6:
            continue
        mode = parts[0]
        if mode.startswith("d"):
            continue
        path_tok = parts[5]
        if path_tok.startswith("./"):
            path_tok = path_tok[1:]
        elif not path_tok.startswith("/"):
            path_tok = "/" + path_tok
        entries[path_tok] = mode
    return entries


# --- 1. Verify all 6 .deb packages ---
deb_files = sorted(deb_out.glob("*.deb"))
assert len(deb_files) == 6, f"Expected 6 .deb files, got {[p.name for p in deb_files]}"

deb_by_pkg: dict[str, tuple[pathlib.Path, dict[str, str], dict[str, str]]] = {}
all_deb_owned_paths: dict[str, str] = {}

for deb_path in deb_files:
    fields = parse_deb_fields(deb_path)
    contents = parse_deb_contents(deb_path)
    pkg = fields["Package"]
    deb_by_pkg[pkg] = (deb_path, fields, contents)
    assert_no_test_or_pycache_paths(f"deb:{pkg}", set(contents))
    for path in contents:
        assert path not in all_deb_owned_paths, (
            f".deb file conflict on {path}: owned by both {all_deb_owned_paths[path]} and {pkg}"
        )
        all_deb_owned_paths[path] = pkg

assert sorted(deb_by_pkg) == sorted(EXPECTED_PKGS)

# deb: outpost-drive
core_deb_path, core_deb_fields, core_deb_files = deb_by_pkg["outpost-drive"]
assert core_deb_fields["Architecture"] in {"amd64", "arm64"}
core_deb_deps = core_deb_fields.get("Depends", "")
for req in ("fuse3", "ca-certificates", "libdbus-1-3", "libgcc-s1", "libc6 (>="):
    assert req in core_deb_deps, f"deb:outpost-drive missing required runtime dep {req!r}: {core_deb_deps}"
assert not FORBIDDEN_DE_DEP_RE.search(core_deb_deps), (
    f"deb:outpost-drive leaked DE runtime dep in Depends: {core_deb_deps}"
)
# Extract core .deb, run --version, and verify every NEEDED shared library is owned by a declared Depends package.
deb_core_extract = work_dir / "extract-deb-core"
subprocess.check_call(["dpkg-deb", "-x", str(core_deb_path), str(deb_core_extract)])
extracted_core_bin = deb_core_extract / "usr/bin/outpost-drive"
assert run([str(extracted_core_bin), "--version"]).startswith("outpost-drive ")
core_ldd = run(["ldd", str(extracted_core_bin)])
assert "not found" not in core_ldd, f"Unresolved shared lib in packaged outpost-drive:\n{core_ldd}"
declared_deb_pkgs = {
    re.split(r"[\s(]", item.strip())[0]
    for item in core_deb_deps.split(",")
    if item.strip()
}
core_needed_sonames = set(
    re.findall(r"\(NEEDED\)\s+Shared library:\s+\[([^\]]+)\]", run(["readelf", "-d", str(extracted_core_bin)]))
)
assert core_needed_sonames, "Expected at least one NEEDED SONAME on outpost-drive"
for line in core_ldd.splitlines():
    m = re.match(r"\s*(\S+)\s+=>\s+(/\S+)", line)
    if not m or m.group(1) not in core_needed_sonames:
        continue
    lib_path = pathlib.Path(m.group(2)).resolve()
    owner_raw = run(["dpkg", "-S", str(lib_path)]).strip()
    owner_pkg = owner_raw.split(":", 1)[0]
    assert owner_pkg in declared_deb_pkgs, (
        f"deb:outpost-drive directly links {m.group(1)} -> {lib_path} (package {owner_pkg}) not declared in Depends: {core_deb_deps}"
    )
assert core_deb_files.get("/usr/bin/outpost-drive", "").startswith("-rwxr-xr-x")
assert "/usr/lib/systemd/user/outpost-drive.service" in core_deb_files
assert "/usr/share/applications/outpost-drive.desktop" in core_deb_files
for svg in EXPECTED_HICOLOR_SVGS:
    assert svg in core_deb_files, f"deb:outpost-drive missing {svg}"
for folio_exec in EXPECTED_FOLIO_EXECS:
    assert core_deb_files.get(folio_exec, "").startswith("-rwxr-xr-x"), (
        f"deb:outpost-drive Folio script {folio_exec} not 0755: {core_deb_files.get(folio_exec)}"
    )
for folio_data in EXPECTED_FOLIO_DATA:
    assert folio_data in core_deb_files, f"deb:outpost-drive missing {folio_data}"
for strata_exec in EXPECTED_STRATA_EXECS:
    assert core_deb_files.get(strata_exec, "").startswith("-rwxr-xr-x"), (
        f"deb:outpost-drive Strata script {strata_exec} not 0755: {core_deb_files.get(strata_exec)}"
    )
for strata_data in EXPECTED_STRATA_DATA:
    assert strata_data in core_deb_files, f"deb:outpost-drive missing {strata_data}"
assert not any("omarchy-plugin" in p for p in core_deb_files), (
    "deb:outpost-drive should not carry Arch-only omarchy-plugin files"
)
assert "/usr/bin/outpost-drive-ui" not in core_deb_files

# deb: outpost-drive-tray
_, tray_deb_fields, tray_deb_files = deb_by_pkg["outpost-drive-tray"]
assert tray_deb_fields["Architecture"] in {"amd64", "arm64"}
tray_deb_deps = tray_deb_fields.get("Depends", "")
assert f"outpost-drive (= {version}-1~deb13)" in tray_deb_deps
assert "libwebkit2gtk-4.1-0" in tray_deb_deps
assert "libgtk-3-0t64 | libgtk-3-0" in tray_deb_deps
assert tray_deb_files.get("/usr/bin/outpost-drive-ui", "").startswith("-rwxr-xr-x")

# deb: outpost-drive-dolphin
dolphin_deb_path, dolphin_deb_fields, dolphin_deb_files = deb_by_pkg["outpost-drive-dolphin"]
assert dolphin_deb_fields["Architecture"] in {"amd64", "arm64"}, (
    f"deb:outpost-drive-dolphin must never be arch=all, got {dolphin_deb_fields['Architecture']}"
)
dolphin_deb_deps = dolphin_deb_fields.get("Depends", "")
for req in [
    f"outpost-drive (= {version}-1~deb13)",
    "libqt6core6t64 | libqt6core6",
    "libqt6gui6",
    "libqt6network6",
    "libqt6widgets6",
    "libkf6coreaddons6",
    "libkf6kiocore6",
    "libkf6kiowidgets6",
]:
    assert req in dolphin_deb_deps, f"deb:outpost-drive-dolphin missing Depends {req!r}: {dolphin_deb_deps}"

assert any(p.endswith("/kf6/overlayicon/outpostdriveoverlayplugin.so") for p in dolphin_deb_files)
assert any(p.endswith("/kf6/kfileitemaction/outpostdrivefileitemaction.so") for p in dolphin_deb_files)
assert any(p.endswith("/outpost-drive/liboutpost_drive_dolphin_ipc.so.0") for p in dolphin_deb_files)
assert not any(p.endswith("/liboutpost_drive_dolphin_ipc.so") for p in dolphin_deb_files)

# Extract deb dolphin package and validate RUNPATH/NODELETE/ldd resolution.
deb_dolphin_extract = work_dir / "extract-deb-dolphin"
subprocess.check_call(["dpkg-deb", "-x", str(dolphin_deb_path), str(deb_dolphin_extract)])
overlay_so = next(deb_dolphin_extract.rglob("kf6/overlayicon/outpostdriveoverlayplugin.so"))
action_so = next(deb_dolphin_extract.rglob("kf6/kfileitemaction/outpostdrivefileitemaction.so"))
helper_so = next(deb_dolphin_extract.rglob("outpost-drive/liboutpost_drive_dolphin_ipc.so.0.*"))
for plugin_so in (overlay_so, action_so):
    dyn = run(["readelf", "-d", str(plugin_so)])
    assert re.search(r"R(UN)?PATH.*\$ORIGIN/.*outpost-drive", dyn), f"Missing $ORIGIN RUNPATH in {plugin_so}"
    ldd_out = run(["ldd", str(plugin_so)])
    assert "not found" not in ldd_out, f"Unresolved shared lib in {plugin_so}:\n{ldd_out}"
    assert str(deb_dolphin_extract) in ldd_out and "liboutpost_drive_dolphin_ipc.so" in ldd_out, (
        f"{plugin_so} did not resolve packaged helper lib:\n{ldd_out}"
    )
assert "NODELETE" in run(["readelf", "-d", str(helper_so)]), "Dolphin helper lib missing NODELETE"

# deb: nautilus / nemo / caja
for fm_pkg, ext_dir, shim, binding_dep in [
    ("outpost-drive-nautilus", "nautilus-python", "outpost_drive_nautilus.py", "python3-nautilus"),
    ("outpost-drive-nemo", "nemo-python", "outpost_drive_nemo.py", "nemo-python | python3-nemo"),
    ("outpost-drive-caja", "caja-python", "outpost_drive_caja.py", "python3-caja"),
]:
    _, fm_fields, fm_files = deb_by_pkg[fm_pkg]
    assert fm_fields["Architecture"] == "all"
    fm_deps = fm_fields.get("Depends", "")
    assert f"outpost-drive (= {version}-1~deb13)" in fm_deps
    assert "python3" in fm_deps and "python3-gi" in fm_deps and binding_dep in fm_deps
    assert f"/usr/share/{ext_dir}/extensions/{shim}" in fm_files
    assert f"/usr/share/{ext_dir}/extensions/outpost_drive_fm.py" in fm_files

# --- 2. Verify all 6 .rpm packages ---
rpm_files = sorted(rpm_out.glob("*.rpm"))
assert len(rpm_files) == 6, f"Expected 6 .rpm files, got {[p.name for p in rpm_files]}"

rpm_by_pkg: dict[str, tuple[pathlib.Path, str, str, list[str], dict[str, str]]] = {}
all_rpm_owned_paths: dict[str, str] = {}

for rpm_path in rpm_files:
    meta = run(["rpm", "-qp", "--queryformat", "%{NAME}\t%{ARCH}\t%{VERSION}-%{RELEASE}", str(rpm_path)])
    pkg, arch, evr = meta.split("\t")
    requires = [line.strip() for line in run(["rpm", "-qp", "--requires", str(rpm_path)]).splitlines() if line.strip()]
    entries: dict[str, str] = {}
    for line in run(["rpm", "-qplv", str(rpm_path)]).splitlines():
        parts = line.split()
        if len(parts) < 9:
            continue
        mode = parts[0]
        if mode.startswith("d"):
            continue
        # For symlinks (`l... ... path -> target`), strip `-> target`.
        if mode.startswith("l") and "->" in parts:
            arrow_idx = parts.index("->")
            path_tok = parts[arrow_idx - 1]
        else:
            path_tok = parts[-1]
        entries[path_tok] = mode
    rpm_by_pkg[pkg] = (rpm_path, arch, evr, requires, entries)
    assert_no_test_or_pycache_paths(f"rpm:{pkg}", set(entries))
    for path in entries:
        assert path not in all_rpm_owned_paths, (
            f".rpm file conflict on {path}: owned by both {all_rpm_owned_paths[path]} and {pkg}"
        )
        all_rpm_owned_paths[path] = pkg

assert sorted(rpm_by_pkg) == sorted(EXPECTED_PKGS)

# rpm: outpost-drive
_, core_rpm_arch, core_rpm_evr, core_rpm_reqs, core_rpm_files = rpm_by_pkg["outpost-drive"]
assert core_rpm_arch in {"x86_64", "aarch64"}
assert core_rpm_evr == f"{version}-1.fc42"
for req in ("fuse3", "ca-certificates", "dbus-libs", "libgcc"):
    assert req in core_rpm_reqs, f"rpm:outpost-drive missing Requires {req!r}: {core_rpm_reqs}"
assert any(r.startswith("glibc >= ") for r in core_rpm_reqs), (
    f"rpm:outpost-drive missing glibc floor in Requires: {core_rpm_reqs}"
)
for req in core_rpm_reqs:
    assert not FORBIDDEN_DE_DEP_RE.search(req), f"rpm:outpost-drive leaked DE dep: {req}"
assert core_rpm_files.get("/usr/bin/outpost-drive", "").startswith("-rwxr-xr-x")
assert "/usr/lib/systemd/user/outpost-drive.service" in core_rpm_files
assert "/usr/share/applications/outpost-drive.desktop" in core_rpm_files
for svg in EXPECTED_HICOLOR_SVGS:
    assert svg in core_rpm_files, f"rpm:outpost-drive missing {svg}"
for folio_exec in EXPECTED_FOLIO_EXECS:
    assert core_rpm_files.get(folio_exec, "").startswith("-rwxr-xr-x"), (
        f"rpm:outpost-drive Folio script {folio_exec} not 0755: {core_rpm_files.get(folio_exec)}"
    )
for folio_data in EXPECTED_FOLIO_DATA:
    assert folio_data in core_rpm_files, f"rpm:outpost-drive missing {folio_data}"
for strata_exec in EXPECTED_STRATA_EXECS:
    assert core_rpm_files.get(strata_exec, "").startswith("-rwxr-xr-x"), (
        f"rpm:outpost-drive Strata script {strata_exec} not 0755: {core_rpm_files.get(strata_exec)}"
    )
for strata_data in EXPECTED_STRATA_DATA:
    assert strata_data in core_rpm_files, f"rpm:outpost-drive missing {strata_data}"
assert not any("omarchy-plugin" in p for p in core_rpm_files)

# rpm: outpost-drive-tray
_, tray_rpm_arch, _, tray_rpm_reqs, tray_rpm_files = rpm_by_pkg["outpost-drive-tray"]
assert tray_rpm_arch in {"x86_64", "aarch64"}
assert f"outpost-drive = {version}-1.fc42" in tray_rpm_reqs
assert "webkit2gtk4.1" in tray_rpm_reqs and "gtk3" in tray_rpm_reqs
assert tray_rpm_files.get("/usr/bin/outpost-drive-ui", "").startswith("-rwxr-xr-x")

# rpm: outpost-drive-dolphin (must be arch-specific, NEVER noarch, and under /usr/lib64/)
_, dolphin_rpm_arch, _, dolphin_rpm_reqs, dolphin_rpm_files = rpm_by_pkg["outpost-drive-dolphin"]
assert dolphin_rpm_arch in {"x86_64", "aarch64"}, (
    f"rpm:outpost-drive-dolphin must never be noarch, got {dolphin_rpm_arch}"
)
for req in [
    f"outpost-drive = {version}-1.fc42",
    "qt6-qtbase",
    "qt6-qtbase-gui",
    "kf6-kcoreaddons",
    "kf6-kio-core",
    "kf6-kio-widgets",
]:
    assert req in dolphin_rpm_reqs, f"rpm:outpost-drive-dolphin missing Requires {req!r}: {dolphin_rpm_reqs}"
assert "/usr/lib64/qt6/plugins/kf6/overlayicon/outpostdriveoverlayplugin.so" in dolphin_rpm_files
assert "/usr/lib64/qt6/plugins/kf6/kfileitemaction/outpostdrivefileitemaction.so" in dolphin_rpm_files
assert "/usr/lib64/outpost-drive/liboutpost_drive_dolphin_ipc.so.0" in dolphin_rpm_files
assert "/usr/lib64/outpost-drive/liboutpost_drive_dolphin_ipc.so" not in dolphin_rpm_files

# rpm: nautilus / nemo / caja
for fm_pkg, ext_dir, shim, binding_dep in [
    ("outpost-drive-nautilus", "nautilus-python", "outpost_drive_nautilus.py", "nautilus-python"),
    ("outpost-drive-nemo", "nemo-python", "outpost_drive_nemo.py", "nemo-python"),
    ("outpost-drive-caja", "caja-python", "outpost_drive_caja.py", "python3-caja"),
]:
    _, fm_arch, _, fm_reqs, fm_files = rpm_by_pkg[fm_pkg]
    assert fm_arch == "noarch"
    assert f"outpost-drive = {version}-1.fc42" in fm_reqs
    assert "python3" in fm_reqs and "python3-gobject" in fm_reqs and binding_dep in fm_reqs
    assert f"/usr/share/{ext_dir}/extensions/{shim}" in fm_files
    assert f"/usr/share/{ext_dir}/extensions/outpost_drive_fm.py" in fm_files

# --- 3. Verify Arch split tree (with Omarchy plugin copy) & rendered AUR .SRCINFO ---
arch_core = arch_stage / "outpost-drive"
omarchy_root = arch_core / "usr/share/outpost-drive/omarchy-plugin"
assert omarchy_root.is_dir(), "Arch stage missing /usr/share/outpost-drive/omarchy-plugin/"
omarchy_files = {
    "/" + p.relative_to(arch_core).as_posix()
    for p in arch_core.rglob("*")
    if p.is_file() or p.is_symlink()
}
assert_no_test_or_pycache_paths("arch:outpost-drive", omarchy_files)
for required_omarchy in [
    "/usr/share/outpost-drive/omarchy-plugin/manifest.json",
    "/usr/share/outpost-drive/omarchy-plugin/README.md",
    "/usr/share/outpost-drive/omarchy-plugin/Model.js",
    "/usr/share/outpost-drive/omarchy-plugin/Panel.qml",
    "/usr/share/outpost-drive/omarchy-plugin/Service.qml",
    "/usr/share/outpost-drive/omarchy-plugin/i18n/en.json",
    "/usr/share/outpost-drive/omarchy-plugin/icons/outpost-drive.svg",
]:
    assert required_omarchy in omarchy_files, f"Arch stage missing {required_omarchy}"
for required_strata in EXPECTED_STRATA_DATA | EXPECTED_STRATA_EXECS:
    assert required_strata in omarchy_files, f"Arch stage missing {required_strata}"

srcinfo_text = (aur_out / ".SRCINFO").read_text(encoding="utf-8")
sections: dict[str, list[tuple[str, str]]] = {}
current_sec = ""
for raw_line in srcinfo_text.splitlines():
    line = raw_line.strip()
    if not line or line.startswith("#"):
        continue
    k, v = [p.strip() for p in line.split("=", 1)]
    if k in {"pkgbase", "pkgname"}:
        current_sec = f"{k}:{v}"
        sections[current_sec] = []
    else:
        sections.setdefault(current_sec, []).append((k, v))

assert "pkgbase:outpost-drive" in sections
for pkg in EXPECTED_PKGS:
    assert f"pkgname:{pkg}" in sections, f".SRCINFO missing pkgname = {pkg}"

def sec_vals(sec: str, key: str) -> list[str]:
    return [v for k, v in sections[sec] if k == key]

assert sec_vals("pkgbase:outpost-drive", "pkgver") == [version]
assert sec_vals("pkgbase:outpost-drive", "options") == ["!lto"]
assert sec_vals("pkgbase:outpost-drive", "sha256sums") == [
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
]
core_aur_deps = sec_vals("pkgname:outpost-drive", "depends")
for req in ("fuse3", "ca-certificates", "dbus", "gcc-libs", "glibc"):
    assert req in core_aur_deps, f"AUR outpost-drive missing depends {req!r}: {core_aur_deps}"
for d in core_aur_deps:
    assert not FORBIDDEN_DE_DEP_RE.search(d), f"AUR outpost-drive leaked DE dep: {d}"

assert "any" not in sec_vals("pkgname:outpost-drive-dolphin", "arch")
assert set(sec_vals("pkgname:outpost-drive-dolphin", "arch")) == {"x86_64", "aarch64"}
assert "webkit2gtk-4.1" in sec_vals("pkgname:outpost-drive-tray", "depends")
assert "gtk3" in sec_vals("pkgname:outpost-drive-tray", "depends")
assert "kio" in sec_vals("pkgname:outpost-drive-dolphin", "depends")
assert sec_vals("pkgname:outpost-drive-nautilus", "arch") == ["any"]
assert "nautilus-python" in sec_vals("pkgname:outpost-drive-nautilus", "depends")
assert sec_vals("pkgname:outpost-drive-nemo", "arch") == ["any"]
assert sec_vals("pkgname:outpost-drive-caja", "arch") == ["any"]

# --- 4. Verify prerelease SemVer version matching across core and subpackage ---
pre_deb_core = parse_deb_fields(next(pre_deb_out.glob("outpost-drive_0.2.0~beta.1*.deb")))
pre_deb_tray = parse_deb_fields(next(pre_deb_out.glob("outpost-drive-tray_0.2.0~beta.1*.deb")))
assert pre_deb_core["Version"] == "0.2.0~beta.1-1~deb13"
assert f"outpost-drive (= {pre_deb_core['Version']})" in pre_deb_tray["Depends"], (
    f"Prerelease .deb version mismatch: core={pre_deb_core['Version']} tray={pre_deb_tray['Depends']}"
)

pre_rpm_core_evr = run([
    "rpm", "-qp", "--queryformat", "%{VERSION}-%{RELEASE}",
    str(next(pre_rpm_out.glob("outpost-drive-0.2.0~beta.1*.rpm"))),
])
pre_rpm_tray_reqs = run([
    "rpm", "-qp", "--requires",
    str(next(pre_rpm_out.glob("outpost-drive-tray-0.2.0~beta.1*.rpm"))),
]).splitlines()
assert pre_rpm_core_evr == "0.2.0~beta.1-1.fc42"
assert f"outpost-drive = {pre_rpm_core_evr}" in [r.strip() for r in pre_rpm_tray_reqs], (
    f"Prerelease .rpm version mismatch: core={pre_rpm_core_evr} tray={pre_rpm_tray_reqs}"
)

print("All 6 .deb packages, 6 .rpm packages, prerelease normalization, Arch split tree, and AUR .SRCINFO verified cleanly!")
PY

echo "==> Building and smoke-testing portable Type 2 AppImage (headless, zero-FUSE)"
appimage_out="$work_dir/out-appimage"

# Verify --max-glibc rejects a floor lower than the compiled binaries.
if "$repo_root/drive/packaging/appimage/build-appimage.sh" \
    --core-bin "$core_bin" \
    --tray-bin "$tray_bin" \
    --output-dir "$work_dir/out-appimage-glibc-fail" \
    --version "$version" \
    --max-glibc 2.17 >/dev/null 2>&1; then
    echo "10-packaging: build-appimage.sh --max-glibc 2.17 should fail for modern binaries" >&2
    exit 1
fi

"$repo_root/drive/packaging/appimage/build-appimage.sh" \
    --core-bin "$core_bin" \
    --tray-bin "$tray_bin" \
    --output-dir "$appimage_out" \
    --version "$version" \
    --max-glibc 2.99 \
    --keep-appdir

appdir="$appimage_out/OutpostDrive.AppDir"
desktop-file-validate "$appdir/outpost-drive.desktop"
test -x "$appdir/AppRun"
grep -q 'export OUTPOST_DRIVE_ICON_THEME_PATH=' "$appdir/AppRun"
test -f "$appdir/usr/share/icons/hicolor/scalable/status/outpost-drive-symbolic.svg"
test -L "$appdir/.DirIcon"
test -f "$appdir/outpost-drive.svg"
test -x "$appdir/usr/bin/outpost-drive"
test -x "$appdir/usr/bin/outpost-drive-ui"
test -f "$appdir/usr/lib/systemd/user/outpost-drive.service"
test -f "$appdir/usr/share/metainfo/com.tumbleweedlabs.outpost-drive.appdata.xml"
test -f "$appdir/usr/share/licenses/outpost-drive/LICENSE"

appimage_file=$(find "$appimage_out" -maxdepth 1 -type f -name "Outpost-Drive-${version}-*.AppImage" | head -n 1)
if [[ -z $appimage_file || ! -x $appimage_file ]]; then
    echo "10-packaging: expected executable AppImage missing in $appimage_out" >&2
    exit 1
fi

echo "==> Executing real AppImage smoke checks via APPIMAGE_EXTRACT_AND_RUN=1"
cli_ver=$(APPIMAGE_EXTRACT_AND_RUN=1 "$appimage_file" --version)
grep -q '^outpost-drive ' <<<"$cli_ver"

cli_help=$(APPIMAGE_EXTRACT_AND_RUN=1 "$appimage_file" --help)
grep -q 'Outpost Drive' <<<"$cli_help"
grep -q 'open-ui' <<<"$cli_help"

ui_ver=$(APPIMAGE_EXTRACT_AND_RUN=1 "$appimage_file" ui --version)
grep -q '^outpost-drive-ui ' <<<"$ui_ver"

extract_dir="$work_dir/appimage-extract"
mkdir -p "$extract_dir"
(cd "$extract_dir" && APPIMAGE_EXTRACT_AND_RUN=1 "$appimage_file" --appimage-extract >/dev/null)
test -x "$extract_dir/squashfs-root/AppRun"
test -x "$extract_dir/squashfs-root/usr/bin/outpost-drive"
test -x "$extract_dir/squashfs-root/usr/bin/outpost-drive-ui"

echo "==> Outpost Drive Linux split packaging (.deb, .rpm, AUR, AppImage) and docs verification passed!"

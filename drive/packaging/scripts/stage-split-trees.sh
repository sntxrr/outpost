#!/usr/bin/env bash
# Single source of truth for staging the 6 Outpost Drive Linux split package trees
# (Ticket #1304 / ADR-0039). Reused by .deb/.rpm nfpm builds, AUR PKGBUILD,
# drive/ci/10-packaging.sh, and the drive-v* release workflow (#1305).
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../../.." && pwd)

usage() {
    cat >&2 <<'EOF'
Usage: stage-split-trees.sh [options]

Options:
  --output-dir <dir>         Required destination directory for split trees.
  --core-bin <path>          Path to compiled outpost-drive binary.
  --tray-bin <path>          Path to compiled outpost-drive-ui binary.
  --dolphin-stage-dir <dir>  Path to DESTDIR tree produced by `cmake --install` for dolphin-plugin.
  --packages <csv>           Comma-separated subset of packages to stage
                             (default: outpost-drive,outpost-drive-tray,outpost-drive-dolphin,
                             outpost-drive-nautilus,outpost-drive-nemo,outpost-drive-caja).
  --include-omarchy-plugin   Include /usr/share/outpost-drive/omarchy-plugin/ inside outpost-drive
                             (used on Arch Linux / Omarchy packages).
  -h, --help                 Show this help text and exit.
EOF
}

output_dir=""
core_bin=""
tray_bin=""
dolphin_stage_dir=""
packages_csv="outpost-drive,outpost-drive-tray,outpost-drive-dolphin,outpost-drive-nautilus,outpost-drive-nemo,outpost-drive-caja"
include_omarchy_plugin=0

while (($# > 0)); do
    case "$1" in
        --output-dir)
            output_dir="${2:-}"
            shift 2
            ;;
        --core-bin)
            core_bin="${2:-}"
            shift 2
            ;;
        --tray-bin)
            tray_bin="${2:-}"
            shift 2
            ;;
        --dolphin-stage-dir)
            dolphin_stage_dir="${2:-}"
            shift 2
            ;;
        --packages)
            packages_csv="${2:-}"
            shift 2
            ;;
        --include-omarchy-plugin)
            include_omarchy_plugin=1
            shift
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "stage-split-trees: unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

if [[ -z $output_dir ]]; then
    echo "stage-split-trees: --output-dir is required" >&2
    usage
    exit 2
fi

mkdir -p "$output_dir"

install_license() {
    local pkg_root="$1"
    local pkg_name="$2"
    install -Dm0644 "$repo_root/LICENSE" "$pkg_root/usr/share/licenses/${pkg_name}/LICENSE"
}

stage_core() {
    local pkg_root="$output_dir/outpost-drive"
    if [[ -z $core_bin || ! -f $core_bin ]]; then
        echo "stage-split-trees: --core-bin must point to an existing outpost-drive binary (got: ${core_bin:-<empty>})" >&2
        exit 1
    fi

    rm -rf "$pkg_root"
    mkdir -p "$pkg_root"

    # Core CLI + FUSE3 daemon binary
    install -Dm0755 "$core_bin" "$pkg_root/usr/bin/outpost-drive"

    # systemd --user service unit and single .desktop launcher
    install -Dm0644 "$repo_root/drive/packaging/systemd/outpost-drive.service" \
        "$pkg_root/usr/lib/systemd/user/outpost-drive.service"
    install -Dm0644 "$repo_root/drive/packaging/desktop/outpost-drive.desktop" \
        "$pkg_root/usr/share/applications/outpost-drive.desktop"

    # Shared hicolor theme-aware icons and emblems
    local icon_src="$repo_root/drive/linux/icons/hicolor/scalable"
    local category svg
    for category in apps emblems status; do
        local found_svg=0
        for svg in "$icon_src/$category"/*.svg; do
            [[ -f $svg ]] || continue
            found_svg=1
            install -Dm0644 "$svg" \
                "$pkg_root/usr/share/icons/hicolor/scalable/${category}/$(basename "$svg")"
        done
        if ((found_svg == 0)); then
            echo "stage-split-trees: no SVG files found under $icon_src/$category" >&2
            exit 1
        fi
    done

    # Folio ("folio": 1) file-manager plugin (strictly excluding tests/ and __pycache__/)
    local folio_src="$repo_root/drive/linux/folio-plugin"
    local folio_dst="$pkg_root/usr/share/folio/plugins/outpost-drive"
    local exec_file data_file i18n_file
    for exec_file in poll action details; do
        install -Dm0755 "$folio_src/$exec_file" "$folio_dst/$exec_file"
    done
    for data_file in ipc_client.py manifest.json outpost-drive.svg outpost-drive-conflict.svg; do
        install -Dm0644 "$folio_src/$data_file" "$folio_dst/$data_file"
    done
    local found_folio_i18n=0
    for i18n_file in "$folio_src/i18n"/*.json; do
        [[ -f $i18n_file ]] || continue
        found_folio_i18n=1
        install -Dm0644 "$i18n_file" "$folio_dst/i18n/$(basename "$i18n_file")"
    done
    if ((found_folio_i18n == 0)); then
        echo "stage-split-trees: no i18n JSON files found under $folio_src/i18n" >&2
        exit 1
    fi

    # Strata Luau annotation plugin + Custom Actions (lightweight text files; zero GUI deps)
    local strata_plugin_src="$repo_root/drive/linux/strata-plugin"
    local strata_plugin_dst="$pkg_root/usr/share/outpost-drive/strata/plugin"
    local strata_locale
    for data_file in manifest.toml init.luau README.md; do
        install -Dm0644 "$strata_plugin_src/$data_file" "$strata_plugin_dst/$data_file"
    done
    local found_strata_locale=0
    for strata_locale in "$strata_plugin_src/locales"/*.json; do
        [[ -f $strata_locale ]] || continue
        found_strata_locale=1
        install -Dm0644 "$strata_locale" \
            "$strata_plugin_dst/locales/$(basename "$strata_locale")"
    done
    if ((found_strata_locale == 0)); then
        echo "stage-split-trees: no locale JSON files found under $strata_plugin_src/locales" >&2
        exit 1
    fi

    local strata_actions_src="$repo_root/drive/linux/strata-actions"
    local strata_actions_dst="$pkg_root/usr/share/outpost-drive/strata/actions"
    install -Dm0644 "$strata_actions_src/README.md" "$strata_actions_dst/README.md"
    local strata_action
    for strata_action in \
        outpost-make-available-offline \
        outpost-free-up-space \
        outpost-copy-share-link \
        outpost-resolve-conflicts; do
        install -Dm0644 "$strata_actions_src/$strata_action/action.toml" \
            "$strata_actions_dst/$strata_action/action.toml"
        install -Dm0755 "$strata_actions_src/$strata_action/run.sh" \
            "$strata_actions_dst/$strata_action/run.sh"
    done

    # Arch-only Omarchy 4.6+ plugin copy (strictly excluding tests/ and __pycache__/)
    if ((include_omarchy_plugin)); then
        local omarchy_src="$repo_root/drive/linux/omarchy-plugin"
        local omarchy_dst="$pkg_root/usr/share/outpost-drive/omarchy-plugin"
        local qml_file omarchy_icon omarchy_i18n
        for data_file in manifest.json README.md Model.js; do
            install -Dm0644 "$omarchy_src/$data_file" "$omarchy_dst/$data_file"
        done
        local found_qml=0
        for qml_file in "$omarchy_src"/*.qml; do
            [[ -f $qml_file ]] || continue
            found_qml=1
            install -Dm0644 "$qml_file" "$omarchy_dst/$(basename "$qml_file")"
        done
        if ((found_qml == 0)); then
            echo "stage-split-trees: no .qml files found under $omarchy_src" >&2
            exit 1
        fi
        for omarchy_i18n in "$omarchy_src/i18n"/*.json; do
            [[ -f $omarchy_i18n ]] || continue
            install -Dm0644 "$omarchy_i18n" "$omarchy_dst/i18n/$(basename "$omarchy_i18n")"
        done
        for omarchy_icon in "$omarchy_src/icons"/*.svg; do
            [[ -f $omarchy_icon ]] || continue
            install -Dm0644 "$omarchy_icon" "$omarchy_dst/icons/$(basename "$omarchy_icon")"
        done
    fi

    install_license "$pkg_root" "outpost-drive"
}

stage_tray() {
    local pkg_root="$output_dir/outpost-drive-tray"
    if [[ -z $tray_bin || ! -f $tray_bin ]]; then
        echo "stage-split-trees: --tray-bin must point to an existing outpost-drive-ui binary (got: ${tray_bin:-<empty>})" >&2
        exit 1
    fi

    rm -rf "$pkg_root"
    mkdir -p "$pkg_root"
    install -Dm0755 "$tray_bin" "$pkg_root/usr/bin/outpost-drive-ui"
    install_license "$pkg_root" "outpost-drive-tray"
}

stage_dolphin() {
    local pkg_root="$output_dir/outpost-drive-dolphin"
    if [[ -z $dolphin_stage_dir || ! -d $dolphin_stage_dir/usr ]]; then
        echo "stage-split-trees: --dolphin-stage-dir must contain a staged usr/ tree from cmake --install (got: ${dolphin_stage_dir:-<empty>})" >&2
        exit 1
    fi

    rm -rf "$pkg_root"
    mkdir -p "$pkg_root/usr"
    cp -a "$dolphin_stage_dir/usr/." "$pkg_root/usr/"

    # Drop the unversioned development symlink (.so) while retaining SONAME (.so.0) and full version (.so.0.x.y).
    find "$pkg_root/usr" -type l -name 'liboutpost_drive_dolphin_ipc.so' -delete

    local overlay_so action_so helper_so
    overlay_so=$(find "$pkg_root/usr" -type f -path '*/kf6/overlayicon/outpostdriveoverlayplugin.so' | head -n 1)
    action_so=$(find "$pkg_root/usr" -type f -path '*/kf6/kfileitemaction/outpostdrivefileitemaction.so' | head -n 1)
    helper_so=$(find "$pkg_root/usr" -type f -path '*/outpost-drive/liboutpost_drive_dolphin_ipc.so.*' | head -n 1)

    if [[ -z $overlay_so || -z $action_so || -z $helper_so ]]; then
        echo "stage-split-trees: dolphin stage missing expected KF6 plugins or IPC helper library" >&2
        find "$pkg_root/usr" -ls >&2
        exit 1
    fi

    install_license "$pkg_root" "outpost-drive-dolphin"
}

stage_fm_python() {
    local pkg_name="$1"
    local ext_subdir="$2"
    local shim_name="$3"
    local pkg_root="$output_dir/$pkg_name"
    local ext_src="$repo_root/drive/linux/nautilus-extension"

    rm -rf "$pkg_root"
    mkdir -p "$pkg_root"

    # Install shared module alongside each shim inside its own extension directory so
    # multiple file-manager packages can be installed simultaneously without file conflicts,
    # while keeping outpost-drive core free of Python/PyGObject files.
    install -Dm0644 "$ext_src/outpost_drive_fm.py" \
        "$pkg_root/usr/share/${ext_subdir}/extensions/outpost_drive_fm.py"
    install -Dm0644 "$ext_src/${shim_name}" \
        "$pkg_root/usr/share/${ext_subdir}/extensions/${shim_name}"

    install_license "$pkg_root" "$pkg_name"
}

IFS=',' read -r -a requested_packages <<<"$packages_csv"
for pkg in "${requested_packages[@]}"; do
    case "$pkg" in
        outpost-drive)
            stage_core
            ;;
        outpost-drive-tray)
            stage_tray
            ;;
        outpost-drive-dolphin)
            stage_dolphin
            ;;
        outpost-drive-nautilus)
            stage_fm_python "outpost-drive-nautilus" "nautilus-python" "outpost_drive_nautilus.py"
            ;;
        outpost-drive-nemo)
            stage_fm_python "outpost-drive-nemo" "nemo-python" "outpost_drive_nemo.py"
            ;;
        outpost-drive-caja)
            stage_fm_python "outpost-drive-caja" "caja-python" "outpost_drive_caja.py"
            ;;
        *)
            echo "stage-split-trees: unknown package name: $pkg" >&2
            exit 2
            ;;
    esac
done

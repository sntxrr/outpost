#!/usr/bin/env bash
# Renders a release-ready AUR PKGBUILD and generates its matching .SRCINFO
# (Ticket #1304 / ADR-0039). Uses `makepkg --printsrcinfo` when available on Arch
# Linux, or falls back to a deterministic bash evaluator on Debian/Ubuntu CI runners.
set -euo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo_root=$(cd -- "$script_dir/../../.." && pwd)
template_pkgbuild="$repo_root/drive/packaging/aur/PKGBUILD"

usage() {
    cat >&2 <<'EOF'
Usage: render-aur-srcinfo.sh [options]

Options:
  --pkgbuild <path>       Source PKGBUILD template (default: drive/packaging/aur/PKGBUILD).
  --output-dir <dir>      Required output directory for rendered PKGBUILD and .SRCINFO.
  --version <ver>         Override pkgver (default: keep value in PKGBUILD).
  --pkgrel <rel>          Override pkgrel (default: keep value in PKGBUILD).
  --sha256 <hex|SKIP>     Required when source PKGBUILD has SKIP; 64-char SHA-256 or explicit SKIP.
  -h, --help              Show this help text and exit.
EOF
}

pkgbuild_src="$template_pkgbuild"
output_dir=""
version=""
pkgrel=""
sha256=""

while (($# > 0)); do
    case "$1" in
        --pkgbuild)
            pkgbuild_src="${2:-}"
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
        --pkgrel)
            pkgrel="${2:-}"
            shift 2
            ;;
        --sha256)
            sha256="${2:-}"
            shift 2
            ;;
        -h | --help)
            usage
            exit 0
            ;;
        *)
            echo "render-aur-srcinfo: unknown argument: $1" >&2
            usage
            exit 2
            ;;
    esac
done

if [[ -z $output_dir ]]; then
    echo "render-aur-srcinfo: --output-dir is required" >&2
    usage
    exit 2
fi

if [[ ! -f $pkgbuild_src ]]; then
    echo "render-aur-srcinfo: PKGBUILD not found: $pkgbuild_src" >&2
    exit 1
fi

if [[ -n $version && ! $version =~ ^[0-9A-Za-z._+]+$ ]]; then
    echo "render-aur-srcinfo: invalid --version for Arch pkgver: $version" >&2
    exit 2
fi
if [[ -n $pkgrel && ! $pkgrel =~ ^[0-9]+(\.[0-9]+)?$ ]]; then
    echo "render-aur-srcinfo: invalid --pkgrel: $pkgrel" >&2
    exit 2
fi
if [[ -n $sha256 && $sha256 != "SKIP" && ! $sha256 =~ ^[0-9a-fA-F]{64}$ ]]; then
    echo "render-aur-srcinfo: --sha256 must be 64 hex chars or SKIP (got: $sha256)" >&2
    exit 2
fi

mkdir -p "$output_dir"
output_dir=$(cd -- "$output_dir" && pwd)
rendered_pkgbuild="$output_dir/PKGBUILD"
rendered_srcinfo="$output_dir/.SRCINFO"

python3 - "$pkgbuild_src" "$rendered_pkgbuild" "$version" "$pkgrel" "$sha256" <<'PY'
import pathlib
import re
import sys

src, dst, ver, rel, sha = sys.argv[1:6]
text = pathlib.Path(src).read_text(encoding="utf-8")

if ver:
    text, count = re.subn(r"^pkgver=.*$", f"pkgver={ver}", text, count=1, flags=re.MULTILINE)
    if count != 1:
        raise SystemExit("render-aur-srcinfo: failed to update pkgver in PKGBUILD")
if rel:
    text, count = re.subn(r"^pkgrel=.*$", f"pkgrel={rel}", text, count=1, flags=re.MULTILINE)
    if count != 1:
        raise SystemExit("render-aur-srcinfo: failed to update pkgrel in PKGBUILD")
if sha:
    text, count = re.subn(r"^sha256sums=\(.*\)$", f"sha256sums=('{sha}')", text, count=1, flags=re.MULTILINE)
    if count != 1:
        raise SystemExit("render-aur-srcinfo: failed to update sha256sums in PKGBUILD")
elif re.search(r"^sha256sums=\(\s*'SKIP'\s*\)$", text, flags=re.MULTILINE):
    raise SystemExit(
        "render-aur-srcinfo: refusing to emit unverified sha256sums=('SKIP'); pass --sha256 <64-hex> (or explicit --sha256 SKIP)"
    )

pathlib.Path(dst).write_text(text, encoding="utf-8")
PY

# Always syntax-check the rendered PKGBUILD.
bash -n "$rendered_pkgbuild"

if command -v makepkg >/dev/null 2>&1; then
    (cd "$output_dir" && makepkg --printsrcinfo >"$rendered_srcinfo")
else
    # Deterministic AUR .SRCINFO generator matching makepkg --printsrcinfo format.
    bash -euo pipefail -c '
        pkgbuild="$1"
        pkgdesc=""
        url=""
        arch=()
        license=()
        makedepends=()
        depends=()
        optdepends=()
        options=()
        source=()
        sha256sums=()
        # shellcheck disable=SC1090
        source "$pkgbuild"

        print_kv() {
            local key="$1"
            shift
            local v
            for v in "$@"; do
                printf "\t%s = %s\n" "$key" "$v"
            done
        }

        print_if_set() {
            local key="$1"
            shift
            if (($# > 0)); then
                print_kv "$key" "$@"
            fi
        }

        printf "pkgbase = %s\n" "${pkgbase:-${pkgname[0]}}"
        if [[ -n ${pkgdesc:-} ]]; then print_kv "pkgdesc" "$pkgdesc"; fi
        print_kv "pkgver" "$pkgver"
        print_kv "pkgrel" "$pkgrel"
        if [[ -n ${url:-} ]]; then print_kv "url" "$url"; fi
        print_if_set "arch" "${arch[@]}"
        print_if_set "license" "${license[@]}"
        print_if_set "makedepends" "${makedepends[@]}"
        print_if_set "depends" "${depends[@]}"
        print_if_set "optdepends" "${optdepends[@]}"
        print_if_set "options" "${options[@]}"
        print_if_set "source" "${source[@]}"
        print_if_set "sha256sums" "${sha256sums[@]}"

        for subpkg in "${pkgname[@]}"; do
            printf "\npkgname = %s\n" "$subpkg"
            # Extract metadata declarations inside package_<subpkg>() without running build/install commands.
            fn_body=$(declare -f "package_${subpkg}")
            meta_script=$(printf "%s\n" "$fn_body" | python3 -c "
import re, sys
body = sys.stdin.read()
assign_re = re.compile(r\"^\s*(pkgdesc|arch|depends|optdepends|provides|conflicts|replaces|backup)=\")
out = []
in_arr = False
for line in body.splitlines():
    if in_arr:
        out.append(line)
        if \")\" in line:
            in_arr = False
        continue
    if assign_re.match(line):
        out.append(line)
        if \"(\" in line and \")\" not in line:
            in_arr = True
print(\"\n\".join(out))
")
            (
                pkgdesc=""
                arch=()
                depends=()
                optdepends=()
                provides=()
                conflicts=()
                replaces=()
                backup=()
                eval "$meta_script"
                if [[ -n ${pkgdesc:-} ]]; then print_kv "pkgdesc" "$pkgdesc"; fi
                print_if_set "arch" "${arch[@]}"
                print_if_set "depends" "${depends[@]}"
                print_if_set "optdepends" "${optdepends[@]}"
                print_if_set "provides" "${provides[@]}"
                print_if_set "conflicts" "${conflicts[@]}"
                print_if_set "replaces" "${replaces[@]}"
                print_if_set "backup" "${backup[@]}"
            )
        done
    ' -- "$rendered_pkgbuild" >"$rendered_srcinfo"
fi

echo "==> Rendered $rendered_pkgbuild and $rendered_srcinfo"

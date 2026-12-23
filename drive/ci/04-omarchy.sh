#!/usr/bin/env bash
# Omarchy 4.6+ omarchy-shell QML plugin verification script (Ticket #1299 / ADR-0039):
#   - shellcheck on this script
#   - pure-JS Model.js unit tests (Qt6 qmltestrunner and/or Node.js)
#   - Qt6 qmllint across every runtime QML file against Omarchy API stubs
#   - manifest.json schema + Marketplace Automated Security Baseline + static QML safety audit
#   - live outpost-drive daemon Unix-socket lease/subscribe/open_ui contract check
#   - native `omarchy plugin validate` and optional `omarchy agent look plugin` when run on Omarchy
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

plugin_dir="$repo_root/drive/linux/omarchy-plugin"
stubs_dir="$plugin_dir/tests/stubs"

echo "==> Linting drive/ci/04-omarchy.sh with shellcheck"
shellcheck "$repo_root/drive/ci/04-omarchy.sh"

# Resolve Qt6 qmllint (PATH or Debian/Ubuntu /usr/lib/qt6/bin).
qmllint_bin=""
if command -v qmllint >/dev/null 2>&1; then
    qmllint_bin=$(command -v qmllint)
elif [[ -x /usr/lib/qt6/bin/qmllint ]]; then
    qmllint_bin=/usr/lib/qt6/bin/qmllint
else
    echo "04-omarchy: qmllint not found (install qt6-declarative-dev-tools)" >&2
    exit 1
fi

echo "==> Running qmllint on Omarchy plugin QML files ($qmllint_bin)"
qml_files=()
while IFS= read -r -d '' f; do
    qml_files+=("$f")
done < <(find "$plugin_dir" -maxdepth 1 -name '*.qml' -print0 | sort -z)

if ((${#qml_files[@]} == 0)); then
    echo "04-omarchy: no .qml files found under $plugin_dir" >&2
    exit 1
fi

"$qmllint_bin" --max-warnings 0 -I "$stubs_dir" -I "$plugin_dir" "${qml_files[@]}"

echo "==> Running Model.js unit tests"
js_tests_ran=0

qmltestrunner_bin=""
if command -v qmltestrunner >/dev/null 2>&1; then
    qmltestrunner_bin=$(command -v qmltestrunner)
elif [[ -x /usr/lib/qt6/bin/qmltestrunner ]]; then
    qmltestrunner_bin=/usr/lib/qt6/bin/qmltestrunner
fi

if [[ -n $qmltestrunner_bin ]]; then
    echo "    -> Running Qt6 QML V4 Model.js & component test suites ($qmltestrunner_bin)"
    QT_QPA_PLATFORM=offscreen QML_XHR_ALLOW_FILE_READ=1 "$qmltestrunner_bin" -import "$stubs_dir" -import "$plugin_dir" -input "$plugin_dir/tests/tst_model.qml"
    QT_QPA_PLATFORM=offscreen QML_XHR_ALLOW_FILE_READ=1 "$qmltestrunner_bin" -import "$stubs_dir" -import "$plugin_dir" -input "$plugin_dir/tests/tst_components.qml"
    js_tests_ran=1
fi

if command -v node >/dev/null 2>&1; then
    echo "    -> Running Node.js Model.js test suite ($(node --version))"
    node "$plugin_dir/tests/test_model.mjs"
    js_tests_ran=1
fi

if ((js_tests_ran == 0)); then
    echo "04-omarchy: neither qmltestrunner nor node was available to execute Model.js tests" >&2
    exit 1
fi

echo "==> Building outpost-drive binary for live IPC lease/subscribe contract test"
cargo build \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-cli \
    --bin outpost-drive

target_dir="${CARGO_TARGET_DIR:-$repo_root/drive/target}"
outpost_drive_bin="$target_dir/debug/outpost-drive"
if [[ ! -x $outpost_drive_bin ]]; then
    echo "04-omarchy: built binary not found at $outpost_drive_bin" >&2
    exit 1
fi

echo "==> Running manifest, Marketplace Security Baseline, QML safety, and live IPC pytest suite"
PYTHONDONTWRITEBYTECODE=1 \
    OUTPOST_DRIVE_BIN="$outpost_drive_bin" \
    pytest -v -o cache_dir=/tmp/outpost-omarchy-pytest-cache "$plugin_dir/tests/test_omarchy_plugin.py"

if command -v omarchy >/dev/null 2>&1; then
    echo "==> Running native omarchy plugin validate"
    omarchy plugin validate "$plugin_dir"
    if [[ ${OUTPOST_OMARCHY_LOOK:-0} == "1" ]]; then
        echo "==> Running omarchy agent look plugin visual check"
        omarchy agent look plugin "$plugin_dir"
    fi
else
    echo "==> Skipping native omarchy plugin validate (omarchy CLI not installed on this host; schema & baseline validated by pytest above)"
fi

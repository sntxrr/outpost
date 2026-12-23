#!/usr/bin/env bash
# End-to-end verification suite for Strata file-manager integration (Ticket #1339 / ADR-0039):
#   - shellcheck on 12-strata.sh and all Strata Custom Action scripts
#   - strict TOML/JSON schema validation of manifest.toml, locales/en.json, and all action.toml files
#     against lgse/strata's documented plugin & custom-action contracts
#   - Luau static validation of drive/linux/strata-plugin/init.luau
#   - adversarial argv/NUL-delimited path execution tests of all 4 Strata Custom Action scripts
#   - outpost-drive-fuse unit tests (cmdline Strata guard + virtual status JSON)
#   - live /dev/fuse integration test for `.outpost-drive-status.json` + Strata bwrap/prlimit guard
set -euo pipefail

repo_root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)
cd -- "$repo_root"

if [[ ${OUTPOST_DRIVE_IN_CONTAINER:-0} != "1" ]] \
    && (! command -v shellcheck >/dev/null 2>&1 || ! command -v cargo >/dev/null 2>&1 || [[ ! -c /dev/fuse ]]); then
    if command -v docker >/dev/null 2>&1; then
        echo "==> Local Strata test toolchain incomplete; delegating to drive/ci/linux-test-env.sh"
        exec "$repo_root/drive/ci/linux-test-env.sh" -- drive/ci/12-strata.sh
    fi
fi

echo "==> Linting Strata scripts with shellcheck"
shellcheck \
    "$repo_root/drive/ci/12-strata.sh" \
    "$repo_root/drive/linux/strata-actions/outpost-make-available-offline/run.sh" \
    "$repo_root/drive/linux/strata-actions/outpost-free-up-space/run.sh" \
    "$repo_root/drive/linux/strata-actions/outpost-copy-share-link/run.sh" \
    "$repo_root/drive/linux/strata-actions/outpost-resolve-conflicts/run.sh"

echo "==> Validating Strata plugin manifest, locale catalog, Luau script, and Custom Action schemas"
python3 - "$repo_root" <<'PY'
import json
import os
import pathlib
import re
import stat
import sys
import tomllib

repo_root = pathlib.Path(sys.argv[1])
plugin_dir = repo_root / "drive/linux/strata-plugin"
actions_dir = repo_root / "drive/linux/strata-actions"

ALLOWED_TONES = {"neutral", "muted", "accent", "info", "success", "warning", "danger"}

# Verified bundled Strata icons from lgse/strata crates/strata-kit/icons/{lucide,own}/.
VERIFIED_STRATA_ICONS = {
    "strata-arrow-up",
    "strata-check",
    "strata-circle-check",
    "strata-clock",
    "strata-cloud",
    "strata-copy",
    "strata-download",
    "strata-external-link",
    "strata-globe",
    "strata-hard-drive",
    "strata-kit-exclamation",
    "strata-lock",
    "strata-pause",
    "strata-refresh",
    "strata-triangle-alert",
    "strata-unplug",
}

VERIFIED_LUCIDE_SLUGS = {
    "arrow-up",
    "check",
    "circle-check",
    "clock",
    "cloud",
    "copy",
    "download",
    "external-link",
    "globe",
    "hard-drive",
    "lock",
    "pause",
    "refresh",
    "triangle-alert",
    "unplug",
}

# --- 1. Validate manifest.toml against lgse/strata docs/plugins/reference.md ---
manifest_path = plugin_dir / "manifest.toml"
assert manifest_path.is_file() and not manifest_path.is_symlink()
manifest = tomllib.loads(manifest_path.read_text(encoding="utf-8"))

ALLOWED_MANIFEST_TOP_KEYS = {
    "id",
    "name",
    "version",
    "api_version",
    "default_enabled",
    "description",
    "entry",
    "kinds",
    "capabilities",
    "annotations",
    "defaults",
    "settings_schema",
}
unknown_top = set(manifest) - ALLOWED_MANIFEST_TOP_KEYS
assert not unknown_top, f"manifest.toml has unknown/unsupported keys: {unknown_top}"

assert manifest["id"] == "com.tumbleweedlabs.outpost-drive"
assert re.fullmatch(r"[A-Za-z0-9._-]+", manifest["id"])
assert manifest["name"].strip() == manifest["name"] and manifest["name"]
assert manifest["version"].strip() == manifest["version"] and manifest["version"]
assert manifest["api_version"] == 2
assert manifest.get("entry", "init.luau") == "init.luau"
assert manifest["kinds"] == ["annotations"]
assert manifest["capabilities"] == ["fs"]
assert "process" not in manifest and "unix_http" not in manifest

annotations = manifest["annotations"]
ALLOWED_ANN_KEYS = {
    "priority",
    "ancestor_markers",
    "child_markers",
    "watch_root_paths",
    "exclude_paths_setting",
    "columns",
}
assert not (set(annotations) - ALLOWED_ANN_KEYS), f"Unknown [annotations] keys: {set(annotations) - ALLOWED_ANN_KEYS}"
assert annotations["ancestor_markers"] == [".outpost-drive-status.json"]
assert isinstance(annotations.get("priority", 0), int)

columns = annotations.get("columns", [])
assert 1 <= len(columns) <= 4
col = columns[0]
ALLOWED_COL_KEYS = {
    "id",
    "title",
    "width",
    "min_width",
    "align",
    "sortable",
    "default_sort_dir",
    "default_sort_rank",
    "auto_show",
    "default_after",
}
assert not (set(col) - ALLOWED_COL_KEYS), f"Unknown column keys: {set(col) - ALLOWED_COL_KEYS}"
assert re.fullmatch(r"[a-z0-9_-]{1,32}", col["id"])
assert 1 <= len(col["title"].encode("utf-8")) <= 48
assert col["title"] == "Sync Status"
assert 48 <= col["min_width"] <= col["width"] <= 600
assert col["align"] in {"start", "center", "end"}
assert col["sortable"] is True
assert col["default_sort_dir"] in {"asc", "desc"}
assert col["auto_show"] is True

schema = manifest.get("settings_schema", [])
schema_by_key = {field["key"]: field for field in schema}
if "exclude_paths_setting" in annotations:
    excl_key = annotations["exclude_paths_setting"]
    assert excl_key in schema_by_key and schema_by_key[excl_key]["type"] == "string_list"
for field in schema:
    assert field["key"] and not any(c.isspace() for c in field["key"])
    assert field["label"].strip()
    assert field["type"] in {"bool", "int", "float", "enum", "string", "color", "string_list", "object_list"}

# --- 2. Validate locales/en.json ---
locale_path = plugin_dir / "locales/en.json"
assert locale_path.is_file() and not locale_path.is_symlink()
assert not (plugin_dir / "locales").is_symlink()
locale_bytes = locale_path.read_bytes()
assert len(locale_bytes) <= 64 * 1024
locales = json.loads(locale_bytes.decode("utf-8"))
assert isinstance(locales, dict) and locales
for k, v in locales.items():
    assert isinstance(k, str) and isinstance(v, str)
    assert v.strip(), f"Empty locale value for key {k!r}"
    assert not any(ord(ch) < 32 for ch in v), f"Control character in locale value for {k!r}"

# --- 3. Validate init.luau static invariants ---
luau_path = plugin_dir / "init.luau"
assert luau_path.is_file() and not luau_path.is_symlink()
luau_src = luau_path.read_text(encoding="utf-8")
assert luau_src.startswith("--!strict\n"), "init.luau must begin with --!strict"
assert "function M.annotate_directory(" in luau_src
assert re.search(r"(?m)^return M\s*$", luau_src)
assert "strata.process" not in luau_src, "Strata annotation plugin must run zero subprocesses"
assert "strata.fs.read_text" in luau_src
assert "strata.json.decode" in luau_src
assert "pcall(strata.fs.read_text" in luau_src
assert "pcall(strata.json.decode" in luau_src

# Every tone literal must be in Strata's closed AnnotationTone set.
for tone in re.findall(r'\btone\s*=\s*"([^"]+)"', luau_src):
    assert tone in ALLOWED_TONES, f"Invalid AnnotationTone in init.luau: {tone!r}"

# Every icon literal must be a verified bundled Strata icon.
for icon in re.findall(r'\bicon\s*=\s*"([^"]+)"', luau_src):
    assert icon in VERIFIED_STRATA_ICONS, f"Unverified Strata icon in init.luau: {icon!r}"

# Every strata.i18n.tr("...") literal must exist in locales/en.json.
for tr_key in re.findall(r'strata\.i18n\.tr\("([^"]+)"\)', luau_src):
    assert tr_key in locales, f"init.luau translation key missing from locales/en.json: {tr_key!r}"

# All 8 item states and 6 mount statuses must be handled cleanly.
for state_name in [
    "online_only",
    "cached",
    "downloading",
    "uploading",
    "available_offline",
    "conflict",
    "pending",
    "ignored",
]:
    assert re.search(rf"\b{state_name}\s*=", luau_src), f"init.luau missing item state {state_name!r}"

for mount_state in ["locked", "error", "paused", "offline", "syncing"]:
    assert f'"{mount_state}"' in luau_src, f"init.luau missing mount_status handler {mount_state!r}"

# Verify balanced Luau block openers vs `end` (excluding inline `if ... then ... else ...` expressions).
block_depth = 0
for raw_line in luau_src.splitlines():
    line = re.sub(r"--.*$", "", raw_line).strip()
    if not line:
        continue
    # Skip Luau inline ternary expression (`= if ... then ... else ...` or `if ... then\n ... else ...`).
    if re.match(r"^(local\s+function|function)\b", line):
        block_depth += 1
    elif re.match(r"^if\b.*\bthen$", line) and not re.search(r"\belse\b", line):
        block_depth += 1
    elif re.match(r"^(for|while)\b.*\bdo$", line):
        block_depth += 1
    if re.match(r"^end\b", line):
        block_depth -= 1
    assert block_depth >= 0, f"Unbalanced `end` in init.luau near line: {raw_line}"
assert block_depth == 0, f"Unbalanced Luau block depth in init.luau: {block_depth}"

# --- 4. Validate all 4 Strata Custom Actions against crates/strata-core/src/model/action.rs ---
EXPECTED_ACTIONS = {
    "outpost-make-available-offline": {"max_items": None},
    "outpost-free-up-space": {"max_items": None},
    "outpost-copy-share-link": {"max_items": 1},
    "outpost-resolve-conflicts": {"max_items": None},
}

found_action_dirs = sorted(
    p.name for p in actions_dir.iterdir() if p.is_dir() and not p.name.startswith(".")
)
assert found_action_dirs == sorted(EXPECTED_ACTIONS), (
    f"Expected action dirs {sorted(EXPECTED_ACTIONS)}, got {found_action_dirs}"
)

ALLOWED_ACTION_TOP = {
    "schema_version",
    "id",
    "name",
    "description",
    "icon",
    "enabled",
    "menu",
    "when",
    "run",
}
ALLOWED_WHEN_KEYS = {"kinds", "extensions", "mime_types", "min_items", "max_items"}
ALLOWED_RUN_KEYS = {
    "runtime",
    "entrypoint",
    "program",
    "args",
    "mode",
    "on_error",
    "jobs_panel",
    "working_directory",
    "confirm",
}

for action_id, spec in EXPECTED_ACTIONS.items():
    adir = actions_dir / action_id
    atoml = adir / "action.toml"
    assert atoml.is_file() and not atoml.is_symlink()
    data = tomllib.loads(atoml.read_text(encoding="utf-8"))

    assert not (set(data) - ALLOWED_ACTION_TOP), f"{action_id}: unknown top keys {set(data) - ALLOWED_ACTION_TOP}"
    assert data["schema_version"] == 1
    assert data["id"] == action_id
    assert re.fullmatch(r"[a-z0-9][a-z0-9._-]{0,63}", data["id"])
    assert 1 <= len(data["name"]) <= 64 and data["name"] == data["name"].strip()
    assert not any(ord(c) < 32 for c in data["name"])
    assert 1 <= len(data["description"]) <= 240 and data["description"] == data["description"].strip()
    assert data["icon"] in VERIFIED_LUCIDE_SLUGS, f"{action_id}: unverified Lucide icon slug {data['icon']!r}"
    assert data["enabled"] is True
    assert data["menu"] in {"submenu", "top"}

    when = data["when"]
    assert not (set(when) - ALLOWED_WHEN_KEYS), f"{action_id}: unknown [when] keys {set(when) - ALLOWED_WHEN_KEYS}"
    assert set(when.get("kinds", [])) <= {"file", "folder"}
    assert when.get("min_items", 1) >= 1
    assert when.get("max_items") == spec["max_items"], (
        f"{action_id}: expected max_items={spec['max_items']!r}, got {when.get('max_items')!r}"
    )

    run = data["run"]
    assert not (set(run) - ALLOWED_RUN_KEYS), f"{action_id}: unknown [run] keys {set(run) - ALLOWED_RUN_KEYS}"
    assert run["runtime"] == "bash"
    assert "program" not in run and "args" not in run
    assert run["entrypoint"] == "run.sh"
    assert run["mode"] == "whole-selection"
    assert run["on_error"] in {"continue", "stop"}
    assert run["jobs_panel"] in {"always", "on-error", "never"}
    assert run["working_directory"] in {"parent", "home", "action"}
    assert isinstance(run["confirm"], bool)

    script_path = adir / run["entrypoint"]
    assert script_path.is_file() and not script_path.is_symlink()
    mode = script_path.stat().st_mode
    assert mode & stat.S_IXUSR, f"{script_path} must be executable"
    first_line = script_path.read_text(encoding="utf-8").splitlines()[0]
    assert first_line == "#!/usr/bin/env bash", f"{script_path} must start with bash shebang"

print("Strata manifest.toml, locales/en.json, init.luau, and all 4 action.toml files validated cleanly!")
PY

echo "==> Running adversarial argv/NUL-path execution tests on Strata Custom Action scripts"
python3 - "$repo_root" <<'PY'
import json
import os
import pathlib
import stat
import subprocess
import sys
import tempfile

repo_root = pathlib.Path(sys.argv[1])
actions_dir = repo_root / "drive/linux/strata-actions"

with tempfile.TemporaryDirectory(prefix="strata-actions-test-") as tmp:
    tmp_path = pathlib.Path(tmp)
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    capture_file = tmp_path / "captured.json"
    pwn_marker = tmp_path / "pwned"

    stub = bin_dir / "outpost-drive"
    stub.write_text(
        "#!/usr/bin/env python3\n"
        "import json, os, sys\n"
        "with open(os.environ['OUTPOST_STUB_OUT'], 'w', encoding='utf-8') as f:\n"
        "    json.dump(sys.argv[1:], f)\n",
        encoding="utf-8",
    )
    stub.chmod(0o755)

    base_env = os.environ.copy()
    base_env["PATH"] = f"{bin_dir}:{base_env.get('PATH', '')}"
    base_env["OUTPOST_STUB_OUT"] = str(capture_file)

    tricky_paths = [
        "/home/alice/Outpost Drive/Notes/hello world.md",
        "/home/alice/Outpost Drive/-leading-dash.txt",
        f"/home/alice/Outpost Drive/$(touch {pwn_marker}) 'quoted' \"double\".txt",
        "/home/alice/Outpost Drive/line1\nline2.txt",
    ]
    paths_file = tmp_path / "paths.nul"
    paths_file.write_bytes(b"".join(p.encode("utf-8") + b"\x00" for p in tricky_paths))

    # 1. Make Available Offline (multi-select with adversarial filenames)
    env = base_env.copy()
    env["STRATA_ACTION_PATHS"] = str(paths_file)
    subprocess.check_call(
        [str(actions_dir / "outpost-make-available-offline/run.sh")],
        env=env,
    )
    assert json.loads(capture_file.read_text(encoding="utf-8")) == ["offline", "--", *tricky_paths]
    assert not pwn_marker.exists(), "Shell interpolation executed command substitution!"

    # 2. Free Up Space (multi-select with adversarial filenames)
    capture_file.unlink()
    subprocess.check_call(
        [str(actions_dir / "outpost-free-up-space/run.sh")],
        env=env,
    )
    assert json.loads(capture_file.read_text(encoding="utf-8")) == ["free-up-space", "--", *tricky_paths]

    # 2B. Free Up Space MUST fail closed on empty selection (never run global cache clear!)
    empty_file = tmp_path / "empty.nul"
    empty_file.write_bytes(b"")
    empty_env = base_env.copy()
    empty_env["STRATA_ACTION_PATHS"] = str(empty_file)
    capture_file.unlink()
    res = subprocess.run(
        [str(actions_dir / "outpost-free-up-space/run.sh")],
        env=empty_env,
        capture_output=True,
        text=True,
    )
    assert res.returncode != 0
    assert not capture_file.exists(), "Empty selection must NEVER invoke outpost-drive free-up-space"

    # 3. Copy Share Link (single item passes; multi-select fails closed)
    single_file = tmp_path / "single.nul"
    single_file.write_bytes(tricky_paths[2].encode("utf-8") + b"\x00")
    single_env = base_env.copy()
    single_env["STRATA_ACTION_PATHS"] = str(single_file)
    subprocess.check_call(
        [str(actions_dir / "outpost-copy-share-link/run.sh")],
        env=single_env,
    )
    assert json.loads(capture_file.read_text(encoding="utf-8")) == [
        "share",
        "create",
        "--copy",
        "--",
        tricky_paths[2],
    ]
    assert not pwn_marker.exists()

    capture_file.unlink()
    multi_share_res = subprocess.run(
        [str(actions_dir / "outpost-copy-share-link/run.sh")],
        env=env,
        capture_output=True,
        text=True,
    )
    assert multi_share_res.returncode != 0
    assert not capture_file.exists(), "Copy Share Link must reject multi-select"

    # 4. Resolve Conflict…
    subprocess.check_call(
        [str(actions_dir / "outpost-resolve-conflicts/run.sh")],
        env=env,
    )
    assert json.loads(capture_file.read_text(encoding="utf-8")) == [
        "open-ui",
        "--tab",
        "conflicts",
    ]

print("All 4 Strata Custom Action scripts passed adversarial argv & NUL-path tests!")
PY

echo "==> Running outpost-drive-fuse Strata unit tests (cmdline + status)"
cargo test \
    --locked \
    --manifest-path "$repo_root/drive/Cargo.toml" \
    --package outpost-drive-fuse \
    --lib \
    -- cmdline status

if [[ -c /dev/fuse ]]; then
    echo "==> Running live /dev/fuse Strata integration test (virtual status + bwrap/prlimit guard)"
    cargo test \
        --locked \
        --manifest-path "$repo_root/drive/Cargo.toml" \
        --package outpost-drive-fuse \
        --test strata_fuse
else
    echo "==> /dev/fuse unavailable; skipping live strata_fuse test (verified in 02-fuse.sh)"
fi

echo "==> Strata file-manager integration checks passed!"

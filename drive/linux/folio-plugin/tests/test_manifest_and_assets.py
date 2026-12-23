"""Contract tests for Folio ("folio": 1) manifest, SVG icons, i18n, and permissions."""

from __future__ import annotations

import json
import os
import stat
import xml.etree.ElementTree as ET
from pathlib import Path

from conftest import PLUGIN_DIR

SVG_NS = "{http://www.w3.org/2000/svg}"


def test_manifest_schema_matches_folio_v1_and_excludes_sidebar_section() -> None:
    manifest_path = PLUGIN_DIR / "manifest.json"
    assert manifest_path.is_file(), "manifest.json must exist"
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))

    assert manifest["folio"] == 1
    assert isinstance(manifest.get("requires"), list)
    assert "outpost-drive" in manifest["requires"]

    # Spec #1277 / ADR-0039 explicitly excludes a Conflicts & Pending Changes sidebar section.
    assert "section" not in manifest
    assert "view" not in manifest

    poll = manifest["poll"]
    assert isinstance(poll["command"], list) and len(poll["command"]) >= 1
    assert poll["command"][0] == "./poll"
    assert 5 <= poll.get("every", 15) <= 86400

    details = manifest["details"]
    assert details["command"] == ["./details"]
    assert details["under"] == ["~/Outpost Drive/"]

    actions_by_id = {entry["id"]: entry for entry in manifest["actions"]}
    assert set(actions_by_id.keys()) == {
        "make-available-offline",
        "free-up-space",
        "copy-share-link",
        "resolve-conflicts",
    }

    assert actions_by_id["make-available-offline"]["label"] == "Make Available Offline"
    assert actions_by_id["make-available-offline"]["menu"] == "main"
    assert actions_by_id["make-available-offline"]["under"] == ["~/Outpost Drive/"]
    assert not actions_by_id["make-available-offline"].get("single", False)

    assert actions_by_id["free-up-space"]["label"] == "Free Up Space"
    assert actions_by_id["free-up-space"]["menu"] == "main"
    assert actions_by_id["free-up-space"]["under"] == ["~/Outpost Drive/"]
    assert not actions_by_id["free-up-space"].get("single", False)

    assert actions_by_id["resolve-conflicts"]["label"] == "Resolve conflicts"
    assert actions_by_id["resolve-conflicts"]["menu"] == "main"
    assert actions_by_id["resolve-conflicts"]["under"] == ["~/Outpost Drive/"]

    assert actions_by_id["copy-share-link"]["label"] == "Copy Share Link"
    assert actions_by_id["copy-share-link"]["menu"] == "share"
    assert actions_by_id["copy-share-link"]["under"] == ["~/Outpost Drive/"]
    assert actions_by_id["copy-share-link"]["single"] is True


def test_permissions_and_trusted_paths_match_folio_security_rules() -> None:
    manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))

    # Collect every relative plugin command referenced by manifest.json.
    referenced_scripts: set[Path] = set()
    for cmd in (
        manifest["poll"]["command"],
        manifest["details"]["command"],
        *[a["command"] for a in manifest["actions"]],
    ):
        prog = cmd[0]
        if "/" in prog:
            target = (PLUGIN_DIR / prog).resolve()
            assert target.is_relative_to(PLUGIN_DIR.resolve()), f"{prog} escapes plugin dir"
            assert target.is_file(), f"missing script {prog}"
            referenced_scripts.add(target)

    assert referenced_scripts, "expected at least one executable plugin script"
    for script in referenced_scripts:
        mode = stat.S_IMODE(script.stat().st_mode)
        assert mode == 0o755, f"{script.name} must be 0755, got {oct(mode)}"

    # Folio's trustedUnder() rejects any plugin folder/file writable by group or others.
    root_mode = stat.S_IMODE(PLUGIN_DIR.stat().st_mode)
    assert (root_mode & 0o022) == 0, f"plugin dir must not be group/world writable: {oct(root_mode)}"

    for dirpath, dirnames, filenames in os.walk(PLUGIN_DIR):
        dirnames[:] = [d for d in dirnames if d != "__pycache__"]
        for name in dirnames + filenames:
            p = Path(dirpath) / name
            assert not p.is_symlink(), f"plugin must not contain symlinks: {p}"
            mode = stat.S_IMODE(p.stat().st_mode)
            assert (mode & 0o022) == 0, f"{p} must not be group/world writable: {oct(mode)}"


def test_svg_icons_are_valid_monochrome_24x24_with_stroke_1_6() -> None:
    normal_svg = PLUGIN_DIR / "outpost-drive.svg"
    conflict_svg = PLUGIN_DIR / "outpost-drive-conflict.svg"

    for svg_path in (normal_svg, conflict_svg):
        assert svg_path.is_file(), f"missing SVG icon {svg_path.name}"
        raw = svg_path.read_text(encoding="utf-8")
        root = ET.fromstring(raw)
        assert root.tag == f"{SVG_NS}svg"
        assert root.attrib.get("viewBox") == "0 0 24 24"
        assert root.attrib.get("stroke-width") == "1.6"
        assert root.attrib.get("stroke") == "currentColor"
        assert root.attrib.get("fill") == "none"

    # The conflict icon must be visually distinct and include a warning-triangle badge.
    assert normal_svg.read_text(encoding="utf-8") != conflict_svg.read_text(encoding="utf-8")
    conflict_root = ET.fromstring(conflict_svg.read_text(encoding="utf-8"))
    badge_elems = [
        el for el in conflict_root.iter() if el.attrib.get("id") == "warning-triangle-badge"
    ]
    assert len(badge_elems) == 1, "conflict icon must contain a warning-triangle-badge group"


def test_i18n_en_catalog_covers_manifest_labels_and_busy_strings() -> None:
    en_path = PLUGIN_DIR / "i18n" / "en.json"
    assert en_path.is_file(), "i18n/en.json must exist"
    catalog = json.loads(en_path.read_text(encoding="utf-8"))
    assert isinstance(catalog, dict)
    for k, v in catalog.items():
        assert isinstance(k, str) and k == v

    manifest = json.loads((PLUGIN_DIR / "manifest.json").read_text(encoding="utf-8"))
    for action in manifest["actions"]:
        assert action["label"] in catalog, f"missing i18n key for label {action['label']!r}"
        if "busy" in action:
            assert action["busy"] in catalog, f"missing i18n key for busy {action['busy']!r}"
    assert "Outpost Drive" in catalog


def test_plugin_scripts_contain_no_shell_interpolation_primitives() -> None:
    forbidden = ("shell=True", "os.system(", "os.popen(", "eval(", "exec(")
    for name in ("poll", "action", "details", "ipc_client.py"):
        src = (PLUGIN_DIR / name).read_text(encoding="utf-8")
        for token in forbidden:
            assert token not in src, f"{name} must never use {token}"


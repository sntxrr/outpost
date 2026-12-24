#!/usr/bin/env python3
"""Capability-aware test planner for Outpost Drive two-edge compatibility CI.

Reads a live GET /api/v1/meta payload and drive/tests/compat/capabilities-manifest.json,
verifies every baseline Wave 1 Drive capability is present (failing loudly on any
missing baseline capability so regressions can never hide behind skips), and cleanly
skips only non-baseline tests that require capabilities newer than the target server.

When a test binary has both a whole-file entry (`test_name` omitted) and one or more
separately declared named test entries (`test_name` set), the whole-file entry records
those names in `exclude_tests` so:
  - skipped named tests never run as part of the whole-file binary against an older server, and
  - enabled named tests are not executed twice.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
from typing import Any


def fail(msg: str) -> None:
    print(f"filter-tests: {msg}", file=sys.stderr)
    sys.exit(1)


def load_json(path: str, label: str) -> dict[str, Any]:
    try:
        if path == "-":
            data = json.load(sys.stdin)
        else:
            with open(path, "r", encoding="utf-8") as fh:
                data = json.load(fh)
    except OSError as exc:
        fail(f"failed to read {label} ({path}): {exc}")
    except json.JSONDecodeError as exc:
        fail(f"invalid JSON in {label} ({path}): {exc}")
    if not isinstance(data, dict):
        fail(f"{label} must be a JSON object")
    return data


def validate_meta(meta: dict[str, Any]) -> tuple[int, list[str]]:
    proto = meta.get("drive_protocol_revision")
    if isinstance(proto, bool) or not isinstance(proto, int) or proto < 1:
        fail(
            f"target server /api/v1/meta drive_protocol_revision must be an integer >= 1 (got {proto!r})"
        )

    caps_raw = meta.get("capabilities")
    if not isinstance(caps_raw, list) or not all(isinstance(c, str) for c in caps_raw):
        fail("target server /api/v1/meta capabilities must be an array of strings")

    return proto, sorted(set(caps_raw))


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Plan Outpost Drive live-TLS integration suites from /api/v1/meta capabilities."
    )
    parser.add_argument("--meta", required=True, help="Path to /api/v1/meta JSON file (or '-' for stdin)")
    parser.add_argument("--manifest", required=True, help="Path to capabilities-manifest.json")
    parser.add_argument(
        "--drive-dir",
        default="",
        help="Optional drive/ workspace directory to verify test source files exist",
    )
    parser.add_argument(
        "--allow-missing-files",
        action="store_true",
        help="Skip non-baseline manifest entries whose test source file does not exist in --drive-dir",
    )
    parser.add_argument(
        "--forbid-skips",
        action="store_true",
        help="Fail loudly on any capability skip (used on server and current edges where candidate server must satisfy every suite)",
    )
    args = parser.parse_args()

    meta = load_json(args.meta, "/api/v1/meta")
    manifest = load_json(args.manifest, "capabilities manifest")

    drive_proto, server_caps_list = validate_meta(meta)
    server_caps = set(server_caps_list)

    baseline_caps_raw = manifest.get("baseline_capabilities")
    if (
        not isinstance(baseline_caps_raw, list)
        or not baseline_caps_raw
        or not all(isinstance(c, str) and c for c in baseline_caps_raw)
    ):
        fail("manifest baseline_capabilities must be a non-empty array of strings")
    baseline_caps = set(baseline_caps_raw)

    missing_baseline_global = sorted(c for c in baseline_caps if c not in server_caps)
    if missing_baseline_global:
        fail(
            "target server is missing required baseline Drive capability/capabilities: "
            + ", ".join(missing_baseline_global)
            + f" (advertised: {', '.join(server_caps_list) or 'none'})"
        )

    suites = manifest.get("suites")
    if not isinstance(suites, list) or not suites:
        fail("manifest suites must be a non-empty array")

    # Validate structure up front and collect separately declared test names per
    # (package, test) binary so whole-file runs exclude them cleanly.
    validated_entries: list[dict[str, Any]] = []
    named_tests_by_target: dict[tuple[str, str], list[str]] = {}

    for idx, entry in enumerate(suites):
        if not isinstance(entry, dict):
            fail(f"manifest suites[{idx}] must be an object")

        package = entry.get("package")
        test_target = entry.get("test")
        test_name = entry.get("test_name")
        is_baseline = entry.get("baseline")
        required = entry.get("required_capabilities")
        needs_fakes3 = bool(entry.get("needs_fakes3", False))
        description = entry.get("description", "")

        if not isinstance(package, str) or not package:
            fail(f"manifest suites[{idx}].package must be a non-empty string")
        if not isinstance(test_target, str) or not test_target:
            fail(f"manifest suites[{idx}].test must be a non-empty string")
        if test_name is not None and (not isinstance(test_name, str) or not test_name):
            fail(f"manifest suites[{idx}].test_name must be a non-empty string when set")
        if not isinstance(is_baseline, bool):
            fail(f"manifest suites[{idx}].baseline must be a boolean")
        if not isinstance(required, list) or not all(isinstance(c, str) and c for c in required):
            fail(f"manifest suites[{idx}].required_capabilities must be an array of strings")

        validated_entries.append(
            {
                "package": package,
                "test": test_target,
                "test_name": test_name,
                "baseline": is_baseline,
                "required_capabilities": required,
                "needs_fakes3": needs_fakes3,
                "description": description,
            }
        )
        if test_name is not None:
            named_tests_by_target.setdefault((package, test_target), []).append(test_name)

    run_list: list[dict[str, Any]] = []
    skip_list: list[dict[str, Any]] = []

    for entry in validated_entries:
        package = entry["package"]
        test_target = entry["test"]
        test_name = entry["test_name"]
        is_baseline = entry["baseline"]
        required = entry["required_capabilities"]
        needs_fakes3 = entry["needs_fakes3"]
        description = entry["description"]

        label = f"{package}::{test_target}"
        if test_name:
            label = f"{label}::{test_name}"

        if args.drive_dir:
            test_file = os.path.join(args.drive_dir, "crates", package, "tests", f"{test_target}.rs")
            if not os.path.isfile(test_file):
                if args.allow_missing_files and not is_baseline:
                    skip_list.append(
                        {
                            "package": package,
                            "test": test_target,
                            "test_name": test_name,
                            "missing_capabilities": [],
                            "reason": f"non-baseline test file {test_target}.rs not present in checked-out drive tag",
                        }
                    )
                    continue
                fail(f"declared test file not found for {label}: {test_file}")

        missing = sorted(c for c in required if c not in server_caps)
        if missing:
            missing_baseline = sorted(c for c in missing if c in baseline_caps)
            if is_baseline or missing_baseline or args.forbid_skips:
                fail(
                    f"suite {label} cannot be skipped; missing capability/capabilities: "
                    + ", ".join(missing)
                )
            skip_list.append(
                {
                    "package": package,
                    "test": test_target,
                    "test_name": test_name,
                    "missing_capabilities": missing,
                    "reason": "target server lacks newer capability/capabilities: " + ", ".join(missing),
                }
            )
        else:
            exclude_tests: list[str] = []
            if test_name is None:
                exclude_tests = sorted(set(named_tests_by_target.get((package, test_target), [])))
            run_list.append(
                {
                    "package": package,
                    "test": test_target,
                    "test_name": test_name,
                    "exclude_tests": exclude_tests,
                    "baseline": is_baseline,
                    "needs_fakes3": needs_fakes3,
                    "required_capabilities": sorted(set(required)),
                    "description": description,
                }
            )

    if not run_list:
        fail("zero suites scheduled to run after capability filtering; refusing vacuous pass")

    result = {
        "server_version": meta.get("server_version", ""),
        "drive_protocol_revision": drive_proto,
        "min_drive_protocol_revision": meta.get("min_drive_protocol_revision", 0),
        "warn_drive_protocol_revision": meta.get("warn_drive_protocol_revision", 0),
        "server_capabilities": server_caps_list,
        "run": run_list,
        "skip": skip_list,
    }
    json.dump(result, sys.stdout, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    main()

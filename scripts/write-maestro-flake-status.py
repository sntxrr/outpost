#!/usr/bin/env python3
"""Generate shard status.json and copy maestro-junit.xml for scripts/report-flakes."""

import argparse
import json
import os
import shutil


def build_failure_reason(platform: str, build_outcome: str, status: str, test_outcome: str) -> str:
    label = "Android" if platform == "android" else "iOS"
    artifact = "APK" if platform == "android" else "Simulator app"
    if build_outcome == "failure":
        return f"{label} {artifact} build failed before Maestro ran"
    if status == "cancelled":
        return f"{label} Maestro job was cancelled or hit timeout"
    if test_outcome == "skipped" and status != "success":
        return f"Setup failed before {label} Maestro tests ran"
    return ""


def extract_failure_excerpt(lines: list[str], *, include_error_context: bool) -> str:
    """Return the tail of a log, prepending earlier `error:` lines if they fell outside the tail."""
    tail_count = 120
    tail_start = max(0, len(lines) - tail_count)
    tail_lines = lines[tail_start:]

    if not include_error_context or tail_start == 0:
        return "".join(tail_lines)

    earlier = lines[:tail_start]
    selected_indices: set[int] = set()
    for idx, line in enumerate(earlier):
        if "error:" in line.lower():
            for ctx in range(max(0, idx - 1), min(len(earlier), idx + 3)):
                selected_indices.add(ctx)

    if not selected_indices:
        return "".join(tail_lines)

    error_excerpt = [earlier[idx] for idx in sorted(selected_indices)][:40]
    return "".join(error_excerpt) + "...\n" + "".join(tail_lines)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Write Maestro flake shard status.json and copy JUnit XML."
    )
    parser.add_argument("--artifacts-dir", required=True)
    parser.add_argument("--flake-dir", required=True)
    parser.add_argument("--suite", required=True)
    parser.add_argument("--platform", required=True, choices=("android", "ios"))
    parser.add_argument("--job-status", default="")
    parser.add_argument("--build-outcome", default="")
    parser.add_argument("--test-outcome", default="")
    parser.add_argument("--build-log", default="")
    args = parser.parse_args()

    os.makedirs(args.flake_dir, exist_ok=True)
    junit_src = os.path.join(args.artifacts_dir, "maestro-junit.xml")
    if os.path.isfile(junit_src):
        shutil.copy2(junit_src, os.path.join(args.flake_dir, "maestro-junit.xml"))

    job_status = args.job_status.strip()
    build_outcome = args.build_outcome.strip()
    test_outcome = args.test_outcome.strip()

    if test_outcome in ("success", "failure", "cancelled"):
        status = test_outcome
    elif job_status in ("failure", "cancelled"):
        status = job_status
    else:
        status = test_outcome or job_status or "failure"

    reason = build_failure_reason(args.platform, build_outcome, status, test_outcome)

    payload: dict[str, object] = {
        "suite": args.suite,
        "platform": args.platform,
        "status": status,
        "report": "maestro-junit.xml",
        "kind": "maestro",
    }
    if reason:
        payload["reason"] = reason

    if status != "success":
        if build_outcome == "failure":
            log_candidates = [args.build_log] if args.build_log else []
        else:
            log_candidates = ["e2e-runner.log", "outpost-server.log"]
            if args.build_log and build_outcome != "success":
                log_candidates.append(args.build_log)
        for log_name in log_candidates:
            log_path = os.path.join(args.artifacts_dir, log_name)
            if os.path.isfile(log_path):
                with open(log_path, "r", encoding="utf-8", errors="replace") as lfh:
                    lines = lfh.readlines()
                if lines:
                    payload["output"] = extract_failure_excerpt(
                        lines,
                        include_error_context=(build_outcome == "failure"),
                    )
                    break

    with open(os.path.join(args.flake_dir, "status.json"), "w", encoding="utf-8") as fh:
        json.dump(payload, fh, indent=2)
        fh.write("\n")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

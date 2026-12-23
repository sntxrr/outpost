#!/usr/bin/env bash
set -euo pipefail

if ! command -v outpost-drive >/dev/null 2>&1; then
    printf 'outpost-drive was not found on PATH.\n' >&2
    exit 1
fi

exec outpost-drive open-ui --tab conflicts

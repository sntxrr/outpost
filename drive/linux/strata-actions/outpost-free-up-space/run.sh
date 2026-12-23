#!/usr/bin/env bash
set -euo pipefail

if ! command -v outpost-drive >/dev/null 2>&1; then
    printf 'outpost-drive was not found on PATH.\n' >&2
    exit 1
fi

paths=()
if [[ -n ${STRATA_ACTION_PATHS:-} ]]; then
    if [[ ! -r $STRATA_ACTION_PATHS ]]; then
        printf 'Cannot read STRATA_ACTION_PATHS: %s\n' "$STRATA_ACTION_PATHS" >&2
        exit 1
    fi
    while IFS= read -r -d '' path; do
        [[ -n $path ]] && paths+=("$path")
    done < "$STRATA_ACTION_PATHS"
else
    paths=("$@")
fi

if ((${#paths[@]} == 0)); then
    printf 'Select at least one Outpost Drive item.\n' >&2
    exit 1
fi

exec outpost-drive free-up-space -- "${paths[@]}"

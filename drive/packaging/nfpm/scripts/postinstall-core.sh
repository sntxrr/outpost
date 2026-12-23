#!/bin/sh
# Best-effort desktop cache refresh on outpost-drive install/upgrade.
# Never fails on headless hosts without GTK or desktop-file-utils installed.
set -eu

if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
fi

if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
fi

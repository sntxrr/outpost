#pragma once

#include "outpost_drive_dolphin_ipc_export.h"

#include <QIcon>
#include <QString>
#include <QStringList>

namespace OutpostDrive {

enum class PathSyncState {
    OnlineOnly,
    Downloading,
    Uploading,
    PendingChanges,
    AvailableOffline,
    Cached,
    Conflict,
    Error,
    Ignored,
    OutsideMount,
    Unknown,
};

/// Parses a wire `sync_state` string from `outpost-drive-ipc` v1 into PathSyncState.
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT PathSyncState parsePathSyncState(const QString &wireState);

/// Maps PathSyncState to its canonical `hicolor` emblem icon name from #1298.
/// Returns an empty QString for `Cached`, `Ignored`, `OutsideMount`, and `Unknown`
/// (no badge).
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QString emblemNameForState(PathSyncState state);

/// Returns the overlay icon list for KOverlayIconPlugin::getOverlays().
/// Empty for `Cached`, `Ignored`, `OutsideMount`, and `Unknown`.
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QStringList overlaysForState(PathSyncState state);

/// Resolves a theme-aware icon for the given state via QIcon::fromTheme().
/// Returns a null QIcon when the state carries no overlay.
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QIcon emblemIconForState(PathSyncState state);

/// Normalizes a filesystem path by cleaning redundant separators and stripping
/// trailing slashes (preserving root "/").
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QString normalizeLocalPath(const QString &path);

/// Returns true iff `localPath` equals `mountRoot` or is strictly inside `mountRoot`
/// on a path-component boundary (never matching sibling prefixes like
/// "/home/alice/Outpost Drive Extra" against "/home/alice/Outpost Drive").
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT bool isPathUnderMountRoot(const QString &localPath,
                                                           const QString &mountRoot);

/// Resolves the Outpost Drive IPC Unix socket path from explicit env values:
/// 1. `outpostSocketOverride` (`$OUTPOST_DRIVE_SOCKET`), if non-empty (must be absolute).
/// 2. `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock`, if non-empty and absolute.
/// Fails closed (returns empty QString) when unset or non-absolute.
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QString resolveSocketPathFromEnv(
    const QString &outpostSocketOverride,
    const QString &xdgRuntimeDir);

/// Convenience wrapper reading process environment variables
/// (`OUTPOST_DRIVE_SOCKET` and `XDG_RUNTIME_DIR`).
OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT QString resolveDefaultSocketPath();

} // namespace OutpostDrive

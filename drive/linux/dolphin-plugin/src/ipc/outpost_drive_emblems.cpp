#include "outpost_drive_emblems.h"

#include <QDir>

namespace OutpostDrive {

PathSyncState parsePathSyncState(const QString &wireState)
{
    if (wireState == QLatin1String("online_only")) {
        return PathSyncState::OnlineOnly;
    }
    if (wireState == QLatin1String("downloading")) {
        return PathSyncState::Downloading;
    }
    if (wireState == QLatin1String("uploading")) {
        return PathSyncState::Uploading;
    }
    if (wireState == QLatin1String("pending_changes")) {
        return PathSyncState::PendingChanges;
    }
    if (wireState == QLatin1String("available_offline")) {
        return PathSyncState::AvailableOffline;
    }
    if (wireState == QLatin1String("cached")) {
        return PathSyncState::Cached;
    }
    if (wireState == QLatin1String("conflict")) {
        return PathSyncState::Conflict;
    }
    if (wireState == QLatin1String("error")) {
        return PathSyncState::Error;
    }
    if (wireState == QLatin1String("ignored")) {
        return PathSyncState::Ignored;
    }
    if (wireState == QLatin1String("outside_mount")) {
        return PathSyncState::OutsideMount;
    }
    return PathSyncState::Unknown;
}

QString emblemNameForState(PathSyncState state)
{
    switch (state) {
    case PathSyncState::OnlineOnly:
        return QStringLiteral("emblem-outpost-online-only");
    case PathSyncState::Downloading:
        return QStringLiteral("emblem-outpost-downloading");
    case PathSyncState::Uploading:
    case PathSyncState::PendingChanges:
        return QStringLiteral("emblem-outpost-uploading");
    case PathSyncState::AvailableOffline:
        return QStringLiteral("emblem-outpost-available-offline");
    case PathSyncState::Conflict:
    case PathSyncState::Error:
        return QStringLiteral("emblem-outpost-conflict");
    case PathSyncState::Cached:
    case PathSyncState::Ignored:
    case PathSyncState::OutsideMount:
    case PathSyncState::Unknown:
        return {};
    }
    return {};
}

QStringList overlaysForState(PathSyncState state)
{
    const QString name = emblemNameForState(state);
    if (name.isEmpty()) {
        return {};
    }
    return {name};
}

QIcon emblemIconForState(PathSyncState state)
{
    const QString name = emblemNameForState(state);
    if (name.isEmpty()) {
        return {};
    }
    return QIcon::fromTheme(name);
}

QString normalizeLocalPath(const QString &path)
{
    if (path.isEmpty()) {
        return {};
    }
    QString cleaned = QDir::cleanPath(path);
    while (cleaned.size() > 1 && cleaned.endsWith(QLatin1Char('/'))) {
        cleaned.chop(1);
    }
    return cleaned;
}

bool isPathUnderMountRoot(const QString &localPath, const QString &mountRoot)
{
    const QString normPath = normalizeLocalPath(localPath);
    const QString normRoot = normalizeLocalPath(mountRoot);
    if (normPath.isEmpty() || normRoot.isEmpty()) {
        return false;
    }
    if (normRoot == QLatin1String("/")) {
        return normPath.startsWith(QLatin1Char('/'));
    }
    if (normPath == normRoot) {
        return true;
    }
    return normPath.size() > normRoot.size()
        && normPath.startsWith(normRoot)
        && normPath.at(normRoot.size()) == QLatin1Char('/');
}

QString resolveSocketPathFromEnv(const QString &outpostSocketOverride, const QString &xdgRuntimeDir)
{
    if (!outpostSocketOverride.isEmpty()) {
        if (!QDir::isAbsolutePath(outpostSocketOverride)) {
            return {};
        }
        return normalizeLocalPath(outpostSocketOverride);
    }
    if (xdgRuntimeDir.isEmpty() || !QDir::isAbsolutePath(xdgRuntimeDir)) {
        return {};
    }
    const QString base = normalizeLocalPath(xdgRuntimeDir);
    if (base == QLatin1String("/")) {
        return QStringLiteral("/outpost-drive/ipc.sock");
    }
    return base + QStringLiteral("/outpost-drive/ipc.sock");
}

QString resolveDefaultSocketPath()
{
    return resolveSocketPathFromEnv(
        qEnvironmentVariable("OUTPOST_DRIVE_SOCKET"),
        qEnvironmentVariable("XDG_RUNTIME_DIR"));
}

} // namespace OutpostDrive

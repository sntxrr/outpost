#include "outpost_overlay_plugin.h"

#include "outpost_drive_emblems.h"

namespace OutpostDrive {

OutpostOverlayPlugin::OutpostOverlayPlugin(QObject *parent)
    : KOverlayIconPlugin(parent)
    , m_ipc(OutpostDriveIpcClient::sharedInstance())
{
    wireIpcClient();
}

OutpostOverlayPlugin::OutpostOverlayPlugin(OutpostDriveIpcClient *ipcClient, QObject *parent)
    : KOverlayIconPlugin(parent)
    , m_ipc(ipcClient)
{
    wireIpcClient();
}

OutpostOverlayPlugin::~OutpostOverlayPlugin() = default;

void OutpostOverlayPlugin::wireIpcClient()
{
    if (!m_ipc) {
        return;
    }
    connect(m_ipc, &OutpostDriveIpcClient::mountRootsChanged, this, &OutpostOverlayPlugin::onMountRootsChanged);
    connect(m_ipc, &OutpostDriveIpcClient::pathStatusChanged, this, &OutpostOverlayPlugin::onPathStatusChanged);
}

QStringList OutpostOverlayPlugin::getOverlays(const QUrl &item)
{
    if (!item.isLocalFile() || !m_ipc) {
        return {};
    }

    const QString localPath = normalizeLocalPath(item.toLocalFile());
    if (localPath.isEmpty()) {
        return {};
    }

    if (m_ipc->mountRoots().isEmpty()) {
        if (m_deferredPreMountPaths.size() < kMaxDeferredPreMountPaths) {
            m_deferredPreMountPaths.insert(localPath);
        }
        return {};
    }

    if (!m_ipc->isPathInMount(localPath)) {
        return {};
    }

    if (const auto cached = m_ipc->cachedStatus(localPath)) {
        const QStringList overlays = overlaysForState(cached->syncState);
        if (overlays.isEmpty()) {
            m_lastReportedOverlays.remove(localPath);
        } else {
            if (m_lastReportedOverlays.size() >= OutpostDriveIpcClient::kMaxCachedPaths) {
                m_lastReportedOverlays.clear();
            }
            m_lastReportedOverlays.insert(localPath, overlays);
        }
        return overlays;
    }

    m_ipc->requestStatus(localPath);
    return {};
}

void OutpostOverlayPlugin::onMountRootsChanged(const QStringList &roots)
{
    if (!m_ipc || roots.isEmpty() || m_deferredPreMountPaths.isEmpty()) {
        return;
    }

    QStringList matching;
    matching.reserve(m_deferredPreMountPaths.size());
    for (const QString &p : std::as_const(m_deferredPreMountPaths)) {
        if (m_ipc->isPathInMount(p)) {
            matching.append(p);
        }
    }
    m_deferredPreMountPaths.clear();

    if (!matching.isEmpty()) {
        m_ipc->requestStatuses(matching);
    }
}

void OutpostOverlayPlugin::onPathStatusChanged(const QString &localPath, const PathStatus &status)
{
    const QString normPath = normalizeLocalPath(localPath);
    if (normPath.isEmpty()) {
        return;
    }

    const QStringList nextOverlays = overlaysForState(status.syncState);
    const auto prevIt = m_lastReportedOverlays.constFind(normPath);
    const QStringList prevOverlays = (prevIt != m_lastReportedOverlays.constEnd())
        ? prevIt.value()
        : QStringList{};

    if (nextOverlays == prevOverlays) {
        return;
    }

    if (nextOverlays.isEmpty()) {
        m_lastReportedOverlays.remove(normPath);
    } else {
        if (m_lastReportedOverlays.size() >= OutpostDriveIpcClient::kMaxCachedPaths) {
            m_lastReportedOverlays.clear();
        }
        m_lastReportedOverlays.insert(normPath, nextOverlays);
    }

    Q_EMIT overlaysChanged(QUrl::fromLocalFile(normPath), nextOverlays);
}

} // namespace OutpostDrive

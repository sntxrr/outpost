#pragma once

#include "outpost_drive_ipc_client.h"

#include <KOverlayIconPlugin>

#include <QHash>
#include <QPointer>
#include <QSet>
#include <QStringList>
#include <QUrl>

namespace OutpostDrive {

/// Non-blocking KOverlayIconPlugin for KDE Dolphin (`kf6/overlayicon`).
///
/// Serves overlay emblem names directly from the shared OutpostDriveIpcClient
/// cache, ignores non-Outpost paths immediately with zero IPC traffic, and emits
/// KOverlayIconPlugin::overlaysChanged() asynchronously on batch responses and
/// live IPC push events.
class OutpostOverlayPlugin : public KOverlayIconPlugin
{
    Q_OBJECT

public:
    static constexpr qsizetype kMaxDeferredPreMountPaths = 512;

    explicit OutpostOverlayPlugin(QObject *parent = nullptr);
    explicit OutpostOverlayPlugin(OutpostDriveIpcClient *ipcClient, QObject *parent = nullptr);
    ~OutpostOverlayPlugin() override;

    QStringList getOverlays(const QUrl &item) override;

private Q_SLOTS:
    void onMountRootsChanged(const QStringList &roots);
    void onPathStatusChanged(const QString &localPath, const OutpostDrive::PathStatus &status);

private:
    void wireIpcClient();

    QPointer<OutpostDriveIpcClient> m_ipc;
    QHash<QString, QStringList> m_lastReportedOverlays;
    QSet<QString> m_deferredPreMountPaths;
};

} // namespace OutpostDrive

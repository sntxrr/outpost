#pragma once

#include "outpost_drive_ipc_client.h"

#include <KAbstractFileItemActionPlugin>

#include <QPointer>
#include <QString>
#include <QStringList>
#include <QVariantList>

#include <functional>

namespace OutpostDrive {

/// Non-blocking KAbstractFileItemActionPlugin for KDE Dolphin (`kf6/kfileitemaction`).
///
/// Computes state-aware multi-select Outpost Drive context menu actions strictly
/// from the shared OutpostDriveIpcClient cache (zero blocking IPC on Dolphin's UI
/// thread), ignores non-Outpost paths instantly, and dispatches actions safely.
class OutpostFileItemActionPlugin : public KAbstractFileItemActionPlugin
{
    Q_OBJECT

public:
    using ProcessLauncher = std::function<bool(const QString &program, const QStringList &arguments)>;

    /// Production constructor invoked by KPluginFactory (`K_PLUGIN_CLASS_WITH_JSON`).
    OutpostFileItemActionPlugin(QObject *parent, const QVariantList &args);

    /// Injectable constructor for deterministic unit tests.
    OutpostFileItemActionPlugin(OutpostDriveIpcClient *ipcClient,
                                ProcessLauncher launcher = {},
                                QObject *parent = nullptr);

    ~OutpostFileItemActionPlugin() override;

    QList<QAction *> actions(const KFileItemListProperties &fileItemInfos,
                             QWidget *parentWidget) override;

private:
    static bool defaultProcessLauncher(const QString &program, const QStringList &arguments);

    QPointer<OutpostDriveIpcClient> m_ipc;
    ProcessLauncher m_launcher;
};

} // namespace OutpostDrive

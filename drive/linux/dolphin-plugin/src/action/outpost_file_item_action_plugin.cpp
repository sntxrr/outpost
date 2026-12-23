#include "outpost_file_item_action_plugin.h"

#include "outpost_drive_emblems.h"

#include <KFileItemListProperties>

#include <QAction>
#include <QIcon>
#include <QProcess>
#include <QSet>
#include <QWidget>

namespace OutpostDrive {

OutpostFileItemActionPlugin::OutpostFileItemActionPlugin(QObject *parent, const QVariantList &)
    : KAbstractFileItemActionPlugin(parent)
    , m_ipc(OutpostDriveIpcClient::sharedInstance())
    , m_launcher(&OutpostFileItemActionPlugin::defaultProcessLauncher)
{
}

OutpostFileItemActionPlugin::OutpostFileItemActionPlugin(OutpostDriveIpcClient *ipcClient,
                                                         ProcessLauncher launcher,
                                                         QObject *parent)
    : KAbstractFileItemActionPlugin(parent)
    , m_ipc(ipcClient)
    , m_launcher(launcher ? std::move(launcher) : &OutpostFileItemActionPlugin::defaultProcessLauncher)
{
}

OutpostFileItemActionPlugin::~OutpostFileItemActionPlugin() = default;

bool OutpostFileItemActionPlugin::defaultProcessLauncher(const QString &program,
                                                         const QStringList &arguments)
{
    return QProcess::startDetached(program, arguments);
}

QList<QAction *> OutpostFileItemActionPlugin::actions(const KFileItemListProperties &fileItemInfos,
                                                      QWidget *parentWidget)
{
    if (!m_ipc || !fileItemInfos.isLocal()) {
        return {};
    }

    const QList<QUrl> urls = fileItemInfos.urlList();
    if (urls.isEmpty()) {
        return {};
    }

    const QStringList roots = m_ipc->mountRoots();
    if (roots.isEmpty()) {
        return {};
    }

    QStringList inMountPaths;
    QSet<QString> seenPaths;
    inMountPaths.reserve(urls.size());
    for (const QUrl &url : urls) {
        if (!url.isLocalFile()) {
            continue;
        }
        const QString normPath = normalizeLocalPath(url.toLocalFile());
        if (normPath.isEmpty() || seenPaths.contains(normPath)) {
            continue;
        }
        if (!m_ipc->isPathInMount(normPath) || roots.contains(normPath)) {
            continue;
        }
        seenPaths.insert(normPath);
        inMountPaths.append(normPath);
    }

    if (inMountPaths.isEmpty()) {
        return {};
    }

    QStringList missingPaths;
    QStringList eligiblePaths;
    QStringList makeOfflinePaths;
    QStringList freeUpPaths;
    bool hasConflict = false;
    bool singleCanCopyShareLink = false;

    for (const QString &path : std::as_const(inMountPaths)) {
        if (const auto st = m_ipc->cachedStatus(path)) {
            if (st->syncState == PathSyncState::OutsideMount
                || st->syncState == PathSyncState::Ignored) {
                continue;
            }
            eligiblePaths.append(path);

            if (!st->availableOffline && st->syncState != PathSyncState::AvailableOffline) {
                makeOfflinePaths.append(path);
            }

            const bool hasLocalBytes = st->availableOffline
                || st->syncState == PathSyncState::AvailableOffline
                || st->syncState == PathSyncState::Cached;
            const bool blockedByPendingOrConflict = st->hasPendingChanges
                || st->hasConflict
                || st->syncState == PathSyncState::PendingChanges
                || st->syncState == PathSyncState::Uploading
                || st->syncState == PathSyncState::Conflict
                || st->syncState == PathSyncState::Error;
            if (hasLocalBytes && !blockedByPendingOrConflict) {
                freeUpPaths.append(path);
            }

            if (st->hasConflict || st->syncState == PathSyncState::Conflict) {
                hasConflict = true;
            }

            if (urls.size() == 1 && (!st->itemId.isEmpty() || !st->hasPendingChanges)) {
                singleCanCopyShareLink = true;
            }
        } else {
            missingPaths.append(path);
            eligiblePaths.append(path);
            makeOfflinePaths.append(path);
            if (urls.size() == 1) {
                singleCanCopyShareLink = true;
            }
        }
    }

    if (!missingPaths.isEmpty()) {
        m_ipc->requestStatuses(missingPaths);
    }

    if (eligiblePaths.isEmpty()) {
        return {};
    }

    QList<QAction *> result;
    const QPointer<OutpostDriveIpcClient> ipcPtr(m_ipc);
    const QPointer<OutpostFileItemActionPlugin> pluginPtr(this);

    if (!makeOfflinePaths.isEmpty()) {
        auto *action = new QAction(
            emblemIconForState(PathSyncState::AvailableOffline),
            QStringLiteral("Make Available Offline"),
            parentWidget);
        action->setData(QStringLiteral("make_available_offline"));
        connect(action, &QAction::triggered, action, [ipcPtr, pluginPtr, makeOfflinePaths]() {
            if (!ipcPtr) {
                return;
            }
            ipcPtr->performAction(
                QStringLiteral("make_available_offline"),
                makeOfflinePaths,
                [pluginPtr](const ActionResult &res) {
                    if (!res.ok && pluginPtr && !res.errorMessage.isEmpty()) {
                        Q_EMIT pluginPtr->error(res.errorMessage);
                    }
                });
        });
        result.append(action);
    }

    if (!freeUpPaths.isEmpty()) {
        auto *action = new QAction(
            emblemIconForState(PathSyncState::OnlineOnly),
            QStringLiteral("Free Up Space"),
            parentWidget);
        action->setData(QStringLiteral("free_up_space"));
        connect(action, &QAction::triggered, action, [ipcPtr, pluginPtr, freeUpPaths]() {
            if (!ipcPtr) {
                return;
            }
            ipcPtr->performAction(
                QStringLiteral("free_up_space"),
                freeUpPaths,
                [pluginPtr](const ActionResult &res) {
                    if (!res.ok && pluginPtr && !res.errorMessage.isEmpty()) {
                        Q_EMIT pluginPtr->error(res.errorMessage);
                    }
                });
        });
        result.append(action);
    }

    if (urls.size() == 1 && eligiblePaths.size() == 1 && singleCanCopyShareLink) {
        const QString singlePath = eligiblePaths.first();
        auto *action = new QAction(
            QIcon::fromTheme(
                QStringLiteral("link"),
                QIcon::fromTheme(QStringLiteral("insert-link"))),
            QStringLiteral("Copy Share Link"),
            parentWidget);
        action->setData(QStringLiteral("copy_share_link"));
        connect(action, &QAction::triggered, action, [ipcPtr, pluginPtr, singlePath]() {
            if (!ipcPtr) {
                return;
            }
            ipcPtr->performCopyShareLink(singlePath, [pluginPtr](const QString &errMsg) {
                if (pluginPtr && !errMsg.isEmpty()) {
                    Q_EMIT pluginPtr->error(errMsg);
                }
            });
        });
        result.append(action);
    }

    if (hasConflict) {
        const ProcessLauncher launcher = m_launcher;
        auto *action = new QAction(
            emblemIconForState(PathSyncState::Conflict),
            QStringLiteral("Resolve Conflict\u2026"),
            parentWidget);
        action->setData(QStringLiteral("resolve_conflicts"));
        connect(action, &QAction::triggered, action, [pluginPtr, launcher]() {
            const QStringList args{
                QStringLiteral("open-ui"),
                QStringLiteral("--tab"),
                QStringLiteral("conflicts"),
            };
            if (!launcher(QStringLiteral("outpost-drive"), args) && pluginPtr) {
                Q_EMIT pluginPtr->error(
                    QStringLiteral("Could not launch outpost-drive to resolve conflicts"));
            }
        });
        result.append(action);
    }

    return result;
}

} // namespace OutpostDrive

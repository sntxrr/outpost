#include "mock_ipc_server.h"
#include "outpost_drive_ipc_client.h"
#include "outpost_file_item_action_plugin.h"

#include <KAbstractFileItemActionPlugin>
#include <KFileItem>
#include <KFileItemActions>
#include <KFileItemListProperties>
#include <KPluginFactory>
#include <KPluginMetaData>

#include <QAction>
#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QFile>
#include <QGuiApplication>
#include <QIcon>
#include <QImage>
#include <QMenu>
#include <QMimeDatabase>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTest>
#include <QUrl>
#include <QWidget>

#include <memory>

using namespace OutpostDrive;
using namespace OutpostDriveTest;

namespace {

class ScopedEnvVar
{
public:
    ScopedEnvVar(const char *name, const QByteArray &newValue, bool unset = false)
        : m_name(name)
        , m_wasSet(qEnvironmentVariableIsSet(name))
        , m_prevValue(qgetenv(name))
    {
        if (unset) {
            qunsetenv(name);
        } else {
            qputenv(name, newValue);
        }
    }
    ~ScopedEnvVar()
    {
        if (m_wasSet) {
            qputenv(m_name, m_prevValue);
        } else {
            qunsetenv(m_name);
        }
    }

private:
    const char *m_name;
    bool m_wasSet;
    QByteArray m_prevValue;
};

KFileItemListProperties makePropertiesForPaths(const QStringList &paths)
{
    KFileItemList items;
    items.reserve(paths.size());
    for (const QString &p : paths) {
        items.append(KFileItem(QUrl::fromLocalFile(p)));
    }
    return KFileItemListProperties(items);
}

QAction *findActionById(const QList<QAction *> &actions, const QString &id)
{
    for (QAction *a : actions) {
        if (a && a->data().toString() == id) {
            return a;
        }
    }
    return nullptr;
}

QAction *findActionInMenuRecursive(const QMenu *menu, const QString &id)
{
    if (!menu) {
        return nullptr;
    }
    for (QAction *a : menu->actions()) {
        if (!a) {
            continue;
        }
        if (a->data().toString() == id) {
            return a;
        }
        if (QMenu *sub = a->menu()) {
            if (QAction *found = findActionInMenuRecursive(sub, id)) {
                return found;
            }
        }
    }
    return nullptr;
}

} // namespace

class TestActionPlugin : public QObject
{
    Q_OBJECT

private Q_SLOTS:
    void ignoresNonLocalOutsideMountAndUnmountedSelectionsWithZeroIpc();
    void singleItemActionsReflectStateAccurately();
    void pendingChangesConflictsAndMissingItemIdRules();
    void multiSelectActionsFilterTargetsAndHideCopyShareLink();
    void partialActionFailureAndEmptyShareUrlEmitErrors();
    void copyShareLinkSurvivesTransientPluginDestructionAndWritesClipboard();
    void resolveConflictInvokesOutpostDriveCliDirectlyWithoutShell();
    void menuActionIconsResolveCanonicalHicolorEmblems();
    void kioKFileItemActionsDiscoversPluginOnTextFileFolderAndMixedSelection();
};

void TestActionPlugin::ignoresNonLocalOutsideMountAndUnmountedSelectionsWithZeroIpc()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString inMountFile = mount + QStringLiteral("/doc.md");
    server.setMountpoint(mount);
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));
    server.clearRequests();

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    KFileItemList remoteItems;
    remoteItems.append(KFileItem(QUrl(QStringLiteral("https://example.com/a.txt"))));
    QVERIFY(plugin.actions(KFileItemListProperties(remoteItems), &parentWidget).isEmpty());

    QVERIFY(plugin.actions(makePropertiesForPaths({QStringLiteral("/etc/hosts")}), &parentWidget).isEmpty());
    QVERIFY(plugin.actions(makePropertiesForPaths({QStringLiteral("/home/alice/Outpost Drive Extra/a.md")}), &parentWidget).isEmpty());
    QVERIFY(plugin.actions(makePropertiesForPaths({mount}), &parentWidget).isEmpty());

    // When daemon is unmounted/signed out, even in-mount items must produce NO menu actions.
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("signed_out")},
            {QStringLiteral("mounted"), false},
            {QStringLiteral("state_token"), 2},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 0},
        });
    QTRY_VERIFY_WITH_TIMEOUT(!client.isMounted(), 2000);
    QVERIFY(plugin.actions(makePropertiesForPaths({inMountFile}), &parentWidget).isEmpty());

    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 0);
    QCOMPARE(server.countRequests(QStringLiteral("perform_action")), 0);
}

void TestActionPlugin::singleItemActionsReflectStateAccurately()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString onlinePath = mount + QStringLiteral("/online.pdf");
    const QString cachedPath = mount + QStringLiteral("/cached.pdf");
    const QString offlinePath = mount + QStringLiteral("/offline.pdf");

    server.setMountpoint(mount);
    server.setPathEntry(onlinePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_1"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(cachedPath, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_2"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(offlinePath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_3"), QStringLiteral("file"), true, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({onlinePath, cachedPath, offlinePath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 3, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    {
        const auto acts = plugin.actions(makePropertiesForPaths({onlinePath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("make_available_offline")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
        for (QAction *a : acts) {
            QCOMPARE(a->parent(), &parentWidget);
        }
    }

    {
        const auto acts = plugin.actions(makePropertiesForPaths({cachedPath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("make_available_offline")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }

    {
        const auto acts = plugin.actions(makePropertiesForPaths({offlinePath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("make_available_offline")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }
}

void TestActionPlugin::pendingChangesConflictsAndMissingItemIdRules()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString pendingPath = mount + QStringLiteral("/draft.md");
    const QString noItemIdPath = mount + QStringLiteral("/local-only.md");
    const QString conflictPath = mount + QStringLiteral("/conflict.md");

    server.setMountpoint(mount);
    server.setPathEntry(pendingPath, MockPathEntry{QStringLiteral("pending_changes"), QString(), QStringLiteral("file"), true, true, false});
    server.setPathEntry(noItemIdPath, MockPathEntry{QStringLiteral("cached"), QString(), QStringLiteral("file"), false, false, false});
    server.setPathEntry(conflictPath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_conf"), QStringLiteral("file"), true, false, true});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({pendingPath, noItemIdPath, conflictPath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 3, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    // Pending unsynced local-only item: NO Free Up Space, NO Copy Share Link
    {
        const auto acts = plugin.actions(makePropertiesForPaths({pendingPath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }

    // Cached item without server item_id: NO Copy Share Link (prevents "Drive item not found")
    {
        const auto acts = plugin.actions(makePropertiesForPaths({noItemIdPath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) == nullptr);
    }

    // Conflicted item with server item_id: Resolve Conflict… shown, NO Free Up Space
    {
        const auto acts = plugin.actions(makePropertiesForPaths({conflictPath}), &parentWidget);
        QAction *resolveAct = findActionById(acts, QStringLiteral("resolve_conflicts"));
        QVERIFY(resolveAct != nullptr);
        QCOMPARE(resolveAct->text(), QStringLiteral("Resolve Conflict\u2026"));
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
    }
}

void TestActionPlugin::multiSelectActionsFilterTargetsAndHideCopyShareLink()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString onlinePath = mount + QStringLiteral("/a-online.txt");
    const QString cleanOfflinePath = mount + QStringLiteral("/b-offline.txt");
    const QString pendingOfflinePath = mount + QStringLiteral("/c-pending.txt");
    const QString conflictPath = mount + QStringLiteral("/d-conflict.txt");

    server.setMountpoint(mount);
    server.setPathEntry(onlinePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_a"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(cleanOfflinePath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_b"), QStringLiteral("file"), true, false, false});
    server.setPathEntry(pendingOfflinePath, MockPathEntry{QStringLiteral("pending_changes"), QStringLiteral("id_c"), QStringLiteral("file"), true, true, false});
    server.setPathEntry(conflictPath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_d"), QStringLiteral("file"), false, false, true});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({onlinePath, cleanOfflinePath, pendingOfflinePath, conflictPath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 4, 2000);
    server.clearRequests();

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    const auto acts = plugin.actions(
        makePropertiesForPaths({onlinePath, cleanOfflinePath, pendingOfflinePath, conflictPath}),
        &parentWidget);

    QAction *makeOfflineAct = findActionById(acts, QStringLiteral("make_available_offline"));
    QAction *freeUpAct = findActionById(acts, QStringLiteral("free_up_space"));
    QAction *shareAct = findActionById(acts, QStringLiteral("copy_share_link"));
    QAction *resolveAct = findActionById(acts, QStringLiteral("resolve_conflicts"));

    QVERIFY(makeOfflineAct != nullptr);
    QVERIFY(freeUpAct != nullptr);
    QVERIFY(shareAct == nullptr);
    QVERIFY(resolveAct != nullptr);

    makeOfflineAct->trigger();
    QTRY_COMPARE_WITH_TIMEOUT(server.countRequests(QStringLiteral("perform_action")), 1, 2000);
    {
        const auto &req = server.requests().last();
        QCOMPARE(req.params.value(QStringLiteral("action")).toString(), QStringLiteral("make_available_offline"));
        const QJsonArray sentPaths = req.params.value(QStringLiteral("paths")).toArray();
        QCOMPARE(sentPaths.size(), 2);
        QVERIFY(sentPaths.contains(onlinePath));
        QVERIFY(sentPaths.contains(conflictPath));
    }

    freeUpAct->trigger();
    QTRY_COMPARE_WITH_TIMEOUT(server.countRequests(QStringLiteral("perform_action")), 2, 2000);
    {
        const auto &req = server.requests().last();
        QCOMPARE(req.params.value(QStringLiteral("action")).toString(), QStringLiteral("free_up_space"));
        const QJsonArray sentPaths = req.params.value(QStringLiteral("paths")).toArray();
        QCOMPARE(sentPaths.size(), 1);
        QCOMPARE(sentPaths.at(0).toString(), cleanOfflinePath);
    }
}

void TestActionPlugin::partialActionFailureAndEmptyShareUrlEmitErrors()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString pathA = mount + QStringLiteral("/a.txt");
    const QString pathB = mount + QStringLiteral("/b.txt");
    server.setMountpoint(mount);
    server.setPathEntry(pathA, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_a"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(pathB, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_b"), QStringLiteral("file"), false, false, false});
    server.setShareUrlForPath(pathA, QString()); // ok: true, but empty share_url
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({pathA, pathB});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 2, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;
    QSignalSpy errorSpy(&plugin, &KAbstractFileItemActionPlugin::error);

    // Partial failure (affected=1 of 2 requested) -> emits error message.
    server.setNextPerformActionAffected(1);
    const auto multiActs = plugin.actions(makePropertiesForPaths({pathA, pathB}), &parentWidget);
    QAction *makeOfflineAct = findActionById(multiActs, QStringLiteral("make_available_offline"));
    QVERIFY(makeOfflineAct != nullptr);
    makeOfflineAct->trigger();
    QVERIFY(errorSpy.wait(2000));
    QVERIFY(errorSpy.at(0).at(0).toString().contains(QLatin1String("1 of 2")));

    // Empty share_url on ok:true -> emits explicit missing-share-link message.
    errorSpy.clear();
    const auto singleActs = plugin.actions(makePropertiesForPaths({pathA}), &parentWidget);
    QAction *shareAct = findActionById(singleActs, QStringLiteral("copy_share_link"));
    QVERIFY(shareAct != nullptr);
    shareAct->trigger();
    QVERIFY(errorSpy.wait(2000));
    QVERIFY(errorSpy.at(0).at(0).toString().contains(QLatin1String("did not return a share link")));
}

void TestActionPlugin::copyShareLinkSurvivesTransientPluginDestructionAndWritesClipboard()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString docPath = mount + QStringLiteral("/shared-doc.md");
    const QString expectedUrl = QStringLiteral("https://outpost.example/s/live-token-99");
    server.setMountpoint(mount);
    server.setPathEntry(docPath, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_s"), QStringLiteral("file"), false, false, false});
    server.setShareUrlForPath(docPath, expectedUrl);
    server.setDeferPerformActionReplies(true);
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(docPath);
    QVERIFY(statusSpy.wait(2000));

    QClipboard *clipboard = QGuiApplication::clipboard();
    QVERIFY(clipboard != nullptr);
    clipboard->clear();

    {
        auto plugin = std::make_unique<OutpostFileItemActionPlugin>(&client);
        QWidget parentWidget;
        const auto acts = plugin->actions(makePropertiesForPaths({docPath}), &parentWidget);
        QAction *shareAct = findActionById(acts, QStringLiteral("copy_share_link"));
        QVERIFY(shareAct != nullptr);

        shareAct->trigger();
        QTRY_COMPARE_WITH_TIMEOUT(server.countRequests(QStringLiteral("perform_action")), 1, 2000);
    }

    server.flushDeferredPerformActionReplies();
    QTRY_COMPARE_WITH_TIMEOUT(clipboard->text(QClipboard::Clipboard), expectedUrl, 2000);
}

void TestActionPlugin::resolveConflictInvokesOutpostDriveCliDirectlyWithoutShell()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString conflictPath = mount + QStringLiteral("/weird $(rm -rf) file.md");
    server.setMountpoint(mount);
    server.setPathEntry(conflictPath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_w"), QStringLiteral("file"), false, false, true});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(conflictPath);
    QVERIFY(statusSpy.wait(2000));

    QString launchedProgram;
    QStringList launchedArgs;
    int launchCount = 0;

    OutpostFileItemActionPlugin plugin(
        &client,
        [&](const QString &program, const QStringList &args) {
            ++launchCount;
            launchedProgram = program;
            launchedArgs = args;
            return true;
        });

    QWidget parentWidget;
    const auto acts = plugin.actions(makePropertiesForPaths({conflictPath}), &parentWidget);
    QAction *resolveAct = findActionById(acts, QStringLiteral("resolve_conflicts"));
    QVERIFY(resolveAct != nullptr);

    resolveAct->trigger();
    QCOMPARE(launchCount, 1);
    QCOMPARE(launchedProgram, QStringLiteral("outpost-drive"));
    QCOMPARE(
        launchedArgs,
        (QStringList{QStringLiteral("open-ui"), QStringLiteral("--tab"), QStringLiteral("conflicts")}));
}

void TestActionPlugin::menuActionIconsResolveCanonicalHicolorEmblems()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());

    const QString themeRoot = tmp.path() + QStringLiteral("/hicolor");
    const QString emblemDir = themeRoot + QStringLiteral("/16x16/emblems");
    QVERIFY(QDir().mkpath(emblemDir));

    QFile indexFile(themeRoot + QStringLiteral("/index.theme"));
    QVERIFY(indexFile.open(QIODevice::WriteOnly | QIODevice::Truncate));
    indexFile.write(
        "[Icon Theme]\n"
        "Name=Hicolor\n"
        "Directories=16x16/emblems\n"
        "[16x16/emblems]\n"
        "Size=16\n"
        "Type=Fixed\n"
        "Context=Emblems\n");
    indexFile.close();

    QImage img(16, 16, QImage::Format_ARGB32);
    img.fill(Qt::transparent);
    for (const QString &name : {
             QStringLiteral("emblem-outpost-available-offline"),
             QStringLiteral("emblem-outpost-online-only"),
             QStringLiteral("emblem-outpost-conflict"),
         }) {
        QVERIFY(img.save(emblemDir + QLatin1Char('/') + name + QStringLiteral(".png"), "PNG"));
    }

    const QStringList prevPaths = QIcon::themeSearchPaths();
    const QString prevTheme = QIcon::themeName();
    QIcon::setThemeSearchPaths({tmp.path()});
    QIcon::setThemeName(QStringLiteral("hicolor"));

    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");
    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString cachedPath = mount + QStringLiteral("/clean.txt");
    const QString conflictPath = mount + QStringLiteral("/conflict.txt");
    server.setMountpoint(mount);
    server.setPathEntry(cachedPath, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_1"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(conflictPath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_2"), QStringLiteral("file"), false, false, true});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({cachedPath, conflictPath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 2, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;
    const auto acts = plugin.actions(makePropertiesForPaths({cachedPath, conflictPath}), &parentWidget);

    QAction *makeOfflineAct = findActionById(acts, QStringLiteral("make_available_offline"));
    QAction *freeUpAct = findActionById(acts, QStringLiteral("free_up_space"));
    QAction *resolveAct = findActionById(acts, QStringLiteral("resolve_conflicts"));
    QVERIFY(makeOfflineAct != nullptr);
    QVERIFY(freeUpAct != nullptr);
    QVERIFY(resolveAct != nullptr);

    QVERIFY(!makeOfflineAct->icon().isNull());
    QCOMPARE(makeOfflineAct->icon().name(), QStringLiteral("emblem-outpost-available-offline"));
    QVERIFY(!freeUpAct->icon().isNull());
    QCOMPARE(freeUpAct->icon().name(), QStringLiteral("emblem-outpost-online-only"));
    QVERIFY(!resolveAct->icon().isNull());
    QCOMPARE(resolveAct->icon().name(), QStringLiteral("emblem-outpost-conflict"));

    QIcon::setThemeSearchPaths(prevPaths);
    QIcon::setThemeName(prevTheme);
}

void TestActionPlugin::kioKFileItemActionsDiscoversPluginOnTextFileFolderAndMixedSelection()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());

    const QString mount = tmp.path() + QStringLiteral("/Outpost Drive");
    const QString folderPath = mount + QStringLiteral("/Notes");
    const QString textFilePath = mount + QStringLiteral("/readme.txt");
    QVERIFY(QDir().mkpath(folderPath));
    {
        QFile f(textFilePath);
        QVERIFY(f.open(QIODevice::WriteOnly | QIODevice::Truncate));
        f.write("Hello Outpost Drive\n");
    }

    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");
    MockIpcServer server;
    server.setMountpoint(mount);
    server.setPathEntry(textFilePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_txt"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(folderPath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_dir"), QStringLiteral("folder"), true, false, false});
    QVERIFY(server.listen(sockPath));

    // Point sharedInstance() at our isolated MockIpcServer socket (never host XDG_RUNTIME_DIR).
    ScopedEnvVar guardSocket("OUTPOST_DRIVE_SOCKET", sockPath.toUtf8());
    ScopedEnvVar guardRuntime("XDG_RUNTIME_DIR", tmp.path().toUtf8());

    const QString envPluginPath = qEnvironmentVariable("OUTPOST_TEST_ACTION_PLUGIN_PATH");
    const QString pluginPath = !envPluginPath.isEmpty()
        ? envPluginPath
        : QString::fromUtf8(OUTPOST_ACTION_PLUGIN_PATH);
    QVERIFY2(QFile::exists(pluginPath), qPrintable(QStringLiteral("Missing plugin binary: ") + pluginPath));

    const KPluginMetaData meta(pluginPath);
    QVERIFY(meta.isValid());
    QCOMPARE(meta.name(), QStringLiteral("Outpost Drive"));
    QVERIFY(meta.mimeTypes().contains(QStringLiteral("application/octet-stream")));
    QVERIFY(meta.mimeTypes().contains(QStringLiteral("inode/directory")));

    // Verify QMimeType::inherits matching directly against KIO's filter contract.
    const QMimeDatabase mimeDb;
    const QMimeType textMime = mimeDb.mimeTypeForFile(textFilePath);
    const QMimeType dirMime = mimeDb.mimeTypeForFile(folderPath);
    QVERIFY2(textMime.inherits(QStringLiteral("application/octet-stream")), qPrintable(textMime.name()));
    QVERIFY2(dirMime.inherits(QStringLiteral("inode/directory")), qPrintable(dirMime.name()));

    // Register compiled (or staged) plugin root so KFileItemActions discovers our real .so.
    const QString envPluginRoot = qEnvironmentVariable("OUTPOST_TEST_PLUGIN_ROOT_DIR");
    const QString pluginRoot = !envPluginRoot.isEmpty()
        ? envPluginRoot
        : QString::fromUtf8(OUTPOST_PLUGIN_ROOT_DIR);
    QCoreApplication::addLibraryPath(pluginRoot);

    // Warm the process-wide sharedInstance() that the dynamically loaded plugin uses.
    OutpostDriveIpcClient *shared = OutpostDriveIpcClient::sharedInstance();
    QVERIFY(shared != nullptr);
    shared->setBatchDelayMs(1);
    QTRY_VERIFY_WITH_TIMEOUT(shared->isConnected() && shared->isMounted(), 2000);
    shared->requestStatuses({textFilePath, folderPath});
    QTRY_VERIFY_WITH_TIMEOUT(
        shared->cachedStatus(textFilePath).has_value() && shared->cachedStatus(folderPath).has_value(),
        2000);

    // Exercise REAL KFileItemActions::addActionsTo() (the exact KF6 KIO code path Dolphin runs!)
    // on: (1) a text file, (2) a folder, and (3) a mixed file+folder selection.
    QWidget parentWidget;
    {
        KFileItemActions fileActions;
        fileActions.setParentWidget(&parentWidget);
        fileActions.setItemListProperties(makePropertiesForPaths({textFilePath}));
        QMenu menu(&parentWidget);
        fileActions.addActionsTo(&menu, KFileItemActions::MenuActionSource::Plugins);
        QVERIFY2(
            findActionInMenuRecursive(&menu, QStringLiteral("make_available_offline")) != nullptr,
            "KFileItemActions filtered out Outpost plugin on text/plain file!");
        QVERIFY(findActionInMenuRecursive(&menu, QStringLiteral("copy_share_link")) != nullptr);
    }

    {
        KFileItemActions dirActions;
        dirActions.setParentWidget(&parentWidget);
        dirActions.setItemListProperties(makePropertiesForPaths({folderPath}));
        QMenu menu(&parentWidget);
        dirActions.addActionsTo(&menu, KFileItemActions::MenuActionSource::Plugins);
        QVERIFY2(
            findActionInMenuRecursive(&menu, QStringLiteral("free_up_space")) != nullptr,
            "KFileItemActions filtered out Outpost plugin on inode/directory!");
        QVERIFY(findActionInMenuRecursive(&menu, QStringLiteral("copy_share_link")) != nullptr);
    }

    {
        KFileItemActions mixedActions;
        mixedActions.setParentWidget(&parentWidget);
        mixedActions.setItemListProperties(makePropertiesForPaths({textFilePath, folderPath}));
        QMenu menu(&parentWidget);
        mixedActions.addActionsTo(&menu, KFileItemActions::MenuActionSource::Plugins);
        QVERIFY2(
            findActionInMenuRecursive(&menu, QStringLiteral("make_available_offline")) != nullptr,
            "KFileItemActions filtered out Outpost plugin on mixed file+folder selection!");
        QVERIFY(findActionInMenuRecursive(&menu, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionInMenuRecursive(&menu, QStringLiteral("copy_share_link")) == nullptr);
    }
}

QTEST_MAIN(TestActionPlugin)
#include "test_action_plugin.moc"

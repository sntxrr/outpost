#include "mock_ipc_server.h"
#include "outpost_drive_ipc_client.h"
#include "outpost_file_item_action_plugin.h"

#include <KAbstractFileItemActionPlugin>
#include <KFileItem>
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
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTest>
#include <QUrl>
#include <QWidget>

#include <memory>

using namespace OutpostDrive;
using namespace OutpostDriveTest;

namespace {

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

} // namespace

class TestActionPlugin : public QObject
{
    Q_OBJECT

private Q_SLOTS:
    void ignoresNonLocalAndOutsideMountSelectionsWithZeroIpc();
    void singleItemActionsReflectStateAccurately();
    void pendingChangesAndConflictsBlockFreeUpSpace();
    void multiSelectActionsFilterTargetsAndHideCopyShareLink();
    void copyShareLinkSurvivesTransientPluginDestructionAndWritesClipboard();
    void resolveConflictInvokesOutpostDriveCliDirectlyWithoutShell();
    void menuActionIconsResolveCanonicalHicolorEmblems();
    void loadsCompiledKf6FileItemActionPluginViaKPluginFactory();
};

void TestActionPlugin::ignoresNonLocalAndOutsideMountSelectionsWithZeroIpc()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    server.setMountpoint(mount);
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));
    server.clearRequests();

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    // Remote URL -> empty
    KFileItemList remoteItems;
    remoteItems.append(KFileItem(QUrl(QStringLiteral("https://example.com/a.txt"))));
    QVERIFY(plugin.actions(KFileItemListProperties(remoteItems), &parentWidget).isEmpty());

    // Local paths outside mount -> empty
    QVERIFY(plugin.actions(makePropertiesForPaths({QStringLiteral("/etc/hosts")}), &parentWidget).isEmpty());
    QVERIFY(plugin.actions(makePropertiesForPaths({QStringLiteral("/home/alice/Outpost Drive Extra/a.md")}), &parentWidget).isEmpty());
    // Mount root itself is not a Drive item -> empty
    QVERIFY(plugin.actions(makePropertiesForPaths({mount}), &parentWidget).isEmpty());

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

    // Warm the shared cache (just as KOverlayIconPlugin does while browsing).
    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({onlinePath, cachedPath, offlinePath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 3, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    // 1. online_only: Make Available Offline + Copy Share Link (no Free Up Space, no Resolve Conflict)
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

    // 2. cached: Make Available Offline + Free Up Space + Copy Share Link
    {
        const auto acts = plugin.actions(makePropertiesForPaths({cachedPath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("make_available_offline")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }

    // 3. available_offline: Free Up Space + Copy Share Link (already offline -> no Make Available Offline)
    {
        const auto acts = plugin.actions(makePropertiesForPaths({offlinePath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("make_available_offline")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) != nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }
}

void TestActionPlugin::pendingChangesAndConflictsBlockFreeUpSpace()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString pendingPath = mount + QStringLiteral("/draft.md");
    const QString conflictPath = mount + QStringLiteral("/conflict.md");

    server.setMountpoint(mount);
    server.setPathEntry(pendingPath, MockPathEntry{QStringLiteral("pending_changes"), QString(), QStringLiteral("file"), true, true, false});
    server.setPathEntry(conflictPath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_conf"), QStringLiteral("file"), true, false, true});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatuses({pendingPath, conflictPath});
    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 2, 2000);

    OutpostFileItemActionPlugin plugin(&client);
    QWidget parentWidget;

    // Pending unsynced local-only item: NO Free Up Space, NO Copy Share Link (no item_id yet)
    {
        const auto acts = plugin.actions(makePropertiesForPaths({pendingPath}), &parentWidget);
        QVERIFY(findActionById(acts, QStringLiteral("free_up_space")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("copy_share_link")) == nullptr);
        QVERIFY(findActionById(acts, QStringLiteral("resolve_conflicts")) == nullptr);
    }

    // Conflicted item: Resolve Conflict… shown, NO Free Up Space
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
    QVERIFY(shareAct == nullptr); // Copy Share Link is strictly single-item!
    QVERIFY(resolveAct != nullptr);

    // Trigger Make Available Offline -> sends only non-offline items.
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

    // Trigger Free Up Space -> sends ONLY clean cached/offline item (never pending/conflicted!).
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

    // Clear system clipboard first.
    QClipboard *clipboard = QGuiApplication::clipboard();
    QVERIFY(clipboard != nullptr);
    clipboard->clear();

    // Simulate Dolphin creating a transient plugin for a popup menu, triggering Copy Share Link,
    // and destroying the menu + plugin BEFORE the async IPC reply arrives.
    {
        auto plugin = std::make_unique<OutpostFileItemActionPlugin>(&client);
        QWidget parentWidget;
        const auto acts = plugin->actions(makePropertiesForPaths({docPath}), &parentWidget);
        QAction *shareAct = findActionById(acts, QStringLiteral("copy_share_link"));
        QVERIFY(shareAct != nullptr);

        shareAct->trigger();
        QTRY_COMPARE_WITH_TIMEOUT(server.countRequests(QStringLiteral("perform_action")), 1, 2000);
        // Menu and plugin go out of scope here!
    }

    // Now the daemon finishes creating the share link and replies asynchronously.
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

void TestActionPlugin::loadsCompiledKf6FileItemActionPluginViaKPluginFactory()
{
    const QString pluginPath = QString::fromUtf8(OUTPOST_ACTION_PLUGIN_PATH);
    QVERIFY2(QFile::exists(pluginPath), qPrintable(QStringLiteral("Missing plugin binary: ") + pluginPath));

    // Verify KPluginMetaData + KPluginFactory direct instantiation.
    const KPluginMetaData meta(pluginPath);
    QVERIFY(meta.isValid());
    QCOMPARE(meta.name(), QStringLiteral("Outpost Drive"));
    QVERIFY(meta.mimeTypes().contains(QStringLiteral("all/all")));
    QVERIFY(meta.value(QStringLiteral("X-KDE-Protocols"), QStringList{}).contains(QStringLiteral("file")));

    auto result = KPluginFactory::instantiatePlugin<KAbstractFileItemActionPlugin>(meta);
    QVERIFY2(result.plugin != nullptr, qPrintable(result.errorString));

    QWidget parentWidget;
    QVERIFY(result.plugin->actions(makePropertiesForPaths({QStringLiteral("/etc/hosts")}), &parentWidget).isEmpty());
    delete result.plugin;

    // Verify KF6 namespace discovery under kf6/kfileitemaction.
    const QString pluginRoot = QString::fromUtf8(OUTPOST_PLUGIN_ROOT_DIR);
    QCoreApplication::addLibraryPath(pluginRoot);
    const QList<KPluginMetaData> found = KPluginMetaData::findPlugins(QStringLiteral("kf6/kfileitemaction"));
    bool foundOurs = false;
    for (const KPluginMetaData &m : found) {
        if (m.pluginId() == QLatin1String("outpostdrivefileitemaction")) {
            foundOurs = true;
            break;
        }
    }
    QVERIFY2(foundOurs, "outpostdrivefileitemaction not discovered under kf6/kfileitemaction");
}

QTEST_MAIN(TestActionPlugin)
#include "test_action_plugin.moc"

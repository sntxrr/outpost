#include "mock_ipc_server.h"
#include "outpost_drive_ipc_client.h"
#include "outpost_overlay_plugin.h"

#include <KOverlayIconPlugin>

#include <QDir>
#include <QFile>
#include <QPluginLoader>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTest>
#include <QUrl>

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
} // namespace

class TestOverlayPlugin : public QObject
{
    Q_OBJECT

private Q_SLOTS:
    void ignoresNonLocalAndOutsideMountUrlsWithZeroIpc();
    void returnsCachedEmblemsAndEmitsOverlaysChangedAsynchronously();
    void cachedStateProducesNoOverlayAndClearsPriorBadge();
    void livePushAndResyncEmitOverlaysChanged();
    void unmountClearsBadgesAndBlocksRequery();
    void preMountQueriesFlushMostRecentOnceMountRootsArrive();
    void loadsCompiledKf6OverlayIconPluginModule();
};

void TestOverlayPlugin::ignoresNonLocalAndOutsideMountUrlsWithZeroIpc()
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
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));
    server.clearRequests();

    OutpostOverlayPlugin plugin(&client);

    QVERIFY(plugin.getOverlays(QUrl(QStringLiteral("https://example.com/file.txt"))).isEmpty());
    QVERIFY(plugin.getOverlays(QUrl(QStringLiteral("smb://nas/share/doc.pdf"))).isEmpty());
    QVERIFY(plugin.getOverlays(QUrl::fromLocalFile(QStringLiteral("/etc/hosts"))).isEmpty());
    QVERIFY(plugin.getOverlays(QUrl::fromLocalFile(QStringLiteral("/home/alice/Outpost Drive Extra/file.md"))).isEmpty());

    const QString insidePath = mount + QStringLiteral("/check.md");
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);
    QVERIFY(plugin.getOverlays(QUrl::fromLocalFile(insidePath)).isEmpty());
    QVERIFY(overlaySpy.wait(2000));

    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 1);
    for (const auto &req : server.requests()) {
        if (req.method == QLatin1String("get_status_batch")) {
            const QJsonArray paths = req.params.value(QStringLiteral("paths")).toArray();
            QCOMPARE(paths.size(), 1);
            QCOMPARE(paths.at(0).toString(), insidePath);
        }
    }
}

void TestOverlayPlugin::returnsCachedEmblemsAndEmitsOverlaysChangedAsynchronously()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString docPath = mount + QStringLiteral("/Notes/journal.md");
    server.setMountpoint(mount);
    server.setPathEntry(docPath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_1"), QStringLiteral("file"), true, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));
    server.clearRequests();

    OutpostOverlayPlugin plugin(&client);
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);

    const QUrl docUrl = QUrl::fromLocalFile(docPath);
    QVERIFY(plugin.getOverlays(docUrl).isEmpty());
    QVERIFY(overlaySpy.wait(2000));

    QCOMPARE(overlaySpy.count(), 1);
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), docUrl);
    QCOMPARE(overlaySpy.at(0).at(1).toStringList(), QStringList{QStringLiteral("emblem-outpost-available-offline")});

    server.clearRequests();
    QCOMPARE(plugin.getOverlays(docUrl), QStringList{QStringLiteral("emblem-outpost-available-offline")});
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 0);
}

void TestOverlayPlugin::cachedStateProducesNoOverlayAndClearsPriorBadge()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString cachedPath = mount + QStringLiteral("/auto.txt");
    const QString changingPath = mount + QStringLiteral("/syncing.txt");
    server.setMountpoint(mount);
    server.setPathEntry(cachedPath, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_c"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(changingPath, MockPathEntry{QStringLiteral("downloading"), QStringLiteral("id_d"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    OutpostOverlayPlugin plugin(&client);
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);

    const QUrl cachedUrl = QUrl::fromLocalFile(cachedPath);
    const QUrl changingUrl = QUrl::fromLocalFile(changingPath);
    QVERIFY(plugin.getOverlays(cachedUrl).isEmpty());
    QVERIFY(plugin.getOverlays(changingUrl).isEmpty());

    QVERIFY(overlaySpy.wait(2000));
    QTRY_VERIFY_WITH_TIMEOUT(client.cachedStatus(cachedPath).has_value(), 2000);
    QVERIFY(plugin.getOverlays(cachedUrl).isEmpty());
    QCOMPARE(plugin.getOverlays(changingUrl), QStringList{QStringLiteral("emblem-outpost-downloading")});

    overlaySpy.clear();
    server.setPathEntry(changingPath, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_d"), QStringLiteral("file"), false, false, false});
    server.pushEvent(
        QStringLiteral("item_status_changed"),
        QJsonObject{
            {QStringLiteral("state_token"), 3},
            {QStringLiteral("paths"), QJsonArray{changingPath}},
        });

    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), changingUrl);
    QVERIFY(overlaySpy.at(0).at(1).toStringList().isEmpty());
    QVERIFY(plugin.getOverlays(changingUrl).isEmpty());
}

void TestOverlayPlugin::livePushAndResyncEmitOverlaysChanged()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString filePath = mount + QStringLiteral("/budget.ods");
    const QUrl fileUrl = QUrl::fromLocalFile(filePath);
    server.setMountpoint(mount);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_b"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    OutpostOverlayPlugin plugin(&client);
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);

    plugin.getOverlays(fileUrl);
    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(1).toStringList(), QStringList{QStringLiteral("emblem-outpost-online-only")});

    overlaySpy.clear();
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("pending_changes"), QStringLiteral("id_b"), QStringLiteral("file"), false, true, false});
    server.pushEvent(
        QStringLiteral("item_status_changed"),
        QJsonObject{
            {QStringLiteral("state_token"), 4},
            {QStringLiteral("paths"), QJsonArray{filePath}},
        });
    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), fileUrl);
    QCOMPARE(overlaySpy.at(0).at(1).toStringList(), QStringList{QStringLiteral("emblem-outpost-uploading")});

    overlaySpy.clear();
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_b"), QStringLiteral("file"), false, false, true});
    server.pushEvent(QStringLiteral("resync_required"), QJsonObject{{QStringLiteral("skipped"), 5}});
    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), fileUrl);
    QCOMPARE(overlaySpy.at(0).at(1).toStringList(), QStringList{QStringLiteral("emblem-outpost-conflict")});
}

void TestOverlayPlugin::unmountClearsBadgesAndBlocksRequery()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString filePath = mount + QStringLiteral("/doc.md");
    const QUrl fileUrl = QUrl::fromLocalFile(filePath);
    server.setMountpoint(mount);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_u"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    OutpostOverlayPlugin plugin(&client);
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);
    plugin.getOverlays(fileUrl);
    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(plugin.getOverlays(fileUrl), QStringList{QStringLiteral("emblem-outpost-online-only")});

    // Unmount emits empty overlays; Dolphin calling getOverlays() immediately afterwards
    // must get empty overlays AND send zero get_status_batch queries.
    overlaySpy.clear();
    server.clearRequests();
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("signed_out")},
            {QStringLiteral("mounted"), false},
            {QStringLiteral("state_token"), 10},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 0},
        });
    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), fileUrl);
    QVERIFY(overlaySpy.at(0).at(1).toStringList().isEmpty());

    QVERIFY(plugin.getOverlays(fileUrl).isEmpty());
    QCoreApplication::processEvents();
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 0);
}

void TestOverlayPlugin::preMountQueriesFlushMostRecentOnceMountRootsArrive()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString filePath = mount + QStringLiteral("/early.md");
    const QUrl fileUrl = QUrl::fromLocalFile(filePath);

    OutpostDriveIpcClient client(sockPath);
    client.setReconnectBackoffMs(20, 80);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);

    OutpostOverlayPlugin plugin(&client);
    QSignalSpy overlaySpy(&plugin, &KOverlayIconPlugin::overlaysChanged);

    // Fill past kMaxDeferredPreMountPaths with ordinary files first -> FIFO eviction
    // must still keep the most recent Outpost item queried right afterwards.
    for (int i = 0; i < OutpostOverlayPlugin::kMaxDeferredPreMountPaths + 25; ++i) {
        QVERIFY(plugin.getOverlays(QUrl::fromLocalFile(QStringLiteral("/tmp/other_%1.txt").arg(i))).isEmpty());
    }
    QVERIFY(plugin.getOverlays(fileUrl).isEmpty());

    MockIpcServer server;
    server.setMountpoint(mount);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_e"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    QVERIFY(overlaySpy.wait(2000));
    QCOMPARE(overlaySpy.at(0).at(0).toUrl(), fileUrl);
    QCOMPARE(overlaySpy.at(0).at(1).toStringList(), QStringList{QStringLiteral("emblem-outpost-online-only")});

    for (const auto &req : server.requests()) {
        if (req.method == QLatin1String("get_status_batch")) {
            const QJsonArray paths = req.params.value(QStringLiteral("paths")).toArray();
            for (const QJsonValue &v : paths) {
                QVERIFY(!v.toString().startsWith(QLatin1String("/tmp/other_")));
            }
        }
    }
}

void TestOverlayPlugin::loadsCompiledKf6OverlayIconPluginModule()
{
    // Isolate from any live host daemon socket.
    QTemporaryDir fakeRuntime;
    QVERIFY(fakeRuntime.isValid());
    ScopedEnvVar guardSocket("OUTPOST_DRIVE_SOCKET", {}, /*unset=*/true);
    ScopedEnvVar guardRuntime("XDG_RUNTIME_DIR", fakeRuntime.path().toUtf8());

    const QString envOverride = qEnvironmentVariable("OUTPOST_TEST_OVERLAY_PLUGIN_PATH");
    const QString pluginPath = !envOverride.isEmpty()
        ? envOverride
        : QString::fromUtf8(OUTPOST_OVERLAY_PLUGIN_PATH);
    QVERIFY2(QFile::exists(pluginPath), qPrintable(QStringLiteral("Missing plugin binary: ") + pluginPath));

    QPluginLoader loader(pluginPath);
    const QJsonObject meta = loader.metaData();
    QCOMPARE(meta.value(QStringLiteral("IID")).toString(), QStringLiteral("org.kde.overlayicon.outpostdrive"));
    QCOMPARE(
        meta.value(QStringLiteral("MetaData")).toObject().value(QStringLiteral("KPlugin")).toObject().value(QStringLiteral("Name")).toString(),
        QStringLiteral("Outpost Drive Overlay Icons"));

    QObject *instance = loader.instance();
    QVERIFY2(instance != nullptr, qPrintable(loader.errorString()));
    auto *overlayPlugin = qobject_cast<KOverlayIconPlugin *>(instance);
    QVERIFY(overlayPlugin != nullptr);

    QVERIFY(overlayPlugin->getOverlays(QUrl::fromLocalFile(QStringLiteral("/etc/hosts"))).isEmpty());
    loader.unload();
}

QTEST_MAIN(TestOverlayPlugin)
#include "test_overlay_plugin.moc"

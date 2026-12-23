#include "mock_ipc_server.h"
#include "outpost_drive_emblems.h"
#include "outpost_drive_ipc_client.h"

#include <QDir>
#include <QFile>
#include <QIcon>
#include <QImage>
#include <QSignalSpy>
#include <QTemporaryDir>
#include <QTest>

using namespace OutpostDrive;
using namespace OutpostDriveTest;

class TestIpcAndEmblems : public QObject
{
    Q_OBJECT

private Q_SLOTS:
    void emblemMappingMatchesCanonicalContract();
    void emblemIconResolvesViaQIconFromTheme();
    void socketPathResolutionFailsClosedOnUnsetOrRelative();
    void mountRootMatchingRespectsPathComponentBoundaries();
    void asyncHandshakeCachesMountRootsAndIgnoresOutsidePaths();
    void batchedStatusQueriesAndLivePushInvalidation();
    void statusChangedWithSameTokenStillRefreshesTrackedPaths();
    void resyncRequiredAndUnmountClearRefreshesCachedPaths();
    void unmountWithInFlightBatchDiscardsStaleReply();
    void oversizedInboundFrameTriggersBoundedRecovery();
    void reconnectsAutomaticallyAndHandlesLowerDaemonToken();
    void largeBatch2048LongPathsChunksBelowMaxFrameLimit();
    void untrackedPushPathsIgnoredAndBurstWildcardRefreshesThrottled();
    void performActionRoundtripChunkingTimeoutAndErrorHandling();
    void failedStatusBatchRetriesOnce();
    void symlinkedMountRootMatchesCanonicalPath();
};

void TestIpcAndEmblems::emblemMappingMatchesCanonicalContract()
{
    struct Case {
        QString wire;
        PathSyncState state;
        QString expectedEmblem;
    };

    const QList<Case> cases = {
        {QStringLiteral("online_only"), PathSyncState::OnlineOnly, QStringLiteral("emblem-outpost-online-only")},
        {QStringLiteral("downloading"), PathSyncState::Downloading, QStringLiteral("emblem-outpost-downloading")},
        {QStringLiteral("uploading"), PathSyncState::Uploading, QStringLiteral("emblem-outpost-uploading")},
        {QStringLiteral("pending_changes"), PathSyncState::PendingChanges, QStringLiteral("emblem-outpost-uploading")},
        {QStringLiteral("available_offline"), PathSyncState::AvailableOffline, QStringLiteral("emblem-outpost-available-offline")},
        {QStringLiteral("conflict"), PathSyncState::Conflict, QStringLiteral("emblem-outpost-conflict")},
        {QStringLiteral("error"), PathSyncState::Error, QStringLiteral("emblem-outpost-conflict")},
        {QStringLiteral("cached"), PathSyncState::Cached, QString()},
        {QStringLiteral("ignored"), PathSyncState::Ignored, QString()},
        {QStringLiteral("outside_mount"), PathSyncState::OutsideMount, QString()},
        {QStringLiteral("bogus_future_state"), PathSyncState::Unknown, QString()},
    };

    for (const auto &c : cases) {
        QCOMPARE(parsePathSyncState(c.wire), c.state);
        QCOMPARE(emblemNameForState(c.state), c.expectedEmblem);
        if (c.expectedEmblem.isEmpty()) {
            QVERIFY(overlaysForState(c.state).isEmpty());
        } else {
            QCOMPARE(overlaysForState(c.state), QStringList{c.expectedEmblem});
        }
    }
}

void TestIpcAndEmblems::emblemIconResolvesViaQIconFromTheme()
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
    QVERIFY(img.save(emblemDir + QStringLiteral("/emblem-outpost-available-offline.png"), "PNG"));

    const QStringList prevPaths = QIcon::themeSearchPaths();
    const QString prevTheme = QIcon::themeName();
    QIcon::setThemeSearchPaths({tmp.path()});
    QIcon::setThemeName(QStringLiteral("hicolor"));

    const QIcon offlineIcon = emblemIconForState(PathSyncState::AvailableOffline);
    QVERIFY(!offlineIcon.isNull());
    QCOMPARE(offlineIcon.name(), QStringLiteral("emblem-outpost-available-offline"));

    const QIcon cachedIcon = emblemIconForState(PathSyncState::Cached);
    QVERIFY(cachedIcon.isNull());

    QIcon::setThemeSearchPaths(prevPaths);
    QIcon::setThemeName(prevTheme);
}

void TestIpcAndEmblems::socketPathResolutionFailsClosedOnUnsetOrRelative()
{
    QCOMPARE(resolveSocketPathFromEnv(QString(), QString()), QString());
    QCOMPARE(resolveSocketPathFromEnv(QString(), QStringLiteral("relative/runtime")), QString());
    QCOMPARE(resolveSocketPathFromEnv(QStringLiteral("relative/ipc.sock"), QStringLiteral("/run/user/1000")), QString());

    QCOMPARE(
        resolveSocketPathFromEnv(QString(), QStringLiteral("/run/user/1000")),
        QStringLiteral("/run/user/1000/outpost-drive/ipc.sock"));
    QCOMPARE(
        resolveSocketPathFromEnv(QString(), QStringLiteral("/run/user/1000/")),
        QStringLiteral("/run/user/1000/outpost-drive/ipc.sock"));
    QCOMPARE(
        resolveSocketPathFromEnv(QStringLiteral("/tmp/custom-outpost.sock"), QStringLiteral("/run/user/1000")),
        QStringLiteral("/tmp/custom-outpost.sock"));
}

void TestIpcAndEmblems::mountRootMatchingRespectsPathComponentBoundaries()
{
    const QString root = QStringLiteral("/home/alice/Outpost Drive");

    QVERIFY(isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive"), root));
    QVERIFY(isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive/"), root));
    QVERIFY(isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive/Notes/a.md"), root));
    QVERIFY(isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive/Notes/../Docs/b.pdf"), root));

    QVERIFY(!isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive Extra/a.md"), root));
    QVERIFY(!isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive/../Secrets/a.md"), root));
    QVERIFY(!isPathUnderMountRoot(QStringLiteral("/home/alice/Documents/a.md"), root));
    QVERIFY(!isPathUnderMountRoot(QString(), root));
    QVERIFY(!isPathUnderMountRoot(QStringLiteral("/home/alice/Outpost Drive/a.md"), QString()));
}

void TestIpcAndEmblems::asyncHandshakeCachesMountRootsAndIgnoresOutsidePaths()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    server.setMountpoint(QStringLiteral("/home/alice/Outpost Drive"));
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);

    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);

    QVERIFY(rootsSpy.wait(2000));
    QVERIFY(client.isConnected());
    QVERIFY(client.isMounted());
    QCOMPARE(client.mountRoots(), QStringList{QStringLiteral("/home/alice/Outpost Drive")});

    QTRY_VERIFY_WITH_TIMEOUT(
        server.countRequests(QStringLiteral("get_status")) >= 1
            && server.countRequests(QStringLiteral("register_roots")) >= 1
            && server.countRequests(QStringLiteral("subscribe")) >= 1,
        2000);

    // Mount-root fast path: unrelated paths must trigger ZERO IPC calls.
    server.clearRequests();
    QVERIFY(!client.isPathInMount(QStringLiteral("/etc/hosts")));
    QVERIFY(!client.isPathInMount(QStringLiteral("/home/alice/Documents/file.txt")));
    QVERIFY(!client.isPathInMount(QStringLiteral("/home/alice/Outpost Drive Extra/file.txt")));
    client.requestStatus(QStringLiteral("/etc/hosts"));
    client.requestStatus(QStringLiteral("/home/alice/Documents/file.txt"));
    client.requestStatus(QStringLiteral("/home/alice/Outpost Drive Extra/file.txt"));

    const QString inMountFile = QStringLiteral("/home/alice/Outpost Drive/Notes/todo.md");
    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(inMountFile);
    QVERIFY(statusSpy.wait(2000));

    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 1);
    for (const auto &req : server.requests()) {
        if (req.method == QLatin1String("get_status_batch")) {
            const QJsonArray paths = req.params.value(QStringLiteral("paths")).toArray();
            QCOMPARE(paths.size(), 1);
            QCOMPARE(paths.at(0).toString(), inMountFile);
        }
    }
}

void TestIpcAndEmblems::batchedStatusQueriesAndLivePushInvalidation()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    server.setMountpoint(mount);

    const QString fileA = mount + QStringLiteral("/a.md");
    const QString fileB = mount + QStringLiteral("/b.md");
    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_a"), QStringLiteral("file"), false, false, false});
    server.setPathEntry(fileB, MockPathEntry{QStringLiteral("cached"), QStringLiteral("id_b"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(10);
    client.setRefreshThrottleMs(5);

    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));
    server.clearRequests();

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(fileA);
    client.requestStatus(fileB);

    QTRY_COMPARE_WITH_TIMEOUT(statusSpy.count(), 2, 2000);
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 1);

    const auto stA = client.cachedStatus(fileA);
    QVERIFY(stA.has_value());
    QCOMPARE(stA->syncState, PathSyncState::OnlineOnly);
    QCOMPARE(stA->emblem, QStringLiteral("emblem-outpost-online-only"));

    const auto stB = client.cachedStatus(fileB);
    QVERIFY(stB.has_value());
    QCOMPARE(stB->syncState, PathSyncState::Cached);
    QVERIFY(stB->emblem.isEmpty());

    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_a"), QStringLiteral("file"), true, false, false});
    statusSpy.clear();
    server.pushEvent(
        QStringLiteral("item_status_changed"),
        QJsonObject{
            {QStringLiteral("state_token"), 2},
            {QStringLiteral("paths"), QJsonArray{fileA}},
        });

    QVERIFY(statusSpy.wait(2000));
    const auto updatedA = client.cachedStatus(fileA);
    QVERIFY(updatedA.has_value());
    QCOMPARE(updatedA->syncState, PathSyncState::AvailableOffline);
    QCOMPARE(updatedA->emblem, QStringLiteral("emblem-outpost-available-offline"));
    QVERIFY(updatedA->availableOffline);
}

void TestIpcAndEmblems::statusChangedWithSameTokenStillRefreshesTrackedPaths()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString fileA = mount + QStringLiteral("/movie.mp4");
    server.setMountpoint(mount);
    server.setStateToken(7);
    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("downloading"), QStringLiteral("id_m"), QStringLiteral("file"), true, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(10);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(fileA);
    QVERIFY(statusSpy.wait(2000));
    QCOMPARE(client.cachedStatus(fileA)->syncState, PathSyncState::Downloading);

    // Daemon completes download and emits status_changed WITHOUT bumping state_token (still 7).
    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_m"), QStringLiteral("file"), true, false, false});
    statusSpy.clear();
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("idle")},
            {QStringLiteral("mounted"), true},
            {QStringLiteral("state_token"), 7},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 0},
        });

    QVERIFY(statusSpy.wait(2000));
    QCOMPARE(client.cachedStatus(fileA)->syncState, PathSyncState::AvailableOffline);
}

void TestIpcAndEmblems::resyncRequiredAndUnmountClearRefreshesCachedPaths()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    server.setMountpoint(mount);
    const QString fileA = mount + QStringLiteral("/report.pdf");
    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("downloading"), QStringLiteral("id_r"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(fileA);
    QVERIFY(statusSpy.wait(2000));
    QCOMPARE(client.cachedStatus(fileA)->syncState, PathSyncState::Downloading);

    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_r"), QStringLiteral("file"), false, false, true});
    statusSpy.clear();
    QSignalSpy resyncSpy(&client, &OutpostDriveIpcClient::resyncRequested);
    server.pushEvent(QStringLiteral("resync_required"), QJsonObject{{QStringLiteral("skipped"), 12}});

    QVERIFY(resyncSpy.wait(2000));
    QTRY_COMPARE_WITH_TIMEOUT(client.cachedStatus(fileA)->syncState, PathSyncState::Conflict, 2000);
    QCOMPARE(client.cachedStatus(fileA)->emblem, QStringLiteral("emblem-outpost-conflict"));

    statusSpy.clear();
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("locked")},
            {QStringLiteral("mounted"), false},
            {QStringLiteral("state_token"), 5},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 0},
        });
    QVERIFY(statusSpy.wait(2000));
    QVERIFY(!client.isMounted());
    QVERIFY(!client.cachedStatus(fileA).has_value());
}

void TestIpcAndEmblems::unmountWithInFlightBatchDiscardsStaleReply()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString fileA = mount + QStringLiteral("/inflight.md");
    server.setMountpoint(mount);
    server.setPathEntry(fileA, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_if"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    // Hold get_status_batch reply in flight while daemon unmounts.
    server.setDeferStatusBatchReplies(true);
    server.clearRequests();
    client.requestStatus(fileA);
    QTRY_COMPARE_WITH_TIMEOUT(server.countRequests(QStringLiteral("get_status_batch")), 1, 2000);

    // Daemon unmounts BEFORE replying to the in-flight batch.
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("signed_out")},
            {QStringLiteral("mounted"), false},
            {QStringLiteral("state_token"), 9},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 0},
        });
    QTRY_VERIFY_WITH_TIMEOUT(!client.isMounted(), 2000);

    // Now release the stale in-flight batch reply -> must be ignored!
    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    server.flushDeferredStatusBatchReplies();
    QCoreApplication::processEvents();
    QVERIFY(!client.cachedStatus(fileA).has_value());
    QCOMPARE(statusSpy.count(), 0);

    // New requestStatus while unmounted must send ZERO get_status_batch requests.
    server.clearRequests();
    client.requestStatus(fileA);
    QCoreApplication::processEvents();
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 0);
}

void TestIpcAndEmblems::oversizedInboundFrameTriggersBoundedRecovery()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setReconnectBackoffMs(20, 80);

    QSignalSpy connectedSpy(&client, &OutpostDriveIpcClient::connectedChanged);
    QSignalSpy errorSpy(&client, &OutpostDriveIpcClient::protocolError);

    QVERIFY(connectedSpy.wait(2000));
    QVERIFY(client.isConnected());
    QTRY_COMPARE_WITH_TIMEOUT(server.clientCount(), 1, 2000);

    const QByteArray huge(OutpostDriveIpcClient::kMaxFrameBytes + 128, 'x');
    server.sendRawBytes(huge);

    QVERIFY(errorSpy.wait(2000));
    QTRY_VERIFY_WITH_TIMEOUT(client.isConnected(), 2000);
}

void TestIpcAndEmblems::reconnectsAutomaticallyAndHandlesLowerDaemonToken()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    OutpostDriveIpcClient client(sockPath);
    client.setReconnectBackoffMs(20, 80);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(5);

    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);

    MockIpcServer server;
    server.setMountpoint(QStringLiteral("/home/alice/Outpost Drive"));
    server.setStateToken(50);
    QVERIFY(server.listen(sockPath));

    QVERIFY(rootsSpy.wait(2000));
    QVERIFY(client.isConnected());

    const QString filePath = QStringLiteral("/home/alice/Outpost Drive/reconn.md");
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_rec"), QStringLiteral("file"), false, false, false});
    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(filePath);
    QVERIFY(statusSpy.wait(2000));
    QCOMPARE(client.cachedStatus(filePath)->syncState, PathSyncState::OnlineOnly);

    // Simulate daemon restart: token resets back to 1 (lower than prior 50)!
    server.setStateToken(1);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_rec"), QStringLiteral("file"), true, false, false});
    statusSpy.clear();
    server.disconnectClients();
    QTRY_VERIFY_WITH_TIMEOUT(!client.isConnected(), 2000);
    QVERIFY(!client.cachedStatus(filePath).has_value());

    // After automatic reconnect, tracked paths refresh cleanly.
    QTRY_VERIFY_WITH_TIMEOUT(client.isConnected(), 2000);
    QTRY_VERIFY_WITH_TIMEOUT(
        client.cachedStatus(filePath).has_value()
            && client.cachedStatus(filePath)->syncState == PathSyncState::AvailableOffline,
        2000);

    // Subsequent status_changed with token=2 (still < old 50) MUST still refresh!
    server.setStateToken(2);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("conflict"), QStringLiteral("id_rec"), QStringLiteral("file"), true, false, true});
    server.pushEvent(
        QStringLiteral("status_changed"),
        QJsonObject{
            {QStringLiteral("state"), QStringLiteral("idle")},
            {QStringLiteral("mounted"), true},
            {QStringLiteral("state_token"), 2},
            {QStringLiteral("pending_changes_count"), 0},
            {QStringLiteral("conflicts_count"), 1},
        });
    QTRY_COMPARE_WITH_TIMEOUT(client.cachedStatus(filePath)->syncState, PathSyncState::Conflict, 2000);
}

void TestIpcAndEmblems::largeBatch2048LongPathsChunksBelowMaxFrameLimit()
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

    QSignalSpy protocolErrSpy(&client, &OutpostDriveIpcClient::protocolError);

    // Build 2048 long paths (~220 bytes each -> one unchunked reply would exceed 1 MiB).
    const QString longSegment = QString(180, QLatin1Char('a'));
    QStringList paths;
    paths.reserve(2048);
    for (int i = 0; i < 2048; ++i) {
        paths.append(mount + QLatin1Char('/') + longSegment + QStringLiteral("/file_%1.txt").arg(i));
    }

    client.requestStatuses(paths);

    // Wait for first and last path to land in cache with zero protocol errors.
    QTRY_VERIFY_WITH_TIMEOUT(
        client.cachedStatus(paths.first()).has_value()
            && client.cachedStatus(paths.last()).has_value(),
        5000);
    QCOMPARE(protocolErrSpy.count(), 0);
    QVERIFY(client.isConnected());

    const int batchCount = server.countRequests(QStringLiteral("get_status_batch"));
    QVERIFY2(batchCount >= 8, qPrintable(QStringLiteral("Expected >= 8 chunked batches, got %1").arg(batchCount)));
    for (const auto &req : server.requests()) {
        if (req.method == QLatin1String("get_status_batch")) {
            const qsizetype n = req.params.value(QStringLiteral("paths")).toArray().size();
            QVERIFY(n > 0 && n <= OutpostDriveIpcClient::kStatusBatchMaxPaths);
        }
    }
}

void TestIpcAndEmblems::untrackedPushPathsIgnoredAndBurstWildcardRefreshesThrottled()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString viewedPath = mount + QStringLiteral("/viewed.md");
    const QString unviewedPath = mount + QStringLiteral("/background-folder/other.md");
    server.setMountpoint(mount);
    server.setPathEntry(viewedPath, MockPathEntry{QStringLiteral("online_only"), QStringLiteral("id_v"), QStringLiteral("file"), false, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(40);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(viewedPath);
    QVERIFY(statusSpy.wait(2000));
    server.clearRequests();

    // Push item_status_changed for a path Dolphin never asked about -> zero get_status_batch!
    server.pushEvent(
        QStringLiteral("item_status_changed"),
        QJsonObject{
            {QStringLiteral("state_token"), 2},
            {QStringLiteral("paths"), QJsonArray{unviewedPath}},
        });

    // Now burst 10 wildcard status_changed events -> coalesced into a single refresh!
    server.setPathEntry(viewedPath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_v"), QStringLiteral("file"), true, false, false});
    for (int i = 0; i < 10; ++i) {
        server.pushEvent(
            QStringLiteral("status_changed"),
            QJsonObject{
                {QStringLiteral("state"), QStringLiteral("syncing")},
                {QStringLiteral("mounted"), true},
                {QStringLiteral("state_token"), 3 + i},
                {QStringLiteral("pending_changes_count"), 10 - i},
                {QStringLiteral("conflicts_count"), 0},
            });
    }

    QTRY_COMPARE_WITH_TIMEOUT(client.cachedStatus(viewedPath)->syncState, PathSyncState::AvailableOffline, 2000);
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 1);
    // Confirm the unviewed path was never queried.
    for (const auto &req : server.requests()) {
        if (req.method == QLatin1String("get_status_batch")) {
            const QJsonArray sent = req.params.value(QStringLiteral("paths")).toArray();
            QCOMPARE(sent.size(), 1);
            QCOMPARE(sent.at(0).toString(), viewedPath);
        }
    }
}

void TestIpcAndEmblems::performActionRoundtripChunkingTimeoutAndErrorHandling()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString docPath = mount + QStringLiteral("/spec.md");
    server.setMountpoint(mount);
    server.setShareUrlForPath(docPath, QStringLiteral("https://outpost.example/s/abc123"));
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setRequestTimeoutMs(100);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    // 1. Success case: copy_share_link returns share_url.
    bool gotSuccess = false;
    ActionResult successResult;
    client.performAction(QStringLiteral("copy_share_link"), {docPath}, [&](const ActionResult &res) {
        gotSuccess = true;
        successResult = res;
    });
    QTRY_VERIFY_WITH_TIMEOUT(gotSuccess, 2000);
    QVERIFY(successResult.ok);
    QCOMPARE(successResult.shareUrl, QStringLiteral("https://outpost.example/s/abc123"));

    // 2. Error case: server returns structured error.
    server.setNextPerformActionError(QStringLiteral("offline"), QStringLiteral("Cannot create share link while offline"));
    bool gotError = false;
    ActionResult errorResult;
    client.performAction(QStringLiteral("copy_share_link"), {docPath}, [&](const ActionResult &res) {
        gotError = true;
        errorResult = res;
    });
    QTRY_VERIFY_WITH_TIMEOUT(gotError, 2000);
    QVERIFY(!errorResult.ok);
    QCOMPARE(errorResult.errorCode, QStringLiteral("offline"));
    QCOMPARE(errorResult.errorMessage, QStringLiteral("Cannot create share link while offline"));

    // 3. Chunking case: >2048 paths must send multiple chunks and aggregate affected count.
    server.clearRequests();
    QStringList manyPaths;
    manyPaths.reserve(2100);
    for (int i = 0; i < 2100; ++i) {
        manyPaths.append(mount + QStringLiteral("/bulk_%1.txt").arg(i));
    }
    bool gotChunked = false;
    ActionResult chunkedResult;
    client.performAction(QStringLiteral("make_available_offline"), manyPaths, [&](const ActionResult &res) {
        gotChunked = true;
        chunkedResult = res;
    });
    QTRY_VERIFY_WITH_TIMEOUT(gotChunked, 2000);
    QVERIFY(chunkedResult.ok);
    QCOMPARE(chunkedResult.affected, 2100);
    QCOMPARE(server.countRequests(QStringLiteral("perform_action")), 2);

    // 4. Timeout case: unanswered perform_action times out cleanly without blocking UI.
    server.setDeferPerformActionReplies(true);
    bool gotTimeout = false;
    ActionResult timeoutResult;
    client.performAction(QStringLiteral("free_up_space"), {docPath}, [&](const ActionResult &res) {
        gotTimeout = true;
        timeoutResult = res;
    });
    QTRY_VERIFY_WITH_TIMEOUT(gotTimeout, 2000);
    QVERIFY(!timeoutResult.ok);
    QCOMPARE(timeoutResult.errorCode, QStringLiteral("timeout"));
}

void TestIpcAndEmblems::failedStatusBatchRetriesOnce()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());
    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");

    MockIpcServer server;
    const QString mount = QStringLiteral("/home/alice/Outpost Drive");
    const QString filePath = mount + QStringLiteral("/retry.md");
    server.setMountpoint(mount);
    server.setPathEntry(filePath, MockPathEntry{QStringLiteral("available_offline"), QStringLiteral("id_rt"), QStringLiteral("file"), true, false, false});
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    client.setBatchDelayMs(1);
    client.setRefreshThrottleMs(15);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    // Inject a single transient get_status_batch error -> client must retry once and succeed.
    server.clearRequests();
    server.setNextStatusBatchError(QStringLiteral("busy"), QStringLiteral("temporary busy"));
    QSignalSpy statusSpy(&client, &OutpostDriveIpcClient::pathStatusChanged);
    client.requestStatus(filePath);

    QVERIFY(statusSpy.wait(2000));
    QCOMPARE(client.cachedStatus(filePath)->syncState, PathSyncState::AvailableOffline);
    QCOMPARE(server.countRequests(QStringLiteral("get_status_batch")), 2);
}

void TestIpcAndEmblems::symlinkedMountRootMatchesCanonicalPath()
{
    QTemporaryDir tmp;
    QVERIFY(tmp.isValid());

    const QString realMount = tmp.path() + QStringLiteral("/real-drive");
    const QString linkMount = tmp.path() + QStringLiteral("/Outpost Drive");
    QVERIFY(QDir().mkpath(realMount));
    QVERIFY(QFile::link(realMount, linkMount));

    const QString sockPath = tmp.path() + QStringLiteral("/ipc.sock");
    MockIpcServer server;
    server.setMountpoint(linkMount);
    QVERIFY(server.listen(sockPath));

    OutpostDriveIpcClient client(sockPath);
    QSignalSpy rootsSpy(&client, &OutpostDriveIpcClient::mountRootsChanged);
    QVERIFY(rootsSpy.wait(2000));

    QVERIFY(client.isPathInMount(linkMount + QStringLiteral("/doc.md")));
    QVERIFY(client.isPathInMount(realMount + QStringLiteral("/doc.md")));
}

QTEST_MAIN(TestIpcAndEmblems)
#include "test_ipc_and_emblems.moc"

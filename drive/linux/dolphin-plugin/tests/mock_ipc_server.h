#pragma once

#include <QHash>
#include <QJsonArray>
#include <QJsonObject>
#include <QLocalServer>
#include <QLocalSocket>
#include <QObject>
#include <QPointer>
#include <QString>
#include <QStringList>
#include <QVector>

namespace OutpostDriveTest {

struct RecordedRequest {
    QString id;
    QString method;
    QJsonObject params;
};

struct MockPathEntry {
    QString syncState = QStringLiteral("online_only");
    QString itemId = QStringLiteral("drv_item_1");
    QString kind = QStringLiteral("file");
    bool availableOffline = false;
    bool hasPendingChanges = false;
    bool hasConflict = false;
};

/// Real Unix-domain QLocalServer implementing the outpost-drive-ipc v1 NDJSON
/// protocol for deterministic offscreen QtTest integration testing.
class MockIpcServer : public QObject
{
    Q_OBJECT

public:
    explicit MockIpcServer(QObject *parent = nullptr);
    ~MockIpcServer() override;

    bool listen(const QString &socketPath);
    void closeAll();
    void disconnectClients();

    QString socketPath() const { return m_socketPath; }
    int clientCount() const { return m_clients.size(); }

    void setMountpoint(const QString &mountpoint) { m_mountpoint = mountpoint; }
    QString mountpoint() const { return m_mountpoint; }

    void setMounted(bool mounted) { m_mounted = mounted; }
    void setStateToken(quint64 token) { m_stateToken = token; }
    quint64 stateToken() const { return m_stateToken; }

    void setPathEntry(const QString &path, const MockPathEntry &entry);
    void removePathEntry(const QString &path);

    void setShareUrlForPath(const QString &path, const QString &url);
    void setNextPerformActionError(const QString &code, const QString &message);
    void setNextPerformActionAffected(int affected) { m_nextAffectedOverride = affected; }
    void setNextStatusBatchError(const QString &code, const QString &message);
    void setDeferPerformActionReplies(bool defer) { m_deferPerformActionReplies = defer; }
    void setDeferStatusBatchReplies(bool defer) { m_deferStatusBatchReplies = defer; }
    void flushDeferredPerformActionReplies();
    void flushDeferredStatusBatchReplies();

    const QVector<RecordedRequest> &requests() const { return m_requests; }
    int countRequests(const QString &method) const;
    void clearRequests() { m_requests.clear(); }

    /// Broadcasts a raw NDJSON push event to all connected clients.
    void pushEvent(const QString &eventName, const QJsonObject &data);

    /// Writes arbitrary raw bytes to all connected clients (e.g., to test oversized frames).
    void sendRawBytes(const QByteArray &bytes);

Q_SIGNALS:
    void clientConnected();
    void requestReceived(const QString &method, const QJsonObject &params);

private Q_SLOTS:
    void onNewConnection();
    void onClientReadyRead();
    void onClientDisconnected();

private:
    void handleLine(QLocalSocket *client, const QByteArray &line);
    void sendJson(QLocalSocket *client, const QJsonObject &obj);
    QJsonObject buildStatusBatchResponse(const QString &id, const QJsonObject &params);
    QJsonObject buildPerformActionResponse(const QString &id, const QJsonObject &params);

    QLocalServer m_server;
    QString m_socketPath;
    QString m_mountpoint = QStringLiteral("/home/alice/Outpost Drive");
    bool m_mounted = true;
    quint64 m_stateToken = 1;
    quint64 m_eventSeq = 0;

    QHash<QString, MockPathEntry> m_entries;
    QHash<QString, QString> m_shareUrls;
    QString m_nextErrorCode;
    QString m_nextErrorMessage;
    int m_nextAffectedOverride = -1;
    QString m_nextStatusBatchErrorCode;
    QString m_nextStatusBatchErrorMessage;
    bool m_deferPerformActionReplies = false;
    bool m_deferStatusBatchReplies = false;

    struct DeferredReply {
        QPointer<QLocalSocket> client;
        QJsonObject response;
    };
    QVector<DeferredReply> m_deferredReplies;
    QVector<DeferredReply> m_deferredBatchReplies;

    QVector<QLocalSocket *> m_clients;
    QHash<QLocalSocket *, QByteArray> m_buffers;
    QVector<RecordedRequest> m_requests;
};

} // namespace OutpostDriveTest

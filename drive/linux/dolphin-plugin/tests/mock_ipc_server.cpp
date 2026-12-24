#include "mock_ipc_server.h"

#include "outpost_drive_emblems.h"

#include <QFile>
#include <QJsonDocument>
#include <QPointer>

namespace OutpostDriveTest {

MockIpcServer::MockIpcServer(QObject *parent)
    : QObject(parent)
{
    connect(&m_server, &QLocalServer::newConnection, this, &MockIpcServer::onNewConnection);
}

MockIpcServer::~MockIpcServer()
{
    closeAll();
}

bool MockIpcServer::listen(const QString &socketPath)
{
    m_socketPath = socketPath;
    QLocalServer::removeServer(socketPath);
    QFile::remove(socketPath);
    return m_server.listen(socketPath);
}

void MockIpcServer::closeAll()
{
    disconnectClients();
    if (m_server.isListening()) {
        m_server.close();
    }
    if (!m_socketPath.isEmpty()) {
        QLocalServer::removeServer(m_socketPath);
        QFile::remove(m_socketPath);
    }
}

void MockIpcServer::disconnectClients()
{
    const auto clients = m_clients;
    m_clients.clear();
    m_buffers.clear();
    m_deferredReplies.clear();
    m_deferredBatchReplies.clear();
    for (QLocalSocket *client : clients) {
        if (client) {
            client->disconnect(this);
            client->abort();
            client->deleteLater();
        }
    }
}

void MockIpcServer::setPathEntry(const QString &path, const MockPathEntry &entry)
{
    m_entries.insert(OutpostDrive::normalizeLocalPath(path), entry);
}

void MockIpcServer::removePathEntry(const QString &path)
{
    m_entries.remove(OutpostDrive::normalizeLocalPath(path));
}

void MockIpcServer::setShareUrlForPath(const QString &path, const QString &url)
{
    m_shareUrls.insert(OutpostDrive::normalizeLocalPath(path), url);
}

void MockIpcServer::setNextPerformActionError(const QString &code, const QString &message)
{
    m_nextErrorCode = code;
    m_nextErrorMessage = message;
}

void MockIpcServer::setNextStatusBatchError(const QString &code, const QString &message)
{
    m_nextStatusBatchErrorCode = code;
    m_nextStatusBatchErrorMessage = message;
}

void MockIpcServer::flushDeferredPerformActionReplies()
{
    const auto replies = m_deferredReplies;
    m_deferredReplies.clear();
    for (const auto &item : replies) {
        if (item.client && item.client->state() == QLocalSocket::ConnectedState) {
            sendJson(item.client, item.response);
        }
    }
}

void MockIpcServer::flushDeferredStatusBatchReplies()
{
    const auto replies = m_deferredBatchReplies;
    m_deferredBatchReplies.clear();
    for (const auto &item : replies) {
        if (item.client && item.client->state() == QLocalSocket::ConnectedState) {
            sendJson(item.client, item.response);
        }
    }
}

int MockIpcServer::countRequests(const QString &method) const
{
    int count = 0;
    for (const auto &req : m_requests) {
        if (req.method == method) {
            ++count;
        }
    }
    return count;
}

void MockIpcServer::pushEvent(const QString &eventName, const QJsonObject &data)
{
    ++m_eventSeq;
    QJsonObject envelope;
    envelope.insert(QStringLiteral("v"), 1);
    envelope.insert(QStringLiteral("seq"), static_cast<qint64>(m_eventSeq));
    envelope.insert(QStringLiteral("event"), eventName);
    envelope.insert(QStringLiteral("data"), data);
    for (QLocalSocket *client : std::as_const(m_clients)) {
        if (client && client->state() == QLocalSocket::ConnectedState) {
            sendJson(client, envelope);
        }
    }
}

void MockIpcServer::sendRawBytes(const QByteArray &bytes)
{
    for (QLocalSocket *client : std::as_const(m_clients)) {
        if (client && client->state() == QLocalSocket::ConnectedState) {
            client->write(bytes);
            client->flush();
        }
    }
}

void MockIpcServer::onNewConnection()
{
    while (QLocalSocket *client = m_server.nextPendingConnection()) {
        m_clients.append(client);
        m_buffers.insert(client, QByteArray());
        connect(client, &QLocalSocket::readyRead, this, &MockIpcServer::onClientReadyRead);
        connect(client, &QLocalSocket::disconnected, this, &MockIpcServer::onClientDisconnected);
        Q_EMIT clientConnected();
    }
}

void MockIpcServer::onClientReadyRead()
{
    auto *client = qobject_cast<QLocalSocket *>(sender());
    if (!client) {
        return;
    }
    QByteArray &buf = m_buffers[client];
    buf.append(client->readAll());
    while (true) {
        const qsizetype nl = buf.indexOf('\n');
        if (nl < 0) {
            break;
        }
        const QByteArray line = buf.left(nl);
        buf.remove(0, nl + 1);
        if (!line.trimmed().isEmpty()) {
            handleLine(client, line);
        }
    }
}

void MockIpcServer::onClientDisconnected()
{
    auto *client = qobject_cast<QLocalSocket *>(sender());
    if (!client) {
        return;
    }
    m_clients.removeAll(client);
    m_buffers.remove(client);
    client->deleteLater();
}

void MockIpcServer::sendJson(QLocalSocket *client, const QJsonObject &obj)
{
    QByteArray payload = QJsonDocument(obj).toJson(QJsonDocument::Compact);
    payload.append('\n');
    client->write(payload);
    client->flush();
}

QJsonObject MockIpcServer::buildStatusBatchResponse(const QString &id, const QJsonObject &params)
{
    QJsonObject resp;
    resp.insert(QStringLiteral("v"), 1);
    if (!id.isEmpty()) {
        resp.insert(QStringLiteral("id"), id);
    }

    if (!m_nextStatusBatchErrorCode.isEmpty()) {
        QJsonObject errObj;
        errObj.insert(QStringLiteral("code"), m_nextStatusBatchErrorCode);
        errObj.insert(QStringLiteral("message"), m_nextStatusBatchErrorMessage);
        m_nextStatusBatchErrorCode.clear();
        m_nextStatusBatchErrorMessage.clear();
        resp.insert(QStringLiteral("ok"), false);
        resp.insert(QStringLiteral("error"), errObj);
        return resp;
    }

    QJsonArray items;
    const QJsonArray paths = params.value(QStringLiteral("paths")).toArray();
    for (const QJsonValue &v : paths) {
        const QString rawPath = v.toString();
        const QString normPath = OutpostDrive::normalizeLocalPath(rawPath);
        QJsonObject entryObj;
        entryObj.insert(QStringLiteral("path"), normPath);

        if (!OutpostDrive::isPathUnderMountRoot(normPath, m_mountpoint)) {
            entryObj.insert(QStringLiteral("sync_state"), QStringLiteral("outside_mount"));
            entryObj.insert(QStringLiteral("display_label"), QStringLiteral("Not in Outpost Drive"));
            entryObj.insert(QStringLiteral("available_offline"), false);
            entryObj.insert(QStringLiteral("has_pending_changes"), false);
            entryObj.insert(QStringLiteral("has_conflict"), false);
        } else if (m_entries.contains(normPath)) {
            const MockPathEntry &e = m_entries[normPath];
            const auto parsedState = OutpostDrive::parsePathSyncState(e.syncState);
            const QString emblem = OutpostDrive::emblemNameForState(parsedState);
            entryObj.insert(QStringLiteral("sync_state"), e.syncState);
            entryObj.insert(QStringLiteral("display_label"), e.syncState);
            if (!emblem.isEmpty()) {
                entryObj.insert(QStringLiteral("emblem"), emblem);
            }
            if (!e.itemId.isEmpty()) {
                entryObj.insert(QStringLiteral("item_id"), e.itemId);
            }
            if (!e.kind.isEmpty()) {
                entryObj.insert(QStringLiteral("kind"), e.kind);
            }
            entryObj.insert(QStringLiteral("available_offline"), e.availableOffline);
            entryObj.insert(QStringLiteral("has_pending_changes"), e.hasPendingChanges);
            entryObj.insert(QStringLiteral("has_conflict"), e.hasConflict);
        } else {
            entryObj.insert(QStringLiteral("sync_state"), QStringLiteral("online_only"));
            entryObj.insert(QStringLiteral("display_label"), QStringLiteral("Online only"));
            entryObj.insert(QStringLiteral("emblem"), QStringLiteral("emblem-outpost-online-only"));
            entryObj.insert(QStringLiteral("available_offline"), false);
            entryObj.insert(QStringLiteral("has_pending_changes"), false);
            entryObj.insert(QStringLiteral("has_conflict"), false);
        }
        items.append(entryObj);
    }

    QJsonObject result;
    result.insert(QStringLiteral("mountpoint"), m_mountpoint);
    result.insert(QStringLiteral("state_token"), static_cast<qint64>(m_stateToken));
    result.insert(QStringLiteral("items"), items);

    resp.insert(QStringLiteral("ok"), true);
    resp.insert(QStringLiteral("result"), result);
    return resp;
}

QJsonObject MockIpcServer::buildPerformActionResponse(const QString &id, const QJsonObject &params)
{
    if (!m_nextErrorCode.isEmpty()) {
        QJsonObject errObj;
        errObj.insert(QStringLiteral("code"), m_nextErrorCode);
        errObj.insert(QStringLiteral("message"), m_nextErrorMessage);
        m_nextErrorCode.clear();
        m_nextErrorMessage.clear();

        QJsonObject resp;
        resp.insert(QStringLiteral("v"), 1);
        resp.insert(QStringLiteral("id"), id);
        resp.insert(QStringLiteral("ok"), false);
        resp.insert(QStringLiteral("error"), errObj);
        return resp;
    }

    const QString action = params.value(QStringLiteral("action")).toString();
    const QJsonArray paths = params.value(QStringLiteral("paths")).toArray();

    int affected = static_cast<int>(paths.size());
    if (m_nextAffectedOverride >= 0) {
        affected = m_nextAffectedOverride;
        m_nextAffectedOverride = -1;
    }

    QJsonObject result;
    result.insert(QStringLiteral("action"), action);
    result.insert(QStringLiteral("affected"), affected);

    if (action == QLatin1String("copy_share_link") && !paths.isEmpty()) {
        const QString firstPath = OutpostDrive::normalizeLocalPath(paths.at(0).toString());
        if (m_shareUrls.contains(firstPath)) {
            const QString shareUrl = m_shareUrls.value(firstPath);
            if (!shareUrl.isEmpty()) {
                result.insert(QStringLiteral("share_url"), shareUrl);
            }
        } else {
            result.insert(QStringLiteral("share_url"), QStringLiteral("https://outpost.example/s/default-token"));
        }
    }

    QJsonObject resp;
    resp.insert(QStringLiteral("v"), 1);
    resp.insert(QStringLiteral("id"), id);
    resp.insert(QStringLiteral("ok"), true);
    resp.insert(QStringLiteral("result"), result);
    return resp;
}

void MockIpcServer::handleLine(QLocalSocket *client, const QByteArray &line)
{
    QJsonParseError err;
    const QJsonDocument doc = QJsonDocument::fromJson(line, &err);
    if (err.error != QJsonParseError::NoError || !doc.isObject()) {
        return;
    }

    const QJsonObject obj = doc.object();
    const QString id = obj.value(QStringLiteral("id")).toString();
    const QString method = obj.value(QStringLiteral("method")).toString();
    const QJsonObject params = obj.value(QStringLiteral("params")).toObject();

    m_requests.append(RecordedRequest{id, method, params});
    Q_EMIT requestReceived(method, params);

    QJsonObject resp;
    resp.insert(QStringLiteral("v"), 1);
    if (!id.isEmpty()) {
        resp.insert(QStringLiteral("id"), id);
    }

    if (method == QLatin1String("get_status")) {
        QJsonObject syncObj;
        syncObj.insert(QStringLiteral("state"), QStringLiteral("idle"));
        syncObj.insert(QStringLiteral("online"), true);
        syncObj.insert(QStringLiteral("paused"), false);
        syncObj.insert(QStringLiteral("cursor_seq"), 1);
        syncObj.insert(QStringLiteral("pending_changes_count"), 0);
        syncObj.insert(QStringLiteral("active_transfers"), 0);
        syncObj.insert(QStringLiteral("conflicts_count"), 0);
        syncObj.insert(QStringLiteral("state_token"), static_cast<qint64>(m_stateToken));

        QJsonObject result;
        result.insert(QStringLiteral("daemon_pid"), 1234);
        result.insert(QStringLiteral("version"), QStringLiteral("0.1.0"));
        result.insert(QStringLiteral("mountpoint"), m_mountpoint);
        result.insert(QStringLiteral("mounted"), m_mounted);
        result.insert(QStringLiteral("sync"), syncObj);

        resp.insert(QStringLiteral("ok"), true);
        resp.insert(QStringLiteral("result"), result);
        sendJson(client, resp);
        return;
    }

    if (method == QLatin1String("register_roots")) {
        QJsonObject result;
        result.insert(QStringLiteral("client_id"), params.value(QStringLiteral("client_id")).toString());
        result.insert(QStringLiteral("registered"), params.value(QStringLiteral("roots")).toArray());
        result.insert(QStringLiteral("mountpoint"), m_mountpoint);

        resp.insert(QStringLiteral("ok"), true);
        resp.insert(QStringLiteral("result"), result);
        sendJson(client, resp);
        return;
    }

    if (method == QLatin1String("subscribe")) {
        QJsonObject result;
        result.insert(QStringLiteral("subscribed"), params.value(QStringLiteral("events")).toArray());
        result.insert(QStringLiteral("current_seq"), static_cast<qint64>(m_eventSeq));

        resp.insert(QStringLiteral("ok"), true);
        resp.insert(QStringLiteral("result"), result);
        sendJson(client, resp);
        return;
    }

    if (method == QLatin1String("get_status_batch")) {
        const QJsonObject batchResp = buildStatusBatchResponse(id, params);
        if (m_deferStatusBatchReplies) {
            m_deferredBatchReplies.append(DeferredReply{QPointer<QLocalSocket>(client), batchResp});
        } else {
            sendJson(client, batchResp);
        }
        return;
    }

    if (method == QLatin1String("perform_action")) {
        const QJsonObject actionResp = buildPerformActionResponse(id, params);
        if (m_deferPerformActionReplies) {
            m_deferredReplies.append(DeferredReply{QPointer<QLocalSocket>(client), actionResp});
        } else {
            sendJson(client, actionResp);
        }
        return;
    }

    QJsonObject errObj;
    errObj.insert(QStringLiteral("code"), QStringLiteral("unknown_method"));
    errObj.insert(QStringLiteral("message"), QString(QStringLiteral("Unknown method: ") + method));
    resp.insert(QStringLiteral("ok"), false);
    resp.insert(QStringLiteral("error"), errObj);
    sendJson(client, resp);
}

} // namespace OutpostDriveTest

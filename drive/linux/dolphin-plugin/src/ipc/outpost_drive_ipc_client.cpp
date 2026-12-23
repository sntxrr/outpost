#include "outpost_drive_ipc_client.h"

#include <QClipboard>
#include <QCoreApplication>
#include <QDir>
#include <QGuiApplication>
#include <QJsonArray>
#include <QJsonDocument>
#include <QJsonObject>
#include <QPointer>

namespace OutpostDrive {

namespace {
constexpr auto kClientId = "dolphin-plugin";
constexpr int kIpcProtocolVersion = 1;
} // namespace

OutpostDriveIpcClient *OutpostDriveIpcClient::sharedInstance()
{
    static QPointer<OutpostDriveIpcClient> instance;
    if (!instance) {
        instance = new OutpostDriveIpcClient(resolveDefaultSocketPath(), QCoreApplication::instance());
    }
    return instance.data();
}

OutpostDriveIpcClient::OutpostDriveIpcClient(const QString &socketPath, QObject *parent)
    : QObject(parent)
    , m_socketPath(normalizeLocalPath(socketPath))
    , m_socket(this)
    , m_reconnectTimer(this)
    , m_batchTimer(this)
{
    qRegisterMetaType<OutpostDrive::PathStatus>();

    m_reconnectTimer.setSingleShot(true);
    m_batchTimer.setSingleShot(true);

    connect(&m_socket, &QLocalSocket::connected, this, &OutpostDriveIpcClient::onSocketConnected);
    connect(&m_socket, &QLocalSocket::disconnected, this, &OutpostDriveIpcClient::onSocketDisconnected);
    connect(&m_socket, &QLocalSocket::readyRead, this, &OutpostDriveIpcClient::onSocketReadyRead);
    connect(&m_socket, &QLocalSocket::errorOccurred, this, &OutpostDriveIpcClient::onSocketError);

    connect(&m_reconnectTimer, &QTimer::timeout, this, &OutpostDriveIpcClient::connectToDaemon);
    connect(&m_batchTimer, &QTimer::timeout, this, &OutpostDriveIpcClient::flushPendingBatch);

    if (!m_socketPath.isEmpty()) {
        QTimer::singleShot(0, this, &OutpostDriveIpcClient::connectToDaemon);
    }
}

OutpostDriveIpcClient::~OutpostDriveIpcClient()
{
    m_reconnectTimer.stop();
    m_batchTimer.stop();
    m_socket.disconnect(this);
    if (m_socket.state() != QLocalSocket::UnconnectedState) {
        m_socket.abort();
    }
}

bool OutpostDriveIpcClient::isConnected() const
{
    return m_socket.state() == QLocalSocket::ConnectedState;
}

bool OutpostDriveIpcClient::isPathInMount(const QString &localPath) const
{
    if (m_mountRoots.isEmpty() || localPath.isEmpty()) {
        return false;
    }
    const QString norm = normalizeLocalPath(localPath);
    for (const QString &root : m_mountRoots) {
        if (isPathUnderMountRoot(norm, root)) {
            return true;
        }
    }
    return false;
}

std::optional<PathStatus> OutpostDriveIpcClient::cachedStatus(const QString &localPath) const
{
    const QString norm = normalizeLocalPath(localPath);
    const auto it = m_statusCache.constFind(norm);
    if (it == m_statusCache.constEnd()) {
        return std::nullopt;
    }
    return it.value();
}

void OutpostDriveIpcClient::requestStatus(const QString &localPath)
{
    if (!isPathInMount(localPath)) {
        return;
    }
    enqueueBatchPaths({normalizeLocalPath(localPath)}, /*forceRefresh=*/false);
}

void OutpostDriveIpcClient::requestStatuses(const QStringList &localPaths)
{
    QStringList filtered;
    filtered.reserve(localPaths.size());
    for (const QString &p : localPaths) {
        if (isPathInMount(p)) {
            filtered.append(normalizeLocalPath(p));
        }
    }
    if (!filtered.isEmpty()) {
        enqueueBatchPaths(filtered, /*forceRefresh=*/false);
    }
}

void OutpostDriveIpcClient::performAction(const QString &actionId,
                                          const QStringList &localPaths,
                                          ActionCallback callback)
{
    QStringList inMount;
    inMount.reserve(localPaths.size());
    for (const QString &p : localPaths) {
        if (isPathInMount(p)) {
            inMount.append(normalizeLocalPath(p));
        }
    }

    if (inMount.isEmpty()) {
        if (callback) {
            ActionResult res;
            res.ok = false;
            res.action = actionId;
            res.errorCode = QStringLiteral("outside_mount");
            res.errorMessage = QStringLiteral("No selected paths are inside Outpost Drive");
            QTimer::singleShot(0, this, [cb = std::move(callback), res]() { cb(res); });
        }
        return;
    }

    if (!isConnected()) {
        if (callback) {
            ActionResult res;
            res.ok = false;
            res.action = actionId;
            res.errorCode = QStringLiteral("disconnected");
            res.errorMessage = QStringLiteral("Outpost Drive daemon is not connected");
            QTimer::singleShot(0, this, [cb = std::move(callback), res]() { cb(res); });
        }
        return;
    }

    QJsonArray pathArray;
    const qsizetype limit = qMin(inMount.size(), kMaxBatchPaths);
    for (qsizetype i = 0; i < limit; ++i) {
        pathArray.append(inMount.at(i));
    }

    QJsonObject params;
    params.insert(QStringLiteral("action"), actionId);
    params.insert(QStringLiteral("paths"), pathArray);

    PendingRequest meta;
    meta.kind = PendingRequestKind::PerformAction;
    meta.actionId = actionId;
    meta.actionCallback = std::move(callback);

    sendRequest(QStringLiteral("perform_action"), params, std::move(meta));
}

void OutpostDriveIpcClient::performCopyShareLink(
    const QString &localPath,
    std::function<void(const QString &errorMessage)> onError)
{
    QPointer<OutpostDriveIpcClient> self(this);
    performAction(
        QStringLiteral("copy_share_link"),
        {localPath},
        [self, onError = std::move(onError)](const ActionResult &res) {
            if (res.ok && !res.shareUrl.isEmpty()) {
                if (self && self->m_clipboardWriter) {
                    self->m_clipboardWriter(res.shareUrl);
                } else if (QClipboard *clipboard = QGuiApplication::clipboard()) {
                    clipboard->setText(res.shareUrl, QClipboard::Clipboard);
                }
                return;
            }
            if (onError) {
                const QString msg = !res.errorMessage.isEmpty()
                    ? res.errorMessage
                    : QStringLiteral("Could not create share link");
                onError(msg);
            }
        });
}

void OutpostDriveIpcClient::setReconnectBackoffMs(int initialMs, int maxMs)
{
    m_initialReconnectMs = qMax(10, initialMs);
    m_maxReconnectMs = qMax(m_initialReconnectMs, maxMs);
    m_currentReconnectMs = m_initialReconnectMs;
}

void OutpostDriveIpcClient::setBatchDelayMs(int delayMs)
{
    m_batchDelayMs = qMax(0, delayMs);
}

void OutpostDriveIpcClient::setClipboardWriter(ClipboardWriter writer)
{
    m_clipboardWriter = std::move(writer);
}

void OutpostDriveIpcClient::connectToDaemon()
{
    if (m_socketPath.isEmpty()) {
        return;
    }
    if (m_socket.state() == QLocalSocket::ConnectedState
        || m_socket.state() == QLocalSocket::ConnectingState) {
        return;
    }
    m_socket.connectToServer(m_socketPath);
}

void OutpostDriveIpcClient::onSocketConnected()
{
    m_reconnectTimer.stop();
    m_currentReconnectMs = m_initialReconnectMs;
    m_readBuffer.clear();
    m_pendingRequests.clear();
    m_inFlightBatchPaths.clear();
    m_registeredRootOnConnection.clear();

    // 1. Fetch daemon status & mountpoint.
    {
        PendingRequest meta;
        meta.kind = PendingRequestKind::GetStatus;
        sendRequest(QStringLiteral("get_status"), QJsonObject{}, std::move(meta));
    }

    // 2. Register roots (empty initially if unknown; daemon returns mountpoint).
    {
        QJsonArray rootsArr;
        for (const QString &r : std::as_const(m_mountRoots)) {
            rootsArr.append(r);
        }
        QJsonObject params;
        params.insert(QStringLiteral("client_id"), QString::fromLatin1(kClientId));
        params.insert(QStringLiteral("roots"), rootsArr);
        if (m_mountRoots.size() == 1) {
            m_registeredRootOnConnection = m_mountRoots.first();
        }
        PendingRequest meta;
        meta.kind = PendingRequestKind::RegisterRoots;
        sendRequest(QStringLiteral("register_roots"), params, std::move(meta));
    }

    // 3. Subscribe to live push invalidation events.
    {
        QJsonObject params;
        params.insert(
            QStringLiteral("events"),
            QJsonArray{
                QStringLiteral("item_status_changed"),
                QStringLiteral("status_changed"),
                QStringLiteral("conflicts_changed"),
                QStringLiteral("resync_required"),
            });
        PendingRequest meta;
        meta.kind = PendingRequestKind::Subscribe;
        sendRequest(QStringLiteral("subscribe"), params, std::move(meta));
    }

    Q_EMIT connectedChanged(true);

    if (!m_pendingBatchPaths.isEmpty() && !m_batchTimer.isActive()) {
        m_batchTimer.start(m_batchDelayMs);
    }
}

void OutpostDriveIpcClient::onSocketDisconnected()
{
    m_readBuffer.clear();
    m_inFlightBatchPaths.clear();
    m_registeredRootOnConnection.clear();
    m_mounted = false;
    clearCachedOverlays();
    failAllPendingActions(
        QStringLiteral("disconnected"),
        QStringLiteral("Outpost Drive daemon disconnected"));
    m_pendingRequests.clear();
    Q_EMIT connectedChanged(false);
    scheduleReconnect();
}

void OutpostDriveIpcClient::onSocketError(QLocalSocket::LocalSocketError)
{
    if (m_socket.state() != QLocalSocket::ConnectedState) {
        scheduleReconnect();
    }
}

void OutpostDriveIpcClient::onSocketReadyRead()
{
    while (m_socket.bytesAvailable() > 0) {
        const QByteArray chunk = m_socket.read(kMaxFrameBytes + 1);
        if (chunk.isEmpty()) {
            break;
        }
        m_readBuffer.append(chunk);

        while (true) {
            const qsizetype nl = m_readBuffer.indexOf('\n');
            if (nl < 0) {
                if (m_readBuffer.size() > kMaxFrameBytes) {
                    m_readBuffer.clear();
                    Q_EMIT protocolError(QStringLiteral("Inbound IPC frame exceeded maximum size"));
                    m_socket.abort();
                    return;
                }
                break;
            }
            if (nl > kMaxFrameBytes) {
                m_readBuffer.clear();
                Q_EMIT protocolError(QStringLiteral("Inbound IPC line exceeded maximum size"));
                m_socket.abort();
                return;
            }
            QByteArray line = m_readBuffer.left(nl);
            m_readBuffer.remove(0, nl + 1);
            if (line.endsWith('\r')) {
                line.chop(1);
            }
            if (!line.trimmed().isEmpty()) {
                handleInboundLine(line);
                if (m_socket.state() != QLocalSocket::ConnectedState) {
                    return;
                }
            }
        }
    }
}

QString OutpostDriveIpcClient::sendRequest(const QString &method,
                                           const QJsonObject &params,
                                           PendingRequest meta)
{
    if (!isConnected()) {
        return {};
    }
    ++m_nextRequestId;
    const QString id = QStringLiteral("dolphin-") + QString::number(m_nextRequestId);

    QJsonObject envelope;
    envelope.insert(QStringLiteral("v"), kIpcProtocolVersion);
    envelope.insert(QStringLiteral("id"), id);
    envelope.insert(QStringLiteral("method"), method);
    if (!params.isEmpty()) {
        envelope.insert(QStringLiteral("params"), params);
    }

    QByteArray line = QJsonDocument(envelope).toJson(QJsonDocument::Compact);
    line.append('\n');

    m_pendingRequests.insert(id, std::move(meta));
    m_socket.write(line);
    return id;
}

void OutpostDriveIpcClient::handleInboundLine(const QByteArray &line)
{
    QJsonParseError err;
    const QJsonDocument doc = QJsonDocument::fromJson(line, &err);
    if (err.error != QJsonParseError::NoError || !doc.isObject()) {
        return;
    }

    const QJsonObject obj = doc.object();
    if (obj.contains(QStringLiteral("event"))) {
        handlePushEvent(obj);
    } else if (obj.contains(QStringLiteral("ok"))) {
        handleResponse(obj);
    }
}

void OutpostDriveIpcClient::handleResponse(const QJsonObject &obj)
{
    const QString id = obj.value(QStringLiteral("id")).toString();
    if (id.isEmpty() || !m_pendingRequests.contains(id)) {
        return;
    }

    PendingRequest meta = m_pendingRequests.take(id);
    const bool ok = obj.value(QStringLiteral("ok")).toBool(false);

    switch (meta.kind) {
    case PendingRequestKind::GetStatus: {
        if (!ok) {
            return;
        }
        const QJsonObject result = obj.value(QStringLiteral("result")).toObject();
        const bool wasMounted = m_mounted;
        m_mounted = result.value(QStringLiteral("mounted")).toBool(false);
        updateMountpoint(result.value(QStringLiteral("mountpoint")).toString());

        const quint64 token = static_cast<quint64>(
            result.value(QStringLiteral("sync")).toObject().value(QStringLiteral("state_token")).toInteger(0));
        if (token > m_lastStateToken) {
            m_lastStateToken = token;
        }

        if (wasMounted && !m_mounted) {
            clearCachedOverlays();
        } else if (m_mounted && (!m_statusCache.isEmpty() || !m_trackedPaths.isEmpty())) {
            refreshAllCachedPaths();
        }
        break;
    }
    case PendingRequestKind::RegisterRoots: {
        if (!ok) {
            return;
        }
        const QJsonObject result = obj.value(QStringLiteral("result")).toObject();
        updateMountpoint(result.value(QStringLiteral("mountpoint")).toString());
        break;
    }
    case PendingRequestKind::Subscribe:
        break;
    case PendingRequestKind::GetStatusBatch: {
        for (const QString &p : std::as_const(meta.batchPaths)) {
            m_inFlightBatchPaths.remove(p);
        }
        if (!ok) {
            return;
        }
        const QJsonObject result = obj.value(QStringLiteral("result")).toObject();
        updateMountpoint(result.value(QStringLiteral("mountpoint")).toString());
        const quint64 token = static_cast<quint64>(result.value(QStringLiteral("state_token")).toInteger(0));
        if (token > m_lastStateToken) {
            m_lastStateToken = token;
        }

        const QJsonArray items = result.value(QStringLiteral("items")).toArray();
        for (const QJsonValue &v : items) {
            const QJsonObject item = v.toObject();
            const QString normPath = normalizeLocalPath(item.value(QStringLiteral("path")).toString());
            if (normPath.isEmpty()) {
                continue;
            }
            PathStatus st;
            st.path = normPath;
            st.itemId = item.value(QStringLiteral("item_id")).toString();
            st.kind = item.value(QStringLiteral("kind")).toString();
            st.syncState = parsePathSyncState(item.value(QStringLiteral("sync_state")).toString());
            st.emblem = emblemNameForState(st.syncState);
            st.availableOffline = item.value(QStringLiteral("available_offline")).toBool(false);
            st.hasPendingChanges = item.value(QStringLiteral("has_pending_changes")).toBool(false);
            st.hasConflict = item.value(QStringLiteral("has_conflict")).toBool(false);
            storeStatusAndNotify(st);
        }
        break;
    }
    case PendingRequestKind::PerformAction: {
        ActionResult res;
        res.ok = ok;
        res.action = meta.actionId;
        if (ok) {
            const QJsonObject result = obj.value(QStringLiteral("result")).toObject();
            res.affected = result.value(QStringLiteral("affected")).toInt(0);
            res.shareUrl = result.value(QStringLiteral("share_url")).toString();
            res.message = result.value(QStringLiteral("message")).toString();
        } else {
            const QJsonObject errObj = obj.value(QStringLiteral("error")).toObject();
            res.errorCode = errObj.value(QStringLiteral("code")).toString();
            res.errorMessage = errObj.value(QStringLiteral("message")).toString();
        }
        if (meta.actionCallback) {
            meta.actionCallback(res);
        }
        break;
    }
    }
}

void OutpostDriveIpcClient::handlePushEvent(const QJsonObject &obj)
{
    const QString eventName = obj.value(QStringLiteral("event")).toString();
    const QJsonObject data = obj.value(QStringLiteral("data")).toObject();

    if (eventName == QLatin1String("item_status_changed")) {
        const quint64 token = static_cast<quint64>(data.value(QStringLiteral("state_token")).toInteger(0));
        if (token > m_lastStateToken) {
            m_lastStateToken = token;
        }
        const QJsonArray pathsArr = data.value(QStringLiteral("paths")).toArray();
        if (pathsArr.isEmpty()) {
            refreshAllCachedPaths();
            return;
        }
        QStringList resolved;
        resolved.reserve(pathsArr.size());
        const QString primaryRoot = m_mountRoots.isEmpty() ? QString() : m_mountRoots.first();
        for (const QJsonValue &v : pathsArr) {
            QString p = v.toString();
            if (p.isEmpty()) {
                continue;
            }
            if (!QDir::isAbsolutePath(p) && !primaryRoot.isEmpty()) {
                p = primaryRoot + QLatin1Char('/') + p;
            }
            p = normalizeLocalPath(p);
            if (isPathInMount(p)) {
                resolved.append(p);
            }
        }
        if (!resolved.isEmpty()) {
            enqueueBatchPaths(resolved, /*forceRefresh=*/true);
        }
        return;
    }

    if (eventName == QLatin1String("resync_required")) {
        Q_EMIT resyncRequested();
        refreshAllCachedPaths();
        return;
    }

    if (eventName == QLatin1String("status_changed")) {
        const bool mounted = data.value(QStringLiteral("mounted")).toBool(m_mounted);
        const quint64 token = static_cast<quint64>(data.value(QStringLiteral("state_token")).toInteger(0));
        if (!mounted) {
            m_mounted = false;
            clearCachedOverlays();
            return;
        }
        const bool remounted = !m_mounted;
        m_mounted = true;
        if (remounted || token > m_lastStateToken) {
            if (token > m_lastStateToken) {
                m_lastStateToken = token;
            }
            refreshAllCachedPaths();
        }
        return;
    }

    if (eventName == QLatin1String("conflicts_changed")) {
        const quint64 token = static_cast<quint64>(data.value(QStringLiteral("state_token")).toInteger(0));
        if (token > m_lastStateToken) {
            m_lastStateToken = token;
        }
        refreshAllCachedPaths();
    }
}

void OutpostDriveIpcClient::updateMountpoint(const QString &mountpoint)
{
    const QString norm = normalizeLocalPath(mountpoint);
    if (norm.isEmpty()) {
        return;
    }
    const QStringList nextRoots{norm};
    if (m_mountRoots != nextRoots) {
        if (!m_mountRoots.isEmpty()) {
            m_trackedPaths.clear();
            clearCachedOverlays();
        }
        m_mountRoots = nextRoots;
        Q_EMIT mountRootsChanged(m_mountRoots);
    }
    if (isConnected() && m_registeredRootOnConnection != norm) {
        m_registeredRootOnConnection = norm;
        QJsonObject params;
        params.insert(QStringLiteral("client_id"), QString::fromLatin1(kClientId));
        params.insert(QStringLiteral("roots"), QJsonArray{norm});
        PendingRequest meta;
        meta.kind = PendingRequestKind::RegisterRoots;
        sendRequest(QStringLiteral("register_roots"), params, std::move(meta));
    }
}

void OutpostDriveIpcClient::storeStatusAndNotify(const PathStatus &status)
{
    const auto it = m_statusCache.constFind(status.path);
    const bool existed = (it != m_statusCache.constEnd());
    if (existed && it.value() == status) {
        return;
    }

    if (!existed) {
        while (m_statusCache.size() >= kMaxCachedPaths && !m_cacheOrder.isEmpty()) {
            const QString evicted = m_cacheOrder.dequeue();
            m_statusCache.remove(evicted);
        }
        m_cacheOrder.enqueue(status.path);
    }
    m_statusCache.insert(status.path, status);
    Q_EMIT pathStatusChanged(status.path, status);
}

void OutpostDriveIpcClient::clearCachedOverlays()
{
    if (m_statusCache.isEmpty()) {
        return;
    }
    const QStringList keys = m_statusCache.keys();
    m_statusCache.clear();
    m_cacheOrder.clear();
    for (const QString &p : keys) {
        PathStatus cleared;
        cleared.path = p;
        cleared.syncState = PathSyncState::OutsideMount;
        Q_EMIT pathStatusChanged(p, cleared);
    }
}

void OutpostDriveIpcClient::enqueueBatchPaths(const QStringList &paths, bool forceRefresh)
{
    bool added = false;
    for (const QString &p : paths) {
        if (p.isEmpty()) {
            continue;
        }
        if (m_trackedPaths.size() < kMaxCachedPaths) {
            m_trackedPaths.insert(p);
        }
        if (!forceRefresh && (m_inFlightBatchPaths.contains(p) || m_pendingBatchPaths.contains(p))) {
            continue;
        }
        m_pendingBatchPaths.insert(p);
        added = true;
    }
    if (added && isConnected() && !m_batchTimer.isActive()) {
        m_batchTimer.start(m_batchDelayMs);
    }
}

void OutpostDriveIpcClient::refreshAllCachedPaths()
{
    QSet<QString> toRefresh = m_trackedPaths;
    for (auto it = m_statusCache.constBegin(); it != m_statusCache.constEnd(); ++it) {
        toRefresh.insert(it.key());
    }
    if (toRefresh.isEmpty()) {
        return;
    }
    QStringList list;
    list.reserve(toRefresh.size());
    for (const QString &p : std::as_const(toRefresh)) {
        if (isPathInMount(p)) {
            list.append(p);
        }
    }
    if (!list.isEmpty()) {
        enqueueBatchPaths(list, /*forceRefresh=*/true);
    }
}

void OutpostDriveIpcClient::flushPendingBatch()
{
    if (!isConnected() || m_pendingBatchPaths.isEmpty()) {
        return;
    }

    QStringList allPaths;
    allPaths.reserve(m_pendingBatchPaths.size());
    for (const QString &p : std::as_const(m_pendingBatchPaths)) {
        allPaths.append(p);
    }
    m_pendingBatchPaths.clear();

    for (qsizetype offset = 0; offset < allPaths.size(); offset += kMaxBatchPaths) {
        const qsizetype count = qMin(kMaxBatchPaths, allPaths.size() - offset);
        QStringList chunk;
        chunk.reserve(count);
        QJsonArray arr;
        for (qsizetype i = 0; i < count; ++i) {
            const QString &p = allPaths.at(offset + i);
            chunk.append(p);
            arr.append(p);
            m_inFlightBatchPaths.insert(p);
        }

        QJsonObject params;
        params.insert(QStringLiteral("paths"), arr);

        PendingRequest meta;
        meta.kind = PendingRequestKind::GetStatusBatch;
        meta.batchPaths = std::move(chunk);
        sendRequest(QStringLiteral("get_status_batch"), params, std::move(meta));
    }
}

void OutpostDriveIpcClient::scheduleReconnect()
{
    if (m_socketPath.isEmpty() || m_reconnectTimer.isActive()) {
        return;
    }
    m_reconnectTimer.start(m_currentReconnectMs);
    m_currentReconnectMs = qMin(m_currentReconnectMs * 2, m_maxReconnectMs);
}

void OutpostDriveIpcClient::failAllPendingActions(const QString &code, const QString &message)
{
    QVector<std::pair<QString, ActionCallback>> callbacks;
    for (auto it = m_pendingRequests.begin(); it != m_pendingRequests.end(); ++it) {
        if (it.value().kind == PendingRequestKind::PerformAction && it.value().actionCallback) {
            callbacks.append({it.value().actionId, std::move(it.value().actionCallback)});
        }
    }
    for (auto &pair : callbacks) {
        ActionResult res;
        res.ok = false;
        res.action = pair.first;
        res.errorCode = code;
        res.errorMessage = message;
        pair.second(res);
    }
}

} // namespace OutpostDrive

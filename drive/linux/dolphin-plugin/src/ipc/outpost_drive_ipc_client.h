#pragma once

#include "outpost_drive_dolphin_ipc_export.h"
#include "outpost_drive_emblems.h"

#include <QHash>
#include <QLocalSocket>
#include <QObject>
#include <QQueue>
#include <QSet>
#include <QString>
#include <QStringList>
#include <QTimer>

#include <functional>
#include <optional>

namespace OutpostDrive {

struct OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT PathStatus {
    QString path;
    QString itemId;
    QString kind;
    PathSyncState syncState = PathSyncState::Unknown;
    QString emblem;
    bool availableOffline = false;
    bool hasPendingChanges = false;
    bool hasConflict = false;

    bool operator==(const PathStatus &other) const = default;
};

struct OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT ActionResult {
    bool ok = false;
    QString action;
    int affected = 0;
    QString shareUrl;
    QString message;
    QString errorCode;
    QString errorMessage;
};

/// Persistent, strictly non-blocking QLocalSocket client for outpost-drive-ipc v1 NDJSON.
///
/// Designed to be shared process-wide between KOverlayIconPlugin and
/// KAbstractFileItemActionPlugin inside Dolphin without ever blocking the UI thread.
class OUTPOST_DRIVE_DOLPHIN_IPC_EXPORT OutpostDriveIpcClient : public QObject
{
    Q_OBJECT

public:
    static constexpr qsizetype kMaxFrameBytes = 1024 * 1024;
    static constexpr qsizetype kMaxBatchPaths = 2048;
    /// Safe per-request status batch limit keeping daemon replies well below kMaxFrameBytes.
    static constexpr qsizetype kStatusBatchMaxPaths = 256;
    static constexpr qsizetype kStatusBatchMaxRequestBytes = 64 * 1024;
    static constexpr qsizetype kMaxCachedPaths = 16384;

    using ActionCallback = std::function<void(const ActionResult &)>;
    using ClipboardWriter = std::function<void(const QString &)>;

    /// Returns the process-wide shared IPC client instance bound to the default
    /// `$OUTPOST_DRIVE_SOCKET` / `$XDG_RUNTIME_DIR/outpost-drive/ipc.sock` path.
    static OutpostDriveIpcClient *sharedInstance();

    /// Creates an IPC client targeting `socketPath` (empty string stays fail-closed
    /// disconnected). Connects asynchronously on the Qt event loop.
    explicit OutpostDriveIpcClient(const QString &socketPath, QObject *parent = nullptr);
    ~OutpostDriveIpcClient() override;

    QString socketPath() const { return m_socketPath; }
    bool isConnected() const;
    bool isMounted() const { return m_mounted; }
    QStringList mountRoots() const { return m_mountRoots; }

    /// Fast-path O(N_roots) check against cached mount roots. Never triggers IPC.
    bool isPathInMount(const QString &localPath) const;

    /// Pure in-memory cache lookup. Never triggers IPC.
    std::optional<PathStatus> cachedStatus(const QString &localPath) const;

    /// Queues an asynchronous batched `get_status_batch` query if `localPath` is
    /// inside a cached mount root and mounted. Ignored immediately (zero IPC) for outside paths.
    void requestStatus(const QString &localPath);
    void requestStatuses(const QStringList &localPaths);

    /// Sends an asynchronous `perform_action` request (chunked across kMaxBatchPaths
    /// when needed) over the persistent socket.
    void performAction(const QString &actionId,
                       const QStringList &localPaths,
                       ActionCallback callback = {});

    /// Sends `perform_action("copy_share_link")` and copies `result.share_url`
    /// onto `QGuiApplication::clipboard()` (or injected test writer) even if the
    /// initiating transient context-menu plugin has already been destroyed.
    void performCopyShareLink(const QString &localPath,
                              std::function<void(const QString &errorMessage)> onError = {});

    /// Tuning hooks (primarily for deterministic fast unit tests).
    void setReconnectBackoffMs(int initialMs, int maxMs);
    void setBatchDelayMs(int delayMs);
    void setRefreshThrottleMs(int throttleMs);
    void setRequestTimeoutMs(int timeoutMs);
    void setClipboardWriter(ClipboardWriter writer);

Q_SIGNALS:
    void connectedChanged(bool connected);
    void mountRootsChanged(const QStringList &roots);
    void pathStatusChanged(const QString &localPath, const OutpostDrive::PathStatus &status);
    void resyncRequested();
    void protocolError(const QString &message);

private Q_SLOTS:
    void connectToDaemon();
    void onSocketConnected();
    void onSocketDisconnected();
    void onSocketReadyRead();
    void onSocketError(QLocalSocket::LocalSocketError socketError);
    void flushPendingBatch();
    void flushWildcardRefresh();
    void checkPendingRequestTimeouts();

private:
    enum class PendingRequestKind {
        GetStatus,
        RegisterRoots,
        Subscribe,
        GetStatusBatch,
        PerformAction,
    };

    struct PendingRequest {
        PendingRequestKind kind = PendingRequestKind::GetStatus;
        quint64 mountGeneration = 0;
        qint64 sentAtMs = 0;
        bool isRetry = false;
        QStringList batchPaths;
        QString actionId;
        ActionCallback actionCallback;
    };

    QString sendRequest(const QString &method, const QJsonObject &params, PendingRequest meta);
    void handleInboundLine(const QByteArray &line);
    void handleResponse(const QJsonObject &obj);
    void handlePushEvent(const QJsonObject &obj);
    void updateMountpoint(const QString &mountpoint);
    void storeStatusAndNotify(const PathStatus &status);
    void clearCachedOverlays();
    void trackPath(const QString &normPath);
    void enqueueBatchPaths(const QStringList &paths, bool forceRefresh, bool markTracked, bool isRetry = false);
    void scheduleWildcardRefresh();
    void scheduleReconnect();
    void failAllPendingActions(const QString &code, const QString &message);
    void updateTimeoutTimer();

    QString m_socketPath;
    QLocalSocket m_socket;
    QTimer m_reconnectTimer;
    QTimer m_batchTimer;
    QTimer m_wildcardRefreshTimer;
    QTimer m_timeoutTimer;

    int m_initialReconnectMs = 500;
    int m_maxReconnectMs = 10000;
    int m_currentReconnectMs = 500;
    int m_batchDelayMs = 5;
    int m_refreshThrottleMs = 150;
    int m_requestTimeoutMs = 15000;

    bool m_mounted = false;
    quint64 m_mountGeneration = 0;
    quint64 m_lastStateToken = 0;
    quint64 m_nextRequestId = 0;

    QStringList m_mountRoots;
    QString m_primaryMountpoint;
    QString m_registeredRootOnConnection;
    QByteArray m_readBuffer;

    QHash<QString, PathStatus> m_statusCache;
    QQueue<QString> m_cacheOrder;
    QSet<QString> m_trackedPaths;
    QQueue<QString> m_trackedOrder;
    QSet<QString> m_pendingBatchPaths;
    QSet<QString> m_pendingRetryPaths;
    QSet<QString> m_inFlightBatchPaths;
    QHash<QString, PendingRequest> m_pendingRequests;

    ClipboardWriter m_clipboardWriter;
};

} // namespace OutpostDrive

Q_DECLARE_METATYPE(OutpostDrive::PathStatus)

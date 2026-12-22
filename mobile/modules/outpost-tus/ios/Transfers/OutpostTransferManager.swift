import Foundation
import TUSKit

public struct UploadRequest: Sendable {
  public let transferId: String
  public let instanceUrl: String
  public let sourceUri: String
  public let fileName: String
  public let parentId: String?
  public let byteSize: Int64
  public let chunkSizeBytes: Int
  public let collision: String?
  public let ifMatch: String?
  public let idempotencyKey: String
  public let requiresUnmeteredNetwork: Bool
  public let protocolRevision: Int

  public init(
    transferId: String,
    instanceUrl: String,
    sourceUri: String,
    fileName: String,
    parentId: String?,
    byteSize: Int64,
    chunkSizeBytes: Int,
    collision: String?,
    ifMatch: String?,
    idempotencyKey: String,
    requiresUnmeteredNetwork: Bool,
    protocolRevision: Int
  ) {
    self.transferId = transferId
    self.instanceUrl = instanceUrl
    self.sourceUri = sourceUri
    self.fileName = fileName
    self.parentId = parentId
    self.byteSize = byteSize
    self.chunkSizeBytes = chunkSizeBytes
    self.collision = collision
    self.ifMatch = ifMatch
    self.idempotencyKey = idempotencyKey
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.protocolRevision = protocolRevision
  }
}

public struct DownloadRequest: Sendable {
  public let transferId: String
  public let instanceUrl: String
  public let itemId: String
  public let relativePath: String
  public let expectedBytes: Int64
  public let requiresUnmeteredNetwork: Bool
  public let protocolRevision: Int

  public init(
    transferId: String,
    instanceUrl: String,
    itemId: String,
    relativePath: String,
    expectedBytes: Int64,
    requiresUnmeteredNetwork: Bool,
    protocolRevision: Int
  ) {
    self.transferId = transferId
    self.instanceUrl = instanceUrl
    self.itemId = itemId
    self.relativePath = relativePath
    self.expectedBytes = expectedBytes
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.protocolRevision = protocolRevision
  }
}

public enum TransferStartError: Error, LocalizedError {
  case duplicate(String)
  case invalid(String, String)

  public var code: String {
    switch self {
    case .duplicate:
      return "duplicate_transfer"
    case .invalid(let code, _):
      return code
    }
  }

  public var errorDescription: String? {
    switch self {
    case .duplicate(let id):
      return "Transfer \(id) is already scheduled."
    case .invalid(_, let message):
      return message
    }
  }
}

/// One TUSKit client per (chunk size, Wi-Fi only) pair: TUSKit fixes the chunk
/// size per client, and iOS can only hold a background session off cellular
/// through its configuration (`allowsExpensiveNetworkAccess = false`).
struct UploadBucket: Hashable {
  let chunkSize: Int
  let unmetered: Bool

  static let mebibyte = 1024 * 1024
  static let supportedChunkSizes = [4 * mebibyte, 16 * mebibyte]
  static let all: [UploadBucket] = supportedChunkSizes.flatMap { size in
    [UploadBucket(chunkSize: size, unmetered: false), UploadBucket(chunkSize: size, unmetered: true)]
  }

  var name: String {
    "\(chunkSize / Self.mebibyte)m\(unmetered ? "-wifi" : "")"
  }
}

/// Owns native background transfers on iOS:
/// - Drive background uploads of any size through `TUSKit` on background `URLSession`s
///   (in the main app and in pure-Swift extensions staged in backup-excluded App Group storage), and
/// - explicit `Available Offline` downloads through background download tasks (main app only).
///
/// Each process (`app`, `share-extension`, `file-provider`) keeps its own partitioned record
/// store and background `URLSession` identifier space, while the main app adopts extension
/// completion events and tears down all partitions on sign-out (ADR-0013 / ADR-0035 / ADR-0036).
public final class OutpostTransferManager: NSObject, @unchecked Sendable {
  public static let shared = OutpostTransferManager(paths: .forBundle(.main, process: .app))

  public static let stateChangeEvent = "onTransferStateChange"
  public static let progressEvent = "onTransferProgress"

  private static let terminalRetention: TimeInterval = 7 * 24 * 60 * 60
  private static let persistEveryBytes: Int64 = 4 * 1024 * 1024

  public let process: TransferProcess
  public let paths: TransferPaths
  public let sessionFactory: TransferSessionConfigurationFactory
  private let coordinator: TransferPartitionCoordinator
  private var store: TransferRecordStore { coordinator.ownStore }
  private let tokenProvider: AccessTokenProvider

  private let queue = DispatchQueue(label: "com.tumbleweedlabs.outpost.tus.manager")
  private let tokenQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.tus.tokens", attributes: .concurrent)
  private let apiSession = URLSession(configuration: .ephemeral)

  private var bootstrapped = false
  private var clients: [UploadBucket: TUSClient] = [:]
  /// Extension background upload clients adopted by the main app when iOS delivers
  /// completion events after an extension has exited (keyed by process + bucket).
  private var adoptedExtensionClients: [AdoptedBucketKey: TUSClient] = [:]
  private var downloadSessions: [Bool: URLSession] = [:]
  private var downloadTasks: [String: URLSessionDownloadTask] = [:]
  private var lastPersistedBytes: [String: Int64] = [:]
  /// Transfers that already used their one forced token refresh since their last progress.
  private var authRetried: Set<String> = []
  /// Uploads that already replaced an expired `tus` session once.
  private var recreatedSessions: Set<String> = []
  private var bootstrappedAt = Date.distantPast

  // System completion handlers for background session events; guarded by `handlerLock`
  // so they are stored before the sessions that will deliver the events exist.
  private let handlerLock = NSLock()
  private var backgroundHandlers: [String: () -> Void] = [:]

  // Token bookkeeping for TUSKit's header generator; guarded by `tokenLock`.
  private let tokenLock = NSLock()
  private var lastUploadTokens: [UUID: String] = [:]
  private var forceRefreshUploads: Set<UUID> = []
  /// Uploads whose `tus` session URL was checked against their Instance origin.
  private var trustedUploadDestinations: Set<UUID> = []

  private let sinkLock = NSLock()
  private var sink: ((String, [String: Any]) -> Void)?

  public static func forExtension(
    process: TransferProcess,
    bundle: Bundle = .main,
    tokenProvider: AccessTokenProvider = AuthStoreAccessTokenProvider()
  ) -> OutpostTransferManager {
    let paths = TransferPaths.forBundle(bundle, process: process)
    return OutpostTransferManager(
      paths: paths,
      tokenProvider: tokenProvider,
      sessionPrefix: TransferSessionConfigurationFactory.baseSessionIdentifier(
        appGroupIdentifier: paths.appGroupIdentifier,
        bundleIdentifier: bundle.bundleIdentifier
      )
    )
  }

  public init(
    paths: TransferPaths = .standard(),
    tokenProvider: AccessTokenProvider = AuthStoreAccessTokenProvider(),
    sessionPrefix: String? = nil
  ) {
    let baseId = sessionPrefix ?? TransferSessionConfigurationFactory.baseSessionIdentifier(
      appGroupIdentifier: paths.appGroupIdentifier,
      bundleIdentifier: Bundle.main.bundleIdentifier
    )
    self.process = paths.process
    self.paths = paths
    self.sessionFactory = TransferSessionConfigurationFactory(
      baseIdentifier: baseId,
      process: paths.process,
      sharedContainerIdentifier: paths.appGroupIdentifier
    )
    self.coordinator = TransferPartitionCoordinator(paths: paths)
    self.tokenProvider = tokenProvider
    super.init()
  }

  public func setEventSink(_ newSink: ((String, [String: Any]) -> Void)?) {
    sinkLock.lock()
    sink = newSink
    sinkLock.unlock()
  }

  private func emit(_ name: String, _ body: [String: Any]) {
    sinkLock.lock()
    let current = sink
    sinkLock.unlock()
    current?(name, body)
  }

  private func emitState(_ record: TransferRecord?) {
    guard let record else { return }
    emit(Self.stateChangeEvent, record.snapshot())
  }

  // MARK: - Lifecycle

  /// Recreates every background session so iOS can deliver events for work
  /// that ran while the app was suspended or terminated. Safe to call often.
  public func bootstrap() {
    queue.sync { bootstrapLocked() }
  }

  private func bootstrapLocked() {
    guard !bootstrapped else { return }
    bootstrapped = true
    bootstrappedAt = Date()
    do {
      try paths.ensureProcessDirectories()
    } catch {
      NSLog("[OutpostTus] could not create transfer folders: \(error.localizedDescription)")
    }
    store.pruneTerminal(olderThan: Date().addingTimeInterval(-Self.terminalRetention))

    for bucket in UploadBucket.all {
      do {
        let client = try makeTusClientLocked(for: process, bucket: bucket)
        clients[bucket] = client
        let identifier = sessionFactory.uploadSessionIdentifier(bucketName: bucket.name, process: process)
        if hasBackgroundHandler(identifier) {
          // Cold launch for background events: hand TUSKit the handler before it can finish.
          client.registerBackgroundHandler({ [weak self] in
            self?.finishBackgroundEvents(identifier: identifier)
          }, forSession: identifier)
        }
      } catch {
        NSLog("[OutpostTus] could not create TUSClient \(bucket.name): \(error.localizedDescription)")
      }
    }

    if process == .app {
      let taskScan = DispatchGroup()
      var liveDownloadIds = Set<String>()
      let liveLock = NSLock()
      for unmetered in [false, true] {
        let config = sessionFactory.makeDownloadSessionConfiguration(unmetered: unmetered)
        let delegateQueue = OperationQueue()
        delegateQueue.maxConcurrentOperationCount = 1
        delegateQueue.underlyingQueue = queue
        let session = URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
        downloadSessions[unmetered] = session
        taskScan.enter()
        session.getAllTasks { [weak self] tasks in
          let found = tasks.compactMap { $0 as? URLSessionDownloadTask }
          liveLock.lock()
          found.compactMap(\.taskDescription).forEach { liveDownloadIds.insert($0) }
          liveLock.unlock()
          self?.queue.async {
            for task in found {
              if let id = task.taskDescription {
                self?.downloadTasks[id] = task
              }
            }
          }
          taskScan.leave()
        }
      }
      taskScan.notify(queue: queue) { [weak self] in
        liveLock.lock()
        let live = liveDownloadIds
        liveLock.unlock()
        self?.reconcileOrphanedDownloadsLocked(liveTaskIds: live)
      }
    }

    // `start()` reschedules every upload TUSKit still has metadata for. Paused uploads
    // are parked first so they stay paused across relaunches.
    for record in store.all() where record.kind == .upload && record.state == .paused {
      if let id = record.tusUploadId.flatMap(UUID.init(uuidString:)), let bucket = bucket(for: record) {
        TusParking.park(id: id, storage: paths.tusStorage(bucket: bucket.name))
      }
    }
    for client in clients.values {
      client.start()
    }
  }

  private func makeTusClientLocked(for targetProcess: TransferProcess, bucket: UploadBucket) throws -> TUSClient {
    let storage = paths.tusStorage(bucket: bucket.name, process: targetProcess)
    try TransferPaths.ensureDirectory(storage)
    let identifier = sessionFactory.uploadSessionIdentifier(bucketName: bucket.name, process: targetProcess)
    let config = sessionFactory.makeUploadSessionConfiguration(
      bucketName: bucket.name,
      unmetered: bucket.unmetered,
      process: targetProcess
    )
    let clientRef = WeakClientRef()
    let client = try TUSClient(
      server: URL(string: "https://localhost/api/v1/uploads")!,
      sessionIdentifier: identifier,
      sessionConfiguration: config,
      storageDirectory: storage,
      chunkSize: bucket.chunkSize,
      reportingQueue: queue,
      generateHeaders: { [weak self] id, headers, completion in
        guard let self else {
          completion(headers)
          return
        }
        self.generateHeaders(uploadId: id, headers: headers, client: clientRef.client, completion: completion)
      }
    )
    clientRef.client = client
    client.delegate = self
    return client
  }

  private func adoptedClientLocked(for targetProcess: TransferProcess, bucket: UploadBucket) -> TUSClient? {
    let key = AdoptedBucketKey(process: targetProcess, bucket: bucket)
    if let existing = adoptedExtensionClients[key] {
      return existing
    }
    do {
      let client = try makeTusClientLocked(for: targetProcess, bucket: bucket)
      adoptedExtensionClients[key] = client
      return client
    } catch {
      NSLog("[OutpostTus] could not adopt extension TUSClient \(targetProcess.rawValue)/\(bucket.name): \(error.localizedDescription)")
      return nil
    }
  }

  /// Called from `application(_:handleEventsForBackgroundURLSession:)`.
  /// Returns false for sessions this module does not own.
  /// In `.app`, also adopts extension background upload sessions whose completion
  /// events iOS delivers to the containing app after the extension exits.
  public func handleBackgroundEvents(identifier: String, completionHandler: @escaping () -> Void) -> Bool {
    guard sessionFactory.ownsSessionIdentifier(identifier),
          let owner = sessionFactory.ownerProcess(for: identifier) else {
      return false
    }
    // Store the handler before bootstrap creates the session that delivers the events.
    handlerLock.lock()
    backgroundHandlers[identifier] = completionHandler
    handlerLock.unlock()
    bootstrap()
    queue.async { [weak self] in
      guard let self else { return }
      if owner == self.process {
        let uploadClient = self.clients.first(where: {
          self.sessionFactory.uploadSessionIdentifier(bucketName: $0.key.name, process: owner) == identifier
        })?.value
        let ownsDownload = self.downloadSessions.values.contains { $0.configuration.identifier == identifier }
        if let uploadClient {
          uploadClient.registerBackgroundHandler({ [weak self] in
            self?.finishBackgroundEvents(identifier: identifier)
          }, forSession: identifier)
        } else if !ownsDownload {
          self.finishBackgroundEvents(identifier: identifier)
        }
        return
      }

      if self.process == .app, owner.isExtension,
         let bucket = UploadBucket.all.first(where: {
           self.sessionFactory.uploadSessionIdentifier(bucketName: $0.name, process: owner) == identifier
         }),
         let adopted = self.adoptedClientLocked(for: owner, bucket: bucket) {
        adopted.registerBackgroundHandler({ [weak self] in
          self?.finishBackgroundEvents(identifier: identifier)
        }, forSession: identifier)
        return
      }

      // No session could be created for it: release iOS's handler right away.
      self.finishBackgroundEvents(identifier: identifier)
    }
    return true
  }

  private func hasBackgroundHandler(_ identifier: String) -> Bool {
    handlerLock.lock()
    defer { handlerLock.unlock() }
    return backgroundHandlers[identifier] != nil
  }

  private func finishBackgroundEvents(identifier: String) {
    handlerLock.lock()
    let handler = backgroundHandlers.removeValue(forKey: identifier)
    handlerLock.unlock()
    if let handler {
      DispatchQueue.main.async(execute: handler)
    }
  }

  // MARK: - Public operations

  /// Returns all transfers across the main app and extension partitions so
  /// extension-initiated uploads surface in the Transfers sheet.
  public func listTransfers() -> [[String: Any]] {
    bootstrap()
    if process == .app {
      return coordinator.allRecords().map { $0.snapshot() }
    }
    return store.all().map { $0.snapshot() }
  }

  public func startUpload(_ request: UploadRequest) throws {
    bootstrap()
    try queue.sync {
      if let existing = store.get(request.transferId), !existing.state.isTerminal {
        throw TransferStartError.duplicate(request.transferId)
      }
      guard let endpoint = TransferHTTP.uploadsEndpoint(instanceUrl: request.instanceUrl) else {
        throw TransferStartError.invalid("invalid_instance_url", "instanceUrl must be an HTTPS origin.")
      }
      guard let source = URL(string: request.sourceUri), source.isFileURL,
            FileManager.default.fileExists(atPath: source.path) else {
        throw TransferStartError.invalid("invalid_source", "sourceUri must point at an existing local file.")
      }
      let bucket = UploadBucket(chunkSize: request.chunkSizeBytes, unmetered: request.requiresUnmeteredNetwork)
      guard let client = clients[bucket] else {
        throw TransferStartError.invalid("invalid_chunk_size", "Unsupported chunk size \(request.chunkSizeBytes).")
      }
      // A size mismatch means the source is still being written or was swapped; never
      // upload a truncated or different file under the caller's name.
      let size = (try? FileManager.default.attributesOfItem(atPath: source.path)[.size] as? NSNumber)?.int64Value
      guard let size, size == request.byteSize else {
        throw TransferStartError.invalid(
          "source_size_mismatch",
          "sourceUri is \(size.map(String.init) ?? "unreadable") bytes but byteSize is \(request.byteSize)."
        )
      }

      var record = TransferRecord(
        transferId: request.transferId,
        kind: .upload,
        state: .queued,
        instanceUrl: request.instanceUrl,
        protocolRevision: request.protocolRevision,
        requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
        totalBytes: size,
        updatedAt: Date(),
        ownerProcess: process,
        signOutEpoch: coordinator.currentSignOutEpoch()
      )
      record.fileName = request.fileName
      record.parentId = request.parentId
      record.collision = request.collision
      record.ifMatch = request.ifMatch
      record.chunkSizeBytes = request.chunkSizeBytes
      store.put(record)

      let headers = Self.creationHeaders(record, idempotencyKey: request.idempotencyKey)
      let context = Self.creationContext(record)

      do {
        // Copies the source into the bucket's durable staging folder first.
        let id = try client.uploadFileAt(filePath: source, uploadURL: endpoint, customHeaders: headers, context: context)
        let updated = store.update(request.transferId) {
          $0.tusUploadId = id.uuidString
          $0.state = .running
          $0.updatedAt = Date()
        }
        emitState(updated)
      } catch {
        let failed = store.update(request.transferId) {
          $0.state = .failed
          $0.error = TransferErrorInfo(code: "staging_failed", message: error.localizedDescription)
          $0.updatedAt = Date()
        }
        emitState(failed)
        throw TransferStartError.invalid("staging_failed", error.localizedDescription)
      }
    }
  }

  public func startDownload(_ request: DownloadRequest) throws {
    bootstrap()
    try queue.sync {
      if let existing = store.get(request.transferId), !existing.state.isTerminal {
        throw TransferStartError.duplicate(request.transferId)
      }
      guard TransferHTTP.downloadEndpoint(instanceUrl: request.instanceUrl, itemId: request.itemId) != nil else {
        throw TransferStartError.invalid("invalid_instance_url", "instanceUrl and itemId must form an HTTPS Drive URL.")
      }
      guard paths.offlineDestination(relativePath: request.relativePath) != nil else {
        throw TransferStartError.invalid("invalid_destination", "relativePath must stay inside the offline folder.")
      }
      var record = TransferRecord(
        transferId: request.transferId,
        kind: .download,
        state: .queued,
        instanceUrl: request.instanceUrl,
        protocolRevision: request.protocolRevision,
        requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
        totalBytes: max(request.expectedBytes, 0),
        updatedAt: Date()
      )
      record.downloadItemId = request.itemId
      record.relativePath = request.relativePath
      store.put(record)
      emitState(record)
      launchDownloadLocked(transferId: request.transferId, resumeData: nil, staleAccessToken: nil)
    }
  }

  public func pause(transferId: String) -> Bool {
    bootstrap()
    return queue.sync {
      guard let record = store.get(transferId), record.state == .running || record.state == .queued else {
        return false
      }
      switch record.kind {
      case .upload:
        let updated = store.update(transferId) {
          $0.state = .paused
          $0.updatedAt = Date()
        }
        if let id = record.tusUploadId.flatMap(UUID.init(uuidString:)), let client = client(for: record) {
          try? client.cancel(id: id)
          if let bucket = bucket(for: record) {
            TusParking.park(id: id, storage: paths.tusStorage(bucket: bucket.name))
          }
        }
        emitState(updated)
      case .download:
        let updated = store.update(transferId) {
          $0.state = .paused
          $0.updatedAt = Date()
        }
        if let task = downloadTasks.removeValue(forKey: transferId) {
          let resumeFile = paths.resumeDataFile(transferId: transferId)
          task.cancel(byProducingResumeData: { [weak self] data in
            guard let self, let data else { return }
            self.queue.async {
              // A cancel or sign-out wipe may have landed first: never write it back then.
              guard self.store.get(transferId)?.state == .paused else { return }
              try? data.write(to: resumeFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
            }
          })
        }
        emitState(updated)
      }
      return true
    }
  }

  public func resume(transferId: String) -> Bool {
    bootstrap()
    return queue.sync {
      guard let record = store.get(transferId), record.state == .paused || record.state == .failed else {
        return false
      }
      switch record.kind {
      case .upload:
        guard let id = record.tusUploadId.flatMap(UUID.init(uuidString:)), let client = client(for: record) else {
          return false
        }
        authRetried.remove(transferId)
        if record.error?.code == "upload_session_expired" {
          recreatedSessions.remove(transferId)
          return recreateUploadSessionLocked(record, oldId: id, client: client)
        }
        if let bucket = bucket(for: record) {
          TusParking.unpark(id: id, storage: paths.tusStorage(bucket: bucket.name))
        }
        let updated = store.update(transferId) {
          $0.state = .running
          $0.error = nil
          $0.updatedAt = Date()
        }
        do {
          guard try client.resume(id: id) else {
            failLocked(transferId, TransferErrorInfo(code: "not_resumable", message: "The staged upload is gone."))
            return false
          }
        } catch {
          failLocked(transferId, TransferErrorInfo(code: "not_resumable", message: error.localizedDescription))
          return false
        }
        emitState(updated)
        return true
      case .download:
        let resumeFile = paths.resumeDataFile(transferId: transferId)
        let resumeData = try? Data(contentsOf: resumeFile)
        try? FileManager.default.removeItem(at: resumeFile)
        let updated = store.update(transferId) {
          $0.state = .queued
          $0.error = nil
          $0.updatedAt = Date()
        }
        emitState(updated)
        launchDownloadLocked(transferId: transferId, resumeData: resumeData, staleAccessToken: nil)
        return true
      }
    }
  }

  public func cancel(transferId: String) -> Bool {
    bootstrap()
    return queue.sync {
      if let record = store.get(transferId), !record.state.isTerminal {
        cancelLocked(record)
        let updated = store.update(transferId) {
          $0.state = .cancelled
          $0.updatedAt = Date()
        }
        emitState(updated)
        return true
      }
      if process == .app,
         let (owner, record) = coordinator.findPartition(for: transferId),
         owner.isExtension,
         !record.state.isTerminal {
        cancelExtensionRecordLocked(record, owner: owner)
        let extStore = coordinator.store(for: owner)
        let updated = extStore.update(transferId) {
          $0.state = .cancelled
          $0.updatedAt = Date()
        }
        emitState(updated)
        return true
      }
      return false
    }
  }

  /// Sign-out wipe: stops every session task across app and extension partitions,
  /// bumps the sign-out cancellation epoch so in-flight extensions abort immediately,
  /// deletes staged/partial bytes, asks the Instance to drop unfinished `tus` sessions,
  /// and forgets all records.
  public func cancelAllTransfers() -> [String] {
    bootstrap()
    return queue.sync {
      let records = store.all()
      for record in records where record.kind == .upload {
        if let id = record.tusUploadId.flatMap(UUID.init(uuidString:)), let bucket = bucket(for: record) {
          TusParking.unpark(id: id, storage: paths.tusStorage(bucket: bucket.name))
        }
      }
      var remoteByURL: [String: RemoteUploadRef] = [:]
      for client in clients.values {
        if let stored = try? client.getStoredUploads() {
          for upload in stored {
            guard let remote = upload.remoteDestination else { continue }
            if let record = records.first(where: { $0.tusUploadId == upload.id.uuidString }),
               TransferHTTP.isSameOrigin(remote, instanceUrl: record.instanceUrl) {
              remoteByURL[remote.absoluteString] = RemoteUploadRef(url: remote, protocolRevision: record.protocolRevision)
            }
          }
        }
        try? client.reset()
      }
      for adopted in adoptedExtensionClients.values {
        try? adopted.reset()
      }
      adoptedExtensionClients.removeAll()
      for session in downloadSessions.values {
        session.getAllTasks { tasks in tasks.forEach { $0.cancel() } }
      }
      downloadTasks.removeAll()
      try? FileManager.default.removeItem(at: paths.downloadResumeData)
      try? TransferPaths.ensureDirectory(paths.downloadResumeData)
      for record in records where record.kind == .download && record.state != .completed {
        removePartialDownload(record)
      }
      let summary = coordinator.cancelAllPartitions()
      for ref in summary.remoteUploadsToDelete {
        remoteByURL[ref.url.absoluteString] = ref
      }
      for ref in remoteByURL.values {
        sendTusDelete(ref.url, protocolRevision: ref.protocolRevision)
      }
      for bucket in UploadBucket.all {
        // Anything TUSKit's reset left behind (for example bytes of a parked upload).
        try? FileManager.default.removeItem(at: paths.tusStorage(bucket: bucket.name))
        try? TransferPaths.ensureDirectory(paths.tusStorage(bucket: bucket.name))
      }
      lastPersistedBytes.removeAll()
      authRetried.removeAll()
      recreatedSessions.removeAll()
      return summary.cancelledTransferIds
    }
  }

  // MARK: - Helpers (call on `queue`)

  private func bucket(for record: TransferRecord) -> UploadBucket? {
    guard let chunk = record.chunkSizeBytes else { return nil }
    return UploadBucket(chunkSize: chunk, unmetered: record.requiresUnmeteredNetwork)
  }

  private func client(for record: TransferRecord) -> TUSClient? {
    bucket(for: record).flatMap { clients[$0] }
  }

  static func creationHeaders(_ record: TransferRecord, idempotencyKey: String) -> [String: String] {
    var headers = [
      "X-Outpost-Mobile-Protocol": String(record.protocolRevision),
      "Idempotency-Key": idempotencyKey,
    ]
    if let ifMatch = record.ifMatch {
      headers["If-Match"] = ifMatch
    }
    return headers
  }

  /// TUSKit sends `context` as the creation request's `Upload-Metadata`.
  static func creationContext(_ record: TransferRecord) -> [String: String] {
    var context = ["filename": record.fileName ?? "upload"]
    if let parentId = record.parentId {
      context["parent_id"] = parentId
    }
    if let collision = record.collision {
      context["collision"] = collision
    }
    return context
  }

  /// Replaces an expired `tus` session with a new one built from the staged bytes. A
  /// fresh `Idempotency-Key` is required: the old one would replay the expired session.
  @discardableResult
  private func recreateUploadSessionLocked(_ record: TransferRecord, oldId: UUID, client: TUSClient) -> Bool {
    let transferId = record.transferId
    let owner = record.ownerProcess
    let targetStore = recordStore(for: record)
    guard !recreatedSessions.contains(transferId),
          let bucket = bucket(for: record),
          let endpoint = TransferHTTP.uploadsEndpoint(instanceUrl: record.instanceUrl) else {
      failLocked(transferId, TransferErrorInfo(code: "upload_session_expired", message: "The upload session expired."), ownerProcess: owner)
      return false
    }
    let storage = paths.tusStorage(bucket: bucket.name, process: owner)
    TusParking.unpark(id: oldId, storage: storage)
    guard let staged = TusParking.stagedFile(id: oldId, storage: storage) else {
      failLocked(transferId, TransferErrorInfo(code: "not_resumable", message: "The staged upload is gone."), ownerProcess: owner)
      return false
    }
    recreatedSessions.insert(transferId)
    let holding = paths.processRoot(for: owner).appendingPathComponent("recreate-\(transferId)")
    let fileManager = FileManager.default
    do {
      try? fileManager.removeItem(at: holding)
      try fileManager.moveItem(at: staged, to: holding)
      _ = try? client.cancelAndDelete(id: oldId)
      let newId = try client.uploadFileAt(
        filePath: holding,
        uploadURL: endpoint,
        customHeaders: Self.creationHeaders(record, idempotencyKey: UUID().uuidString.lowercased()),
        context: Self.creationContext(record)
      )
      try? fileManager.removeItem(at: holding)
      let running = targetStore.update(transferId) {
        $0.tusUploadId = newId.uuidString
        $0.state = .running
        $0.error = nil
        $0.bytesTransferred = 0
        $0.updatedAt = Date()
      }
      emitState(running)
      return true
    } catch {
      try? fileManager.removeItem(at: holding)
      failLocked(transferId, TransferErrorInfo(code: "not_resumable", message: error.localizedDescription), ownerProcess: owner)
      return false
    }
  }

  /// Decides what a failed upload does next: one forced token refresh, a new session
  /// after expiry, or a failure the user sees with the Instance's own error code.
  private func handleUploadFailureLocked(record: TransferRecord, id: UUID, client: TUSClient, error: Error) {
    let transferId = record.transferId
    let owner = record.ownerProcess
    let (status, phase) = Self.uploadFailureStatus(from: error)
    let networkError = (Self.innermostError(error) as NSError).domain == NSURLErrorDomain
    var action = TransferHTTP.classifyUploadFailure(status: status, phase: phase)
    // TUSKit reports a refused chunk PATCH without its status. Treat it like a 401 once
    // (the most common cause is a token that expired mid-upload), then ask the Instance.
    if status == nil && !networkError {
      action = authRetried.contains(transferId) ? .sessionExpired : .refreshToken
    }
    switch action {
    case .refreshToken where !authRetried.contains(transferId):
      authRetried.insert(transferId)
      tokenLock.lock()
      forceRefreshUploads.insert(id)
      tokenLock.unlock()
      if (try? client.resume(id: id)) == true {
        return
      }
      failLocked(transferId, Self.transferError(from: error), ownerProcess: owner)
    case .sessionExpired where status == nil:
      probeUploadSession(record: record, id: id, client: client, fallback: Self.transferError(from: error))
    case .sessionExpired:
      recreateUploadSessionLocked(record, oldId: id, client: client)
    case .retryLater where networkError:
      failLocked(transferId, TransferErrorInfo(code: "network_error", message: Self.innermostError(error).localizedDescription), ownerProcess: owner)
    default:
      failLocked(transferId, Self.transferError(from: error), ownerProcess: owner)
    }
  }

  /// `HEAD` on the session tells an expired session (404/410) from a rejected token (401).
  private func probeUploadSession(record: TransferRecord, id: UUID, client: TUSClient, fallback: TransferErrorInfo) {
    let owner = record.ownerProcess
    guard let remote = (try? client.getStoredUploads())?.first(where: { $0.id == id })?.remoteDestination,
          TransferHTTP.isSameOrigin(remote, instanceUrl: record.instanceUrl) else {
      failLocked(record.transferId, fallback, ownerProcess: owner)
      return
    }
    tokenQueue.async { [weak self] in
      guard let self else { return }
      let token = try? self.tokenProvider.accessToken(protocolRevision: record.protocolRevision, staleAccessToken: nil)
      var request = URLRequest(url: remote, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
      request.httpMethod = "HEAD"
      request.setValue("1.0.0", forHTTPHeaderField: "Tus-Resumable")
      request.setValue(token.map { "Bearer \($0)" } ?? "", forHTTPHeaderField: "Authorization")
      request.setValue(String(record.protocolRevision), forHTTPHeaderField: "X-Outpost-Mobile-Protocol")
      self.apiSession.dataTask(with: request) { _, response, _ in
        let status = (response as? HTTPURLResponse)?.statusCode
        self.queue.async {
          let targetStore = self.coordinator.store(for: owner)
          guard let current = targetStore.get(record.transferId), current.state == .running || current.state == .queued else {
            return
          }
          switch status {
          case 404, 410:
            self.recreateUploadSessionLocked(current, oldId: id, client: client)
          case .some(let code) where code != 200 && code != 204:
            self.failLocked(record.transferId, TransferHTTP.errorInfo(status: code, body: nil, fallbackCode: "upload_failed"), ownerProcess: owner)
          default:
            self.failLocked(record.transferId, fallback, ownerProcess: owner)
          }
        }
      }.resume()
    }
  }

  static func innermostError(_ error: Error) -> Error {
    if let apiError = error as? TUSAPIError, case .underlyingError(let inner) = apiError {
      return innermostError(inner)
    }
    if let clientError = error as? TUSClientError {
      switch clientError {
      case .couldNotCreateFileOnServer(let inner), .couldNotUploadFile(let inner), .couldNotGetFileStatus(let inner):
        return innermostError(inner)
      default:
        break
      }
    }
    return error
  }

  /// HTTP status (when TUSKit kept it) and which request failed.
  static func uploadFailureStatus(from error: Error) -> (Int?, TransferHTTP.UploadPhase) {
    var phase = TransferHTTP.UploadPhase.patch
    var current: Error = error
    while true {
      if let clientError = current as? TUSClientError {
        switch clientError {
        case .couldNotCreateFileOnServer(let inner):
          phase = .create
          current = inner
          continue
        case .couldNotGetFileStatus(let inner):
          phase = .resume
          current = inner
          continue
        case .couldNotUploadFile(let inner):
          phase = .patch
          current = inner
          continue
        default:
          return (nil, phase)
        }
      }
      if let apiError = current as? TUSAPIError {
        switch apiError {
        case .failedRequest(let response, _):
          return (response.statusCode, phase)
        case .underlyingError(let inner):
          current = inner
          continue
        default:
          return (nil, phase)
        }
      }
      return (nil, phase)
    }
  }

  private func record(forUpload id: UUID) -> TransferRecord? {
    let key = id.uuidString
    if let own = store.find(where: { $0.tusUploadId == key }) {
      return own
    }
    if process == .app {
      return coordinator.allRecords().first(where: { $0.tusUploadId == key })
    }
    return nil
  }

  private func recordStore(for record: TransferRecord) -> TransferRecordStore {
    coordinator.store(for: record.ownerProcess)
  }

  private func failLocked(_ transferId: String, _ error: TransferErrorInfo, ownerProcess: TransferProcess? = nil) {
    let targetStore = ownerProcess.map { coordinator.store(for: $0) } ?? store
    let failed = targetStore.update(transferId) {
      $0.state = .failed
      $0.error = error
      $0.updatedAt = Date()
    }
    emitState(failed)
  }

  private func cancelExtensionRecordLocked(_ record: TransferRecord, owner: TransferProcess) {
    guard let id = record.tusUploadId.flatMap(UUID.init(uuidString:)),
          let bucket = bucket(for: record) else {
      return
    }
    let storage = paths.tusStorage(bucket: bucket.name, process: owner)
    TusParking.unpark(id: id, storage: storage)
    if let adopted = adoptedClientLocked(for: owner, bucket: bucket) {
      let remote = (try? adopted.getStoredUploads())?.first(where: { $0.id == id })?.remoteDestination
        .flatMap { TransferHTTP.isSameOrigin($0, instanceUrl: record.instanceUrl) ? $0 : nil }
      _ = try? adopted.cancelAndDelete(id: id)
      if let remote {
        sendTusDelete(remote, protocolRevision: record.protocolRevision)
      }
    } else if let rawUrl = record.uploadUrl,
              let remote = URL(string: rawUrl),
              TransferHTTP.isSameOrigin(remote, instanceUrl: record.instanceUrl) {
      sendTusDelete(remote, protocolRevision: record.protocolRevision)
    }
  }

  /// Downloads still marked running whose task is gone (the user force-quit the app or the
  /// OS dropped it) become failed-and-resumable instead of spinning forever.
  private func reconcileOrphanedDownloadsLocked(liveTaskIds: Set<String>) {
    for record in store.all() where record.kind == .download
      && (record.state == .running || record.state == .queued)
      && record.updatedAt < bootstrappedAt
      && !liveTaskIds.contains(record.transferId) {
      failLocked(record.transferId, TransferErrorInfo(code: "interrupted", message: "The download stopped while the app was closed."))
    }
  }

  private func cancelLocked(_ record: TransferRecord) {
    switch record.kind {
    case .upload:
      guard let id = record.tusUploadId.flatMap(UUID.init(uuidString:)), let client = client(for: record) else { return }
      if let bucket = bucket(for: record) {
        TusParking.unpark(id: id, storage: paths.tusStorage(bucket: bucket.name))
      }
      let remote = (try? client.getStoredUploads())?.first(where: { $0.id == id })?.remoteDestination
        .flatMap { TransferHTTP.isSameOrigin($0, instanceUrl: record.instanceUrl) ? $0 : nil }
      _ = try? client.cancelAndDelete(id: id)
      if let remote {
        sendTusDelete(remote, protocolRevision: record.protocolRevision)
      }
    case .download:
      downloadTasks.removeValue(forKey: record.transferId)?.cancel()
      try? FileManager.default.removeItem(at: paths.resumeDataFile(transferId: record.transferId))
      removePartialDownload(record)
    }
  }

  private func removePartialDownload(_ record: TransferRecord) {
    // Background download tasks write into the system's own temporary folder,
    // so only the resume data is ours to delete here.
    try? FileManager.default.removeItem(at: paths.resumeDataFile(transferId: record.transferId))
  }

  private func generateHeaders(
    uploadId: UUID,
    headers: [String: String],
    client: TUSClient?,
    completion: @escaping ([String: String]) -> Void
  ) {
    tokenQueue.async { [weak self] in
      guard let self else {
        completion(headers)
        return
      }
      let record = self.record(forUpload: uploadId)
      if let record, let client, self.coordinator.isCancelledBySignOut(record) {
        self.queue.async {
          _ = try? client.cancelAndDelete(id: uploadId)
          let targetStore = self.recordStore(for: record)
          let cancelled = targetStore.update(record.transferId) {
            $0.state = .cancelled
            $0.updatedAt = Date()
          }
          self.emitState(cancelled)
        }
        return
      }
      if let record, let client, !self.uploadDestinationIsTrusted(uploadId, record: record, client: client) {
        // Never answer: TUSKit sends nothing (no token, no file bytes) to a `Location`
        // off the Instance. Fail the transfer and drop the TUSKit upload instead.
        self.queue.async { self.refuseForeignUploadLocked(record.transferId, id: uploadId, client: client) }
        return
      }
      let revision = record?.protocolRevision
        ?? Int(headers["X-Outpost-Mobile-Protocol"] ?? "") ?? 1
      self.tokenLock.lock()
      let stale = self.forceRefreshUploads.remove(uploadId) != nil ? self.lastUploadTokens[uploadId] : nil
      self.tokenLock.unlock()
      var next = headers
      if let token = try? self.tokenProvider.accessToken(protocolRevision: revision, staleAccessToken: stale) {
        next["Authorization"] = "Bearer \(token)"
        self.tokenLock.lock()
        self.lastUploadTokens[uploadId] = token
        self.tokenLock.unlock()
      } else {
        // TUSKit merges these headers over the last ones it stored, so removing the key
        // would resend the previous token. Blank it so the Instance answers 401 instead.
        next["Authorization"] = ""
      }
      completion(next)
    }
  }

  /// The creation `POST` has no session URL yet and goes to the Instance's own endpoint.
  /// Every later request goes to the `Location` the Instance answered with, which must
  /// share its origin. Checked once per upload id, since TUSKit never changes it.
  private func uploadDestinationIsTrusted(_ id: UUID, record: TransferRecord, client: TUSClient) -> Bool {
    tokenLock.lock()
    let known = trustedUploadDestinations.contains(id)
    tokenLock.unlock()
    if known { return true }
    guard let remote = (try? client.getStoredUploads())?.first(where: { $0.id == id })?.remoteDestination else {
      return true
    }
    guard TransferHTTP.isSameOrigin(remote, instanceUrl: record.instanceUrl) else { return false }
    tokenLock.lock()
    trustedUploadDestinations.insert(id)
    tokenLock.unlock()
    return true
  }

  private func refuseForeignUploadLocked(_ transferId: String, id: UUID, client: TUSClient) {
    _ = try? client.cancelAndDelete(id: id)
    tokenLock.lock()
    lastUploadTokens.removeValue(forKey: id)
    tokenLock.unlock()
    guard let (owner, current) = coordinator.findPartition(for: transferId), !current.state.isTerminal else { return }
    failLocked(transferId, Self.foreignUploadLocationError, ownerProcess: owner)
  }

  static let foreignUploadLocationError = TransferErrorInfo(
    code: "invalid_upload_location",
    message: "The Instance sent an upload address on another server."
  )

  private func sendTusDelete(_ url: URL, protocolRevision: Int) {
    tokenQueue.async { [apiSession, tokenProvider] in
      guard let token = try? tokenProvider.accessToken(protocolRevision: protocolRevision, staleAccessToken: nil) else {
        return
      }
      var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 15)
      request.httpMethod = "DELETE"
      request.setValue("1.0.0", forHTTPHeaderField: "Tus-Resumable")
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue(String(protocolRevision), forHTTPHeaderField: "X-Outpost-Mobile-Protocol")
      apiSession.dataTask(with: request).resume()
    }
  }

  /// After TUSKit reports the last chunk, ask the Instance which Drive item the
  /// upload committed to (`HEAD` returns `X-Outpost-Item-Id` and `ETag`).
  private func fetchCommittedItem(uploadURL: URL, transferId: String, protocolRevision: Int) {
    tokenQueue.async { [weak self] in
      guard let self else { return }
      guard let token = try? self.tokenProvider.accessToken(protocolRevision: protocolRevision, staleAccessToken: nil) else {
        self.queue.async { self.completeUploadLocked(transferId: transferId, uploadURL: uploadURL, itemId: nil, etag: nil) }
        return
      }
      var request = URLRequest(url: uploadURL, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 30)
      request.httpMethod = "HEAD"
      request.setValue("1.0.0", forHTTPHeaderField: "Tus-Resumable")
      request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
      request.setValue(String(protocolRevision), forHTTPHeaderField: "X-Outpost-Mobile-Protocol")
      self.apiSession.dataTask(with: request) { _, response, _ in
        let http = response as? HTTPURLResponse
        let itemId = http?.value(forHTTPHeaderField: "X-Outpost-Item-Id")
        let etag = http?.value(forHTTPHeaderField: "ETag")
        self.queue.async {
          self.completeUploadLocked(transferId: transferId, uploadURL: uploadURL, itemId: itemId, etag: etag)
        }
      }.resume()
    }
  }

  private func completeUploadLocked(transferId: String, uploadURL: URL, itemId: String?, etag: String?, ownerProcess: TransferProcess? = nil) {
    let targetStore = ownerProcess.map { coordinator.store(for: $0) }
      ?? coordinator.findPartition(for: transferId).map { coordinator.store(for: $0.0) }
      ?? store
    let completed = targetStore.update(transferId) {
      $0.state = .completed
      $0.bytesTransferred = $0.totalBytes
      $0.uploadUrl = uploadURL.absoluteString
      $0.itemId = itemId
      $0.etag = etag
      $0.error = nil
      $0.updatedAt = Date()
    }
    lastPersistedBytes.removeValue(forKey: transferId)
    emitState(completed)
  }

  private func launchDownloadLocked(transferId: String, resumeData: Data?, staleAccessToken: String?) {
    guard let record = store.get(transferId),
          let itemId = record.downloadItemId,
          let url = TransferHTTP.downloadEndpoint(instanceUrl: record.instanceUrl, itemId: itemId),
          let session = downloadSessions[record.requiresUnmeteredNetwork] else {
      failLocked(transferId, TransferErrorInfo(code: "invalid_request", message: "Download request is incomplete."))
      return
    }
    tokenQueue.async { [weak self] in
      guard let self else { return }
      let token: String
      do {
        token = try self.tokenProvider.accessToken(
          protocolRevision: record.protocolRevision,
          staleAccessToken: staleAccessToken
        )
      } catch let error as AccessTokenError {
        self.queue.async { self.failLocked(transferId, TransferErrorInfo(code: error.code, message: error.localizedDescription)) }
        return
      } catch {
        self.queue.async { self.failLocked(transferId, TransferErrorInfo(code: "token_unavailable", message: error.localizedDescription)) }
        return
      }
      self.queue.async {
        guard let current = self.store.get(transferId), current.state == .queued || current.state == .running else {
          return
        }
        let task: URLSessionDownloadTask
        if let resumeData, let refreshed = ResumeDataRewriter.replacingAuthorization(in: resumeData, with: token) {
          // Resume from the saved offset, but with the token fetched just now.
          task = session.downloadTask(withResumeData: refreshed)
        } else {
          var request = URLRequest(url: url, cachePolicy: .reloadIgnoringLocalCacheData, timeoutInterval: 60)
          request.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
          request.setValue(String(record.protocolRevision), forHTTPHeaderField: "X-Outpost-Mobile-Protocol")
          task = session.downloadTask(with: request)
        }
        task.taskDescription = transferId
        if record.totalBytes > 0 {
          task.countOfBytesClientExpectsToReceive = record.totalBytes
        }
        self.downloadTasks[transferId] = task
        let running = self.store.update(transferId) {
          $0.state = .running
          $0.updatedAt = Date()
        }
        self.emitState(running)
        task.resume()
      }
    }
  }

  private func recordProgress(
    transferId: String,
    kind: TransferKind,
    bytes: Int64,
    total: Int64,
    ownerProcess: TransferProcess? = nil
  ) {
    let last = lastPersistedBytes[transferId] ?? 0
    let persist = bytes - last >= Self.persistEveryBytes || bytes >= total
    if persist {
      lastPersistedBytes[transferId] = bytes
    }
    let targetStore = ownerProcess.map { coordinator.store(for: $0) } ?? store
    targetStore.update(transferId, persist: persist) {
      $0.bytesTransferred = bytes
      if total > 0 {
        $0.totalBytes = total
      }
    }
    emit(Self.progressEvent, [
      "transferId": transferId,
      "kind": kind.rawValue,
      "bytesTransferred": bytes,
      "totalBytes": total,
    ])
  }

  static func transferError(from error: Error) -> TransferErrorInfo {
    if let apiError = error as? TUSAPIError {
      switch apiError {
      case .failedRequest(let response, let data):
        return TransferHTTP.errorInfo(status: response.statusCode, body: data, fallbackCode: "upload_failed")
      case .underlyingError(let inner):
        return transferError(from: inner)
      default:
        return TransferErrorInfo(code: "upload_failed", message: apiError.localizedDescription)
      }
    }
    if let clientError = error as? TUSClientError {
      switch clientError {
      case .couldNotCreateFileOnServer(let inner),
           .couldNotUploadFile(let inner),
           .couldNotGetFileStatus(let inner):
        return transferError(from: inner)
      default:
        return TransferErrorInfo(code: "upload_failed", message: clientError.localizedDescription)
      }
    }
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain {
      return TransferErrorInfo(code: "network_error", message: nsError.localizedDescription)
    }
    return TransferErrorInfo(code: "upload_failed", message: error.localizedDescription)
  }
}

// MARK: - TUSKit delegate (called on `queue`)

extension OutpostTransferManager: TUSClientDelegate {
  public func didStartUpload(id: UUID, context: [String: String]?, client: TUSClient) {
    enforcePauseGate(id: id, client: client)
  }

  public func progressFor(id: UUID, context: [String: String]?, bytesUploaded: Int, totalBytes: Int, client: TUSClient) {
    guard !enforcePauseGate(id: id, client: client), let record = record(forUpload: id) else { return }
    authRetried.remove(record.transferId)
    recordProgress(
      transferId: record.transferId,
      kind: .upload,
      bytes: Int64(bytesUploaded),
      total: Int64(totalBytes),
      ownerProcess: record.ownerProcess
    )
  }

  public func didFinishUpload(id: UUID, url: URL, context: [String: String]?, client: TUSClient) {
    guard let record = record(forUpload: id), record.state != .cancelled else { return }
    if coordinator.isCancelledBySignOut(record) {
      _ = try? client.cancelAndDelete(id: id)
      return
    }
    authRetried.remove(record.transferId)
    recreatedSessions.remove(record.transferId)
    tokenLock.lock()
    lastUploadTokens.removeValue(forKey: id)
    trustedUploadDestinations.remove(id)
    tokenLock.unlock()
    guard TransferHTTP.isSameOrigin(url, instanceUrl: record.instanceUrl) else {
      failLocked(record.transferId, Self.foreignUploadLocationError, ownerProcess: record.ownerProcess)
      return
    }
    fetchCommittedItem(uploadURL: url, transferId: record.transferId, protocolRevision: record.protocolRevision)
  }

  public func uploadFailed(id: UUID, error: Error, context: [String: String]?, client: TUSClient) {
    guard let record = record(forUpload: id), record.state == .running || record.state == .queued else { return }
    if coordinator.isCancelledBySignOut(record) {
      _ = try? client.cancelAndDelete(id: id)
      let cancelled = recordStore(for: record).update(record.transferId) {
        $0.state = .cancelled
        $0.updatedAt = Date()
      }
      emitState(cancelled)
      return
    }
    handleUploadFailureLocked(record: record, id: id, client: client, error: error)
  }

  public func fileError(error: TUSClientError, client: TUSClient) {
    NSLog("[OutpostTus] TUSKit file error: \(error.localizedDescription)")
  }

  public func fileError(id: UUID?, error: TUSClientError, client: TUSClient) {
    guard let id, let record = record(forUpload: id), !record.state.isTerminal else {
      NSLog("[OutpostTus] TUSKit file error: \(error.localizedDescription)")
      return
    }
    failLocked(record.transferId, TransferErrorInfo(code: "staging_failed", message: error.localizedDescription), ownerProcess: record.ownerProcess)
  }

  public func totalProgress(bytesUploaded: Int, totalBytes: Int, client: TUSClient) {}

  /// TUSKit's `start()` reschedules every unfinished upload after a relaunch,
  /// including ones the user paused or cancelled by sign-out. Stop those as soon as they report in.
  @discardableResult
  private func enforcePauseGate(id: UUID, client: TUSClient) -> Bool {
    guard let record = record(forUpload: id) else { return false }
    if coordinator.isCancelledBySignOut(record) {
      _ = try? client.cancelAndDelete(id: id)
      let cancelled = recordStore(for: record).update(record.transferId) {
        $0.state = .cancelled
        $0.updatedAt = Date()
      }
      emitState(cancelled)
      return true
    }
    if record.state == .paused || record.state == .cancelled {
      try? client.cancel(id: id)
      return true
    }
    return false
  }
}

// MARK: - Background download delegate (called on `queue`)

extension OutpostTransferManager: URLSessionDownloadDelegate {
  public func urlSession(
    _ session: URLSession,
    downloadTask: URLSessionDownloadTask,
    didWriteData bytesWritten: Int64,
    totalBytesWritten: Int64,
    totalBytesExpectedToWrite: Int64
  ) {
    guard let transferId = downloadTask.taskDescription, store.get(transferId)?.state == .running else { return }
    authRetried.remove(transferId)
    let total = totalBytesExpectedToWrite > 0 ? totalBytesExpectedToWrite : (store.get(transferId)?.totalBytes ?? 0)
    recordProgress(transferId: transferId, kind: .download, bytes: totalBytesWritten, total: total)
  }

  public func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {
    guard let transferId = downloadTask.taskDescription, let record = store.get(transferId),
          record.state == .running else { return }
    let status = (downloadTask.response as? HTTPURLResponse)?.statusCode ?? 0
    guard (200...299).contains(status) else {
      let body = try? Data(contentsOf: location)
      downloadTasks.removeValue(forKey: transferId)
      if status == 401 && !authRetried.contains(transferId) {
        // The token expired before the OS ran this task: retry once past it.
        authRetried.insert(transferId)
        let staleToken = downloadTask.originalRequest?.value(forHTTPHeaderField: "Authorization")?
          .replacingOccurrences(of: "Bearer ", with: "")
        let queued = store.update(transferId) {
          $0.state = .queued
          $0.error = nil
        }
        emitState(queued)
        launchDownloadLocked(transferId: transferId, resumeData: nil, staleAccessToken: staleToken)
        return
      }
      failLocked(transferId, TransferHTTP.errorInfo(status: status, body: body, fallbackCode: "download_failed"))
      return
    }
    guard let relativePath = record.relativePath,
          let destination = paths.offlineDestination(relativePath: relativePath) else {
      failLocked(transferId, TransferErrorInfo(code: "invalid_destination", message: "Offline destination is invalid."))
      return
    }
    do {
      let fileManager = FileManager.default
      try TransferPaths.ensureDirectory(destination.deletingLastPathComponent())
      if fileManager.fileExists(atPath: destination.path) {
        try fileManager.removeItem(at: destination)
      }
      try fileManager.moveItem(at: location, to: destination)
      try fileManager.setAttributes(
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
        ofItemAtPath: destination.path
      )
      TransferPaths.excludeFromBackup(destination)
      let size = (try? fileManager.attributesOfItem(atPath: destination.path)[.size] as? NSNumber)?.int64Value ?? 0
      let completed = store.update(transferId) {
        $0.state = .completed
        $0.bytesTransferred = size
        $0.totalBytes = size
        $0.fileUri = destination.absoluteString
        $0.error = nil
        $0.updatedAt = Date()
      }
      downloadTasks.removeValue(forKey: transferId)
      lastPersistedBytes.removeValue(forKey: transferId)
      authRetried.remove(transferId)
      emitState(completed)
    } catch {
      failLocked(transferId, TransferErrorInfo(code: "storage_failed", message: error.localizedDescription))
    }
  }

  public func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    guard let error, let transferId = task.taskDescription, let record = store.get(transferId) else { return }
    if downloadTasks[transferId] === task {
      downloadTasks.removeValue(forKey: transferId)
    }
    guard record.state == .running || record.state == .queued else { return }
    let nsError = error as NSError
    if let resumeData = nsError.userInfo[NSURLSessionDownloadTaskResumeData] as? Data {
      try? resumeData.write(
        to: paths.resumeDataFile(transferId: transferId),
        options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication]
      )
    }
    failLocked(transferId, TransferErrorInfo(code: "network_error", message: nsError.localizedDescription))
  }

  public func urlSessionDidFinishEvents(forBackgroundURLSession session: URLSession) {
    guard let identifier = session.configuration.identifier else { return }
    finishBackgroundEvents(identifier: identifier)
  }
}

/// Lets TUSKit's header generator reach the client it was built for without a retain cycle.
private final class WeakClientRef: @unchecked Sendable {
  weak var client: TUSClient?
}

private struct AdoptedBucketKey: Hashable {
  let process: TransferProcess
  let bucket: UploadBucket
}

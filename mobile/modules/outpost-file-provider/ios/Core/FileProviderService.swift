import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

/// Core pure-Swift engine backing `OutpostFileProvider` (`NSFileProviderReplicatedExtension`).
///
/// Self-contained (`ADR-0036`): never opens app-private SQLite databases; talks directly
/// to the signed-in Outpost `Instance` using `OutpostAuthStoreCore`, streams downloads
/// and uploads via file URLs within the ~15–20 MB Jetsam budget, uses `OutpostTus` for
/// large (`>5 MiB`) uploads, queues offline file saves with byte-checked `412` conflict
/// resolution, rejects offline structural edits immediately, enforces read-only mode when
/// the server lacks `drive_write_etag`, polls S3 `202 Accepted` jobs with bounded backoff,
/// and serves best-effort thumbnails with instant OS icon fallback.
public final class FileProviderService: @unchecked Sendable {
  public let authStore: OutpostAuthStoreCore
  public let httpClient: FileProviderHttpClient
  public let stateStore: FileProviderStateStore
  public let backgroundUploader: FileProviderBackgroundUploader
  public let simpleUploadThresholdBytes: Int64
  public let jobPollMaxDurationSeconds: TimeInterval
  public let jobPollScheduleSeconds: [TimeInterval]
  private let clock: @Sendable () -> Date
  private let sleep: @Sendable (TimeInterval) -> Void
  private let generateId: @Sendable () -> String
  private let onParentRefreshNeeded: (@Sendable (String?) -> Void)?

  public init(
    authStore: OutpostAuthStoreCore,
    httpClient: FileProviderHttpClient = URLSessionFileProviderHttpClient(),
    stateStore: FileProviderStateStore,
    backgroundUploader: FileProviderBackgroundUploader = UnavailableFileProviderUploader(),
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    jobPollMaxDurationSeconds: TimeInterval = FileProviderConstants.jobPollMaxDurationSeconds,
    jobPollScheduleSeconds: [TimeInterval] = FileProviderConstants.jobPollScheduleSeconds,
    clock: @escaping @Sendable () -> Date = { Date() },
    sleep: @escaping @Sendable (TimeInterval) -> Void = { interval in
      if interval > 0 {
        Thread.sleep(forTimeInterval: interval)
      }
    },
    generateId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
    onParentRefreshNeeded: (@Sendable (String?) -> Void)? = nil
  ) {
    self.authStore = authStore
    self.httpClient = httpClient
    self.stateStore = stateStore
    self.backgroundUploader = backgroundUploader
    self.simpleUploadThresholdBytes = simpleUploadThresholdBytes
    self.jobPollMaxDurationSeconds = jobPollMaxDurationSeconds
    self.jobPollScheduleSeconds = jobPollScheduleSeconds
    self.clock = clock
    self.sleep = sleep
    self.generateId = generateId
    self.onParentRefreshNeeded = onParentRefreshNeeded
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    backgroundUploader: FileProviderBackgroundUploader = UnavailableFileProviderUploader(),
    onParentRefreshNeeded: (@Sendable (String?) -> Void)? = nil
  ) -> FileProviderService {
    FileProviderService(
      authStore: OutpostAuthStoreCore.fromBundle(bundle),
      httpClient: URLSessionFileProviderHttpClient(),
      stateStore: FileProviderStateStore.fromBundle(bundle),
      backgroundUploader: backgroundUploader,
      onParentRefreshNeeded: onParentRefreshNeeded
    )
  }

  // MARK: - Capabilities & Auth

  /// Write operations are enabled strictly when signed in AND the shared server
  /// capability snapshot for the signed-in Instance advertises `drive_write_etag` (ADR-0037).
  public func isWriteEnabled() -> Bool {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn,
          let markerUrl = marker.instanceUrl,
          let normalizedMarkerOrigin = FileProviderInstanceURLResolver.normalizeOrigin(markerUrl),
          let caps = authStore.getSharedCapabilities(),
          let normalizedCapsOrigin = FileProviderInstanceURLResolver.normalizeOrigin(caps.instanceUrl),
          normalizedMarkerOrigin == normalizedCapsOrigin else {
      return false
    }
    return caps.hasCapability(FileProviderConstants.driveWriteETagCapability)
  }

  public func clearState() throws {
    try stateStore.clearAll()
  }

  private func requireAuthenticated() throws -> FileProviderAuthHelper.AuthenticatedContext {
    switch FileProviderAuthHelper.acquireAccessToken(authStore: authStore, now: clock()) {
    case .ready(let context):
      return context
    case .unauthenticated:
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    case .transientFailure(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func requireWriteEnabled() throws -> FileProviderAuthHelper.AuthenticatedContext {
    let context = try requireAuthenticated()
    guard isWriteEnabled() else {
      throw FileProviderError.readOnlyServer
    }
    return context
  }

  // MARK: - Browse & Item Lookup

  public func fetchItem(identifier: String) throws -> FileProviderItemMetadata {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()
    if identifier == FileProviderConstants.rootIdentifier {
      return FileProviderItemMetadata.rootItem(writeEnabled: writeEnabled)
    }
    if identifier.hasPrefix(FileProviderConstants.pendingItemPrefix) {
      let saveId = String(identifier.dropFirst(FileProviderConstants.pendingItemPrefix.count))
      if let pending = stateStore.listPendingSaves().first(where: { $0.id == saveId }) {
        let createdDate = FileProviderDateParser.parseISO8601(pending.createdAt) ?? clock()
        return FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: pending.id,
          itemId: nil,
          parentId: pending.parentId,
          fileName: pending.fileName,
          byteSize: pending.byteSize,
          modifiedAt: createdDate,
          writeETag: pending.baseWriteETag,
          writeEnabled: writeEnabled
        )
      }
      throw FileProviderError.noSuchItem(identifier)
    }

    let item = try fetchDriveItem(id: identifier, context: context)
    if let etag = item.writeETag {
      stateStore.saveWriteETag(etag, for: item.id, name: item.name, parentId: item.parentId, updatedAt: clock())
    }
    return FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled)
  }

  public func enumerateItems(
    parentIdentifier: String,
    cursor: String? = nil,
    limit: Int = FileProviderConstants.defaultPageLimit
  ) throws -> FileProviderEnumerationPage {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()

    var queryItems: [URLQueryItem] = [
      URLQueryItem(name: "limit", value: String(min(max(limit, 1), FileProviderConstants.defaultPageLimit))),
    ]
    if parentIdentifier != FileProviderConstants.rootIdentifier,
       parentIdentifier != FileProviderConstants.workingSetIdentifier,
       !parentIdentifier.isEmpty {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentIdentifier))
    }
    if let cursor, !cursor.isEmpty {
      queryItems.append(URLQueryItem(name: "cursor", value: cursor))
    }

    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items",
      queryItems: queryItems
    )

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: parentIdentifier)
    }

    let listing: DriveListingResponseDTO
    do {
      listing = try JSONDecoder().decode(DriveListingResponseDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive folder listing."
      )
    }

    stateStore.saveWriteETags(from: listing.items, updatedAt: clock())
    let latestSeq = response.headerValue("X-Outpost-Latest-Seq").flatMap(Int64.init)
    let metadataItems = listing.items.map {
      FileProviderItemMetadata.fromDriveItem($0, writeEnabled: writeEnabled)
    }

    return FileProviderEnumerationPage(
      items: metadataItems,
      nextCursor: listing.hasMore ? listing.nextCursor : nil,
      hasMore: listing.hasMore && (listing.nextCursor?.isEmpty == false),
      latestSeq: latestSeq
    )
  }

  // MARK: - Delta Enumeration (/api/v1/sync/changes)

  public func currentSyncAnchor() throws -> FileProviderSyncAnchor {
    let context = try requireAuthenticated()
    // Prefer X-Outpost-Latest-Seq from a minimal root listing so we never trigger 410
    // on an already-pruned seq=0 change log.
    let listResponse = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items",
      queryItems: [URLQueryItem(name: "limit", value: "1")]
    )
    if (200...299).contains(listResponse.statusCode),
       let seqStr = listResponse.headerValue("X-Outpost-Latest-Seq"),
       let latestSeq = Int64(seqStr) {
      return FileProviderSyncAnchor(seq: latestSeq)
    }

    let syncResponse = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/sync/changes",
      queryItems: [
        URLQueryItem(name: "since", value: "0"),
        URLQueryItem(name: "pillars", value: "drive"),
        URLQueryItem(name: "limit", value: "1"),
      ]
    )
    if (200...299).contains(syncResponse.statusCode),
       let decoded = try? JSONDecoder().decode(SyncChangesResponseDTO.self, from: syncResponse.body) {
      return FileProviderSyncAnchor(seq: decoded.latestSeq)
    }
    if syncResponse.statusCode == 410,
       let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: syncResponse.body),
       let latestSeq = problem.latestSeq {
      return FileProviderSyncAnchor(seq: latestSeq)
    }
    throw mapHttpError(syncResponse)
  }

  public func enumerateChanges(
    since anchor: FileProviderSyncAnchor,
    limit: Int = FileProviderConstants.defaultPageLimit
  ) throws -> FileProviderChangesPage {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()

    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/sync/changes",
      queryItems: [
        URLQueryItem(name: "since", value: String(anchor.seq)),
        URLQueryItem(name: "pillars", value: "drive"),
        URLQueryItem(name: "limit", value: String(min(max(limit, 1), FileProviderConstants.defaultPageLimit))),
      ]
    )

    if response.statusCode == 410 {
      throw FileProviderError.syncAnchorExpired
    }
    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response)
    }

    let decoded: SyncChangesResponseDTO
    do {
      decoded = try JSONDecoder().decode(SyncChangesResponseDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode sync changes response."
      )
    }

    // Collapse multiple events for the same resource_id in sequence order so the
    // latest op wins.
    var latestOpById: [String: String] = [:]
    var orderedIds: [String] = []
    var maxSeq = anchor.seq
    for change in decoded.items {
      if change.seq > maxSeq {
        maxSeq = change.seq
      }
      guard change.pillar.lowercased() == "drive",
            change.resourceType.lowercased() == "item" else { continue }
      if latestOpById[change.resourceId] == nil {
        orderedIds.append(change.resourceId)
      }
      latestOpById[change.resourceId] = change.op.lowercased()
    }

    var updatedItems: [FileProviderItemMetadata] = []
    var deletedIds: [String] = []

    for resourceId in orderedIds {
      let op = latestOpById[resourceId] ?? "upsert"
      if op == "delete" {
        stateStore.removeWriteETag(for: resourceId)
        deletedIds.append(resourceId)
      } else {
        do {
          let item = try fetchDriveItem(id: resourceId, context: context)
          if let etag = item.writeETag {
            stateStore.saveWriteETag(etag, for: item.id, name: item.name, parentId: item.parentId, updatedAt: clock())
          }
          updatedItems.append(FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled))
        } catch FileProviderError.noSuchItem {
          // Item was deleted/trashed after the upsert event was recorded.
          stateStore.removeWriteETag(for: resourceId)
          deletedIds.append(resourceId)
        }
      }
    }

    let nextSeq = decoded.hasMore ? maxSeq : max(maxSeq, decoded.latestSeq)
    return FileProviderChangesPage(
      updatedItems: updatedItems,
      deletedItemIdentifiers: deletedIds,
      nextAnchor: FileProviderSyncAnchor(seq: nextSeq),
      hasMore: decoded.hasMore
    )
  }

  // MARK: - Streaming Download (Materialize)

  public func fetchContents(
    itemIdentifier: String,
    destinationURL: URL
  ) throws -> FileProviderDownloadOutcome {
    let context = try requireAuthenticated()
    let writeEnabled = isWriteEnabled()

    let item = try fetchDriveItem(id: itemIdentifier, context: context)
    if item.isFolder {
      throw FileProviderError.invalidOperation("Folders cannot be downloaded as file contents.")
    }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemIdentifier))/download",
      destinationURL: destinationURL
    )

    guard (200...299).contains(download.statusCode), let fileURL = download.fileURL else {
      throw mapHttpError(
        FileProviderHttpResponse(
          statusCode: download.statusCode,
          headers: download.headers,
          body: download.errorBody
        ),
        itemId: itemIdentifier
      )
    }

    let headerWriteETag = FileProviderItemMetadata.normalizedStrongETag(
      download.headerValue("X-Outpost-Write-ETag")
    )
    let effectiveWriteETag = headerWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    if let effectiveWriteETag {
      stateStore.saveWriteETag(
        effectiveWriteETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        updatedAt: clock()
      )
    }

    let metadata = FileProviderItemMetadata.fromDriveItem(
      item,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveWriteETag
    )
    return FileProviderDownloadOutcome(
      fileURL: fileURL,
      item: metadata,
      writeETag: effectiveWriteETag
    )
  }

  // MARK: - Create Item (Save/Copy into Drive or Create Folder)

  public func createItem(
    parentIdentifier: String,
    filename: String,
    isFolder: Bool,
    contentsURL: URL?
  ) throws -> FileProviderMutationOutcome {
    let context = try requireWriteEnabled()
    let trimmedName = filename.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedName.isEmpty else {
      throw FileProviderError.invalidName("Filename must not be empty.")
    }

    let remoteParentId: String? = (parentIdentifier == FileProviderConstants.rootIdentifier || parentIdentifier.isEmpty)
      ? nil
      : parentIdentifier

    if isFolder {
      return try createFolder(parentId: remoteParentId, name: trimmedName, context: context)
    }

    guard let contentsURL else {
      throw FileProviderError.invalidOperation("File contents URL is required to create a Drive file.")
    }

    let idempotencyKey = generateId()
    do {
      let result = try uploadNewFile(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        idempotencyKey: idempotencyKey,
        context: context
      )
      return FileProviderMutationOutcome(item: result, queuedOffline: false)
    } catch let error where isOfflineError(error) {
      let saveId = generateId()
      let pending = try stateStore.enqueuePendingSave(
        saveId: saveId,
        itemId: nil,
        parentId: remoteParentId,
        fileName: trimmedName,
        baseWriteETag: nil,
        sourceFileURL: contentsURL,
        idempotencyKey: idempotencyKey,
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        now: clock()
      )
      let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: pending.id,
        itemId: nil,
        parentId: pending.parentId,
        fileName: pending.fileName,
        byteSize: pending.byteSize,
        modifiedAt: clock(),
        writeETag: nil,
        writeEnabled: true
      )
      return FileProviderMutationOutcome(item: placeholder, queuedOffline: true)
    }
  }

  private func createFolder(
    parentId: String?,
    name: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    var payload: [String: Any] = ["name": name]
    if let parentId {
      payload["parent_id"] = parentId
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/items/folders",
        extraHeaders: [
          "Content-Type": "application/json",
          "Idempotency-Key": generateId(),
        ],
        body: body
      )
    } catch let error where isOfflineError(error) {
      throw FileProviderError.offlineMutationNotSupported(operation: "create folders")
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    return FileProviderMutationOutcome(
      item: FileProviderItemMetadata.fromDriveItem(item, writeEnabled: true)
    )
  }

  // MARK: - Modify Item (Edit in place, Rename, Move)

  public func modifyItem(
    itemIdentifier: String,
    parentIdentifier: String?,
    filename: String?,
    parentChanged: Bool,
    filenameChanged: Bool,
    contentsChanged: Bool,
    baseWriteETag: String?,
    contentsURL: URL?,
    temporaryDirectoryURL: URL
  ) throws -> FileProviderMutationOutcome {
    let context = try requireWriteEnabled()
    var jobStillRunning = false
    var currentItem: FileProviderDriveItem?

    // 1. Structural mutations (rename, move) are strictly online-only (ADR-0036):
    // fail immediately with a clear offline error when disconnected.
    if filenameChanged, let newName = filename?.trimmingCharacters(in: .whitespacesAndNewlines), !newName.isEmpty {
      let renameOutcome = try performRename(itemId: itemIdentifier, newName: newName, context: context)
      if let renamed = renameOutcome.item {
        currentItem = renamed
      }
      if renameOutcome.jobStillRunning {
        jobStillRunning = true
      }
    }

    if parentChanged {
      let destinationId: String? = {
        guard let parentIdentifier,
              !parentIdentifier.isEmpty,
              parentIdentifier != FileProviderConstants.rootIdentifier else {
          return nil
        }
        return parentIdentifier
      }()
      let moveOutcome = try performMove(itemId: itemIdentifier, destinationId: destinationId, context: context)
      if let moved = moveOutcome.item {
        currentItem = moved
      }
      if moveOutcome.jobStillRunning {
        jobStillRunning = true
      }
    }

    // 2. Content update (edit in place) uses If-Match with write_etag; queues durably
    // offline and resolves 412 with byte comparison -> keep_both conflict copy only on divergence.
    if contentsChanged {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }

      let cachedRecord = stateStore.writeETagRecord(for: itemIdentifier)
      var resolvedName = filename?.trimmingCharacters(in: .whitespacesAndNewlines)
      if resolvedName?.isEmpty != false {
        resolvedName = currentItem?.name ?? cachedRecord?.name
      }
      var resolvedParentId: String? = {
        if let parentIdentifier {
          return (parentIdentifier == FileProviderConstants.rootIdentifier || parentIdentifier.isEmpty) ? nil : parentIdentifier
        }
        return currentItem?.parentId ?? cachedRecord?.parentId
      }()
      var resolvedWriteETag = FileProviderItemMetadata.normalizedStrongETag(baseWriteETag)
        ?? cachedRecord?.writeETag
        ?? FileProviderItemMetadata.normalizedStrongETag(currentItem?.writeETag)

      if resolvedName == nil || resolvedWriteETag == nil {
        do {
          let fetched = try fetchDriveItem(id: itemIdentifier, context: context)
          currentItem = fetched
          if resolvedName == nil { resolvedName = fetched.name }
          if parentIdentifier == nil { resolvedParentId = fetched.parentId }
          if resolvedWriteETag == nil {
            resolvedWriteETag = FileProviderItemMetadata.normalizedStrongETag(fetched.writeETag)
          }
        } catch let error where isOfflineError(error) {
          // Offline with cached filename & write ETag -> fall through and queue durably.
          if resolvedName == nil {
            throw FileProviderError.serverUnreachable(error.localizedDescription)
          }
        }
      }

      guard let finalName = resolvedName, !finalName.isEmpty else {
        throw FileProviderError.noSuchItem(itemIdentifier)
      }

      let idempotencyKey = generateId()
      do {
        guard let etagForMatch = resolvedWriteETag else {
          throw FileProviderError.invalidOperation("Missing strong write ETag for edit-in-place replacement.")
        }
        let outcome = try replaceFileWithConflictHandling(
          itemId: itemIdentifier,
          parentId: resolvedParentId,
          fileName: finalName,
          ifMatch: etagForMatch,
          sourceURL: contentsURL,
          idempotencyKey: idempotencyKey,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
        return FileProviderMutationOutcome(
          item: outcome.item,
          queuedOffline: false,
          jobStillRunning: jobStillRunning || outcome.jobStillRunning,
          conflictResolution: outcome.conflictResolution
        )
      } catch let error where isOfflineError(error) {
        let saveId = generateId()
        let pending = try stateStore.enqueuePendingSave(
          saveId: saveId,
          itemId: itemIdentifier,
          parentId: resolvedParentId,
          fileName: finalName,
          baseWriteETag: resolvedWriteETag,
          sourceFileURL: contentsURL,
          idempotencyKey: idempotencyKey,
          instanceUrl: context.instanceUrl,
          userId: context.userId,
          now: clock()
        )
        let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: pending.id,
          itemId: itemIdentifier,
          parentId: resolvedParentId,
          fileName: finalName,
          byteSize: pending.byteSize,
          modifiedAt: clock(),
          writeETag: resolvedWriteETag,
          writeEnabled: true
        )
        return FileProviderMutationOutcome(
          item: placeholder,
          queuedOffline: true,
          jobStillRunning: jobStillRunning
        )
      }
    }

    if let currentItem {
      if let etag = currentItem.writeETag {
        stateStore.saveWriteETag(etag, for: currentItem.id, name: currentItem.name, parentId: currentItem.parentId, updatedAt: clock())
      }
      return FileProviderMutationOutcome(
        item: FileProviderItemMetadata.fromDriveItem(currentItem, writeEnabled: true),
        jobStillRunning: jobStillRunning
      )
    }

    // Fetch updated item metadata after structural change (or S3 job still running).
    let refreshed = try fetchDriveItem(id: itemIdentifier, context: context)
    if let etag = refreshed.writeETag {
      stateStore.saveWriteETag(etag, for: refreshed.id, name: refreshed.name, parentId: refreshed.parentId, updatedAt: clock())
    }
    return FileProviderMutationOutcome(
      item: FileProviderItemMetadata.fromDriveItem(refreshed, writeEnabled: true),
      jobStillRunning: jobStillRunning
    )
  }

  // MARK: - Delete Item (-> Move to Outpost Trash)

  public func deleteItem(itemIdentifier: String) throws -> FileProviderDeleteOutcome {
    let context = try requireWriteEnabled()
    let body = try JSONSerialization.data(
      withJSONObject: ["item_ids": [itemIdentifier]],
      options: [.sortedKeys]
    )

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash",
        extraHeaders: ["Content-Type": "application/json"],
        body: body
      )
    } catch let error where isOfflineError(error) {
      throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
    }

    if response.statusCode == 204 || response.statusCode == 200 {
      stateStore.removeWriteETag(for: itemIdentifier)
      return FileProviderDeleteOutcome(jobStillRunning: false)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let pollOutcome = try pollJob(jobId: jobId, context: context)
      stateStore.removeWriteETag(for: itemIdentifier)
      switch pollOutcome {
      case .succeeded:
        return FileProviderDeleteOutcome(jobStillRunning: false)
      case .stillRunning:
        onParentRefreshNeeded?(nil)
        return FileProviderDeleteOutcome(jobStillRunning: true)
      }
    }

    throw mapHttpError(response, itemId: itemIdentifier)
  }

  // MARK: - Best-Effort Thumbnails

  /// Fetches a thumbnail from `GET /api/v1/drive/items/{id}/thumbnail`.
  /// - `200`/`206` with non-empty bytes: returns thumbnail `Data`.
  /// - `202 Accepted`: performs at most 2 short retries, then returns `nil`.
  /// - `415`, `503`, `404`, `413`, timeout, or any error: returns `nil` immediately
  ///   so iOS Files falls back instantaneously to the OS file-type icon.
  public func fetchThumbnail(itemIdentifier: String, version: String? = nil) -> Data? {
    guard let context = try? requireAuthenticated() else {
      return nil
    }
    var queryItems: [URLQueryItem] = []
    if let version, !version.isEmpty {
      queryItems.append(URLQueryItem(name: "version", value: version))
    }

    let apiPath = "/api/v1/drive/items/\(percentEncodePathSegment(itemIdentifier))/thumbnail"
    for attempt in 0...FileProviderConstants.thumbnailMax202Retries {
      guard let response = try? sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: apiPath,
        queryItems: queryItems
      ) else {
        return nil
      }

      if (response.statusCode == 200 || response.statusCode == 206), !response.body.isEmpty {
        return response.body
      }

      if response.statusCode == 202, attempt < FileProviderConstants.thumbnailMax202Retries {
        let retryAfter = response.headerValue("Retry-After").flatMap(TimeInterval.init)
        let delay = min(
          max(retryAfter ?? FileProviderConstants.thumbnailDefaultRetryDelaySeconds, 0.1),
          FileProviderConstants.thumbnailMaxRetryDelaySeconds
        )
        sleep(delay)
        continue
      }

      // 415 unsupported, 503 busy/indexing, 404, 413, or exhausted 202 retries -> instant OS fallback.
      return nil
    }
    return nil
  }

  // MARK: - Offline Pending Save Replay

  /// Replays queued offline file saves against the signed-in Instance.
  /// - Discards any queued saves belonging to a different Instance or User ID.
  /// - Replays edit-in-place saves with `If-Match: <baseWriteETag>`.
  /// - On `412 version_conflict`: downloads current remote bytes and compares them
  ///   byte-for-byte; identical bytes succeed with zero duplicate, while diverged
  ///   bytes upload a numbered conflict copy (`collision=keep_both`) and trigger a
  ///   parent folder refresh.
  public func replayPendingSaves(temporaryDirectoryURL: URL) -> FileProviderReplaySummary {
    let pending = stateStore.listPendingSaves()
    guard !pending.isEmpty else {
      return FileProviderReplaySummary()
    }
    guard let context = try? requireWriteEnabled() else {
      return FileProviderReplaySummary(retainedOfflineIds: pending.map(\.id))
    }

    let currentOrigin = FileProviderInstanceURLResolver.normalizeOrigin(context.instanceUrl)
    var succeededIds: [String] = []
    var conflictCopyIds: [String] = []
    var retainedOfflineIds: [String] = []
    var discardedMismatchedIds: [String] = []
    var refreshedParents: Set<String> = []

    for save in pending {
      let saveOrigin = FileProviderInstanceURLResolver.normalizeOrigin(save.instanceUrl)
      let userMatches = (save.userId == nil || context.userId == nil || save.userId == context.userId)
      guard saveOrigin == currentOrigin && userMatches else {
        stateStore.removePendingSave(id: save.id)
        discardedMismatchedIds.append(save.id)
        continue
      }

      let payloadURL = stateStore.pendingSavePayloadURL(id: save.id)
      guard FileManager.default.fileExists(atPath: payloadURL.path) else {
        stateStore.removePendingSave(id: save.id)
        discardedMismatchedIds.append(save.id)
        continue
      }

      do {
        if let itemId = save.itemId, let baseETag = save.baseWriteETag {
          let outcome = try replaceFileWithConflictHandling(
            itemId: itemId,
            parentId: save.parentId,
            fileName: save.fileName,
            ifMatch: baseETag,
            sourceURL: payloadURL,
            idempotencyKey: save.idempotencyKey,
            temporaryDirectoryURL: temporaryDirectoryURL,
            context: context
          )
          stateStore.removePendingSave(id: save.id)
          if case .uploadedConflictCopy = outcome.conflictResolution {
            conflictCopyIds.append(save.id)
            refreshedParents.insert(save.parentId ?? FileProviderConstants.rootIdentifier)
          } else {
            succeededIds.append(save.id)
          }
        } else {
          _ = try uploadNewFile(
            parentId: save.parentId,
            fileName: save.fileName,
            sourceURL: payloadURL,
            idempotencyKey: save.idempotencyKey,
            context: context
          )
          stateStore.removePendingSave(id: save.id)
          succeededIds.append(save.id)
          refreshedParents.insert(save.parentId ?? FileProviderConstants.rootIdentifier)
        }
      } catch let error where isOfflineError(error) {
        retainedOfflineIds.append(save.id)
      } catch FileProviderError.notAuthenticated {
        retainedOfflineIds.append(save.id)
        break
      } catch {
        // Non-offline terminal failure (e.g. parent deleted); discard to avoid infinite loop.
        stateStore.removePendingSave(id: save.id)
        discardedMismatchedIds.append(save.id)
      }
    }

    let sortedRefreshed = refreshedParents.sorted()
    for parent in sortedRefreshed {
      onParentRefreshNeeded?(parent == FileProviderConstants.rootIdentifier ? nil : parent)
    }

    return FileProviderReplaySummary(
      succeededIds: succeededIds,
      conflictCopyIds: conflictCopyIds,
      retainedOfflineIds: retainedOfflineIds,
      discardedMismatchedIds: discardedMismatchedIds,
      refreshedParentIds: sortedRefreshed
    )
  }

  // MARK: - S3 202 Accepted Bounded Job Polling

  public func pollJob(
    jobId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderJobPollOutcome {
    let start = clock()
    var stepIndex = 0
    let apiPath = "/api/v1/jobs/\(percentEncodePathSegment(jobId))"

    while true {
      let response = try sendAuthenticated(
        context: context,
        method: "GET",
        apiPath: apiPath
      )

      if (200...299).contains(response.statusCode),
         let job = try? JSONDecoder().decode(WorkspaceJobDTO.self, from: response.body) {
        switch job.status.lowercased() {
        case "succeeded":
          return .succeeded
        case "failed", "cancelled":
          throw FileProviderError.jobFailed(job.lastError ?? "Storage operation \(job.status).")
        default:
          break
        }
      } else if response.statusCode == 404 {
        throw FileProviderError.jobFailed("Background storage job \(jobId) was not found.")
      } else {
        throw mapHttpError(response)
      }

      let elapsed = clock().timeIntervalSince(start)
      if elapsed >= jobPollMaxDurationSeconds {
        return .stillRunning(jobId: jobId)
      }

      let nextDelay: TimeInterval
      if stepIndex < jobPollScheduleSeconds.count {
        nextDelay = jobPollScheduleSeconds[stepIndex]
      } else {
        nextDelay = jobPollScheduleSeconds.last ?? 1.0
      }
      stepIndex += 1

      let remaining = jobPollMaxDurationSeconds - elapsed
      let clampedDelay = min(nextDelay, max(remaining, 0))
      if clampedDelay > 0 {
        sleep(clampedDelay)
      }
      if clock().timeIntervalSince(start) >= jobPollMaxDurationSeconds {
        return .stillRunning(jobId: jobId)
      }
    }
  }

  // MARK: - Private Upload / Structural Helpers

  private func uploadNewFile(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    idempotencyKey: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderItemMetadata {
    let byteSize = try fileSize(at: sourceURL)
    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: generateId(),
        instanceUrl: context.instanceUrl,
        sourceURL: sourceURL,
        fileName: fileName,
        parentId: parentId,
        byteSize: byteSize,
        collision: "keep_both",
        ifMatch: nil,
        idempotencyKey: idempotencyKey
      )
      let outcome = try backgroundUploader.uploadViaTus(tusRequest)
      return try handleTusOutcome(
        outcome: outcome,
        fallbackItemId: nil,
        parentId: parentId,
        fileName: fileName,
        byteSize: byteSize,
        context: context
      )
    }

    var queryItems = [
      URLQueryItem(name: "name", value: fileName),
      URLQueryItem(name: "collision", value: "keep_both"),
    ]
    if let parentId {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
    }

    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "Idempotency-Key": idempotencyKey,
      ],
      fileURL: sourceURL
    )

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response)
    }

    return try decodeUploadMetadata(response: response, writeEnabled: true)
  }

  private func replaceFileWithConflictHandling(
    itemId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String,
    sourceURL: URL,
    idempotencyKey: String,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let byteSize = try fileSize(at: sourceURL)

    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: generateId(),
        instanceUrl: context.instanceUrl,
        sourceURL: sourceURL,
        fileName: fileName,
        parentId: parentId,
        byteSize: byteSize,
        collision: "replace",
        ifMatch: ifMatch,
        idempotencyKey: idempotencyKey
      )
      let outcome = try backgroundUploader.uploadViaTus(tusRequest)
      switch outcome {
      case .conflict:
        return try resolve412Conflict(
          itemId: itemId,
          parentId: parentId,
          fileName: fileName,
          localURL: sourceURL,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
      default:
        let metadata = try handleTusOutcome(
          outcome: outcome,
          fallbackItemId: itemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          context: context
        )
        return FileProviderMutationOutcome(item: metadata)
      }
    }

    var queryItems = [
      URLQueryItem(name: "name", value: fileName),
      URLQueryItem(name: "collision", value: "replace"),
    ]
    if let parentId {
      queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
    }

    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "If-Match": ifMatch,
        "Idempotency-Key": idempotencyKey,
      ],
      fileURL: sourceURL
    )

    if response.statusCode == 412 {
      return try resolve412Conflict(
        itemId: itemId,
        parentId: parentId,
        fileName: fileName,
        localURL: sourceURL,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }

    let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
    return FileProviderMutationOutcome(item: metadata)
  }

  /// On HTTP `412 version_conflict`:
  /// 1. Stream current remote bytes into a temporary file.
  /// 2. Compare local bytes vs remote bytes using constant-memory chunk comparison.
  /// 3. If identical -> treat as succeeded with zero duplicate.
  /// 4. If genuinely diverged -> upload a numbered conflict copy with `collision=keep_both`
  ///    and trigger a parent folder refresh.
  private func resolve412Conflict(
    itemId: String,
    parentId: String?,
    fileName: String,
    localURL: URL,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
      "outpost-conflict-compare-\(generateId()).tmp",
      isDirectory: false
    )
    defer { try? FileManager.default.removeItem(at: compareTempURL) }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))/download",
      destinationURL: compareTempURL
    )

    if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
      let identical = try FileProviderByteComparator.filesHaveIdenticalContents(
        urlA: localURL,
        urlB: remoteFileURL
      )
      if identical {
        let remoteWriteETag = FileProviderItemMetadata.normalizedStrongETag(
          download.headerValue("X-Outpost-Write-ETag")
        )
        let remoteItem = try fetchDriveItem(id: itemId, context: context)
        let effectiveETag = remoteWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag)
        if let effectiveETag {
          stateStore.saveWriteETag(
            effectiveETag,
            for: remoteItem.id,
            name: remoteItem.name,
            parentId: remoteItem.parentId,
            updatedAt: clock()
          )
        }
        let metadata = FileProviderItemMetadata.fromDriveItem(
          remoteItem,
          writeEnabled: true,
          overrideWriteETag: effectiveETag
        )
        return FileProviderMutationOutcome(
          item: metadata,
          conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
        )
      }
    }

    // Bytes genuinely diverged (or remote item was removed): upload a numbered conflict copy
    // using collision=keep_both and refresh the parent folder.
    let conflictItem = try uploadNewFile(
      parentId: parentId,
      fileName: fileName,
      sourceURL: localURL,
      idempotencyKey: generateId(),
      context: context
    )
    onParentRefreshNeeded?(parentId)
    return FileProviderMutationOutcome(
      item: conflictItem,
      conflictResolution: .uploadedConflictCopy(conflictItem: conflictItem)
    )
  }

  private func handleTusOutcome(
    outcome: FileProviderTusUploadOutcome,
    fallbackItemId: String?,
    parentId: String?,
    fileName: String,
    byteSize: Int64,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderItemMetadata {
    switch outcome {
    case .completed(let itemId, let etag):
      if let etag {
        stateStore.saveWriteETag(etag, for: itemId, name: fileName, parentId: parentId, updatedAt: clock())
      }
      if let fetched = try? fetchDriveItem(id: itemId, context: context) {
        return FileProviderItemMetadata.fromDriveItem(fetched, writeEnabled: true, overrideWriteETag: etag)
      }
      return FileProviderItemMetadata.fromDriveItem(
        FileProviderDriveItem(
          id: itemId,
          parentId: parentId,
          name: fileName,
          kind: "file",
          sizeBytes: byteSize,
          modifiedAt: FileProviderDateParser.formatISO8601(clock()),
          writeETag: etag
        ),
        writeEnabled: true
      )
    case .scheduled(let transferId):
      onParentRefreshNeeded?(parentId)
      return FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: transferId,
        itemId: fallbackItemId,
        parentId: parentId,
        fileName: fileName,
        byteSize: byteSize,
        modifiedAt: clock(),
        writeETag: nil,
        writeEnabled: true
      )
    case .conflict(let currentETag):
      throw FileProviderError.versionConflict(currentETag: currentETag)
    case .unauthenticated:
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    case .offline(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func performRename(
    itemId: String,
    newName: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (item: FileProviderDriveItem?, jobStillRunning: Bool) {
    let body = try JSONSerialization.data(withJSONObject: ["name": newName], options: [.sortedKeys])
    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "PATCH",
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))",
        extraHeaders: ["Content-Type": "application/json"],
        body: body
      )
    } catch let error where isOfflineError(error) {
      throw FileProviderError.offlineMutationNotSupported(operation: "rename items")
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let outcome = try pollJob(jobId: jobId, context: context)
      switch outcome {
      case .succeeded:
        let refreshed = try fetchDriveItem(id: itemId, context: context)
        return (refreshed, false)
      case .stillRunning:
        onParentRefreshNeeded?(nil)
        return (nil, true)
      }
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    return (item, false)
  }

  private func performMove(
    itemId: String,
    destinationId: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (item: FileProviderDriveItem?, jobStillRunning: Bool) {
    var payload: [String: Any] = [
      "item_ids": [itemId],
      "operation": "move",
    ]
    if let destinationId {
      payload["destination_id"] = destinationId
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/items/transfer",
        extraHeaders: ["Content-Type": "application/json"],
        body: body
      )
    } catch let error where isOfflineError(error) {
      throw FileProviderError.offlineMutationNotSupported(operation: "move items")
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      let outcome = try pollJob(jobId: jobId, context: context)
      switch outcome {
      case .succeeded:
        let refreshed = try fetchDriveItem(id: itemId, context: context)
        return (refreshed, false)
      case .stillRunning:
        onParentRefreshNeeded?(destinationId)
        return (nil, true)
      }
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }
    let result = try JSONDecoder().decode(DriveTransferResultDTO.self, from: response.body)
    return (result.items.first, false)
  }

  private func fetchDriveItem(
    id: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem {
    let response = try sendAuthenticated(
      context: context,
      method: "GET",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(id))"
    )
    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: id)
    }
    do {
      return try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive item metadata."
      )
    }
  }

  private func decodeUploadMetadata(
    response: FileProviderHttpResponse,
    writeEnabled: Bool
  ) throws -> FileProviderItemMetadata {
    let dto: DriveUploadResultDTO
    do {
      dto = try JSONDecoder().decode(DriveUploadResultDTO.self, from: response.body)
    } catch {
      throw FileProviderError.httpError(
        statusCode: response.statusCode,
        code: "malformed_response",
        message: "Failed to decode Drive upload result."
      )
    }
    let item = dto.toDriveItem()
    let headerETag = FileProviderItemMetadata.normalizedStrongETag(response.headerValue("ETag"))
    let effectiveETag = headerETag ?? FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    if let effectiveETag {
      stateStore.saveWriteETag(
        effectiveETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        updatedAt: clock()
      )
    }
    return FileProviderItemMetadata.fromDriveItem(
      item,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveETag
    )
  }

  private func parseAcceptedJobId(_ response: FileProviderHttpResponse) throws -> String {
    if let accepted = try? JSONDecoder().decode(DriveAcceptedJobDTO.self, from: response.body),
       !accepted.jobId.isEmpty {
      return accepted.jobId
    }
    if let location = response.headerValue("Location"),
       let lastSegment = location.split(separator: "/").last,
       !lastSegment.isEmpty {
      return String(lastSegment)
    }
    throw FileProviderError.httpError(
      statusCode: response.statusCode,
      code: "malformed_response",
      message: "202 Accepted response did not include a job_id."
    )
  }

  // MARK: - Authenticated HTTP Wrappers (Single 401 Refresh Retry)

  private func sendAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    method: String,
    apiPath: String,
    queryItems: [URLQueryItem] = [],
    extraHeaders: [String: String] = [:],
    body: Data? = nil
  ) throws -> FileProviderHttpResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath,
      queryItems: queryItems
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    var headers = baseHeaders(accessToken: context.accessToken)
    for (k, v) in extraHeaders { headers[k] = v }

    let first = try httpClient.send(
      FileProviderHttpRequest(method: method, url: url, headers: headers, body: body)
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    var retryHeaders = baseHeaders(accessToken: refreshed.accessToken)
    for (k, v) in extraHeaders { retryHeaders[k] = v }
    let second = try httpClient.send(
      FileProviderHttpRequest(method: method, url: url, headers: retryHeaders, body: body)
    )
    if second.statusCode == 401 {
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func downloadAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    apiPath: String,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    let first = try httpClient.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: url, headers: baseHeaders(accessToken: context.accessToken)),
      destinationURL: destinationURL
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    let second = try httpClient.downloadToFile(
      FileProviderHttpRequest(method: "GET", url: url, headers: baseHeaders(accessToken: refreshed.accessToken)),
      destinationURL: destinationURL
    )
    if second.statusCode == 401 {
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func uploadAuthenticated(
    context: FileProviderAuthHelper.AuthenticatedContext,
    apiPath: String,
    queryItems: [URLQueryItem],
    extraHeaders: [String: String],
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    guard let url = FileProviderInstanceURLResolver.resolve(
      instanceUrl: context.instanceUrl,
      apiPath: apiPath,
      queryItems: queryItems
    ) else {
      throw FileProviderError.invalidOperation("Invalid Outpost Instance URL.")
    }

    var headers = baseHeaders(accessToken: context.accessToken)
    for (k, v) in extraHeaders { headers[k] = v }

    let first = try httpClient.uploadFile(
      FileProviderHttpRequest(method: "POST", url: url, headers: headers),
      fileURL: fileURL
    )
    if first.statusCode != 401 {
      return first
    }

    let refreshed = try refreshAfter401(context: context)
    var retryHeaders = baseHeaders(accessToken: refreshed.accessToken)
    for (k, v) in extraHeaders { retryHeaders[k] = v }
    let second = try httpClient.uploadFile(
      FileProviderHttpRequest(method: "POST", url: url, headers: retryHeaders),
      fileURL: fileURL
    )
    if second.statusCode == 401 {
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    }
    return second
  }

  private func refreshAfter401(
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderAuthHelper.AuthenticatedContext {
    switch FileProviderAuthHelper.refreshAfterUnauthorized(
      authStore: authStore,
      staleAccessToken: context.accessToken,
      fallbackInstanceUrl: context.instanceUrl,
      userId: context.userId
    ) {
    case .ready(let refreshed):
      return refreshed
    case .unauthenticated:
      try? stateStore.clearAll()
      throw FileProviderError.notAuthenticated
    case .transientFailure(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func baseHeaders(accessToken: String) -> [String: String] {
    [
      "Authorization": "Bearer \(accessToken)",
      "Accept": "application/json",
      "X-Outpost-Mobile-Protocol": String(FileProviderConstants.defaultProtocolRevision),
    ]
  }

  private func mapHttpError(
    _ response: FileProviderHttpResponse,
    itemId: String? = nil
  ) -> FileProviderError {
    let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
    let code = problem?.code
    let message = problem?.bestMessage ?? ""

    switch response.statusCode {
    case 401:
      return .notAuthenticated
    case 403:
      if code == "storage_read_only" {
        return .readOnlyServer
      }
      return .httpError(statusCode: 403, code: code, message: message)
    case 404:
      return .noSuchItem(itemId ?? "")
    case 409:
      if code == "already_exists" {
        return .filenameCollision(existingName: problem?.existingName)
      }
      return .httpError(statusCode: 409, code: code, message: message)
    case 410:
      if code == "sync_cursor_expired" {
        return .syncAnchorExpired
      }
      return .httpError(statusCode: 410, code: code, message: message)
    case 412:
      return .versionConflict(currentETag: problem?.etag ?? problem?.currentETag ?? response.headerValue("ETag"))
    case 422:
      if code == "invalid_name" {
        return .invalidName(message.isEmpty ? "Invalid filename." : message)
      }
      return .httpError(statusCode: 422, code: code, message: message)
    case 503:
      return .serverUnreachable(message.isEmpty ? "Outpost server is temporarily unavailable." : message)
    default:
      return .httpError(statusCode: response.statusCode, code: code, message: message)
    }
  }

  private func isOfflineError(_ error: Error) -> Bool {
    if case FileProviderError.serverUnreachable = error {
      return true
    }
    return FileProviderInstanceURLResolver.isOfflineOrNetworkError(error)
  }

  private func fileSize(at url: URL) throws -> Int64 {
    do {
      guard let num = try FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber else {
        throw FileProviderError.localIOError("Could not determine file size for \(url.lastPathComponent).")
      }
      return num.int64Value
    } catch let error as FileProviderError {
      throw error
    } catch {
      throw FileProviderError.localIOError(error.localizedDescription)
    }
  }

  private func percentEncodePathSegment(_ segment: String) -> String {
    var allowed = CharacterSet.urlPathAllowed
    allowed.remove(charactersIn: "/?#")
    return segment.addingPercentEncoding(withAllowedCharacters: allowed) ?? segment
  }
}

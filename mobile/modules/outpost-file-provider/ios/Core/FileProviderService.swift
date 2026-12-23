import Foundation
import UniformTypeIdentifiers

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

/// Core pure-Swift engine backing `OutpostFileProvider` (`NSFileProviderReplicatedExtension`).
///
/// Self-contained (`ADR-0036` / `ADR-0039`): never opens app-private SQLite databases;
/// talks directly to the signed-in Outpost `Instance` using `OutpostAuthStoreCore`,
/// streams downloads and uploads via file URLs within the ~15–20 MB Jetsam budget, uses
/// `OutpostTus` for large (`>5 MiB`) uploads, queues unified offline Drive mutations
/// (file creates, file edits, folder creates, renames, moves, and Trash-only deletes with
/// `POST /api/v1/drive/trash/impact` active Share-Link holds) in causal dependency order
/// with `write_etag` and temp-ID chaining, polls S3 `202 Accepted` jobs with bounded
/// backoff, self-heals identical `412`/`409` edits via `content_sha256` (or streaming
/// byte comparison fallback), hands off genuine conflicts to the main app via the shared
/// `outpost-files-provider-conflicts` App Group channel, and preserves capability
/// fallbacks (`drive_mutation_preconditions` and `drive_write_etag`) on older `Instance`s.
public final class FileProviderService: @unchecked Sendable {
  public let authStore: OutpostAuthStoreCore
  public let httpClient: FileProviderHttpClient
  public let stateStore: FileProviderStateStore
  public let conflictHandoffStore: FileProviderConflictHandoffStore
  public let backgroundUploader: FileProviderBackgroundUploader
  public let simpleUploadThresholdBytes: Int64
  public let jobPollMaxDurationSeconds: TimeInterval
  public let jobPollScheduleSeconds: [TimeInterval]
  private let localDeviceName: @Sendable () -> String
  private let clock: @Sendable () -> Date
  private let sleep: @Sendable (TimeInterval) -> Void
  private let generateId: @Sendable () -> String
  private let onParentRefreshNeeded: (@Sendable (String?) -> Void)?
  private let replayLock = NSLock()

  public init(
    authStore: OutpostAuthStoreCore,
    httpClient: FileProviderHttpClient = URLSessionFileProviderHttpClient(),
    stateStore: FileProviderStateStore,
    conflictHandoffStore: FileProviderConflictHandoffStore? = nil,
    backgroundUploader: FileProviderBackgroundUploader = UnavailableFileProviderUploader(),
    simpleUploadThresholdBytes: Int64 = FileProviderConstants.simpleUploadThresholdBytes,
    jobPollMaxDurationSeconds: TimeInterval = FileProviderConstants.jobPollMaxDurationSeconds,
    jobPollScheduleSeconds: [TimeInterval] = FileProviderConstants.jobPollScheduleSeconds,
    localDeviceName: @escaping @Sendable () -> String = { FileProviderService.defaultLocalDeviceName() },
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
    self.conflictHandoffStore = conflictHandoffStore ?? FileProviderConflictHandoffStore(
      rootDirectoryURL: stateStore.rootDirectoryURL
        .deletingLastPathComponent()
        .appendingPathComponent(FileProviderConstants.conflictHandoffDirectoryName, isDirectory: true)
    )
    self.backgroundUploader = backgroundUploader
    self.simpleUploadThresholdBytes = simpleUploadThresholdBytes
    self.jobPollMaxDurationSeconds = jobPollMaxDurationSeconds
    self.jobPollScheduleSeconds = jobPollScheduleSeconds
    self.localDeviceName = localDeviceName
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
      conflictHandoffStore: FileProviderConflictHandoffStore.fromBundle(bundle),
      backgroundUploader: backgroundUploader,
      onParentRefreshNeeded: onParentRefreshNeeded
    )
  }

  public static func defaultLocalDeviceName() -> String {
    let host = ProcessInfo.processInfo.hostName.trimmingCharacters(in: .whitespacesAndNewlines)
    if !host.isEmpty {
      return host
    }
    return "iOS Device"
  }

  // MARK: - Capabilities & Auth

  private func matchedSharedCapabilities() -> SharedCapabilitiesMetadata? {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn,
          let markerUrl = marker.instanceUrl,
          let normalizedMarkerOrigin = FileProviderInstanceURLResolver.normalizeOrigin(markerUrl),
          let caps = authStore.getSharedCapabilities(),
          let normalizedCapsOrigin = FileProviderInstanceURLResolver.normalizeOrigin(caps.instanceUrl),
          normalizedMarkerOrigin == normalizedCapsOrigin else {
      return nil
    }
    return caps
  }

  /// Write operations are enabled strictly when signed in AND the shared server
  /// capability snapshot for the signed-in Instance advertises `drive_write_etag` (ADR-0037).
  public func isWriteEnabled() -> Bool {
    matchedSharedCapabilities()?.hasCapability(FileProviderConstants.driveWriteETagCapability) ?? false
  }

  /// Offline structural Drive mutations (rename, move, Trash delete) and per-item
  /// precondition headers/payloads require `drive_mutation_preconditions` (ADR-0037 / ADR-0039).
  public func supportsMutationPreconditions() -> Bool {
    guard let caps = matchedSharedCapabilities() else {
      return false
    }
    return caps.hasCapability(FileProviderConstants.driveWriteETagCapability)
      && caps.hasCapability(FileProviderConstants.driveMutationPreconditionsCapability)
  }

  public func clearState() throws {
    var firstError: Error?
    do {
      try stateStore.clearAll()
    } catch {
      firstError = error
    }
    do {
      try conflictHandoffStore.clearAll()
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  private func requireAuthenticated() throws -> FileProviderAuthHelper.AuthenticatedContext {
    switch FileProviderAuthHelper.acquireAccessToken(authStore: authStore, now: clock()) {
    case .ready(let context):
      return context
    case .unauthenticated:
      try? clearState()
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

  /// Acquires an authenticated write context, falling back to an offline-only signed-in
  /// context when the access token has expired while disconnected (so offline writes
  /// still queue durably on long flights instead of failing token refresh).
  private func acquireWriteContextAllowingOffline() throws -> (
    context: FileProviderAuthHelper.AuthenticatedContext,
    offlineOnly: Bool
  ) {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn else {
      try? clearState()
      throw FileProviderError.notAuthenticated
    }
    guard isWriteEnabled() else {
      throw FileProviderError.readOnlyServer
    }
    switch FileProviderAuthHelper.acquireAccessToken(authStore: authStore, now: clock()) {
    case .ready(let context):
      return (context, false)
    case .unauthenticated:
      try? clearState()
      throw FileProviderError.notAuthenticated
    case .transientFailure(let message):
      if case .ok(let record) = authStore.readCredentials() {
        return (
          FileProviderAuthHelper.AuthenticatedContext(
            instanceUrl: record.instanceUrl,
            accessToken: "",
            userId: marker.userId
          ),
          true
        )
      }
      throw FileProviderError.serverUnreachable(message)
    }
  }

  // MARK: - Browse & Item Lookup

  public func fetchItem(identifier: String) throws -> FileProviderItemMetadata {
    let writeEnabled = isWriteEnabled()
    if identifier == FileProviderConstants.rootIdentifier {
      _ = try requireAuthenticated()
      return FileProviderItemMetadata.rootItem(writeEnabled: writeEnabled)
    }

    let resolvedId = stateStore.resolveServerId(for: identifier)
    if Self.isPendingLocalId(resolvedId) {
      let marker = authStore.getSignInMarker()
      guard marker.signedIn else {
        try? clearState()
        throw FileProviderError.notAuthenticated
      }
      if let metadata = buildPendingMetadata(for: resolvedId, writeEnabled: writeEnabled) {
        return metadata
      }
      throw FileProviderError.noSuchItem(identifier)
    }

    let context = try requireAuthenticated()
    let item = try fetchDriveItem(id: resolvedId, context: context)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    return FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled)
  }

  public func enumerateItems(
    parentIdentifier: String,
    cursor: String? = nil,
    limit: Int = FileProviderConstants.defaultPageLimit
  ) throws -> FileProviderEnumerationPage {
    let writeEnabled = isWriteEnabled()
    let resolvedParent = stateStore.resolveServerId(for: parentIdentifier)

    // Offline-created folders have no server ID yet: serve their queued local children directly.
    if Self.isPendingLocalId(resolvedParent) {
      let marker = authStore.getSignInMarker()
      guard marker.signedIn else {
        try? clearState()
        throw FileProviderError.notAuthenticated
      }
      let localChildren = stateStore.listPendingCreates(inParent: resolvedParent)
        .compactMap { buildPendingMetadata(for: $0.itemId, writeEnabled: writeEnabled) }
      return FileProviderEnumerationPage(
        items: localChildren,
        nextCursor: nil,
        hasMore: false,
        latestSeq: nil
      )
    }

    let context = try requireAuthenticated()

    var queryItems: [URLQueryItem] = [
      URLQueryItem(name: "limit", value: String(min(max(limit, 1), FileProviderConstants.defaultPageLimit))),
    ]
    let serverParentFilter: String?
    if resolvedParent != FileProviderConstants.rootIdentifier,
       resolvedParent != FileProviderConstants.workingSetIdentifier,
       !resolvedParent.isEmpty {
      queryItems.append(URLQueryItem(name: "parent_id", value: resolvedParent))
      serverParentFilter = resolvedParent
    } else {
      serverParentFilter = nil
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
      throw mapHttpError(response, itemId: resolvedParent)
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
    var metadataItems = listing.items.map {
      FileProviderItemMetadata.fromDriveItem($0, writeEnabled: writeEnabled)
    }

    // Merge un-synced local pending creates for this folder on page 1 so offline items remain visible.
    if cursor == nil, resolvedParent != FileProviderConstants.workingSetIdentifier {
      let existingIds = Set(metadataItems.map(\.itemIdentifier))
      let pendingChildren = stateStore.listPendingCreates(inParent: serverParentFilter)
      for pending in pendingChildren where !existingIds.contains(pending.itemId) {
        if let meta = buildPendingMetadata(for: pending.itemId, writeEnabled: writeEnabled) {
          metadataItems.append(meta)
        }
      }
    }

    return FileProviderEnumerationPage(
      items: metadataItems,
      nextCursor: listing.hasMore ? listing.nextCursor : nil,
      hasMore: listing.hasMore && (listing.nextCursor?.isEmpty == false),
      latestSeq: latestSeq
    )
  }

  private func buildPendingMetadata(for localId: String, writeEnabled: Bool) -> FileProviderItemMetadata? {
    if let cached = stateStore.cachedItem(for: localId) {
      let modDate = FileProviderDateParser.parseISO8601(cached.updatedAt) ?? clock()
      let pendingMut = stateStore.listPendingMutations().first(where: { $0.itemId == localId })
      if cached.isFolder {
        return FileProviderItemMetadata.pendingFolderPlaceholder(
          mutationId: pendingMut?.id ?? localId,
          itemId: localId,
          parentId: cached.parentId,
          folderName: cached.name,
          modifiedAt: modDate,
          writeEnabled: writeEnabled
        )
      }
      return FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: pendingMut?.id ?? localId,
        itemId: localId,
        parentId: cached.parentId,
        fileName: cached.name,
        byteSize: pendingMut?.byteSize ?? 0,
        modifiedAt: modDate,
        writeETag: cached.writeETag,
        writeEnabled: writeEnabled
      )
    }
    let saveId = String(localId.dropFirst(FileProviderConstants.pendingItemPrefix.count))
    if let pending = stateStore.listPendingMutations().first(where: { $0.id == saveId || $0.itemId == localId }) {
      let createdDate = FileProviderDateParser.parseISO8601(pending.createdAt) ?? clock()
      if pending.isFolder {
        return FileProviderItemMetadata.pendingFolderPlaceholder(
          mutationId: pending.id,
          itemId: pending.itemId,
          parentId: pending.parentId,
          folderName: pending.name,
          modifiedAt: createdDate,
          writeEnabled: writeEnabled
        )
      }
      return FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: pending.id,
        itemId: pending.itemId,
        parentId: pending.parentId,
        fileName: pending.name,
        byteSize: pending.byteSize ?? 0,
        modifiedAt: createdDate,
        writeETag: pending.baseWriteETag,
        writeEnabled: writeEnabled
      )
    }
    return nil
  }

  // MARK: - Delta Enumeration (/api/v1/sync/changes)

  public func currentSyncAnchor() throws -> FileProviderSyncAnchor {
    let context = try requireAuthenticated()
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
          stateStore.saveWriteETags(from: [item], updatedAt: clock())
          updatedItems.append(FileProviderItemMetadata.fromDriveItem(item, writeEnabled: writeEnabled))
        } catch FileProviderError.noSuchItem {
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
    let resolvedId = stateStore.resolveServerId(for: itemIdentifier)

    let item = try fetchDriveItem(id: resolvedId, context: context)
    if item.isFolder {
      throw FileProviderError.invalidOperation("Folders cannot be downloaded as file contents.")
    }

    let download = try downloadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(resolvedId))/download",
      destinationURL: destinationURL
    )

    guard (200...299).contains(download.statusCode), let fileURL = download.fileURL else {
      throw mapHttpError(
        FileProviderHttpResponse(
          statusCode: download.statusCode,
          headers: download.headers,
          body: download.errorBody
        ),
        itemId: resolvedId
      )
    }

    let headerWriteETag = FileProviderItemMetadata.normalizedStrongETag(
      download.headerValue("X-Outpost-Write-ETag")
    )
    let effectiveWriteETag = headerWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    if let effectiveWriteETag {
      stateStore.saveWriteETag(
        effectiveWriteETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        clearParentIfNil: true,
        contentSha256: item.contentSha256,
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
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let trimmedName = filename.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedName.isEmpty else {
      throw FileProviderError.invalidName("Filename must not be empty.")
    }

    let rawParentId: String? = (parentIdentifier == FileProviderConstants.rootIdentifier || parentIdentifier.isEmpty)
      ? nil
      : parentIdentifier
    let remoteParentId = rawParentId.map { stateStore.resolveServerId(for: $0) }
    let parentIsPendingLocal = remoteParentId.map(Self.isPendingLocalId) ?? false

    if isFolder {
      if offlineOnly || parentIsPendingLocal {
        return try enqueueOfflineFolderCreate(
          parentId: remoteParentId,
          name: trimmedName,
          idempotencyKey: generateId(),
          context: context
        )
      }
      return try createFolder(parentId: remoteParentId, name: trimmedName, context: context)
    }

    guard let contentsURL else {
      throw FileProviderError.invalidOperation("File contents URL is required to create a Drive file.")
    }

    let idempotencyKey = generateId()
    if offlineOnly || parentIsPendingLocal {
      return try enqueueOfflineFileCreate(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }

    do {
      let result = try uploadNewFile(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        collision: "keep_both",
        idempotencyKey: idempotencyKey,
        transferId: nil,
        context: context
      )
      return FileProviderMutationOutcome(
        item: result.item,
        queuedOffline: result.tusScheduledTransferId != nil,
        tusScheduledTransferId: result.tusScheduledTransferId
      )
    } catch let error where isOfflineError(error) {
      return try enqueueOfflineFileCreate(
        parentId: remoteParentId,
        fileName: trimmedName,
        sourceURL: contentsURL,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }
  }

  private func enqueueOfflineFolderCreate(
    parentId: String?,
    name: String,
    idempotencyKey: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let mutationId = generateId()
    let localFolderId = "\(FileProviderConstants.pendingItemPrefix)\(mutationId)"
    let now = clock()
    let pending = try stateStore.enqueuePendingMutation(
      mutationId: mutationId,
      kind: .folderCreate,
      itemId: localFolderId,
      isFolder: true,
      parentId: parentId,
      destinationId: nil,
      name: name,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: nil,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    let placeholder = FileProviderItemMetadata.pendingFolderPlaceholder(
      mutationId: pending.id,
      itemId: pending.itemId,
      parentId: pending.parentId,
      folderName: pending.name,
      modifiedAt: now,
      writeEnabled: true
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true)
  }

  private func enqueueOfflineFileCreate(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    idempotencyKey: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let saveId = generateId()
    let localFileId = "\(FileProviderConstants.pendingItemPrefix)\(saveId)"
    let now = clock()
    let pending = try stateStore.enqueuePendingMutation(
      mutationId: saveId,
      kind: .fileCreate,
      itemId: localFileId,
      isFolder: false,
      parentId: parentId,
      destinationId: nil,
      name: fileName,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: nil,
      sourceFileURL: sourceURL,
      idempotencyKey: idempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
      saveId: pending.id,
      itemId: pending.itemId,
      parentId: pending.parentId,
      fileName: pending.name,
      byteSize: pending.byteSize ?? 0,
      modifiedAt: now,
      writeETag: nil,
      writeEnabled: true
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true)
  }

  private func createFolder(
    parentId: String?,
    name: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let idempotencyKey = generateId()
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
          "Idempotency-Key": idempotencyKey,
        ],
        body: body
      )
    } catch let error where isOfflineError(error) {
      return try enqueueOfflineFolderCreate(
        parentId: parentId,
        name: name,
        idempotencyKey: idempotencyKey,
        context: context
      )
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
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
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let preconditionsSupported = supportsMutationPreconditions()
    let resolvedItemId = stateStore.resolveServerId(for: itemIdentifier)
    let resolvedDestId: String? = {
      guard let parentIdentifier,
            !parentIdentifier.isEmpty,
            parentIdentifier != FileProviderConstants.rootIdentifier else {
        return nil
      }
      return stateStore.resolveServerId(for: parentIdentifier)
    }()

    let cachedItem = stateStore.cachedItem(for: resolvedItemId)
    let cachedETagRec = stateStore.writeETagRecord(for: resolvedItemId)
    let isFolder = contentsChanged ? false : (cachedItem?.isFolder ?? false)
    let itemIsPendingLocal = Self.isPendingLocalId(resolvedItemId)
    let destIsPendingLocal = parentChanged && (resolvedDestId.map(Self.isPendingLocalId) ?? false)
    let hasQueuedForItem = stateStore.hasPendingMutations(for: resolvedItemId)

    let originalName = cachedItem?.name ?? cachedETagRec?.name
    let originalParentId = cachedItem?.parentId ?? cachedETagRec?.parentId
    var effectiveName = filename?.trimmingCharacters(in: .whitespacesAndNewlines)
    if effectiveName?.isEmpty != false {
      effectiveName = originalName
    }
    var effectiveParentId = parentChanged ? resolvedDestId : (resolvedDestId ?? originalParentId)
    var effectiveWriteETag: String? = isFolder
      ? nil
      : (FileProviderItemMetadata.normalizedStrongETag(baseWriteETag) ?? cachedItem?.writeETag ?? cachedETagRec?.writeETag)

    // If offline, targeting a local pending item/destination, OR this server item already
    // has queued mutations waiting to replay, queue behind them in strict causal order so
    // an online write can never overtake and self-conflict with the user's own older change.
    if offlineOnly || itemIsPendingLocal || destIsPendingLocal || hasQueuedForItem {
      return try queueOfflineModifySteps(
        itemId: resolvedItemId,
        isFolder: isFolder,
        previousName: originalName ?? effectiveName ?? resolvedItemId,
        currentParentId: originalParentId,
        targetName: effectiveName,
        destinationId: resolvedDestId,
        filenameChanged: filenameChanged,
        parentChanged: parentChanged,
        contentsChanged: contentsChanged,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: cachedItem?.contentSha256,
        contentsURL: contentsURL,
        preconditionsSupported: preconditionsSupported,
        context: context
      )
    }

    var jobStillRunning = false
    var currentItem: FileProviderDriveItem?
    var lastConflictResolution: FileProviderConflictResolution?
    var activeNameForContent = originalName ?? effectiveName
    var activeParentForContent = originalParentId ?? effectiveParentId

    // 1. Rename (`PATCH /api/v1/drive/items/{id}`)
    if filenameChanged, let newName = filename?.trimmingCharacters(in: .whitespacesAndNewlines), !newName.isEmpty {
      let previousName = originalName ?? newName
      let renameKey = generateId()
      do {
        let renameOutcome = try performRename(
          itemId: resolvedItemId,
          isFolder: isFolder,
          newName: newName,
          previousName: previousName,
          parentId: originalParentId,
          expectedWriteETag: preconditionsSupported && !isFolder ? effectiveWriteETag : nil,
          sendPreconditions: preconditionsSupported,
          idempotencyKey: renameKey,
          localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
          context: context
        )
        if let renamed = renameOutcome.item {
          currentItem = renamed
          effectiveName = renamed.name
          activeNameForContent = renamed.name
          effectiveParentId = renamed.parentId
          activeParentForContent = renamed.parentId
          if !renamed.isFolder, let nextETag = FileProviderItemMetadata.normalizedStrongETag(renamed.writeETag) {
            effectiveWriteETag = nextETag
          }
          stateStore.saveWriteETags(from: [renamed], updatedAt: clock())
        }
        if let stillRunningJobId = renameOutcome.stillRunningJobId {
          jobStillRunning = true
          // If move or contentsChanged were requested in the same call, persist this in-flight
          // S3 rename job and queue remaining steps behind it so they wait for the updated ETag!
          if (parentChanged || contentsChanged) && preconditionsSupported {
            return try queueRemainingStepsBehindInFlightJob(
              inFlightKind: .itemRename,
              inFlightJobId: stillRunningJobId,
              inFlightIdempotencyKey: renameKey,
              itemId: resolvedItemId,
              isFolder: isFolder,
              name: newName,
              previousName: previousName,
              parentId: originalParentId,
              destinationId: resolvedDestId,
              queueMove: parentChanged,
              queueContents: contentsChanged,
              baseWriteETag: effectiveWriteETag,
              baseContentSha256: cachedItem?.contentSha256,
              contentsURL: contentsURL,
              context: context
            )
          }
        }
        if let conflictRes = renameOutcome.conflictResolution {
          lastConflictResolution = conflictRes
          // Never drop new contents or a move requested in the same call when rename hits 412!
          if !parentChanged && !contentsChanged {
            return FileProviderMutationOutcome(
              item: buildLocalFallbackMetadata(
                itemId: resolvedItemId,
                isFolder: isFolder,
                parentId: effectiveParentId,
                name: newName,
                writeETag: effectiveWriteETag
              ),
              queuedOffline: false,
              jobStillRunning: jobStillRunning,
              conflictResolution: conflictRes
            )
          }
        }
      } catch let error where isOfflineError(error) {
        return try queueOfflineModifySteps(
          itemId: resolvedItemId,
          isFolder: isFolder,
          previousName: previousName,
          currentParentId: originalParentId,
          targetName: newName,
          destinationId: resolvedDestId,
          filenameChanged: true,
          parentChanged: parentChanged,
          contentsChanged: contentsChanged,
          baseWriteETag: effectiveWriteETag,
          baseContentSha256: cachedItem?.contentSha256,
          contentsURL: contentsURL,
          renameIdempotencyKey: renameKey,
          preconditionsSupported: preconditionsSupported,
          context: context
        )
      }
    }

    // 2. Move (`POST /api/v1/drive/items/transfer`)
    if parentChanged {
      let moveKey = generateId()
      let itemNameForMove = activeNameForContent ?? effectiveName ?? currentItem?.name ?? resolvedItemId
      do {
        let moveOutcome = try performMove(
          itemId: resolvedItemId,
          isFolder: isFolder,
          itemName: itemNameForMove,
          sourceParentId: activeParentForContent,
          destinationId: resolvedDestId,
          expectedWriteETag: preconditionsSupported && !isFolder ? effectiveWriteETag : nil,
          sendPreconditions: preconditionsSupported,
          idempotencyKey: moveKey,
          localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
          context: context
        )
        if let moved = moveOutcome.item {
          currentItem = moved
          effectiveName = moved.name
          activeNameForContent = moved.name
          effectiveParentId = moved.parentId
          activeParentForContent = moved.parentId
          if !moved.isFolder, let nextETag = FileProviderItemMetadata.normalizedStrongETag(moved.writeETag) {
            effectiveWriteETag = nextETag
          }
          stateStore.saveWriteETags(from: [moved], updatedAt: clock())
        }
        if let stillRunningJobId = moveOutcome.stillRunningJobId {
          jobStillRunning = true
          if contentsChanged && preconditionsSupported {
            return try queueRemainingStepsBehindInFlightJob(
              inFlightKind: .itemMove,
              inFlightJobId: stillRunningJobId,
              inFlightIdempotencyKey: moveKey,
              itemId: resolvedItemId,
              isFolder: isFolder,
              name: itemNameForMove,
              previousName: nil,
              parentId: activeParentForContent,
              destinationId: resolvedDestId,
              queueMove: false,
              queueContents: true,
              baseWriteETag: effectiveWriteETag,
              baseContentSha256: cachedItem?.contentSha256,
              contentsURL: contentsURL,
              context: context
            )
          }
        }
        if let conflictRes = moveOutcome.conflictResolution {
          lastConflictResolution = conflictRes
          if !contentsChanged {
            return FileProviderMutationOutcome(
              item: buildLocalFallbackMetadata(
                itemId: resolvedItemId,
                isFolder: isFolder,
                parentId: resolvedDestId,
                name: itemNameForMove,
                writeETag: effectiveWriteETag
              ),
              queuedOffline: false,
              jobStillRunning: jobStillRunning,
              conflictResolution: conflictRes
            )
          }
        }
      } catch let error where isOfflineError(error) {
        return try queueOfflineModifySteps(
          itemId: resolvedItemId,
          isFolder: isFolder,
          previousName: itemNameForMove,
          currentParentId: activeParentForContent,
          targetName: itemNameForMove,
          destinationId: resolvedDestId,
          filenameChanged: false,
          parentChanged: true,
          contentsChanged: contentsChanged,
          baseWriteETag: effectiveWriteETag,
          baseContentSha256: cachedItem?.contentSha256,
          contentsURL: contentsURL,
          moveIdempotencyKey: moveKey,
          preconditionsSupported: preconditionsSupported,
          context: context
        )
      }
    }

    // 3. Content update (`POST /api/v1/drive/items/upload` with `If-Match` / `tus`)
    if contentsChanged {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }

      var resolvedName = activeNameForContent ?? effectiveName ?? currentItem?.name
      var resolvedParent = activeParentForContent ?? effectiveParentId ?? currentItem?.parentId
      var resolvedWriteETag = effectiveWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(currentItem?.writeETag)

      if resolvedName == nil || resolvedWriteETag == nil {
        do {
          let fetched = try fetchDriveItem(id: resolvedItemId, context: context)
          currentItem = fetched
          stateStore.saveWriteETags(from: [fetched], updatedAt: clock())
          if resolvedName == nil { resolvedName = fetched.name }
          if parentIdentifier == nil && lastConflictResolution == nil { resolvedParent = fetched.parentId }
          if resolvedWriteETag == nil {
            resolvedWriteETag = FileProviderItemMetadata.normalizedStrongETag(fetched.writeETag)
          }
        } catch let error where isOfflineError(error) {
          if resolvedName == nil {
            throw FileProviderError.serverUnreachable(error.localizedDescription)
          }
        }
      }

      guard let finalName = resolvedName, !finalName.isEmpty else {
        throw FileProviderError.noSuchItem(resolvedItemId)
      }

      let idempotencyKey = generateId()
      let editTimestamp = FileProviderDateParser.formatISO8601(clock())
      do {
        guard let etagForMatch = resolvedWriteETag else {
          throw FileProviderError.invalidOperation("Missing strong write ETag for edit-in-place replacement.")
        }
        let outcome = try replaceFileWithConflictHandling(
          itemId: resolvedItemId,
          parentId: resolvedParent,
          fileName: finalName,
          ifMatch: etagForMatch,
          sourceURL: contentsURL,
          idempotencyKey: idempotencyKey,
          transferId: nil,
          localModifiedAt: editTimestamp,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
        return FileProviderMutationOutcome(
          item: outcome.item,
          queuedOffline: outcome.queuedOffline,
          jobStillRunning: jobStillRunning || outcome.jobStillRunning,
          tusScheduledTransferId: outcome.tusScheduledTransferId,
          conflictResolution: outcome.conflictResolution ?? lastConflictResolution
        )
      } catch let error where isOfflineError(error) {
        let saveId = generateId()
        let now = clock()
        let pending = try stateStore.enqueuePendingMutation(
          mutationId: saveId,
          kind: .fileEdit,
          itemId: resolvedItemId,
          isFolder: false,
          parentId: resolvedParent,
          destinationId: nil,
          name: finalName,
          previousName: nil,
          mimeType: cachedItem?.mimeType,
          baseWriteETag: resolvedWriteETag,
          baseContentSha256: cachedItem?.contentSha256,
          sourceFileURL: contentsURL,
          idempotencyKey: idempotencyKey,
          instanceUrl: context.instanceUrl,
          userId: context.userId,
          now: now
        )
        let placeholder = FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: pending.id,
          itemId: resolvedItemId,
          parentId: resolvedParent,
          fileName: finalName,
          byteSize: pending.byteSize ?? 0,
          modifiedAt: now,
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
      stateStore.saveWriteETags(from: [currentItem], updatedAt: clock())
      return FileProviderMutationOutcome(
        item: FileProviderItemMetadata.fromDriveItem(currentItem, writeEnabled: true),
        jobStillRunning: jobStillRunning,
        conflictResolution: lastConflictResolution
      )
    }

    let refreshed = try fetchDriveItem(id: resolvedItemId, context: context)
    stateStore.saveWriteETags(from: [refreshed], updatedAt: clock())
    return FileProviderMutationOutcome(
      item: FileProviderItemMetadata.fromDriveItem(refreshed, writeEnabled: true),
      jobStillRunning: jobStillRunning,
      conflictResolution: lastConflictResolution
    )
  }

  private func queueRemainingStepsBehindInFlightJob(
    inFlightKind: PendingDriveMutationKind,
    inFlightJobId: String,
    inFlightIdempotencyKey: String,
    itemId: String,
    isFolder: Bool,
    name: String,
    previousName: String?,
    parentId: String?,
    destinationId: String?,
    queueMove: Bool,
    queueContents: Bool,
    baseWriteETag: String?,
    baseContentSha256: String?,
    contentsURL: URL?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let now = clock()
    let jobMutId = generateId()
    let inFlightMut = try stateStore.enqueuePendingMutation(
      mutationId: jobMutId,
      kind: inFlightKind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: inFlightKind == .itemMove ? destinationId : nil,
      name: name,
      previousName: previousName,
      mimeType: nil,
      baseWriteETag: isFolder ? nil : baseWriteETag,
      baseContentSha256: baseContentSha256,
      sourceFileURL: nil,
      idempotencyKey: inFlightIdempotencyKey,
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: now
    )
    _ = try stateStore.updatePendingMutation(id: inFlightMut.id) { $0.withPendingJobId(inFlightJobId) }

    var lastDepId = inFlightMut.id
    var activeParentId = inFlightKind == .itemMove ? destinationId : parentId
    var lastByteSize: Int64 = 0

    if queueMove {
      let moveMut = try stateStore.enqueuePendingMutation(
        mutationId: generateId(),
        kind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: destinationId,
        name: name,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: [lastDepId],
        now: now
      )
      lastDepId = moveMut.id
      activeParentId = destinationId
    }

    if queueContents {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }
      let editMut = try stateStore.enqueuePendingMutation(
        mutationId: generateId(),
        kind: .fileEdit,
        itemId: itemId,
        isFolder: false,
        parentId: activeParentId,
        destinationId: nil,
        name: name,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: contentsURL,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: [lastDepId],
        now: now
      )
      lastByteSize = editMut.byteSize ?? 0
    }

    let placeholder = buildLocalFallbackMetadata(
      itemId: itemId,
      isFolder: isFolder,
      parentId: activeParentId,
      name: name,
      writeETag: baseWriteETag,
      byteSize: lastByteSize
    )
    return FileProviderMutationOutcome(item: placeholder, queuedOffline: true, jobStillRunning: true)
  }

  private func queueOfflineModifySteps(
    itemId: String,
    isFolder: Bool,
    previousName: String,
    currentParentId: String?,
    targetName: String?,
    destinationId: String?,
    filenameChanged: Bool,
    parentChanged: Bool,
    contentsChanged: Bool,
    baseWriteETag: String?,
    baseContentSha256: String?,
    contentsURL: URL?,
    renameIdempotencyKey: String? = nil,
    moveIdempotencyKey: String? = nil,
    preconditionsSupported: Bool,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    if filenameChanged && !preconditionsSupported {
      throw FileProviderError.offlineMutationNotSupported(operation: "rename items")
    }
    if parentChanged && !preconditionsSupported {
      throw FileProviderError.offlineMutationNotSupported(operation: "move items")
    }

    let now = clock()
    var activeName = previousName
    var activeParentId = currentParentId
    var lastMutationId: String?
    var lastByteSize: Int64 = 0

    if filenameChanged, let newName = targetName?.trimmingCharacters(in: .whitespacesAndNewlines), !newName.isEmpty {
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .itemRename,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: nil,
        name: newName,
        previousName: previousName,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: renameIdempotencyKey ?? generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        now: now
      )
      activeName = newName
      lastMutationId = queued.id
    }

    if parentChanged {
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        parentId: activeParentId,
        destinationId: destinationId,
        name: activeName,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: isFolder ? nil : baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: nil,
        idempotencyKey: moveIdempotencyKey ?? generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: lastMutationId.map { [$0] } ?? [],
        now: now
      )
      activeParentId = destinationId
      lastMutationId = queued.id
    }

    if contentsChanged {
      guard let contentsURL else {
        throw FileProviderError.invalidOperation("File contents URL is required for content modifications.")
      }
      let mutId = generateId()
      let queued = try stateStore.enqueuePendingMutation(
        mutationId: mutId,
        kind: .fileEdit,
        itemId: itemId,
        isFolder: false,
        parentId: activeParentId,
        destinationId: nil,
        name: activeName,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: baseWriteETag,
        baseContentSha256: baseContentSha256,
        sourceFileURL: contentsURL,
        idempotencyKey: generateId(),
        instanceUrl: context.instanceUrl,
        userId: context.userId,
        dependsOnIds: lastMutationId.map { [$0] } ?? [],
        now: now
      )
      lastMutationId = queued.id
      lastByteSize = queued.byteSize ?? 0
    }

    let metadata: FileProviderItemMetadata
    if isFolder {
      metadata = FileProviderItemMetadata.pendingFolderPlaceholder(
        mutationId: lastMutationId ?? itemId,
        itemId: itemId,
        parentId: activeParentId,
        folderName: activeName,
        modifiedAt: now,
        writeEnabled: true
      )
    } else {
      metadata = FileProviderItemMetadata.pendingUploadPlaceholder(
        saveId: lastMutationId ?? itemId,
        itemId: itemId,
        parentId: activeParentId,
        fileName: activeName,
        byteSize: lastByteSize,
        modifiedAt: now,
        writeETag: baseWriteETag,
        writeEnabled: true
      )
    }
    return FileProviderMutationOutcome(item: metadata, queuedOffline: true)
  }

  // MARK: - Delete Item (-> Trash-only with Active Share-Link Hold)

  public func deleteItem(
    itemIdentifier: String,
    baseWriteETag: String? = nil
  ) throws -> FileProviderDeleteOutcome {
    let (context, offlineOnly) = try acquireWriteContextAllowingOffline()
    let preconditionsSupported = supportsMutationPreconditions()
    let resolvedId = stateStore.resolveServerId(for: itemIdentifier)
    let cached = stateStore.cachedItem(for: resolvedId)
    let etagRec = stateStore.writeETagRecord(for: resolvedId)
    let isFolder = cached?.isFolder ?? false
    let itemName = cached?.name ?? etagRec?.name ?? resolvedId
    let parentId = cached?.parentId ?? etagRec?.parentId
    let effectiveWriteETag: String? = isFolder
      ? nil
      : (FileProviderItemMetadata.normalizedStrongETag(baseWriteETag) ?? cached?.writeETag ?? etagRec?.writeETag)

    let hasQueuedForItem = stateStore.hasPendingMutations(for: resolvedId)
    if offlineOnly || Self.isPendingLocalId(resolvedId) || hasQueuedForItem {
      guard preconditionsSupported else {
        throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
      }
      _ = try enqueueOfflineTrash(
        itemId: resolvedId,
        isFolder: isFolder,
        name: itemName,
        parentId: parentId,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: cached?.contentSha256,
        context: context
      )
      return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
    }

    // 1. Check active Share Links via `POST /api/v1/drive/trash/impact` before trashing.
    let impactBody = try JSONSerialization.data(
      withJSONObject: ["item_ids": [resolvedId]],
      options: [.sortedKeys]
    )
    do {
      let impactResponse = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash/impact",
        extraHeaders: ["Content-Type": "application/json"],
        body: impactBody
      )
      if impactResponse.statusCode == 404 || impactResponse.statusCode == 410 {
        stateStore.removeWriteETag(for: resolvedId)
        return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
      }
      if (200...299).contains(impactResponse.statusCode),
         let impact = try? JSONDecoder().decode(DriveTrashImpactDTO.self, from: impactResponse.body),
         impact.activeShareCount > 0 {
        throw FileProviderError.activeShareLinkHold(activeShareCount: impact.activeShareCount)
      }
      if !(200...299).contains(impactResponse.statusCode)
          && impactResponse.statusCode != 405
          && impactResponse.statusCode != 501 {
        throw mapHttpError(impactResponse, itemId: resolvedId)
      }
    } catch let error where isOfflineError(error) {
      guard preconditionsSupported else {
        throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
      }
      _ = try enqueueOfflineTrash(
        itemId: resolvedId,
        isFolder: isFolder,
        name: itemName,
        parentId: parentId,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: cached?.contentSha256,
        context: context
      )
      return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
    }

    // 2. Move to Trash via `POST /api/v1/drive/trash` (never permanent delete).
    let idempotencyKey = generateId()
    var trashPayload: [String: Any] = ["item_ids": [resolvedId]]
    if preconditionsSupported, !isFolder, let etag = effectiveWriteETag {
      trashPayload["expected_write_etag"] = [resolvedId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: trashPayload, options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if preconditionsSupported {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }

    let response: FileProviderHttpResponse
    do {
      response = try sendAuthenticated(
        context: context,
        method: "POST",
        apiPath: "/api/v1/drive/trash",
        extraHeaders: extraHeaders,
        body: body
      )
    } catch let error where isOfflineError(error) {
      guard preconditionsSupported else {
        throw FileProviderError.offlineMutationNotSupported(operation: "delete items")
      }
      _ = try enqueueOfflineTrash(
        itemId: resolvedId,
        isFolder: isFolder,
        name: itemName,
        parentId: parentId,
        baseWriteETag: effectiveWriteETag,
        baseContentSha256: cached?.contentSha256,
        idempotencyKey: idempotencyKey,
        context: context
      )
      return FileProviderDeleteOutcome(queuedOffline: true, jobStillRunning: false)
    }

    if response.statusCode == 204 || response.statusCode == 200 || response.statusCode == 404 || response.statusCode == 410 {
      stateStore.removeWriteETag(for: resolvedId)
      return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let pollOutcome = try pollJob(jobId: jobId, context: context)
        stateStore.removeWriteETag(for: resolvedId)
        switch pollOutcome {
        case .succeeded:
          return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: false)
        case .stillRunning:
          onParentRefreshNeeded?(nil)
          return FileProviderDeleteOutcome(queuedOffline: false, jobStillRunning: true)
        }
      } catch FileProviderError.jobFailed(let message) {
        let lower = message.lowercased()
        if lower.contains("share link") {
          throw FileProviderError.activeShareLinkHold(activeShareCount: 1)
        }
        if lower.contains("source item changed") || lower.contains("version_conflict") || lower.contains("precondition") {
          let remoteItem = try? fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
          _ = try? handOffStructuralConflict(
            conflictKind: .trashConflict,
            mutationKind: .itemTrash,
            itemId: resolvedId,
            isFolder: isFolder,
            itemName: itemName,
            parentId: remoteItem?.parentId ?? parentId,
            destinationId: nil,
            previousName: nil,
            baseWriteETag: effectiveWriteETag,
            idempotencyKey: idempotencyKey,
            localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
            remoteItem: remoteItem,
            context: context
          )
          onParentRefreshNeeded?(parentId)
          throw FileProviderError.versionConflict(currentETag: remoteItem?.writeETag)
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try? fetchDriveItemAllowingNotFound(id: resolvedId, context: context)
      _ = try? handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: resolvedId,
        isFolder: isFolder,
        itemName: itemName,
        parentId: remoteItem?.parentId ?? parentId,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: effectiveWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: FileProviderDateParser.formatISO8601(clock()),
        remoteItem: remoteItem,
        context: context
      )
      onParentRefreshNeeded?(parentId)
      throw mapHttpError(response, itemId: resolvedId)
    }

    throw mapHttpError(response, itemId: resolvedId)
  }

  private func enqueueOfflineTrash(
    itemId: String,
    isFolder: Bool,
    name: String,
    parentId: String?,
    baseWriteETag: String?,
    baseContentSha256: String?,
    idempotencyKey: String? = nil,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> PendingDriveMutation {
    try stateStore.enqueuePendingMutation(
      mutationId: generateId(),
      kind: .itemTrash,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: nil,
      name: name,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: isFolder ? nil : baseWriteETag,
      baseContentSha256: baseContentSha256,
      sourceFileURL: nil,
      idempotencyKey: idempotencyKey ?? generateId(),
      instanceUrl: context.instanceUrl,
      userId: context.userId,
      now: clock()
    )
  }

  /// Explicitly confirms a held offline Trash mutation after the User approves revoking
  /// its active Share Links so the next replay sends `POST /api/v1/drive/trash`.
  public func confirmHeldTrash(mutationId: String) throws {
    _ = try stateStore.updatePendingMutation(id: mutationId) { current in
      guard current.kind == .itemTrash else { return current }
      return current.withConfirmedActiveShareCount(
        max(current.observedActiveShareCount, current.confirmedActiveShareCount),
        newIdempotencyKey: generateId()
      )
    }
  }

  /// Cancels a held offline Trash mutation so the item remains untouched on the server.
  public func cancelHeldTrash(mutationId: String) {
    stateStore.removePendingMutation(id: mutationId)
  }

  // MARK: - Best-Effort Thumbnails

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

      return nil
    }
    return nil
  }

  // MARK: - Unified Causal Offline Replay

  /// Backwards-compatible entry point called by `OutpostFileProviderEnumerator`.
  public func replayPendingSaves(temporaryDirectoryURL: URL) -> FileProviderReplaySummary {
    replayPendingMutations(temporaryDirectoryURL: temporaryDirectoryURL)
  }

  /// Replays queued offline Drive mutations in strict causal dependency order.
  /// Non-blocking across concurrent Apple Files enumerator calls: if another replay pass
  /// is already in flight, returns immediately so folder browsing never stalls on an S3 poll.
  public func replayPendingMutations(temporaryDirectoryURL: URL) -> FileProviderReplaySummary {
    guard replayLock.try() else {
      return FileProviderReplaySummary()
    }
    let summary: FileProviderReplaySummary
    let parentsToRefresh: [String]

    do {
      let result = replayPendingMutationsLocked(temporaryDirectoryURL: temporaryDirectoryURL)
      summary = result
      parentsToRefresh = result.refreshedParentIds
    }
    replayLock.unlock()

    // Invoke enumerator refresh callbacks strictly outside `replayLock` to prevent deadlocks.
    for parent in parentsToRefresh {
      onParentRefreshNeeded?(parent == FileProviderConstants.rootIdentifier ? nil : parent)
    }

    return summary
  }

  private func replayPendingMutationsLocked(temporaryDirectoryURL: URL) -> FileProviderReplaySummary {
    let initialSnapshot = stateStore.listPendingMutations()
    guard !initialSnapshot.isEmpty else {
      return FileProviderReplaySummary()
    }
    guard let context = try? requireWriteEnabled() else {
      return FileProviderReplaySummary(retainedOfflineIds: initialSnapshot.map(\.id))
    }

    let preconditionsSupported = supportsMutationPreconditions()
    let currentOrigin = FileProviderInstanceURLResolver.normalizeOrigin(context.instanceUrl)
    let activeUserId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    var succeededIds: [String] = []
    var handedOffConflictIds: [String] = []
    var heldShareLinkIds: [String] = []
    var retainedOfflineIds: [String] = []
    var discardedMismatchedIds: [String] = []
    var refreshedParents: Set<String> = []
    var blockedMutationIds: Set<String> = []
    var blockedItemIds: Set<String> = []

    for snapshotEntry in initialSnapshot {
      // Re-read the latest persisted mutation so causal ID/ETag/name/parent rewrites
      // written by earlier steps in this loop take effect immediately!
      guard let mutation = stateStore.pendingMutation(id: snapshotEntry.id) else {
        continue
      }

      let mutOrigin = FileProviderInstanceURLResolver.normalizeOrigin(mutation.instanceUrl)
      let mutUserId = mutation.userId?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let userMatches = !mutUserId.isEmpty && !activeUserId.isEmpty && mutUserId == activeUserId
      guard mutOrigin == currentOrigin && userMatches else {
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        discardedMismatchedIds.append(mutation.id)
        continue
      }

      // Already held for active Share Links -> skip without blocking independent items.
      if mutation.kind == .itemTrash
        && mutation.heldForActiveShareLinks
        && mutation.observedActiveShareCount > mutation.confirmedActiveShareCount
      {
        heldShareLinkIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // Capability gate for structural mutations if capabilities were downgraded.
      if (mutation.kind == .itemRename || mutation.kind == .itemMove || mutation.kind == .itemTrash)
        && !preconditionsSupported
      {
        retainedOfflineIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // Check causal dependencies & unresolved local parent/destination/item IDs.
      let remainingIds = Set(stateStore.listPendingMutations().map(\.id))
      let hasBlockedDep = mutation.dependsOnIds.contains { depId in
        blockedMutationIds.contains(depId) || remainingIds.contains(depId)
      }
      let itemBlocked = blockedItemIds.contains(mutation.itemId)
      let parentBlocked: Bool = {
        guard let parentId = mutation.parentId else { return false }
        return blockedItemIds.contains(parentId) || Self.isPendingLocalId(stateStore.resolveServerId(for: parentId))
      }()
      let destBlocked: Bool = {
        guard mutation.kind == .itemMove, let destId = mutation.destinationId else { return false }
        return blockedItemIds.contains(destId) || Self.isPendingLocalId(stateStore.resolveServerId(for: destId))
      }()

      if hasBlockedDep || itemBlocked || parentBlocked || destBlocked {
        retainedOfflineIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        continue
      }

      // For non-create mutations on a `pending:` ID whose create no longer exists:
      if mutation.kind != .folderCreate && mutation.kind != .fileCreate && Self.isPendingLocalId(mutation.itemId) {
        let resolved = stateStore.resolveServerId(for: mutation.itemId)
        if Self.isPendingLocalId(resolved) {
          if mutation.kind == .itemTrash {
            stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
            succeededIds.append(mutation.id)
          } else {
            retainedOfflineIds.append(mutation.id)
            blockedMutationIds.insert(mutation.id)
            blockedItemIds.insert(mutation.itemId)
          }
          continue
        }
      }

      let stepOutcome = replaySingleMutation(
        mutation,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )

      switch stepOutcome {
      case .succeeded(let refreshParent):
        succeededIds.append(mutation.id)
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .handedOffConflict(let extraConflictIds, let refreshParent):
        handedOffConflictIds.append(mutation.id)
        handedOffConflictIds.append(contentsOf: extraConflictIds)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .heldShareLink(let refreshParent):
        heldShareLinkIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
        if let refreshParent {
          refreshedParents.insert(refreshParent)
        }
      case .retainedOffline:
        retainedOfflineIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
      case .stopUnauthenticated:
        retainedOfflineIds.append(mutation.id)
        return FileProviderReplaySummary(
          succeededIds: succeededIds,
          handedOffConflictIds: handedOffConflictIds,
          heldShareLinkIds: heldShareLinkIds,
          retainedOfflineIds: retainedOfflineIds,
          discardedMismatchedIds: discardedMismatchedIds,
          refreshedParentIds: refreshedParents.sorted()
        )
      case .discardedTerminal:
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        discardedMismatchedIds.append(mutation.id)
        blockedMutationIds.insert(mutation.id)
        blockedItemIds.insert(mutation.itemId)
      }
    }

    return FileProviderReplaySummary(
      succeededIds: succeededIds,
      handedOffConflictIds: handedOffConflictIds,
      heldShareLinkIds: heldShareLinkIds,
      retainedOfflineIds: retainedOfflineIds,
      discardedMismatchedIds: discardedMismatchedIds,
      refreshedParentIds: refreshedParents.sorted()
    )
  }

  private enum SingleReplayResult {
    case succeeded(refreshParent: String?)
    case handedOffConflict(extraConflictIds: [String] = [], refreshParent: String?)
    case heldShareLink(refreshParent: String?)
    case retainedOffline
    case stopUnauthenticated
    case discardedTerminal
  }

  private func isRetryableReplayError(_ error: Error) -> Bool {
    if isOfflineError(error) {
      return true
    }
    if case FileProviderError.localIOError = error {
      return true
    }
    if case FileProviderError.httpError(let statusCode, let code, _) = error {
      if statusCode == 408 || statusCode == 429 || (500...599).contains(statusCode) {
        return true
      }
      if code == "malformed_response" {
        return true
      }
    }
    return false
  }

  private func replaySingleMutation(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) -> SingleReplayResult {
    do {
      switch mutation.kind {
      case .folderCreate:
        return try replayFolderCreate(mutation, context: context)
      case .fileCreate:
        return try replayFileCreate(mutation, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      case .fileEdit:
        return try replayFileEdit(mutation, temporaryDirectoryURL: temporaryDirectoryURL, context: context)
      case .itemRename:
        return try replayItemRename(mutation, context: context)
      case .itemMove:
        return try replayItemMove(mutation, context: context)
      case .itemTrash:
        return try replayItemTrash(mutation, context: context)
      }
    } catch FileProviderError.notAuthenticated {
      return .stopUnauthenticated
    } catch let error where isRetryableReplayError(error) {
      // Retain queued mutation & staged bytes on any network, 408, 429, 5xx (including
      // 500/502/503/504/507), malformed response, or local I/O error!
      return .retainedOffline
    } catch {
      // Never silently destroy a user's queued bytes or mutations on unexpected/non-retryable
      // errors (403, 413, 422, failed S3 job): retain in queue rather than deleting bytes.
      return .retainedOffline
    }
  }

  private func replayFolderCreate(
    _ mutation: PendingDriveMutation,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    // Crash recovery: if a prior pass mapped this local folder ID before terminating,
    // finish causal completion cleanly without re-POSTing.
    if let alreadyMappedServerId = stateStore.mappedServerId(for: mutation.itemId) {
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: alreadyMappedServerId,
        isFolder: true,
        updatedName: mutation.name,
        updatedParentId: resolvedParent,
        updatedWriteETag: nil,
        updatedContentSha256: nil,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    var payload: [String: Any] = ["name": mutation.name]
    if let resolvedParent {
      payload["parent_id"] = resolvedParent
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/folders",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if (200...299).contains(response.statusCode) {
      let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: item.id,
        isFolder: true,
        updatedName: item.name,
        updatedParentId: item.parentId ?? resolvedParent,
        updatedWriteETag: nil,
        updatedContentSha256: nil,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 409 {
      let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
      let remoteItem = try findRemoteItemByName(
        parentId: resolvedParent,
        name: mutation.name,
        existingNameHint: problem?.existingName,
        context: context
      )
      _ = try handOffStructuralConflict(
        conflictKind: .nameCollision,
        mutationKind: .folderCreate,
        itemId: mutation.itemId,
        isFolder: true,
        itemName: mutation.name,
        parentId: resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: nil,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      // Hand off any queued dependent children/mutations inside this conflicted folder so
      // no user files are ever stranded invisibly in `pending-saves/`.
      let extraIds = try handOffStrandedDependents(
        of: mutation.itemId,
        excludingMutationId: mutation.id,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(
        extraConflictIds: extraIds,
        refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
      )
    }

    throw mapHttpError(response)
  }

  private func replayFileCreate(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    // Crash recovery: already mapped in local-id-map.json -> finish causal completion cleanly.
    if let alreadyMappedServerId = stateStore.mappedServerId(for: mutation.itemId) {
      let cached = stateStore.cachedItem(for: alreadyMappedServerId)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: alreadyMappedServerId,
        isFolder: false,
        updatedName: cached?.name ?? mutation.name,
        updatedParentId: cached?.parentId ?? resolvedParent,
        updatedWriteETag: cached?.writeETag,
        updatedContentSha256: cached?.contentSha256 ?? mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    let payloadURL = stateStore.pendingSavePayloadURL(id: mutation.id)
    guard FileManager.default.fileExists(atPath: payloadURL.path) else {
      return .discardedTerminal
    }
    let byteSize = try fileSize(at: payloadURL)

    // Offline fileCreate uses `create_only` (omitting `collision=keep_both`) so reconnect
    // name collisions self-heal on matching SHA-256/bytes or hand off a first-class conflict.
    if byteSize > simpleUploadThresholdBytes {
      let transferId = try ensurePersistedTransferId(for: mutation)
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId,
        instanceUrl: context.instanceUrl,
        sourceURL: payloadURL,
        fileName: mutation.name,
        parentId: resolvedParent,
        byteSize: byteSize,
        collision: nil,
        ifMatch: nil,
        idempotencyKey: mutation.idempotencyKey
      )
      let outcome = try backgroundUploader.uploadViaTus(tusRequest)
      switch outcome {
      case .completed(let itemId, let etag):
        let fetched = try? fetchDriveItem(id: itemId, context: context)
        let effectiveETag = FileProviderItemMetadata.normalizedStrongETag(etag)
          ?? FileProviderItemMetadata.normalizedStrongETag(fetched?.writeETag)
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: itemId,
          isFolder: false,
          updatedName: fetched?.name ?? mutation.name,
          updatedParentId: fetched?.parentId ?? resolvedParent,
          updatedWriteETag: effectiveETag,
          updatedContentSha256: fetched?.contentSha256 ?? mutation.contentSha256,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      case .scheduled:
        return .retainedOffline
      case .conflict:
        return try resolveFileCreateCollision(
          mutation: mutation,
          resolvedParent: resolvedParent,
          payloadURL: payloadURL,
          existingNameHint: nil,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
      case .unauthenticated:
        try? clearState()
        return .stopUnauthenticated
      case .offline:
        return .retainedOffline
      }
    }

    var queryItems = [URLQueryItem(name: "name", value: mutation.name)]
    if let resolvedParent {
      queryItems.append(URLQueryItem(name: "parent_id", value: resolvedParent))
    }
    let response = try uploadAuthenticated(
      context: context,
      apiPath: "/api/v1/drive/items/upload",
      queryItems: queryItems,
      extraHeaders: [
        "Content-Type": "application/octet-stream",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      fileURL: payloadURL
    )

    if (200...299).contains(response.statusCode) {
      let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
      let dto = try? JSONDecoder().decode(DriveUploadResultDTO.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: metadata.itemIdentifier,
        isFolder: false,
        updatedName: metadata.filename,
        updatedParentId: resolvedParent,
        updatedWriteETag: metadata.writeETag,
        updatedContentSha256: dto?.contentSha256 ?? mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 409 || response.statusCode == 412 {
      let problem = try? JSONDecoder().decode(ProblemDetailsDTO.self, from: response.body)
      return try resolveFileCreateCollision(
        mutation: mutation,
        resolvedParent: resolvedParent,
        payloadURL: payloadURL,
        existingNameHint: problem?.existingName,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )
    }

    throw mapHttpError(response)
  }

  private func resolveFileCreateCollision(
    mutation: PendingDriveMutation,
    resolvedParent: String?,
    payloadURL: URL,
    existingNameHint: String?,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let remoteItem = try findRemoteItemByName(
      parentId: resolvedParent,
      name: mutation.name,
      existingNameHint: existingNameHint,
      context: context
    )
    let localSha = try mutation.contentSha256 ?? FileProviderByteComparator.sha256Hex(ofFileAt: payloadURL)

    // 1. Self-heal identical file create via content_sha256 or streaming byte compare.
    if let remoteItem, !remoteItem.isFolder {
      if let remoteSha = remoteItem.contentSha256, remoteSha == localSha {
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: remoteItem.id,
          isFolder: false,
          updatedName: remoteItem.name,
          updatedParentId: remoteItem.parentId ?? resolvedParent,
          updatedWriteETag: remoteItem.writeETag,
          updatedContentSha256: remoteSha,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }

      let compareTempURL = temporaryDirectoryURL.appendingPathComponent(
        "outpost-create-collision-\(generateId()).tmp",
        isDirectory: false
      )
      defer { try? FileManager.default.removeItem(at: compareTempURL) }

      let download = try downloadAuthenticated(
        context: context,
        apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(remoteItem.id))/download",
        destinationURL: compareTempURL
      )
      if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error downloading remote Drive item (\(download.statusCode))."
        )
      }
      var downloadedServerURL: URL?
      var downloadedETag: String?
      if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
        downloadedServerURL = remoteFileURL
        downloadedETag = FileProviderItemMetadata.normalizedStrongETag(
          download.headerValue("X-Outpost-Write-ETag")
        )
        if remoteItem.contentSha256 == nil,
           try FileProviderByteComparator.filesHaveIdenticalContents(urlA: payloadURL, urlB: remoteFileURL) {
          let effectiveETag = downloadedETag ?? FileProviderItemMetadata.normalizedStrongETag(remoteItem.writeETag)
          try stateStore.applyCausalCompletion(
            completedMutationId: mutation.id,
            expectedIdempotencyKey: mutation.idempotencyKey,
            localItemId: mutation.itemId,
            serverItemId: remoteItem.id,
            isFolder: false,
            updatedName: remoteItem.name,
            updatedParentId: remoteItem.parentId ?? resolvedParent,
            updatedWriteETag: effectiveETag,
            updatedContentSha256: localSha,
            updatedAt: clock()
          )
          return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
        }
      }

      // Genuine divergence: hand off `name_collision` + any queued follow-ups on this local file!
      _ = try handOffFileConflict(
        conflictKind: .nameCollision,
        mutationKind: .fileCreate,
        itemId: mutation.itemId,
        itemName: mutation.name,
        parentId: resolvedParent,
        mimeType: mutation.mimeType ?? remoteItem.mimeType,
        localURL: payloadURL,
        localExpectedSha256: localSha,
        localModifiedAt: mutation.createdAt,
        baseWriteETag: nil,
        idempotencyKey: mutation.idempotencyKey,
        remoteItem: remoteItem,
        remoteFileURL: downloadedServerURL,
        overrideServerETag: downloadedETag,
        context: context
      )
      let extraIds = try handOffStrandedDependents(
        of: mutation.itemId,
        excludingMutationId: mutation.id,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(
        extraConflictIds: extraIds,
        refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
      )
    }

    // Remote is a folder or could not be listed: still hand off `name_collision` + dependents.
    _ = try handOffFileConflict(
      conflictKind: .nameCollision,
      mutationKind: .fileCreate,
      itemId: mutation.itemId,
      itemName: mutation.name,
      parentId: resolvedParent,
      mimeType: mutation.mimeType,
      localURL: payloadURL,
      localExpectedSha256: localSha,
      localModifiedAt: mutation.createdAt,
      baseWriteETag: nil,
      idempotencyKey: mutation.idempotencyKey,
      remoteItem: remoteItem,
      remoteFileURL: nil,
      overrideServerETag: nil,
      context: context
    )
    let extraIds = try handOffStrandedDependents(
      of: mutation.itemId,
      excludingMutationId: mutation.id,
      context: context
    )
    stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
    return .handedOffConflict(
      extraConflictIds: extraIds,
      refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier
    )
  }

  /// Hands off any queued mutations causally depending on a local `pending:` ID whose
  /// create conflicted so no user work stays stranded invisibly in `pending-saves/`.
  private func handOffStrandedDependents(
    of localItemId: String,
    excludingMutationId: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> [String] {
    let dependents = stateStore.listDependentMutations(of: localItemId)
      .filter { $0.id != excludingMutationId }
    var handedOffIds: [String] = []
    for dep in dependents {
      if dep.kind == .fileCreate || dep.kind == .fileEdit {
        let depPayloadURL = stateStore.pendingSavePayloadURL(id: dep.id)
        if FileManager.default.fileExists(atPath: depPayloadURL.path) {
          _ = try handOffFileConflict(
            conflictKind: .nameCollision,
            mutationKind: dep.kind.conflictMutationKind,
            itemId: dep.itemId,
            itemName: dep.name,
            parentId: dep.parentId,
            mimeType: dep.mimeType,
            localURL: depPayloadURL,
            localExpectedSha256: dep.contentSha256,
            localModifiedAt: dep.createdAt,
            baseWriteETag: dep.baseWriteETag,
            idempotencyKey: dep.idempotencyKey,
            remoteItem: nil,
            remoteFileURL: nil,
            overrideServerETag: nil,
            context: context
          )
        }
      } else {
        _ = try handOffStructuralConflict(
          conflictKind: .nameCollision,
          mutationKind: dep.kind.conflictMutationKind,
          itemId: dep.itemId,
          isFolder: dep.isFolder,
          itemName: dep.name,
          parentId: dep.parentId,
          destinationId: dep.destinationId,
          previousName: dep.previousName,
          baseWriteETag: dep.baseWriteETag,
          idempotencyKey: dep.idempotencyKey,
          localModifiedAt: dep.createdAt,
          remoteItem: nil,
          context: context
        )
      }
      stateStore.removePendingMutation(id: dep.id, expectedIdempotencyKey: dep.idempotencyKey)
      handedOffIds.append(dep.id)
    }
    return handedOffIds
  }

  private func replayFileEdit(
    _ mutation: PendingDriveMutation,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let payloadURL = stateStore.pendingSavePayloadURL(id: mutation.id)
    guard FileManager.default.fileExists(atPath: payloadURL.path) else {
      return .discardedTerminal
    }
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }
    guard let baseETag = mutation.baseWriteETag ?? stateStore.writeETag(for: serverId) else {
      // Missing base write_etag: NEVER discard user bytes! Inspect server state, self-heal
      // if identical, or hand off conflict (or edit_vs_remote_delete) with staged local bytes.
      let resolved = try resolve412Conflict(
        itemId: serverId,
        parentId: resolvedParent,
        fileName: mutation.name,
        ifMatch: nil,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        localURL: payloadURL,
        temporaryDirectoryURL: temporaryDirectoryURL,
        context: context
      )
      if case .handedOffConflict = resolved.conflictResolution {
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
      }
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: false,
        updatedName: resolved.item.filename,
        updatedParentId: resolvedParent,
        updatedWriteETag: resolved.item.writeETag,
        updatedContentSha256: mutation.contentSha256,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: nil)
    }

    let byteSize = try fileSize(at: payloadURL)
    let transferId: String? = (byteSize > simpleUploadThresholdBytes)
      ? try ensurePersistedTransferId(for: mutation)
      : nil

    let outcome = try replaceFileWithConflictHandling(
      itemId: serverId,
      parentId: resolvedParent,
      fileName: mutation.name,
      ifMatch: baseETag,
      sourceURL: payloadURL,
      idempotencyKey: mutation.idempotencyKey,
      transferId: transferId,
      localModifiedAt: mutation.createdAt,
      temporaryDirectoryURL: temporaryDirectoryURL,
      context: context
    )

    // Large (>5 MiB) `tus` upload still running asynchronously -> keep queued so downstream
    // steps wait for the updated ETag and any later 412/failure still reaches conflict hand-off!
    if outcome.tusScheduledTransferId != nil {
      return .retainedOffline
    }

    if case .handedOffConflict = outcome.conflictResolution {
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    try stateStore.applyCausalCompletion(
      completedMutationId: mutation.id,
      expectedIdempotencyKey: mutation.idempotencyKey,
      localItemId: mutation.itemId,
      serverItemId: serverId,
      isFolder: false,
      updatedName: outcome.item.filename,
      updatedParentId: resolvedParent,
      updatedWriteETag: outcome.item.writeETag,
      updatedContentSha256: mutation.contentSha256,
      updatedAt: clock()
    )
    return .succeeded(refreshParent: nil)
  }

  private func ensurePersistedTransferId(for mutation: PendingDriveMutation) throws -> String {
    if let existing = mutation.pendingTransferId, !existing.isEmpty {
      return existing
    }
    let nextId = generateId()
    _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingTransferId(nextId) }
    return nextId
  }

  private func replayItemRename(
    _ mutation: PendingDriveMutation,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      return try resumeS3JobForStructuralMutation(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        didChangeName: true,
        didChangeParent: false,
        conflictKindOnSourceChange: .versionConflict,
        context: context
      )
    }

    let body = try JSONSerialization.data(withJSONObject: ["name": mutation.name], options: [.sortedKeys])
    var headers: [String: String] = [
      "Content-Type": "application/json",
      "Idempotency-Key": mutation.idempotencyKey,
    ]
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      headers["If-Match"] = etag
    }

    let response = try sendAuthenticated(
      context: context,
      method: "PATCH",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(serverId))",
      extraHeaders: headers,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
      return try resumeS3JobForStructuralMutation(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedParent,
        didChangeName: true,
        didChangeParent: false,
        conflictKindOnSourceChange: .versionConflict,
        context: context
      )
    }

    if (200...299).contains(response.statusCode) {
      let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: item.isFolder,
        updatedName: item.name,
        updatedParentId: item.parentId ?? resolvedParent,
        updatedWriteETag: item.writeETag,
        updatedContentSha256: item.contentSha256,
        didChangeParent: false,
        didChangeName: true,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 412 || response.statusCode == 409 || response.statusCode == 404 || response.statusCode == 410 {
      let conflictKind: FileProviderConflictKind = {
        switch response.statusCode {
        case 409: return .nameCollision
        case 404, 410: return .editVsRemoteDelete
        default: return .versionConflict
        }
      }()
      let remoteItem: FileProviderDriveItem?
      if response.statusCode == 404 || response.statusCode == 410 {
        remoteItem = nil
      } else {
        remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      }
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemRename,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: mutation.previousName,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  private func replayItemMove(
    _ mutation: PendingDriveMutation,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedDest = mutation.destinationId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      return try resumeS3JobForStructuralMutation(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedDest,
        didChangeName: false,
        didChangeParent: true,
        conflictKindOnSourceChange: .moveConflict,
        context: context
      )
    }

    var payload: [String: Any] = [
      "item_ids": [serverId],
      "operation": "move",
    ]
    if let resolvedDest {
      payload["destination_id"] = resolvedDest
    }
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      payload["expected_write_etag"] = [serverId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])

    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/transfer",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
      return try resumeS3JobForStructuralMutation(
        mutation: mutation,
        serverId: serverId,
        jobId: jobId,
        refreshParent: resolvedDest,
        didChangeName: false,
        didChangeParent: true,
        conflictKindOnSourceChange: .moveConflict,
        context: context
      )
    }

    if (200...299).contains(response.statusCode) {
      let result = try JSONDecoder().decode(DriveTransferResultDTO.self, from: response.body)
      let moved = result.items.first(where: { $0.id == serverId }) ?? result.items.first
      try stateStore.applyCausalCompletion(
        completedMutationId: mutation.id,
        expectedIdempotencyKey: mutation.idempotencyKey,
        localItemId: mutation.itemId,
        serverItemId: serverId,
        isFolder: moved?.isFolder ?? mutation.isFolder,
        updatedName: moved?.name ?? mutation.name,
        updatedParentId: moved?.parentId ?? resolvedDest,
        updatedWriteETag: moved?.writeETag,
        updatedContentSha256: moved?.contentSha256,
        didChangeParent: true,
        didChangeName: false,
        updatedAt: clock()
      )
      return .succeeded(refreshParent: resolvedDest ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 412 || response.statusCode == 409 || response.statusCode == 404 || response.statusCode == 410 {
      let conflictKind: FileProviderConflictKind = {
        switch response.statusCode {
        case 409: return .nameCollision
        case 404, 410: return .editVsRemoteDelete
        default: return .moveConflict
        }
      }()
      let remoteItem: FileProviderDriveItem?
      if response.statusCode == 404 || response.statusCode == 410 {
        remoteItem = nil
      } else {
        remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      }
      _ = try handOffStructuralConflict(
        conflictKind: conflictKind,
        mutationKind: .itemMove,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? mutation.parentId,
        destinationId: resolvedDest,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedDest ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  private func replayItemTrash(
    _ mutation: PendingDriveMutation,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let serverId = stateStore.resolveServerId(for: mutation.itemId)
    let resolvedParent = mutation.parentId.map { stateStore.resolveServerId(for: $0) }

    if let jobId = mutation.pendingJobId {
      do {
        let pollOutcome = try pollJob(jobId: jobId, context: context)
        switch pollOutcome {
        case .succeeded:
          stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
          stateStore.removeWriteETag(for: serverId)
          return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
        case .stillRunning:
          return .retainedOffline
        }
      } catch FileProviderError.jobFailed(let message) {
        return try handleTrashJobFailure(
          mutation: mutation,
          serverId: serverId,
          resolvedParent: resolvedParent,
          message: message,
          context: context
        )
      }
    }

    // 1. Check active Share Links via `POST /api/v1/drive/trash/impact`.
    let impactBody = try JSONSerialization.data(
      withJSONObject: ["item_ids": [serverId]],
      options: [.sortedKeys]
    )
    let impactResponse = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/trash/impact",
      extraHeaders: ["Content-Type": "application/json"],
      body: impactBody
    )
    if impactResponse.statusCode == 404 || impactResponse.statusCode == 410 {
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      stateStore.removeWriteETag(for: serverId)
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }
    if (200...299).contains(impactResponse.statusCode),
       let impact = try? JSONDecoder().decode(DriveTrashImpactDTO.self, from: impactResponse.body),
       impact.activeShareCount > mutation.confirmedActiveShareCount {
      // Hold in stateStore AND surface to the main app via the shared conflict hand-off
      // store (deterministic conflictId) so the User can confirm ("Delete anyway") or
      // cancel ("Keep item") in Outpost Sync Issues.
      let remoteItem = try? fetchDriveItemAllowingNotFound(id: serverId, context: context)
      _ = try? handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      _ = try stateStore.updatePendingMutation(id: mutation.id) {
        $0.withActiveShareLinkHold(observedActiveShareCount: impact.activeShareCount)
      }
      return .heldShareLink(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }
    if !(200...299).contains(impactResponse.statusCode)
        && impactResponse.statusCode != 405
        && impactResponse.statusCode != 501 {
      throw mapHttpError(impactResponse, itemId: serverId)
    }

    // 2. Move to Trash (`POST /api/v1/drive/trash`) with per-item `expected_write_etag` (files only) and `Idempotency-Key`.
    var trashPayload: [String: Any] = ["item_ids": [serverId]]
    if !mutation.isFolder, let etag = mutation.baseWriteETag {
      trashPayload["expected_write_etag"] = [serverId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: trashPayload, options: [.sortedKeys])
    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/trash",
      extraHeaders: [
        "Content-Type": "application/json",
        "Idempotency-Key": mutation.idempotencyKey,
      ],
      body: body
    )

    if response.statusCode == 204 || response.statusCode == 200 || response.statusCode == 404 || response.statusCode == 410 {
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      stateStore.removeWriteETag(for: serverId)
      return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      _ = try stateStore.updatePendingMutation(id: mutation.id) { $0.withPendingJobId(jobId) }
      do {
        let pollOutcome = try pollJob(jobId: jobId, context: context)
        switch pollOutcome {
        case .succeeded:
          stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
          stateStore.removeWriteETag(for: serverId)
          return .succeeded(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
        case .stillRunning:
          return .retainedOffline
        }
      } catch FileProviderError.jobFailed(let message) {
        return try handleTrashJobFailure(
          mutation: mutation,
          serverId: serverId,
          resolvedParent: resolvedParent,
          message: message,
          context: context
        )
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      _ = try handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }

    throw mapHttpError(response, itemId: serverId)
  }

  private func resumeS3JobForStructuralMutation(
    mutation: PendingDriveMutation,
    serverId: String,
    jobId: String,
    refreshParent: String?,
    didChangeName: Bool,
    didChangeParent: Bool,
    conflictKindOnSourceChange: FileProviderConflictKind,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    do {
      let pollOutcome = try pollJob(jobId: jobId, context: context)
      switch pollOutcome {
      case .succeeded:
        let refreshed = try fetchDriveItem(id: serverId, context: context)
        try stateStore.applyCausalCompletion(
          completedMutationId: mutation.id,
          expectedIdempotencyKey: mutation.idempotencyKey,
          localItemId: mutation.itemId,
          serverItemId: serverId,
          isFolder: refreshed.isFolder,
          updatedName: refreshed.name,
          updatedParentId: refreshed.parentId,
          updatedWriteETag: refreshed.writeETag,
          updatedContentSha256: refreshed.contentSha256,
          didChangeParent: didChangeParent,
          didChangeName: didChangeName,
          updatedAt: clock()
        )
        return .succeeded(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      case .stillRunning:
        return .retainedOffline
      }
    } catch FileProviderError.jobFailed(let message) {
      let lower = message.lowercased()
      if lower.contains("source item changed") || lower.contains("version_conflict") || lower.contains("precondition") {
        let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
        _ = try handOffStructuralConflict(
          conflictKind: conflictKindOnSourceChange,
          mutationKind: mutation.kind.conflictMutationKind,
          itemId: serverId,
          isFolder: mutation.isFolder,
          itemName: mutation.name,
          parentId: remoteItem?.parentId ?? refreshParent,
          destinationId: mutation.destinationId,
          previousName: mutation.previousName,
          baseWriteETag: mutation.baseWriteETag,
          idempotencyKey: mutation.idempotencyKey,
          localModifiedAt: mutation.createdAt,
          remoteItem: remoteItem,
          context: context
        )
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        return .handedOffConflict(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }
      if lower.contains("destination changed") || lower.contains("already exists") || lower.contains("name taken") || lower.contains("name_conflict") {
        let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
        _ = try handOffStructuralConflict(
          conflictKind: .nameCollision,
          mutationKind: mutation.kind.conflictMutationKind,
          itemId: serverId,
          isFolder: mutation.isFolder,
          itemName: mutation.name,
          parentId: remoteItem?.parentId ?? refreshParent,
          destinationId: mutation.destinationId,
          previousName: mutation.previousName,
          baseWriteETag: mutation.baseWriteETag,
          idempotencyKey: mutation.idempotencyKey,
          localModifiedAt: mutation.createdAt,
          remoteItem: remoteItem,
          context: context
        )
        stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
        return .handedOffConflict(refreshParent: refreshParent ?? FileProviderConstants.rootIdentifier)
      }
      throw FileProviderError.jobFailed(message)
    }
  }

  private func handleTrashJobFailure(
    mutation: PendingDriveMutation,
    serverId: String,
    resolvedParent: String?,
    message: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> SingleReplayResult {
    let lower = message.lowercased()
    if lower.contains("share link") {
      let remoteItem = try? fetchDriveItemAllowingNotFound(id: serverId, context: context)
      _ = try? handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      _ = try stateStore.updatePendingMutation(id: mutation.id) {
        $0.withActiveShareLinkHold(observedActiveShareCount: max(1, $0.observedActiveShareCount))
      }
      return .heldShareLink(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }
    if lower.contains("source item changed") || lower.contains("version_conflict") || lower.contains("precondition") {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: serverId, context: context)
      _ = try handOffStructuralConflict(
        conflictKind: .trashConflict,
        mutationKind: .itemTrash,
        itemId: serverId,
        isFolder: mutation.isFolder,
        itemName: mutation.name,
        parentId: remoteItem?.parentId ?? resolvedParent,
        destinationId: nil,
        previousName: nil,
        baseWriteETag: mutation.baseWriteETag,
        idempotencyKey: mutation.idempotencyKey,
        localModifiedAt: mutation.createdAt,
        remoteItem: remoteItem,
        context: context
      )
      stateStore.removePendingMutation(id: mutation.id, expectedIdempotencyKey: mutation.idempotencyKey)
      return .handedOffConflict(refreshParent: resolvedParent ?? FileProviderConstants.rootIdentifier)
    }
    throw FileProviderError.jobFailed(message)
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

  // MARK: - Private Upload / Structural / Conflict Helpers

  private func uploadNewFile(
    parentId: String?,
    fileName: String,
    sourceURL: URL,
    collision: String?,
    idempotencyKey: String,
    transferId: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (item: FileProviderItemMetadata, tusScheduledTransferId: String?) {
    let byteSize = try fileSize(at: sourceURL)
    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId ?? generateId(),
        instanceUrl: context.instanceUrl,
        sourceURL: sourceURL,
        fileName: fileName,
        parentId: parentId,
        byteSize: byteSize,
        collision: collision,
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

    var queryItems = [URLQueryItem(name: "name", value: fileName)]
    if let collision {
      queryItems.append(URLQueryItem(name: "collision", value: collision))
    }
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

    let metadata = try decodeUploadMetadata(response: response, writeEnabled: true)
    return (metadata, nil)
  }

  private func replaceFileWithConflictHandling(
    itemId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String,
    sourceURL: URL,
    idempotencyKey: String,
    transferId: String?,
    localModifiedAt: String,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let byteSize = try fileSize(at: sourceURL)

    if byteSize > simpleUploadThresholdBytes {
      let tusRequest = FileProviderTusUploadRequest(
        transferId: transferId ?? generateId(),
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
          ifMatch: ifMatch,
          idempotencyKey: idempotencyKey,
          localModifiedAt: localModifiedAt,
          localURL: sourceURL,
          temporaryDirectoryURL: temporaryDirectoryURL,
          context: context
        )
      default:
        let handled = try handleTusOutcome(
          outcome: outcome,
          fallbackItemId: itemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          context: context
        )
        return FileProviderMutationOutcome(
          item: handled.item,
          queuedOffline: handled.tusScheduledTransferId != nil,
          tusScheduledTransferId: handled.tusScheduledTransferId
        )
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

    if response.statusCode == 404 || response.statusCode == 410 {
      let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: sourceURL)
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: sourceURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      onParentRefreshNeeded?(parentId)
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: byteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    if response.statusCode == 412 {
      return try resolve412Conflict(
        itemId: itemId,
        parentId: parentId,
        fileName: fileName,
        ifMatch: ifMatch,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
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

  /// On HTTP `412 version_conflict` (or missing base ETag):
  /// 1. Fetch remote metadata (`GET /api/v1/drive/items/{id}`). If `404` -> hand off `edit_vs_remote_delete`.
  /// 2. Fast-path self-heal: compare `remote.content_sha256` with local SHA-256 (zero download).
  /// 3. Fallback self-heal: when `content_sha256` is absent, stream remote bytes into a temp file
  ///    and compare chunk-by-chunk; identical bytes self-heal cleanly.
  /// 4. Genuine divergence: preserve the User's local version in place and hand off a first-class
  ///    conflict envelope (with staged local + server bytes, timestamps, and server device attribution)
  ///    to `FileProviderConflictHandoffStore` instead of uploading a silent `keep_both` copy.
  private func resolve412Conflict(
    itemId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String?,
    idempotencyKey: String,
    localModifiedAt: String,
    localURL: URL,
    temporaryDirectoryURL: URL,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderMutationOutcome {
    let localByteSize = try fileSize(at: localURL)
    let localSha = try FileProviderByteComparator.sha256Hex(ofFileAt: localURL)

    // 1. Inspect current remote item metadata first.
    let remoteItem: FileProviderDriveItem?
    do {
      remoteItem = try fetchDriveItem(id: itemId, context: context)
    } catch FileProviderError.noSuchItem {
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: localURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      onParentRefreshNeeded?(parentId)
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: localByteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    // 2. Fast-path self-heal via verified server `content_sha256` (zero remote download!).
    if let remoteItem, let remoteSha = remoteItem.contentSha256, remoteSha == localSha {
      stateStore.saveWriteETags(from: [remoteItem], updatedAt: clock())
      let metadata = FileProviderItemMetadata.fromDriveItem(remoteItem, writeEnabled: true)
      return FileProviderMutationOutcome(
        item: metadata,
        conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
      )
    }

    // 3. Stream current remote bytes into a temporary file (for byte-compare fallback when
    //    `content_sha256` is absent, AND to stage the server's read-only conflict copy).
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

    if download.statusCode == 408 || download.statusCode == 429 || download.statusCode >= 500 {
      throw FileProviderError.serverUnreachable(
        "Temporary error downloading remote Drive item (\(download.statusCode))."
      )
    }

    if download.statusCode == 404 || download.statusCode == 410 {
      let written = try handOffFileConflict(
        conflictKind: .editVsRemoteDelete,
        mutationKind: .fileEdit,
        itemId: itemId,
        itemName: fileName,
        parentId: parentId,
        mimeType: remoteItem?.mimeType ?? stateStore.cachedItem(for: itemId)?.mimeType,
        localURL: localURL,
        localExpectedSha256: localSha,
        localModifiedAt: localModifiedAt,
        baseWriteETag: ifMatch,
        idempotencyKey: idempotencyKey,
        remoteItem: nil,
        remoteFileURL: nil,
        overrideServerETag: nil,
        context: context
      )
      onParentRefreshNeeded?(parentId)
      return FileProviderMutationOutcome(
        item: buildLocalFallbackMetadata(
          itemId: itemId,
          isFolder: false,
          parentId: parentId,
          name: fileName,
          writeETag: ifMatch,
          byteSize: localByteSize
        ),
        conflictResolution: .handedOffConflict(
          conflictId: written.envelope.conflictId,
          envelopePath: written.envelopeURL.path
        )
      )
    }

    var downloadedServerURL: URL?
    var downloadedWriteETag: String?
    if (200...299).contains(download.statusCode), let remoteFileURL = download.fileURL {
      downloadedServerURL = remoteFileURL
      downloadedWriteETag = FileProviderItemMetadata.normalizedStrongETag(
        download.headerValue("X-Outpost-Write-ETag")
      )

      if remoteItem?.contentSha256 == nil,
         try FileProviderByteComparator.filesHaveIdenticalContents(urlA: localURL, urlB: remoteFileURL) {
        let resolvedRemote = try remoteItem ?? fetchDriveItem(id: itemId, context: context)
        let effectiveETag = downloadedWriteETag ?? FileProviderItemMetadata.normalizedStrongETag(resolvedRemote.writeETag)
        stateStore.saveWriteETags(from: [resolvedRemote], updatedAt: clock())
        if let effectiveETag {
          stateStore.saveWriteETag(
            effectiveETag,
            for: resolvedRemote.id,
            name: resolvedRemote.name,
            parentId: resolvedRemote.parentId,
            clearParentIfNil: true,
            contentSha256: localSha,
            updatedAt: clock()
          )
        }
        let metadata = FileProviderItemMetadata.fromDriveItem(
          resolvedRemote,
          writeEnabled: true,
          overrideWriteETag: effectiveETag
        )
        return FileProviderMutationOutcome(
          item: metadata,
          conflictResolution: .matchedRemoteNoDuplicate(item: metadata)
        )
      }
    }

    // 4. Genuine divergence: stage durable conflict hand-off envelope for Sync Issues.
    let written = try handOffFileConflict(
      conflictKind: .versionConflict,
      mutationKind: .fileEdit,
      itemId: remoteItem?.id ?? itemId,
      itemName: remoteItem?.name ?? fileName,
      parentId: remoteItem?.parentId ?? parentId,
      mimeType: remoteItem?.mimeType ?? stateStore.cachedItem(for: itemId)?.mimeType,
      localURL: localURL,
      localExpectedSha256: localSha,
      localModifiedAt: localModifiedAt,
      baseWriteETag: ifMatch,
      idempotencyKey: idempotencyKey,
      remoteItem: remoteItem,
      remoteFileURL: downloadedServerURL,
      overrideServerETag: downloadedWriteETag,
      context: context
    )
    onParentRefreshNeeded?(remoteItem?.parentId ?? parentId)
    return FileProviderMutationOutcome(
      item: buildLocalFallbackMetadata(
        itemId: remoteItem?.id ?? itemId,
        isFolder: false,
        parentId: remoteItem?.parentId ?? parentId,
        name: remoteItem?.name ?? fileName,
        writeETag: ifMatch,
        byteSize: localByteSize
      ),
      conflictResolution: .handedOffConflict(
        conflictId: written.envelope.conflictId,
        envelopePath: written.envelopeURL.path
      )
    )
  }

  private func handOffFileConflict(
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    itemName: String,
    parentId: String?,
    mimeType: String?,
    localURL: URL,
    localExpectedSha256: String?,
    localModifiedAt: String,
    baseWriteETag: String?,
    idempotencyKey: String,
    remoteItem: FileProviderDriveItem?,
    remoteFileURL: URL?,
    overrideServerETag: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderWrittenConflict {
    guard let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines), !userId.isEmpty else {
      throw FileProviderError.localIOError("Cannot hand off conflict without a signed-in userId.")
    }
    let conflictId = FileProviderConflictHandoffStore.deterministicConflictId(
      from: idempotencyKey,
      suffix: "\(mutationKind.rawValue)|\(conflictKind.rawValue)"
    )
    let effectiveServerETag = overrideServerETag ?? remoteItem?.writeETag
    let resolvedMime = mimeType ?? remoteItem?.mimeType
      ?? UTType(FileProviderItemMetadata.resolveUTTypeIdentifier(isFolder: false, mimeType: nil, filename: itemName))?.preferredMIMEType

    return try conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: conflictId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        conflictKind: conflictKind,
        mutationKind: mutationKind,
        itemId: itemId,
        itemKind: .file,
        itemName: itemName,
        itemPath: remoteItem?.path,
        parentId: parentId,
        destinationId: nil,
        previousName: nil,
        mimeType: resolvedMime,
        idempotencyKey: idempotencyKey,
        createdAt: FileProviderDateParser.formatISO8601(clock()),
        localSourceURL: localURL,
        localExpectedSha256: localExpectedSha256,
        localModifiedAt: localModifiedAt,
        localDeviceName: localDeviceName(),
        localBaseWriteEtag: baseWriteETag,
        serverSourceURL: remoteFileURL,
        serverWriteEtag: effectiveServerETag,
        serverContentSha256: remoteItem?.contentSha256,
        serverByteSize: remoteItem.map(\.sizeBytes),
        serverModifiedAt: remoteItem?.modifiedAt,
        serverLastModifiedDeviceName: remoteItem?.lastModifiedDeviceName,
        serverLastModifiedSource: remoteItem?.lastModifiedSource
      )
    )
  }

  private func handOffStructuralConflict(
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    isFolder: Bool,
    itemName: String,
    parentId: String?,
    destinationId: String?,
    previousName: String?,
    baseWriteETag: String?,
    idempotencyKey: String,
    localModifiedAt: String,
    remoteItem: FileProviderDriveItem?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderWrittenConflict {
    guard let userId = context.userId?.trimmingCharacters(in: .whitespacesAndNewlines), !userId.isEmpty else {
      throw FileProviderError.localIOError("Cannot hand off conflict without a signed-in userId.")
    }
    let conflictId = FileProviderConflictHandoffStore.deterministicConflictId(
      from: idempotencyKey,
      suffix: "\(mutationKind.rawValue)|\(conflictKind.rawValue)"
    )
    return try conflictHandoffStore.writeConflict(
      FileProviderConflictWriteInput(
        conflictId: conflictId,
        instanceUrl: context.instanceUrl,
        userId: userId,
        conflictKind: conflictKind,
        mutationKind: mutationKind,
        itemId: itemId,
        itemKind: isFolder ? .folder : .file,
        itemName: itemName,
        itemPath: remoteItem?.path,
        parentId: parentId,
        destinationId: destinationId,
        previousName: previousName,
        mimeType: isFolder ? nil : remoteItem?.mimeType,
        idempotencyKey: idempotencyKey,
        createdAt: FileProviderDateParser.formatISO8601(clock()),
        localSourceURL: nil,
        localExpectedSha256: nil,
        localModifiedAt: localModifiedAt,
        localDeviceName: localDeviceName(),
        localBaseWriteEtag: isFolder ? nil : baseWriteETag,
        serverSourceURL: nil,
        serverWriteEtag: remoteItem?.isFolder == true ? nil : remoteItem?.writeETag,
        serverContentSha256: remoteItem?.contentSha256,
        serverByteSize: remoteItem.map(\.sizeBytes),
        serverModifiedAt: remoteItem?.modifiedAt,
        serverLastModifiedDeviceName: remoteItem?.lastModifiedDeviceName,
        serverLastModifiedSource: remoteItem?.lastModifiedSource
      )
    )
  }

  private func handleTusOutcome(
    outcome: FileProviderTusUploadOutcome,
    fallbackItemId: String?,
    parentId: String?,
    fileName: String,
    byteSize: Int64,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (item: FileProviderItemMetadata, tusScheduledTransferId: String?) {
    switch outcome {
    case .completed(let itemId, let etag):
      if let etag {
        stateStore.saveWriteETag(
          etag,
          for: itemId,
          name: fileName,
          parentId: parentId,
          clearParentIfNil: true,
          updatedAt: clock()
        )
      }
      if let fetched = try? fetchDriveItem(id: itemId, context: context) {
        stateStore.saveWriteETags(from: [fetched], updatedAt: clock())
        return (FileProviderItemMetadata.fromDriveItem(fetched, writeEnabled: true, overrideWriteETag: etag), nil)
      }
      return (
        FileProviderItemMetadata.fromDriveItem(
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
        ),
        nil
      )
    case .scheduled(let transferId):
      onParentRefreshNeeded?(parentId)
      return (
        FileProviderItemMetadata.pendingUploadPlaceholder(
          saveId: transferId,
          itemId: fallbackItemId,
          parentId: parentId,
          fileName: fileName,
          byteSize: byteSize,
          modifiedAt: clock(),
          writeETag: nil,
          writeEnabled: true
        ),
        transferId
      )
    case .conflict(let currentETag):
      throw FileProviderError.versionConflict(currentETag: currentETag)
    case .unauthenticated:
      try? clearState()
      throw FileProviderError.notAuthenticated
    case .offline(let message):
      throw FileProviderError.serverUnreachable(message)
    }
  }

  private func performRename(
    itemId: String,
    isFolder: Bool,
    newName: String,
    previousName: String,
    parentId: String?,
    expectedWriteETag: String?,
    sendPreconditions: Bool,
    idempotencyKey: String,
    localModifiedAt: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (
    item: FileProviderDriveItem?,
    stillRunningJobId: String?,
    conflictResolution: FileProviderConflictResolution?
  ) {
    let body = try JSONSerialization.data(withJSONObject: ["name": newName], options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if sendPreconditions {
      extraHeaders["Idempotency-Key"] = idempotencyKey
      if !isFolder, let etag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag) {
        extraHeaders["If-Match"] = etag
      }
    }

    let response = try sendAuthenticated(
      context: context,
      method: "PATCH",
      apiPath: "/api/v1/drive/items/\(percentEncodePathSegment(itemId))",
      extraHeaders: extraHeaders,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let outcome = try pollJob(jobId: jobId, context: context)
        switch outcome {
        case .succeeded:
          let refreshed = try fetchDriveItem(id: itemId, context: context)
          return (refreshed, nil, nil)
        case .stillRunning:
          onParentRefreshNeeded?(nil)
          return (nil, jobId, nil)
        }
      } catch FileProviderError.jobFailed(let message) {
        let lower = message.lowercased()
        if lower.contains("source item changed") || lower.contains("version_conflict") || lower.contains("precondition") {
          let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          let written = try handOffStructuralConflict(
            conflictKind: .versionConflict,
            mutationKind: .itemRename,
            itemId: itemId,
            isFolder: isFolder,
            itemName: newName,
            parentId: remoteItem?.parentId ?? parentId,
            destinationId: nil,
            previousName: previousName,
            baseWriteETag: expectedWriteETag,
            idempotencyKey: idempotencyKey,
            localModifiedAt: localModifiedAt,
            remoteItem: remoteItem,
            context: context
          )
          onParentRefreshNeeded?(remoteItem?.parentId ?? parentId)
          return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
        }
        if lower.contains("destination changed") || lower.contains("already exists") || lower.contains("name taken") || lower.contains("name_conflict") {
          let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          let written = try handOffStructuralConflict(
            conflictKind: .nameCollision,
            mutationKind: .itemRename,
            itemId: itemId,
            isFolder: isFolder,
            itemName: newName,
            parentId: remoteItem?.parentId ?? parentId,
            destinationId: nil,
            previousName: previousName,
            baseWriteETag: expectedWriteETag,
            idempotencyKey: idempotencyKey,
            localModifiedAt: localModifiedAt,
            remoteItem: remoteItem,
            context: context
          )
          onParentRefreshNeeded?(remoteItem?.parentId ?? parentId)
          return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
      let written = try handOffStructuralConflict(
        conflictKind: .versionConflict,
        mutationKind: .itemRename,
        itemId: itemId,
        isFolder: isFolder,
        itemName: newName,
        parentId: remoteItem?.parentId ?? parentId,
        destinationId: nil,
        previousName: previousName,
        baseWriteETag: expectedWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
        remoteItem: remoteItem,
        context: context
      )
      onParentRefreshNeeded?(remoteItem?.parentId ?? parentId)
      return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }
    let item = try JSONDecoder().decode(FileProviderDriveItem.self, from: response.body)
    return (item, nil, nil)
  }

  private func performMove(
    itemId: String,
    isFolder: Bool,
    itemName: String,
    sourceParentId: String?,
    destinationId: String?,
    expectedWriteETag: String?,
    sendPreconditions: Bool,
    idempotencyKey: String,
    localModifiedAt: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> (
    item: FileProviderDriveItem?,
    stillRunningJobId: String?,
    conflictResolution: FileProviderConflictResolution?
  ) {
    var payload: [String: Any] = [
      "item_ids": [itemId],
      "operation": "move",
    ]
    if let destinationId {
      payload["destination_id"] = destinationId
    }
    if sendPreconditions, !isFolder, let etag = FileProviderItemMetadata.normalizedStrongETag(expectedWriteETag) {
      payload["expected_write_etag"] = [itemId: etag]
    }
    let body = try JSONSerialization.data(withJSONObject: payload, options: [.sortedKeys])
    var extraHeaders: [String: String] = ["Content-Type": "application/json"]
    if sendPreconditions {
      extraHeaders["Idempotency-Key"] = idempotencyKey
    }

    let response = try sendAuthenticated(
      context: context,
      method: "POST",
      apiPath: "/api/v1/drive/items/transfer",
      extraHeaders: extraHeaders,
      body: body
    )

    if response.statusCode == 202 {
      let jobId = try parseAcceptedJobId(response)
      do {
        let outcome = try pollJob(jobId: jobId, context: context)
        switch outcome {
        case .succeeded:
          let refreshed = try fetchDriveItem(id: itemId, context: context)
          return (refreshed, nil, nil)
        case .stillRunning:
          onParentRefreshNeeded?(destinationId)
          return (nil, jobId, nil)
        }
      } catch FileProviderError.jobFailed(let message) {
        let lower = message.lowercased()
        if lower.contains("source item changed") || lower.contains("version_conflict") || lower.contains("precondition") {
          let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          let written = try handOffStructuralConflict(
            conflictKind: .moveConflict,
            mutationKind: .itemMove,
            itemId: itemId,
            isFolder: isFolder,
            itemName: itemName,
            parentId: remoteItem?.parentId ?? sourceParentId,
            destinationId: destinationId,
            previousName: nil,
            baseWriteETag: expectedWriteETag,
            idempotencyKey: idempotencyKey,
            localModifiedAt: localModifiedAt,
            remoteItem: remoteItem,
            context: context
          )
          onParentRefreshNeeded?(destinationId ?? sourceParentId)
          return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
        }
        if lower.contains("destination changed") || lower.contains("already exists") || lower.contains("name taken") || lower.contains("name_conflict") {
          let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
          let written = try handOffStructuralConflict(
            conflictKind: .nameCollision,
            mutationKind: .itemMove,
            itemId: itemId,
            isFolder: isFolder,
            itemName: itemName,
            parentId: remoteItem?.parentId ?? sourceParentId,
            destinationId: destinationId,
            previousName: nil,
            baseWriteETag: expectedWriteETag,
            idempotencyKey: idempotencyKey,
            localModifiedAt: localModifiedAt,
            remoteItem: remoteItem,
            context: context
          )
          onParentRefreshNeeded?(destinationId ?? sourceParentId)
          return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
        }
        throw FileProviderError.jobFailed(message)
      }
    }

    if response.statusCode == 412 {
      let remoteItem = try fetchDriveItemAllowingNotFound(id: itemId, context: context)
      let written = try handOffStructuralConflict(
        conflictKind: .moveConflict,
        mutationKind: .itemMove,
        itemId: itemId,
        isFolder: isFolder,
        itemName: itemName,
        parentId: remoteItem?.parentId ?? sourceParentId,
        destinationId: destinationId,
        previousName: nil,
        baseWriteETag: expectedWriteETag,
        idempotencyKey: idempotencyKey,
        localModifiedAt: localModifiedAt,
        remoteItem: remoteItem,
        context: context
      )
      onParentRefreshNeeded?(destinationId ?? sourceParentId)
      return (nil, nil, .handedOffConflict(conflictId: written.envelope.conflictId, envelopePath: written.envelopeURL.path))
    }

    guard (200...299).contains(response.statusCode) else {
      throw mapHttpError(response, itemId: itemId)
    }
    let result = try JSONDecoder().decode(DriveTransferResultDTO.self, from: response.body)
    return (result.items.first, nil, nil)
  }

  private func fetchDriveItemAllowingNotFound(
    id: String,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem? {
    do {
      return try fetchDriveItem(id: id, context: context)
    } catch FileProviderError.noSuchItem {
      return nil
    }
  }

  private func findRemoteItemByName(
    parentId: String?,
    name: String,
    existingNameHint: String?,
    context: FileProviderAuthHelper.AuthenticatedContext
  ) throws -> FileProviderDriveItem? {
    let exactTargets = Set([existingNameHint, name].compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
    let foldedTargets = Set(exactTargets.map { $0.lowercased() })
    var cursor: String?
    var foldedMatch: FileProviderDriveItem?

    for _ in 0..<10 {
      var queryItems = [
        URLQueryItem(name: "limit", value: String(FileProviderConstants.defaultPageLimit)),
        URLQueryItem(name: "show_hidden", value: "true"),
      ]
      if let parentId, !parentId.isEmpty {
        queryItems.append(URLQueryItem(name: "parent_id", value: parentId))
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
      if response.statusCode == 408 || response.statusCode == 429 || response.statusCode >= 500 {
        throw FileProviderError.serverUnreachable(
          "Temporary error listing Drive folder (\(response.statusCode))."
        )
      }
      guard (200...299).contains(response.statusCode),
            let listing = try? JSONDecoder().decode(DriveListingResponseDTO.self, from: response.body) else {
        break
      }

      for item in listing.items {
        if exactTargets.contains(item.name) {
          return item
        }
        if foldedMatch == nil && foldedTargets.contains(item.name.lowercased()) {
          foldedMatch = item
        }
      }
      if !listing.hasMore || (listing.nextCursor?.isEmpty != false) {
        break
      }
      cursor = listing.nextCursor
    }

    return foldedMatch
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
    stateStore.saveWriteETags(from: [item], updatedAt: clock())
    if let effectiveETag {
      stateStore.saveWriteETag(
        effectiveETag,
        for: item.id,
        name: item.name,
        parentId: item.parentId,
        clearParentIfNil: true,
        contentSha256: item.contentSha256,
        updatedAt: clock()
      )
    }
    return FileProviderItemMetadata.fromDriveItem(
      item,
      writeEnabled: writeEnabled,
      overrideWriteETag: effectiveETag
    )
  }

  private func buildLocalFallbackMetadata(
    itemId: String,
    isFolder: Bool,
    parentId: String?,
    name: String,
    writeETag: String?,
    byteSize: Int64 = 0
  ) -> FileProviderItemMetadata {
    if isFolder {
      return FileProviderItemMetadata.fromDriveItem(
        FileProviderDriveItem(
          id: itemId,
          parentId: parentId,
          name: name,
          kind: "folder",
          sizeBytes: 0,
          modifiedAt: FileProviderDateParser.formatISO8601(clock())
        ),
        writeEnabled: true
      )
    }
    return FileProviderItemMetadata.fromDriveItem(
      FileProviderDriveItem(
        id: itemId,
        parentId: parentId,
        name: name,
        kind: "file",
        sizeBytes: byteSize,
        modifiedAt: FileProviderDateParser.formatISO8601(clock()),
        writeETag: writeETag
      ),
      writeEnabled: true,
      overrideWriteETag: writeETag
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
      try? clearState()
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
      try? clearState()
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
      try? clearState()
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
      try? clearState()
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

  private static func isPendingLocalId(_ id: String) -> Bool {
    id.hasPrefix(FileProviderConstants.pendingItemPrefix)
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

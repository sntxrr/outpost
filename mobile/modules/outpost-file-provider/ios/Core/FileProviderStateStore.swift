import CryptoKit
import Foundation

public struct WriteETagRecord: Codable, Equatable, Sendable {
  public let writeETag: String
  public let name: String?
  public let parentId: String?
  public let updatedAt: String

  public init(writeETag: String, name: String? = nil, parentId: String? = nil, updatedAt: String) {
    self.writeETag = writeETag
    self.name = name
    self.parentId = parentId
    self.updatedAt = updatedAt
  }
}

public struct CachedDriveItemRecord: Codable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let parentId: String?
  public let isFolder: Bool
  public let writeETag: String?
  public let contentSha256: String?
  public let mimeType: String?
  public let path: String?
  public let updatedAt: String

  public init(
    id: String,
    name: String,
    parentId: String? = nil,
    isFolder: Bool,
    writeETag: String? = nil,
    contentSha256: String? = nil,
    mimeType: String? = nil,
    path: String? = nil,
    updatedAt: String
  ) {
    self.id = id
    self.name = name
    self.parentId = parentId
    self.isFolder = isFolder
    self.writeETag = isFolder ? nil : FileProviderItemMetadata.normalizedStrongETag(writeETag)
    let cleanSha = contentSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.contentSha256 = (cleanSha?.isEmpty == false) ? cleanSha : nil
    self.mimeType = mimeType
    self.path = path
    self.updatedAt = updatedAt
  }
}

public enum PendingDriveMutationKind: String, Codable, Equatable, Sendable {
  case fileCreate = "file_create"
  case fileEdit = "file_edit"
  case folderCreate = "folder_create"
  case itemRename = "item_rename"
  case itemMove = "item_move"
  case itemTrash = "item_trash"

  public var conflictMutationKind: FileProviderConflictMutationKind {
    switch self {
    case .fileCreate: return .fileCreate
    case .fileEdit: return .fileEdit
    case .folderCreate: return .folderCreate
    case .itemRename: return .itemRename
    case .itemMove: return .itemMove
    case .itemTrash: return .itemTrash
    }
  }
}

public struct PendingDriveMutation: Codable, Equatable, Sendable {
  public let id: String
  public let sequence: Int64
  public let kind: PendingDriveMutationKind
  public let itemId: String
  public let isFolder: Bool
  public let parentId: String?
  public let destinationId: String?
  public let name: String
  public let previousName: String?
  public let mimeType: String?
  public let baseWriteETag: String?
  public let baseContentSha256: String?
  public let byteSize: Int64?
  public let contentSha256: String?
  public let idempotencyKey: String
  public let instanceUrl: String
  public let userId: String?
  public let createdAt: String
  public let pendingJobId: String?
  public let pendingTransferId: String?
  public let heldForActiveShareLinks: Bool
  public let observedActiveShareCount: Int
  public let confirmedActiveShareCount: Int
  public let dependsOnIds: [String]

  public init(
    id: String,
    sequence: Int64,
    kind: PendingDriveMutationKind,
    itemId: String,
    isFolder: Bool,
    parentId: String? = nil,
    destinationId: String? = nil,
    name: String,
    previousName: String? = nil,
    mimeType: String? = nil,
    baseWriteETag: String? = nil,
    baseContentSha256: String? = nil,
    byteSize: Int64? = nil,
    contentSha256: String? = nil,
    idempotencyKey: String,
    instanceUrl: String,
    userId: String?,
    createdAt: String,
    pendingJobId: String? = nil,
    pendingTransferId: String? = nil,
    heldForActiveShareLinks: Bool = false,
    observedActiveShareCount: Int = 0,
    confirmedActiveShareCount: Int = 0,
    dependsOnIds: [String] = []
  ) {
    self.id = id
    self.sequence = sequence
    self.kind = kind
    self.itemId = itemId
    self.isFolder = isFolder
    self.parentId = parentId
    self.destinationId = destinationId
    self.name = name
    self.previousName = previousName
    self.mimeType = mimeType
    self.baseWriteETag = isFolder ? nil : FileProviderItemMetadata.normalizedStrongETag(baseWriteETag)
    let cleanBaseSha = baseContentSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.baseContentSha256 = (cleanBaseSha?.isEmpty == false) ? cleanBaseSha : nil
    self.byteSize = byteSize
    let cleanSha = contentSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.contentSha256 = (cleanSha?.isEmpty == false) ? cleanSha : nil
    self.idempotencyKey = idempotencyKey
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.createdAt = createdAt
    self.pendingJobId = pendingJobId
    self.pendingTransferId = pendingTransferId
    self.heldForActiveShareLinks = heldForActiveShareLinks
    self.observedActiveShareCount = observedActiveShareCount
    self.confirmedActiveShareCount = confirmedActiveShareCount
    self.dependsOnIds = dependsOnIds
  }

  public func withPendingJobId(_ jobId: String?) -> PendingDriveMutation {
    PendingDriveMutation(
      id: id,
      sequence: sequence,
      kind: kind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: destinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: createdAt,
      pendingJobId: jobId,
      pendingTransferId: pendingTransferId,
      heldForActiveShareLinks: heldForActiveShareLinks,
      observedActiveShareCount: observedActiveShareCount,
      confirmedActiveShareCount: confirmedActiveShareCount,
      dependsOnIds: dependsOnIds
    )
  }

  public func withPendingTransferId(_ transferId: String?) -> PendingDriveMutation {
    PendingDriveMutation(
      id: id,
      sequence: sequence,
      kind: kind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: destinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: createdAt,
      pendingJobId: pendingJobId,
      pendingTransferId: transferId,
      heldForActiveShareLinks: heldForActiveShareLinks,
      observedActiveShareCount: observedActiveShareCount,
      confirmedActiveShareCount: confirmedActiveShareCount,
      dependsOnIds: dependsOnIds
    )
  }

  public func withActiveShareLinkHold(observedActiveShareCount: Int) -> PendingDriveMutation {
    PendingDriveMutation(
      id: id,
      sequence: sequence,
      kind: kind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: destinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: createdAt,
      pendingJobId: nil,
      pendingTransferId: pendingTransferId,
      heldForActiveShareLinks: true,
      observedActiveShareCount: max(0, observedActiveShareCount),
      confirmedActiveShareCount: confirmedActiveShareCount,
      dependsOnIds: dependsOnIds
    )
  }

  public func withConfirmedActiveShareCount(_ count: Int, newIdempotencyKey: String? = nil) -> PendingDriveMutation {
    PendingDriveMutation(
      id: id,
      sequence: sequence,
      kind: kind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: destinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: newIdempotencyKey ?? idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: createdAt,
      pendingJobId: pendingJobId,
      pendingTransferId: pendingTransferId,
      heldForActiveShareLinks: false,
      observedActiveShareCount: observedActiveShareCount,
      confirmedActiveShareCount: max(confirmedActiveShareCount, count),
      dependsOnIds: dependsOnIds
    )
  }

  public func withChainedUpdates(
    itemId: String,
    parentId: String?,
    destinationId: String?,
    name: String,
    previousName: String?,
    baseWriteETag: String?,
    baseContentSha256: String?,
    dependsOnIds: [String]
  ) -> PendingDriveMutation {
    PendingDriveMutation(
      id: id,
      sequence: sequence,
      kind: kind,
      itemId: itemId,
      isFolder: isFolder,
      parentId: parentId,
      destinationId: destinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: createdAt,
      pendingJobId: pendingJobId,
      pendingTransferId: pendingTransferId,
      heldForActiveShareLinks: heldForActiveShareLinks,
      observedActiveShareCount: observedActiveShareCount,
      confirmedActiveShareCount: confirmedActiveShareCount,
      dependsOnIds: dependsOnIds
    )
  }
}

public struct PendingFileSave: Codable, Equatable, Sendable {
  public let id: String
  /// Nil when queued from an offline `createItem` (new file); non-nil for offline `modifyItem` (edit in place).
  public let itemId: String?
  public let parentId: String?
  public let fileName: String
  public let baseWriteETag: String?
  public let byteSize: Int64
  public let sha256Hex: String
  public let idempotencyKey: String
  public let instanceUrl: String
  public let userId: String?
  public let createdAt: String

  public init(
    id: String,
    itemId: String?,
    parentId: String?,
    fileName: String,
    baseWriteETag: String?,
    byteSize: Int64,
    sha256Hex: String,
    idempotencyKey: String,
    instanceUrl: String,
    userId: String?,
    createdAt: String
  ) {
    self.id = id
    self.itemId = itemId
    self.parentId = parentId
    self.fileName = fileName
    self.baseWriteETag = baseWriteETag
    self.byteSize = byteSize
    self.sha256Hex = sha256Hex
    self.idempotencyKey = idempotencyKey
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.createdAt = createdAt
  }
}

/// Streaming byte comparison & SHA-256 hashing (64 KiB fixed chunk buffer) so conflict
/// checks on arbitrarily large files never exceed the iOS File Provider Jetsam memory budget.
public enum FileProviderByteComparator {
  public static let chunkSize = 64 * 1024

  public static func sha256Hex(ofFileAt url: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var hasher = SHA256()
    while true {
      let chunk = try handle.read(upToCount: chunkSize) ?? Data()
      if chunk.isEmpty {
        break
      }
      hasher.update(data: chunk)
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  public static func filesHaveIdenticalContents(urlA: URL, urlB: URL) throws -> Bool {
    let fm = FileManager.default
    let sizeA = (try fm.attributesOfItem(atPath: urlA.path)[.size] as? NSNumber)?.int64Value ?? -1
    let sizeB = (try fm.attributesOfItem(atPath: urlB.path)[.size] as? NSNumber)?.int64Value ?? -2
    guard sizeA == sizeB else {
      return false
    }
    let handleA = try FileHandle(forReadingFrom: urlA)
    defer { try? handleA.close() }
    let handleB = try FileHandle(forReadingFrom: urlB)
    defer { try? handleB.close() }

    while true {
      let chunkA = try handleA.read(upToCount: chunkSize) ?? Data()
      let chunkB = try handleB.read(upToCount: chunkSize) ?? Data()
      if chunkA != chunkB {
        return false
      }
      if chunkA.isEmpty {
        return true
      }
    }
  }
}

private struct QueueMetaRecord: Codable {
  var nextSequence: Int64
}

/// Pure-file, backup-excluded App Group state store for `OutpostFileProvider` (ADR-0036).
/// Stores:
/// - `write-etags.json`: strong write validators captured from Drive downloads & listings
/// - `item-cache.json`: lightweight file/folder metadata cache for offline structural mutations
/// - `local-id-map.json`: temp offline `pending:` ID -> resolved server ID mappings
/// - `pending-saves/`: durable unified offline mutation queue records and staged file bytes
/// Zero SQLite access; wiped cleanly on sign-out / revocation / domain removal.
public final class FileProviderStateStore: @unchecked Sendable {
  public static let directoryName = "outpost-file-provider"
  public static let writeETagsFilename = "write-etags.json"
  public static let itemCacheFilename = "item-cache.json"
  public static let localIdMapFilename = "local-id-map.json"
  public static let queueMetaFilename = "queue-meta.json"
  public static let pendingSavesDirectoryName = "pending-saves"

  public let rootDirectoryURL: URL
  public var writeETagsFileURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.writeETagsFilename, isDirectory: false)
  }
  public var itemCacheFileURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.itemCacheFilename, isDirectory: false)
  }
  public var localIdMapFileURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.localIdMapFilename, isDirectory: false)
  }
  public var queueMetaFileURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.queueMetaFilename, isDirectory: false)
  }
  public var pendingSavesDirectoryURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.pendingSavesDirectoryName, isDirectory: true)
  }

  private let lock = NSLock()
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(rootDirectoryURL: URL) {
    self.rootDirectoryURL = rootDirectoryURL
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    self.decoder = JSONDecoder()
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    fileManager: FileManager = .default
  ) -> FileProviderStateStore {
    let rawGroup = (bundle.object(forInfoDictionaryKey: "OutpostAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let base: URL
    if let rawGroup, !rawGroup.isEmpty,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: rawGroup) {
      base = groupURL
    } else {
      base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        ?? fileManager.temporaryDirectory
    }
    return FileProviderStateStore(
      rootDirectoryURL: base.appendingPathComponent(Self.directoryName, isDirectory: true)
    )
  }

  // MARK: - Write ETag & Item Metadata Cache

  public func writeETagRecord(for itemId: String) -> WriteETagRecord? {
    lock.lock()
    defer { lock.unlock() }
    let resolvedId = resolveServerIdLocked(itemId)
    return readETagMapLocked()[resolvedId] ?? readETagMapLocked()[itemId]
  }

  public func writeETag(for itemId: String) -> String? {
    writeETagRecord(for: itemId)?.writeETag
  }

  public func cachedItem(for itemId: String) -> CachedDriveItemRecord? {
    lock.lock()
    defer { lock.unlock() }
    let map = readItemCacheLocked()
    let resolvedId = resolveServerIdLocked(itemId)
    return map[resolvedId] ?? map[itemId]
  }

  public func saveCachedItem(_ record: CachedDriveItemRecord) {
    lock.lock()
    defer { lock.unlock() }
    var itemMap = readItemCacheLocked()
    itemMap[record.id] = record
    try? writeItemCacheLocked(itemMap)

    if !record.isFolder, let etag = record.writeETag {
      var etagMap = readETagMapLocked()
      etagMap[record.id] = WriteETagRecord(
        writeETag: etag,
        name: record.name,
        parentId: record.parentId,
        updatedAt: record.updatedAt
      )
      try? writeETagMapLocked(etagMap)
    }
  }

  public func saveWriteETag(
    _ writeETag: String,
    for itemId: String,
    name: String? = nil,
    parentId: String? = nil,
    clearParentIfNil: Bool = false,
    contentSha256: String? = nil,
    updatedAt: Date = Date()
  ) {
    guard let normalized = FileProviderItemMetadata.normalizedStrongETag(writeETag) else {
      return
    }
    lock.lock()
    defer { lock.unlock() }
    let ts = FileProviderDateParser.formatISO8601(updatedAt)
    var map = readETagMapLocked()
    let existing = map[itemId]
    let effectiveName = name ?? existing?.name
    let effectiveParent = clearParentIfNil ? parentId : (parentId ?? existing?.parentId)
    map[itemId] = WriteETagRecord(
      writeETag: normalized,
      name: effectiveName,
      parentId: effectiveParent,
      updatedAt: ts
    )
    try? writeETagMapLocked(map)

    var itemMap = readItemCacheLocked()
    let existingItem = itemMap[itemId]
    itemMap[itemId] = CachedDriveItemRecord(
      id: itemId,
      name: effectiveName ?? existingItem?.name ?? itemId,
      parentId: clearParentIfNil ? parentId : (effectiveParent ?? existingItem?.parentId),
      isFolder: existingItem?.isFolder ?? false,
      writeETag: normalized,
      contentSha256: contentSha256 ?? existingItem?.contentSha256,
      mimeType: existingItem?.mimeType,
      path: existingItem?.path,
      updatedAt: ts
    )
    try? writeItemCacheLocked(itemMap)
  }

  public func saveWriteETags(from items: [FileProviderDriveItem], updatedAt: Date = Date()) {
    guard !items.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    let ts = FileProviderDateParser.formatISO8601(updatedAt)
    var etagMap = readETagMapLocked()
    var itemMap = readItemCacheLocked()
    var etagChanged = false

    for item in items {
      let normalizedEtag = item.isFolder ? nil : FileProviderItemMetadata.normalizedStrongETag(item.writeETag)
      itemMap[item.id] = CachedDriveItemRecord(
        id: item.id,
        name: item.name,
        parentId: item.parentId,
        isFolder: item.isFolder,
        writeETag: normalizedEtag,
        contentSha256: item.contentSha256,
        mimeType: item.mimeType,
        path: item.path,
        updatedAt: ts
      )
      if let normalizedEtag {
        etagMap[item.id] = WriteETagRecord(
          writeETag: normalizedEtag,
          name: item.name,
          parentId: item.parentId,
          updatedAt: ts
        )
        etagChanged = true
      }
    }

    try? writeItemCacheLocked(itemMap)
    if etagChanged {
      try? writeETagMapLocked(etagMap)
    }
  }

  public func removeWriteETag(for itemId: String) {
    lock.lock()
    defer { lock.unlock() }
    var map = readETagMapLocked()
    if map.removeValue(forKey: itemId) != nil {
      try? writeETagMapLocked(map)
    }
    var itemMap = readItemCacheLocked()
    if itemMap.removeValue(forKey: itemId) != nil {
      try? writeItemCacheLocked(itemMap)
    }
  }

  // MARK: - Temp Local-ID -> Server-ID Mapping

  public func resolveServerId(for itemId: String) -> String {
    lock.lock()
    defer { lock.unlock() }
    return resolveServerIdLocked(itemId)
  }

  public func mappedServerId(for localItemId: String) -> String? {
    lock.lock()
    defer { lock.unlock() }
    return readLocalIdMapLocked()[localItemId]
  }

  public func recordServerIdMapping(localItemId: String, serverItemId: String) throws {
    guard localItemId != serverItemId else { return }
    lock.lock()
    defer { lock.unlock() }
    var map = readLocalIdMapLocked()
    map[localItemId] = serverItemId
    try writeLocalIdMapLocked(map)
  }

  // MARK: - Unified Durable Offline Mutation Queue

  public func pendingSaveMetadataURL(id: String) -> URL {
    pendingSavesDirectoryURL.appendingPathComponent("\(id).json", isDirectory: false)
  }

  public func pendingSavePayloadURL(id: String) -> URL {
    pendingSavesDirectoryURL.appendingPathComponent("\(id).bin", isDirectory: false)
  }

  public func enqueuePendingMutation(
    mutationId: String,
    kind: PendingDriveMutationKind,
    itemId: String,
    isFolder: Bool,
    parentId: String?,
    destinationId: String?,
    name: String,
    previousName: String?,
    mimeType: String?,
    baseWriteETag: String?,
    baseContentSha256: String? = nil,
    sourceFileURL: URL?,
    idempotencyKey: String,
    instanceUrl: String,
    userId: String?,
    dependsOnIds: [String] = [],
    now: Date = Date()
  ) throws -> PendingDriveMutation {
    lock.lock()
    defer { lock.unlock() }

    try ensureDirectoryLocked(rootDirectoryURL)
    try ensureDirectoryLocked(pendingSavesDirectoryURL)

    let existingMutations = listPendingMutationsLocked()
    let resolvedItemId = resolveServerIdLocked(itemId)
    let resolvedParentId = parentId.map(resolveServerIdLocked)
    let resolvedDestinationId = destinationId.map(resolveServerIdLocked)
    let ts = FileProviderDateParser.formatISO8601(now)

    // Always allocate a distinct mutation ID & staged payload file for every offline
    // mutation (never overwriting an in-flight upload's `.bin` or reusing its ID while
    // replay may be reading/deleting it). Causal `dependsOnIds` + `write_etag` chaining
    // ensure consecutive edits replay strictly in order without losing newer bytes.
    var autoDeps = dependsOnIds
    for existing in existingMutations {
      if existing.itemId == resolvedItemId {
        autoDeps.append(existing.id)
      }
      if let p = resolvedParentId, existing.itemId == p {
        autoDeps.append(existing.id)
      }
      if let d = resolvedDestinationId, existing.itemId == d {
        autoDeps.append(existing.id)
      }
      // Trashing a folder must wait for any queued moves OUT of that folder and any
      // queued mutations targeting items inside that folder.
      if kind == .itemTrash && isFolder {
        if existing.parentId == resolvedItemId || existing.destinationId == resolvedItemId {
          autoDeps.append(existing.id)
        }
      }
    }
    let uniqueDeps = Self.mergeUnique([], autoDeps).filter { $0 != mutationId }

    var byteSize: Int64?
    var contentSha256: String?
    if let sourceFileURL {
      let staged = try stagePendingPayloadLocked(from: sourceFileURL, mutationId: mutationId)
      byteSize = staged.byteSize
      contentSha256 = staged.sha256Hex
    }

    let sequence = try allocateNextSequenceLocked(existing: existingMutations)
    let record = PendingDriveMutation(
      id: mutationId,
      sequence: sequence,
      kind: kind,
      itemId: resolvedItemId,
      isFolder: isFolder,
      parentId: resolvedParentId,
      destinationId: resolvedDestinationId,
      name: name,
      previousName: previousName,
      mimeType: mimeType,
      baseWriteETag: isFolder ? nil : baseWriteETag,
      baseContentSha256: baseContentSha256,
      byteSize: byteSize,
      contentSha256: contentSha256,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: ts,
      pendingJobId: nil,
      heldForActiveShareLinks: false,
      observedActiveShareCount: 0,
      confirmedActiveShareCount: 0,
      dependsOnIds: uniqueDeps
    )

    try writePendingMutationLocked(record)

    // Keep lightweight cached metadata updated so subsequent offline mutations
    // (e.g. creating a child inside an offline folder, or renaming then moving) see
    // the latest local state.
    var itemMap = readItemCacheLocked()
    let prevCached = itemMap[resolvedItemId]
    switch kind {
    case .folderCreate, .fileCreate:
      itemMap[resolvedItemId] = CachedDriveItemRecord(
        id: resolvedItemId,
        name: name,
        parentId: resolvedParentId,
        isFolder: isFolder,
        writeETag: nil,
        contentSha256: contentSha256,
        mimeType: mimeType,
        path: nil,
        updatedAt: ts
      )
      try? writeItemCacheLocked(itemMap)
    case .itemRename:
      itemMap[resolvedItemId] = CachedDriveItemRecord(
        id: resolvedItemId,
        name: name,
        parentId: resolvedParentId ?? prevCached?.parentId,
        isFolder: isFolder,
        writeETag: prevCached?.writeETag ?? baseWriteETag,
        contentSha256: prevCached?.contentSha256 ?? baseContentSha256,
        mimeType: mimeType ?? prevCached?.mimeType,
        path: prevCached?.path,
        updatedAt: ts
      )
      try? writeItemCacheLocked(itemMap)
    case .itemMove:
      itemMap[resolvedItemId] = CachedDriveItemRecord(
        id: resolvedItemId,
        name: name.isEmpty ? (prevCached?.name ?? resolvedItemId) : name,
        parentId: resolvedDestinationId,
        isFolder: isFolder,
        writeETag: prevCached?.writeETag ?? baseWriteETag,
        contentSha256: prevCached?.contentSha256 ?? baseContentSha256,
        mimeType: mimeType ?? prevCached?.mimeType,
        path: prevCached?.path,
        updatedAt: ts
      )
      try? writeItemCacheLocked(itemMap)
    case .fileEdit:
      itemMap[resolvedItemId] = CachedDriveItemRecord(
        id: resolvedItemId,
        name: name,
        parentId: resolvedParentId ?? prevCached?.parentId,
        isFolder: false,
        writeETag: prevCached?.writeETag ?? baseWriteETag,
        contentSha256: contentSha256 ?? prevCached?.contentSha256,
        mimeType: mimeType ?? prevCached?.mimeType,
        path: prevCached?.path,
        updatedAt: ts
      )
      try? writeItemCacheLocked(itemMap)
    case .itemTrash:
      break
    }

    return record
  }

  public func listPendingMutations() -> [PendingDriveMutation] {
    lock.lock()
    defer { lock.unlock() }
    return listPendingMutationsLocked()
  }

  public func pendingMutation(id: String) -> PendingDriveMutation? {
    lock.lock()
    defer { lock.unlock() }
    return readPendingMutationLocked(id: id)
  }

  @discardableResult
  public func updatePendingMutation(
    id: String,
    transform: (PendingDriveMutation) -> PendingDriveMutation
  ) throws -> PendingDriveMutation? {
    lock.lock()
    defer { lock.unlock() }
    guard let current = readPendingMutationLocked(id: id) else {
      return nil
    }
    let updated = transform(current)
    try writePendingMutationLocked(updated)
    return updated
  }

  public func hasPendingMutations(for itemId: String) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    let resolved = resolveServerIdLocked(itemId)
    return listPendingMutationsLocked().contains { $0.itemId == resolved || $0.itemId == itemId }
  }

  public func listPendingCreates(inParent parentId: String?) -> [PendingDriveMutation] {
    lock.lock()
    defer { lock.unlock() }
    let resolvedParent = parentId.map(resolveServerIdLocked)
    let all = listPendingMutationsLocked()
    let trashedIds = Set(all.filter { $0.kind == .itemTrash }.map(\.itemId))
    return all.filter { mut in
      guard (mut.kind == .folderCreate || mut.kind == .fileCreate), !trashedIds.contains(mut.itemId) else {
        return false
      }
      let effectiveParent = cachedItemLocked(for: mut.itemId)?.parentId ?? mut.parentId
      return effectiveParent == resolvedParent
    }
  }

  public func listDependentMutations(of localItemId: String) -> [PendingDriveMutation] {
    lock.lock()
    defer { lock.unlock() }
    let all = listPendingMutationsLocked()
    var ownedIds: Set<String> = [localItemId]
    var visitedMutIds: Set<String> = []
    var result: [PendingDriveMutation] = []
    var changed = true
    while changed {
      changed = false
      for mut in all where !visitedMutIds.contains(mut.id) {
        let matchesItem = ownedIds.contains(mut.itemId)
        let matchesParent = mut.parentId.map { ownedIds.contains($0) } ?? false
        let matchesDest = mut.destinationId.map { ownedIds.contains($0) } ?? false
        if matchesItem || matchesParent || matchesDest {
          visitedMutIds.insert(mut.id)
          result.append(mut)
          if (mut.kind == .folderCreate || mut.kind == .fileCreate) && mut.itemId.hasPrefix(FileProviderConstants.pendingItemPrefix) {
            ownedIds.insert(mut.itemId)
          }
          changed = true
        }
      }
    }
    return result
  }

  private func cachedItemLocked(for itemId: String) -> CachedDriveItemRecord? {
    let map = readItemCacheLocked()
    let resolved = resolveServerIdLocked(itemId)
    return map[resolved] ?? map[itemId]
  }

  public func removePendingMutation(id: String, expectedIdempotencyKey: String? = nil) {
    lock.lock()
    defer { lock.unlock() }
    if let expectedIdempotencyKey,
       let current = readPendingMutationLocked(id: id),
       current.idempotencyKey != expectedIdempotencyKey {
      return
    }
    removePendingMutationLocked(id: id)
  }

  /// Crash-safe causal completion:
  /// 1. Persists any temp-ID -> server-ID mapping FIRST.
  /// 2. Updates local ETag & item caches SECOND.
  /// 3. Rewrites remaining dependent pending mutations with resolved IDs & chained `write_etag` THIRD.
  /// 4. Removes `completedMutationId` (`.json` + `.bin`) LAST so a crash mid-completion never orphans dependents.
  public func applyCausalCompletion(
    completedMutationId: String,
    expectedIdempotencyKey: String? = nil,
    localItemId: String,
    serverItemId: String,
    isFolder: Bool,
    updatedName: String?,
    updatedParentId: String?,
    updatedWriteETag: String?,
    updatedContentSha256: String?,
    didChangeParent: Bool = false,
    didChangeName: Bool = false,
    updatedAt: Date = Date()
  ) throws {
    lock.lock()
    defer { lock.unlock() }

    let ts = FileProviderDateParser.formatISO8601(updatedAt)
    let normalizedETag = isFolder ? nil : FileProviderItemMetadata.normalizedStrongETag(updatedWriteETag)
    let normalizedSha = updatedContentSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    // 1. Persist local -> server ID mapping FIRST.
    if localItemId != serverItemId {
      var idMap = readLocalIdMapLocked()
      idMap[localItemId] = serverItemId
      try writeLocalIdMapLocked(idMap)
    }

    // 2. Update ETag & item cache for serverItemId SECOND.
    var itemMap = readItemCacheLocked()
    let prevItem = itemMap[serverItemId] ?? itemMap[localItemId]
    if localItemId != serverItemId {
      itemMap.removeValue(forKey: localItemId)
    }
    itemMap[serverItemId] = CachedDriveItemRecord(
      id: serverItemId,
      name: updatedName ?? prevItem?.name ?? serverItemId,
      parentId: didChangeParent ? updatedParentId : (updatedParentId ?? prevItem?.parentId),
      isFolder: isFolder,
      writeETag: normalizedETag ?? prevItem?.writeETag,
      contentSha256: normalizedSha ?? prevItem?.contentSha256,
      mimeType: prevItem?.mimeType,
      path: prevItem?.path,
      updatedAt: ts
    )
    try? writeItemCacheLocked(itemMap)

    if let normalizedETag {
      var etagMap = readETagMapLocked()
      if localItemId != serverItemId {
        etagMap.removeValue(forKey: localItemId)
      }
      etagMap[serverItemId] = WriteETagRecord(
        writeETag: normalizedETag,
        name: updatedName ?? prevItem?.name,
        parentId: didChangeParent ? updatedParentId : (updatedParentId ?? prevItem?.parentId),
        updatedAt: ts
      )
      try? writeETagMapLocked(etagMap)
    }

    // 3. Rewrite remaining pending mutations THIRD (excluding completedMutationId).
    let remaining = listPendingMutationsLocked().filter { $0.id != completedMutationId }
    for mutation in remaining {
      let mappedItemId = (mutation.itemId == localItemId) ? serverItemId : mutation.itemId
      let mappedParentId = (mutation.parentId == localItemId) ? serverItemId : mutation.parentId
      let mappedDestId = (mutation.destinationId == localItemId) ? serverItemId : mutation.destinationId
      let nextDeps = mutation.dependsOnIds.filter { $0 != completedMutationId }

      var nextBaseETag = mutation.baseWriteETag
      var nextBaseSha = mutation.baseContentSha256
      var nextName = mutation.name
      var nextPreviousName = mutation.previousName
      var nextParent = mappedParentId

      if mappedItemId == serverItemId {
        if !isFolder, let normalizedETag {
          nextBaseETag = normalizedETag
        }
        if let normalizedSha, !normalizedSha.isEmpty {
          nextBaseSha = normalizedSha
        }
        if didChangeParent {
          nextParent = updatedParentId
        }
        if didChangeName, let updatedName, !updatedName.isEmpty {
          if mutation.kind == .itemRename {
            nextPreviousName = updatedName
          } else {
            nextName = updatedName
          }
        }
      }

      if mappedItemId != mutation.itemId
        || nextParent != mutation.parentId
        || mappedDestId != mutation.destinationId
        || nextName != mutation.name
        || nextPreviousName != mutation.previousName
        || nextBaseETag != mutation.baseWriteETag
        || nextBaseSha != mutation.baseContentSha256
        || nextDeps != mutation.dependsOnIds
      {
        let rewritten = mutation.withChainedUpdates(
          itemId: mappedItemId,
          parentId: nextParent,
          destinationId: mappedDestId,
          name: nextName,
          previousName: nextPreviousName,
          baseWriteETag: nextBaseETag,
          baseContentSha256: nextBaseSha,
          dependsOnIds: nextDeps
        )
        try writePendingMutationLocked(rewritten)
      }
    }

    // 4. Remove completed mutation + payload LAST (verifying idempotencyKey if supplied).
    if let expectedIdempotencyKey,
       let current = readPendingMutationLocked(id: completedMutationId),
       current.idempotencyKey != expectedIdempotencyKey {
      return
    }
    removePendingMutationLocked(id: completedMutationId)
  }

  // MARK: - Backwards-Compatible PendingFileSave Facade

  /// Copies `sourceFileURL` durably into backup-excluded `pending-saves/` and persists
  /// its unified mutation metadata atomically.
  public func enqueuePendingSave(
    saveId: String,
    itemId: String?,
    parentId: String?,
    fileName: String,
    baseWriteETag: String?,
    sourceFileURL: URL,
    idempotencyKey: String,
    instanceUrl: String,
    userId: String?,
    now: Date = Date()
  ) throws -> PendingFileSave {
    let kind: PendingDriveMutationKind = (itemId == nil) ? .fileCreate : .fileEdit
    let effectiveItemId = itemId ?? "\(FileProviderConstants.pendingItemPrefix)\(saveId)"
    let mut = try enqueuePendingMutation(
      mutationId: saveId,
      kind: kind,
      itemId: effectiveItemId,
      isFolder: false,
      parentId: parentId,
      destinationId: nil,
      name: fileName,
      previousName: nil,
      mimeType: nil,
      baseWriteETag: baseWriteETag,
      sourceFileURL: sourceFileURL,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      now: now
    )
    return PendingFileSave(
      id: mut.id,
      itemId: (mut.kind == .fileCreate) ? nil : mut.itemId,
      parentId: mut.parentId,
      fileName: mut.name,
      baseWriteETag: mut.baseWriteETag,
      byteSize: mut.byteSize ?? 0,
      sha256Hex: mut.contentSha256 ?? "",
      idempotencyKey: mut.idempotencyKey,
      instanceUrl: mut.instanceUrl,
      userId: mut.userId,
      createdAt: mut.createdAt
    )
  }

  public func listPendingSaves() -> [PendingFileSave] {
    listPendingMutations()
      .filter { $0.kind == .fileCreate || $0.kind == .fileEdit }
      .map { mut in
        PendingFileSave(
          id: mut.id,
          itemId: (mut.kind == .fileCreate) ? nil : mut.itemId,
          parentId: mut.parentId,
          fileName: mut.name,
          baseWriteETag: mut.baseWriteETag,
          byteSize: mut.byteSize ?? 0,
          sha256Hex: mut.contentSha256 ?? "",
          idempotencyKey: mut.idempotencyKey,
          instanceUrl: mut.instanceUrl,
          userId: mut.userId,
          createdAt: mut.createdAt
        )
      }
  }

  public func removePendingSave(id: String) {
    removePendingMutation(id: id)
  }

  public func clearAll() throws {
    lock.lock()
    defer { lock.unlock() }
    let fm = FileManager.default
    guard fm.fileExists(atPath: rootDirectoryURL.path) else {
      return
    }
    do {
      try fm.removeItem(at: rootDirectoryURL)
    } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
      return
    }
  }

  // MARK: - Private helpers

  private func stagePendingPayloadLocked(
    from sourceFileURL: URL,
    mutationId: String
  ) throws -> (byteSize: Int64, sha256Hex: String) {
    let fm = FileManager.default
    let payloadURL = pendingSavePayloadURL(id: mutationId)
    let tempPayloadURL = pendingSavesDirectoryURL.appendingPathComponent("\(mutationId).bin.tmp", isDirectory: false)
    if fm.fileExists(atPath: tempPayloadURL.path) {
      try? fm.removeItem(at: tempPayloadURL)
    }
    try fm.copyItem(at: sourceFileURL, to: tempPayloadURL)
    applyProtectionAndExcludeFromBackup(tempPayloadURL)
    let rc = Foundation.rename(tempPayloadURL.path, payloadURL.path)
    if rc != 0 {
      try? fm.removeItem(at: tempPayloadURL)
      throw FileProviderError.localIOError("Failed to stage offline file payload atomically.")
    }
    applyProtectionAndExcludeFromBackup(payloadURL)
    let byteSize = (try fm.attributesOfItem(atPath: payloadURL.path)[.size] as? NSNumber)?.int64Value ?? 0
    let sha256Hex = try FileProviderByteComparator.sha256Hex(ofFileAt: payloadURL)
    return (byteSize, sha256Hex)
  }

  private func allocateNextSequenceLocked(existing: [PendingDriveMutation]) throws -> Int64 {
    let maxExisting = existing.map(\.sequence).max() ?? 0
    let savedNext: Int64
    if let data = try? Data(contentsOf: queueMetaFileURL),
       let meta = try? decoder.decode(QueueMetaRecord.self, from: data) {
      savedNext = meta.nextSequence
    } else {
      savedNext = 1
    }
    let assigned = max(savedNext, maxExisting + 1)
    let nextMeta = QueueMetaRecord(nextSequence: assigned + 1)
    let encoded = try encoder.encode(nextMeta)
    try encoded.write(to: queueMetaFileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(queueMetaFileURL)
    return assigned
  }

  private func writePendingMutationLocked(_ mutation: PendingDriveMutation) throws {
    try ensureDirectoryLocked(rootDirectoryURL)
    try ensureDirectoryLocked(pendingSavesDirectoryURL)
    let metaURL = pendingSaveMetadataURL(id: mutation.id)
    let encoded = try encoder.encode(mutation)
    try encoded.write(to: metaURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(metaURL)
  }

  private func readPendingMutationLocked(id: String) -> PendingDriveMutation? {
    let url = pendingSaveMetadataURL(id: id)
    guard let data = try? Data(contentsOf: url) else { return nil }
    return decodePendingMutation(from: data)
  }

  private func decodePendingMutation(from data: Data) -> PendingDriveMutation? {
    if let modern = try? decoder.decode(PendingDriveMutation.self, from: data) {
      return modern
    }
    // Seamless upgrade from pre-#1289 `PendingFileSave` JSON files on disk.
    if let legacy = try? decoder.decode(PendingFileSave.self, from: data) {
      let kind: PendingDriveMutationKind = (legacy.itemId == nil) ? .fileCreate : .fileEdit
      let itemId = legacy.itemId ?? "\(FileProviderConstants.pendingItemPrefix)\(legacy.id)"
      return PendingDriveMutation(
        id: legacy.id,
        sequence: 0,
        kind: kind,
        itemId: itemId,
        isFolder: false,
        parentId: legacy.parentId,
        destinationId: nil,
        name: legacy.fileName,
        previousName: nil,
        mimeType: nil,
        baseWriteETag: legacy.baseWriteETag,
        baseContentSha256: nil,
        byteSize: legacy.byteSize,
        contentSha256: legacy.sha256Hex,
        idempotencyKey: legacy.idempotencyKey,
        instanceUrl: legacy.instanceUrl,
        userId: legacy.userId,
        createdAt: legacy.createdAt
      )
    }
    return nil
  }

  private func listPendingMutationsLocked() -> [PendingDriveMutation] {
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(
      at: pendingSavesDirectoryURL,
      includingPropertiesForKeys: nil,
      options: [.skipsHiddenFiles]
    ) else {
      return []
    }
    let records = entries
      .filter { $0.pathExtension == "json" }
      .compactMap { url -> PendingDriveMutation? in
        guard let data = try? Data(contentsOf: url) else { return nil }
        return decodePendingMutation(from: data)
      }
    return records.sorted { lhs, rhs in
      if lhs.sequence != rhs.sequence {
        return lhs.sequence < rhs.sequence
      }
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt < rhs.createdAt
      }
      return lhs.id < rhs.id
    }
  }

  private func removePendingMutationLocked(id: String) {
    let fm = FileManager.default
    try? fm.removeItem(at: pendingSaveMetadataURL(id: id))
    try? fm.removeItem(at: pendingSavePayloadURL(id: id))
  }

  private func resolveServerIdLocked(_ itemId: String) -> String {
    let map = readLocalIdMapLocked()
    var current = itemId
    var seen: Set<String> = []
    while let next = map[current], !seen.contains(next) {
      seen.insert(current)
      current = next
    }
    return current
  }

  private func readETagMapLocked() -> [String: WriteETagRecord] {
    guard let data = try? Data(contentsOf: writeETagsFileURL) else {
      return [:]
    }
    return (try? decoder.decode([String: WriteETagRecord].self, from: data)) ?? [:]
  }

  private func writeETagMapLocked(_ map: [String: WriteETagRecord]) throws {
    try ensureDirectoryLocked(rootDirectoryURL)
    let data = try encoder.encode(map)
    try data.write(to: writeETagsFileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(writeETagsFileURL)
  }

  private func readItemCacheLocked() -> [String: CachedDriveItemRecord] {
    guard let data = try? Data(contentsOf: itemCacheFileURL) else {
      return [:]
    }
    return (try? decoder.decode([String: CachedDriveItemRecord].self, from: data)) ?? [:]
  }

  private func writeItemCacheLocked(_ map: [String: CachedDriveItemRecord]) throws {
    try ensureDirectoryLocked(rootDirectoryURL)
    let data = try encoder.encode(map)
    try data.write(to: itemCacheFileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(itemCacheFileURL)
  }

  private func readLocalIdMapLocked() -> [String: String] {
    guard let data = try? Data(contentsOf: localIdMapFileURL) else {
      return [:]
    }
    return (try? decoder.decode([String: String].self, from: data)) ?? [:]
  }

  private func writeLocalIdMapLocked(_ map: [String: String]) throws {
    try ensureDirectoryLocked(rootDirectoryURL)
    let data = try encoder.encode(map)
    try data.write(to: localIdMapFileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(localIdMapFileURL)
  }

  private func ensureDirectoryLocked(_ url: URL) throws {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    Self.excludeFromBackup(url)
  }

  private func applyProtectionAndExcludeFromBackup(_ url: URL) {
    try? FileManager.default.setAttributes(
      [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
      ofItemAtPath: url.path
    )
    Self.excludeFromBackup(url)
  }

  private static func mergeUnique(_ a: [String], _ b: [String]) -> [String] {
    var seen: Set<String> = []
    var result: [String] = []
    for item in a + b where !item.isEmpty && !seen.contains(item) {
      seen.insert(item)
      result.append(item)
    }
    return result
  }

  public static func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }
}

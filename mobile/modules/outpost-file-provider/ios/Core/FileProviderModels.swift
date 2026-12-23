import Foundation
import UniformTypeIdentifiers

public enum FileProviderConstants {
  public static let rootIdentifier = "NSFileProviderRootContainerItemIdentifier"
  public static let workingSetIdentifier = "NSFileProviderWorkingSetContainerItemIdentifier"
  public static let simpleUploadThresholdBytes: Int64 = 5 * 1024 * 1024
  public static let defaultPageLimit = 200
  public static let defaultProtocolRevision = 1
  public static let driveWriteETagCapability = "drive_write_etag"
  public static let driveMutationPreconditionsCapability = "drive_mutation_preconditions"
  public static let conflictHandoffDirectoryName = "outpost-files-provider-conflicts"
  public static let conflictHandoffSchemaVersion = 1
  public static let conflictHandoffSource = "ios_file_provider"
  public static let conflictTextPreviewMaxBytes: Int64 = 512 * 1024
  public static let defaultDomainIdentifier = "outpost-drive"
  public static let defaultDomainDisplayName = "Outpost Drive"
  public static let jobPollMaxDurationSeconds: TimeInterval = 20.0
  public static let jobPollScheduleSeconds: [TimeInterval] = [0.25, 0.5, 1.0]
  public static let thumbnailMax202Retries = 2
  public static let thumbnailDefaultRetryDelaySeconds: TimeInterval = 0.5
  public static let thumbnailMaxRetryDelaySeconds: TimeInterval = 1.0
  public static let pendingItemPrefix = "pending:"
}

public struct FileProviderDriveItem: Codable, Equatable, Sendable {
  public let id: String
  public let parentId: String?
  public let name: String
  public let kind: String
  public let sizeBytes: Int64
  public let modifiedAt: String?
  public let path: String?
  public let mimeType: String?
  public let writeETag: String?
  public let contentSha256: String?
  public let lastModifiedDeviceName: String?
  public let lastModifiedSource: String?
  public let starred: Bool
  public let hidden: Bool

  public var isFolder: Bool {
    kind.lowercased() == "folder"
  }

  public init(
    id: String,
    parentId: String? = nil,
    name: String,
    kind: String,
    sizeBytes: Int64 = 0,
    modifiedAt: String? = nil,
    path: String? = nil,
    mimeType: String? = nil,
    writeETag: String? = nil,
    contentSha256: String? = nil,
    lastModifiedDeviceName: String? = nil,
    lastModifiedSource: String? = nil,
    starred: Bool = false,
    hidden: Bool = false
  ) {
    self.id = id
    let trimmedParent = parentId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.parentId = (trimmedParent?.isEmpty == false) ? trimmedParent : nil
    self.name = name
    self.kind = kind
    self.sizeBytes = sizeBytes
    self.modifiedAt = modifiedAt
    self.path = path
    self.mimeType = mimeType
    let trimmedETag = writeETag?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.writeETag = (trimmedETag?.isEmpty == false) ? trimmedETag : nil
    let trimmedSha = contentSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.contentSha256 = (trimmedSha?.isEmpty == false) ? trimmedSha : nil
    let trimmedDevice = lastModifiedDeviceName?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.lastModifiedDeviceName = (trimmedDevice?.isEmpty == false) ? trimmedDevice : nil
    let trimmedSource = lastModifiedSource?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.lastModifiedSource = (trimmedSource?.isEmpty == false) ? trimmedSource : nil
    self.starred = starred
    self.hidden = hidden
  }

  private enum CodingKeys: String, CodingKey {
    case id
    case parentId = "parent_id"
    case name
    case kind
    case sizeBytes = "size_bytes"
    case modifiedAt = "modified_at"
    case path
    case mimeType = "mime_type"
    case writeETag = "write_etag"
    case contentSha256 = "content_sha256"
    case lastModifiedDeviceName = "last_modified_device_name"
    case lastModifiedSource = "last_modified_source"
    case starred
    case hidden
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    let rawParent = try c.decodeIfPresent(String.self, forKey: .parentId)
    let trimmedParent = rawParent?.trimmingCharacters(in: .whitespacesAndNewlines)
    parentId = (trimmedParent?.isEmpty == false) ? trimmedParent : nil
    name = try c.decode(String.self, forKey: .name)
    kind = try c.decode(String.self, forKey: .kind)
    sizeBytes = try c.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
    modifiedAt = try c.decodeIfPresent(String.self, forKey: .modifiedAt)
    path = try c.decodeIfPresent(String.self, forKey: .path)
    mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType)
    let rawETag = try c.decodeIfPresent(String.self, forKey: .writeETag)
    let trimmedETag = rawETag?.trimmingCharacters(in: .whitespacesAndNewlines)
    writeETag = (trimmedETag?.isEmpty == false) ? trimmedETag : nil
    let rawSha = try c.decodeIfPresent(String.self, forKey: .contentSha256)
    let trimmedSha = rawSha?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    contentSha256 = (trimmedSha?.isEmpty == false) ? trimmedSha : nil
    let rawDevice = try c.decodeIfPresent(String.self, forKey: .lastModifiedDeviceName)
    let trimmedDevice = rawDevice?.trimmingCharacters(in: .whitespacesAndNewlines)
    lastModifiedDeviceName = (trimmedDevice?.isEmpty == false) ? trimmedDevice : nil
    let rawSource = try c.decodeIfPresent(String.self, forKey: .lastModifiedSource)
    let trimmedSource = rawSource?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    lastModifiedSource = (trimmedSource?.isEmpty == false) ? trimmedSource : nil
    starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
    hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? false
  }
}

public struct FileProviderCapabilities: OptionSet, Equatable, Sendable {
  public let rawValue: UInt

  public init(rawValue: UInt) {
    self.rawValue = rawValue
  }

  public static let allowsReading = FileProviderCapabilities(rawValue: 1 << 0)
  public static let allowsWriting = FileProviderCapabilities(rawValue: 1 << 1)
  public static let allowsRenaming = FileProviderCapabilities(rawValue: 1 << 2)
  public static let allowsReparenting = FileProviderCapabilities(rawValue: 1 << 3)
  public static let allowsDeleting = FileProviderCapabilities(rawValue: 1 << 4)
  public static let allowsAddingSubItems = FileProviderCapabilities(rawValue: 1 << 5)
  public static let allowsContentEnumerating = FileProviderCapabilities(rawValue: 1 << 6)
}

public struct FileProviderItemMetadata: Equatable, Sendable {
  public let itemIdentifier: String
  public let parentItemIdentifier: String
  public let filename: String
  public let isFolder: Bool
  public let documentSize: Int64?
  public let contentModificationDate: Date?
  public let mimeType: String?
  public let utTypeIdentifier: String
  public let writeETag: String?
  public let contentVersion: Data
  public let metadataVersion: Data
  public let capabilities: FileProviderCapabilities

  public init(
    itemIdentifier: String,
    parentItemIdentifier: String,
    filename: String,
    isFolder: Bool,
    documentSize: Int64?,
    contentModificationDate: Date?,
    mimeType: String?,
    utTypeIdentifier: String,
    writeETag: String?,
    contentVersion: Data,
    metadataVersion: Data,
    capabilities: FileProviderCapabilities
  ) {
    self.itemIdentifier = itemIdentifier
    self.parentItemIdentifier = parentItemIdentifier
    self.filename = filename
    self.isFolder = isFolder
    self.documentSize = documentSize
    self.contentModificationDate = contentModificationDate
    self.mimeType = mimeType
    self.utTypeIdentifier = utTypeIdentifier
    self.writeETag = writeETag
    self.contentVersion = contentVersion
    self.metadataVersion = metadataVersion
    self.capabilities = capabilities
  }

  public static func rootItem(writeEnabled: Bool) -> FileProviderItemMetadata {
    var caps: FileProviderCapabilities = [.allowsReading, .allowsContentEnumerating]
    if writeEnabled {
      caps.insert(.allowsAddingSubItems)
    }
    return FileProviderItemMetadata(
      itemIdentifier: FileProviderConstants.rootIdentifier,
      parentItemIdentifier: FileProviderConstants.rootIdentifier,
      filename: FileProviderConstants.defaultDomainDisplayName,
      isFolder: true,
      documentSize: nil,
      contentModificationDate: nil,
      mimeType: nil,
      utTypeIdentifier: UTType.folder.identifier,
      writeETag: nil,
      contentVersion: Data("root".utf8),
      metadataVersion: Data("root:\(writeEnabled ? "rw" : "ro")".utf8),
      capabilities: caps
    )
  }

  public static func fromDriveItem(
    _ item: FileProviderDriveItem,
    writeEnabled: Bool,
    overrideWriteETag: String? = nil
  ) -> FileProviderItemMetadata {
    let effectiveWriteETag = normalizedStrongETag(overrideWriteETag) ?? normalizedStrongETag(item.writeETag)
    let parentId = item.parentId ?? FileProviderConstants.rootIdentifier
    let modDate = item.modifiedAt.flatMap(FileProviderDateParser.parseISO8601)
    let utTypeId = resolveUTTypeIdentifier(isFolder: item.isFolder, mimeType: item.mimeType, filename: item.name)
    let capabilities = capabilitiesFor(isFolder: item.isFolder, isRoot: false, writeEnabled: writeEnabled)

    let contentVersionString: String
    if item.isFolder {
      contentVersionString = "folder:\(item.modifiedAt ?? "0")"
    } else if let effectiveWriteETag {
      contentVersionString = "etag:\(effectiveWriteETag)"
    } else {
      contentVersionString = "file:\(item.sizeBytes):\(item.modifiedAt ?? "0")"
    }

    let metadataVersionString =
      "\(item.name)|\(parentId)|\(item.sizeBytes)|\(item.modifiedAt ?? "")|\(effectiveWriteETag ?? "")|\(writeEnabled ? "rw" : "ro")"

    return FileProviderItemMetadata(
      itemIdentifier: item.id,
      parentItemIdentifier: parentId,
      filename: item.name,
      isFolder: item.isFolder,
      documentSize: item.isFolder ? nil : item.sizeBytes,
      contentModificationDate: modDate,
      mimeType: item.isFolder ? nil : item.mimeType,
      utTypeIdentifier: utTypeId,
      writeETag: effectiveWriteETag,
      contentVersion: Data(contentVersionString.utf8),
      metadataVersion: Data(metadataVersionString.utf8),
      capabilities: capabilities
    )
  }

  public static func pendingUploadPlaceholder(
    saveId: String,
    itemId: String?,
    parentId: String?,
    fileName: String,
    byteSize: Int64,
    modifiedAt: Date,
    writeETag: String?,
    writeEnabled: Bool
  ) -> FileProviderItemMetadata {
    let identifier = itemId ?? "\(FileProviderConstants.pendingItemPrefix)\(saveId)"
    let parent = parentId ?? FileProviderConstants.rootIdentifier
    let utTypeId = resolveUTTypeIdentifier(isFolder: false, mimeType: nil, filename: fileName)
    let capabilities = capabilitiesFor(isFolder: false, isRoot: false, writeEnabled: writeEnabled)
    let versionTag = "pending:\(saveId):\(byteSize)"
    return FileProviderItemMetadata(
      itemIdentifier: identifier,
      parentItemIdentifier: parent,
      filename: fileName,
      isFolder: false,
      documentSize: byteSize,
      contentModificationDate: modifiedAt,
      mimeType: UTType(utTypeId)?.preferredMIMEType,
      utTypeIdentifier: utTypeId,
      writeETag: normalizedStrongETag(writeETag),
      contentVersion: Data(versionTag.utf8),
      metadataVersion: Data("\(fileName)|\(parent)|\(versionTag)".utf8),
      capabilities: capabilities
    )
  }

  public static func pendingFolderPlaceholder(
    mutationId: String,
    itemId: String?,
    parentId: String?,
    folderName: String,
    modifiedAt: Date,
    writeEnabled: Bool
  ) -> FileProviderItemMetadata {
    let identifier = itemId ?? "\(FileProviderConstants.pendingItemPrefix)\(mutationId)"
    let parent = parentId ?? FileProviderConstants.rootIdentifier
    let capabilities = capabilitiesFor(isFolder: true, isRoot: false, writeEnabled: writeEnabled)
    let versionTag = "pending-folder:\(mutationId)"
    return FileProviderItemMetadata(
      itemIdentifier: identifier,
      parentItemIdentifier: parent,
      filename: folderName,
      isFolder: true,
      documentSize: nil,
      contentModificationDate: modifiedAt,
      mimeType: nil,
      utTypeIdentifier: UTType.folder.identifier,
      writeETag: nil,
      contentVersion: Data(versionTag.utf8),
      metadataVersion: Data("\(folderName)|\(parent)|\(versionTag)".utf8),
      capabilities: capabilities
    )
  }

  public static func capabilitiesFor(
    isFolder: Bool,
    isRoot: Bool,
    writeEnabled: Bool
  ) -> FileProviderCapabilities {
    if !writeEnabled {
      return isFolder ? [.allowsReading, .allowsContentEnumerating] : [.allowsReading]
    }
    if isFolder {
      if isRoot {
        return [.allowsReading, .allowsContentEnumerating, .allowsAddingSubItems]
      }
      return [
        .allowsReading,
        .allowsContentEnumerating,
        .allowsAddingSubItems,
        .allowsRenaming,
        .allowsReparenting,
        .allowsDeleting,
      ]
    }
    return [
      .allowsReading,
      .allowsWriting,
      .allowsRenaming,
      .allowsReparenting,
      .allowsDeleting,
    ]
  }

  public static func resolveUTTypeIdentifier(
    isFolder: Bool,
    mimeType: String?,
    filename: String
  ) -> String {
    if isFolder {
      return UTType.folder.identifier
    }
    if let mimeType {
      let cleanMime = mimeType.split(separator: ";").first?
        .trimmingCharacters(in: .whitespacesAndNewlines)
        .lowercased() ?? ""
      if !cleanMime.isEmpty && cleanMime != "application/octet-stream",
         let ut = UTType(mimeType: cleanMime) {
        return ut.identifier
      }
    }
    let ext = (filename as NSString).pathExtension.trimmingCharacters(in: .whitespacesAndNewlines)
    if !ext.isEmpty, let ut = UTType(filenameExtension: ext) {
      return ut.identifier
    }
    return UTType.data.identifier
  }

  public static func normalizedStrongETag(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines),
          trimmed.count >= 2,
          trimmed.hasPrefix("\""),
          trimmed.hasSuffix("\"") else {
      return nil
    }
    return trimmed
  }

  /// Extracts a strong write ETag from an encoded `contentVersion` data blob if present.
  public static func extractWriteETag(fromContentVersion data: Data?) -> String? {
    guard let data, let text = String(data: data, encoding: .utf8) else {
      return nil
    }
    guard text.hasPrefix("etag:") else {
      return nil
    }
    let candidate = String(text.dropFirst("etag:".count))
    return normalizedStrongETag(candidate)
  }
}

public struct FileProviderEnumerationPage: Equatable, Sendable {
  public let items: [FileProviderItemMetadata]
  public let nextCursor: String?
  public let hasMore: Bool
  public let latestSeq: Int64?

  public init(
    items: [FileProviderItemMetadata],
    nextCursor: String?,
    hasMore: Bool,
    latestSeq: Int64?
  ) {
    self.items = items
    self.nextCursor = nextCursor
    self.hasMore = hasMore
    self.latestSeq = latestSeq
  }
}

public struct FileProviderSyncAnchor: Codable, Equatable, Sendable {
  public let seq: Int64

  public init(seq: Int64) {
    self.seq = max(0, seq)
  }

  public func encode() -> Data {
    (try? JSONEncoder().encode(self)) ?? Data("{\"seq\":\(seq)}".utf8)
  }

  public static func decode(_ data: Data) -> FileProviderSyncAnchor? {
    try? JSONDecoder().decode(FileProviderSyncAnchor.self, from: data)
  }
}

public struct FileProviderChangesPage: Equatable, Sendable {
  public let updatedItems: [FileProviderItemMetadata]
  public let deletedItemIdentifiers: [String]
  public let nextAnchor: FileProviderSyncAnchor
  public let hasMore: Bool

  public init(
    updatedItems: [FileProviderItemMetadata],
    deletedItemIdentifiers: [String],
    nextAnchor: FileProviderSyncAnchor,
    hasMore: Bool
  ) {
    self.updatedItems = updatedItems
    self.deletedItemIdentifiers = deletedItemIdentifiers
    self.nextAnchor = nextAnchor
    self.hasMore = hasMore
  }
}

public enum FileProviderJobPollOutcome: Equatable, Sendable {
  case succeeded
  case stillRunning(jobId: String)
}

public struct FileProviderDownloadOutcome: Equatable, Sendable {
  public let fileURL: URL
  public let item: FileProviderItemMetadata
  public let writeETag: String?

  public init(fileURL: URL, item: FileProviderItemMetadata, writeETag: String?) {
    self.fileURL = fileURL
    self.item = item
    self.writeETag = writeETag
  }
}

public enum FileProviderConflictResolution: Equatable, Sendable {
  case matchedRemoteNoDuplicate(item: FileProviderItemMetadata)
  case handedOffConflict(conflictId: String, envelopePath: String)
}

public struct FileProviderMutationOutcome: Equatable, Sendable {
  public let item: FileProviderItemMetadata
  public let queuedOffline: Bool
  public let jobStillRunning: Bool
  public let tusScheduledTransferId: String?
  public let conflictResolution: FileProviderConflictResolution?

  public init(
    item: FileProviderItemMetadata,
    queuedOffline: Bool = false,
    jobStillRunning: Bool = false,
    tusScheduledTransferId: String? = nil,
    conflictResolution: FileProviderConflictResolution? = nil
  ) {
    self.item = item
    self.queuedOffline = queuedOffline
    self.jobStillRunning = jobStillRunning
    self.tusScheduledTransferId = tusScheduledTransferId
    self.conflictResolution = conflictResolution
  }
}

public struct FileProviderDeleteOutcome: Equatable, Sendable {
  public let queuedOffline: Bool
  public let jobStillRunning: Bool

  public init(queuedOffline: Bool = false, jobStillRunning: Bool = false) {
    self.queuedOffline = queuedOffline
    self.jobStillRunning = jobStillRunning
  }
}

public struct FileProviderReplaySummary: Equatable, Sendable {
  public let succeededIds: [String]
  public let handedOffConflictIds: [String]
  public let heldShareLinkIds: [String]
  public let retainedOfflineIds: [String]
  public let discardedMismatchedIds: [String]
  public let refreshedParentIds: [String]

  public init(
    succeededIds: [String] = [],
    handedOffConflictIds: [String] = [],
    heldShareLinkIds: [String] = [],
    retainedOfflineIds: [String] = [],
    discardedMismatchedIds: [String] = [],
    refreshedParentIds: [String] = []
  ) {
    self.succeededIds = succeededIds
    self.handedOffConflictIds = handedOffConflictIds
    self.heldShareLinkIds = heldShareLinkIds
    self.retainedOfflineIds = retainedOfflineIds
    self.discardedMismatchedIds = discardedMismatchedIds
    self.refreshedParentIds = refreshedParentIds
  }
}

public enum FileProviderError: Error, Equatable, LocalizedError, Sendable {
  case notAuthenticated
  case readOnlyServer
  case offlineMutationNotSupported(operation: String)
  case activeShareLinkHold(activeShareCount: Int)
  case serverUnreachable(String)
  case noSuchItem(String)
  case filenameCollision(existingName: String?)
  case syncAnchorExpired
  case versionConflict(currentETag: String?)
  case invalidName(String)
  case invalidOperation(String)
  case jobFailed(String)
  case httpError(statusCode: Int, code: String?, message: String)
  case localIOError(String)

  public var errorDescription: String? {
    switch self {
    case .notAuthenticated:
      return "Sign in to Outpost to access your Drive files."
    case .readOnlyServer:
      return "Needs Outpost server 1.0.5 or later to edit files in the Files app."
    case .offlineMutationNotSupported(let operation):
      return "Cannot \(operation) while offline. Needs Outpost server 1.1.0 or later, or connect to your Outpost server and try again."
    case .activeShareLinkHold(let count):
      return "This item has \(count) active Share Link\(count == 1 ? "" : "s"). Open Outpost to confirm moving it to Trash."
    case .serverUnreachable(let message):
      return message
    case .noSuchItem(let id):
      return "Drive item not found (\(id))."
    case .filenameCollision(let existingName):
      if let existingName, !existingName.isEmpty {
        return "An item named \"\(existingName)\" already exists in this folder."
      }
      return "An item with that name already exists in this folder."
    case .syncAnchorExpired:
      return "Sync cursor expired; a full refresh is required."
    case .versionConflict:
      return "The file changed on your Outpost server."
    case .invalidName(let message):
      return message
    case .invalidOperation(let message):
      return message
    case .jobFailed(let message):
      return message
    case .httpError(let statusCode, _, let message):
      return message.isEmpty ? "Outpost server returned HTTP \(statusCode)." : message
    case .localIOError(let message):
      return message
    }
  }
}

// MARK: - Server Wire DTOs

struct DriveListingResponseDTO: Decodable {
  let items: [FileProviderDriveItem]
  let nextCursor: String?
  let hasMore: Bool

  private enum CodingKeys: String, CodingKey {
    case items
    case nextCursor = "next_cursor"
    case hasMore = "has_more"
  }
}

struct DriveUploadResultDTO: Decodable {
  let id: String
  let parentId: String?
  let name: String
  let kind: String
  let sizeBytes: Int64
  let modifiedAt: String?
  let path: String?
  let mimeType: String?
  let writeETag: String?
  let etag: String?
  let contentSha256: String?
  let lastModifiedDeviceName: String?
  let lastModifiedSource: String?
  let starred: Bool
  let hidden: Bool

  private enum CodingKeys: String, CodingKey {
    case id
    case parentId = "parent_id"
    case name
    case kind
    case sizeBytes = "size_bytes"
    case modifiedAt = "modified_at"
    case path
    case mimeType = "mime_type"
    case writeETag = "write_etag"
    case etag
    case contentSha256 = "content_sha256"
    case lastModifiedDeviceName = "last_modified_device_name"
    case lastModifiedSource = "last_modified_source"
    case starred
    case hidden
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    id = try c.decode(String.self, forKey: .id)
    let rawParent = try c.decodeIfPresent(String.self, forKey: .parentId)
    parentId = (rawParent?.isEmpty == false) ? rawParent : nil
    name = try c.decode(String.self, forKey: .name)
    kind = try c.decodeIfPresent(String.self, forKey: .kind) ?? "file"
    sizeBytes = try c.decodeIfPresent(Int64.self, forKey: .sizeBytes) ?? 0
    modifiedAt = try c.decodeIfPresent(String.self, forKey: .modifiedAt)
    path = try c.decodeIfPresent(String.self, forKey: .path)
    mimeType = try c.decodeIfPresent(String.self, forKey: .mimeType)
    writeETag = try c.decodeIfPresent(String.self, forKey: .writeETag)
    etag = try c.decodeIfPresent(String.self, forKey: .etag)
    contentSha256 = try c.decodeIfPresent(String.self, forKey: .contentSha256)
    lastModifiedDeviceName = try c.decodeIfPresent(String.self, forKey: .lastModifiedDeviceName)
    lastModifiedSource = try c.decodeIfPresent(String.self, forKey: .lastModifiedSource)
    starred = try c.decodeIfPresent(Bool.self, forKey: .starred) ?? false
    hidden = try c.decodeIfPresent(Bool.self, forKey: .hidden) ?? false
  }

  func toDriveItem() -> FileProviderDriveItem {
    FileProviderDriveItem(
      id: id,
      parentId: parentId,
      name: name,
      kind: kind,
      sizeBytes: sizeBytes,
      modifiedAt: modifiedAt,
      path: path,
      mimeType: mimeType,
      writeETag: writeETag ?? etag,
      contentSha256: contentSha256,
      lastModifiedDeviceName: lastModifiedDeviceName,
      lastModifiedSource: lastModifiedSource,
      starred: starred,
      hidden: hidden
    )
  }
}

struct DriveTrashImpactDTO: Decodable {
  let activeShareCount: Int
  let affectedItemCount: Int

  private enum CodingKeys: String, CodingKey {
    case activeShareCount = "active_share_count"
    case affectedItemCount = "affected_item_count"
  }

  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    activeShareCount = try c.decodeIfPresent(Int.self, forKey: .activeShareCount) ?? 0
    affectedItemCount = try c.decodeIfPresent(Int.self, forKey: .affectedItemCount) ?? 0
  }
}

struct DriveTransferResultDTO: Decodable {
  let items: [FileProviderDriveItem]
}

struct DriveAcceptedJobDTO: Decodable {
  let jobId: String

  private enum CodingKeys: String, CodingKey {
    case jobId = "job_id"
  }
}

struct WorkspaceJobDTO: Decodable {
  let id: String
  let kind: String?
  let status: String
  let lastError: String?

  private enum CodingKeys: String, CodingKey {
    case id
    case kind
    case status
    case lastError = "last_error"
  }
}

struct SyncChangeItemDTO: Decodable {
  let seq: Int64
  let pillar: String
  let resourceType: String
  let resourceId: String
  let parentId: String?
  let op: String
  let etag: String?

  private enum CodingKeys: String, CodingKey {
    case seq
    case pillar
    case resourceType = "resource_type"
    case resourceId = "resource_id"
    case parentId = "parent_id"
    case op
    case etag
  }
}

struct SyncChangesResponseDTO: Decodable {
  let items: [SyncChangeItemDTO]
  let latestSeq: Int64
  let hasMore: Bool

  private enum CodingKeys: String, CodingKey {
    case items
    case latestSeq = "latest_seq"
    case hasMore = "has_more"
  }
}

struct ProblemDetailsDTO: Decodable {
  let status: Int?
  let code: String?
  let detail: String?
  let title: String?
  let existingName: String?
  let etag: String?
  let currentETag: String?
  let latestSeq: Int64?

  private enum CodingKeys: String, CodingKey {
    case status
    case code
    case detail
    case title
    case existingName = "existing_name"
    case etag
    case currentETag = "current_etag"
    case latestSeq = "latest_seq"
  }

  var bestMessage: String {
    if let detail, !detail.isEmpty { return detail }
    if let title, !title.isEmpty { return title }
    if let code, !code.isEmpty { return code }
    return ""
  }
}

enum FileProviderDateParser {
  static func parseISO8601(_ value: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: value) {
      return date
    }
    let whole = ISO8601DateFormatter()
    whole.formatOptions = [.withInternetDateTime]
    return whole.date(from: value)
  }

  static func formatISO8601(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    return formatter.string(from: date)
  }
}

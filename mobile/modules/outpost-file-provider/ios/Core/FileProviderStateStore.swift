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

/// Pure-file, backup-excluded App Group state store for `OutpostFileProvider` (ADR-0036).
/// Stores:
/// - `write-etags.json`: strong write validators captured from Drive downloads & listings
/// - `pending-saves/`: durable offline file-save records and staged bytes
/// Zero SQLite access; wiped cleanly on sign-out / revocation / domain removal.
public final class FileProviderStateStore: @unchecked Sendable {
  public static let directoryName = "outpost-file-provider"
  public static let writeETagsFilename = "write-etags.json"
  public static let pendingSavesDirectoryName = "pending-saves"

  public let rootDirectoryURL: URL
  public var writeETagsFileURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.writeETagsFilename, isDirectory: false)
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

  // MARK: - Write ETag Cache

  public func writeETagRecord(for itemId: String) -> WriteETagRecord? {
    lock.lock()
    defer { lock.unlock() }
    return readETagMapLocked()[itemId]
  }

  public func writeETag(for itemId: String) -> String? {
    writeETagRecord(for: itemId)?.writeETag
  }

  public func saveWriteETag(
    _ writeETag: String,
    for itemId: String,
    name: String? = nil,
    parentId: String? = nil,
    updatedAt: Date = Date()
  ) {
    guard let normalized = FileProviderItemMetadata.normalizedStrongETag(writeETag) else {
      return
    }
    lock.lock()
    defer { lock.unlock() }
    var map = readETagMapLocked()
    let existing = map[itemId]
    map[itemId] = WriteETagRecord(
      writeETag: normalized,
      name: name ?? existing?.name,
      parentId: parentId ?? existing?.parentId,
      updatedAt: FileProviderDateParser.formatISO8601(updatedAt)
    )
    try? writeETagMapLocked(map)
  }

  public func saveWriteETags(from items: [FileProviderDriveItem], updatedAt: Date = Date()) {
    let entries = items.compactMap { item -> (String, WriteETagRecord)? in
      guard !item.isFolder,
            let etag = FileProviderItemMetadata.normalizedStrongETag(item.writeETag) else {
        return nil
      }
      return (
        item.id,
        WriteETagRecord(
          writeETag: etag,
          name: item.name,
          parentId: item.parentId,
          updatedAt: FileProviderDateParser.formatISO8601(updatedAt)
        )
      )
    }
    guard !entries.isEmpty else { return }
    lock.lock()
    defer { lock.unlock() }
    var map = readETagMapLocked()
    for (id, record) in entries {
      map[id] = record
    }
    try? writeETagMapLocked(map)
  }

  public func removeWriteETag(for itemId: String) {
    lock.lock()
    defer { lock.unlock() }
    var map = readETagMapLocked()
    guard map.removeValue(forKey: itemId) != nil else { return }
    try? writeETagMapLocked(map)
  }

  // MARK: - Durable Offline Pending File Saves

  public func pendingSaveMetadataURL(id: String) -> URL {
    pendingSavesDirectoryURL.appendingPathComponent("\(id).json", isDirectory: false)
  }

  public func pendingSavePayloadURL(id: String) -> URL {
    pendingSavesDirectoryURL.appendingPathComponent("\(id).bin", isDirectory: false)
  }

  /// Copies `sourceFileURL` durably into backup-excluded `pending-saves/` and persists
  /// its JSON metadata atomically. If an earlier offline edit already exists for the
  /// same `itemId`, replaces its staged payload while preserving the original
  /// `baseWriteETag` so reconnect still checks against the last server version downloaded.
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
    lock.lock()
    defer { lock.unlock() }

    try ensureDirectoryLocked(rootDirectoryURL)
    try ensureDirectoryLocked(pendingSavesDirectoryURL)

    let fm = FileManager.default
    var effectiveBaseETag = FileProviderItemMetadata.normalizedStrongETag(baseWriteETag)
    var effectiveSaveId = saveId

    // Coalesce repeated offline edits to the same remote item while preserving the
    // original server write ETag so reconnect conflict detection stays accurate.
    if let itemId {
      let existingSaves = listPendingSavesLocked()
      if let previous = existingSaves.first(where: { $0.itemId == itemId }) {
        effectiveSaveId = previous.id
        if let prevBase = previous.baseWriteETag {
          effectiveBaseETag = prevBase
        }
      }
    }

    let payloadURL = pendingSavePayloadURL(id: effectiveSaveId)
    let tempPayloadURL = pendingSavesDirectoryURL.appendingPathComponent("\(effectiveSaveId).bin.tmp", isDirectory: false)
    if fm.fileExists(atPath: tempPayloadURL.path) {
      try? fm.removeItem(at: tempPayloadURL)
    }
    try fm.copyItem(at: sourceFileURL, to: tempPayloadURL)
    if fm.fileExists(atPath: payloadURL.path) {
      try fm.removeItem(at: payloadURL)
    }
    try fm.moveItem(at: tempPayloadURL, to: payloadURL)
    applyProtectionAndExcludeFromBackup(payloadURL)

    let byteSize = (try fm.attributesOfItem(atPath: payloadURL.path)[.size] as? NSNumber)?.int64Value ?? 0
    let sha256Hex = try FileProviderByteComparator.sha256Hex(ofFileAt: payloadURL)

    let record = PendingFileSave(
      id: effectiveSaveId,
      itemId: itemId,
      parentId: parentId,
      fileName: fileName,
      baseWriteETag: effectiveBaseETag,
      byteSize: byteSize,
      sha256Hex: sha256Hex,
      idempotencyKey: idempotencyKey,
      instanceUrl: instanceUrl,
      userId: userId,
      createdAt: FileProviderDateParser.formatISO8601(now)
    )

    let metaURL = pendingSaveMetadataURL(id: effectiveSaveId)
    let encoded = try encoder.encode(record)
    try encoded.write(to: metaURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    Self.excludeFromBackup(metaURL)
    return record
  }

  public func listPendingSaves() -> [PendingFileSave] {
    lock.lock()
    defer { lock.unlock() }
    return listPendingSavesLocked()
  }

  public func removePendingSave(id: String) {
    lock.lock()
    defer { lock.unlock() }
    let fm = FileManager.default
    try? fm.removeItem(at: pendingSaveMetadataURL(id: id))
    try? fm.removeItem(at: pendingSavePayloadURL(id: id))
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

  private func listPendingSavesLocked() -> [PendingFileSave] {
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
      .compactMap { url -> PendingFileSave? in
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode(PendingFileSave.self, from: data)
      }
    return records.sorted { lhs, rhs in
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt < rhs.createdAt
      }
      return lhs.id < rhs.id
    }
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

  public static func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }
}

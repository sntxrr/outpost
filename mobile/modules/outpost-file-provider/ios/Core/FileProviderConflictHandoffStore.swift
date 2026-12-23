import CryptoKit
import Foundation

public enum FileProviderConflictKind: String, Codable, Equatable, Sendable {
  case versionConflict = "version_conflict"
  case editVsRemoteDelete = "edit_vs_remote_delete"
  case nameCollision = "name_collision"
  case moveConflict = "move_conflict"
  case trashConflict = "trash_conflict"
}

public enum FileProviderConflictMutationKind: String, Codable, Equatable, Sendable {
  case fileCreate = "file_create"
  case fileEdit = "file_edit"
  case folderCreate = "folder_create"
  case itemRename = "item_rename"
  case itemMove = "item_move"
  case itemTrash = "item_trash"
}

public enum FileProviderConflictItemKind: String, Codable, Equatable, Sendable {
  case file
  case folder
}

public struct FileProviderConflictLocalVersion: Codable, Equatable, Sendable {
  public let relativePath: String?
  public let contentText: String?
  public let contentSha256: String?
  public let byteSize: Int64?
  public let modifiedAt: String
  public let deviceName: String?
  public let baseWriteEtag: String?

  public init(
    relativePath: String? = nil,
    contentText: String? = nil,
    contentSha256: String? = nil,
    byteSize: Int64? = nil,
    modifiedAt: String,
    deviceName: String? = nil,
    baseWriteEtag: String? = nil
  ) {
    self.relativePath = relativePath
    self.contentText = contentText
    self.contentSha256 = contentSha256
    self.byteSize = byteSize
    self.modifiedAt = modifiedAt
    self.deviceName = deviceName
    self.baseWriteEtag = baseWriteEtag
  }
}

public struct FileProviderConflictServerVersion: Codable, Equatable, Sendable {
  public let relativePath: String?
  public let contentText: String?
  public let contentSha256: String?
  public let byteSize: Int64?
  public let writeEtag: String?
  public let modifiedAt: String?
  public let lastModifiedDeviceName: String?
  public let lastModifiedSource: String?

  public init(
    relativePath: String? = nil,
    contentText: String? = nil,
    contentSha256: String? = nil,
    byteSize: Int64? = nil,
    writeEtag: String? = nil,
    modifiedAt: String? = nil,
    lastModifiedDeviceName: String? = nil,
    lastModifiedSource: String? = nil
  ) {
    self.relativePath = relativePath
    self.contentText = contentText
    self.contentSha256 = contentSha256
    self.byteSize = byteSize
    self.writeEtag = writeEtag
    self.modifiedAt = modifiedAt
    self.lastModifiedDeviceName = lastModifiedDeviceName
    self.lastModifiedSource = lastModifiedSource
  }
}

/// Wire-compatible Swift representation of `FilesProviderConflictEnvelope`
/// defined in `mobile/src/files-provider/conflict-handoff-schema.ts`.
public struct FileProviderConflictEnvelope: Codable, Equatable, Sendable {
  public let schemaVersion: Int
  public let conflictId: String
  public let instanceUrl: String
  public let userId: String
  public let source: String
  public let conflictKind: FileProviderConflictKind
  public let mutationKind: FileProviderConflictMutationKind
  public let itemId: String
  public let itemKind: FileProviderConflictItemKind
  public let itemName: String
  public let itemPath: String?
  public let parentId: String?
  public let destinationId: String?
  public let previousName: String?
  public let mimeType: String?
  public let idempotencyKey: String
  public let createdAt: String
  public let localVersion: FileProviderConflictLocalVersion
  public let serverVersion: FileProviderConflictServerVersion?

  public init(
    schemaVersion: Int = FileProviderConstants.conflictHandoffSchemaVersion,
    conflictId: String,
    instanceUrl: String,
    userId: String,
    source: String = FileProviderConstants.conflictHandoffSource,
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    itemKind: FileProviderConflictItemKind,
    itemName: String,
    itemPath: String? = nil,
    parentId: String? = nil,
    destinationId: String? = nil,
    previousName: String? = nil,
    mimeType: String? = nil,
    idempotencyKey: String,
    createdAt: String,
    localVersion: FileProviderConflictLocalVersion,
    serverVersion: FileProviderConflictServerVersion? = nil
  ) {
    self.schemaVersion = schemaVersion
    self.conflictId = conflictId
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.source = source
    self.conflictKind = conflictKind
    self.mutationKind = mutationKind
    self.itemId = itemId
    self.itemKind = itemKind
    self.itemName = itemName
    self.itemPath = itemPath
    self.parentId = parentId
    self.destinationId = destinationId
    self.previousName = previousName
    self.mimeType = mimeType
    self.idempotencyKey = idempotencyKey
    self.createdAt = createdAt
    self.localVersion = localVersion
    self.serverVersion = serverVersion
  }
}

public struct FileProviderConflictWriteInput: Sendable {
  public let conflictId: String
  public let instanceUrl: String
  public let userId: String
  public let conflictKind: FileProviderConflictKind
  public let mutationKind: FileProviderConflictMutationKind
  public let itemId: String
  public let itemKind: FileProviderConflictItemKind
  public let itemName: String
  public let itemPath: String?
  public let parentId: String?
  public let destinationId: String?
  public let previousName: String?
  public let mimeType: String?
  public let idempotencyKey: String
  public let createdAt: String
  public let localSourceURL: URL?
  public let localExpectedSha256: String?
  public let localModifiedAt: String
  public let localDeviceName: String?
  public let localBaseWriteEtag: String?
  public let serverSourceURL: URL?
  public let serverWriteEtag: String?
  public let serverContentSha256: String?
  public let serverByteSize: Int64?
  public let serverModifiedAt: String?
  public let serverLastModifiedDeviceName: String?
  public let serverLastModifiedSource: String?

  public init(
    conflictId: String,
    instanceUrl: String,
    userId: String,
    conflictKind: FileProviderConflictKind,
    mutationKind: FileProviderConflictMutationKind,
    itemId: String,
    itemKind: FileProviderConflictItemKind,
    itemName: String,
    itemPath: String? = nil,
    parentId: String? = nil,
    destinationId: String? = nil,
    previousName: String? = nil,
    mimeType: String? = nil,
    idempotencyKey: String,
    createdAt: String,
    localSourceURL: URL? = nil,
    localExpectedSha256: String? = nil,
    localModifiedAt: String,
    localDeviceName: String? = nil,
    localBaseWriteEtag: String? = nil,
    serverSourceURL: URL? = nil,
    serverWriteEtag: String? = nil,
    serverContentSha256: String? = nil,
    serverByteSize: Int64? = nil,
    serverModifiedAt: String? = nil,
    serverLastModifiedDeviceName: String? = nil,
    serverLastModifiedSource: String? = nil
  ) {
    self.conflictId = conflictId
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.conflictKind = conflictKind
    self.mutationKind = mutationKind
    self.itemId = itemId
    self.itemKind = itemKind
    self.itemName = itemName
    self.itemPath = itemPath
    self.parentId = parentId
    self.destinationId = destinationId
    self.previousName = previousName
    self.mimeType = mimeType
    self.idempotencyKey = idempotencyKey
    self.createdAt = createdAt
    self.localSourceURL = localSourceURL
    self.localExpectedSha256 = localExpectedSha256
    self.localModifiedAt = localModifiedAt
    self.localDeviceName = localDeviceName
    self.localBaseWriteEtag = localBaseWriteEtag
    self.serverSourceURL = serverSourceURL
    self.serverWriteEtag = serverWriteEtag
    self.serverContentSha256 = serverContentSha256
    self.serverByteSize = serverByteSize
    self.serverModifiedAt = serverModifiedAt
    self.serverLastModifiedDeviceName = serverLastModifiedDeviceName
    self.serverLastModifiedSource = serverLastModifiedSource
  }
}

public struct FileProviderWrittenConflict: Equatable, Sendable {
  public let envelope: FileProviderConflictEnvelope
  public let envelopeURL: URL

  public init(envelope: FileProviderConflictEnvelope, envelopeURL: URL) {
    self.envelope = envelope
    self.envelopeURL = envelopeURL
  }
}

/// Pure-file, backup-excluded App Group conflict hand-off store shared with the main
/// Outpost mobile app (`mobile/src/files-provider/conflict-handoff-schema.ts`).
///
/// Layout inside `<AppGroupContainer>/outpost-files-provider-conflicts/`:
/// - `conflicts/<conflictId>.json` (atomically renamed from `.json.tmp`)
/// - `files/<conflictId>/local-<sanitizedFileName>` (atomically staged & SHA-256 verified)
/// - `files/<conflictId>/server-<sanitizedFileName>` (optional read-only server bytes)
public final class FileProviderConflictHandoffStore: @unchecked Sendable {
  public static let directoryName = FileProviderConstants.conflictHandoffDirectoryName
  public static let conflictsSubdir = "conflicts"
  public static let filesSubdir = "files"

  private static let validModifiedSources: Set<String> = [
    "drive", "mobile", "desktop", "web", "mcp", "server", "external",
  ]

  public let rootDirectoryURL: URL
  public var conflictsDirectoryURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.conflictsSubdir, isDirectory: true)
  }
  public var filesDirectoryURL: URL {
    rootDirectoryURL.appendingPathComponent(Self.filesSubdir, isDirectory: true)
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
  ) -> FileProviderConflictHandoffStore {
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
    return FileProviderConflictHandoffStore(
      rootDirectoryURL: base.appendingPathComponent(Self.directoryName, isDirectory: true)
    )
  }

  public func writeConflict(_ input: FileProviderConflictWriteInput) throws -> FileProviderWrittenConflict {
    let cleanConflictId = Self.sanitizeConflictId(input.conflictId)
    guard !cleanConflictId.isEmpty else {
      throw FileProviderError.localIOError("Conflict ID must not be empty.")
    }
    guard let normalizedOrigin = Self.normalizeHttpsOrigin(input.instanceUrl) else {
      throw FileProviderError.localIOError("Conflict hand-off requires a valid https:// instanceUrl.")
    }
    let cleanUserId = input.userId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanUserId.isEmpty else {
      throw FileProviderError.localIOError("Conflict hand-off requires a non-empty userId.")
    }
    let cleanItemId = input.itemId.trimmingCharacters(in: .whitespacesAndNewlines)
    let cleanItemName = input.itemName.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanItemId.isEmpty, !cleanItemName.isEmpty else {
      throw FileProviderError.localIOError("Conflict hand-off requires non-empty itemId and itemName.")
    }
    let cleanKey = input.idempotencyKey.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !cleanKey.isEmpty else {
      throw FileProviderError.localIOError("Conflict hand-off requires a non-empty idempotencyKey.")
    }

    lock.lock()
    defer { lock.unlock() }

    try ensureDirectoryLocked(rootDirectoryURL)
    try ensureDirectoryLocked(conflictsDirectoryURL)

    let sanitizedName = Self.sanitizeFileSegment(cleanItemName)
    let conflictFilesDir = filesDirectoryURL.appendingPathComponent(cleanConflictId, isDirectory: true)
    let finalURL = conflictsDirectoryURL.appendingPathComponent("\(cleanConflictId).json", isDirectory: false)
    let tmpURL = conflictsDirectoryURL.appendingPathComponent("\(cleanConflictId).json.tmp", isDirectory: false)
    let filesDirPreExisted = FileManager.default.fileExists(atPath: conflictFilesDir.path)

    var committed = false
    defer {
      if !committed {
        try? FileManager.default.removeItem(at: tmpURL)
        if !filesDirPreExisted {
          try? FileManager.default.removeItem(at: conflictFilesDir)
        }
      }
    }

    // 1. Stage local bytes BEFORE writing JSON envelope so the main app never observes
    //    an envelope pointing at missing or half-written bytes.
    var localRelPath: String?
    var localSha256: String?
    var localByteSize: Int64?
    var localPreviewText: String?

    if let localSourceURL = input.localSourceURL {
      try ensureDirectoryLocked(filesDirectoryURL)
      try ensureDirectoryLocked(conflictFilesDir)
      let fileName = "local-\(sanitizedName)"
      let destURL = conflictFilesDir.appendingPathComponent(fileName, isDirectory: false)
      let staged = try stageFileAtomicallyWithSHA256(
        from: localSourceURL,
        to: destURL,
        expectedSha256: input.localExpectedSha256
      )
      localRelPath = "\(Self.filesSubdir)/\(cleanConflictId)/\(fileName)"
      localSha256 = staged.sha256Hex
      localByteSize = staged.byteSize
      localPreviewText = Self.readTextPreviewIfEligible(
        at: destURL,
        byteSize: staged.byteSize,
        mimeType: input.mimeType,
        fileName: cleanItemName
      )
    }

    // 2. Stage optional server bytes.
    var serverRelPath: String?
    var serverSha256 = Self.cleanOptionalLower(input.serverContentSha256)
    var serverByteSize = input.serverByteSize
    var serverPreviewText: String?

    if let serverSourceURL = input.serverSourceURL {
      try ensureDirectoryLocked(filesDirectoryURL)
      try ensureDirectoryLocked(conflictFilesDir)
      let fileName = "server-\(sanitizedName)"
      let destURL = conflictFilesDir.appendingPathComponent(fileName, isDirectory: false)
      let staged = try stageFileAtomicallyWithSHA256(
        from: serverSourceURL,
        to: destURL,
        expectedSha256: nil
      )
      serverRelPath = "\(Self.filesSubdir)/\(cleanConflictId)/\(fileName)"
      if serverSha256 == nil {
        serverSha256 = staged.sha256Hex
      }
      if serverByteSize == nil {
        serverByteSize = staged.byteSize
      }
      serverPreviewText = Self.readTextPreviewIfEligible(
        at: destURL,
        byteSize: staged.byteSize,
        mimeType: input.mimeType,
        fileName: cleanItemName
      )
    }

    let localVersion = FileProviderConflictLocalVersion(
      relativePath: localRelPath,
      contentText: localPreviewText,
      contentSha256: localSha256,
      byteSize: localByteSize,
      modifiedAt: input.localModifiedAt,
      deviceName: Self.cleanOptional(input.localDeviceName),
      baseWriteEtag: FileProviderItemMetadata.normalizedStrongETag(input.localBaseWriteEtag)
    )

    let normalizedServerSource: String? = {
      guard let raw = Self.cleanOptionalLower(input.serverLastModifiedSource),
            Self.validModifiedSources.contains(raw) else {
        return nil
      }
      return raw
    }()

    let hasServerVersion =
      serverRelPath != nil ||
      serverSha256 != nil ||
      serverByteSize != nil ||
      FileProviderItemMetadata.normalizedStrongETag(input.serverWriteEtag) != nil ||
      Self.cleanOptional(input.serverModifiedAt) != nil ||
      Self.cleanOptional(input.serverLastModifiedDeviceName) != nil ||
      normalizedServerSource != nil

    let serverVersion: FileProviderConflictServerVersion? = hasServerVersion
      ? FileProviderConflictServerVersion(
          relativePath: serverRelPath,
          contentText: serverPreviewText,
          contentSha256: serverSha256,
          byteSize: serverByteSize,
          writeEtag: FileProviderItemMetadata.normalizedStrongETag(input.serverWriteEtag),
          modifiedAt: Self.cleanOptional(input.serverModifiedAt),
          lastModifiedDeviceName: Self.cleanOptional(input.serverLastModifiedDeviceName),
          lastModifiedSource: normalizedServerSource
        )
      : nil

    let envelope = FileProviderConflictEnvelope(
      conflictId: cleanConflictId,
      instanceUrl: normalizedOrigin,
      userId: cleanUserId,
      conflictKind: input.conflictKind,
      mutationKind: input.mutationKind,
      itemId: cleanItemId,
      itemKind: input.itemKind,
      itemName: cleanItemName,
      itemPath: Self.cleanOptional(input.itemPath),
      parentId: Self.cleanOptional(input.parentId),
      destinationId: Self.cleanOptional(input.destinationId),
      previousName: Self.cleanOptional(input.previousName),
      mimeType: Self.cleanOptional(input.mimeType),
      idempotencyKey: cleanKey,
      createdAt: input.createdAt,
      localVersion: localVersion,
      serverVersion: serverVersion
    )

    // 3. Atomic JSON hand-off: write to `conflicts/<conflictId>.json.tmp` and POSIX rename
    //    to `conflicts/<conflictId>.json` so the main app never observes a partial file.
    let encoded = try encoder.encode(envelope)
    try encoded.write(to: tmpURL, options: [.completeFileProtectionUntilFirstUserAuthentication])
    FileProviderStateStore.excludeFromBackup(tmpURL)
    try atomicRename(from: tmpURL, to: finalURL)
    FileProviderStateStore.excludeFromBackup(finalURL)
    committed = true

    return FileProviderWrittenConflict(envelope: envelope, envelopeURL: finalURL)
  }

  public func listConflictEnvelopes() -> [FileProviderConflictEnvelope] {
    lock.lock()
    defer { lock.unlock() }
    let fm = FileManager.default
    guard let entries = try? fm.contentsOfDirectory(
      at: conflictsDirectoryURL,
      includingPropertiesForKeys: nil,
      options: [.skipsHiddenFiles]
    ) else {
      return []
    }
    let decoded = entries
      .filter { $0.pathExtension == "json" }
      .compactMap { url -> FileProviderConflictEnvelope? in
        guard let data = try? Data(contentsOf: url) else { return nil }
        return try? decoder.decode(FileProviderConflictEnvelope.self, from: data)
      }
    return decoded.sorted { lhs, rhs in
      if lhs.createdAt != rhs.createdAt {
        return lhs.createdAt < rhs.createdAt
      }
      return lhs.conflictId < rhs.conflictId
    }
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

  // MARK: - Private Helpers

  private func stageFileAtomicallyWithSHA256(
    from sourceURL: URL,
    to destinationURL: URL,
    expectedSha256: String?
  ) throws -> (byteSize: Int64, sha256Hex: String) {
    let fm = FileManager.default
    let tmpURL = destinationURL.appendingPathExtension("tmp")
    if fm.fileExists(atPath: tmpURL.path) {
      try? fm.removeItem(at: tmpURL)
    }

    guard fm.createFile(atPath: tmpURL.path, contents: nil, attributes: [
      .protectionKey: FileProtectionType.completeUntilFirstUserAuthentication,
    ]) else {
      throw FileProviderError.localIOError("Could not create temporary conflict staging file.")
    }

    var succeeded = false
    defer {
      if !succeeded {
        try? fm.removeItem(at: tmpURL)
      }
    }

    let reader = try FileHandle(forReadingFrom: sourceURL)
    defer { try? reader.close() }
    let writer = try FileHandle(forWritingTo: tmpURL)
    defer { try? writer.close() }

    var hasher = SHA256()
    var totalBytes: Int64 = 0
    while true {
      let chunk = try reader.read(upToCount: FileProviderByteComparator.chunkSize) ?? Data()
      if chunk.isEmpty {
        break
      }
      hasher.update(data: chunk)
      try writer.write(contentsOf: chunk)
      totalBytes += Int64(chunk.count)
    }
    try writer.synchronize()

    let computedSha = hasher.finalize().map { String(format: "%02x", $0) }.joined()
    if let expected = Self.cleanOptionalLower(expectedSha256), expected != computedSha {
      throw FileProviderError.localIOError(
        "Staged conflict file SHA-256 mismatch (expected \(expected), got \(computedSha))."
      )
    }

    FileProviderStateStore.excludeFromBackup(tmpURL)
    try atomicRename(from: tmpURL, to: destinationURL)
    FileProviderStateStore.excludeFromBackup(destinationURL)
    succeeded = true
    return (totalBytes, computedSha)
  }

  private func atomicRename(from tmpURL: URL, to destinationURL: URL) throws {
    let rc = Foundation.rename(tmpURL.path, destinationURL.path)
    if rc != 0 {
      let errCode = errno
      let message = String(cString: strerror(errCode))
      throw FileProviderError.localIOError("Atomic rename failed: \(message)")
    }
  }

  private func ensureDirectoryLocked(_ url: URL) throws {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    FileProviderStateStore.excludeFromBackup(url)
  }

  public static func deterministicConflictId(from idempotencyKey: String, suffix: String? = nil) -> String {
    let raw = suffix.map { "\(idempotencyKey)|\($0)" } ?? idempotencyKey
    let digest = SHA256.hash(data: Data(raw.utf8))
    let hex = digest.map { String(format: "%02x", $0) }.joined()
    return "fp_\(hex.prefix(32))"
  }

  public static func sanitizeFileSegment(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let forbidden = CharacterSet(charactersIn: "/\\:*?\"<>|")
      .union(CharacterSet(charactersIn: UnicodeScalar(0)...UnicodeScalar(0x1F)))
    var cleaned = ""
    cleaned.reserveCapacity(trimmed.count)
    for scalar in trimmed.unicodeScalars {
      if forbidden.contains(scalar) {
        cleaned.append("_")
      } else {
        cleaned.unicodeScalars.append(scalar)
      }
    }
    while cleaned.hasPrefix(".") {
      cleaned.removeFirst()
    }
    // Truncate by UTF-8 byte count (<= 120 bytes) so multibyte filenames with
    // `local-`/`server-` prefix and `.tmp` suffix never exceed the 255-byte APFS limit.
    if cleaned.utf8.count > 120 {
      var truncated = ""
      var byteCount = 0
      for ch in cleaned {
        let chBytes = ch.utf8.count
        if byteCount + chBytes > 120 {
          break
        }
        truncated.append(ch)
        byteCount += chBytes
      }
      cleaned = truncated
    }
    return cleaned.isEmpty ? "file" : cleaned
  }

  private static func sanitizeConflictId(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    let allowed = CharacterSet(charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._-")
    var filtered = String(trimmed.unicodeScalars.filter { allowed.contains($0) })
    while let first = filtered.first, first == "." || first == "_" || first == "-" {
      filtered.removeFirst()
    }
    if filtered.count > 128 {
      filtered = String(filtered.prefix(128))
    }
    return filtered
  }

  private static func normalizeHttpsOrigin(_ raw: String) -> String? {
    guard let normalized = FileProviderInstanceURLResolver.normalizeOrigin(raw) else {
      return nil
    }
    // `parseFilesProviderConflictEnvelope` in mobile/src/files-provider/conflict-handoff-schema.ts
    // requires an `https://` origin.
    if normalized.hasPrefix("https://") {
      return normalized
    }
    return nil
  }

  private static func readTextPreviewIfEligible(
    at url: URL,
    byteSize: Int64,
    mimeType: String?,
    fileName: String
  ) -> String? {
    guard byteSize <= FileProviderConstants.conflictTextPreviewMaxBytes else {
      return nil
    }
    guard isLikelyText(mimeType: mimeType, fileName: fileName) else {
      return nil
    }
    guard let data = try? Data(contentsOf: url) else {
      return nil
    }
    return String(data: data, encoding: .utf8)
  }

  private static func isLikelyText(mimeType: String?, fileName: String) -> Bool {
    let mime = (mimeType ?? "").trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if mime.hasPrefix("text/")
      || mime == "application/json"
      || mime == "application/xml"
      || mime == "application/javascript"
      || mime == "application/x-yaml"
      || mime == "application/yaml"
    {
      return true
    }
    let ext = (fileName as NSString).pathExtension.lowercased()
    let textExts: Set<String> = [
      "md", "markdown", "txt", "csv", "tsv", "json", "yml", "yaml",
      "toml", "xml", "htm", "html", "css", "js", "ts", "tsx", "jsx",
      "go", "rs", "py", "sh", "ini", "cfg", "log",
    ]
    return textExts.contains(ext)
  }

  private static func cleanOptional(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    return trimmed
  }

  private static func cleanOptionalLower(_ raw: String?) -> String? {
    cleanOptional(raw)?.lowercased()
  }
}

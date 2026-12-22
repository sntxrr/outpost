import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct ShareHandoffStagedFile: Codable, Equatable, Sendable {
  public let relativePath: String
  public let fileName: String
  public let mimeType: String?
  public let byteSize: Int64?

  public init(
    relativePath: String,
    fileName: String,
    mimeType: String? = nil,
    byteSize: Int64? = nil
  ) {
    self.relativePath = relativePath
    self.fileName = fileName
    self.mimeType = mimeType
    self.byteSize = byteSize
  }
}

public struct ShareHandoffDriveUploadPayload: Codable, Equatable, Sendable {
  public let files: [ShareHandoffStagedFile]
  public let parentId: String?
  public let nativeTransferIds: [String]?

  public init(
    files: [ShareHandoffStagedFile],
    parentId: String? = nil,
    nativeTransferIds: [String]? = nil
  ) {
    self.files = files
    self.parentId = parentId
    self.nativeTransferIds = (nativeTransferIds?.isEmpty == false) ? nativeTransferIds : nil
  }
}

public struct ShareHandoffScratchpadAppendPayload: Codable, Equatable, Sendable {
  public let text: String
  public let sourceUrl: String?

  public init(text: String, sourceUrl: String? = nil) {
    self.text = text
    self.sourceUrl = sourceUrl
  }
}

public struct ShareHandoffNewNotePayload: Codable, Equatable, Sendable {
  public let title: String?
  public let content: String
  public let parentId: String?

  public init(title: String? = nil, content: String, parentId: String? = nil) {
    self.title = title
    self.content = content
    self.parentId = parentId
  }
}

public struct ShareHandoffQuickTaskPayload: Codable, Equatable, Sendable {
  public let title: String
  public let description: String?
  public let columnId: String?

  public init(title: String, description: String? = nil, columnId: String? = nil) {
    self.title = title
    self.description = description
    self.columnId = columnId
  }
}

public struct ShareHandoffMailComposePayload: Codable, Equatable, Sendable {
  public let subject: String?
  public let body: String?
  public let to: [String]?
  public let files: [ShareHandoffStagedFile]?

  public init(
    subject: String? = nil,
    body: String? = nil,
    to: [String]? = nil,
    files: [ShareHandoffStagedFile]? = nil
  ) {
    self.subject = subject
    self.body = body
    self.to = (to?.isEmpty == false) ? to : nil
    self.files = (files?.isEmpty == false) ? files : nil
  }
}

public struct ShareHandoffOpenWorkspaceUrlPayload: Codable, Equatable, Sendable {
  public let url: String
  public let path: String?

  public init(url: String, path: String? = nil) {
    self.url = url
    self.path = path
  }
}

public struct ShareHandoffWebcalSubscribePayload: Codable, Equatable, Sendable {
  public let url: String
  public let initialName: String?

  public init(url: String, initialName: String? = nil) {
    self.url = url
    self.initialName = initialName
  }
}

public struct ShareHandoffImportFilePayload: Codable, Equatable, Sendable {
  public let file: ShareHandoffStagedFile

  public init(file: ShareHandoffStagedFile) {
    self.file = file
  }
}

public struct ShareHandoffEnvelope<Payload: Codable & Sendable>: Codable, Sendable {
  public let schemaVersion: Int
  public let captureId: String
  public let instanceUrl: String
  public let userId: String
  public let createdAt: String
  public let idempotencyKey: String
  public let sourcePlatform: String
  public let kind: ShareHandoffKind
  public let payload: Payload

  public init(
    captureId: String,
    instanceUrl: String,
    userId: String,
    createdAt: String,
    idempotencyKey: String,
    kind: ShareHandoffKind,
    payload: Payload
  ) {
    self.schemaVersion = 1
    self.captureId = captureId
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.createdAt = createdAt
    self.idempotencyKey = idempotencyKey
    self.sourcePlatform = "ios"
    self.kind = kind
    self.payload = payload
  }
}

public struct StagedHandoffFileHandle: Equatable, Sendable {
  public let file: ShareHandoffStagedFile
  public let destinationURL: URL
  public let byteSize: Int64

  public init(file: ShareHandoffStagedFile, destinationURL: URL, byteSize: Int64) {
    self.file = file
    self.destinationURL = destinationURL
    self.byteSize = byteSize
  }
}

public enum ShareHandoffError: Error, LocalizedError, Equatable {
  case missingUserId
  case missingRequiredInput(String)
  case invalidSourceFile(String)

  public var errorDescription: String? {
    switch self {
    case .missingUserId:
      return "Open Outpost to finish signing in before sharing."
    case .missingRequiredInput(let message):
      return message
    case .invalidSourceFile(let name):
      return "Could not stage shared file \"\(name)\"."
    }
  }
}

/// Writes backup-excluded unique-ID capture files (`captures/<captureId>.json`
/// atomically via `.tmp` rename) and durable staged file copies
/// (`files/<captureId>/<sanitizedFileName>`) matching `#1241`'s exact JSON contract.
public final class ShareHandoffWriter: @unchecked Sendable {
  public static let capturesSubdir = "captures"
  public static let filesSubdir = "files"

  public let handoffRootURL: URL
  private let fileManager: FileManager
  private let encoder: JSONEncoder

  public var capturesDirURL: URL {
    handoffRootURL.appendingPathComponent(Self.capturesSubdir, isDirectory: true)
  }

  public var filesDirURL: URL {
    handoffRootURL.appendingPathComponent(Self.filesSubdir, isDirectory: true)
  }

  public init(handoffRootURL: URL, fileManager: FileManager = .default) {
    self.handoffRootURL = handoffRootURL
    self.fileManager = fileManager
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
  }

  public static func makeCaptureId() -> String {
    "cap_\(UUID().uuidString.lowercased())"
  }

  public static func makeIdempotencyKey() -> String {
    UUID().uuidString.lowercased()
  }

  /// Extracts a safe leaf filename, stripping path components, traversal segments,
  /// control characters, and reserved names.
  public static func sanitizeFileName(_ raw: String) -> String {
    let normalizedSlashes = raw.replacingOccurrences(of: "\\", with: "/")
    let leaf = (normalizedSlashes as NSString).lastPathComponent
    let cleaned = leaf
      .replacingOccurrences(of: "\u{0}", with: "")
      .replacingOccurrences(of: "\r", with: "")
      .replacingOccurrences(of: "\n", with: "")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "\\", with: "_")
      .trimmingCharacters(in: .whitespacesAndNewlines)
    if cleaned.isEmpty || cleaned == "." || cleaned == ".." {
      return "shared-file.bin"
    }
    return String(cleaned.prefix(200))
  }

  /// Stages one or more input files into `<handoffRoot>/files/<captureId>/<sanitizedFileName>`,
  /// deduplicating colliding filenames within the same capture.
  public func stageFiles(
    _ inputFiles: [ShareInputFile],
    captureId: String
  ) throws -> [StagedHandoffFileHandle] {
    guard !inputFiles.isEmpty else { return [] }
    let captureFilesDir = filesDirURL.appendingPathComponent(captureId, isDirectory: true)
    try ensureBackupExcludedDirectory(handoffRootURL)
    try ensureBackupExcludedDirectory(filesDirURL)
    try ensureBackupExcludedDirectory(captureFilesDir)

    var usedNames = Set<String>()
    var staged: [StagedHandoffFileHandle] = []

    for input in inputFiles {
      let baseSanitized = Self.sanitizeFileName(input.fileName)
      let uniqueName = deduplicateFileName(baseSanitized, used: &usedNames)
      let destURL = captureFilesDir.appendingPathComponent(uniqueName, isDirectory: false)
      if fileManager.fileExists(atPath: destURL.path) {
        try fileManager.removeItem(at: destURL)
      }

      let didAccess = input.url.startAccessingSecurityScopedResource()
      defer {
        if didAccess {
          input.url.stopAccessingSecurityScopedResource()
        }
      }

      guard fileManager.fileExists(atPath: input.url.path) else {
        throw ShareHandoffError.invalidSourceFile(input.fileName)
      }
      try fileManager.copyItem(at: input.url, to: destURL)
      try? fileManager.setAttributes(
        [.protectionKey: FileProtectionType.completeUntilFirstUserAuthentication],
        ofItemAtPath: destURL.path
      )
      excludeFromBackup(destURL)

      let measuredSize: Int64
      if let attrs = try? fileManager.attributesOfItem(atPath: destURL.path),
         let num = attrs[.size] as? NSNumber {
        measuredSize = num.int64Value
      } else {
        measuredSize = max(input.byteSize ?? 0, 0)
      }

      let relPath = "\(Self.filesSubdir)/\(captureId)/\(uniqueName)"
      let stagedFile = ShareHandoffStagedFile(
        relativePath: relPath,
        fileName: uniqueName,
        mimeType: input.mimeType,
        byteSize: measuredSize
      )
      staged.append(
        StagedHandoffFileHandle(
          file: stagedFile,
          destinationURL: destURL,
          byteSize: measuredSize
        )
      )
    }

    return staged
  }

  public func removeStagedFile(_ handle: StagedHandoffFileHandle) {
    try? fileManager.removeItem(at: handle.destinationURL)
    let parentDir = handle.destinationURL.deletingLastPathComponent()
    if let remaining = try? fileManager.contentsOfDirectory(atPath: parentDir.path),
       remaining.isEmpty {
      try? fileManager.removeItem(at: parentDir)
    }
  }

  /// Atomically writes `captures/<captureId>.json` via `captures/<captureId>.json.tmp`
  /// followed by rename so foreground ingestion never observes a partial file.
  @discardableResult
  public func writeCapture<Payload: Codable & Sendable>(
    _ envelope: ShareHandoffEnvelope<Payload>
  ) throws -> URL {
    try ensureBackupExcludedDirectory(handoffRootURL)
    try ensureBackupExcludedDirectory(capturesDirURL)

    let data = try encoder.encode(envelope)
    let finalURL = capturesDirURL.appendingPathComponent("\(envelope.captureId).json", isDirectory: false)
    let tempURL = capturesDirURL.appendingPathComponent("\(envelope.captureId).json.tmp", isDirectory: false)

    if fileManager.fileExists(atPath: tempURL.path) {
      try? fileManager.removeItem(at: tempURL)
    }
    try data.write(to: tempURL, options: [.completeFileProtectionUntilFirstUserAuthentication])
    excludeFromBackup(tempURL)

    if fileManager.fileExists(atPath: finalURL.path) {
      try fileManager.removeItem(at: finalURL)
    }
    try fileManager.moveItem(at: tempURL, to: finalURL)
    excludeFromBackup(finalURL)
    return finalURL
  }

  private func deduplicateFileName(_ baseName: String, used: inout Set<String>) -> String {
    let lower = baseName.lowercased()
    if !used.contains(lower) {
      used.insert(lower)
      return baseName
    }
    let ns = baseName as NSString
    let ext = ns.pathExtension
    let stem = ext.isEmpty ? baseName : ns.deletingPathExtension
    var counter = 2
    while true {
      let candidate = ext.isEmpty ? "\(stem)-\(counter)" : "\(stem)-\(counter).\(ext)"
      let candidateLower = candidate.lowercased()
      if !used.contains(candidateLower) {
        used.insert(candidateLower)
        return candidate
      }
      counter += 1
    }
  }

  private func ensureBackupExcludedDirectory(_ url: URL) throws {
    try fileManager.createDirectory(at: url, withIntermediateDirectories: true)
    excludeFromBackup(url)
  }

  private func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }
}

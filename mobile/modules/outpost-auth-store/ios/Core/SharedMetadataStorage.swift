import Foundation

/// Non-auth server capability snapshot shared with native extensions (Share Extension,
/// File Provider) in a separate backup-excluded file. Never determines sign-in state.
public struct SharedCapabilitiesMetadata: Codable, Equatable, Sendable {
  public let instanceUrl: String
  public let capabilities: [String]
  public let serverVersion: String?
  public let updatedAt: String

  public init(
    instanceUrl: String,
    capabilities: [String],
    serverVersion: String? = nil,
    updatedAt: String
  ) {
    self.instanceUrl = instanceUrl
    self.capabilities = Array(Set(capabilities)).sorted()
    self.serverVersion = serverVersion
    self.updatedAt = updatedAt
  }

  public func hasCapability(_ capability: String) -> Bool {
    capabilities.contains(capability)
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "instanceUrl": instanceUrl,
      "capabilities": capabilities,
      "updatedAt": updatedAt,
    ]
    if let serverVersion {
      dict["serverVersion"] = serverVersion
    }
    return dict
  }

  public static func fromDictionary(_ dict: [String: Any]) -> SharedCapabilitiesMetadata? {
    guard let instanceUrl = dict["instanceUrl"] as? String, !instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return nil
    }
    let caps = (dict["capabilities"] as? [String]) ?? []
    let serverVersion = (dict["serverVersion"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let updatedAt = (dict["updatedAt"] as? String) ?? OutpostAuthStoreCore.formatISO8601(Date())
    return SharedCapabilitiesMetadata(
      instanceUrl: instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines),
      capabilities: caps,
      serverVersion: (serverVersion?.isEmpty == false) ? serverVersion : nil,
      updatedAt: updatedAt
    )
  }
}

/// Non-auth App Lock state mirrored to extensions so Share Sheet can hide Drive folder
/// names behind biometric unlock when App Lock is enabled. Never determines sign-in state.
public struct SharedAppLockMetadata: Codable, Equatable, Sendable {
  public let appLockEnabled: Bool
  public let updatedAt: String?

  public init(appLockEnabled: Bool, updatedAt: String? = nil) {
    self.appLockEnabled = appLockEnabled
    self.updatedAt = updatedAt
  }

  public static let disabled = SharedAppLockMetadata(appLockEnabled: false)

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = ["appLockEnabled": appLockEnabled]
    if let updatedAt {
      dict["updatedAt"] = updatedAt
    }
    return dict
  }

  public static func fromDictionary(_ dict: [String: Any]) -> SharedAppLockMetadata? {
    guard let enabled = dict["appLockEnabled"] as? Bool else {
      return nil
    }
    let updatedAt = dict["updatedAt"] as? String
    return SharedAppLockMetadata(appLockEnabled: enabled, updatedAt: updatedAt)
  }
}

public struct SharedDriveFolderEntry: Codable, Equatable, Sendable {
  public let id: String
  public let name: String
  public let parentId: String?
  public let path: String?

  public init(id: String, name: String, parentId: String? = nil, path: String? = nil) {
    self.id = id
    self.name = name
    self.parentId = parentId
    self.path = path
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "id": id,
      "name": name,
    ]
    if let parentId {
      dict["parentId"] = parentId
    }
    if let path {
      dict["path"] = path
    }
    return dict
  }

  public static func fromDictionary(_ dict: [String: Any]) -> SharedDriveFolderEntry? {
    guard
      let id = dict["id"] as? String, !id.isEmpty,
      let name = dict["name"] as? String, !name.isEmpty
    else {
      return nil
    }
    let parentId = (dict["parentId"] as? String)?.isEmpty == false ? (dict["parentId"] as? String) : nil
    let path = (dict["path"] as? String)?.isEmpty == false ? (dict["path"] as? String) : nil
    return SharedDriveFolderEntry(id: id, name: name, parentId: parentId, path: path)
  }
}

/// Non-auth Drive folder tree snapshot maintained by the main app for Share Sheet folder
/// picking without extensions ever opening app-private SQLite databases (ADR-0036).
public struct SharedDriveFolderSnapshot: Codable, Equatable, Sendable {
  public let instanceUrl: String
  public let userId: String?
  public let folders: [SharedDriveFolderEntry]
  public let lastUsedFolderId: String?
  public let updatedAt: String

  public init(
    instanceUrl: String,
    userId: String? = nil,
    folders: [SharedDriveFolderEntry],
    lastUsedFolderId: String? = nil,
    updatedAt: String
  ) {
    self.instanceUrl = instanceUrl
    let trimmedUser = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.userId = (trimmedUser?.isEmpty == false) ? trimmedUser : nil
    self.folders = folders
    let trimmedLast = lastUsedFolderId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.lastUsedFolderId = (trimmedLast?.isEmpty == false) ? trimmedLast : nil
    self.updatedAt = updatedAt
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "instanceUrl": instanceUrl,
      "folders": folders.map { $0.toDictionary() },
      "updatedAt": updatedAt,
    ]
    if let userId {
      dict["userId"] = userId
    }
    if let lastUsedFolderId {
      dict["lastUsedFolderId"] = lastUsedFolderId
    }
    return dict
  }

  public static func fromDictionary(_ dict: [String: Any]) -> SharedDriveFolderSnapshot? {
    guard let instanceUrl = dict["instanceUrl"] as? String, !instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      return nil
    }
    let rawFolders = (dict["folders"] as? [[String: Any]]) ?? []
    let folders = rawFolders.compactMap(SharedDriveFolderEntry.fromDictionary)
    let userId = (dict["userId"] as? String) ?? (dict["user_id"] as? String)
    let lastUsedFolderId = dict["lastUsedFolderId"] as? String
    let updatedAt = (dict["updatedAt"] as? String) ?? OutpostAuthStoreCore.formatISO8601(Date())
    return SharedDriveFolderSnapshot(
      instanceUrl: instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines),
      userId: userId,
      folders: folders,
      lastUsedFolderId: lastUsedFolderId,
      updatedAt: updatedAt
    )
  }
}

public protocol SharedMetadataStorage: Sendable {
  func readCapabilities() -> SharedCapabilitiesMetadata?
  func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws
  func readAppLock() -> SharedAppLockMetadata
  func writeAppLock(_ metadata: SharedAppLockMetadata) throws
  func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot?
  func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws
  func clearShareHandoff() throws
  func clearAll() throws
}

public final class NoOpSharedMetadataStorage: SharedMetadataStorage, @unchecked Sendable {
  public init() {}
  public func readCapabilities() -> SharedCapabilitiesMetadata? { nil }
  public func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {}
  public func readAppLock() -> SharedAppLockMetadata { .disabled }
  public func writeAppLock(_ metadata: SharedAppLockMetadata) throws {}
  public func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot? { nil }
  public func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {}
  public func clearShareHandoff() throws {}
  public func clearAll() throws {}
}

/// Persists non-auth shared metadata in dedicated backup-excluded JSON files under
/// the App Group container (`outpost-shared-meta/`). Completely separate from
/// `outpost-signed-in-marker.json`; never determines sign-in state and wiped on sign-out.
public final class FileSharedMetadataStorage: SharedMetadataStorage, @unchecked Sendable {
  public static let directoryName = "outpost-shared-meta"
  public static let shareHandoffDirectoryName = "outpost-handoff"
  public static let capabilitiesFilename = "capabilities.json"
  public static let appLockFilename = "app-lock.json"
  public static let driveFoldersFilename = "drive-folders.json"

  public let directoryURL: URL
  public let shareHandoffDirectoryURL: URL?
  public var capabilitiesFileURL: URL {
    directoryURL.appendingPathComponent(Self.capabilitiesFilename, isDirectory: false)
  }
  public var appLockFileURL: URL {
    directoryURL.appendingPathComponent(Self.appLockFilename, isDirectory: false)
  }
  public var driveFoldersFileURL: URL {
    directoryURL.appendingPathComponent(Self.driveFoldersFilename, isDirectory: false)
  }

  private let lock = NSLock()
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(directoryURL: URL, shareHandoffDirectoryURL: URL? = nil) {
    self.directoryURL = directoryURL
    self.shareHandoffDirectoryURL = shareHandoffDirectoryURL
    let encoder = JSONEncoder()
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    self.decoder = JSONDecoder()
  }

  public func readCapabilities() -> SharedCapabilitiesMetadata? {
    lock.lock()
    defer { lock.unlock() }
    return readJSON(SharedCapabilitiesMetadata.self, from: capabilitiesFileURL)
  }

  public func writeCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    try writeJSON(metadata, to: capabilitiesFileURL)
  }

  public func readAppLock() -> SharedAppLockMetadata {
    lock.lock()
    defer { lock.unlock() }
    return readJSON(SharedAppLockMetadata.self, from: appLockFileURL) ?? .disabled
  }

  public func writeAppLock(_ metadata: SharedAppLockMetadata) throws {
    lock.lock()
    defer { lock.unlock() }
    try writeJSON(metadata, to: appLockFileURL)
  }

  public func readDriveFolderSnapshot() -> SharedDriveFolderSnapshot? {
    lock.lock()
    defer { lock.unlock() }
    return readJSON(SharedDriveFolderSnapshot.self, from: driveFoldersFileURL)
  }

  public func writeDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {
    lock.lock()
    defer { lock.unlock() }
    try writeJSON(snapshot, to: driveFoldersFileURL)
  }

  public func clearShareHandoff() throws {
    lock.lock()
    defer { lock.unlock() }
    try removeShareHandoffLocked()
  }

  public func clearAll() throws {
    lock.lock()
    defer { lock.unlock() }
    let fileManager = FileManager.default
    var firstError: Error?
    for fileURL in [capabilitiesFileURL, appLockFileURL, driveFoldersFileURL] {
      guard fileManager.fileExists(atPath: fileURL.path) else { continue }
      do {
        try fileManager.removeItem(at: fileURL)
      } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
        continue
      } catch {
        if firstError == nil {
          firstError = error
        }
      }
    }
    do {
      try removeShareHandoffLocked()
    } catch {
      if firstError == nil {
        firstError = error
      }
    }
    if let firstError {
      throw firstError
    }
  }

  private func removeShareHandoffLocked() throws {
    guard let handoffURL = shareHandoffDirectoryURL else { return }
    let fileManager = FileManager.default
    guard fileManager.fileExists(atPath: handoffURL.path) else { return }
    do {
      try fileManager.removeItem(at: handoffURL)
    } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
      return
    }
  }

  private func readJSON<T: Decodable>(_ type: T.Type, from url: URL) -> T? {
    guard let data = try? Data(contentsOf: url) else {
      return nil
    }
    return try? decoder.decode(type, from: data)
  }

  private func writeJSON<T: Encodable>(_ value: T, to url: URL) throws {
    let fileManager = FileManager.default
    try fileManager.createDirectory(at: directoryURL, withIntermediateDirectories: true)
    excludeURLFromBackup(directoryURL)
    let data = try encoder.encode(value)
    try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    excludeURLFromBackup(url)
  }
}

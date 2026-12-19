import Foundation

public protocol SignInMarkerStorage: Sendable {
  func read() -> SignInMarker
  func write(_ marker: SignInMarker) throws
  func clear() throws
}

public protocol InstallMarkerStorage: Sendable {
  func exists() -> Bool
  func write() throws
}

/// Persists the non-secret shared sign-in marker (ADR-0036) in the App Group
/// shared container so future native extensions (Share Extension, Notification
/// Service Extension, File Provider, and OutpostAuthRefreshHelper) can check
/// sign-in status without opening SQLite or reading credentials.
public final class FileSignInMarkerStorage: SignInMarkerStorage, @unchecked Sendable {
  public let fileURL: URL

  public init(fileURL: URL) {
    self.fileURL = fileURL
  }

  public convenience init(directoryURL: URL, filename: String = "outpost-signed-in-marker.json") {
    self.init(fileURL: directoryURL.appendingPathComponent(filename, isDirectory: false))
  }

  public func read() -> SignInMarker {
    guard let data = try? Data(contentsOf: fileURL) else {
      return .signedOut
    }
    guard let marker = try? JSONDecoder().decode(SignInMarker.self, from: data), marker.signedIn else {
      return .signedOut
    }
    return marker
  }

  public func write(_ marker: SignInMarker) throws {
    let fileManager = FileManager.default
    let parentDir = fileURL.deletingLastPathComponent()
    try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
    excludeURLFromBackup(parentDir)

    let data = try JSONEncoder().encode(marker)
    try data.write(to: fileURL, options: [.atomic])
    excludeURLFromBackup(fileURL)
  }

  public func clear() throws {
    let fileManager = FileManager.default
    guard fileManager.fileExists(atPath: fileURL.path) else {
      return
    }
    do {
      try fileManager.removeItem(at: fileURL)
    } catch let error as NSError where error.domain == NSCocoaErrorDomain && error.code == NSFileNoSuchFileError {
      return
    }
  }
}

/// Persists the app-private fresh-install marker in backup-excluded Application Support
/// storage (wiped by iOS when the app is uninstalled, unlike Keychain).
public final class FileInstallMarkerStorage: InstallMarkerStorage, @unchecked Sendable {
  public let fileURL: URL

  public init(fileURL: URL) {
    self.fileURL = fileURL
  }

  public convenience init(directoryURL: URL, filename: String = "outpost-install-marker") {
    self.init(fileURL: directoryURL.appendingPathComponent(filename, isDirectory: false))
  }

  public func exists() -> Bool {
    FileManager.default.fileExists(atPath: fileURL.path)
  }

  public func write() throws {
    let fileManager = FileManager.default
    let parentDir = fileURL.deletingLastPathComponent()
    try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
    excludeURLFromBackup(parentDir)

    let payload = Data("installed\n".utf8)
    try payload.write(to: fileURL, options: [.atomic])
    excludeURLFromBackup(fileURL)
  }
}

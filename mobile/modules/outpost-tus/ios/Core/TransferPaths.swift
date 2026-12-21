import Foundation

/// Durable app-private folders used by background transfers. Everything lives
/// under Application Support (never Caches or tmp, which iOS may purge) and is
/// excluded from iCloud/iTunes backup (ADR-0036).
public struct TransferPaths: Sendable {
  public let transfersRoot: URL
  public let offlineRoot: URL

  public init(applicationSupport: URL) {
    transfersRoot = applicationSupport.appendingPathComponent("outpost-transfers", isDirectory: true)
    offlineRoot = applicationSupport.appendingPathComponent("outpost-offline", isDirectory: true)
  }

  public static func standard(fileManager: FileManager = .default) -> TransferPaths {
    let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
    return TransferPaths(applicationSupport: base)
  }

  public var recordsFile: URL {
    transfersRoot.appendingPathComponent("records.json", isDirectory: false)
  }

  public func tusStorage(bucket: String) -> URL {
    transfersRoot.appendingPathComponent("tus-\(bucket)", isDirectory: true)
  }

  public var downloadResumeData: URL {
    transfersRoot.appendingPathComponent("download-resume", isDirectory: true)
  }

  public func resumeDataFile(transferId: String) -> URL {
    downloadResumeData.appendingPathComponent("\(transferId).resume", isDirectory: false)
  }

  /// Resolves a caller-supplied relative path inside `offlineRoot`. Returns nil
  /// for absolute paths, `.`/`..` or empty segments, backslashes, or NUL bytes.
  public func offlineDestination(relativePath: String) -> URL? {
    guard Self.isSafeRelativePath(relativePath) else { return nil }
    let candidate = offlineRoot.appendingPathComponent(relativePath, isDirectory: false).standardizedFileURL
    let rootPath = offlineRoot.standardizedFileURL.path
    guard candidate.path.hasPrefix(rootPath + "/") else { return nil }
    return candidate
  }

  public static func isSafeRelativePath(_ path: String) -> Bool {
    guard !path.isEmpty, path.count <= 1024, !path.hasPrefix("/"),
          !path.contains("\\"), !path.contains("\u{0}") else {
      return false
    }
    return path.split(separator: "/", omittingEmptySubsequences: false).allSatisfy { segment in
      !segment.isEmpty && segment != "." && segment != ".."
    }
  }

  public static func ensureDirectory(_ url: URL) throws {
    try FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
    excludeFromBackup(url)
  }

  public static func excludeFromBackup(_ url: URL) {
    var mutable = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
  }
}

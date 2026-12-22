import Foundation

/// Durable app-private and backup-excluded App Group folders used by background
/// transfers. App-owned transfers live under Application Support; extension
/// transfers (`share-extension`, `file-provider`) stage inside a dedicated
/// backup-excluded App Group subfolder partitioned by process (ADR-0036).
public struct TransferPaths: Sendable {
  public static let transfersDirectoryName = "outpost-transfers"
  public static let offlineDirectoryName = "outpost-offline"
  public static let processesDirectoryName = "processes"
  public static let signOutEpochFilename = "signout-epoch.json"

  public let process: TransferProcess
  public let appGroupIdentifier: String?
  public let appTransfersRoot: URL
  public let sharedTransfersRoot: URL?
  public let transfersRoot: URL
  public let offlineRoot: URL

  public init(
    applicationSupport: URL,
    sharedContainer: URL? = nil,
    appGroupIdentifier: String? = nil,
    process: TransferProcess = .app
  ) {
    self.process = process
    let trimmedGroup = appGroupIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.appGroupIdentifier = (trimmedGroup?.isEmpty == false) ? trimmedGroup : nil
    let appRoot = applicationSupport.appendingPathComponent(Self.transfersDirectoryName, isDirectory: true)
    let sharedRoot = sharedContainer?.appendingPathComponent(Self.transfersDirectoryName, isDirectory: true)
    self.appTransfersRoot = appRoot
    self.sharedTransfersRoot = sharedRoot
    self.offlineRoot = applicationSupport.appendingPathComponent(Self.offlineDirectoryName, isDirectory: true)
    switch process {
    case .app:
      self.transfersRoot = appRoot
    case .shareExtension, .fileProvider:
      self.transfersRoot = (sharedRoot ?? appRoot)
        .appendingPathComponent(Self.processesDirectoryName, isDirectory: true)
        .appendingPathComponent(process.rawValue, isDirectory: true)
    }
  }

  public init(applicationSupport: URL) {
    self.init(applicationSupport: applicationSupport, sharedContainer: nil, appGroupIdentifier: nil, process: .app)
  }

  public static func forBundle(
    _ bundle: Bundle = .main,
    process: TransferProcess = .app,
    fileManager: FileManager = .default
  ) -> TransferPaths {
    let base = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
      ?? URL(fileURLWithPath: NSHomeDirectory()).appendingPathComponent("Library/Application Support")
    let rawGroup = (bundle.object(forInfoDictionaryKey: "OutpostAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let appGroup = (rawGroup?.isEmpty == false) ? rawGroup : nil
    let sharedContainer = appGroup.flatMap {
      fileManager.containerURL(forSecurityApplicationGroupIdentifier: $0)
    }
    return TransferPaths(
      applicationSupport: base,
      sharedContainer: sharedContainer,
      appGroupIdentifier: appGroup,
      process: process
    )
  }

  public static func standard(fileManager: FileManager = .default) -> TransferPaths {
    forBundle(.main, process: .app, fileManager: fileManager)
  }

  public func processRoot(for targetProcess: TransferProcess) -> URL {
    switch targetProcess {
    case .app:
      return appTransfersRoot
    case .shareExtension, .fileProvider:
      return (sharedTransfersRoot ?? appTransfersRoot)
        .appendingPathComponent(Self.processesDirectoryName, isDirectory: true)
        .appendingPathComponent(targetProcess.rawValue, isDirectory: true)
    }
  }

  public func recordsFile(for targetProcess: TransferProcess) -> URL {
    processRoot(for: targetProcess).appendingPathComponent("records.json", isDirectory: false)
  }

  public var recordsFile: URL {
    recordsFile(for: process)
  }

  public func tusStorage(bucket: String) -> URL {
    tusStorage(bucket: bucket, process: process)
  }

  public func tusStorage(bucket: String, process targetProcess: TransferProcess) -> URL {
    processRoot(for: targetProcess).appendingPathComponent("tus-\(bucket)", isDirectory: true)
  }

  public func extensionStagingDir(for targetProcess: TransferProcess) -> URL {
    processRoot(for: targetProcess).appendingPathComponent("staging", isDirectory: true)
  }

  public var signOutEpochFile: URL {
    (sharedTransfersRoot ?? appTransfersRoot).appendingPathComponent(Self.signOutEpochFilename, isDirectory: false)
  }

  public func allPartitionRecordsFiles() -> [(TransferProcess, URL)] {
    TransferProcess.allCases.map { ($0, recordsFile(for: $0)) }
  }

  public var downloadResumeData: URL {
    appTransfersRoot.appendingPathComponent("download-resume", isDirectory: true)
  }

  public func resumeDataFile(transferId: String) -> URL {
    downloadResumeData.appendingPathComponent("\(transferId).resume", isDirectory: false)
  }

  /// Creates and backup-excludes the directories required by this process.
  public func ensureProcessDirectories() throws {
    if let sharedTransfersRoot {
      try Self.ensureDirectory(sharedTransfersRoot)
    }
    try Self.ensureDirectory(processRoot(for: process))
    if process.isExtension {
      try Self.ensureDirectory(extensionStagingDir(for: process))
    } else {
      try Self.ensureDirectory(offlineRoot)
      try Self.ensureDirectory(downloadResumeData)
    }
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

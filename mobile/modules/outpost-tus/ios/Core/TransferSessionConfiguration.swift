import Foundation

/// Builds partitioned background `URLSessionConfiguration`s for the main app and
/// iOS app extensions (`share-extension`, `file-provider`). Extension sessions
/// always configure `sharedContainerIdentifier` with the App Group identifier so
/// `nsurlsessiond` can read staged bytes and deliver completion events to the
/// containing app after the extension exits.
public struct TransferSessionConfigurationFactory: Sendable {
  public let baseIdentifier: String
  public let process: TransferProcess
  public let sharedContainerIdentifier: String?

  public init(
    baseIdentifier: String,
    process: TransferProcess = .app,
    sharedContainerIdentifier: String? = nil
  ) {
    self.baseIdentifier = baseIdentifier
    self.process = process
    let trimmed = sharedContainerIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.sharedContainerIdentifier = (trimmed?.isEmpty == false) ? trimmed : nil
  }

  /// Derives a shared base session identifier across the main app and all of its
  /// extensions from the App Group ID (`group.<bundleId>` -> `<bundleId>.outpost-tus`),
  /// falling back to `<bundleIdentifier>.outpost-tus` when no App Group is configured.
  public static func baseSessionIdentifier(
    appGroupIdentifier: String?,
    bundleIdentifier: String?
  ) -> String {
    if let group = appGroupIdentifier?.trimmingCharacters(in: .whitespacesAndNewlines),
       group.hasPrefix("group."),
       group.count > "group.".count {
      return String(group.dropFirst("group.".count)) + ".outpost-tus"
    }
    return (bundleIdentifier ?? "com.tumbleweedlabs.outpost") + ".outpost-tus"
  }

  public func sessionPrefix(for targetProcess: TransferProcess? = nil) -> String {
    let resolved = targetProcess ?? process
    switch resolved {
    case .app:
      return baseIdentifier
    case .shareExtension, .fileProvider:
      return "\(baseIdentifier).\(resolved.rawValue)"
    }
  }

  public func uploadSessionIdentifier(
    bucketName: String,
    process targetProcess: TransferProcess? = nil
  ) -> String {
    "\(sessionPrefix(for: targetProcess)).upload-\(bucketName)"
  }

  public func downloadSessionIdentifier(
    unmetered: Bool,
    process targetProcess: TransferProcess? = nil
  ) -> String {
    "\(sessionPrefix(for: targetProcess)).download\(unmetered ? "-wifi" : "")"
  }

  public func makeUploadSessionConfiguration(
    bucketName: String,
    unmetered: Bool,
    process targetProcess: TransferProcess? = nil
  ) -> URLSessionConfiguration {
    let resolved = targetProcess ?? process
    let config = URLSessionConfiguration.background(
      withIdentifier: uploadSessionIdentifier(bucketName: bucketName, process: resolved)
    )
    config.isDiscretionary = false
    config.sessionSendsLaunchEvents = true
    config.allowsExpensiveNetworkAccess = !unmetered
    config.allowsConstrainedNetworkAccess = !unmetered
    if resolved.isExtension, let sharedContainerIdentifier {
      config.sharedContainerIdentifier = sharedContainerIdentifier
    }
    return config
  }

  public func makeDownloadSessionConfiguration(unmetered: Bool) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.background(
      withIdentifier: downloadSessionIdentifier(unmetered: unmetered, process: process)
    )
    config.isDiscretionary = false
    config.sessionSendsLaunchEvents = true
    config.allowsExpensiveNetworkAccess = !unmetered
    config.allowsConstrainedNetworkAccess = !unmetered
    if process.isExtension, let sharedContainerIdentifier {
      config.sharedContainerIdentifier = sharedContainerIdentifier
    }
    return config
  }

  /// Identifies which process owns a background `URLSession` identifier, or `nil`
  /// when the identifier belongs to an unrelated module.
  public func ownerProcess(for sessionIdentifier: String) -> TransferProcess? {
    for ext in TransferProcess.allCases where ext.isExtension {
      if sessionIdentifier.hasPrefix("\(sessionPrefix(for: ext)).") {
        return ext
      }
    }
    if sessionIdentifier.hasPrefix("\(baseIdentifier).upload-")
      || sessionIdentifier.hasPrefix("\(baseIdentifier).download") {
      return .app
    }
    return nil
  }

  /// True when this process handles background events for `sessionIdentifier`.
  /// The main app owns both its own sessions and extension sessions whose
  /// completion events iOS delivers after the extension terminates.
  public func ownsSessionIdentifier(_ identifier: String) -> Bool {
    guard let owner = ownerProcess(for: identifier) else { return false }
    if process == .app {
      return true
    }
    return owner == process
  }
}

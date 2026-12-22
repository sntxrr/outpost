import Foundation

/// Identifies which OS process owns a partitioned transfer record store and
/// background `URLSession` identifier space so the main app, Share Extension,
/// and File Provider never race a single `records.json` or session identifier.
public enum TransferProcess: String, Codable, CaseIterable, Sendable {
  case app = "app"
  case shareExtension = "share-extension"
  case fileProvider = "file-provider"

  public var isExtension: Bool {
    self != .app
  }
}

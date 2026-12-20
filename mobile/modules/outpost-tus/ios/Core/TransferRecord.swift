import Foundation

public enum TransferKind: String, Codable, Sendable {
  case upload
  case download
}

public enum TransferState: String, Codable, Sendable {
  case queued
  case running
  case paused
  case completed
  case failed
  case cancelled

  /// Completed and cancelled transfers hold no staged bytes and never run again.
  public var isTerminal: Bool {
    self == .completed || self == .cancelled
  }
}

public struct TransferErrorInfo: Codable, Equatable, Sendable {
  public var code: String
  public var message: String
  public var httpStatus: Int?

  public init(code: String, message: String, httpStatus: Int? = nil) {
    self.code = code
    self.message = message
    self.httpStatus = httpStatus
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = ["code": code, "message": message]
    if let httpStatus {
      dict["httpStatus"] = httpStatus
    }
    return dict
  }
}

/// Durable record of one upload or download, kept across app launches so the
/// Transfers sheet can show work the OS finished while the app was closed.
public struct TransferRecord: Codable, Equatable, Sendable {
  public var transferId: String
  public var kind: TransferKind
  public var state: TransferState
  public var instanceUrl: String
  public var protocolRevision: Int
  public var requiresUnmeteredNetwork: Bool
  public var bytesTransferred: Int64
  public var totalBytes: Int64
  public var updatedAt: Date
  public var error: TransferErrorInfo?

  // Uploads
  public var fileName: String?
  public var parentId: String?
  public var collision: String?
  public var ifMatch: String?
  public var tusUploadId: String?
  public var chunkSizeBytes: Int?
  public var uploadUrl: String?
  public var itemId: String?
  public var etag: String?

  // Downloads
  public var downloadItemId: String?
  public var relativePath: String?
  public var fileUri: String?

  public init(
    transferId: String,
    kind: TransferKind,
    state: TransferState,
    instanceUrl: String,
    protocolRevision: Int,
    requiresUnmeteredNetwork: Bool,
    totalBytes: Int64,
    updatedAt: Date
  ) {
    self.transferId = transferId
    self.kind = kind
    self.state = state
    self.instanceUrl = instanceUrl
    self.protocolRevision = protocolRevision
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.bytesTransferred = 0
    self.totalBytes = totalBytes
    self.updatedAt = updatedAt
  }

  /// The shape JS receives in `onTransferStateChange` and `listTransfers()`.
  public func snapshot() -> [String: Any] {
    var dict: [String: Any] = [
      "transferId": transferId,
      "kind": kind.rawValue,
      "state": state.rawValue,
      "bytesTransferred": bytesTransferred,
      "totalBytes": totalBytes,
    ]
    if let error {
      dict["error"] = error.toDictionary()
    }
    var result: [String: Any] = [:]
    if let itemId { result["itemId"] = itemId }
    if let etag { result["etag"] = etag }
    if let uploadUrl, state == .completed { result["uploadUrl"] = uploadUrl }
    if let fileUri { result["fileUri"] = fileUri }
    if !result.isEmpty {
      dict["result"] = result
    }
    return dict
  }
}

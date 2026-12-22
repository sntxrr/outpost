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
/// Transfers sheet can show work the OS finished while the app was closed,
/// including uploads initiated by iOS extensions.
public struct TransferRecord: Codable, Equatable, Sendable {
  public var transferId: String
  public var kind: TransferKind
  public var state: TransferState
  public var ownerProcess: TransferProcess
  public var signOutEpoch: Int64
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
    updatedAt: Date,
    ownerProcess: TransferProcess = .app,
    signOutEpoch: Int64 = 0
  ) {
    self.transferId = transferId
    self.kind = kind
    self.state = state
    self.ownerProcess = ownerProcess
    self.signOutEpoch = signOutEpoch
    self.instanceUrl = instanceUrl
    self.protocolRevision = protocolRevision
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.bytesTransferred = 0
    self.totalBytes = totalBytes
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    transferId = try c.decode(String.self, forKey: .transferId)
    kind = try c.decode(TransferKind.self, forKey: .kind)
    state = try c.decode(TransferState.self, forKey: .state)
    ownerProcess = try c.decodeIfPresent(TransferProcess.self, forKey: .ownerProcess) ?? .app
    signOutEpoch = try c.decodeIfPresent(Int64.self, forKey: .signOutEpoch) ?? 0
    instanceUrl = try c.decode(String.self, forKey: .instanceUrl)
    protocolRevision = try c.decode(Int.self, forKey: .protocolRevision)
    requiresUnmeteredNetwork = try c.decode(Bool.self, forKey: .requiresUnmeteredNetwork)
    bytesTransferred = try c.decode(Int64.self, forKey: .bytesTransferred)
    totalBytes = try c.decode(Int64.self, forKey: .totalBytes)
    updatedAt = try c.decode(Date.self, forKey: .updatedAt)
    error = try c.decodeIfPresent(TransferErrorInfo.self, forKey: .error)
    fileName = try c.decodeIfPresent(String.self, forKey: .fileName)
    parentId = try c.decodeIfPresent(String.self, forKey: .parentId)
    collision = try c.decodeIfPresent(String.self, forKey: .collision)
    ifMatch = try c.decodeIfPresent(String.self, forKey: .ifMatch)
    tusUploadId = try c.decodeIfPresent(String.self, forKey: .tusUploadId)
    chunkSizeBytes = try c.decodeIfPresent(Int.self, forKey: .chunkSizeBytes)
    uploadUrl = try c.decodeIfPresent(String.self, forKey: .uploadUrl)
    itemId = try c.decodeIfPresent(String.self, forKey: .itemId)
    etag = try c.decodeIfPresent(String.self, forKey: .etag)
    downloadItemId = try c.decodeIfPresent(String.self, forKey: .downloadItemId)
    relativePath = try c.decodeIfPresent(String.self, forKey: .relativePath)
    fileUri = try c.decodeIfPresent(String.self, forKey: .fileUri)
  }

  /// The shape JS receives in `onTransferStateChange` and `listTransfers()`.
  public func snapshot() -> [String: Any] {
    var dict: [String: Any] = [
      "transferId": transferId,
      "kind": kind.rawValue,
      "state": state.rawValue,
      "ownerProcess": ownerProcess.rawValue,
      "instanceUrl": instanceUrl,
      "bytesTransferred": bytesTransferred,
      "totalBytes": totalBytes,
    ]
    if let fileName { dict["fileName"] = fileName }
    if let parentId { dict["parentId"] = parentId }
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

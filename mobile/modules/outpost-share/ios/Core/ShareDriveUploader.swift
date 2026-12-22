import Foundation

#if canImport(OutpostTusCore)
import OutpostTusCore
#elseif canImport(OutpostTus)
import OutpostTus
#endif

/// Extension-safe upload request parameters mirrored onto `OutpostTransferManager.UploadRequest`
/// by the Share Extension target (`process: .shareExtension`, `collision: "keep_both"`).
public struct ShareDriveUploadRequest: Equatable, Sendable {
  public static let defaultChunkSizeBytes = 4 * 1024 * 1024
  public static let defaultCollisionPolicy = "keep_both"
  public static let defaultProtocolRevision = 1

  public let transferId: String
  public let instanceUrl: String
  public let sourceURL: URL
  public let fileName: String
  public let parentId: String?
  public let byteSize: Int64
  public let chunkSizeBytes: Int
  public let collision: String
  public let idempotencyKey: String
  public let requiresUnmeteredNetwork: Bool
  public let protocolRevision: Int
  public let ownerProcess: TransferProcess

  public init(
    transferId: String,
    instanceUrl: String,
    sourceURL: URL,
    fileName: String,
    parentId: String?,
    byteSize: Int64,
    chunkSizeBytes: Int = ShareDriveUploadRequest.defaultChunkSizeBytes,
    collision: String = ShareDriveUploadRequest.defaultCollisionPolicy,
    idempotencyKey: String,
    requiresUnmeteredNetwork: Bool = false,
    protocolRevision: Int = ShareDriveUploadRequest.defaultProtocolRevision,
    ownerProcess: TransferProcess = .shareExtension
  ) {
    self.transferId = transferId
    self.instanceUrl = instanceUrl
    self.sourceURL = sourceURL
    self.fileName = fileName
    self.parentId = parentId
    self.byteSize = byteSize
    self.chunkSizeBytes = chunkSizeBytes
    self.collision = collision
    self.idempotencyKey = idempotencyKey
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.protocolRevision = protocolRevision
    self.ownerProcess = ownerProcess
  }
}

public protocol ShareDriveUploader: Sendable {
  func startBackgroundUpload(_ request: ShareDriveUploadRequest) throws
}

/// Fallback uploader used when no native `OutpostTransferManager` is attached
/// (e.g. unit tests verifying staged-file hand-off fallback).
public final class UnavailableDriveUploader: ShareDriveUploader, @unchecked Sendable {
  public init() {}

  public func startBackgroundUpload(_ request: ShareDriveUploadRequest) throws {
    throw NSError(
      domain: "OutpostShareDriveUploader",
      code: 1,
      userInfo: [NSLocalizedDescriptionKey: "Background uploader is unavailable."]
    )
  }
}

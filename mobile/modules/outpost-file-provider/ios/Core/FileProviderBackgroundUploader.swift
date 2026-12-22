import Foundation

#if canImport(OutpostTusCore)
import OutpostTusCore
#elseif canImport(OutpostTus)
import OutpostTus
#endif

/// Parameters for large (`>5 MiB`) or background `tus` uploads initiated by
/// `OutpostFileProvider`, bridged onto `OutpostTransferManager.forExtension(process: .fileProvider)`.
public struct FileProviderTusUploadRequest: Equatable, Sendable {
  public static let defaultChunkSizeBytes = 4 * 1024 * 1024

  public let transferId: String
  public let instanceUrl: String
  public let sourceURL: URL
  public let fileName: String
  public let parentId: String?
  public let byteSize: Int64
  public let chunkSizeBytes: Int
  public let collision: String?
  public let ifMatch: String?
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
    chunkSizeBytes: Int = FileProviderTusUploadRequest.defaultChunkSizeBytes,
    collision: String?,
    ifMatch: String?,
    idempotencyKey: String,
    requiresUnmeteredNetwork: Bool = false,
    protocolRevision: Int = FileProviderConstants.defaultProtocolRevision,
    ownerProcess: TransferProcess = .fileProvider
  ) {
    self.transferId = transferId
    self.instanceUrl = instanceUrl
    self.sourceURL = sourceURL
    self.fileName = fileName
    self.parentId = parentId
    self.byteSize = byteSize
    self.chunkSizeBytes = chunkSizeBytes
    self.collision = collision
    self.ifMatch = ifMatch
    self.idempotencyKey = idempotencyKey
    self.requiresUnmeteredNetwork = requiresUnmeteredNetwork
    self.protocolRevision = protocolRevision
    self.ownerProcess = ownerProcess
  }
}

public enum FileProviderTusUploadOutcome: Equatable, Sendable {
  case completed(itemId: String, etag: String?)
  case scheduled(transferId: String)
  case conflict(currentETag: String?)
  case unauthenticated
  case offline(String)
}

public protocol FileProviderBackgroundUploader: Sendable {
  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome
}

public final class UnavailableFileProviderUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  public init() {}

  public func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    throw FileProviderError.serverUnreachable("Background tus uploader is unavailable.")
  }
}

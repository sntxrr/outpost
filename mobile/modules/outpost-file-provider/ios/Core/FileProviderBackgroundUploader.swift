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

/// Thread-safe event multiplexer shared by concurrent `OutpostTusFileProviderUploader`
/// transfers on `FileProviderExtension`'s concurrent worker queue.
///
/// A single permanent `eventSink` on `OutpostTransferManager` routes every transfer
/// state-change event through `handleEvent(eventName:body:)`, dispatching solely to
/// the matching `transferId` handler without overwriting or clearing sibling uploads.
public final class FileProviderTusEventDispatcher: @unchecked Sendable {
  public static let defaultStateChangeEventName = "onTransferStateChange"

  private let lock = NSLock()
  private var handlers: [String: (FileProviderTusUploadOutcome) -> Void] = [:]
  private let stateChangeEventName: String

  public init(stateChangeEventName: String = FileProviderTusEventDispatcher.defaultStateChangeEventName) {
    self.stateChangeEventName = stateChangeEventName
  }

  public var activeHandlerCount: Int {
    lock.lock()
    defer { lock.unlock() }
    return handlers.count
  }

  public func register(
    transferId: String,
    handler: @escaping (FileProviderTusUploadOutcome) -> Void
  ) {
    lock.lock()
    handlers[transferId] = handler
    lock.unlock()
  }

  public func unregister(transferId: String) {
    lock.lock()
    handlers.removeValue(forKey: transferId)
    lock.unlock()
  }

  public func handleEvent(eventName: String, body: [String: Any]) {
    guard eventName == stateChangeEventName,
          let transferId = body["transferId"] as? String,
          let state = body["state"] as? String else {
      return
    }
    guard let outcome = Self.outcome(forTransferId: transferId, state: state, body: body) else {
      return
    }
    lock.lock()
    let handler = handlers.removeValue(forKey: transferId)
    lock.unlock()
    handler?(outcome)
  }

  public func executeUpload(
    transferId: String,
    timeoutSeconds: TimeInterval,
    start: () throws -> Void
  ) throws -> FileProviderTusUploadOutcome {
    let semaphore = DispatchSemaphore(value: 0)
    let stateLock = NSLock()
    var outcome: FileProviderTusUploadOutcome?
    var signalled = false

    let finish: (FileProviderTusUploadOutcome) -> Void = { resolved in
      stateLock.lock()
      let shouldSignal = !signalled
      if shouldSignal {
        signalled = true
        outcome = resolved
      }
      stateLock.unlock()
      if shouldSignal {
        semaphore.signal()
      }
    }

    register(transferId: transferId, handler: finish)
    defer {
      unregister(transferId: transferId)
    }

    try start()
    _ = semaphore.wait(timeout: .now() + timeoutSeconds)

    stateLock.lock()
    let resolved = outcome
    stateLock.unlock()
    return resolved ?? .scheduled(transferId: transferId)
  }

  private static func outcome(
    forTransferId transferId: String,
    state: String,
    body: [String: Any]
  ) -> FileProviderTusUploadOutcome? {
    if state == "completed" {
      let result = body["result"] as? [String: Any]
      let itemId = (result?["itemId"] as? String) ?? ""
      let etag = result?["etag"] as? String
      if !itemId.isEmpty {
        return .completed(itemId: itemId, etag: etag)
      }
      return .scheduled(transferId: transferId)
    }
    if state == "failed" {
      let errorInfo = body["error"] as? [String: Any]
      let code = (errorInfo?["code"] as? String) ?? ""
      let status = errorInfo?["httpStatus"] as? Int
      let message = (errorInfo?["message"] as? String) ?? "Upload failed."
      if status == 412 || code == "version_conflict" {
        return .conflict(currentETag: nil)
      }
      if status == 401 || code == "unauthenticated" || code == "refresh_rejected" {
        return .unauthenticated
      }
      return .offline(message)
    }
    if state == "cancelled" {
      return .unauthenticated
    }
    return nil
  }
}

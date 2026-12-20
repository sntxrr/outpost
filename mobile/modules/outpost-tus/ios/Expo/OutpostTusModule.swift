import ExpoModulesCore
import Foundation

public final class OutpostTusModule: Module {
  private let manager = OutpostTransferManager.shared
  private let workerQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.tus.module", qos: .userInitiated)

  public func definition() -> ModuleDefinition {
    Name("OutpostTus")

    Events(OutpostTransferManager.stateChangeEvent, OutpostTransferManager.progressEvent)

    OnCreate { [weak self] in
      guard let self else { return }
      self.manager.setEventSink { [weak self] name, body in
        self?.sendEvent(name, body)
      }
      let manager = self.manager
      self.workerQueue.async { manager.bootstrap() }
    }

    OnDestroy {
      self.manager.setEventSink(nil)
    }

    AsyncFunction("startTusUpload") { (options: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let request = Self.uploadRequest(from: options) else {
          promise.reject("invalid_request", "startTusUpload options are incomplete.")
          return
        }
        do {
          try self.manager.startUpload(request)
          promise.resolve(nil)
        } catch let error as TransferStartError {
          promise.reject(error.code, error.localizedDescription)
        } catch {
          promise.reject("start_failed", error.localizedDescription)
        }
      }
    }

    AsyncFunction("startDownload") { (options: [String: Any], promise: Promise) in
      self.workerQueue.async {
        guard let request = Self.downloadRequest(from: options) else {
          promise.reject("invalid_request", "startDownload options are incomplete.")
          return
        }
        do {
          try self.manager.startDownload(request)
          promise.resolve(nil)
        } catch let error as TransferStartError {
          promise.reject(error.code, error.localizedDescription)
        } catch {
          promise.reject("start_failed", error.localizedDescription)
        }
      }
    }

    AsyncFunction("pauseTransfer") { (transferId: String, promise: Promise) in
      self.workerQueue.async { promise.resolve(self.manager.pause(transferId: transferId)) }
    }

    AsyncFunction("resumeTransfer") { (transferId: String, promise: Promise) in
      self.workerQueue.async { promise.resolve(self.manager.resume(transferId: transferId)) }
    }

    AsyncFunction("cancelTransfer") { (transferId: String, promise: Promise) in
      self.workerQueue.async { promise.resolve(self.manager.cancel(transferId: transferId)) }
    }

    AsyncFunction("cancelAllTransfers") { (promise: Promise) in
      self.workerQueue.async {
        promise.resolve(["cancelledTransferIds": self.manager.cancelAllTransfers()])
      }
    }

    AsyncFunction("listTransfers") { (promise: Promise) in
      self.workerQueue.async { promise.resolve(self.manager.listTransfers()) }
    }
  }

  private static func string(_ options: [String: Any], _ key: String) -> String? {
    guard let value = options[key] as? String, !value.isEmpty else { return nil }
    return value
  }

  private static func int64(_ options: [String: Any], _ key: String) -> Int64? {
    (options[key] as? NSNumber)?.int64Value
  }

  static func uploadRequest(from options: [String: Any]) -> UploadRequest? {
    guard let transferId = string(options, "transferId"),
          let instanceUrl = string(options, "instanceUrl"),
          let sourceUri = string(options, "sourceUri"),
          let fileName = string(options, "fileName"),
          let byteSize = int64(options, "byteSize"),
          let chunkSize = int64(options, "chunkSizeBytes"),
          let idempotencyKey = string(options, "idempotencyKey") else {
      return nil
    }
    return UploadRequest(
      transferId: transferId,
      instanceUrl: instanceUrl,
      sourceUri: sourceUri,
      fileName: fileName,
      parentId: string(options, "parentId"),
      byteSize: byteSize,
      chunkSizeBytes: Int(chunkSize),
      collision: string(options, "collision"),
      ifMatch: string(options, "ifMatch"),
      idempotencyKey: idempotencyKey,
      requiresUnmeteredNetwork: (options["requiresUnmeteredNetwork"] as? Bool) ?? false,
      protocolRevision: Int(int64(options, "protocolRevision") ?? 1)
    )
  }

  static func downloadRequest(from options: [String: Any]) -> DownloadRequest? {
    guard let transferId = string(options, "transferId"),
          let instanceUrl = string(options, "instanceUrl"),
          let itemId = string(options, "itemId"),
          let relativePath = string(options, "relativePath") else {
      return nil
    }
    return DownloadRequest(
      transferId: transferId,
      instanceUrl: instanceUrl,
      itemId: itemId,
      relativePath: relativePath,
      expectedBytes: int64(options, "expectedBytes") ?? -1,
      requiresUnmeteredNetwork: (options["requiresUnmeteredNetwork"] as? Bool) ?? false,
      protocolRevision: Int(int64(options, "protocolRevision") ?? 1)
    )
  }
}

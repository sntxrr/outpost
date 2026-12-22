import FileProvider
import Foundation
import UniformTypeIdentifiers

#if canImport(OutpostFileProviderCore)
import OutpostFileProviderCore
#elseif canImport(OutpostFileProvider)
import OutpostFileProvider
#endif

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

#if canImport(OutpostTusCore)
import OutpostTusCore
#elseif canImport(OutpostTus)
import OutpostTus
#endif

#if canImport(OutpostTus)
/// Bridges `FileProviderBackgroundUploader` onto `OutpostTransferManager.forExtension(process: .fileProvider)`
/// so large (`>5 MiB`) Drive uploads run via resumable `tus` in backup-excluded App Group storage
/// without booting React Native or exceeding the File Provider Jetsam memory budget.
private final class OutpostTusFileProviderUploader: FileProviderBackgroundUploader, @unchecked Sendable {
  private static let foregroundWaitTimeoutSeconds: TimeInterval = 20.0

  private let manager: OutpostTransferManager

  init(bundle: Bundle = .main) {
    self.manager = OutpostTransferManager.forExtension(process: .fileProvider, bundle: bundle)
  }

  func uploadViaTus(_ request: FileProviderTusUploadRequest) throws -> FileProviderTusUploadOutcome {
    let tusRequest = UploadRequest(
      transferId: request.transferId,
      instanceUrl: request.instanceUrl,
      sourceUri: request.sourceURL.absoluteString,
      fileName: request.fileName,
      parentId: request.parentId,
      byteSize: request.byteSize,
      chunkSizeBytes: request.chunkSizeBytes,
      collision: request.collision,
      ifMatch: request.ifMatch,
      idempotencyKey: request.idempotencyKey,
      requiresUnmeteredNetwork: request.requiresUnmeteredNetwork,
      protocolRevision: request.protocolRevision
    )

    let semaphore = DispatchSemaphore(value: 0)
    let lock = NSLock()
    var outcome: FileProviderTusUploadOutcome?
    var signalled = false

    let finish: (FileProviderTusUploadOutcome) -> Void = { resolved in
      lock.lock()
      let shouldSignal = !signalled
      if shouldSignal {
        signalled = true
        outcome = resolved
      }
      lock.unlock()
      if shouldSignal {
        semaphore.signal()
      }
    }

    manager.setEventSink { eventName, body in
      guard eventName == OutpostTransferManager.stateChangeEvent,
            let id = body["transferId"] as? String,
            id == request.transferId,
            let state = body["state"] as? String else {
        return
      }
      if state == "completed" {
        let result = body["result"] as? [String: Any]
        let itemId = (result?["itemId"] as? String) ?? ""
        let etag = result?["etag"] as? String
        if !itemId.isEmpty {
          finish(.completed(itemId: itemId, etag: etag))
        } else {
          finish(.scheduled(transferId: request.transferId))
        }
      } else if state == "failed" {
        let errorInfo = body["error"] as? [String: Any]
        let code = (errorInfo?["code"] as? String) ?? ""
        let status = errorInfo?["httpStatus"] as? Int
        let message = (errorInfo?["message"] as? String) ?? "Upload failed."
        if status == 412 || code == "version_conflict" {
          finish(.conflict(currentETag: nil))
        } else if status == 401 || code == "unauthenticated" || code == "refresh_rejected" {
          finish(.unauthenticated)
        } else {
          finish(.offline(message))
        }
      } else if state == "cancelled" {
        finish(.unauthenticated)
      }
    }

    defer {
      manager.setEventSink(nil)
    }

    try manager.startUpload(tusRequest)
    _ = semaphore.wait(timeout: .now() + Self.foregroundWaitTimeoutSeconds)

    lock.lock()
    let resolved = outcome
    lock.unlock()
    return resolved ?? .scheduled(transferId: request.transferId)
  }
}
#endif

// MARK: - NSFileProviderItem Bridge

private final class OutpostFileProviderItem: NSObject, NSFileProviderItem {
  let metadata: FileProviderItemMetadata

  init(metadata: FileProviderItemMetadata) {
    self.metadata = metadata
    super.init()
  }

  var itemIdentifier: NSFileProviderItemIdentifier {
    if metadata.itemIdentifier == FileProviderConstants.rootIdentifier {
      return .rootContainer
    }
    return NSFileProviderItemIdentifier(metadata.itemIdentifier)
  }

  var parentItemIdentifier: NSFileProviderItemIdentifier {
    if metadata.parentItemIdentifier == FileProviderConstants.rootIdentifier {
      return .rootContainer
    }
    return NSFileProviderItemIdentifier(metadata.parentItemIdentifier)
  }

  var filename: String {
    metadata.filename
  }

  var contentType: UTType {
    if metadata.isFolder {
      return .folder
    }
    return UTType(metadata.utTypeIdentifier) ?? .data
  }

  var documentSize: NSNumber? {
    guard let size = metadata.documentSize else { return nil }
    return NSNumber(value: size)
  }

  var contentModificationDate: Date? {
    metadata.contentModificationDate
  }

  var itemVersion: NSFileProviderItemVersion {
    NSFileProviderItemVersion(
      contentVersion: metadata.contentVersion,
      metadataVersion: metadata.metadataVersion
    )
  }

  var capabilities: NSFileProviderItemCapabilities {
    var result: NSFileProviderItemCapabilities = []
    if metadata.capabilities.contains(.allowsReading) {
      result.insert(.allowsReading)
    }
    if metadata.capabilities.contains(.allowsWriting) {
      result.insert(.allowsWriting)
    }
    if metadata.capabilities.contains(.allowsRenaming) {
      result.insert(.allowsRenaming)
    }
    if metadata.capabilities.contains(.allowsReparenting) {
      result.insert(.allowsReparenting)
    }
    if metadata.capabilities.contains(.allowsDeleting) {
      result.insert(.allowsDeleting)
    }
    if metadata.capabilities.contains(.allowsAddingSubItems) {
      result.insert(.allowsAddingSubItems)
    }
    if metadata.capabilities.contains(.allowsContentEnumerating) {
      result.insert(.allowsContentEnumerating)
    }
    return result
  }
}

// MARK: - NSFileProviderError Mapping

private enum FileProviderErrorMapper {
  static func toNSError(_ error: Error) -> NSError {
    if let fpError = error as? FileProviderError {
      let message = fpError.localizedDescription
      switch fpError {
      case .notAuthenticated:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.notAuthenticated.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .readOnlyServer:
        return NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileWriteNoPermissionError,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .offlineMutationNotSupported, .serverUnreachable:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.serverUnreachable.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .noSuchItem:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.noSuchItem.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .filenameCollision:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.filenameCollision.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .syncAnchorExpired:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.syncAnchorExpired.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .versionConflict, .jobFailed, .httpError:
        return NSError(
          domain: NSFileProviderErrorDomain,
          code: NSFileProviderError.serverUnreachable.rawValue,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .invalidName, .invalidOperation:
        return NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileWriteInvalidFileNameError,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      case .localIOError:
        return NSError(
          domain: NSCocoaErrorDomain,
          code: NSFileReadUnknownError,
          userInfo: [NSLocalizedDescriptionKey: message]
        )
      }
    }

    if FileProviderInstanceURLResolver.isOfflineOrNetworkError(error) {
      return NSError(
        domain: NSFileProviderErrorDomain,
        code: NSFileProviderError.serverUnreachable.rawValue,
        userInfo: [NSLocalizedDescriptionKey: error.localizedDescription]
      )
    }

    return error as NSError
  }
}

// MARK: - NSFileProviderEnumerator

private final class OutpostFileProviderEnumerator: NSObject, NSFileProviderEnumerator {
  private let containerIdentifier: NSFileProviderItemIdentifier
  private let service: FileProviderService
  private let domain: NSFileProviderDomain
  private let queue: DispatchQueue

  init(
    containerIdentifier: NSFileProviderItemIdentifier,
    service: FileProviderService,
    domain: NSFileProviderDomain,
    queue: DispatchQueue
  ) {
    self.containerIdentifier = containerIdentifier
    self.service = service
    self.domain = domain
    self.queue = queue
    super.init()
  }

  func invalidate() {}

  func enumerateItems(for observer: NSFileProviderEnumerationObserver, startingAt page: NSFileProviderPage) {
    queue.async { [service, containerIdentifier, domain] in
      // Opportunistically flush any queued offline saves when Files enumerates online.
      if let tempDir = try? NSFileProviderManager(for: domain)?.temporaryDirectoryURL() {
        _ = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
      }

      let cursor: String?
      if page == NSFileProviderPage.initialPageSortedByDate as NSFileProviderPage ||
         page == NSFileProviderPage.initialPageSortedByName as NSFileProviderPage {
        cursor = nil
      } else {
        cursor = String(data: page.rawValue, encoding: .utf8)
      }

      let parentId: String
      if containerIdentifier == .rootContainer {
        parentId = FileProviderConstants.rootIdentifier
      } else if containerIdentifier == .workingSet {
        parentId = FileProviderConstants.workingSetIdentifier
      } else {
        parentId = containerIdentifier.rawValue
      }

      do {
        let result = try service.enumerateItems(parentIdentifier: parentId, cursor: cursor)
        let providerItems = result.items.map { OutpostFileProviderItem(metadata: $0) }
        if !providerItems.isEmpty {
          observer.didEnumerate(providerItems)
        }
        if result.hasMore, let nextCursor = result.nextCursor, let data = nextCursor.data(using: .utf8) {
          observer.finishEnumerating(upTo: NSFileProviderPage(data))
        } else {
          observer.finishEnumerating(upTo: nil)
        }
      } catch {
        observer.finishEnumeratingWithError(FileProviderErrorMapper.toNSError(error))
      }
    }
  }

  func enumerateChanges(for observer: NSFileProviderChangeObserver, from anchor: NSFileProviderSyncAnchor) {
    queue.async { [service, domain] in
      if let tempDir = try? NSFileProviderManager(for: domain)?.temporaryDirectoryURL() {
        _ = service.replayPendingSaves(temporaryDirectoryURL: tempDir)
      }

      guard let decodedAnchor = FileProviderSyncAnchor.decode(anchor.rawValue) else {
        observer.finishEnumeratingWithError(FileProviderErrorMapper.toNSError(FileProviderError.syncAnchorExpired))
        return
      }

      do {
        let changes = try service.enumerateChanges(since: decodedAnchor)
        if !changes.updatedItems.isEmpty {
          observer.didUpdate(changes.updatedItems.map { OutpostFileProviderItem(metadata: $0) })
        }
        if !changes.deletedItemIdentifiers.isEmpty {
          observer.didDeleteItems(
            withIdentifiers: changes.deletedItemIdentifiers.map { NSFileProviderItemIdentifier(rawValue: $0) }
          )
        }
        observer.finishEnumeratingChanges(
          upTo: NSFileProviderSyncAnchor(changes.nextAnchor.encode()),
          moreComing: changes.hasMore
        )
      } catch {
        observer.finishEnumeratingWithError(FileProviderErrorMapper.toNSError(error))
      }
    }
  }

  func currentSyncAnchor(completionHandler: @escaping (NSFileProviderSyncAnchor?) -> Void) {
    queue.async { [service] in
      do {
        let anchor = try service.currentSyncAnchor()
        completionHandler(NSFileProviderSyncAnchor(anchor.encode()))
      } catch {
        completionHandler(nil)
      }
    }
  }
}

// MARK: - NSFileProviderReplicatedExtension Principal Class

/// Pure-Swift Replicated File Provider Extension (`OutpostFileProvider` / `OutpostDevFileProvider`).
///
/// Copied automatically into the File Provider Xcode target by
/// `mobile/plugins/with-outpost-identity.js`
/// (`NSExtensionPrincipalClass = $(PRODUCT_MODULE_NAME).FileProviderExtension`,
/// `NSExtensionPointIdentifier = com.apple.fileprovider-nonui`,
/// `NSExtensionFileProviderSupportsEnumeration = true`, omitting the legacy
/// document-group key).
///
/// Inherits `NSObject` (never legacy `NSFileProviderExtension`), links strictly
/// `OutpostAuthStore/Core`, `OutpostTus/Core`, `OutpostTus/Transfers`, and
/// `OutpostFileProvider/Core` with zero React Native, Hermes, ExpoModulesCore,
/// or SQLite dependencies (`ADR-0035` / `ADR-0036`).
public final class FileProviderExtension: NSObject, NSFileProviderReplicatedExtension, NSFileProviderThumbnailing {
  public let domain: NSFileProviderDomain
  private let service: FileProviderService
  private let workQueue = DispatchQueue(
    label: "com.tumbleweedlabs.outpost.file-provider.worker",
    qos: .userInitiated,
    attributes: .concurrent
  )

  public required init(domain: NSFileProviderDomain) {
    self.domain = domain
    let targetDomain = domain
    #if canImport(OutpostTus)
    let uploader: FileProviderBackgroundUploader = OutpostTusFileProviderUploader(bundle: .main)
    #else
    let uploader: FileProviderBackgroundUploader = UnavailableFileProviderUploader()
    #endif
    self.service = FileProviderService.fromBundle(
      .main,
      backgroundUploader: uploader,
      onParentRefreshNeeded: { parentId in
        guard let manager = NSFileProviderManager(for: targetDomain) else { return }
        if let parentId, !parentId.isEmpty {
          manager.signalEnumerator(for: NSFileProviderItemIdentifier(parentId)) { _ in }
        }
        manager.signalEnumerator(for: .workingSet) { _ in }
      }
    )
    super.init()
  }

  public func invalidate() {}

  private func resolveTemporaryDirectoryURL() throws -> URL {
    if let manager = NSFileProviderManager(for: domain),
       let url = try? manager.temporaryDirectoryURL() {
      return url
    }
    let fallback = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-fp-tmp", isDirectory: true)
    try FileManager.default.createDirectory(at: fallback, withIntermediateDirectories: true)
    return fallback
  }

  private func mapIdentifierToCore(_ identifier: NSFileProviderItemIdentifier) -> String {
    if identifier == .rootContainer {
      return FileProviderConstants.rootIdentifier
    }
    if identifier == .workingSet {
      return FileProviderConstants.workingSetIdentifier
    }
    return identifier.rawValue
  }

  // MARK: - NSFileProviderReplicatedExtension

  public func item(
    for identifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    let coreId = mapIdentifierToCore(identifier)
    workQueue.async { [service] in
      if progress.isCancelled {
        completionHandler(nil, CocoaError(.userCancelled))
        return
      }
      do {
        let metadata = try service.fetchItem(identifier: coreId)
        progress.completedUnitCount = 1
        completionHandler(OutpostFileProviderItem(metadata: metadata), nil)
      } catch {
        completionHandler(nil, FileProviderErrorMapper.toNSError(error))
      }
    }
    return progress
  }

  public func fetchContents(
    for itemIdentifier: NSFileProviderItemIdentifier,
    version requestedVersion: NSFileProviderItemVersion?,
    request: NSFileProviderRequest,
    completionHandler: @escaping (URL?, NSFileProviderItem?, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let coreId = mapIdentifierToCore(itemIdentifier)
    workQueue.async { [weak self, service] in
      guard let self else {
        completionHandler(nil, nil, CocoaError(.userCancelled))
        return
      }
      if progress.isCancelled {
        completionHandler(nil, nil, CocoaError(.userCancelled))
        return
      }
      do {
        let tempDir = try self.resolveTemporaryDirectoryURL()
        let destinationURL = tempDir.appendingPathComponent(
          "download-\(UUID().uuidString.lowercased())",
          isDirectory: false
        )
        let outcome = try service.fetchContents(itemIdentifier: coreId, destinationURL: destinationURL)
        progress.completedUnitCount = 100
        completionHandler(outcome.fileURL, OutpostFileProviderItem(metadata: outcome.item), nil)
      } catch {
        completionHandler(nil, nil, FileProviderErrorMapper.toNSError(error))
      }
    }
    return progress
  }

  public func createItem(
    basedOn itemTemplate: NSFileProviderItem,
    fields: NSFileProviderItemFields,
    contents url: URL?,
    options: NSFileProviderCreateItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let parentId = mapIdentifierToCore(itemTemplate.parentItemIdentifier)
    let filename = itemTemplate.filename
    let isFolder = itemTemplate.contentType == .folder

    workQueue.async { [service] in
      if progress.isCancelled {
        completionHandler(nil, [], false, CocoaError(.userCancelled))
        return
      }
      let didAccess = url?.startAccessingSecurityScopedResource() ?? false
      defer {
        if didAccess {
          url?.stopAccessingSecurityScopedResource()
        }
      }
      do {
        let outcome = try service.createItem(
          parentIdentifier: parentId,
          filename: filename,
          isFolder: isFolder,
          contentsURL: url
        )
        progress.completedUnitCount = 100
        completionHandler(OutpostFileProviderItem(metadata: outcome.item), [], false, nil)
      } catch {
        completionHandler(nil, [], false, FileProviderErrorMapper.toNSError(error))
      }
    }
    return progress
  }

  public func modifyItem(
    _ item: NSFileProviderItem,
    baseVersion version: NSFileProviderItemVersion,
    changedFields: NSFileProviderItemFields,
    contents newContents: URL?,
    options: NSFileProviderModifyItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (NSFileProviderItem?, NSFileProviderItemFields, Bool, Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 100)
    let coreId = mapIdentifierToCore(item.itemIdentifier)
    let parentId = mapIdentifierToCore(item.parentItemIdentifier)
    let filename = item.filename
    let parentChanged = changedFields.contains(.parentItemIdentifier)
    let filenameChanged = changedFields.contains(.filename)
    let contentsChanged = changedFields.contains(.contents)
    let baseWriteETag = FileProviderItemMetadata.extractWriteETag(fromContentVersion: version.contentVersion)

    workQueue.async { [weak self, service] in
      guard let self else {
        completionHandler(nil, [], false, CocoaError(.userCancelled))
        return
      }
      if progress.isCancelled {
        completionHandler(nil, [], false, CocoaError(.userCancelled))
        return
      }
      let didAccess = newContents?.startAccessingSecurityScopedResource() ?? false
      defer {
        if didAccess {
          newContents?.stopAccessingSecurityScopedResource()
        }
      }
      do {
        let tempDir = try self.resolveTemporaryDirectoryURL()
        let outcome = try service.modifyItem(
          itemIdentifier: coreId,
          parentIdentifier: parentId,
          filename: filename,
          parentChanged: parentChanged,
          filenameChanged: filenameChanged,
          contentsChanged: contentsChanged,
          baseWriteETag: baseWriteETag,
          contentsURL: newContents,
          temporaryDirectoryURL: tempDir
        )
        progress.completedUnitCount = 100
        completionHandler(OutpostFileProviderItem(metadata: outcome.item), [], false, nil)
      } catch {
        completionHandler(nil, [], false, FileProviderErrorMapper.toNSError(error))
      }
    }
    return progress
  }

  public func deleteItem(
    identifier: NSFileProviderItemIdentifier,
    baseVersion version: NSFileProviderItemVersion,
    options: NSFileProviderDeleteItemOptions = [],
    request: NSFileProviderRequest,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: 1)
    let coreId = mapIdentifierToCore(identifier)
    workQueue.async { [service] in
      if progress.isCancelled {
        completionHandler(CocoaError(.userCancelled))
        return
      }
      do {
        _ = try service.deleteItem(itemIdentifier: coreId)
        progress.completedUnitCount = 1
        completionHandler(nil)
      } catch {
        completionHandler(FileProviderErrorMapper.toNSError(error))
      }
    }
    return progress
  }

  public func enumerator(
    for containerItemIdentifier: NSFileProviderItemIdentifier,
    request: NSFileProviderRequest
  ) throws -> NSFileProviderEnumerator {
    guard service.authStore.getSignInMarker().signedIn else {
      throw FileProviderErrorMapper.toNSError(FileProviderError.notAuthenticated)
    }
    return OutpostFileProviderEnumerator(
      containerIdentifier: containerItemIdentifier,
      service: service,
      domain: domain,
      queue: workQueue
    )
  }

  // MARK: - NSFileProviderThumbnailing (Best-effort with instant OS icon fallback)

  public func fetchThumbnails(
    for itemIdentifiers: [NSFileProviderItemIdentifier],
    requestedSize size: CGSize,
    perThumbnailCompletionHandler: @escaping (NSFileProviderItemIdentifier, Data?, Error?) -> Void,
    completionHandler: @escaping (Error?) -> Void
  ) -> Progress {
    let progress = Progress(totalUnitCount: Int64(max(itemIdentifiers.count, 1)))
    workQueue.async { [service] in
      for identifier in itemIdentifiers {
        if progress.isCancelled {
          break
        }
        let coreId = identifier.rawValue
        let data = service.fetchThumbnail(itemIdentifier: coreId)
        // Returning (nil, nil) tells Apple Files to display the standard OS file-type icon immediately.
        perThumbnailCompletionHandler(identifier, data, nil)
        progress.completedUnitCount += 1
      }
      completionHandler(nil)
    }
    return progress
  }
}

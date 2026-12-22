import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct ShareSession: Sendable {
  public let instanceUrl: String
  public let userId: String?
  public let input: ShareInput
  public let destinations: [ShareDestination]
  public let promotedWorkspaceURL: URL?
  public let promotedWorkspacePath: String?
  public let driveFolderPicker: ShareAppLockController

  public init(
    instanceUrl: String,
    userId: String?,
    input: ShareInput,
    destinations: [ShareDestination],
    promotedWorkspaceURL: URL?,
    promotedWorkspacePath: String?,
    driveFolderPicker: ShareAppLockController
  ) {
    self.instanceUrl = instanceUrl
    self.userId = userId
    self.input = input
    self.destinations = destinations
    self.promotedWorkspaceURL = promotedWorkspaceURL
    self.promotedWorkspacePath = promotedWorkspacePath
    self.driveFolderPicker = driveFolderPicker
  }
}

public enum ShareSessionState: Sendable {
  case signedOut(ShareSignedOutPrompt)
  case ready(ShareSession)
}

public enum ShareActionOutcome: Equatable, Sendable {
  case dismissImmediately(message: String)
  case openMainApp(url: URL)
  case completedOnline(message: String)
  case savedOffline(message: String)
}

public final class ShareExtensionCoordinator: @unchecked Sendable {
  public static let defaultOAuthScheme = "com.tumbleweedlabs.outpost"
  public static let signedOutMessage = "Sign in to Outpost first"
  public static let openOutpostActionTitle = "Open Outpost"
  public static let savedOfflineMessage = "Saved offline — will sync when online"

  public let authStore: OutpostAuthStoreCore
  public let handoffRootURL: URL
  public let handoffWriter: ShareHandoffWriter
  public let oauthScheme: String
  public let biometricAuthenticator: ShareBiometricAuthenticator
  public let driveUploader: ShareDriveUploader
  public let httpClient: ShareHttpClient
  private let clock: @Sendable () -> Date

  public init(
    authStore: OutpostAuthStoreCore,
    handoffRootURL: URL,
    oauthScheme: String = ShareExtensionCoordinator.defaultOAuthScheme,
    biometricAuthenticator: ShareBiometricAuthenticator = LAContextBiometricAuthenticator(),
    driveUploader: ShareDriveUploader = UnavailableDriveUploader(),
    httpClient: ShareHttpClient = URLSessionShareHttpClient(),
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.handoffRootURL = handoffRootURL
    self.handoffWriter = ShareHandoffWriter(handoffRootURL: handoffRootURL)
    let trimmed = oauthScheme.trimmingCharacters(in: .whitespacesAndNewlines)
    self.oauthScheme = trimmed.isEmpty ? Self.defaultOAuthScheme : trimmed
    self.biometricAuthenticator = biometricAuthenticator
    self.driveUploader = driveUploader
    self.httpClient = httpClient
    self.clock = clock
  }

  public static func fromBundle(
    _ bundle: Bundle = .main,
    driveUploader: ShareDriveUploader,
    biometricAuthenticator: ShareBiometricAuthenticator = LAContextBiometricAuthenticator(),
    httpClient: ShareHttpClient = URLSessionShareHttpClient(),
    fileManager: FileManager = .default
  ) -> ShareExtensionCoordinator {
    let authStore = OutpostAuthStoreCore.fromBundle(bundle, fileManager: fileManager)
    let appGroup = (bundle.object(forInfoDictionaryKey: "OutpostAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let oauthScheme = (bundle.object(forInfoDictionaryKey: "OutpostOAuthScheme") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? Self.defaultOAuthScheme

    let baseDir: URL
    if let appGroup, !appGroup.isEmpty,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      baseDir = groupURL
    } else {
      baseDir = fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
        ?? fileManager.temporaryDirectory
    }
    let handoffRootURL = baseDir.appendingPathComponent(
      FileSharedMetadataStorage.shareHandoffDirectoryName,
      isDirectory: true
    )

    return ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffRootURL,
      oauthScheme: oauthScheme,
      biometricAuthenticator: biometricAuthenticator,
      driveUploader: driveUploader,
      httpClient: httpClient
    )
  }

  public var openAppURL: URL {
    URL(string: "\(oauthScheme)://")!
  }

  public var wakeShareURL: URL {
    URL(string: "\(oauthScheme)://share")!
  }

  /// Checks `outpost-signed-in-marker.json` first; returns `.signedOut` without
  /// touching any credentials or writing hand-off files when signed out.
  public func prepareSession(for input: ShareInput) -> ShareSessionState {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn,
          let rawInstanceUrl = marker.instanceUrl,
          let normalizedInstance = ShareURLClassifier.normalizeOrigin(rawInstanceUrl) else {
      return .signedOut(
        ShareSignedOutPrompt(
          message: Self.signedOutMessage,
          actionTitle: Self.openOutpostActionTitle,
          openAppURL: openAppURL
        )
      )
    }

    let snapshot = authStore.getSharedDriveFolderSnapshot()
    let matchingSnapshot: SharedDriveFolderSnapshot?
    if let snapshot,
       let snapOrigin = ShareURLClassifier.normalizeOrigin(snapshot.instanceUrl),
       snapOrigin == normalizedInstance {
      if let markerUserId = marker.userId,
         let snapUserId = snapshot.userId,
         markerUserId != snapUserId {
        matchingSnapshot = nil
      } else {
        matchingSnapshot = snapshot
      }
    } else {
      matchingSnapshot = nil
    }
    let resolvedUserId = marker.userId ?? matchingSnapshot?.userId

    var matchedURL: URL?
    var matchedPath: String?
    for url in input.urls {
      if let path = ShareURLClassifier.promotedWorkspacePath(
        for: url,
        signedInInstanceUrl: normalizedInstance
      ) {
        matchedURL = url
        matchedPath = path
        break
      }
    }

    let destinations = ShareURLClassifier.destinations(
      for: input,
      signedInInstanceUrl: normalizedInstance
    )

    let appLock = authStore.getSharedAppLock()
    let folderPicker = ShareAppLockController(
      appLockEnabled: appLock.appLockEnabled,
      cachedFolders: matchingSnapshot?.folders ?? [],
      lastUsedFolderId: matchingSnapshot?.lastUsedFolderId,
      authenticator: biometricAuthenticator
    )

    return .ready(
      ShareSession(
        instanceUrl: normalizedInstance,
        userId: resolvedUserId,
        input: input,
        destinations: destinations,
        promotedWorkspaceURL: matchedURL,
        promotedWorkspacePath: matchedPath,
        driveFolderPicker: folderPicker
      )
    )
  }

  // MARK: - Upload to Drive (background tus + hand-off capture + immediate dismiss)

  public func uploadToDrive(session: ShareSession) throws -> ShareActionOutcome {
    guard session.input.hasFiles else {
      throw ShareHandoffError.missingRequiredInput("No files selected for Drive upload.")
    }
    let userId = try requireUserId(session)
    let captureId = ShareHandoffWriter.makeCaptureId()
    let captureIdempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    let parentId = session.driveFolderPicker.state.selectedFolderId

    let stagedHandles = try handoffWriter.stageFiles(session.input.files, captureId: captureId)
    var startedTransferIds: [String] = []
    var fallbackFiles: [ShareHandoffStagedFile] = []

    for (index, handle) in stagedHandles.enumerated() {
      let transferId = stagedHandles.count == 1
        ? "share_ext_\(captureId)"
        : "share_ext_\(captureId)_\(index)"
      let uploadIdempotencyKey = stagedHandles.count == 1
        ? captureIdempotencyKey
        : ShareHandoffWriter.makeIdempotencyKey()

      let request = ShareDriveUploadRequest(
        transferId: transferId,
        instanceUrl: session.instanceUrl,
        sourceURL: handle.destinationURL,
        fileName: handle.file.fileName,
        parentId: parentId,
        byteSize: handle.byteSize,
        idempotencyKey: uploadIdempotencyKey
      )
      do {
        try driveUploader.startBackgroundUpload(request)
        startedTransferIds.append(transferId)
        // OutpostTransferManager has copied the bytes into its own App Group tus
        // storage, so drop the temporary hand-off copy and avoid double uploads on
        // main-app ingestion.
        handoffWriter.removeStagedFile(handle)
      } catch {
        // Keep the staged hand-off file so main-app foreground ingestion enqueues it.
        fallbackFiles.append(handle.file)
      }
    }

    let payload = ShareHandoffDriveUploadPayload(
      files: fallbackFiles,
      parentId: parentId,
      nativeTransferIds: startedTransferIds
    )
    let envelope = ShareHandoffEnvelope(
      captureId: captureId,
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: captureIdempotencyKey,
      kind: .driveUpload,
      payload: payload
    )
    try handoffWriter.writeCapture(envelope)
    persistLastUsedFolderId(parentId, session: session, userId: userId)

    let count = stagedHandles.count
    let message = count == 1 ? "Uploading to Drive…" : "Uploading \(count) files to Drive…"
    return .dismissImmediately(message: message)
  }

  // MARK: - Interactive Main-App Hand-offs (Mail, Open in Outpost, webcal, .ics, .vcf)

  public func handoffToMailCompose(
    session: ShareSession,
    subject: String? = nil,
    body: String? = nil
  ) throws -> ShareActionOutcome {
    let userId = try requireUserId(session)
    let captureId = ShareHandoffWriter.makeCaptureId()
    let stagedHandles = try handoffWriter.stageFiles(session.input.files, captureId: captureId)

    let resolvedSubject = (subject ?? session.input.subject)?.trimmingCharacters(in: .whitespacesAndNewlines)
    let rawBody = body ?? (session.input.hasTextOrURL ? session.input.defaultTextBody : nil)
    let resolvedBody = rawBody?.trimmingCharacters(in: .whitespacesAndNewlines)

    let payload = ShareHandoffMailComposePayload(
      subject: (resolvedSubject?.isEmpty == false) ? resolvedSubject : nil,
      body: (resolvedBody?.isEmpty == false) ? resolvedBody : nil,
      files: stagedHandles.map(\.file)
    )
    let envelope = ShareHandoffEnvelope(
      captureId: captureId,
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: ShareHandoffWriter.makeIdempotencyKey(),
      kind: .mailCompose,
      payload: payload
    )
    try handoffWriter.writeCapture(envelope)
    return .openMainApp(url: wakeShareURL)
  }

  public func handoffOpenWorkspaceURL(session: ShareSession) throws -> ShareActionOutcome {
    guard let url = session.promotedWorkspaceURL else {
      throw ShareHandoffError.missingRequiredInput("No Outpost Workspace URL available to open.")
    }
    let userId = try requireUserId(session)
    let payload = ShareHandoffOpenWorkspaceUrlPayload(
      url: url.absoluteString,
      path: session.promotedWorkspacePath
    )
    let envelope = ShareHandoffEnvelope(
      captureId: ShareHandoffWriter.makeCaptureId(),
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: ShareHandoffWriter.makeIdempotencyKey(),
      kind: .openWorkspaceUrl,
      payload: payload
    )
    try handoffWriter.writeCapture(envelope)
    return .openMainApp(url: wakeShareURL)
  }

  public func handoffWebcalSubscribe(session: ShareSession) throws -> ShareActionOutcome {
    guard let webcalURL = session.input.primaryWebcalURL else {
      throw ShareHandoffError.missingRequiredInput("No webcal:// calendar URL available.")
    }
    let userId = try requireUserId(session)
    let payload = ShareHandoffWebcalSubscribePayload(
      url: webcalURL.absoluteString,
      initialName: session.input.subject
    )
    let envelope = ShareHandoffEnvelope(
      captureId: ShareHandoffWriter.makeCaptureId(),
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: ShareHandoffWriter.makeIdempotencyKey(),
      kind: .webcalSubscribe,
      payload: payload
    )
    try handoffWriter.writeCapture(envelope)
    return .openMainApp(url: wakeShareURL)
  }

  public func handoffImportIcs(session: ShareSession) throws -> ShareActionOutcome {
    guard let icsFile = session.input.primaryIcsFile else {
      throw ShareHandoffError.missingRequiredInput("No .ics calendar file available.")
    }
    let userId = try requireUserId(session)
    let captureId = ShareHandoffWriter.makeCaptureId()
    let staged = try handoffWriter.stageFiles([icsFile], captureId: captureId)
    guard let first = staged.first else {
      throw ShareHandoffError.invalidSourceFile(icsFile.fileName)
    }
    let envelope = ShareHandoffEnvelope(
      captureId: captureId,
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: ShareHandoffWriter.makeIdempotencyKey(),
      kind: .importIcs,
      payload: ShareHandoffImportFilePayload(file: first.file)
    )
    try handoffWriter.writeCapture(envelope)
    return .openMainApp(url: wakeShareURL)
  }

  public func handoffImportVcf(session: ShareSession) throws -> ShareActionOutcome {
    guard let vcfFile = session.input.primaryVcfFile else {
      throw ShareHandoffError.missingRequiredInput("No .vcf contact file available.")
    }
    let userId = try requireUserId(session)
    let captureId = ShareHandoffWriter.makeCaptureId()
    let staged = try handoffWriter.stageFiles([vcfFile], captureId: captureId)
    guard let first = staged.first else {
      throw ShareHandoffError.invalidSourceFile(vcfFile.fileName)
    }
    let envelope = ShareHandoffEnvelope(
      captureId: captureId,
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: ShareHandoffWriter.makeIdempotencyKey(),
      kind: .importVcf,
      payload: ShareHandoffImportFilePayload(file: first.file)
    )
    try handoffWriter.writeCapture(envelope)
    return .openMainApp(url: wakeShareURL)
  }

  // MARK: - Inline Text / URL Actions (Online + Durable Offline Capture Fallback)

  /// Appends Markdown text to the Workspace `Scratchpad` via
  /// `POST /api/v1/notes/scratchpad/append` when `scratchpad_append` capability is
  /// present in shared metadata, otherwise (or on any offline/transient error) writes a
  /// durable unique-ID `scratchpad_append` capture preserving the exact `idempotencyKey`.
  public func appendToScratchpad(
    session: ShareSession,
    text: String
  ) throws -> ShareActionOutcome {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty else {
      throw ShareHandoffError.missingRequiredInput("Enter text to append to Scratchpad.")
    }

    let idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    if hasCapability("scratchpad_append", instanceUrl: session.instanceUrl) {
      let body = try JSONSerialization.data(withJSONObject: ["text": text])
      if attemptOnlinePost(
        instanceUrl: session.instanceUrl,
        apiPath: "/api/v1/notes/scratchpad/append",
        idempotencyKey: idempotencyKey,
        body: body
      ) {
        return .completedOnline(message: "Appended to Scratchpad")
      }
    }

    let userId = try requireUserId(session)
    let sourceUrl = session.input.urls.first?.absoluteString
    let envelope = ShareHandoffEnvelope(
      captureId: ShareHandoffWriter.makeCaptureId(),
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: idempotencyKey,
      kind: .scratchpadAppend,
      payload: ShareHandoffScratchpadAppendPayload(text: text, sourceUrl: sourceUrl)
    )
    try handoffWriter.writeCapture(envelope)
    return .savedOffline(message: Self.savedOfflineMessage)
  }

  /// Creates a new Note via `POST /api/v1/notes` with `Idempotency-Key` and
  /// `auto_number: true`, falling back to a durable `new_note` offline capture.
  public func createNewNote(
    session: ShareSession,
    title: String?,
    content: String,
    parentId: String? = nil
  ) throws -> ShareActionOutcome {
    let trimmedTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedTitle = (trimmedTitle?.isEmpty == false) ? trimmedTitle : nil
    guard normalizedTitle != nil || !content.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty else {
      throw ShareHandoffError.missingRequiredInput("Enter a note title or content.")
    }

    let idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    var jsonObject: [String: Any] = [
      "content": content,
      "auto_number": true,
    ]
    if let normalizedTitle {
      jsonObject["name"] = Self.noteFileName(from: normalizedTitle)
    }
    if let parentId = parentId?.trimmingCharacters(in: .whitespacesAndNewlines), !parentId.isEmpty {
      jsonObject["parent_id"] = parentId
    }
    let body = try JSONSerialization.data(withJSONObject: jsonObject)
    if attemptOnlinePost(
      instanceUrl: session.instanceUrl,
      apiPath: "/api/v1/notes",
      idempotencyKey: idempotencyKey,
      body: body
    ) {
      return .completedOnline(message: "Saved to Notes")
    }

    let userId = try requireUserId(session)
    let envelope = ShareHandoffEnvelope(
      captureId: ShareHandoffWriter.makeCaptureId(),
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: idempotencyKey,
      kind: .newNote,
      payload: ShareHandoffNewNotePayload(
        title: normalizedTitle,
        content: content,
        parentId: parentId
      )
    )
    try handoffWriter.writeCapture(envelope)
    return .savedOffline(message: Self.savedOfflineMessage)
  }

  /// Quick-adds a `Task` in the Inbox `Stage` (omitting `column_id`) via
  /// `POST /api/v1/tasks` with `Idempotency-Key`, falling back to a durable
  /// `quick_task` offline capture.
  public func createQuickTask(
    session: ShareSession,
    title: String,
    description: String?
  ) throws -> ShareActionOutcome {
    let trimmedTitle = title.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedTitle.isEmpty else {
      throw ShareHandoffError.missingRequiredInput("Enter a task title.")
    }
    let trimmedDesc = description?.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedDesc = (trimmedDesc?.isEmpty == false) ? trimmedDesc : nil

    let idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    var jsonObject: [String: Any] = ["title": trimmedTitle]
    if let normalizedDesc {
      jsonObject["description"] = normalizedDesc
    }
    let body = try JSONSerialization.data(withJSONObject: jsonObject)
    if attemptOnlinePost(
      instanceUrl: session.instanceUrl,
      apiPath: "/api/v1/tasks",
      idempotencyKey: idempotencyKey,
      body: body
    ) {
      return .completedOnline(message: "Added to Tasks")
    }

    let userId = try requireUserId(session)
    let envelope = ShareHandoffEnvelope(
      captureId: ShareHandoffWriter.makeCaptureId(),
      instanceUrl: session.instanceUrl,
      userId: userId,
      createdAt: OutpostAuthStoreCore.formatISO8601(clock()),
      idempotencyKey: idempotencyKey,
      kind: .quickTask,
      payload: ShareHandoffQuickTaskPayload(
        title: trimmedTitle,
        description: normalizedDesc,
        columnId: nil
      )
    )
    try handoffWriter.writeCapture(envelope)
    return .savedOffline(message: Self.savedOfflineMessage)
  }

  private func hasCapability(_ capability: String, instanceUrl: String) -> Bool {
    guard let caps = authStore.getSharedCapabilities(),
          let capsOrigin = ShareURLClassifier.normalizeOrigin(caps.instanceUrl),
          capsOrigin == instanceUrl else {
      return false
    }
    return caps.hasCapability(capability)
  }

  private func attemptOnlinePost(
    instanceUrl: String,
    apiPath: String,
    idempotencyKey: String,
    body: Data
  ) -> Bool {
    guard let url = ShareInstanceURLResolver.resolve(instanceUrl: instanceUrl, apiPath: apiPath) else {
      return false
    }
    guard case .ready(_, let initialToken) = ShareAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock()
    ) else {
      return false
    }

    func sendWithToken(_ token: String) -> ShareHttpResponse? {
      let request = ShareHttpRequest(
        method: "POST",
        url: url,
        headers: [
          "Authorization": "Bearer \(token)",
          "Content-Type": "application/json",
          "Accept": "application/json",
          "Idempotency-Key": idempotencyKey,
          "X-Outpost-Mobile-Protocol": String(RefreshOptions.defaultProtocolRevision),
        ],
        body: body
      )
      return try? httpClient.send(request)
    }

    guard let firstResponse = sendWithToken(initialToken) else {
      return false
    }
    if (200...299).contains(firstResponse.statusCode) {
      return true
    }
    if firstResponse.statusCode == 401 {
      guard case .ready(_, let refreshedToken) = ShareAuthHelper.refreshAfterUnauthorized(
        authStore: authStore,
        staleAccessToken: initialToken,
        fallbackInstanceUrl: instanceUrl
      ) else {
        return false
      }
      if let retryResponse = sendWithToken(refreshedToken),
         (200...299).contains(retryResponse.statusCode) {
        return true
      }
    }
    return false
  }

  private static func noteFileName(from title: String) -> String {
    let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.lowercased().hasSuffix(".md") ? trimmed : "\(trimmed).md"
  }

  private func persistLastUsedFolderId(
    _ parentId: String?,
    session: ShareSession,
    userId: String
  ) {
    let existing = authStore.getSharedDriveFolderSnapshot()
    let matchingExisting: SharedDriveFolderSnapshot?
    if let existing,
       let existingOrigin = ShareURLClassifier.normalizeOrigin(existing.instanceUrl),
       existingOrigin == session.instanceUrl,
       existing.userId == nil || existing.userId == userId {
      matchingExisting = existing
    } else {
      matchingExisting = nil
    }
    let updated = SharedDriveFolderSnapshot(
      instanceUrl: matchingExisting?.instanceUrl ?? session.instanceUrl,
      userId: matchingExisting?.userId ?? userId,
      folders: matchingExisting?.folders ?? [],
      lastUsedFolderId: parentId,
      updatedAt: OutpostAuthStoreCore.formatISO8601(clock())
    )
    try? authStore.setSharedDriveFolderSnapshot(updated)
  }

  private func requireUserId(_ session: ShareSession) throws -> String {
    guard let userId = session.userId?.trimmingCharacters(in: .whitespacesAndNewlines),
          !userId.isEmpty else {
      throw ShareHandoffError.missingUserId
    }
    return userId
  }
}

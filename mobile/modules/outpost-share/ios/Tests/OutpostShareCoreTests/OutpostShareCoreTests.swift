import Foundation
import XCTest

@testable import OutpostShareCore
import OutpostAuthStoreCore
import OutpostTusCore

final class OutpostShareCoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-share-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    if let tempDir {
      try? FileManager.default.removeItem(at: tempDir)
    }
  }

  private func makeAuthStore(
    signedIn: Bool = true,
    instanceUrl: String = "https://outpost.example.com",
    userId: String? = "usr_alice",
    capabilities: [String] = ["scratchpad_append"],
    appLockEnabled: Bool = false,
    driveFolders: [SharedDriveFolderEntry] = [],
    lastUsedFolderId: String? = nil,
    driveSnapshotInstanceUrl: String? = nil,
    driveSnapshotUserId: String? = nil
  ) throws -> (OutpostAuthStoreCore, URL) {
    let storeRoot = tempDir.appendingPathComponent("store-\(UUID().uuidString)", isDirectory: true)
    let authDir = storeRoot.appendingPathComponent("outpost-auth-store", isDirectory: true)
    let metaDir = storeRoot.appendingPathComponent("outpost-shared-meta", isDirectory: true)
    let handoffDir = storeRoot.appendingPathComponent("outpost-handoff", isDirectory: true)
    let markerStorage = FileSignInMarkerStorage(directoryURL: authDir)
    let metaStorage = FileSharedMetadataStorage(
      directoryURL: metaDir,
      shareHandoffDirectoryURL: handoffDir
    )
    let credStorage = InMemoryCredentialStorage()
    let store = OutpostAuthStoreCore(
      lock: NoOpAuthLock(),
      credentialStorage: credStorage,
      signInMarkerStorage: markerStorage,
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: metaStorage
    )

    if signedIn {
      try store.saveCredentials(
        AuthCredentialRecord(
          instanceUrl: instanceUrl,
          clientId: "outpost-mobile",
          familyId: "oaf_test",
          refreshToken: "rt_valid",
          accessToken: "at_valid",
          accessExpiresAt: "2026-12-22T12:00:00.000Z"
        ),
        userId: userId
      )
      if !capabilities.isEmpty {
        try store.setSharedCapabilities(
          SharedCapabilitiesMetadata(
            instanceUrl: instanceUrl,
            capabilities: capabilities,
            serverVersion: "1.0.5",
            updatedAt: "2026-12-22T09:00:00.000Z"
          )
        )
      }
      try store.setSharedAppLock(SharedAppLockMetadata(appLockEnabled: appLockEnabled))
      if !driveFolders.isEmpty || lastUsedFolderId != nil {
        try store.setSharedDriveFolderSnapshot(
          SharedDriveFolderSnapshot(
            instanceUrl: driveSnapshotInstanceUrl ?? instanceUrl,
            userId: driveSnapshotUserId ?? userId,
            folders: driveFolders,
            lastUsedFolderId: lastUsedFolderId,
            updatedAt: "2026-12-22T09:00:00.000Z"
          )
        )
      }
    }

    return (store, handoffDir)
  }

  // MARK: - Slice 2.1: Signed-out guard & Destination routing

  func testSignedOutGuardShowsSignInPromptAndOpenOutpostURL() throws {
    let (authStore, handoffDir) = try makeAuthStore(signedIn: false)
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      oauthScheme: "com.tumbleweedlabs.outpost"
    )
    let input = ShareInput(urls: [URL(string: "https://example.com/article")!])
    let state = coordinator.prepareSession(for: input)

    guard case .signedOut(let prompt) = state else {
      return XCTFail("Expected .signedOut state, got \(state)")
    }
    XCTAssertEqual(prompt.message, "Sign in to Outpost first")
    XCTAssertEqual(prompt.actionTitle, "Open Outpost")
    XCTAssertEqual(prompt.openAppURL.absoluteString, "com.tumbleweedlabs.outpost://")
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffDir.path))
  }

  func testPromotesOpenInOutpostForSignedInInstanceWorkspaceURLAndSkipsPublicShareLinks() throws {
    let (authStore, handoffDir) = try makeAuthStore()
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      oauthScheme: "com.tumbleweedlabs.outpost"
    )

    // Matching signed-in Instance Workspace route -> promoted at index 0.
    let workspaceInput = ShareInput(
      urls: [URL(string: "https://outpost.example.com/tasks/tsk_42?view=board")!]
    )
    let workspaceState = coordinator.prepareSession(for: workspaceInput)
    guard case .ready(let session) = workspaceState else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertEqual(session.destinations.first?.kind, .openWorkspaceUrl)
    XCTAssertEqual(session.destinations.first?.title, "Open in Outpost")
    XCTAssertEqual(
      session.destinations.map(\.kind),
      [.openWorkspaceUrl, .scratchpadAppend, .newNote, .quickTask, .mailCompose]
    )

    // Public Share Link /s/<token> on the same Instance must NOT be promoted.
    let publicShareInput = ShareInput(
      urls: [URL(string: "https://outpost.example.com/s/abc123")!]
    )
    guard case .ready(let publicSession) = coordinator.prepareSession(for: publicShareInput) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertFalse(publicSession.destinations.contains(where: { $0.kind == .openWorkspaceUrl }))

    // Auth/setup paths on the same Instance must NOT be promoted.
    for excludedPath in ["/login", "/setup", "/oauth/callback"] {
      let excludedInput = ShareInput(
        urls: [URL(string: "https://outpost.example.com\(excludedPath)")!]
      )
      guard case .ready(let excludedSession) = coordinator.prepareSession(for: excludedInput) else {
        return XCTFail("Expected .ready state")
      }
      XCTAssertFalse(
        excludedSession.destinations.contains(where: { $0.kind == .openWorkspaceUrl }),
        "Expected \(excludedPath) not to be promoted"
      )
    }

    // Different origin must NOT be promoted.
    let otherOriginInput = ShareInput(
      urls: [URL(string: "https://other.example.com/tasks/tsk_42")!]
    )
    guard case .ready(let otherSession) = coordinator.prepareSession(for: otherOriginInput) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertFalse(otherSession.destinations.contains(where: { $0.kind == .openWorkspaceUrl }))
  }

  func testPromotesWebcalSubscribeAndIcsVcfImportAndFileDestinations() throws {
    let (authStore, handoffDir) = try makeAuthStore()
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      oauthScheme: "com.tumbleweedlabs.outpost"
    )

    // webcal:// -> promoted Subscribe to Calendar
    guard case .ready(let webcalSession) = coordinator.prepareSession(
      for: ShareInput(urls: [URL(string: "webcals://cal.example.org/team.ics")!])
    ) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertEqual(webcalSession.destinations.first?.kind, .webcalSubscribe)
    XCTAssertEqual(webcalSession.destinations.first?.title, "Subscribe to Calendar")

    // .ics file -> Import to Calendar + Drive + Mail
    let icsURL = tempDir.appendingPathComponent("meeting.ics")
    try Data("BEGIN:VCALENDAR\nEND:VCALENDAR\n".utf8).write(to: icsURL)
    guard case .ready(let icsSession) = coordinator.prepareSession(
      for: ShareInput(files: [
        ShareInputFile(url: icsURL, fileName: "meeting.ics", mimeType: "text/calendar")
      ])
    ) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertEqual(icsSession.destinations.map(\.kind), [.importIcs, .driveUpload, .mailCompose])

    // .vcf file -> Import to Contacts + Drive + Mail
    let vcfURL = tempDir.appendingPathComponent("alice.vcf")
    try Data("BEGIN:VCARD\nEND:VCARD\n".utf8).write(to: vcfURL)
    guard case .ready(let vcfSession) = coordinator.prepareSession(
      for: ShareInput(files: [
        ShareInputFile(url: vcfURL, fileName: "alice.vcf", utTypeIdentifier: "public.vcard")
      ])
    ) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertEqual(vcfSession.destinations.map(\.kind), [.importVcf, .driveUpload, .mailCompose])

    // Photo/file -> Upload to Drive + Attach in Mail (no text-only Scratchpad/Note/Task)
    let photoURL = tempDir.appendingPathComponent("photo.jpg")
    try Data([0xFF, 0xD8, 0xFF]).write(to: photoURL)
    guard case .ready(let photoSession) = coordinator.prepareSession(
      for: ShareInput(files: [
        ShareInputFile(url: photoURL, fileName: "photo.jpg", mimeType: "image/jpeg", isImage: true)
      ])
    ) else {
      return XCTFail("Expected .ready state")
    }
    XCTAssertEqual(photoSession.destinations.map(\.kind), [.driveUpload, .mailCompose])
    XCTAssertEqual(photoSession.destinations.last?.title, "Attach in Mail")
  }

  // MARK: - Slice 2.2: App Lock Share Sheet privacy & Drive folder picker

  func testDriveFolderPickerDefaultsToLastUsedFolderWhenAppLockDisabledAndIgnoresCrossAccountSnapshots() throws {
    let folders = [
      SharedDriveFolderEntry(id: "fld_work", name: "Work", parentId: nil, path: "/Work"),
      SharedDriveFolderEntry(id: "fld_receipts", name: "Receipts", parentId: "fld_work", path: "/Work/Receipts"),
    ]
    let (authStore, handoffDir) = try makeAuthStore(
      appLockEnabled: false,
      driveFolders: folders,
      lastUsedFolderId: "fld_receipts"
    )
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir
    )
    let fileURL = tempDir.appendingPathComponent("invoice.pdf")
    try Data("pdf".utf8).write(to: fileURL)

    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "invoice.pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }

    let state = session.driveFolderPicker.state
    XCTAssertFalse(state.appLockEnabled)
    XCTAssertFalse(state.requiresUnlockToBrowseFolders)
    XCTAssertEqual(state.visibleFolders, folders)
    XCTAssertEqual(state.selectedFolderId, "fld_receipts")
    XCTAssertEqual(state.selectedFolderDisplayName, "/Work/Receipts")

    // Cross-account snapshot (different userId) must be ignored completely.
    let (crossStore, crossHandoffDir) = try makeAuthStore(
      userId: "usr_alice",
      appLockEnabled: false,
      driveFolders: folders,
      lastUsedFolderId: "fld_receipts",
      driveSnapshotUserId: "usr_bob"
    )
    let crossCoordinator = ShareExtensionCoordinator(
      authStore: crossStore,
      handoffRootURL: crossHandoffDir
    )
    guard case .ready(let crossSession) = crossCoordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "invoice.pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }
    XCTAssertEqual(crossSession.driveFolderPicker.state.visibleFolders, [])
    XCTAssertNil(crossSession.driveFolderPicker.state.selectedFolderId)
  }

  func testAppLockHidesDriveFolderNamesUntilBiometricUnlockAndOffersSafeRootDefault() throws {
    let folders = [
      SharedDriveFolderEntry(id: "fld_taxes", name: "2026 Taxes", parentId: nil, path: "/2026 Taxes"),
      SharedDriveFolderEntry(id: "fld_medical", name: "Medical Records", parentId: nil, path: "/Medical Records"),
    ]
    let (authStore, handoffDir) = try makeAuthStore(
      appLockEnabled: true,
      driveFolders: folders,
      lastUsedFolderId: "fld_taxes"
    )
    let authenticator = StubBiometricAuthenticator(shouldSucceed: false)
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      biometricAuthenticator: authenticator
    )
    let fileURL = tempDir.appendingPathComponent("scan.pdf")
    try Data("pdf".utf8).write(to: fileURL)

    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "scan.pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }

    // Before unlock: zero folder names exposed, safe root default offered.
    let locked = session.driveFolderPicker.state
    XCTAssertTrue(locked.appLockEnabled)
    XCTAssertTrue(locked.requiresUnlockToBrowseFolders)
    XCTAssertEqual(locked.visibleFolders, [])
    XCTAssertNil(locked.selectedFolderId)
    XCTAssertEqual(locked.primaryActionTitle, "Save to Drive (root)")
    XCTAssertEqual(locked.selectedFolderDisplayName, "Drive (root)")

    // Attempting to select a folder while locked is ignored.
    session.driveFolderPicker.selectFolder(id: "fld_medical")
    XCTAssertNil(session.driveFolderPicker.state.selectedFolderId)

    // Denied biometric attempt keeps folders hidden.
    let deniedExp = expectation(description: "unlock denied")
    session.driveFolderPicker.unlock { unlocked in
      XCTAssertFalse(unlocked)
      deniedExp.fulfill()
    }
    wait(for: [deniedExp], timeout: 2.0)
    XCTAssertEqual(authenticator.attemptCount, 1)
    XCTAssertTrue(session.driveFolderPicker.state.requiresUnlockToBrowseFolders)
    XCTAssertEqual(session.driveFolderPicker.state.visibleFolders, [])

    // Successful biometric/passcode unlock reveals folders and restores lastUsedFolderId.
    authenticator.shouldSucceed = true
    let okExp = expectation(description: "unlock ok")
    session.driveFolderPicker.unlock { unlocked in
      XCTAssertTrue(unlocked)
      okExp.fulfill()
    }
    wait(for: [okExp], timeout: 2.0)
    XCTAssertEqual(authenticator.attemptCount, 2)
    let unlocked = session.driveFolderPicker.state
    XCTAssertFalse(unlocked.requiresUnlockToBrowseFolders)
    XCTAssertEqual(unlocked.visibleFolders, folders)
    XCTAssertEqual(unlocked.selectedFolderId, "fld_taxes")
    XCTAssertEqual(unlocked.primaryActionTitle, "Upload to Drive")

    // Now selecting another folder works.
    session.driveFolderPicker.selectFolder(id: "fld_medical")
    XCTAssertEqual(session.driveFolderPicker.state.selectedFolderId, "fld_medical")
  }

  // MARK: - Slice 2.3: Atomic hand-off capture emission, Drive tus upload, & interactive wake hand-offs

  func testUploadToDriveStagesStartsBackgroundTusWithKeepBothAndDismissesImmediately() throws {
    let folders = [
      SharedDriveFolderEntry(id: "fld_receipts", name: "Receipts", parentId: nil, path: "/Receipts"),
    ]
    let (authStore, handoffDir) = try makeAuthStore(
      appLockEnabled: false,
      driveFolders: folders,
      lastUsedFolderId: "fld_receipts"
    )
    let uploader = RecordingDriveUploader(succeed: true)
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      oauthScheme: "com.tumbleweedlabs.outpost",
      driveUploader: uploader,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:15:00.000Z")! }
    )

    let photo1 = tempDir.appendingPathComponent("receipt.jpg")
    let photo2 = tempDir.appendingPathComponent("dup_dir/receipt.jpg")
    try FileManager.default.createDirectory(at: photo2.deletingLastPathComponent(), withIntermediateDirectories: true)
    try Data("first-image".utf8).write(to: photo1)
    try Data("second-image-bytes".utf8).write(to: photo2)

    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(files: [
        ShareInputFile(url: photo1, fileName: "../receipt.jpg", mimeType: "image/jpeg", isImage: true),
        ShareInputFile(url: photo2, fileName: "receipt.jpg", mimeType: "image/jpeg", isImage: true),
      ])
    ) else {
      return XCTFail("Expected .ready")
    }

    let outcome = try coordinator.uploadToDrive(session: session)
    guard case .dismissImmediately(let message) = outcome else {
      return XCTFail("Expected .dismissImmediately, got \(outcome)")
    }
    XCTAssertFalse(message.isEmpty)

    // Both uploads started via tus with collision=keep_both and selected parentId.
    XCTAssertEqual(uploader.requests.count, 2)
    XCTAssertEqual(uploader.requests[0].collision, "keep_both")
    XCTAssertEqual(uploader.requests[0].parentId, "fld_receipts")
    XCTAssertEqual(uploader.requests[0].fileName, "receipt.jpg")
    XCTAssertEqual(uploader.requests[0].byteSize, 11)
    XCTAssertEqual(uploader.requests[1].fileName, "receipt-2.jpg")
    XCTAssertEqual(uploader.requests[1].byteSize, 18)

    // Capture JSON written atomically (no leftover .tmp files) with nativeTransferIds and empty fallback files.
    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let captureFiles = try FileManager.default.contentsOfDirectory(at: capturesDir, includingPropertiesForKeys: nil)
    XCTAssertEqual(captureFiles.count, 1)
    XCTAssertTrue(captureFiles[0].lastPathComponent.hasSuffix(".json"))

    let json = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: captureFiles[0])) as? [String: Any]
    )
    XCTAssertEqual(json["schemaVersion"] as? Int, 1)
    XCTAssertEqual(json["instanceUrl"] as? String, "https://outpost.example.com")
    XCTAssertEqual(json["userId"] as? String, "usr_alice")
    XCTAssertEqual(json["createdAt"] as? String, "2026-12-22T09:15:00.000Z")
    XCTAssertEqual(json["sourcePlatform"] as? String, "ios")
    XCTAssertEqual(json["kind"] as? String, "drive_upload")
    XCTAssertTrue((json["captureId"] as? String)?.hasPrefix("cap_") == true)

    let payload = try XCTUnwrap(json["payload"] as? [String: Any])
    XCTAssertEqual(payload["parentId"] as? String, "fld_receipts")
    XCTAssertEqual((payload["files"] as? [[String: Any]])?.count, 0)
    XCTAssertEqual((payload["nativeTransferIds"] as? [String])?.count, 2)
  }

  func testUploadToDrivePersistsLastUsedFolderIdForFolderAndRootWhilePreservingSnapshot() throws {
    let folders = [
      SharedDriveFolderEntry(id: "fld_work", name: "Work", parentId: nil, path: "/Work"),
      SharedDriveFolderEntry(id: "fld_receipts", name: "Receipts", parentId: "fld_work", path: "/Work/Receipts"),
    ]
    let (authStore, handoffDir) = try makeAuthStore(
      appLockEnabled: false,
      driveFolders: folders,
      lastUsedFolderId: "fld_work"
    )
    let uploader = RecordingDriveUploader(succeed: true)
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      driveUploader: uploader,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:16:00.000Z")! }
    )

    let fileURL = tempDir.appendingPathComponent("doc.pdf")
    try Data("pdf".utf8).write(to: fileURL)

    // 1. Select a different folder and upload -> persists new lastUsedFolderId & preserves folders.
    guard case .ready(let session1) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "doc.pdf", mimeType: "application/pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }
    session1.driveFolderPicker.selectFolder(id: "fld_receipts")
    _ = try coordinator.uploadToDrive(session: session1)

    let snapAfterFolder = try XCTUnwrap(authStore.getSharedDriveFolderSnapshot())
    XCTAssertEqual(snapAfterFolder.instanceUrl, "https://outpost.example.com")
    XCTAssertEqual(snapAfterFolder.userId, "usr_alice")
    XCTAssertEqual(snapAfterFolder.folders, folders)
    XCTAssertEqual(snapAfterFolder.lastUsedFolderId, "fld_receipts")

    // 2. Next share session selects Drive (root) -> clears lastUsedFolderId to nil while preserving folders.
    guard case .ready(let session2) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "doc.pdf", mimeType: "application/pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }
    XCTAssertEqual(session2.driveFolderPicker.state.selectedFolderId, "fld_receipts")
    session2.driveFolderPicker.selectFolder(id: nil)
    _ = try coordinator.uploadToDrive(session: session2)

    let snapAfterRoot = try XCTUnwrap(authStore.getSharedDriveFolderSnapshot())
    XCTAssertEqual(snapAfterRoot.instanceUrl, "https://outpost.example.com")
    XCTAssertEqual(snapAfterRoot.userId, "usr_alice")
    XCTAssertEqual(snapAfterRoot.folders, folders)
    XCTAssertNil(snapAfterRoot.lastUsedFolderId)
  }

  func testUploadToDriveFallsBackToStagedHandoffFilesWhenNativeTusStartFails() throws {
    let (authStore, handoffDir) = try makeAuthStore(appLockEnabled: true)
    let uploader = RecordingDriveUploader(succeed: false)
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      driveUploader: uploader
    )

    let fileURL = tempDir.appendingPathComponent("notes.pdf")
    try Data("pdf-payload".utf8).write(to: fileURL)

    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: fileURL, fileName: "notes.pdf", mimeType: "application/pdf")])
    ) else {
      return XCTFail("Expected .ready")
    }

    // App Lock is enabled and locked -> safe root upload (parentId == nil).
    let outcome = try coordinator.uploadToDrive(session: session)
    guard case .dismissImmediately = outcome else {
      return XCTFail("Expected .dismissImmediately, got \(outcome)")
    }

    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let captureFile = try XCTUnwrap(
      FileManager.default.contentsOfDirectory(at: capturesDir, includingPropertiesForKeys: nil).first
    )
    let json = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: captureFile)) as? [String: Any]
    )
    let payload = try XCTUnwrap(json["payload"] as? [String: Any])
    XCTAssertNil(payload["parentId"])
    XCTAssertNil(payload["nativeTransferIds"])
    let files = try XCTUnwrap(payload["files"] as? [[String: Any]])
    XCTAssertEqual(files.count, 1)
    let relPath = try XCTUnwrap(files[0]["relativePath"] as? String)
    XCTAssertTrue(relPath.hasPrefix("files/cap_"))
    XCTAssertTrue(FileManager.default.fileExists(atPath: handoffDir.appendingPathComponent(relPath).path))
  }

  func testInteractiveHandoffsEmitContractJSONAndWakeMainApp() throws {
    let (authStore, handoffDir) = try makeAuthStore()
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      oauthScheme: "com.tumbleweedlabs.outpost.dev"
    )

    // 1. Attach in Mail
    let photoURL = tempDir.appendingPathComponent("pic.png")
    try Data("png-data".utf8).write(to: photoURL)
    guard case .ready(let mailSession) = coordinator.prepareSession(
      for: ShareInput(
        files: [ShareInputFile(url: photoURL, fileName: "pic.png", mimeType: "image/png", isImage: true)],
        plainText: "See attached",
        subject: "Photo"
      )
    ) else {
      return XCTFail("Expected .ready")
    }
    let mailOutcome = try coordinator.handoffToMailCompose(session: mailSession)
    XCTAssertEqual(mailOutcome, .openMainApp(url: URL(string: "com.tumbleweedlabs.outpost.dev://share")!))

    // 2. Promoted Open in Outpost
    guard case .ready(let urlSession) = coordinator.prepareSession(
      for: ShareInput(urls: [URL(string: "https://outpost.example.com/mail/threads/thr_9")!])
    ) else {
      return XCTFail("Expected .ready")
    }
    let urlOutcome = try coordinator.handoffOpenWorkspaceURL(session: urlSession)
    XCTAssertEqual(urlOutcome, .openMainApp(url: URL(string: "com.tumbleweedlabs.outpost.dev://share")!))

    // 3. webcal:// Subscribe to Calendar
    guard case .ready(let webcalSession) = coordinator.prepareSession(
      for: ShareInput(urls: [URL(string: "webcal://cal.example.org/holidays.ics")!], subject: "Holidays")
    ) else {
      return XCTFail("Expected .ready")
    }
    let webcalOutcome = try coordinator.handoffWebcalSubscribe(session: webcalSession)
    XCTAssertEqual(webcalOutcome, .openMainApp(url: URL(string: "com.tumbleweedlabs.outpost.dev://share")!))

    // 4. .ics import & .vcf import
    let icsURL = tempDir.appendingPathComponent("invite.ics")
    try Data("BEGIN:VCALENDAR\nEND:VCALENDAR\n".utf8).write(to: icsURL)
    guard case .ready(let icsSession) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: icsURL, fileName: "invite.ics", mimeType: "text/calendar")])
    ) else {
      return XCTFail("Expected .ready")
    }
    XCTAssertEqual(
      try coordinator.handoffImportIcs(session: icsSession),
      .openMainApp(url: URL(string: "com.tumbleweedlabs.outpost.dev://share")!)
    )

    let vcfURL = tempDir.appendingPathComponent("contact.vcf")
    try Data("BEGIN:VCARD\nEND:VCARD\n".utf8).write(to: vcfURL)
    guard case .ready(let vcfSession) = coordinator.prepareSession(
      for: ShareInput(files: [ShareInputFile(url: vcfURL, fileName: "contact.vcf", mimeType: "text/vcard")])
    ) else {
      return XCTFail("Expected .ready")
    }
    XCTAssertEqual(
      try coordinator.handoffImportVcf(session: vcfSession),
      .openMainApp(url: URL(string: "com.tumbleweedlabs.outpost.dev://share")!)
    )

    // Verify all 5 distinct captures exist with valid contract kinds & staged files on disk.
    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let files = try FileManager.default.contentsOfDirectory(at: capturesDir, includingPropertiesForKeys: nil)
    XCTAssertEqual(files.count, 5)
    let kinds = try Set(files.compactMap { url -> String? in
      let obj = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
      return obj?["kind"] as? String
    })
    XCTAssertEqual(kinds, ["mail_compose", "open_workspace_url", "webcal_subscribe", "import_ics", "import_vcf"])
  }

  // MARK: - Slice 2.4: Inline Scratchpad, New Note, Quick-add Task (online + 401 refresh + offline fallback)

  func testAppendToScratchpadOnlineAnd401RefreshRetryAndOfflineFallbackPreservingIdempotencyKey() throws {
    // 1. Online with scratchpad_append capability -> POST /api/v1/notes/scratchpad/append, no capture written.
    let httpClient = StubShareHttpClient(responses: [
      .success(ShareHttpResponse(statusCode: 200, body: Data("{\"ok\":true}".utf8))),
    ])
    let (authStore, handoffDir) = try makeAuthStore(capabilities: ["scratchpad_append"])
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      httpClient: httpClient,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:20:00.000Z")! }
    )
    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(
        urls: [URL(string: "https://example.com/guide")!],
        plainText: "Great guide"
      )
    ) else {
      return XCTFail("Expected .ready")
    }

    let onlineOutcome = try coordinator.appendToScratchpad(
      session: session,
      text: "Great guide\nhttps://example.com/guide"
    )
    XCTAssertEqual(onlineOutcome, .completedOnline(message: "Appended to Scratchpad"))
    XCTAssertEqual(httpClient.requests.count, 1)
    let req = httpClient.requests[0]
    XCTAssertEqual(req.method, "POST")
    XCTAssertEqual(req.url.absoluteString, "https://outpost.example.com/api/v1/notes/scratchpad/append")
    XCTAssertEqual(req.headers["Authorization"], "Bearer at_valid")
    XCTAssertEqual(req.headers["X-Outpost-Mobile-Protocol"], "1")
    XCTAssertNotNil(req.headers["Idempotency-Key"])
    let bodyObj = try XCTUnwrap(
      JSONSerialization.jsonObject(with: req.body ?? Data()) as? [String: Any]
    )
    XCTAssertEqual(bodyObj["text"] as? String, "Great guide\nhttps://example.com/guide")
    XCTAssertFalse(FileManager.default.fileExists(atPath: handoffDir.path))

    // 2. Network error during online append -> falls back to durable offline capture preserving exact Idempotency-Key.
    let failingClient = StubShareHttpClient(responses: [
      .failure(URLError(.notConnectedToInternet)),
    ])
    let offlineCoordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      httpClient: failingClient,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:21:00.000Z")! }
    )
    let fallbackOutcome = try offlineCoordinator.appendToScratchpad(
      session: session,
      text: "Offline snippet"
    )
    XCTAssertEqual(fallbackOutcome, .savedOffline(message: "Saved offline — will sync when online"))
    XCTAssertEqual(failingClient.requests.count, 1)
    let attemptedKey = try XCTUnwrap(failingClient.requests[0].headers["Idempotency-Key"])

    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let captureFile = try XCTUnwrap(
      FileManager.default.contentsOfDirectory(at: capturesDir, includingPropertiesForKeys: nil).first
    )
    let captureJSON = try XCTUnwrap(
      JSONSerialization.jsonObject(with: Data(contentsOf: captureFile)) as? [String: Any]
    )
    XCTAssertEqual(captureJSON["kind"] as? String, "scratchpad_append")
    XCTAssertEqual(captureJSON["idempotencyKey"] as? String, attemptedKey)
    XCTAssertEqual((captureJSON["payload"] as? [String: Any])?["text"] as? String, "Offline snippet")
    XCTAssertEqual(
      (captureJSON["payload"] as? [String: Any])?["sourceUrl"] as? String,
      "https://example.com/guide"
    )

    // 3. Missing scratchpad_append capability -> skips HTTP completely and writes offline capture.
    let (legacyStore, legacyHandoffDir) = try makeAuthStore(capabilities: [])
    let untouchedHttp = StubShareHttpClient(responses: [])
    let legacyCoordinator = ShareExtensionCoordinator(
      authStore: legacyStore,
      handoffRootURL: legacyHandoffDir,
      httpClient: untouchedHttp
    )
    guard case .ready(let legacySession) = legacyCoordinator.prepareSession(
      for: ShareInput(plainText: "Older server snippet")
    ) else {
      return XCTFail("Expected .ready")
    }
    let legacyOutcome = try legacyCoordinator.appendToScratchpad(
      session: legacySession,
      text: "Older server snippet"
    )
    XCTAssertEqual(legacyOutcome, .savedOffline(message: "Saved offline — will sync when online"))
    XCTAssertEqual(untouchedHttp.requests.count, 0)
  }

  func testNewNoteAndQuickAddTaskOnlineAndOfflineFallback() throws {
    let httpClient = StubShareHttpClient(responses: [
      .success(ShareHttpResponse(statusCode: 201, body: Data("{\"id\":\"itm_1\"}".utf8))),
      .success(ShareHttpResponse(statusCode: 201, body: Data("{\"id\":\"tsk_1\"}".utf8))),
      .success(ShareHttpResponse(statusCode: 503, body: Data())),
      .failure(URLError(.timedOut)),
    ])
    let (authStore, handoffDir) = try makeAuthStore()
    let coordinator = ShareExtensionCoordinator(
      authStore: authStore,
      handoffRootURL: handoffDir,
      httpClient: httpClient,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:25:00.000Z")! }
    )
    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(plainText: "Call dentist tomorrow")
    ) else {
      return XCTFail("Expected .ready")
    }

    // 1. Online New Note
    let noteOnline = try coordinator.createNewNote(
      session: session,
      title: "Dentist Reminder",
      content: "Call dentist tomorrow"
    )
    XCTAssertEqual(noteOnline, .completedOnline(message: "Saved to Notes"))
    XCTAssertEqual(httpClient.requests[0].url.absoluteString, "https://outpost.example.com/api/v1/notes")
    let noteBody = try XCTUnwrap(
      JSONSerialization.jsonObject(with: httpClient.requests[0].body ?? Data()) as? [String: Any]
    )
    XCTAssertEqual(noteBody["name"] as? String, "Dentist Reminder.md")
    XCTAssertEqual(noteBody["content"] as? String, "Call dentist tomorrow")
    XCTAssertEqual(noteBody["auto_number"] as? Bool, true)

    // 2. Online Quick-add Task (Inbox Stage -> omits column_id)
    let taskOnline = try coordinator.createQuickTask(
      session: session,
      title: "Call dentist tomorrow",
      description: "Ask for morning slot"
    )
    XCTAssertEqual(taskOnline, .completedOnline(message: "Added to Tasks"))
    XCTAssertEqual(httpClient.requests[1].url.absoluteString, "https://outpost.example.com/api/v1/tasks")
    XCTAssertNotNil(httpClient.requests[1].headers["Idempotency-Key"])
    let taskBody = try XCTUnwrap(
      JSONSerialization.jsonObject(with: httpClient.requests[1].body ?? Data()) as? [String: Any]
    )
    XCTAssertEqual(taskBody["title"] as? String, "Call dentist tomorrow")
    XCTAssertEqual(taskBody["description"] as? String, "Ask for morning slot")
    XCTAssertNil(taskBody["column_id"])

    // 3. Offline fallback for New Note (503) & Quick-add Task (timeout)
    XCTAssertEqual(
      try coordinator.createNewNote(session: session, title: "Draft", content: "Offline note"),
      .savedOffline(message: "Saved offline — will sync when online")
    )
    XCTAssertEqual(
      try coordinator.createQuickTask(session: session, title: "Offline task", description: nil),
      .savedOffline(message: "Saved offline — will sync when online")
    )

    let capturesDir = handoffDir.appendingPathComponent("captures", isDirectory: true)
    let captureFiles = try FileManager.default.contentsOfDirectory(at: capturesDir, includingPropertiesForKeys: nil)
    XCTAssertEqual(captureFiles.count, 2)
    let parsed = try captureFiles.compactMap { url in
      try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: Any]
    }
    let noteCap = try XCTUnwrap(parsed.first(where: { ($0["kind"] as? String) == "new_note" }))
    XCTAssertEqual((noteCap["payload"] as? [String: Any])?["title"] as? String, "Draft")
    XCTAssertEqual((noteCap["payload"] as? [String: Any])?["content"] as? String, "Offline note")

    let taskCap = try XCTUnwrap(parsed.first(where: { ($0["kind"] as? String) == "quick_task" }))
    XCTAssertEqual((taskCap["payload"] as? [String: Any])?["title"] as? String, "Offline task")
    XCTAssertNil((taskCap["payload"] as? [String: Any])?["columnId"])
  }

  func testUnauthorizedOnlineActionRefreshesTokenOnceAndRetriesWithSameIdempotencyKey() throws {
    let authHttp = StubAuthRefreshClient(
      response: AuthHttpResponse(
        statusCode: 200,
        body: Data(
          """
          {"access_token":"at_refreshed","refresh_token":"rt_new","expires_in":3600,"family_id":"oaf_test"}
          """.utf8
        )
      )
    )
    let authDir = tempDir.appendingPathComponent("refresh-auth", isDirectory: true)
    let metaDir = tempDir.appendingPathComponent("refresh-meta", isDirectory: true)
    let handoffDir = tempDir.appendingPathComponent("refresh-handoff", isDirectory: true)
    let store = OutpostAuthStoreCore(
      lock: NoOpAuthLock(),
      credentialStorage: InMemoryCredentialStorage(),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: authDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: authDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: metaDir,
        shareHandoffDirectoryURL: handoffDir
      ),
      httpClient: authHttp,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:30:00.000Z")! }
    )
    try store.saveCredentials(
      AuthCredentialRecord(
        instanceUrl: "https://outpost.example.com",
        clientId: "outpost-mobile",
        familyId: "oaf_test",
        refreshToken: "rt_old",
        accessToken: "at_stale",
        accessExpiresAt: "2026-12-22T12:00:00.000Z"
      ),
      userId: "usr_alice"
    )

    let shareHttp = StubShareHttpClient(responses: [
      .success(ShareHttpResponse(statusCode: 401, body: Data())),
      .success(ShareHttpResponse(statusCode: 201, body: Data("{\"id\":\"tsk_2\"}".utf8))),
    ])
    let coordinator = ShareExtensionCoordinator(
      authStore: store,
      handoffRootURL: handoffDir,
      httpClient: shareHttp,
      clock: { OutpostAuthStoreCore.parseISO8601("2026-12-22T09:30:00.000Z")! }
    )
    guard case .ready(let session) = coordinator.prepareSession(
      for: ShareInput(plainText: "Retry task")
    ) else {
      return XCTFail("Expected .ready")
    }

    let outcome = try coordinator.createQuickTask(session: session, title: "Retry task", description: nil)
    XCTAssertEqual(outcome, .completedOnline(message: "Added to Tasks"))
    XCTAssertEqual(shareHttp.requests.count, 2)
    XCTAssertEqual(shareHttp.requests[0].headers["Authorization"], "Bearer at_stale")
    XCTAssertEqual(shareHttp.requests[1].headers["Authorization"], "Bearer at_refreshed")
    XCTAssertEqual(
      shareHttp.requests[0].headers["Idempotency-Key"],
      shareHttp.requests[1].headers["Idempotency-Key"]
    )
  }

  func testZeroSQLiteAndZeroReactNativeAccessInShareExtensionSources() throws {
    let packageRoot = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent() // OutpostShareCoreTests
      .deletingLastPathComponent() // Tests
      .deletingLastPathComponent() // ios

    let dirsToScan = [
      packageRoot.appendingPathComponent("Core", isDirectory: true),
      packageRoot.appendingPathComponent("ShareExtension", isDirectory: true),
    ]
    let forbiddenTokens = [
      "import SQLite3",
      "import GRDB",
      "import FMDB",
      "sqlite3_",
      "durable.db",
      "cache.db",
      "import ExpoModulesCore",
      "import React",
      "hermes",
    ]

    var scannedCount = 0
    for dir in dirsToScan {
      guard FileManager.default.fileExists(atPath: dir.path) else { continue }
      let files = try FileManager.default.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil)
        .filter { $0.pathExtension == "swift" }
      for fileURL in files {
        scannedCount += 1
        let source = try String(contentsOf: fileURL, encoding: .utf8)
        for token in forbiddenTokens {
          XCTAssertFalse(
            source.contains(token),
            "\(fileURL.lastPathComponent) must never reference forbidden token \"\(token)\" (ADR-0035 / ADR-0036)"
          )
        }
      }
    }
    XCTAssertGreaterThanOrEqual(scannedCount, 5)
  }
}

private final class StubShareHttpClient: ShareHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var responses: [Result<ShareHttpResponse, Error>]
  private(set) var requests: [ShareHttpRequest] = []

  init(responses: [Result<ShareHttpResponse, Error>]) {
    self.responses = responses
  }

  func send(_ request: ShareHttpRequest) throws -> ShareHttpResponse {
    let next: Result<ShareHttpResponse, Error> = lock.withLock {
      requests.append(request)
      if responses.isEmpty {
        return .failure(URLError(.badServerResponse))
      }
      return responses.removeFirst()
    }
    return try next.get()
  }
}

private final class StubAuthRefreshClient: AuthHttpClient, @unchecked Sendable {
  private let response: AuthHttpResponse

  init(response: AuthHttpResponse) {
    self.response = response
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    response
  }
}

private final class RecordingDriveUploader: ShareDriveUploader, @unchecked Sendable {
  private let lock = NSLock()
  private let succeed: Bool
  private(set) var requests: [ShareDriveUploadRequest] = []

  init(succeed: Bool) {
    self.succeed = succeed
  }

  func startBackgroundUpload(_ request: ShareDriveUploadRequest) throws {
    lock.withLock {
      requests.append(request)
    }
    if !succeed {
      throw NSError(domain: "RecordingDriveUploader", code: 1, userInfo: [NSLocalizedDescriptionKey: "Simulated tus failure"])
    }
  }
}

private final class StubBiometricAuthenticator: ShareBiometricAuthenticator, @unchecked Sendable {
  private let lock = NSLock()
  private var _shouldSucceed: Bool
  private var _attemptCount: Int = 0

  var shouldSucceed: Bool {
    get { lock.withLock { _shouldSucceed } }
    set { lock.withLock { _shouldSucceed = newValue } }
  }

  var attemptCount: Int {
    lock.withLock { _attemptCount }
  }

  init(shouldSucceed: Bool) {
    self._shouldSucceed = shouldSucceed
  }

  func authenticate(reason: String, completion: @escaping @Sendable (Result<Void, Error>) -> Void) {
    let succeed = lock.withLock { () -> Bool in
      _attemptCount += 1
      return _shouldSucceed
    }
    if succeed {
      completion(.success(()))
    } else {
      completion(.failure(NSError(domain: "StubBiometric", code: -2, userInfo: [NSLocalizedDescriptionKey: "Cancelled"])))
    }
  }
}

private final class NoOpAuthLock: AuthLock, @unchecked Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T {
    try body()
  }

  func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T {
    try body()
  }
}

private final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var record: AuthCredentialRecord?

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    guard let record else { return .empty }
    return .ok(record)
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = record
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    self.record = nil
  }
}

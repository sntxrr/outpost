import XCTest
@testable import OutpostTusCore

final class OutpostTusCoreTests: XCTestCase {
  private var tempDir: URL!

  override func setUpWithError() throws {
    tempDir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
  }

  override func tearDownWithError() throws {
    try? FileManager.default.removeItem(at: tempDir)
  }

  private func makeRecord(_ id: String, state: TransferState, updatedAt: Date = Date()) -> TransferRecord {
    TransferRecord(
      transferId: id,
      kind: .upload,
      state: state,
      instanceUrl: "https://outpost.example.com",
      protocolRevision: 1,
      requiresUnmeteredNetwork: false,
      totalBytes: 10,
      updatedAt: updatedAt
    )
  }

  func testRecordStoreSurvivesReloadAndPrunesOnlyOldTerminalRecords() {
    let file = tempDir.appendingPathComponent("records.json")
    let store = TransferRecordStore(fileURL: file)
    let old = Date(timeIntervalSince1970: 1_000)
    store.put(makeRecord("done-old", state: .completed, updatedAt: old))
    store.put(makeRecord("paused-old", state: .paused, updatedAt: old))
    store.put(makeRecord("done-new", state: .completed))
    store.update("paused-old") { $0.bytesTransferred = 7 }

    let reloaded = TransferRecordStore(fileURL: file)
    XCTAssertEqual(reloaded.get("paused-old")?.bytesTransferred, 7)
    reloaded.pruneTerminal(olderThan: Date(timeIntervalSince1970: 2_000))
    XCTAssertEqual(reloaded.all().map(\.transferId), ["done-new", "paused-old"])

    // Pruning persisted too.
    XCTAssertNil(TransferRecordStore(fileURL: file).get("done-old"))
  }

  func testUnpersistedProgressIsNotWrittenUntilTheNextPersist() {
    let file = tempDir.appendingPathComponent("records.json")
    let store = TransferRecordStore(fileURL: file)
    store.put(makeRecord("a", state: .running))
    store.update("a", persist: false) { $0.bytesTransferred = 5 }
    XCTAssertEqual(store.get("a")?.bytesTransferred, 5)
    XCTAssertEqual(TransferRecordStore(fileURL: file).get("a")?.bytesTransferred, 0)
  }

  func testRemoveAllReturnsEverythingAndLeavesAnEmptyStoreOnDisk() {
    let file = tempDir.appendingPathComponent("records.json")
    let store = TransferRecordStore(fileURL: file)
    store.put(makeRecord("a", state: .running))
    store.put(makeRecord("b", state: .paused))
    XCTAssertEqual(store.removeAll().map(\.transferId).sorted(), ["a", "b"])
    XCTAssertTrue(TransferRecordStore(fileURL: file).all().isEmpty)
  }

  func testOfflineDestinationStaysInsideTheOfflineRoot() {
    let paths = TransferPaths(applicationSupport: tempDir)
    XCTAssertEqual(
      paths.offlineDestination(relativePath: "item/etag/report.pdf")?.path,
      tempDir.appendingPathComponent("outpost-offline/item/etag/report.pdf").standardizedFileURL.path
    )
    for bad in ["", "/etc/passwd", "../outpost-transfers/records.json", "a/../../b", "a//b", "./a", "a\\b"] {
      XCTAssertNil(paths.offlineDestination(relativePath: bad), bad)
    }
  }

  func testEndpointsRequireHttpsExceptLoopback() {
    XCTAssertEqual(
      TransferHTTP.uploadsEndpoint(instanceUrl: "https://host.ts.net:5200/")?.absoluteString,
      "https://host.ts.net:5200/api/v1/uploads"
    )
    XCTAssertEqual(
      TransferHTTP.downloadEndpoint(instanceUrl: "https://outpost.example.com", itemId: "abc-123")?.absoluteString,
      "https://outpost.example.com/api/v1/drive/items/abc-123/download"
    )
    XCTAssertNotNil(TransferHTTP.uploadsEndpoint(instanceUrl: "http://localhost:8080"))
    XCTAssertNil(TransferHTTP.uploadsEndpoint(instanceUrl: "http://outpost.example.com"))
    XCTAssertNil(TransferHTTP.uploadsEndpoint(instanceUrl: "https://user:pw@outpost.example.com"))
    XCTAssertNil(TransferHTTP.downloadEndpoint(instanceUrl: "https://outpost.example.com", itemId: "../admin"))
  }

  func testUploadLocationMustStayOnTheInstanceOrigin() {
    let instance = "https://outpost.example.com/"
    let same: [String] = [
      "https://outpost.example.com/api/v1/uploads/abc",
      "https://OUTPOST.example.com:443/api/v1/uploads/abc",
      "HTTPS://outpost.example.com/elsewhere?x=1",
    ]
    for url in same {
      XCTAssertTrue(TransferHTTP.isSameOrigin(URL(string: url)!, instanceUrl: instance), url)
    }
    let foreign: [String] = [
      "https://evil.example.com/api/v1/uploads/abc",
      "https://outpost.example.com.evil.example/api/v1/uploads/abc",
      "https://outpost.example.com:8443/api/v1/uploads/abc",
      "http://outpost.example.com/api/v1/uploads/abc",
      "https://user@outpost.example.com/api/v1/uploads/abc",
      "ftp://outpost.example.com/api/v1/uploads/abc",
    ]
    for url in foreign {
      XCTAssertFalse(TransferHTTP.isSameOrigin(URL(string: url)!, instanceUrl: instance), url)
    }
    // A relative Location resolves against the creation endpoint and stays on the Instance.
    let endpoint = TransferHTTP.uploadsEndpoint(instanceUrl: "https://host.ts.net:5200")!
    XCTAssertTrue(TransferHTTP.isSameOrigin(URL(string: "/api/v1/uploads/abc", relativeTo: endpoint)!, instanceUrl: "https://host.ts.net:5200"))
    XCTAssertFalse(TransferHTTP.isSameOrigin(URL(string: "//evil.example.com/x", relativeTo: endpoint)!, instanceUrl: "https://host.ts.net:5200"))
    XCTAssertFalse(TransferHTTP.isSameOrigin(URL(string: "https://host.ts.net/api/v1/uploads/abc")!, instanceUrl: "https://host.ts.net:5200"))
    XCTAssertTrue(TransferHTTP.isSameOrigin(URL(string: "http://localhost:8080/api/v1/uploads/abc")!, instanceUrl: "http://localhost:8080"))
    // An instanceUrl that is not a valid Instance origin trusts nothing.
    XCTAssertFalse(TransferHTTP.isSameOrigin(URL(string: "http://outpost.example.com/x")!, instanceUrl: "http://outpost.example.com"))
  }

  func testErrorInfoPrefersProblemCodeAndFlagsUnauthorized() {
    let conflict = TransferHTTP.errorInfo(
      status: 409,
      body: Data(#"{"code":"name_conflict","detail":"A file with that name exists."}"#.utf8),
      fallbackCode: "upload_failed"
    )
    XCTAssertEqual(conflict, TransferErrorInfo(code: "name_conflict", message: "A file with that name exists.", httpStatus: 409))

    let expired = TransferHTTP.errorInfo(
      status: 404,
      body: Data(#"{"code":"not_found"}"#.utf8),
      fallbackCode: "upload_failed"
    )
    XCTAssertEqual(expired.code, "upload_session_expired")
    XCTAssertEqual(expired.httpStatus, 404)

    let missingDownload = TransferHTTP.errorInfo(status: 404, body: nil, fallbackCode: "download_failed")
    XCTAssertEqual(missingDownload.code, "download_failed")

    XCTAssertEqual(TransferHTTP.errorInfo(status: 401, body: nil, fallbackCode: "x").code, "unauthorized")
  }

  func testSnapshotOnlyExposesUploadUrlOnceCompleted() {
    var record = makeRecord("a", state: .running)
    record.uploadUrl = "https://outpost.example.com/api/v1/uploads/1"
    XCTAssertNil(record.snapshot()["result"])
    record.state = .completed
    record.itemId = "item-1"
    let result = record.snapshot()["result"] as? [String: Any]
    XCTAssertEqual(result?["itemId"] as? String, "item-1")
    XCTAssertEqual(result?["uploadUrl"] as? String, "https://outpost.example.com/api/v1/uploads/1")
  }

  func testUploadFailuresSurfaceConflictsButRetryOffsetMismatchesAndRecoverExpiredSessions() {
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 409, phase: .create), .fail)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 409, phase: .patch), .retryLater)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 401, phase: .patch), .refreshToken)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 404, phase: .resume), .sessionExpired)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 410, phase: .patch), .sessionExpired)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 404, phase: .create), .fail)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: nil, phase: .patch), .retryLater)
    XCTAssertEqual(TransferHTTP.classifyUploadFailure(status: 503, phase: .create), .retryLater)
    XCTAssertEqual(
      TransferHTTP.errorInfo(status: 404, body: Data(#"{"code":"parent_not_found"}"#.utf8), fallbackCode: "upload_failed").code,
      "parent_not_found"
    )
    XCTAssertEqual(
      TransferHTTP.errorInfo(status: 404, body: Data(#"{"code":"not_found"}"#.utf8), fallbackCode: "upload_failed").code,
      "upload_session_expired"
    )
  }

  func testParkingHidesPausedUploadMetadataFromStartAndKeepsTheStagedBytes() throws {
    let id = UUID()
    let other = UUID()
    let staged = tempDir.appendingPathComponent("\(id.uuidString)clip.mov")
    try Data("bytes".utf8).write(to: staged)
    try Data("meta".utf8).write(to: staged.appendingPathExtension("plist"))
    try Data("other".utf8).write(to: tempDir.appendingPathComponent("\(other.uuidString)b.mov.plist"))

    XCTAssertEqual(TusParking.park(id: id, storage: tempDir), 1)
    let plists = try FileManager.default.contentsOfDirectory(atPath: tempDir.path).filter { $0.hasSuffix(".plist") }
    XCTAssertEqual(plists, ["\(other.uuidString)b.mov.plist"], "only the other upload stays visible to start()")
    XCTAssertEqual(TusParking.stagedFile(id: id, storage: tempDir)?.lastPathComponent, staged.lastPathComponent)

    // TUSKit may write a newer plist after the cancel. Parking again hides it too...
    try Data("newer".utf8).write(to: staged.appendingPathExtension("plist"))
    XCTAssertEqual(TusParking.park(id: id, storage: tempDir), 1)
    XCTAssertEqual(TusParking.unpark(id: id, storage: tempDir), 1)
    XCTAssertEqual(try String(contentsOf: staged.appendingPathExtension("plist"), encoding: .utf8), "newer")
    XCTAssertEqual(TusParking.unpark(id: id, storage: tempDir), 0)

    // ...and when it lands after parking, unparking keeps that newest copy.
    XCTAssertEqual(TusParking.park(id: id, storage: tempDir), 1)
    try Data("latest".utf8).write(to: staged.appendingPathExtension("plist"))
    XCTAssertEqual(TusParking.unpark(id: id, storage: tempDir), 1)
    XCTAssertEqual(try String(contentsOf: staged.appendingPathExtension("plist"), encoding: .utf8), "latest")
    XCTAssertFalse(FileManager.default.fileExists(atPath: staged.appendingPathExtension("plist").appendingPathExtension("parked").path))
  }

  func testResumeDataGetsAFreshBearerTokenOrIsRejected() throws {
    var request = URLRequest(url: URL(string: "https://outpost.example.com/api/v1/drive/items/itm_1/download")!)
    request.setValue("Bearer old-token", forHTTPHeaderField: "Authorization")
    request.setValue("1", forHTTPHeaderField: "X-Outpost-Mobile-Protocol")
    let archived = try XCTUnwrap(ResumeDataRewriter.archiveRequest(request))
    let resumeData = try PropertyListSerialization.data(
      fromPropertyList: [
        "NSURLSessionResumeCurrentRequest": archived,
        "NSURLSessionResumeOriginalRequest": archived,
        "NSURLSessionResumeBytesReceived": 4096,
      ],
      format: .binary,
      options: 0
    )

    let rewritten = try XCTUnwrap(ResumeDataRewriter.replacingAuthorization(in: resumeData, with: "new-token"))
    let plist = try XCTUnwrap(PropertyListSerialization.propertyList(from: rewritten, format: nil) as? [String: Any])
    for key in ResumeDataRewriter.requestKeys {
      let restored = try XCTUnwrap(ResumeDataRewriter.unarchiveRequest(try XCTUnwrap(plist[key] as? Data)))
      XCTAssertEqual(restored.value(forHTTPHeaderField: "Authorization"), "Bearer new-token")
      XCTAssertEqual(restored.value(forHTTPHeaderField: "X-Outpost-Mobile-Protocol"), "1")
    }
    XCTAssertEqual(plist["NSURLSessionResumeBytesReceived"] as? Int, 4096)
    XCTAssertNil(ResumeDataRewriter.replacingAuthorization(in: Data("not a plist".utf8), with: "t"))
  }

  func testKeyedArchiveResumeDataFromCurrentIOSGetsAFreshTokenAndKeepsItsShape() throws {
    // iOS 12 and later store resume data as a keyed archive of the dictionary.
    var request = URLRequest(url: URL(string: "https://outpost.example.com/api/v1/drive/items/itm_1/download")!)
    request.setValue("Bearer old-token", forHTTPHeaderField: "Authorization")
    let archivedRequest = try XCTUnwrap(ResumeDataRewriter.archiveRequest(request))
    let dictionary: NSDictionary = [
      "NSURLSessionResumeCurrentRequest": archivedRequest,
      "NSURLSessionResumeOriginalRequest": archivedRequest,
      "NSURLSessionResumeBytesReceived": 63375,
      "NSURLSessionResumeEntityTag": "\"etag\"",
    ]
    let archiver = NSKeyedArchiver(requiringSecureCoding: false)
    archiver.encode(dictionary, forKey: NSKeyedArchiveRootObjectKey)
    archiver.finishEncoding()

    let rewritten = try XCTUnwrap(ResumeDataRewriter.replacingAuthorization(in: archiver.encodedData, with: "new-token"))
    let unarchiver = try NSKeyedUnarchiver(forReadingFrom: rewritten)
    unarchiver.requiresSecureCoding = false
    let restored = try XCTUnwrap(unarchiver.decodeObject(forKey: NSKeyedArchiveRootObjectKey) as? [String: Any])
    for key in ResumeDataRewriter.requestKeys {
      let request = try XCTUnwrap(ResumeDataRewriter.unarchiveRequest(try XCTUnwrap(restored[key] as? Data)))
      XCTAssertEqual(request.value(forHTTPHeaderField: "Authorization"), "Bearer new-token")
    }
    XCTAssertEqual(restored["NSURLSessionResumeBytesReceived"] as? Int, 63375)
    XCTAssertEqual(restored["NSURLSessionResumeEntityTag"] as? String, "\"etag\"")
  }

  func testSubspecIsolationPodspecAndCoreTransfersHaveZeroExpoOrUIKitImports() throws {
    let testFileURL = URL(fileURLWithPath: #filePath)
    // .../mobile/modules/outpost-tus/ios/Tests/OutpostTusCoreTests/OutpostTusCoreTests.swift -> .../ios
    let iosRoot = testFileURL
      .deletingLastPathComponent()
      .deletingLastPathComponent()
      .deletingLastPathComponent()
    let podspecURL = iosRoot.appendingPathComponent("OutpostTus.podspec")
    let podspec = try String(contentsOf: podspecURL, encoding: .utf8)

    XCTAssertTrue(podspec.contains("s.default_subspec"), "OutpostTus.podspec must declare default_subspec")
    XCTAssertTrue(podspec.contains("s.subspec 'Core'"), "Missing Core subspec")
    XCTAssertTrue(podspec.contains("s.subspec 'Transfers'"), "Missing Transfers subspec")
    XCTAssertTrue(podspec.contains("s.subspec 'Expo'"), "Missing Expo subspec")

    // Core and Transfers source files must never import ExpoModulesCore, React, or UIKit.
    for subdir in ["Core", "Transfers"] {
      let dirURL = iosRoot.appendingPathComponent(subdir, isDirectory: true)
      let files = try FileManager.default.contentsOfDirectory(at: dirURL, includingPropertiesForKeys: nil)
        .filter { $0.pathExtension == "swift" }
      XCTAssertFalse(files.isEmpty, "Expected Swift files in \(subdir)")
      for file in files {
        let source = try String(contentsOf: file, encoding: .utf8)
        XCTAssertFalse(source.contains("import ExpoModulesCore"), "\(file.lastPathComponent) must not import ExpoModulesCore")
        XCTAssertFalse(source.contains("import React"), "\(file.lastPathComponent) must not import React")
        XCTAssertFalse(source.contains("import UIKit"), "\(file.lastPathComponent) must not import UIKit")
      }
    }
  }

  func testAppGroupStagingPathsExcludeBackupAndSessionConfigurationsSetSharedContainerIdentifier() throws {
    let appSupport = tempDir.appendingPathComponent("app-support", isDirectory: true)
    let appGroup = tempDir.appendingPathComponent("app-group", isDirectory: true)
    let groupId = "group.com.tumbleweedlabs.outpost"

    let appPaths = TransferPaths(
      applicationSupport: appSupport,
      sharedContainer: appGroup,
      appGroupIdentifier: groupId,
      process: .app
    )
    let sharePaths = TransferPaths(
      applicationSupport: appSupport,
      sharedContainer: appGroup,
      appGroupIdentifier: groupId,
      process: .shareExtension
    )
    let fpPaths = TransferPaths(
      applicationSupport: appSupport,
      sharedContainer: appGroup,
      appGroupIdentifier: groupId,
      process: .fileProvider
    )

    try appPaths.ensureProcessDirectories()
    try sharePaths.ensureProcessDirectories()
    try fpPaths.ensureProcessDirectories()

    // Each process has its own isolated records.json and tus storage folder.
    XCTAssertNotEqual(appPaths.recordsFile, sharePaths.recordsFile)
    XCTAssertNotEqual(sharePaths.recordsFile, fpPaths.recordsFile)
    XCTAssertNotEqual(appPaths.tusStorage(bucket: "4m"), sharePaths.tusStorage(bucket: "4m"))
    XCTAssertTrue(sharePaths.recordsFile.path.hasPrefix(appGroup.path))
    XCTAssertTrue(fpPaths.recordsFile.path.hasPrefix(appGroup.path))

    // App Group staging directories are excluded from iCloud backup.
    for dir in [
      try XCTUnwrap(sharePaths.sharedTransfersRoot),
      sharePaths.processRoot(for: .shareExtension),
      sharePaths.extensionStagingDir(for: .shareExtension),
      fpPaths.processRoot(for: .fileProvider),
    ] {
      let values = try dir.resourceValues(forKeys: [.isExcludedFromBackupKey])
      XCTAssertEqual(values.isExcludedFromBackup, true, "Expected backup exclusion for \(dir.path)")
    }

    // Session configurations partition identifiers per process and set sharedContainerIdentifier on extensions.
    let baseId = TransferSessionConfigurationFactory.baseSessionIdentifier(
      appGroupIdentifier: groupId,
      bundleIdentifier: "com.tumbleweedlabs.outpost.share"
    )
    XCTAssertEqual(baseId, "com.tumbleweedlabs.outpost.outpost-tus")

    let appFactory = TransferSessionConfigurationFactory(
      baseIdentifier: baseId,
      process: .app,
      sharedContainerIdentifier: groupId
    )
    let shareFactory = TransferSessionConfigurationFactory(
      baseIdentifier: baseId,
      process: .shareExtension,
      sharedContainerIdentifier: groupId
    )
    let fpFactory = TransferSessionConfigurationFactory(
      baseIdentifier: baseId,
      process: .fileProvider,
      sharedContainerIdentifier: groupId
    )

    let appCfg = appFactory.makeUploadSessionConfiguration(bucketName: "4m", unmetered: false)
    let shareCfg = shareFactory.makeUploadSessionConfiguration(bucketName: "4m", unmetered: false)
    let fpCfg = fpFactory.makeUploadSessionConfiguration(bucketName: "4m", unmetered: true)

    XCTAssertEqual(appCfg.identifier, "com.tumbleweedlabs.outpost.outpost-tus.upload-4m")
    XCTAssertNil(appCfg.sharedContainerIdentifier)
    XCTAssertEqual(shareCfg.identifier, "com.tumbleweedlabs.outpost.outpost-tus.share-extension.upload-4m")
    XCTAssertEqual(shareCfg.sharedContainerIdentifier, groupId)
    XCTAssertEqual(fpCfg.identifier, "com.tumbleweedlabs.outpost.outpost-tus.file-provider.upload-4m")
    XCTAssertEqual(fpCfg.sharedContainerIdentifier, groupId)
    XCTAssertFalse(fpCfg.allowsExpensiveNetworkAccess)

    // Main app owns its own sessions AND adopts extension background session completion events.
    XCTAssertEqual(appFactory.ownerProcess(for: appCfg.identifier!), .app)
    XCTAssertEqual(appFactory.ownerProcess(for: shareCfg.identifier!), .shareExtension)
    XCTAssertEqual(appFactory.ownerProcess(for: fpCfg.identifier!), .fileProvider)
    XCTAssertTrue(appFactory.ownsSessionIdentifier(shareCfg.identifier!))
    XCTAssertTrue(appFactory.ownsSessionIdentifier(fpCfg.identifier!))
    XCTAssertFalse(shareFactory.ownsSessionIdentifier(fpCfg.identifier!))
    XCTAssertFalse(appFactory.ownsSessionIdentifier("com.other.session"))
  }

  func testConcurrentTwoProcessUploadsKeepPartitionedRecordStoresUncorruptedAndSurfaceInApp() throws {
    let appSupport = tempDir.appendingPathComponent("app-support", isDirectory: true)
    let appGroup = tempDir.appendingPathComponent("app-group", isDirectory: true)
    let groupId = "group.com.tumbleweedlabs.outpost"

    let appCoordinator = TransferPartitionCoordinator(
      paths: TransferPaths(applicationSupport: appSupport, sharedContainer: appGroup, appGroupIdentifier: groupId, process: .app)
    )
    let shareCoordinator = TransferPartitionCoordinator(
      paths: TransferPaths(applicationSupport: appSupport, sharedContainer: appGroup, appGroupIdentifier: groupId, process: .shareExtension)
    )
    let fpCoordinator = TransferPartitionCoordinator(
      paths: TransferPaths(applicationSupport: appSupport, sharedContainer: appGroup, appGroupIdentifier: groupId, process: .fileProvider)
    )

    let group = DispatchGroup()
    let q1 = DispatchQueue(label: "test.proc.app", attributes: .concurrent)
    let q2 = DispatchQueue(label: "test.proc.share", attributes: .concurrent)
    let q3 = DispatchQueue(label: "test.proc.fp", attributes: .concurrent)

    for i in 0..<25 {
      group.enter()
      q1.async {
        var r = self.makeRecord("app-\(i)", state: .running)
        r.ownerProcess = .app
        r.fileName = "app-\(i).bin"
        appCoordinator.ownStore.put(r)
        group.leave()
      }
      group.enter()
      q2.async {
        var r = self.makeRecord("share-\(i)", state: .running)
        r.ownerProcess = .shareExtension
        r.fileName = "photo-\(i).jpg"
        r.parentId = "fld_photos"
        r.totalBytes = 1024 // Small file uses tus in background (ADR-0013)
        shareCoordinator.ownStore.put(r)
        group.leave()
      }
      group.enter()
      q3.async {
        var r = self.makeRecord("fp-\(i)", state: .completed)
        r.ownerProcess = .fileProvider
        r.fileName = "note-\(i).md"
        r.totalBytes = 256
        fpCoordinator.ownStore.put(r)
        group.leave()
      }
    }
    group.wait()

    let merged = appCoordinator.allRecords()
    XCTAssertEqual(merged.count, 75)
    let shareSample = try XCTUnwrap(merged.first(where: { $0.transferId == "share-0" }))
    XCTAssertEqual(shareSample.ownerProcess, .shareExtension)
    let snapshot = shareSample.snapshot()
    XCTAssertEqual(snapshot["ownerProcess"] as? String, "share-extension")
    XCTAssertEqual(snapshot["fileName"] as? String, "photo-0.jpg")
    XCTAssertEqual(snapshot["parentId"] as? String, "fld_photos")
    XCTAssertEqual(snapshot["instanceUrl"] as? String, "https://outpost.example.com")
  }

  func testSignOutMidExtensionUploadCancelsAndCleansUpAllPartitionsAndFlagsExtensionAbort() throws {
    let appSupport = tempDir.appendingPathComponent("app-support", isDirectory: true)
    let appGroup = tempDir.appendingPathComponent("app-group", isDirectory: true)
    let groupId = "group.com.tumbleweedlabs.outpost"

    let appPaths = TransferPaths(applicationSupport: appSupport, sharedContainer: appGroup, appGroupIdentifier: groupId, process: .app)
    let sharePaths = TransferPaths(applicationSupport: appSupport, sharedContainer: appGroup, appGroupIdentifier: groupId, process: .shareExtension)

    let appCoordinator = TransferPartitionCoordinator(paths: appPaths)
    let shareCoordinator = TransferPartitionCoordinator(paths: sharePaths)

    let initialEpoch = shareCoordinator.currentSignOutEpoch()
    var shareRecord = makeRecord("ext-upl-1", state: .running)
    shareRecord.ownerProcess = .shareExtension
    shareRecord.signOutEpoch = initialEpoch
    shareRecord.fileName = "shared.pdf"
    shareRecord.uploadUrl = "https://outpost.example.com/api/v1/uploads/ext-session-1"
    shareCoordinator.ownStore.put(shareRecord)

    // Stage bytes inside the extension's App Group staging + TUSKit bucket folder.
    let stagedFile = sharePaths.extensionStagingDir(for: .shareExtension).appendingPathComponent("ext-upl-1.bin")
    try TransferPaths.ensureDirectory(stagedFile.deletingLastPathComponent())
    try Data("secret-bytes".utf8).write(to: stagedFile)
    let tusBucketFile = sharePaths.tusStorage(bucket: "4m").appendingPathComponent("chunk.part")
    try TransferPaths.ensureDirectory(tusBucketFile.deletingLastPathComponent())
    try Data("tus-chunk".utf8).write(to: tusBucketFile)

    var appRecord = makeRecord("app-upl-1", state: .running)
    appRecord.ownerProcess = .app
    appRecord.signOutEpoch = initialEpoch
    appRecord.uploadUrl = "https://outpost.example.com/api/v1/uploads/app-session-1"
    appCoordinator.ownStore.put(appRecord)

    // Before sign-out, extension upload is NOT cancelled.
    XCTAssertFalse(shareCoordinator.isCancelledBySignOut(shareRecord))

    // Main app signs out while extension upload is mid-flight.
    let summary = appCoordinator.cancelAllPartitions()
    XCTAssertEqual(summary.cancelledTransferIds, ["app-upl-1", "ext-upl-1"])
    XCTAssertEqual(
      summary.remoteUploadsToDelete.map { $0.url.absoluteString }.sorted(),
      [
        "https://outpost.example.com/api/v1/uploads/app-session-1",
        "https://outpost.example.com/api/v1/uploads/ext-session-1",
      ]
    )

    // All staged bytes and partition records are gone.
    XCTAssertFalse(FileManager.default.fileExists(atPath: stagedFile.path))
    XCTAssertFalse(FileManager.default.fileExists(atPath: tusBucketFile.path))
    XCTAssertTrue(appCoordinator.allRecords().isEmpty)

    // Active extension process checks sign-out epoch and immediately aborts its in-flight upload.
    XCTAssertTrue(shareCoordinator.isCancelledBySignOut(shareRecord))
    XCTAssertGreaterThan(shareCoordinator.currentSignOutEpoch(), initialEpoch)
  }
}

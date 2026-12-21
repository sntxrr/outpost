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
}

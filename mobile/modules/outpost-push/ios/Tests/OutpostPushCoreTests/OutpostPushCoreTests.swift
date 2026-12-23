import CryptoKit
import Foundation
import OutpostAuthStoreCore
import Security
import XCTest
@testable import OutpostPushCore

private final class FakeKeychainOperations: KeychainOperations, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [String: (data: Data, attributes: [String: Any])] = [:]
  var lastAddAttributes: [String: Any]?
  var lastUpdateAttributes: [String: Any]?
  var forcedReadStatus: OSStatus?

  private func key(for query: [String: Any]) -> String {
    let service = (query[kSecAttrService as String] as? String) ?? ""
    let account = (query[kSecAttrAccount as String] as? String) ?? ""
    let group = (query[kSecAttrAccessGroup as String] as? String) ?? "<default>"
    return "\(group)|\(service)|\(account)"
  }

  func copyMatching(_ query: [String: Any]) -> (OSStatus, Any?) {
    lock.lock()
    defer { lock.unlock() }
    if let forcedReadStatus {
      return (forcedReadStatus, nil)
    }
    guard let entry = items[key(for: query)] else {
      return (errSecItemNotFound, nil)
    }
    return (errSecSuccess, entry.data)
  }

  func update(_ query: [String: Any], attributesToUpdate: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    lastUpdateAttributes = attributesToUpdate
    let k = key(for: query)
    guard var existing = items[k] else {
      return errSecItemNotFound
    }
    if let data = attributesToUpdate[kSecValueData as String] as? Data {
      existing.data = data
    }
    for (attrKey, value) in attributesToUpdate {
      existing.attributes[attrKey] = value
    }
    items[k] = existing
    return errSecSuccess
  }

  func add(_ attributes: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    lastAddAttributes = attributes
    let k = key(for: attributes)
    if items[k] != nil {
      return errSecDuplicateItem
    }
    guard let data = attributes[kSecValueData as String] as? Data else {
      return errSecParam
    }
    items[k] = (data, attributes)
    return errSecSuccess
  }

  func delete(_ query: [String: Any]) -> OSStatus {
    lock.lock()
    defer { lock.unlock() }
    let k = key(for: query)
    if items.removeValue(forKey: k) == nil {
      return errSecItemNotFound
    }
    return errSecSuccess
  }
}

final class OutpostPushCoreTests: XCTestCase {
  func testCanonicalWireSigningPayloadsMatchGoWireContract() throws {
    let token = "deadbeef01020304"
    let tokenHash = PushWireSigning.sha256Hex(token)
    // Independent Go wire.SHA256Hex("deadbeef01020304") vector.
    XCTAssertEqual(tokenHash, "5f1d497d3e454a4c9780488508c47096f73e96356c45792767074652bcc9dbe2")

    let regPayload = PushWireSigning.deviceRegisterSigningPayload(
      platform: "ios",
      deviceToken: token,
      appId: "com.tumbleweedlabs.outpost",
      keyCounter: 7
    )
    XCTAssertEqual(
      String(decoding: regPayload, as: UTF8.self),
      "outpost-push-register-v1\nios\n\(tokenHash)\ncom.tumbleweedlabs.outpost\n7"
    )

    let instanceHash = PushWireSigning.sha256Hex("rli_testinstance123456789012")
    XCTAssertEqual(instanceHash, "8383c9aed8699554f47061e62495cf16bcc0352ded4f97096825f13bdde8c1a2")
    let chalPayload = PushWireSigning.deviceChallengeSigningPayload(
      challengeNonce: "nonce-abcdef1234567890",
      deviceToken: token,
      instanceIdHash: instanceHash
    )
    XCTAssertEqual(
      String(decoding: chalPayload, as: UTF8.self),
      "outpost-push-challenge-v1\nnonce-abcdef1234567890\n\(tokenHash)\n\(instanceHash)"
    )

    // Cross-check against independent Go crypto/ecdh + crypto/ecdsa test vector from internal/pushrelay/wire.
    let rawPrivBytes = Data([
      0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
      0x99, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
      0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88,
      0x99, 0x00, 0xaa, 0xbb, 0xcc, 0xdd, 0xee, 0xff,
    ])
    let privKey = try P256.Signing.PrivateKey(rawRepresentation: rawPrivBytes)
    let swiftPubEncoded = PushWireSigning.encodeBase64URL(privKey.publicKey.x963Representation)
    XCTAssertEqual(
      swiftPubEncoded,
      "BEPsMJGyVLpAB3K7bM-3I8qEhOWVYAqhzmlNa2oOXAegc_002CRpaAEB1aN9WkkAzo_PB1Tioo-_-p9OLh86dKw"
    )

    let goRegSigData = try XCTUnwrap(
      PushWireSigning.decodeBase64URL(
        "MEUCIQDmHvtIIY8NChdtwwqYkHPnOVp-Za_bAkBY56FBA2aOLQIgb96nL-CFnskVJ3z-2BAArf_0tU_SDOBA-Pmv1Nt3aLc"
      )
    )
    let goRegSig = try P256.Signing.ECDSASignature(derRepresentation: goRegSigData)
    XCTAssertTrue(privKey.publicKey.isValidSignature(goRegSig, for: regPayload))

    let goChalSigData = try XCTUnwrap(
      PushWireSigning.decodeBase64URL(
        "MEYCIQDuLj8r5zyWn-FVwfgACuFJU2IKvmlkE3chBEFGj34vbAIhAKIXWmMR7XTM3hd16FeCAj2JgFQu8wh4DpW5RFHzu_Bb"
      )
    )
    let goChalSig = try P256.Signing.ECDSASignature(derRepresentation: goChalSigData)
    XCTAssertTrue(privKey.publicKey.isValidSignature(goChalSig, for: chalPayload))
  }

  func testDeviceKeyStoreSigningMonotonicCounterKeychainAttributesAndWipe() throws {
    let keychain = FakeKeychainOperations()
    let store1 = PushDeviceKeyStore(
      accessGroup: "AB12CD34EF.com.tumbleweedlabs.outpost",
      operations: keychain,
      preferSecureEnclave: false
    )

    let reg1 = try store1.signRegistration(
      platform: .ios,
      deviceToken: "aabbccdd11223344",
      appId: "com.tumbleweedlabs.outpost"
    )
    XCTAssertEqual(reg1.devicePublicKeyAlg, "ES256")
    XCTAssertEqual(reg1.keyCounter, 1)

    // Verify Keychain attributes enforce AfterFirstUnlockThisDeviceOnly & non-synchronizable.
    XCTAssertEqual(
      keychain.lastAddAttributes?[kSecAttrAccessible as String] as? String,
      kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly as String
    )
    XCTAssertEqual(
      keychain.lastAddAttributes?[kSecAttrSynchronizable as String] as? Bool,
      false
    )
    XCTAssertEqual(
      keychain.lastAddAttributes?[kSecAttrAccessGroup as String] as? String,
      "AB12CD34EF.com.tumbleweedlabs.outpost"
    )

    // Public key must be canonical 65-byte uncompressed SEC1 P-256 (0x04 || X || Y) base64url.
    let pubBytes = try XCTUnwrap(PushWireSigning.decodeBase64URL(reg1.devicePublicKey))
    XCTAssertEqual(pubBytes.count, 65)
    XCTAssertEqual(pubBytes.first, 0x04)
    let pubKey = try P256.Signing.PublicKey(x963Representation: pubBytes)

    // Verify DER signature against canonical registration payload.
    let reg1SigBytes = try XCTUnwrap(PushWireSigning.decodeBase64URL(reg1.deviceSignature))
    let reg1Sig = try P256.Signing.ECDSASignature(derRepresentation: reg1SigBytes)
    let reg1Payload = PushWireSigning.deviceRegisterSigningPayload(
      platform: "ios",
      deviceToken: "aabbccdd11223344",
      appId: "com.tumbleweedlabs.outpost",
      keyCounter: 1
    )
    XCTAssertTrue(pubKey.isValidSignature(reg1Sig, for: reg1Payload))

    // Second instance reading same Keychain must reuse the same keypair and increment counter to 2.
    let store2 = PushDeviceKeyStore(
      accessGroup: "AB12CD34EF.com.tumbleweedlabs.outpost",
      operations: keychain,
      preferSecureEnclave: false
    )
    let reg2 = try store2.signRegistration(
      platform: .ios,
      deviceToken: "aabbccdd11223344",
      appId: "com.tumbleweedlabs.outpost"
    )
    XCTAssertEqual(reg2.devicePublicKey, reg1.devicePublicKey)
    XCTAssertEqual(reg2.keyCounter, 2)

    // Challenge signing reuses the same keypair without bumping counter and verifies against challenge domain.
    let instanceHash = PushWireSigning.sha256Hex("rli_instance_000000000000000")
    let chal = try store2.signChallenge(
      challengeNonce: "chal-nonce-1234567890abcdef",
      deviceToken: "aabbccdd11223344",
      instanceIdHash: instanceHash
    )
    XCTAssertEqual(chal.devicePublicKey, reg1.devicePublicKey)
    let chalSigBytes = try XCTUnwrap(PushWireSigning.decodeBase64URL(chal.deviceSignature))
    let chalSig = try P256.Signing.ECDSASignature(derRepresentation: chalSigBytes)
    let chalPayload = PushWireSigning.deviceChallengeSigningPayload(
      challengeNonce: "chal-nonce-1234567890abcdef",
      deviceToken: "aabbccdd11223344",
      instanceIdHash: instanceHash
    )
    XCTAssertTrue(pubKey.isValidSignature(chalSig, for: chalPayload))
    XCTAssertFalse(pubKey.isValidSignature(chalSig, for: reg1Payload))

    // Counter stays monotonic after challenge (next registration is 3).
    let reg3 = try store2.signRegistration(
      platform: .ios,
      deviceToken: "aabbccdd11223344",
      appId: "com.tumbleweedlabs.outpost"
    )
    XCTAssertEqual(reg3.keyCounter, 3)

    // Wipe rotates keypair and resets counter to 1.
    try store2.wipe()
    let regAfterWipe = try store2.signRegistration(
      platform: .ios,
      deviceToken: "aabbccdd11223344",
      appId: "com.tumbleweedlabs.outpost"
    )
    XCTAssertEqual(regAfterWipe.keyCounter, 1)
    XCTAssertNotEqual(regAfterWipe.devicePublicKey, reg1.devicePublicKey)
  }

  func testExtensionAuthStoreAndHttpClientEnforceTightCancellationAndEphemeralConfig() {
    let tempDir = FileManager.default.temporaryDirectory
      .appendingPathComponent("outpost-push-test-\(UUID().uuidString)", isDirectory: true)
    defer { try? FileManager.default.removeItem(at: tempDir) }

    // Verify makeExtensionAuthStore builds a working store with URLSessionAuthHttpClient.
    let extStore = PushNotificationHydrator.makeExtensionAuthStore(bundle: .main)
    XCTAssertTrue(extStore.httpClient is URLSessionAuthHttpClient)

    // Verify URLSessionPushHttpClient rejects already-cancelled requests immediately without network I/O.
    let client = URLSessionPushHttpClient(timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds)
    let token = RefreshCancelToken()
    token.cancel()
    XCTAssertThrowsError(
      try client.send(
        PushHttpRequest(method: "GET", url: URL(string: "https://example.invalid/api/v1/push/notifications/prf_test")!),
        cancelToken: token
      )
    ) { error in
      XCTAssertEqual((error as? URLError)?.code, .cancelled)
    }

    let hydrationConfig = URLSessionPushHttpClient.makeEphemeralConfiguration(
      timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
    )
    XCTAssertNil(hydrationConfig.urlCache)
    XCTAssertNil(hydrationConfig.httpCookieStorage)
    XCTAssertFalse(hydrationConfig.httpShouldSetCookies)
  }

  func testNSEHydration200UnresolvedPopulatesContentAndUserInfo() throws {
    let ref = "prf_aaaaaaaaaaaaaaaaaaaaaaaa"
    let collapseId = "op_bbbbbbbbbbbbbbbbbbbbbbbb"
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let http = StubPushHttpClient { req in
      XCTAssertEqual(req.method, "GET")
      XCTAssertEqual(req.url.path, "/api/v1/push/notifications/\(ref)")
      XCTAssertEqual(req.headers["Authorization"], "Bearer access-valid")
      XCTAssertEqual(req.headers["X-Outpost-Mobile-Protocol"], "1")
      let json = """
      {
        "type": "calendar_reminder",
        "event_type": "calendar_reminder",
        "id": "evt_123",
        "reference": "\(ref)",
        "collapse_id": "\(collapseId)",
        "target_kind": "calendar_event",
        "target_id": "evt_123",
        "occurrence": "2026-12-21T09:00:00Z",
        "title": "Design review",
        "body": "Calendar reminder",
        "url": "/calendar?view=agenda&event=evt_123&occurrence=2026-12-21T09%3A00%3A00Z",
        "tag": "outpost-cal-evt_123-2026-12-21T09:00:00Z",
        "resolved": false
      }
      """
      return PushHttpResponse(statusCode: 200, body: Data(json.utf8))
    }

    let hydrator = PushNotificationHydrator(
      authStore: authStore,
      httpClient: http,
      filteringEnabled: false,
      timezoneIdentifier: "America/Los_Angeles",
      clock: { now }
    )
    let outcome = hydrator.hydrate(
      userInfo: [
        "op": "notify",
        "event_type": "calendar_reminder",
        "reference": ref,
        "collapse_id": collapseId,
      ]
    )

    guard case .deliver(let content) = outcome else {
      return XCTFail("Expected .deliver, got \(outcome)")
    }
    XCTAssertEqual(content.title, "Design review")
    XCTAssertEqual(content.body, "Calendar reminder")
    XCTAssertEqual(content.threadIdentifier, collapseId)
    XCTAssertEqual(content.userInfo["outpost_tag"] as? String, "outpost-cal-evt_123-2026-12-21T09:00:00Z")
    XCTAssertEqual(content.userInfo["url"] as? String, "/calendar?view=agenda&event=evt_123&occurrence=2026-12-21T09%3A00%3A00Z")
    XCTAssertEqual(content.userInfo["reference"] as? String, ref)
    XCTAssertEqual(content.userInfo["event_type"] as? String, "calendar_reminder")
    XCTAssertEqual(content.userInfo["collapse_id"] as? String, collapseId)
    XCTAssertEqual(content.userInfo["target_kind"] as? String, "calendar_event")
    XCTAssertEqual(content.userInfo["target_id"] as? String, "evt_123")
    XCTAssertEqual(content.userInfo["occurrence"] as? String, "2026-12-21T09:00:00Z")
    XCTAssertEqual(content.userInfo["is_fallback"] as? Bool, false)
  }

  func testNSEHydration200ResolvedRespectsNotificationFilteringFlag() {
    let ref = "prf_cccccccccccccccccccccccc"
    let collapseId = "op_dddddddddddddddddddddddd"
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let resolvedBody = Data("""
    {
      "type": "mail",
      "id": "msg_99",
      "reference": "\(ref)",
      "collapse_id": "\(collapseId)",
      "target_kind": "mail_thread",
      "target_id": "thr_99",
      "title": "Maya Lin",
      "body": "Already read on web",
      "url": "/mail?message=thr_99",
      "tag": "outpost-mail-msg_99",
      "resolved": true
    }
    """.utf8)
    let http = StubPushHttpClient { _ in
      PushHttpResponse(statusCode: 200, body: resolvedBody)
    }

    let payload: [AnyHashable: Any] = [
      "op": "notify",
      "event_type": "mail",
      "reference": ref,
      "collapse_id": collapseId,
    ]

    let filteredHydrator = PushNotificationHydrator(
      authStore: authStore,
      httpClient: http,
      filteringEnabled: true,
      clock: { now }
    )
    XCTAssertEqual(filteredHydrator.hydrate(userInfo: payload), .dropSilently)

    let unfilteredHydrator = PushNotificationHydrator(
      authStore: authStore,
      httpClient: http,
      filteringEnabled: false,
      clock: { now }
    )
    guard case .deliver(let content) = unfilteredHydrator.hydrate(userInfo: payload) else {
      return XCTFail("Expected .deliver when filtering is disabled")
    }
    XCTAssertEqual(content.title, "Maya Lin")
    XCTAssertEqual(content.body, "Already read on web")
  }

  func testNSEHydrationRefreshesOnceOn401AndFallsBackToSignInToViewOnTerminal401() {
    let ref = "prf_eeeeeeeeeeeeeeeeeeeeeeee"
    let collapseId = "op_ffffffffffffffffffffffff"
    let now = Date(timeIntervalSince1970: 1_795_608_000)

    // Case 1: Initial 401 triggers OutpostAuthStoreCore refresh, retry with new token succeeds.
    let refreshHttp = StubAuthHttpClient { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data("""
        {"access_token":"access-fresh","refresh_token":"refresh-2","expires_in":3600,"family_id":"fam_1"}
        """.utf8)
      )
    }
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      authHttp: refreshHttp,
      now: now
    )
    let callCount = AtomicCounter()
    let pushHttp = StubPushHttpClient { req in
      let n = callCount.increment()
      if n == 1 {
        XCTAssertEqual(req.headers["Authorization"], "Bearer access-valid")
        return PushHttpResponse(statusCode: 401, body: Data())
      }
      XCTAssertEqual(req.headers["Authorization"], "Bearer access-fresh")
      return PushHttpResponse(
        statusCode: 200,
        body: Data("""
        {"type":"mail","event_type":"mail_followup","id":"mfu_1","reference":"\(ref)","collapse_id":"\(collapseId)","target_kind":"mail_followup","target_id":"mfu_1","title":"Follow up: Budget","body":"No reply yet","url":"/mail?view=follow_ups&message=mfu_1","tag":"outpost-mfu-1","resolved":false}
        """.utf8)
      )
    }

    let hydrator = PushNotificationHydrator(
      authStore: authStore,
      httpClient: pushHttp,
      filteringEnabled: false,
      clock: { now }
    )
    let refreshedOutcome = hydrator.hydrate(
      userInfo: ["op": "notify", "event_type": "mail_followup", "reference": ref, "collapse_id": collapseId]
    )
    guard case .deliver(let hydrated) = refreshedOutcome else {
      return XCTFail("Expected hydrated content after 401 refresh")
    }
    XCTAssertEqual(hydrated.title, "Follow up: Budget")
    XCTAssertEqual(hydrated.userInfo["event_type"] as? String, "mail_followup")

    // Case 2: Refresh rejected with invalid_grant -> 401 fallback ("Sign in to view.").
    let rejectedRefreshHttp = StubAuthHttpClient { _ in
      AuthHttpResponse(
        statusCode: 400,
        body: Data(#"{"error":"invalid_grant","error_description":"revoked"}"#.utf8)
      )
    }
    let revokedAuthStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      authHttp: rejectedRefreshHttp,
      now: now
    )
    let always401Http = StubPushHttpClient { _ in PushHttpResponse(statusCode: 401, body: Data()) }
    let revokedHydrator = PushNotificationHydrator(
      authStore: revokedAuthStore,
      httpClient: always401Http,
      filteringEnabled: false,
      clock: { now }
    )
    guard case .deliver(let authFallback) = revokedHydrator.hydrate(
      userInfo: ["op": "notify", "event_type": "mail_followup", "reference": ref, "collapse_id": collapseId]
    ) else {
      return XCTFail("Expected .deliver fallback on 401")
    }
    XCTAssertEqual(authFallback.title, "Follow-up reminder")
    XCTAssertEqual(authFallback.body, "Sign in to view.")
    XCTAssertEqual(authFallback.userInfo["is_fallback"] as? Bool, true)
    XCTAssertEqual(authFallback.userInfo["reference"] as? String, ref)
  }

  func testNSEHydration404Timeout5xxOfflineAndExpirationDeliverOpenOutpostFallback() {
    let ref = "prf_111111111111111111111111"
    let collapseId = "op_222222222222222222222222"
    let now = Date(timeIntervalSince1970: 1_795_608_000)

    let cases: [(eventType: String, expectedTitle: String, handler: @Sendable (PushHttpRequest) throws -> PushHttpResponse)] = [
      ("mail", "New mail", { _ in PushHttpResponse(statusCode: 404, body: Data()) }),
      ("task_reminder", "Task reminder", { _ in PushHttpResponse(statusCode: 503, body: Data()) }),
      ("calendar_reminder", "Calendar reminder", { _ in throw URLError(.timedOut) }),
      ("mail_followup", "Follow-up reminder", { _ in throw URLError(.notConnectedToInternet) }),
    ]

    for tc in cases {
      let authStore = makeTestAuthStore(
        credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
        now: now
      )
      let hydrator = PushNotificationHydrator(
        authStore: authStore,
        httpClient: StubPushHttpClient(tc.handler),
        filteringEnabled: true,
        clock: { now }
      )
      guard case .deliver(let content) = hydrator.hydrate(
        userInfo: ["op": "notify", "event_type": tc.eventType, "reference": ref, "collapse_id": collapseId]
      ) else {
        XCTFail("Expected fallback .deliver for \(tc.eventType)")
        continue
      }
      XCTAssertEqual(content.title, tc.expectedTitle)
      XCTAssertEqual(content.body, "Open Outpost to view.")
      XCTAssertEqual(content.threadIdentifier, collapseId)
      XCTAssertEqual(content.userInfo["reference"] as? String, ref)
      XCTAssertEqual(content.userInfo["collapse_id"] as? String, collapseId)
      XCTAssertEqual(content.userInfo["event_type"] as? String, tc.eventType)
      XCTAssertEqual(content.userInfo["is_fallback"] as? Bool, true)
    }

    // Cooperative expiration (serviceExtensionTimeWillExpire) cancels in-flight task and delivers fallback exactly once,
    // even after the cancelled worker unwinds and calls session.finish().
    let requestEntered = DispatchSemaphore(value: 0)
    let cancelObserved = DispatchSemaphore(value: 0)
    let workerUnwound = DispatchSemaphore(value: 0)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let blockingHttp = StubPushHttpClient(cancellable: { _, cancelToken in
      let release = DispatchSemaphore(value: 0)
      cancelToken?.onCancel {
        cancelObserved.signal()
        release.signal()
      }
      requestEntered.signal()
      release.wait()
      defer { workerUnwound.signal() }
      throw URLError(.cancelled)
    })
    let workerQueue = DispatchQueue(label: "com.tumbleweedlabs.outpost.test.nse-expiry")
    let hydrator = PushNotificationHydrator(
      authStore: authStore,
      httpClient: blockingHttp,
      filteringEnabled: false,
      clock: { now },
      workQueue: workerQueue
    )
    let deliveredCount = AtomicCounter()
    let deliveredDone = DispatchSemaphore(value: 0)
    let deliveredBox = ValueBox<HydratedNotificationContent?>(nil)

    let session = hydrator.startHydration(
      userInfo: ["op": "notify", "event_type": "task_reminder", "reference": ref, "collapse_id": collapseId]
    ) { outcome in
      deliveredCount.increment()
      if case .deliver(let content) = outcome {
        deliveredBox.set(content)
      }
      deliveredDone.signal()
    }

    requestEntered.wait()
    session.expire()
    cancelObserved.wait()
    deliveredDone.wait()
    workerUnwound.wait()
    // Drain the serial worker queue so any post-throw session.finish() has completed before asserting at-most-once.
    workerQueue.sync {}

    let expiredContent = deliveredBox.get()
    XCTAssertEqual(expiredContent?.title, "Task reminder")
    XCTAssertEqual(expiredContent?.body, "Open Outpost to view.")
    XCTAssertEqual(deliveredCount.value(), 1)
  }

  func testChallengeHandlerVerifiesInstanceIdHashBeforeSigningAndPosting() throws {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let keychain = FakeKeychainOperations()
    let keyStore = PushDeviceKeyStore(operations: keychain, preferSecureEnclave: false)
    let pendingStore = PushPendingChallengeStore(operations: keychain)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )

    let expectedInstanceHash = PushWireSigning.sha256Hex("rli_goodinstance123456789012")
    let rogueInstanceHash = PushWireSigning.sha256Hex("rli_rogueinstance98765432100")

    // Establish device keypair first (as registration does).
    let reg = try keyStore.signRegistration(
      platform: .ios,
      deviceToken: "apns-token-001",
      appId: "com.tumbleweedlabs.outpost"
    )

    let http = StubPushHttpClient { req in
      XCTAssertEqual(req.method, "POST")
      XCTAssertEqual(req.url.path, "/api/v1/push/mobile/devices/mpd_device_1/verify")
      XCTAssertEqual(req.headers["Authorization"], "Bearer access-valid")
      return PushHttpResponse(statusCode: 200, body: Data(#"{"status":"active"}"#.utf8))
    }

    let handler = PushChallengeHandler(
      authStore: authStore,
      keyStore: keyStore,
      pendingStore: pendingStore,
      httpClient: http,
      clock: { now }
    )

    // 1. No pending context yet -> buffered without signing or sending HTTP.
    XCTAssertEqual(
      handler.handleSilentChallenge(userInfo: [
        "op": "challenge",
        "challenge_nonce": "nonce-early-1234567890",
        "instance_id_hash": expectedInstanceHash,
      ]),
      .bufferedAwaitingPendingContext
    )
    XCTAssertTrue(http.recordedRequests().isEmpty)

    // 1b. When setPendingChallengeContext saves a matching context, replaying verifies the early challenge!
    try pendingStore.save(
      PendingChallengeContext(
        deviceId: "mpd_device_1",
        instanceIdHash: expectedInstanceHash,
        deviceToken: "apns-token-001"
      )
    )
    XCTAssertEqual(handler.replayBufferedChallengeIfMatched(), .verified)
    XCTAssertEqual(http.recordedRequests().count, 1)
    XCTAssertNil(pendingStore.load())

    // 2. Pending context saved, but incoming instance_id_hash belongs to a rogue Instance -> rejected!
    try pendingStore.save(
      PendingChallengeContext(
        deviceId: "mpd_device_1",
        instanceIdHash: expectedInstanceHash,
        deviceToken: "apns-token-001"
      )
    )
    XCTAssertEqual(
      handler.handleSilentChallenge(userInfo: [
        "op": "challenge",
        "challenge_nonce": "nonce-1234567890abcdef",
        "instance_id_hash": rogueInstanceHash,
      ]),
      .rejectedInstanceMismatch
    )
    XCTAssertEqual(http.recordedRequests().count, 1)
    // Pending context remains intact after ignoring rogue challenge.
    XCTAssertEqual(pendingStore.load()?.deviceId, "mpd_device_1")

    // 3. Matching instance_id_hash -> signs with P-256 key, POSTs verify, clears pending context!
    let verified = handler.handleSilentChallenge(userInfo: [
      "op": "challenge",
      "challenge_nonce": "nonce-1234567890abcdef",
      "instance_id_hash": expectedInstanceHash.uppercased(),
    ])
    XCTAssertEqual(verified, .verified)
    XCTAssertNil(pendingStore.load())
    XCTAssertEqual(http.recordedRequests().count, 2)

    let bodyData = try XCTUnwrap(http.recordedRequests().last?.body)
    let bodyJson = try XCTUnwrap(JSONSerialization.jsonObject(with: bodyData) as? [String: Any])
    XCTAssertEqual(bodyJson["challenge_nonce"] as? String, "nonce-1234567890abcdef")
    XCTAssertEqual(bodyJson["device_public_key_alg"] as? String, "ES256")
    XCTAssertEqual(bodyJson["device_public_key"] as? String, reg.devicePublicKey)

    let sigB64 = try XCTUnwrap(bodyJson["device_signature"] as? String)
    let pubBytes = try XCTUnwrap(PushWireSigning.decodeBase64URL(reg.devicePublicKey))
    let pubKey = try P256.Signing.PublicKey(x963Representation: pubBytes)
    let sigBytes = try XCTUnwrap(PushWireSigning.decodeBase64URL(sigB64))
    let sig = try P256.Signing.ECDSASignature(derRepresentation: sigBytes)
    let expectedPayload = PushWireSigning.deviceChallengeSigningPayload(
      challengeNonce: "nonce-1234567890abcdef",
      deviceToken: "apns-token-001",
      instanceIdHash: expectedInstanceHash
    )
    XCTAssertTrue(pubKey.isValidSignature(sig, for: expectedPayload))
  }

  func testSweepDeliveredInspectsDeliveredRemovesResolvedAndAppliesBadge() throws {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )

    let refResolved1 = "prf_aaaaaaaaaaaaaaaaaaaaaaaa"
    let refUnresolved = "prf_bbbbbbbbbbbbbbbbbbbbbbbb"
    let refResolved2 = "prf_cccccccccccccccccccccccc"

    let center = FakeDeliveredNotificationCenter(
      initial: [
        DeliveredPushNotification(identifier: "notif-1", userInfo: ["reference": refResolved1]),
        DeliveredPushNotification(identifier: "notif-2", userInfo: ["reference": refUnresolved]),
        DeliveredPushNotification(identifier: "notif-3", userInfo: ["reference": refResolved2]),
        DeliveredPushNotification(identifier: "notif-dup", userInfo: ["reference": refResolved1]),
        DeliveredPushNotification(identifier: "local-1", userInfo: ["event_type": "calendar_reminder"]),
      ]
    )

    let http = StubPushHttpClient { req in
      XCTAssertEqual(req.method, "POST")
      XCTAssertEqual(req.url.path, "/api/v1/push/notifications/status")
      XCTAssertEqual(req.headers["Authorization"], "Bearer access-valid")
      let body = try XCTUnwrap(req.body)
      let decoded = try XCTUnwrap(JSONSerialization.jsonObject(with: body) as? [String: Any])
      let refs = try XCTUnwrap(decoded["references"] as? [String])
      XCTAssertEqual(Set(refs), Set([refResolved1, refUnresolved, refResolved2]))
      let respJson = """
      {
        "statuses": {
          "\(refResolved1)": {"resolved": true},
          "\(refUnresolved)": {"resolved": false},
          "\(refResolved2)": {"resolved": true}
        },
        "badge": 4
      }
      """
      return PushHttpResponse(statusCode: 200, body: Data(respJson.utf8))
    }

    let sweeper = PushDeliveredSweeper(
      authStore: authStore,
      notificationCenter: center,
      httpClient: http,
      timezoneIdentifier: "America/Los_Angeles",
      clock: { now }
    )
    let result = sweeper.sweepDelivered()
    XCTAssertEqual(result.status, .ok)
    XCTAssertEqual(result.checkedCount, 3)
    XCTAssertEqual(result.removedCount, 3)
    XCTAssertEqual(result.badge, 4)
    XCTAssertEqual(center.currentBadgeCount, 4)
    XCTAssertEqual(
      Set(center.deliveredIdentifiers()),
      Set(["notif-2", "local-1"])
    )

    // When no delivered notifications carry valid prf_ references, skip HTTP /status.
    let emptyCenter = FakeDeliveredNotificationCenter(initial: [
      DeliveredPushNotification(identifier: "local-only", userInfo: ["event_type": "task_reminder"]),
    ])
    let failIfCalledHttp = StubPushHttpClient { _ in
      XCTFail("HTTP /status must not be called when there are zero valid prf_ references")
      return PushHttpResponse(statusCode: 500, body: Data())
    }
    let emptySweeper = PushDeliveredSweeper(
      authStore: authStore,
      notificationCenter: emptyCenter,
      httpClient: failIfCalledHttp,
      clock: { now }
    )
    let emptyResult = emptySweeper.sweepDelivered()
    XCTAssertEqual(emptyResult.status, .ok)
    XCTAssertEqual(emptyResult.checkedCount, 0)
    XCTAssertEqual(emptyResult.removedCount, 0)
  }

  func testSweepDeliveredBatchesOver200ReferencesAndHandles401AndErrors() {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )

    // Create 205 distinct valid references (requires 2 batches: 200 + 5).
    var items: [DeliveredPushNotification] = []
    for i in 0..<205 {
      let suffix = String(format: "%024d", i)
      items.append(
        DeliveredPushNotification(
          identifier: "id-\(i)",
          userInfo: ["reference": "prf_\(suffix)"]
        )
      )
    }
    let center = FakeDeliveredNotificationCenter(initial: items)
    let batchSizes = ValueBox<[Int]>([])
    let http = StubPushHttpClient { req in
      let decoded = (try? JSONSerialization.jsonObject(with: req.body ?? Data())) as? [String: Any]
      let refs = (decoded?["references"] as? [String]) ?? []
      var sizes = batchSizes.get()
      sizes.append(refs.count)
      batchSizes.set(sizes)

      var statuses: [String: [String: Bool]] = [:]
      for ref in refs {
        statuses[ref] = ["resolved": true]
      }
      let payload: [String: Any] = ["statuses": statuses, "badge": 0]
      let data = (try? JSONSerialization.data(withJSONObject: payload)) ?? Data()
      return PushHttpResponse(statusCode: 200, body: data)
    }

    let sweeper = PushDeliveredSweeper(
      authStore: authStore,
      notificationCenter: center,
      httpClient: http,
      clock: { now }
    )
    let result = sweeper.sweepDelivered()
    XCTAssertEqual(result.status, .ok)
    XCTAssertEqual(result.checkedCount, 205)
    XCTAssertEqual(result.removedCount, 205)
    XCTAssertEqual(result.badge, 0)
    XCTAssertEqual(batchSizes.get(), [200, 5])
    XCTAssertEqual(center.currentBadgeCount, 0)
    XCTAssertTrue(center.deliveredIdentifiers().isEmpty)

    // Unauthenticated returns .unauthenticated and leaves delivered notifications intact.
    let unauthStore = makeTestAuthStore(credential: nil, now: now)
    let center2 = FakeDeliveredNotificationCenter(initial: [
      DeliveredPushNotification(identifier: "keep-me", userInfo: ["reference": "prf_aaaaaaaaaaaaaaaaaaaaaaaa"]),
    ])
    let unauthSweeper = PushDeliveredSweeper(
      authStore: unauthStore,
      notificationCenter: center2,
      httpClient: http,
      clock: { now }
    )
    XCTAssertEqual(unauthSweeper.sweepDelivered().status, .unauthenticated)
    XCTAssertEqual(center2.deliveredIdentifiers(), ["keep-me"])
  }

  func testAPNsEnvironmentDetectionAndTokenHexFormatting() {
    let devProvision = Data(
      "\u{00}\u{01}CMSHEADER<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>Entitlements</key><dict><key>aps-environment</key><string>development</string></dict></dict></plist>CMSTRAILER".utf8
    )
    XCTAssertEqual(
      PushAPNsEnvironmentDetector.detect(mobileProvisionData: devProvision, isDebugBuild: false),
      .development
    )

    let prodProvision = Data(
      "CMS<?xml version=\"1.0\"?><plist version=\"1.0\"><dict><key>Entitlements</key><dict><key>aps-environment</key><string>production</string></dict></dict></plist>END".utf8
    )
    XCTAssertEqual(
      PushAPNsEnvironmentDetector.detect(mobileProvisionData: prodProvision, isDebugBuild: true),
      .production
    )

    // Absent provisioning profile falls back to build configuration.
    XCTAssertEqual(
      PushAPNsEnvironmentDetector.detect(mobileProvisionData: nil, isDebugBuild: true),
      .development
    )
    XCTAssertEqual(
      PushAPNsEnvironmentDetector.detect(mobileProvisionData: nil, isDebugBuild: false),
      .production
    )

    XCTAssertEqual(
      PushAPNsEnvironmentDetector.hexEncodeToken(Data([0xde, 0xad, 0xbe, 0xef, 0x01, 0x0a])),
      "deadbeef010a"
    )
  }

  func testEventRouterColdLaunchWarmTapForegroundAlertAndNormalization() {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let router = PushEventRouter(clock: { now })

    // Cold launch tap before JS listener attaches is buffered and consumed once.
    router.handleNotificationTap(
      notificationId: "cold-1",
      title: "Maya Lin",
      body: "Q4 notes",
      userInfo: [
        "reference": "prf_aaaaaaaaaaaaaaaaaaaaaaaa",
        "collapse_id": "op_bbbbbbbbbbbbbbbbbbbbbbbb",
        "event_type": "mail",
        "url": "/mail?message=thr_1",
        "target_kind": "mail_thread",
        "target_id": "thr_1",
        "outpost_tag": "outpost-mail-msg_1",
        "is_fallback": false,
      ]
    )

    let initial = router.consumeInitialNotificationTap()
    XCTAssertEqual(initial?["launchMode"] as? String, "cold_launch")
    XCTAssertEqual(initial?["notificationId"] as? String, "cold-1")
    XCTAssertEqual(initial?["reference"] as? String, "prf_aaaaaaaaaaaaaaaaaaaaaaaa")
    XCTAssertEqual(initial?["targetKind"] as? String, "mail")
    XCTAssertEqual(initial?["targetId"] as? String, "thr_1")
    XCTAssertEqual(initial?["outpostTag"] as? String, "outpost-mail-msg_1")
    XCTAssertEqual(initial?["isFallback"] as? Bool, false)
    // Consumed once.
    XCTAssertNil(router.consumeInitialNotificationTap())

    // Foreground alerts without a JS listener return false so iOS presents the banner instead of losing it.
    XCTAssertFalse(
      router.handleForegroundNotification(
        title: "Early alert",
        body: "Before JS mounted",
        userInfo: ["reference": "prf_dddddddddddddddddddddddd", "event_type": "mail"]
      )
    )

    // Local reminders (e.g. Wave 1 queued-mail reminder or Wave 4 local alerts) are NOT classified as remote pushes.
    XCTAssertFalse(PushEventRouter.isOutpostRemotePush(userInfo: ["event_type": "mail", "url": "/mail"]))
    XCTAssertFalse(PushEventRouter.isOutpostRemotePush(userInfo: ["reference": "msg_123"]))
    XCTAssertTrue(PushEventRouter.isOutpostRemotePush(userInfo: ["reference": "prf_aaaaaaaaaaaaaaaaaaaaaaaa"]))
    XCTAssertTrue(PushEventRouter.isOutpostRemotePush(userInfo: ["collapse_id": "op_bbbbbbbbbbbbbbbbbbbbbbbb"]))

    // Attach listeners: subsequent taps emit as warm_tap and clear any stale launchOptions buffer to prevent double-routing.
    router.recordLaunchRemoteNotification(userInfo: [
      "reference": "prf_cccccccccccccccccccccccc",
      "event_type": "calendar_reminder",
    ])
    let tapEvents = ValueBox<[[String: Any]]>([])
    let fgEvents = ValueBox<[[String: Any]]>([])
    router.setEventSink(
      onForegroundAlert: { payload in
        var list = fgEvents.get()
        list.append(payload)
        fgEvents.set(list)
      },
      onNotificationTap: { payload in
        var list = tapEvents.get()
        list.append(payload)
        tapEvents.set(list)
      }
    )

    router.handleNotificationTap(
      notificationId: "warm-2",
      title: "Standup",
      body: "Calendar reminder",
      userInfo: [
        "reference": "prf_cccccccccccccccccccccccc",
        "event_type": "calendar_reminder",
        "target_kind": "calendar_event",
        "target_id": "evt_2",
        "occurrence": "2026-12-21T09:00:00Z",
        "url": "/calendar?view=agenda&event=evt_2",
      ]
    )
    XCTAssertEqual(tapEvents.get().count, 1)
    XCTAssertEqual(tapEvents.get().first?["launchMode"] as? String, "warm_tap")
    XCTAssertEqual(tapEvents.get().first?["targetKind"] as? String, "calendar")
    XCTAssertEqual(tapEvents.get().first?["occurrence"] as? String, "2026-12-21T09:00:00Z")
    // Buffered launchOptions tap was cleared so cold launch cannot route twice.
    XCTAssertNil(router.consumeInitialNotificationTap())

    XCTAssertTrue(
      router.handleForegroundNotification(
        title: "New mail",
        body: "Open Outpost to view.",
        userInfo: [
          "reference": "prf_dddddddddddddddddddddddd",
          "event_type": "mail",
          "is_fallback": true,
        ]
      )
    )
    XCTAssertEqual(fgEvents.get().count, 1)
    XCTAssertEqual(fgEvents.get().first?["title"] as? String, "New mail")
    XCTAssertEqual(fgEvents.get().first?["isFallback"] as? Bool, true)
    XCTAssertNotNil(fgEvents.get().first?["receivedAt"] as? String)
  }

  func testOutpostPushCoreRoutesSilentOpsClearsNotificationsAndWipesKeyAndPendingContext() throws {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let keychain = FakeKeychainOperations()
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let ref = "prf_aaaaaaaaaaaaaaaaaaaaaaaa"
    let center = FakeDeliveredNotificationCenter(initial: [
      DeliveredPushNotification(identifier: "n-1", userInfo: ["reference": ref]),
    ])
    let http = StubPushHttpClient { req in
      if req.url.path == "/api/v1/push/notifications/status" {
        return PushHttpResponse(
          statusCode: 200,
          body: Data(#"{"statuses":{"\#(ref)":{"resolved":true}},"badge":2}"#.utf8)
        )
      }
      return PushHttpResponse(statusCode: 200, body: Data(#"{"status":"active"}"#.utf8))
    }

    let core = OutpostPushCore(
      authStore: authStore,
      keyStore: PushDeviceKeyStore(operations: keychain, preferSecureEnclave: false),
      pendingChallengeStore: PushPendingChallengeStore(operations: keychain),
      notificationCenter: center,
      httpClient: http,
      clock: { now }
    )

    // Silent op: "sweep" removes resolved notification and applies badge.
    let sweepOutcome = core.handleSilentRemoteNotification(userInfo: ["op": "sweep"])
    XCTAssertEqual(sweepOutcome, .sweep(SweepDeliveredResult(status: .ok, checkedCount: 1, removedCount: 1, badge: 2)))
    XCTAssertTrue(center.deliveredIdentifiers().isEmpty)
    XCTAssertEqual(center.currentBadgeCount, 2)

    // Clear all notifications and badge resets badge to 0 and clears any buffered cold-launch tap.
    core.eventRouter.recordLaunchRemoteNotification(userInfo: ["reference": ref, "event_type": "mail"])
    core.clearAllNotificationsAndBadge()
    XCTAssertEqual(center.currentBadgeCount, 0)
    XCTAssertNil(core.consumeInitialNotificationTap())

    // Cancelled silent sweep aborts immediately without calling HTTP.
    let cancelledToken = RefreshCancelToken()
    cancelledToken.cancel()
    let cancelledSweep = core.handleSilentRemoteNotification(
      userInfo: ["op": "sweep"],
      cancelToken: cancelledToken
    )
    guard case .sweep(let sweepRes) = cancelledSweep else {
      return XCTFail("Expected .sweep outcome")
    }
    XCTAssertEqual(sweepRes.status, .error)

    // Wipe device push key clears both keypair (rotating key/resetting counter) and pending challenge context.
    let reg1 = try core.signRegistration(platform: .ios, deviceToken: "tok", appId: "com.tumbleweedlabs.outpost")
    try core.setPendingChallengeContext(
      PendingChallengeContext(
        deviceId: "mpd_1",
        instanceIdHash: PushWireSigning.sha256Hex("rli_123"),
        deviceToken: "tok"
      )
    )
    XCTAssertNotNil(core.pendingChallengeStore.load())
    try core.wipeDevicePushKey()
    XCTAssertNil(core.pendingChallengeStore.load())

    let reg2 = try core.signRegistration(platform: .ios, deviceToken: "tok", appId: "com.tumbleweedlabs.outpost")
    XCTAssertEqual(reg2.keyCounter, 1)
    XCTAssertNotEqual(reg2.devicePublicKey, reg1.devicePublicKey)
  }

  func testNSEHydrationEdgeCasesEmptyLockedKeychainInvalidReferenceAndMalformedJSON() {
    let ref = "prf_aaaaaaaaaaaaaaaaaaaaaaaa"
    let collapseId = "op_bbbbbbbbbbbbbbbbbbbbbbbb"
    let now = Date(timeIntervalSince1970: 1_795_608_000)

    // 1. Empty credentials (signed out) -> "Sign in to view." with zero HTTP calls.
    let emptyAuth = makeTestAuthStore(credential: nil, now: now)
    let failHttp = StubPushHttpClient { _ in
      XCTFail("HTTP must not be called when signed out or reference is invalid")
      return PushHttpResponse(statusCode: 500, body: Data())
    }
    let signedOutHydrator = PushNotificationHydrator(
      authStore: emptyAuth,
      httpClient: failHttp,
      filteringEnabled: false,
      clock: { now }
    )
    if case .deliver(let content) = signedOutHydrator.hydrate(
      userInfo: ["event_type": "mail", "reference": ref, "collapse_id": collapseId]
    ) {
      XCTAssertEqual(content.title, "New mail")
      XCTAssertEqual(content.body, "Sign in to view.")
      XCTAssertEqual(content.userInfo["auth_expired"] as? Bool, true)
    } else {
      XCTFail("Expected signed-out fallback .deliver")
    }

    // 2. Temporarily unavailable Keychain (locked before first unlock) -> "Open Outpost to view." (NOT "Sign in to view.").
    let lockedAuth = OutpostAuthStoreCore(
      lock: InMemoryAuthLock(),
      credentialStorage: InMemoryCredentialStorage(
        .temporarilyUnavailable(code: "keychain_-25308", message: "locked")
      ),
      signInMarkerStorage: InMemorySignInMarkerStorage(),
      installMarkerStorage: InMemoryInstallMarkerStorage(),
      httpClient: StubAuthHttpClient { _ in AuthHttpResponse(statusCode: 500, body: Data()) },
      backgroundActivityGuard: ImmediateBackgroundGuard(),
      clock: { now }
    )
    let lockedHydrator = PushNotificationHydrator(
      authStore: lockedAuth,
      httpClient: failHttp,
      filteringEnabled: false,
      clock: { now }
    )
    if case .deliver(let content) = lockedHydrator.hydrate(
      userInfo: ["event_type": "calendar_reminder", "reference": ref, "collapse_id": collapseId]
    ) {
      XCTAssertEqual(content.title, "Calendar reminder")
      XCTAssertEqual(content.body, "Open Outpost to view.")
      XCTAssertNil(content.userInfo["auth_expired"])
    } else {
      XCTFail("Expected locked-keychain fallback .deliver")
    }

    // 3. Invalid / legacy msg_ reference -> "Open Outpost to view." with zero HTTP calls.
    let validAuth = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let invalidRefHydrator = PushNotificationHydrator(
      authStore: validAuth,
      httpClient: failHttp,
      filteringEnabled: false,
      clock: { now }
    )
    if case .deliver(let content) = invalidRefHydrator.hydrate(
      userInfo: ["event_type": "task_reminder", "reference": "msg_0195a000-0000-7000-8000-000000000001"]
    ) {
      XCTAssertEqual(content.title, "Task reminder")
      XCTAssertEqual(content.body, "Open Outpost to view.")
    } else {
      XCTFail("Expected invalid-reference fallback .deliver")
    }

    // 4. Malformed 200 JSON -> "Open Outpost to view.".
    let badJsonHydrator = PushNotificationHydrator(
      authStore: validAuth,
      httpClient: StubPushHttpClient { _ in PushHttpResponse(statusCode: 200, body: Data("not-json".utf8)) },
      filteringEnabled: false,
      clock: { now }
    )
    if case .deliver(let content) = badJsonHydrator.hydrate(
      userInfo: ["event_type": "mail", "reference": ref, "collapse_id": collapseId]
    ) {
      XCTAssertEqual(content.title, "New mail")
      XCTAssertEqual(content.body, "Open Outpost to view.")
    } else {
      XCTFail("Expected malformed-JSON fallback .deliver")
    }
  }

  func testChallengeHandlerRefreshesOn401AndPreservesPendingContextOn5xx() throws {
    let now = Date(timeIntervalSince1970: 1_795_608_000)
    let keychain = FakeKeychainOperations()
    let keyStore = PushDeviceKeyStore(operations: keychain, preferSecureEnclave: false)
    let pendingStore = PushPendingChallengeStore(operations: keychain)
    let instanceHash = PushWireSigning.sha256Hex("rli_retryinstance12345678901")

    try pendingStore.save(
      PendingChallengeContext(
        deviceId: "mpd_retry",
        instanceIdHash: instanceHash,
        deviceToken: "apns-tok-retry"
      )
    )

    let refreshHttp = StubAuthHttpClient { _ in
      AuthHttpResponse(
        statusCode: 200,
        body: Data(#"{"access_token":"access-refreshed","refresh_token":"refresh-2","expires_in":3600,"family_id":"fam_1"}"#.utf8)
      )
    }
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      authHttp: refreshHttp,
      now: now
    )

    // Transient 503 preserves pending context for later retry.
    let failingHandler = PushChallengeHandler(
      authStore: authStore,
      keyStore: keyStore,
      pendingStore: pendingStore,
      httpClient: StubPushHttpClient { _ in PushHttpResponse(statusCode: 503, body: Data()) },
      clock: { now }
    )
    let failOutcome = failingHandler.handleSilentChallenge(userInfo: [
      "op": "challenge",
      "challenge_nonce": "nonce-retry-1234567890",
      "instance_id_hash": instanceHash,
    ])
    guard case .failed = failOutcome else {
      return XCTFail("Expected .failed on 503, got \(failOutcome)")
    }
    XCTAssertNotNil(pendingStore.load())

    // 401 refreshes once and succeeds on retry, clearing pending context.
    let calls = AtomicCounter()
    let retryHandler = PushChallengeHandler(
      authStore: authStore,
      keyStore: keyStore,
      pendingStore: pendingStore,
      httpClient: StubPushHttpClient { req in
        if calls.increment() == 1 {
          return PushHttpResponse(statusCode: 401, body: Data())
        }
        XCTAssertEqual(req.headers["Authorization"], "Bearer access-refreshed")
        return PushHttpResponse(statusCode: 200, body: Data(#"{"status":"active"}"#.utf8))
      },
      clock: { now }
    )
    XCTAssertEqual(
      retryHandler.handleSilentChallenge(userInfo: [
        "op": "challenge",
        "challenge_nonce": "nonce-retry-1234567890",
        "instance_id_hash": instanceHash,
      ]),
      .verified
    )
    XCTAssertNil(pendingStore.load())
  }

  func testChallengeVerificationEmitsOnChallengeVerifiedForDirectAndBufferedReplay() throws {
    let now = Date(timeIntervalSince1970: 1_760_005_000)
    let instanceHash = PushWireSigning.sha256Hex("rli_live_confirm_1")
    let keychain = FakeKeychainOperations()
    let keyStore = PushDeviceKeyStore(operations: keychain, preferSecureEnclave: false)
    let pendingStore = PushPendingChallengeStore(operations: FakeKeychainOperations())
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(3600)),
      now: now
    )
    let router = PushEventRouter(apnsEnvironment: .production, clock: { now })
    let verifiedEvents = ValueBox<[[String: Any]]>([])
    router.setEventSink(
      onForegroundAlert: nil,
      onNotificationTap: nil,
      onChallengeVerified: { payload in
        var list = verifiedEvents.get()
        list.append(payload)
        verifiedEvents.set(list)
      },
      onPushToken: nil,
      onPushTokenError: nil
    )

    let core = OutpostPushCore(
      authStore: authStore,
      keyStore: keyStore,
      pendingChallengeStore: pendingStore,
      notificationCenter: FakeDeliveredNotificationCenter(),
      httpClient: StubPushHttpClient { _ in
        PushHttpResponse(statusCode: 200, body: Data(#"{"status":"active"}"#.utf8))
      },
      eventRouter: router,
      clock: { now }
    )

    // 1. Direct challenge verification emits onChallengeVerified with deviceId + verifiedAt.
    try core.setPendingChallengeContext(
      PendingChallengeContext(
        deviceId: "mpd_ios_direct",
        instanceIdHash: instanceHash,
        deviceToken: "aabbcc112233"
      )
    )
    let directOutcome = core.handleSilentRemoteNotification(userInfo: [
      "op": "challenge",
      "challenge_nonce": "nonce-direct-001",
      "instance_id_hash": instanceHash,
    ])
    XCTAssertEqual(directOutcome, .challenge(.verified))
    XCTAssertEqual(verifiedEvents.get().count, 1)
    XCTAssertEqual(verifiedEvents.get().first?["deviceId"] as? String, "mpd_ios_direct")
    XCTAssertEqual(
      verifiedEvents.get().first?["verifiedAt"] as? String,
      OutpostAuthStoreCore.formatISO8601(now)
    )

    // 2. Early challenge buffered before setPendingChallengeContext emits onChallengeVerified on replay.
    let earlyOutcome = core.handleSilentRemoteNotification(userInfo: [
      "op": "challenge",
      "challenge_nonce": "nonce-early-002",
      "instance_id_hash": instanceHash,
    ])
    XCTAssertEqual(earlyOutcome, .challenge(.bufferedAwaitingPendingContext))
    XCTAssertEqual(verifiedEvents.get().count, 1)

    try core.setPendingChallengeContext(
      PendingChallengeContext(
        deviceId: "mpd_ios_early",
        instanceIdHash: instanceHash,
        deviceToken: "aabbcc112233"
      )
    )
    XCTAssertEqual(core.replayBufferedChallengeIfMatched(), .verified)
    XCTAssertEqual(verifiedEvents.get().count, 2)
    XCTAssertEqual(verifiedEvents.get().last?["deviceId"] as? String, "mpd_ios_early")
  }

  func testEventRouterEmitsPushTokenClassifiesPermanentVsTransientApnsErrorsAndRecoversOnManualRetry() {
    let now = Date(timeIntervalSince1970: 1_760_006_000)
    let router = PushEventRouter(apnsEnvironment: .development, clock: { now })
    let tokenEvents = ValueBox<[[String: Any]]>([])
    let errorEvents = ValueBox<[[String: Any]]>([])
    router.setEventSink(
      onForegroundAlert: nil,
      onNotificationTap: nil,
      onChallengeVerified: nil,
      onPushToken: { payload in
        var list = tokenEvents.get()
        list.append(payload)
        tokenEvents.set(list)
      },
      onPushTokenError: { payload in
        var list = errorEvents.get()
        list.append(payload)
        errorEvents.set(list)
      }
    )

    // Initial state before APNs callback -> pending (non-permanent).
    let initialStatus = router.getPushTokenStatus()
    guard case .unavailable(let pendingFailure) = initialStatus else {
      return XCTFail("Expected .unavailable before APNs callback, got \(initialStatus)")
    }
    XCTAssertEqual(pendingFailure.reason, .apnsTokenPending)
    XCTAssertFalse(pendingFailure.permanent)

    // Permanent environment limits: Simulator (3010) and missing entitlement (3000).
    let simulatorError = NSError(
      domain: NSCocoaErrorDomain,
      code: 3010,
      userInfo: [NSLocalizedDescriptionKey: "remote notifications are not supported in the simulator"]
    )
    router.recordApnsRegistrationError(simulatorError)
    guard case .unavailable(let simFailure) = router.getPushTokenStatus() else {
      return XCTFail("Expected permanent simulator failure")
    }
    XCTAssertEqual(simFailure.reason, .apnsEnvironmentUnsupported)
    XCTAssertTrue(simFailure.permanent)
    XCTAssertEqual(errorEvents.get().count, 1)
    XCTAssertEqual(errorEvents.get().last?["reason"] as? String, "apns_environment_unsupported")
    XCTAssertEqual(errorEvents.get().last?["permanent"] as? Bool, true)

    let entitlementError = NSError(
      domain: NSCocoaErrorDomain,
      code: 3000,
      userInfo: [NSLocalizedDescriptionKey: "no valid 'aps-environment' entitlement string found for application"]
    )
    let classifiedEntitlement = PushAPNsErrorClassifier.classify(entitlementError)
    XCTAssertEqual(classifiedEntitlement.reason, .apnsEnvironmentUnsupported)
    XCTAssertTrue(classifiedEntitlement.permanent)

    // Transient APNs error (e.g. launch-time offline failure).
    let transientRouter = PushEventRouter(apnsEnvironment: .production, clock: { now })
    let transientTokens = ValueBox<[[String: Any]]>([])
    transientRouter.setEventSink(
      onForegroundAlert: nil,
      onNotificationTap: nil,
      onChallengeVerified: nil,
      onPushToken: { payload in
        var list = transientTokens.get()
        list.append(payload)
        transientTokens.set(list)
      },
      onPushTokenError: nil
    )

    let offlineError = NSError(
      domain: NSURLErrorDomain,
      code: NSURLErrorNotConnectedToInternet,
      userInfo: [NSLocalizedDescriptionKey: "The Internet connection appears to be offline."]
    )
    transientRouter.recordApnsRegistrationError(offlineError)
    guard case .unavailable(let transientFailure) = transientRouter.getPushTokenStatus() else {
      return XCTFail("Expected transient APNs failure")
    }
    XCTAssertEqual(transientFailure.reason, .apnsRegistrationFailed)
    XCTAssertFalse(transientFailure.permanent)
    XCTAssertTrue(transientFailure.message.contains("offline"))

    // Manual retry re-invokes registerForRemoteNotifications() and recovers when APNs delivers a token.
    let retryExpectation = expectation(description: "manual APNs retry resolves with token")
    let triggerCount = AtomicCounter()
    let retryResult = ValueBox<PushTokenStatus?>(nil)
    transientRouter.requestApnsTokenRegistration(
      timeoutSeconds: 2,
      triggerRegistration: {
        triggerCount.increment()
        // Simulate asynchronous APNs callback delivering the device token after retry.
        DispatchQueue.global().async {
          transientRouter.updateApnsToken(Data([0xDE, 0xAD, 0xBE, 0xEF]))
        }
      },
      completion: { status in
        retryResult.set(status)
        retryExpectation.fulfill()
      }
    )
    wait(for: [retryExpectation], timeout: 2)
    XCTAssertEqual(triggerCount.value(), 1)
    XCTAssertEqual(
      retryResult.get(),
      .ok(PushTokenInfo(platform: .ios, token: "deadbeef", apnsEnvironment: .production))
    )
    XCTAssertEqual(
      transientRouter.getPushTokenStatus(),
      .ok(PushTokenInfo(platform: .ios, token: "deadbeef", apnsEnvironment: .production))
    )
    XCTAssertEqual(transientTokens.get().count, 1)
    XCTAssertEqual(transientTokens.get().first?["token"] as? String, "deadbeef")
    XCTAssertEqual(transientTokens.get().first?["platform"] as? String, "ios")
    XCTAssertEqual(transientTokens.get().first?["apnsEnvironment"] as? String, "production")
  }

  func testNewMailNotifyPushRoutesToHeadlessBackgroundSyncWakeIndependentlyOfSweep() {
    let ref1 = "prf_AAAAAAAAAAAAAAAAAAAAAAAA"
    let ref2 = "prf_BBBBBBBBBBBBBBBBBBBBBBBB"
    let collapse1 = "op_AAAAAAAAAAAAAAAAAAAAAAAA"
    let collapse2 = "op_BBBBBBBBBBBBBBBBBBBBBBBB"

    // 1. Visible new-mail op="notify" with valid prf_... reference routes to .newMailSyncWake
    //    and carries canonical task userInfo for the headless JS handler.
    let mailUserInfo: [AnyHashable: Any] = [
      "aps": [
        "alert": ["title": "New mail", "body": "Open Outpost to view."],
        "mutable-content": 1,
        "content-available": 1,
      ],
      "op": "notify",
      "event_type": "mail",
      "reference": ref1,
      "collapse_id": collapse1,
    ]
    let expected1 = PushNewMailWakeRequest(
      reference: ref1,
      collapseId: collapse1,
      eventType: PushEventType.mail.rawValue
    )
    XCTAssertEqual(PushEventRouter.newMailWakeRequest(from: mailUserInfo), expected1)
    XCTAssertEqual(
      PushEventRouter.routeRemoteNotification(from: mailUserInfo),
      .newMailSyncWake(expected1)
    )
    let taskInfo = expected1.toTaskUserInfo(platform: "ios")
    XCTAssertEqual(taskInfo["trigger"] as? String, PushNewMailWakeRequest.taskTrigger)
    XCTAssertEqual(taskInfo["platform"] as? String, "ios")
    XCTAssertEqual(taskInfo["reference"] as? String, ref1)
    XCTAssertEqual(taskInfo["collapseId"] as? String, collapse1)
    XCTAssertEqual(taskInfo["eventType"] as? String, "mail")

    // 2. Non-mail notify event types must NEVER wake headless background mail sync.
    for nonMailEvent in ["mail_followup", "calendar_reminder", "task_reminder"] {
      let otherNotify: [AnyHashable: Any] = [
        "op": "notify",
        "event_type": nonMailEvent,
        "reference": ref1,
        "collapse_id": collapse1,
      ]
      XCTAssertNil(PushEventRouter.newMailWakeRequest(from: otherNotify))
      XCTAssertEqual(PushEventRouter.routeRemoteNotification(from: otherNotify), .ignored)
    }

    // 3. Invalid or missing reference is ignored safely.
    XCTAssertNil(
      PushEventRouter.newMailWakeRequest(from: [
        "op": "notify",
        "event_type": "mail",
        "reference": "msg_raw_not_a_push_ref",
      ])
    )
    XCTAssertNil(
      PushEventRouter.newMailWakeRequest(from: [
        "op": "notify",
        "event_type": "mail",
      ])
    )

    // 4. Silent operations stay on their dedicated native routes (distinct from new-mail wake).
    XCTAssertEqual(
      PushEventRouter.routeRemoteNotification(from: ["op": "sweep"]),
      .silentSweep
    )
    XCTAssertEqual(
      PushEventRouter.routeRemoteNotification(from: [
        "op": "challenge",
        "challenge_nonce": "nonce-123",
        "instance_id_hash": String(repeating: "a", count: 64),
      ]),
      .silentChallenge
    )

    // 5. Consecutive new-mail wakes are never throttled by ADR-0026's 20-min sweep cooldown
    //    and never invoke deliveredSweeper.
    let now = Date(timeIntervalSince1970: 1_800_000_000)
    let httpClient = StubPushHttpClient { _ in
      PushHttpResponse(statusCode: 200, body: Data(#"{"statuses":{},"badge":0}"#.utf8))
    }
    let authStore = makeTestAuthStore(
      credential: makeValidCredential(expiresAt: now.addingTimeInterval(900)),
      now: now
    )
    let core = OutpostPushCore(
      authStore: authStore,
      keyStore: PushDeviceKeyStore(
        accessGroup: nil,
        operations: FakeKeychainOperations(),
        preferSecureEnclave: false
      ),
      pendingChallengeStore: PushPendingChallengeStore(
        accessGroup: nil,
        operations: FakeKeychainOperations()
      ),
      notificationCenter: FakeDeliveredNotificationCenter(),
      httpClient: httpClient,
      clock: { now }
    )

    let mailUserInfo2: [AnyHashable: Any] = [
      "op": "notify",
      "event_type": "mail",
      "reference": ref2,
      "collapse_id": collapse2,
    ]
    XCTAssertEqual(
      core.routeRemoteNotification(userInfo: mailUserInfo),
      .newMailSyncWake(expected1)
    )
    XCTAssertEqual(
      core.routeRemoteNotification(userInfo: mailUserInfo2),
      .newMailSyncWake(
        PushNewMailWakeRequest(
          reference: ref2,
          collapseId: collapse2,
          eventType: PushEventType.mail.rawValue
        )
      )
    )
    XCTAssertTrue(httpClient.recordedRequests().isEmpty)
  }

  func testNewMailWakeQueueSerializesOverlappingWakesAndScopesExpiration() {
    let ref1 = "prf_AAAAAAAAAAAAAAAAAAAAAAAA"
    let ref2 = "prf_BBBBBBBBBBBBBBBBBBBBBBBB"
    let ref3 = "prf_CCCCCCCCCCCCCCCCCCCCCCCC"

    let started = ValueBox<[String]>([])
    let activeCount = AtomicCounter()
    let maxActive = ValueBox<Int>(0)
    let pendingFinish = ValueBox<[String: @Sendable (PushNewMailWakeFetchResult) -> Void]>([:])
    let startedSecondExp = expectation(description: "second wake starts only after first finishes")
    let startedThirdExp = expectation(description: "third wake starts after second expires")

    let queue = PushNewMailWakeQueue(
      execute: { request, finish in
        let cur = activeCount.increment()
        if cur > maxActive.get() {
          maxActive.set(cur)
        }
        var s = started.get()
        s.append(request.reference)
        started.set(s)

        var map = pendingFinish.get()
        map[request.reference] = { result in
          _ = activeCount.decrement()
          finish(result)
        }
        pendingFinish.set(map)

        if request.reference == ref2 {
          startedSecondExp.fulfill()
        } else if request.reference == ref3 {
          startedThirdExp.fulfill()
        }
      }
    )

    let firstDone = expectation(description: "first wake finishes")
    let secondDone = expectation(description: "second wake finishes")
    let thirdDone = expectation(description: "third wake finishes")
    let firstResult = ValueBox<PushNewMailWakeFetchResult?>(nil)
    let secondResult = ValueBox<PushNewMailWakeFetchResult?>(nil)
    let thirdResult = ValueBox<PushNewMailWakeFetchResult?>(nil)
    let expiredRefs = ValueBox<[String]>([])

    queue.enqueue(
      request: PushNewMailWakeRequest(reference: ref1),
      budgetSeconds: 10,
      onExpire: { req in
        _ = activeCount.decrement()
        var list = expiredRefs.get()
        list.append(req.reference)
        expiredRefs.set(list)
      },
      completion: { res in
        firstResult.set(res)
        firstDone.fulfill()
      }
    )
    queue.enqueue(
      request: PushNewMailWakeRequest(reference: ref2),
      budgetSeconds: 0.05,
      onExpire: { req in
        _ = activeCount.decrement()
        var list = expiredRefs.get()
        list.append(req.reference)
        expiredRefs.set(list)
      },
      completion: { res in
        secondResult.set(res)
        secondDone.fulfill()
      }
    )
    queue.enqueue(
      request: PushNewMailWakeRequest(reference: ref3),
      budgetSeconds: 10,
      onExpire: { req in
        _ = activeCount.decrement()
        var list = expiredRefs.get()
        list.append(req.reference)
        expiredRefs.set(list)
      },
      completion: { res in
        thirdResult.set(res)
        thirdDone.fulfill()
      }
    )

    // While first wake is still active, second and third must NOT have started.
    XCTAssertEqual(started.get(), [ref1])
    XCTAssertNil(secondResult.get())

    // Completing first wake completes ONLY first wake and kicks off second.
    pendingFinish.get()[ref1]?(.newData)
    wait(for: [firstDone, startedSecondExp], timeout: 2)
    XCTAssertEqual(firstResult.get(), .newData)
    XCTAssertEqual(started.get(), [ref1, ref2])

    // Second wake expires cleanly on its own 50ms budget, records its reference, and drains third wake.
    wait(for: [secondDone, startedThirdExp], timeout: 2)
    XCTAssertEqual(secondResult.get(), .failed)
    XCTAssertEqual(expiredRefs.get(), [ref2])

    pendingFinish.get()[ref3]?(.noData)
    wait(for: [thirdDone], timeout: 2)
    XCTAssertEqual(thirdResult.get(), .noData)
    XCTAssertEqual(maxActive.get(), 1)
    XCTAssertEqual(started.get(), [ref1, ref2, ref3])
  }
}

// MARK: - Test helpers

private final class AtomicCounter: @unchecked Sendable {
  private let lock = NSLock()
  private var count = 0

  @discardableResult
  func increment() -> Int {
    lock.lock()
    defer { lock.unlock() }
    count += 1
    return count
  }

  @discardableResult
  func decrement() -> Int {
    lock.lock()
    defer { lock.unlock() }
    count -= 1
    return count
  }

  func value() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return count
  }
}

private final class ValueBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var stored: T

  init(_ initial: T) {
    self.stored = initial
  }

  func set(_ next: T) {
    lock.lock()
    defer { lock.unlock() }
    stored = next
  }

  func get() -> T {
    lock.lock()
    defer { lock.unlock() }
    return stored
  }
}

private final class InMemoryAuthLock: AuthLock, @unchecked Sendable {
  private let lock = NSLock()
  func withLock<T>(_ body: () throws -> T) throws -> T {
    lock.lock()
    defer { lock.unlock() }
    return try body()
  }
}

private final class InMemoryCredentialStorage: CredentialStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var state: CredentialReadResult

  init(_ initial: CredentialReadResult = .empty) {
    self.state = initial
  }

  func read() -> CredentialReadResult {
    lock.lock()
    defer { lock.unlock() }
    return state
  }

  func save(_ record: AuthCredentialRecord) throws {
    lock.lock()
    defer { lock.unlock() }
    state = .ok(record)
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    state = .empty
  }
}

private final class InMemorySignInMarkerStorage: SignInMarkerStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var marker: SignInMarker = .signedOut

  func read() -> SignInMarker {
    lock.lock()
    defer { lock.unlock() }
    return marker
  }

  func write(_ marker: SignInMarker) throws {
    lock.lock()
    defer { lock.unlock() }
    self.marker = marker
  }

  func clear() throws {
    lock.lock()
    defer { lock.unlock() }
    marker = .signedOut
  }
}

private final class InMemoryInstallMarkerStorage: InstallMarkerStorage, @unchecked Sendable {
  private let lock = NSLock()
  private var present = true
  func exists() -> Bool { lock.lock(); defer { lock.unlock() }; return present }
  func write() throws { lock.lock(); defer { lock.unlock() }; present = true }
}

private final class StubAuthHttpClient: AuthHttpClient, @unchecked Sendable {
  private let handler: @Sendable (URL, [String: String], [(String, String)]) throws -> AuthHttpResponse

  init(_ handler: @escaping @Sendable (URL) throws -> AuthHttpResponse) {
    self.handler = { url, _, _ in try handler(url) }
  }

  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    try handler(url, headers, formFields)
  }
}

private final class StubPushHttpClient: PushHttpClient, @unchecked Sendable {
  private let lock = NSLock()
  private var recorded: [PushHttpRequest] = []
  private let handler: @Sendable (PushHttpRequest, RefreshCancelToken?) throws -> PushHttpResponse

  init(_ handler: @escaping @Sendable (PushHttpRequest) throws -> PushHttpResponse) {
    self.handler = { req, _ in try handler(req) }
  }

  init(cancellable handler: @escaping @Sendable (PushHttpRequest, RefreshCancelToken?) throws -> PushHttpResponse) {
    self.handler = handler
  }

  func recordedRequests() -> [PushHttpRequest] {
    lock.lock()
    defer { lock.unlock() }
    return recorded
  }

  func send(_ request: PushHttpRequest, cancelToken: RefreshCancelToken?) throws -> PushHttpResponse {
    lock.lock()
    recorded.append(request)
    lock.unlock()
    return try handler(request, cancelToken)
  }
}

private func makeValidCredential(
  instanceUrl: String = "https://mail.example.com",
  accessToken: String = "access-valid",
  refreshToken: String = "refresh-1",
  expiresAt: Date
) -> AuthCredentialRecord {
  AuthCredentialRecord(
    instanceUrl: instanceUrl,
    clientId: "outpost-mobile",
    familyId: "fam_1",
    refreshToken: refreshToken,
    accessToken: accessToken,
    accessExpiresAt: OutpostAuthStoreCore.formatISO8601(expiresAt),
    pendingAttemptId: nil
  )
}

private func makeTestAuthStore(
  credential: AuthCredentialRecord?,
  authHttp: AuthHttpClient = StubAuthHttpClient { _ in AuthHttpResponse(statusCode: 500, body: Data()) },
  now: Date
) -> OutpostAuthStoreCore {
  let state: CredentialReadResult = credential.map { .ok($0) } ?? .empty
  return OutpostAuthStoreCore(
    lock: InMemoryAuthLock(),
    credentialStorage: InMemoryCredentialStorage(state),
    signInMarkerStorage: InMemorySignInMarkerStorage(),
    installMarkerStorage: InMemoryInstallMarkerStorage(),
    httpClient: authHttp,
    backgroundActivityGuard: ImmediateBackgroundGuard(),
    clock: { now }
  )
}

private struct ImmediateBackgroundGuard: BackgroundActivityGuard {
  func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T {
    body(RefreshCancelToken())
  }
}

private final class FakeDeliveredNotificationCenter: DeliveredNotificationCenter, @unchecked Sendable {
  private let lock = NSLock()
  private var items: [DeliveredPushNotification]
  private(set) var currentBadgeCount: Int = 0

  init(initial: [DeliveredPushNotification] = []) {
    self.items = initial
  }

  func deliveredIdentifiers() -> [String] {
    lock.lock()
    defer { lock.unlock() }
    return items.map(\.identifier)
  }

  func getDeliveredNotifications() -> [DeliveredPushNotification] {
    lock.lock()
    defer { lock.unlock() }
    return items
  }

  func removeDeliveredNotifications(withIdentifiers identifiers: [String]) {
    lock.lock()
    defer { lock.unlock() }
    let toRemove = Set(identifiers)
    items.removeAll { toRemove.contains($0.identifier) }
  }

  func removeAllDeliveredNotifications() {
    lock.lock()
    defer { lock.unlock() }
    items.removeAll()
  }

  @discardableResult
  func setBadgeCount(_ count: Int) -> Bool {
    lock.lock()
    defer { lock.unlock() }
    currentBadgeCount = max(0, count)
    return true
  }
}

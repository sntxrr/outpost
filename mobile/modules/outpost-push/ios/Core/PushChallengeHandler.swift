import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public enum ChallengeHandleOutcome: Equatable, Sendable {
  case verified
  case bufferedAwaitingPendingContext
  case ignoredInvalidPayload
  case rejectedInstanceMismatch
  case unauthenticated
  case failed(String)
}

/// Handles silent APNs `op: "challenge"` pushes by verifying `instance_id_hash`
/// against the persisted `PendingChallengeContext` before signing with the
/// device's ECDSA P-256 key and posting to
/// `POST /api/v1/push/mobile/devices/{id}/verify`.
///
/// If APNs delivers a well-formed challenge slightly before the Instance's
/// `POST /api/v1/push/mobile/devices` HTTP response reaches JS and persists
/// `PendingChallengeContext`, the challenge is buffered briefly in memory
/// (5-minute TTL) and answered automatically when `setPendingChallengeContext`
/// supplies a matching `instance_id_hash`.
public final class PushChallengeHandler: @unchecked Sendable {
  public static let bufferedChallengeTTLSeconds: TimeInterval = 300

  private struct BufferedChallenge: Equatable, Sendable {
    let challengeNonce: String
    let instanceIdHash: String
    let receivedAt: Date
  }

  private struct VerifyPayload: Encodable {
    let challengeNonce: String
    let devicePublicKeyAlg: String
    let devicePublicKey: String
    let deviceSignature: String

    enum CodingKeys: String, CodingKey {
      case challengeNonce = "challenge_nonce"
      case devicePublicKeyAlg = "device_public_key_alg"
      case devicePublicKey = "device_public_key"
      case deviceSignature = "device_signature"
    }
  }

  public let authStore: OutpostAuthStoreCore
  public let keyStore: PushDeviceKeyStore
  public let pendingStore: PushPendingChallengeStore
  public let httpClient: PushHttpClient
  private let onChallengeVerified: (@Sendable (_ deviceId: String) -> Void)?
  private let clock: @Sendable () -> Date
  private let bufferLock = NSLock()
  private var bufferedChallenge: BufferedChallenge?

  public init(
    authStore: OutpostAuthStoreCore,
    keyStore: PushDeviceKeyStore,
    pendingStore: PushPendingChallengeStore,
    httpClient: PushHttpClient = URLSessionPushHttpClient(
      timeoutSeconds: PushNotificationHydrator.hydrationTimeoutSeconds
    ),
    onChallengeVerified: (@Sendable (_ deviceId: String) -> Void)? = nil,
    clock: @escaping @Sendable () -> Date = { Date() }
  ) {
    self.authStore = authStore
    self.keyStore = keyStore
    self.pendingStore = pendingStore
    self.httpClient = httpClient
    self.onChallengeVerified = onChallengeVerified
    self.clock = clock
  }

  public func clearBufferedChallenge() {
    bufferLock.lock()
    bufferedChallenge = nil
    bufferLock.unlock()
  }

  public func handleSilentChallenge(
    userInfo: [AnyHashable: Any],
    cancelToken: RefreshCancelToken? = nil
  ) -> ChallengeHandleOutcome {
    guard let rawNonce = userInfo["challenge_nonce"] as? String,
          let rawInstanceHash = userInfo["instance_id_hash"] as? String else {
      return .ignoredInvalidPayload
    }
    let challengeNonce = rawNonce.trimmingCharacters(in: .whitespacesAndNewlines)
    let instanceIdHash = rawInstanceHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    guard !challengeNonce.isEmpty, PushReferenceValidator.isValidSHA256Hex(instanceIdHash) else {
      return .ignoredInvalidPayload
    }

    guard let pending = pendingStore.load() else {
      bufferLock.lock()
      bufferedChallenge = BufferedChallenge(
        challengeNonce: challengeNonce,
        instanceIdHash: instanceIdHash,
        receivedAt: clock()
      )
      bufferLock.unlock()

      // Re-check after buffering to close the narrow window where JS persisted
      // `PendingChallengeContext` and ran replay between `pendingStore.load()`
      // and storing the buffered challenge.
      if pendingStore.load() != nil,
         let replayed = replayBufferedChallengeIfMatched(cancelToken: cancelToken) {
        return replayed
      }
      return .bufferedAwaitingPendingContext
    }

    return verify(
      challengeNonce: challengeNonce,
      instanceIdHash: instanceIdHash,
      pending: pending,
      cancelToken: cancelToken
    )
  }

  /// Checks whether an early silent challenge arrived before
  /// `setPendingChallengeContext` ran. If present, unexpired, and matching
  /// `pending.instanceIdHash`, signs and verifies it immediately.
  @discardableResult
  public func replayBufferedChallengeIfMatched(
    cancelToken: RefreshCancelToken? = nil
  ) -> ChallengeHandleOutcome? {
    guard let pending = pendingStore.load() else {
      return nil
    }

    let now = clock()
    let candidate: BufferedChallenge?
    bufferLock.lock()
    if let existing = bufferedChallenge {
      if now.timeIntervalSince(existing.receivedAt) > Self.bufferedChallengeTTLSeconds ||
          now < existing.receivedAt {
        bufferedChallenge = nil
        candidate = nil
      } else {
        // Atomically claim the buffered challenge so concurrent replays cannot double-verify.
        bufferedChallenge = nil
        candidate = existing
      }
    } else {
      candidate = nil
    }
    bufferLock.unlock()

    guard let candidate else {
      return nil
    }

    guard constantTimeEquals(pending.instanceIdHash, candidate.instanceIdHash) else {
      // Restore mismatched challenge if no newer challenge replaced it.
      bufferLock.lock()
      if bufferedChallenge == nil {
        bufferedChallenge = candidate
      }
      bufferLock.unlock()
      return .rejectedInstanceMismatch
    }

    let outcome = verify(
      challengeNonce: candidate.challengeNonce,
      instanceIdHash: candidate.instanceIdHash,
      pending: pending,
      cancelToken: cancelToken
    )
    if outcome != .verified {
      bufferLock.lock()
      if bufferedChallenge == nil {
        bufferedChallenge = candidate
      }
      bufferLock.unlock()
    }
    return outcome
  }

  private func verify(
    challengeNonce: String,
    instanceIdHash: String,
    pending: PendingChallengeContext,
    cancelToken: RefreshCancelToken?
  ) -> ChallengeHandleOutcome {
    if cancelToken?.isCancelled == true {
      return .failed("Silent challenge cancelled due to background time budget.")
    }

    // Security invariant (Spec #1161 / #1173): never sign or answer a challenge
    // unless `instance_id_hash` matches the exact pending registration Instance.
    guard constantTimeEquals(pending.instanceIdHash, instanceIdHash) else {
      return .rejectedInstanceMismatch
    }

    let signed: SignPushChallengeResult
    do {
      signed = try keyStore.signChallenge(
        challengeNonce: challengeNonce,
        deviceToken: pending.deviceToken,
        instanceIdHash: pending.instanceIdHash
      )
    } catch {
      return .failed("Unable to sign challenge: \(error.localizedDescription)")
    }

    let tokenOutcome = PushAuthHelper.acquireAccessToken(
      authStore: authStore,
      now: clock(),
      lockTimeoutSeconds: PushNotificationHydrator.refreshLockTimeoutSeconds
    )

    let instanceUrl: String
    var accessToken: String
    switch tokenOutcome {
    case .ready(let url, let token):
      instanceUrl = url
      accessToken = token
    case .unauthenticated:
      return .unauthenticated
    case .transientFailure(let message):
      return .failed(message)
    }

    let encodedDeviceId = pending.deviceId.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? pending.deviceId
    guard let verifyURL = PushInstanceURLResolver.resolve(
      instanceUrl: instanceUrl,
      apiPath: "/api/v1/push/mobile/devices/\(encodedDeviceId)/verify"
    ) else {
      return .failed("Stored instance URL is invalid")
    }

    let bodyData: Data
    do {
      bodyData = try JSONEncoder().encode(
        VerifyPayload(
          challengeNonce: challengeNonce,
          devicePublicKeyAlg: signed.devicePublicKeyAlg,
          devicePublicKey: signed.devicePublicKey,
          deviceSignature: signed.deviceSignature
        )
      )
    } catch {
      return .failed("Failed to encode challenge verify payload: \(error.localizedDescription)")
    }

    var response: PushHttpResponse
    do {
      response = try sendVerify(url: verifyURL, accessToken: accessToken, body: bodyData, cancelToken: cancelToken)
    } catch {
      return .failed(error.localizedDescription)
    }

    if response.statusCode == 401 {
      if cancelToken?.isCancelled == true {
        return .failed("Silent challenge cancelled due to background time budget.")
      }
      let refreshed = PushAuthHelper.refreshAfterUnauthorized(
        authStore: authStore,
        staleAccessToken: accessToken,
        fallbackInstanceUrl: instanceUrl,
        lockTimeoutSeconds: PushNotificationHydrator.refreshLockTimeoutSeconds
      )
      switch refreshed {
      case .ready(_, let freshToken):
        accessToken = freshToken
        do {
          response = try sendVerify(url: verifyURL, accessToken: accessToken, body: bodyData, cancelToken: cancelToken)
        } catch {
          return .failed(error.localizedDescription)
        }
      case .unauthenticated:
        return .unauthenticated
      case .transientFailure(let message):
        return .failed(message)
      }
    }

    if response.statusCode == 401 {
      return .unauthenticated
    }

    guard (200...299).contains(response.statusCode) else {
      return .failed("Challenge verify failed with HTTP \(response.statusCode)")
    }

    try? pendingStore.clear()
    clearBufferedChallenge()
    onChallengeVerified?(pending.deviceId)
    return .verified
  }

  private func sendVerify(
    url: URL,
    accessToken: String,
    body: Data,
    cancelToken: RefreshCancelToken?
  ) throws -> PushHttpResponse {
    try httpClient.send(
      PushHttpRequest(
        method: "POST",
        url: url,
        headers: [
          "Authorization": "Bearer \(accessToken)",
          "Content-Type": "application/json",
          "Accept": "application/json",
          "X-Outpost-Mobile-Protocol": String(RefreshOptions.defaultProtocolRevision),
        ],
        body: body
      ),
      cancelToken: cancelToken
    )
  }

  private func constantTimeEquals(_ lhs: String, _ rhs: String) -> Bool {
    let a = Array(lhs.utf8)
    let b = Array(rhs.utf8)
    guard a.count == b.count else { return false }
    var diff: UInt8 = 0
    for i in 0..<a.count {
      diff |= a[i] ^ b[i]
    }
    return diff == 0
  }
}

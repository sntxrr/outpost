import Foundation

public final class OutpostAuthStoreCore: @unchecked Sendable {
  private static let definitiveOAuthErrors: Set<String> = [
    "invalid_grant",
    "invalid_client",
    "invalid_scope",
    "unauthorized_client",
  ]

  public let lock: AuthLock
  public let credentialStorage: CredentialStorage
  public let signInMarkerStorage: SignInMarkerStorage
  public let installMarkerStorage: InstallMarkerStorage
  public let sharedMetadataStorage: SharedMetadataStorage
  public let httpClient: AuthHttpClient
  public let backgroundActivityGuard: BackgroundActivityGuard
  private let clock: @Sendable () -> Date
  private let generateAttemptId: @Sendable () -> String
  private let onBeforeRefreshRequest: (@Sendable (AuthCredentialRecord) -> Void)?

  public init(
    lock: AuthLock,
    credentialStorage: CredentialStorage,
    signInMarkerStorage: SignInMarkerStorage,
    installMarkerStorage: InstallMarkerStorage,
    sharedMetadataStorage: SharedMetadataStorage = NoOpSharedMetadataStorage(),
    httpClient: AuthHttpClient = URLSessionAuthHttpClient(),
    backgroundActivityGuard: BackgroundActivityGuard = ProcessInfoExpiringActivityGuard(),
    clock: @escaping @Sendable () -> Date = { Date() },
    generateAttemptId: @escaping @Sendable () -> String = { UUID().uuidString.lowercased() },
    onBeforeRefreshRequest: (@Sendable (AuthCredentialRecord) -> Void)? = nil
  ) {
    self.lock = lock
    self.credentialStorage = credentialStorage
    self.signInMarkerStorage = signInMarkerStorage
    self.installMarkerStorage = installMarkerStorage
    self.sharedMetadataStorage = sharedMetadataStorage
    self.httpClient = httpClient
    self.backgroundActivityGuard = backgroundActivityGuard
    self.clock = clock
    self.generateAttemptId = generateAttemptId
    self.onBeforeRefreshRequest = onBeforeRefreshRequest
  }

  /// Creates the production/dev iOS store configured from Info.plist keys injected
  /// by `with-outpost-identity.js` (`OutpostAppGroup`, `OutpostKeychainAccessGroup`).
  public static func fromBundle(
    _ bundle: Bundle = .main,
    fileManager: FileManager = .default
  ) -> OutpostAuthStoreCore {
    let appGroup = (bundle.object(forInfoDictionaryKey: "OutpostAppGroup") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
    let keychainAccessGroup = bundle.object(forInfoDictionaryKey: "OutpostKeychainAccessGroup") as? String

    let appSupportBase =
      fileManager.urls(for: .applicationSupportDirectory, in: .userDomainMask).first ??
      fileManager.temporaryDirectory
    let privateDir = appSupportBase.appendingPathComponent("outpost-auth-store", isDirectory: true)

    let sharedContainerBase: URL
    let sharedContainerDir: URL
    if let appGroup, !appGroup.isEmpty,
       let groupURL = fileManager.containerURL(forSecurityApplicationGroupIdentifier: appGroup) {
      sharedContainerBase = groupURL
      sharedContainerDir = groupURL.appendingPathComponent("outpost-auth-store", isDirectory: true)
    } else {
      sharedContainerBase = appSupportBase
      sharedContainerDir = privateDir
    }
    let sharedMetadataDir = sharedContainerBase.appendingPathComponent(
      FileSharedMetadataStorage.directoryName,
      isDirectory: true
    )
    let shareHandoffDir = sharedContainerBase.appendingPathComponent(
      FileSharedMetadataStorage.shareHandoffDirectoryName,
      isDirectory: true
    )

    return OutpostAuthStoreCore(
      lock: AppGroupFileLock(directoryURL: sharedContainerDir),
      credentialStorage: KeychainCredentialStorage(accessGroup: keychainAccessGroup),
      signInMarkerStorage: FileSignInMarkerStorage(directoryURL: sharedContainerDir),
      installMarkerStorage: FileInstallMarkerStorage(directoryURL: privateDir),
      sharedMetadataStorage: FileSharedMetadataStorage(
        directoryURL: sharedMetadataDir,
        shareHandoffDirectoryURL: shareHandoffDir
      )
    )
  }

  public func readCredentials() -> CredentialReadResult {
    do {
      return try lock.withLock {
        credentialStorage.read()
      }
    } catch {
      // Lock file creation/open can fail transiently before first unlock after reboot;
      // report temporarilyUnavailable so callers never wipe credentials on a lock error.
      return .temporarilyUnavailable(code: "lock_failed", message: error.localizedDescription)
    }
  }

  public func saveCredentials(_ record: AuthCredentialRecord, userId: String? = nil) throws {
    guard record.isValid else {
      throw AuthStoreError.invalidRecord
    }
    try lock.withLock {
      try credentialStorage.save(record)
      let existing = signInMarkerStorage.read()
      let resolvedUserId: String?
      if let userId, !userId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        resolvedUserId = userId.trimmingCharacters(in: .whitespacesAndNewlines)
      } else if existing.signedIn,
                existing.instanceUrl == record.instanceUrl,
                existing.familyId == record.familyId {
        resolvedUserId = existing.userId
      } else {
        resolvedUserId = nil
      }
      try signInMarkerStorage.write(
        SignInMarker(
          signedIn: true,
          instanceUrl: record.instanceUrl,
          familyId: record.familyId,
          userId: resolvedUserId,
          updatedAt: Self.formatISO8601(clock())
        )
      )
    }
  }

  /// Updates the optional `user_id` field on an already-signed-in marker.
  /// Safe no-op when signed out so metadata updates never mark a device signed in.
  public func updateSignInMarkerUserId(_ userId: String?) throws {
    try lock.withLock {
      guard case .ok(let record) = credentialStorage.read() else {
        return
      }
      let existing = signInMarkerStorage.read()
      let trimmed = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
      let normalizedUserId = (trimmed?.isEmpty == false) ? trimmed : nil
      if existing.signedIn,
         existing.instanceUrl == record.instanceUrl,
         existing.familyId == record.familyId,
         existing.userId == normalizedUserId {
        return
      }
      try signInMarkerStorage.write(
        SignInMarker(
          signedIn: true,
          instanceUrl: record.instanceUrl,
          familyId: record.familyId,
          userId: normalizedUserId,
          updatedAt: Self.formatISO8601(clock())
        )
      )
    }
  }

  public func clearCredentials() throws {
    try lock.withLock {
      var firstError: Error?
      do {
        try credentialStorage.clear()
      } catch {
        firstError = error
      }
      do {
        try signInMarkerStorage.clear()
      } catch {
        if firstError == nil {
          firstError = error
        }
      }
      do {
        try sharedMetadataStorage.clearAll()
      } catch {
        if firstError == nil {
          firstError = error
        }
      }
      if let firstError {
        throw firstError
      }
    }
  }

  public func getSignInMarker() -> SignInMarker {
    (try? lock.withLock { signInMarkerStorage.read() }) ?? .signedOut
  }

  public func getSharedCapabilities() -> SharedCapabilitiesMetadata? {
    sharedMetadataStorage.readCapabilities()
  }

  public func setSharedCapabilities(_ metadata: SharedCapabilitiesMetadata) throws {
    try sharedMetadataStorage.writeCapabilities(metadata)
  }

  public func getSharedAppLock() -> SharedAppLockMetadata {
    sharedMetadataStorage.readAppLock()
  }

  public func setSharedAppLock(_ metadata: SharedAppLockMetadata) throws {
    try sharedMetadataStorage.writeAppLock(metadata)
  }

  public func getSharedDriveFolderSnapshot() -> SharedDriveFolderSnapshot? {
    sharedMetadataStorage.readDriveFolderSnapshot()
  }

  public func setSharedDriveFolderSnapshot(_ snapshot: SharedDriveFolderSnapshot) throws {
    try sharedMetadataStorage.writeDriveFolderSnapshot(snapshot)
  }

  public func clearSharedMetadata() throws {
    try sharedMetadataStorage.clearAll()
  }

  public func clearShareHandoff() throws {
    try sharedMetadataStorage.clearShareHandoff()
  }

  public func hasInstallMarker() -> Bool {
    installMarkerStorage.exists()
  }

  public func writeInstallMarker() throws {
    try installMarkerStorage.write()
  }

  public func refresh(options: RefreshOptions = RefreshOptions()) -> RefreshResult {
    backgroundActivityGuard.perform(reason: "com.tumbleweedlabs.outpost.auth-refresh") { cancelToken in
      if cancelToken.isCancelled {
        return .transientError(
          message: "Token refresh cancelled before acquiring lock due to app suspension",
          httpStatus: nil,
          errorCode: "background_expired"
        )
      }
      do {
        return try self.lock.withLock(timeout: options.lockTimeoutSeconds) {
          self.performLockedRefresh(options: options, cancelToken: cancelToken)
        }
      } catch AuthStoreError.lockTimedOut {
        return .transientError(
          message: "Another Outpost process is refreshing the sign-in; skipped this refresh.",
          httpStatus: nil,
          errorCode: "lock_timeout"
        )
      } catch {
        return .transientError(
          message: "Failed to acquire refresh lock: \(error.localizedDescription)",
          httpStatus: nil,
          errorCode: "lock_failed"
        )
      }
    }
  }

  private func performLockedRefresh(
    options: RefreshOptions,
    cancelToken: RefreshCancelToken
  ) -> RefreshResult {
    if cancelToken.isCancelled {
      return .transientError(
        message: "Token refresh cancelled due to app suspension",
        httpStatus: nil,
        errorCode: "background_expired"
      )
    }
    let readResult = credentialStorage.read()
    let record: AuthCredentialRecord
    switch readResult {
    case .empty:
      return .noCredentials
    case .temporarilyUnavailable(let code, let message):
      return .transientError(
        message: message,
        httpStatus: nil,
        errorCode: code
      )
    case .unreadable(let code, let message):
      return .terminalRejected(
        reason: .unreadableCredentials,
        errorCode: code,
        message: message
      )
    case .ok(let stored):
      record = stored
    }

    let now = clock()
    let trimmedPending = record.pendingAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines)
    let hasPendingAttempt = !(trimmedPending?.isEmpty ?? true)

    let tokenChangedSinceCallerFailed: Bool
    if let stale = options.staleAccessToken, !stale.isEmpty {
      tokenChangedSinceCallerFailed = record.accessToken != stale
    } else {
      tokenChangedSinceCallerFailed = false
    }

    let currentAccessValid =
      !record.accessToken.isEmpty &&
      Self.isTokenStillValid(
        accessExpiresAt: record.accessExpiresAt,
        now: now,
        leewaySeconds: options.leewaySeconds
      )

    if !hasPendingAttempt && currentAccessValid && (tokenChangedSinceCallerFailed || !options.force) {
      return .ok(
        accessToken: record.accessToken,
        accessExpiresAt: record.accessExpiresAt,
        familyId: record.familyId
      )
    }

    guard let tokenURL = Self.resolveTokenEndpointURL(instanceUrl: record.instanceUrl) else {
      return .transientError(
        message: "Stored instance URL is not a valid HTTPS origin",
        httpStatus: nil,
        errorCode: "invalid_instance_url"
      )
    }

    // Persist pending_attempt_id BEFORE sending the HTTP request so a kill or
    // lost response can be retried with the exact same attempt_id for up to 72h.
    let attemptId: String
    let activeRecord: AuthCredentialRecord
    if let existing = trimmedPending, !existing.isEmpty {
      attemptId = existing
      activeRecord = record
    } else {
      attemptId = generateAttemptId()
      activeRecord = record.withPendingAttemptId(attemptId)
      do {
        try credentialStorage.save(activeRecord)
      } catch {
        return .transientError(
          message: "Unable to persist pending_attempt_id before refresh: \(error.localizedDescription)",
          httpStatus: nil,
          errorCode: "keychain_write_failed"
        )
      }
    }

    onBeforeRefreshRequest?(activeRecord)

    var formFields: [(String, String)] = [
      ("grant_type", "refresh_token"),
      ("client_id", activeRecord.clientId),
      ("refresh_token", activeRecord.refreshToken),
      ("attempt_id", attemptId),
    ]
    if let deviceName = options.deviceName, !deviceName.isEmpty {
      formFields.append(("device_name", deviceName))
    }
    if let devicePlatform = options.devicePlatform, !devicePlatform.isEmpty {
      formFields.append(("device_platform", devicePlatform))
    }
    if let appVersion = options.appVersion, !appVersion.isEmpty {
      formFields.append(("app_version", appVersion))
    }

    let requestStartedAt = clock()
    let response: AuthHttpResponse
    do {
      response = try httpClient.postForm(
        url: tokenURL,
        headers: ["X-Outpost-Mobile-Protocol": String(options.protocolRevision)],
        formFields: formFields,
        cancelToken: cancelToken
      )
    } catch {
      return .transientError(
        message: error.localizedDescription,
        httpStatus: nil,
        errorCode: cancelToken.isCancelled ? "background_expired" : "network_error"
      )
    }

    let json = (try? JSONSerialization.jsonObject(with: response.body)) as? [String: Any]
    let errorField = (json?["error"] as? String) ?? (json?["code"] as? String)

    // 1. app_too_old: preserve credentials, pending_attempt_id, and sign-in marker untouched.
    if response.statusCode == 426 || errorField == "app_too_old" {
      let minRev: Int?
      if let intVal = json?["min_mobile_protocol_revision"] as? Int {
        minRev = intVal
      } else if let numVal = json?["min_mobile_protocol_revision"] as? NSNumber {
        minRev = numVal.intValue
      } else {
        minRev = nil
      }
      let serverVersion = json?["server_version"] as? String
      return .appTooOld(minMobileProtocolRevision: minRev, serverVersion: serverVersion)
    }

    // 2. Success: store new tokens and clear pending_attempt_id atomically.
    if (200...299).contains(response.statusCode) {
      let accessToken = (json?["access_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let refreshToken = (json?["refresh_token"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
      let expiresIn: Double?
      if let d = json?["expires_in"] as? Double, d.isFinite, d > 0 {
        expiresIn = d
      } else if let i = json?["expires_in"] as? Int, i > 0 {
        expiresIn = Double(i)
      } else if let n = json?["expires_in"] as? NSNumber, n.doubleValue.isFinite, n.doubleValue > 0 {
        expiresIn = n.doubleValue
      } else {
        expiresIn = nil
      }

      guard !accessToken.isEmpty, !refreshToken.isEmpty, let expiresIn else {
        return .transientError(
          message: "Malformed token response from Instance",
          httpStatus: response.statusCode,
          errorCode: "malformed_response"
        )
      }

      let returnedFamilyId = (json?["family_id"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
      let familyId = (returnedFamilyId?.isEmpty == false) ? returnedFamilyId! : activeRecord.familyId
      let accessExpiresAt = Self.formatISO8601(requestStartedAt.addingTimeInterval(expiresIn))

      let updatedRecord = AuthCredentialRecord(
        instanceUrl: activeRecord.instanceUrl,
        clientId: activeRecord.clientId,
        familyId: familyId,
        refreshToken: refreshToken,
        accessToken: accessToken,
        accessExpiresAt: accessExpiresAt,
        pendingAttemptId: nil
      )

      do {
        try credentialStorage.save(updatedRecord)
        let existingMarker = signInMarkerStorage.read()
        let preservedUserId =
          (existingMarker.signedIn &&
            existingMarker.instanceUrl == updatedRecord.instanceUrl &&
            existingMarker.familyId == familyId)
          ? existingMarker.userId
          : nil
        try? signInMarkerStorage.write(
          SignInMarker(
            signedIn: true,
            instanceUrl: updatedRecord.instanceUrl,
            familyId: familyId,
            userId: preservedUserId,
            updatedAt: Self.formatISO8601(clock())
          )
        )
      } catch {
        return .transientError(
          message: "Failed to persist refreshed tokens: \(error.localizedDescription)",
          httpStatus: response.statusCode,
          errorCode: "keychain_write_failed"
        )
      }

      return .ok(
        accessToken: accessToken,
        accessExpiresAt: accessExpiresAt,
        familyId: familyId
      )
    }

    // 3. Definitive OAuth rejection: clear stored credentials, sign-in marker, and shared metadata.
    if response.statusCode == 400, let errorField, Self.definitiveOAuthErrors.contains(errorField) {
      try? credentialStorage.clear()
      try? signInMarkerStorage.clear()
      try? sharedMetadataStorage.clearAll()
      let description = (json?["error_description"] as? String) ?? "Refresh token rejected (\(errorField))"
      return .terminalRejected(
        reason: .refreshRejected,
        errorCode: errorField,
        message: description
      )
    }

    // 4. Transient error: preserve credentials and pending_attempt_id.
    let description =
      (json?["error_description"] as? String) ??
      "Token refresh failed with HTTP \(response.statusCode)"
    return .transientError(
      message: description,
      httpStatus: response.statusCode,
      errorCode: errorField
    )
  }

  public static func resolveTokenEndpointURL(instanceUrl: String) -> URL? {
    let trimmed = instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)
    guard let components = URLComponents(string: trimmed),
          components.user == nil,
          components.password == nil,
          let scheme = components.scheme?.lowercased(),
          let host = components.host?.lowercased(),
          !host.isEmpty else {
      return nil
    }

    let allowedScheme: Bool
    if scheme == "https" {
      allowedScheme = true
    } else if scheme == "http" {
      allowedScheme = host == "localhost" || host.hasSuffix(".localhost") || host == "127.0.0.1" || host == "::1"
    } else {
      allowedScheme = false
    }
    guard allowedScheme else { return nil }

    var normalized = components
    normalized.query = nil
    normalized.fragment = nil
    let basePath = normalized.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    normalized.path = basePath.isEmpty ? "/api/v1/oauth/token" : "/\(basePath)/api/v1/oauth/token"
    return normalized.url
  }

  public static func parseISO8601(_ value: String) -> Date? {
    let fractional = ISO8601DateFormatter()
    fractional.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    if let date = fractional.date(from: value) {
      return date
    }
    let whole = ISO8601DateFormatter()
    whole.formatOptions = [.withInternetDateTime]
    return whole.date(from: value)
  }

  public static func formatISO8601(_ date: Date) -> String {
    let formatter = ISO8601DateFormatter()
    formatter.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    return formatter.string(from: date)
  }

  private static func isTokenStillValid(
    accessExpiresAt: String,
    now: Date,
    leewaySeconds: TimeInterval
  ) -> Bool {
    guard let expiresAt = parseISO8601(accessExpiresAt) else {
      return false
    }
    return expiresAt.timeIntervalSince(now) > leewaySeconds
  }
}

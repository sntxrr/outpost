import Foundation

public struct AuthCredentialRecord: Codable, Equatable, Sendable {
  public let instanceUrl: String
  public let clientId: String
  public let familyId: String
  public let refreshToken: String
  public let accessToken: String
  public let accessExpiresAt: String
  public let pendingAttemptId: String?

  public enum CodingKeys: String, CodingKey {
    case instanceUrl = "instance_url"
    case clientId = "client_id"
    case familyId = "family_id"
    case refreshToken = "refresh_token"
    case accessToken = "access_token"
    case accessExpiresAt = "access_expires_at"
    case pendingAttemptId = "pending_attempt_id"
  }

  public init(
    instanceUrl: String,
    clientId: String,
    familyId: String,
    refreshToken: String,
    accessToken: String,
    accessExpiresAt: String,
    pendingAttemptId: String? = nil
  ) {
    self.instanceUrl = instanceUrl
    self.clientId = clientId
    self.familyId = familyId
    self.refreshToken = refreshToken
    self.accessToken = accessToken
    self.accessExpiresAt = accessExpiresAt
    self.pendingAttemptId = pendingAttemptId
  }

  public var isValid: Bool {
    !instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
      !clientId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
      !familyId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
      !refreshToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
      !accessToken.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
      !accessExpiresAt.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
  }

  public func withPendingAttemptId(_ attemptId: String?) -> AuthCredentialRecord {
    AuthCredentialRecord(
      instanceUrl: instanceUrl,
      clientId: clientId,
      familyId: familyId,
      refreshToken: refreshToken,
      accessToken: accessToken,
      accessExpiresAt: accessExpiresAt,
      pendingAttemptId: attemptId
    )
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "instance_url": instanceUrl,
      "client_id": clientId,
      "family_id": familyId,
      "refresh_token": refreshToken,
      "access_token": accessToken,
      "access_expires_at": accessExpiresAt,
    ]
    if let pendingAttemptId {
      dict["pending_attempt_id"] = pendingAttemptId
    } else {
      dict["pending_attempt_id"] = NSNull()
    }
    return dict
  }

  public static func fromDictionary(_ dict: [String: Any]) -> AuthCredentialRecord? {
    guard
      let instanceUrl = (dict["instance_url"] as? String) ?? (dict["instanceUrl"] as? String),
      let clientId = (dict["client_id"] as? String) ?? (dict["clientId"] as? String),
      let familyId = (dict["family_id"] as? String) ?? (dict["familyId"] as? String),
      let refreshToken = (dict["refresh_token"] as? String) ?? (dict["refreshToken"] as? String),
      let accessToken = (dict["access_token"] as? String) ?? (dict["accessToken"] as? String),
      let accessExpiresAt = (dict["access_expires_at"] as? String) ?? (dict["accessExpiresAt"] as? String)
    else {
      return nil
    }

    let rawPending = dict["pending_attempt_id"] ?? dict["pendingAttemptId"]
    let pendingAttemptId: String?
    if let str = rawPending as? String, !str.isEmpty {
      pendingAttemptId = str
    } else {
      pendingAttemptId = nil
    }

    let record = AuthCredentialRecord(
      instanceUrl: instanceUrl,
      clientId: clientId,
      familyId: familyId,
      refreshToken: refreshToken,
      accessToken: accessToken,
      accessExpiresAt: accessExpiresAt,
      pendingAttemptId: pendingAttemptId
    )
    return record.isValid ? record : nil
  }
}

public enum CredentialReadResult: Equatable, Sendable {
  case empty
  case ok(AuthCredentialRecord)
  case temporarilyUnavailable(code: String, message: String)
  case unreadable(code: String, message: String)

  public func toDictionary() -> [String: Any] {
    switch self {
    case .empty:
      return ["status": "empty"]
    case .ok(let record):
      return [
        "status": "ok",
        "record": record.toDictionary(),
      ]
    case .temporarilyUnavailable(let code, let message):
      return [
        "status": "temporarily_unavailable",
        "code": code,
        "message": message,
      ]
    case .unreadable(let code, let message):
      return [
        "status": "unreadable",
        "code": code,
        "message": message,
      ]
    }
  }
}

public struct SignInMarker: Codable, Equatable, Sendable {
  public let signedIn: Bool
  public let instanceUrl: String?
  public let familyId: String?
  public let userId: String?
  public let updatedAt: String?

  public enum CodingKeys: String, CodingKey {
    case signedIn
    case instanceUrl
    case familyId
    case userId = "user_id"
    case updatedAt
  }

  private enum LegacyCodingKeys: String, CodingKey {
    case userId
  }

  public init(
    signedIn: Bool,
    instanceUrl: String? = nil,
    familyId: String? = nil,
    userId: String? = nil,
    updatedAt: String? = nil
  ) {
    self.signedIn = signedIn
    self.instanceUrl = instanceUrl
    self.familyId = familyId
    let trimmedUserId = userId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.userId = (trimmedUserId?.isEmpty == false) ? trimmedUserId : nil
    self.updatedAt = updatedAt
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.signedIn = try container.decode(Bool.self, forKey: .signedIn)
    self.instanceUrl = try container.decodeIfPresent(String.self, forKey: .instanceUrl)
    self.familyId = try container.decodeIfPresent(String.self, forKey: .familyId)
    let snakeUserId = try container.decodeIfPresent(String.self, forKey: .userId)
    let legacyContainer = try decoder.container(keyedBy: LegacyCodingKeys.self)
    let camelUserId = try legacyContainer.decodeIfPresent(String.self, forKey: .userId)
    let rawUserId = snakeUserId ?? camelUserId
    let trimmedUserId = rawUserId?.trimmingCharacters(in: .whitespacesAndNewlines)
    self.userId = (trimmedUserId?.isEmpty == false) ? trimmedUserId : nil
    self.updatedAt = try container.decodeIfPresent(String.self, forKey: .updatedAt)
  }

  public func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(signedIn, forKey: .signedIn)
    try container.encodeIfPresent(instanceUrl, forKey: .instanceUrl)
    try container.encodeIfPresent(familyId, forKey: .familyId)
    try container.encodeIfPresent(userId, forKey: .userId)
    try container.encodeIfPresent(updatedAt, forKey: .updatedAt)
  }

  public static let signedOut = SignInMarker(signedIn: false)

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = ["signedIn": signedIn]
    if let instanceUrl {
      dict["instanceUrl"] = instanceUrl
    }
    if let familyId {
      dict["familyId"] = familyId
    }
    if let userId {
      dict["userId"] = userId
    }
    if let updatedAt {
      dict["updatedAt"] = updatedAt
    }
    return dict
  }
}

public struct RefreshOptions: Equatable, Sendable {
  public let force: Bool
  public let staleAccessToken: String?
  public let leewaySeconds: TimeInterval
  public let protocolRevision: Int
  public let deviceName: String?
  public let devicePlatform: String?
  public let appVersion: String?
  /// Gives up on the App Group lock after this many seconds (`nil` waits). Background
  /// refreshes use 3 s so they never queue behind the foreground app.
  public let lockTimeoutSeconds: TimeInterval?

  public static let defaultLeewaySeconds: TimeInterval = 60
  public static let defaultProtocolRevision: Int = 1

  public init(
    force: Bool = false,
    staleAccessToken: String? = nil,
    leewaySeconds: TimeInterval = RefreshOptions.defaultLeewaySeconds,
    protocolRevision: Int = RefreshOptions.defaultProtocolRevision,
    deviceName: String? = nil,
    devicePlatform: String? = nil,
    appVersion: String? = nil,
    lockTimeoutSeconds: TimeInterval? = nil
  ) {
    self.force = force
    self.staleAccessToken = staleAccessToken
    self.leewaySeconds = leewaySeconds
    self.protocolRevision = protocolRevision
    self.deviceName = deviceName
    self.devicePlatform = devicePlatform
    self.appVersion = appVersion
    self.lockTimeoutSeconds = lockTimeoutSeconds
  }

  public static func fromDictionary(_ dict: [String: Any]?) -> RefreshOptions {
    guard let dict else { return RefreshOptions() }
    let force = (dict["force"] as? Bool) ?? false
    let staleAccessToken = dict["staleAccessToken"] as? String
    let leewaySeconds: TimeInterval
    if let num = dict["leewaySeconds"] as? Double {
      leewaySeconds = num
    } else if let num = dict["leewaySeconds"] as? Int {
      leewaySeconds = TimeInterval(num)
    } else {
      leewaySeconds = defaultLeewaySeconds
    }
    let protocolRevision = (dict["protocolRevision"] as? Int) ?? defaultProtocolRevision
    let deviceName = dict["deviceName"] as? String
    let devicePlatform = dict["devicePlatform"] as? String
    let appVersion = dict["appVersion"] as? String
    var lockTimeoutSeconds: TimeInterval?
    if let ms = dict["lockTimeoutMs"] as? Double, ms.isFinite, ms >= 0 {
      lockTimeoutSeconds = ms / 1000
    } else if let ms = dict["lockTimeoutMs"] as? Int, ms >= 0 {
      lockTimeoutSeconds = TimeInterval(ms) / 1000
    }
    return RefreshOptions(
      force: force,
      staleAccessToken: staleAccessToken,
      leewaySeconds: leewaySeconds,
      protocolRevision: protocolRevision,
      deviceName: deviceName,
      devicePlatform: devicePlatform,
      appVersion: appVersion,
      lockTimeoutSeconds: lockTimeoutSeconds
    )
  }
}

public enum TerminalRejectionReason: String, Equatable, Sendable {
  case refreshRejected = "refresh_rejected"
  case unreadableCredentials = "unreadable_credentials"
}

public enum RefreshResult: Equatable, Sendable {
  case ok(accessToken: String, accessExpiresAt: String, familyId: String)
  case noCredentials
  case transientError(message: String, httpStatus: Int?, errorCode: String?)
  case appTooOld(minMobileProtocolRevision: Int?, serverVersion: String?)
  case terminalRejected(reason: TerminalRejectionReason, errorCode: String?, message: String?)

  public func toDictionary() -> [String: Any] {
    switch self {
    case .ok(let accessToken, let accessExpiresAt, let familyId):
      return [
        "status": "ok",
        "accessToken": accessToken,
        "accessExpiresAt": accessExpiresAt,
        "familyId": familyId,
      ]
    case .noCredentials:
      return ["status": "no_credentials"]
    case .transientError(let message, let httpStatus, let errorCode):
      var dict: [String: Any] = [
        "status": "transient_error",
        "message": message,
      ]
      if let httpStatus {
        dict["httpStatus"] = httpStatus
      }
      if let errorCode {
        dict["errorCode"] = errorCode
      }
      return dict
    case .appTooOld(let minRevision, let serverVersion):
      var dict: [String: Any] = ["status": "app_too_old"]
      if let minRevision {
        dict["minMobileProtocolRevision"] = minRevision
      }
      if let serverVersion {
        dict["serverVersion"] = serverVersion
      }
      return dict
    case .terminalRejected(let reason, let errorCode, let message):
      var dict: [String: Any] = [
        "status": "terminal_rejected",
        "reason": reason.rawValue,
      ]
      if let errorCode {
        dict["errorCode"] = errorCode
      }
      if let message {
        dict["message"] = message
      }
      return dict
    }
  }
}

public enum AuthStoreError: Error, LocalizedError {
  case invalidRecord
  case lockFailed(String)
  /// Another process held the App Group lock past the caller's timeout.
  case lockTimedOut
  case keychainWriteFailed(OSStatus)
  case keychainDeleteFailed(OSStatus)
  case markerWriteFailed(String)

  public var errorDescription: String? {
    switch self {
    case .invalidRecord:
      return "Auth credential record is missing required fields."
    case .lockFailed(let detail):
      return "Unable to acquire auth store lock: \(detail)"
    case .lockTimedOut:
      return "Another Outpost process is using the sign-in; gave up waiting."
    case .keychainWriteFailed(let status):
      return "Failed to persist credentials to Keychain (OSStatus \(status))."
    case .keychainDeleteFailed(let status):
      return "Failed to delete credentials from Keychain (OSStatus \(status))."
    case .markerWriteFailed(let detail):
      return "Failed to write auth store marker: \(detail)"
    }
  }
}

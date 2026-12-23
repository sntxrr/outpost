import Foundation

public enum PushPlatform: String, Codable, Equatable, Sendable {
  case ios
  case android
}

public enum ApnsEnvironment: String, Codable, Equatable, Sendable {
  case development
  case production
}

public enum PushEventType: String, Codable, Equatable, Sendable {
  case mail
  case mailFollowUp = "mail_followup"
  case calendarReminder = "calendar_reminder"
  case taskReminder = "task_reminder"

  public var fallbackTitle: String {
    switch self {
    case .mail:
      return "New mail"
    case .mailFollowUp:
      return "Follow-up reminder"
    case .calendarReminder:
      return "Calendar reminder"
    case .taskReminder:
      return "Task reminder"
    }
  }

  public static func fallbackTitle(for rawEventType: String?) -> String {
    guard let raw = rawEventType?.trimmingCharacters(in: .whitespacesAndNewlines),
          let parsed = PushEventType(rawValue: raw) else {
      return PushEventType.mail.fallbackTitle
    }
    return parsed.fallbackTitle
  }
}

public enum PushFallbackBody {
  public static let signInRequired = "Sign in to view."
  public static let openOutpost = "Open Outpost to view."
}

public enum PushReferenceValidator {
  /// Validates `prf_<24..43 unpadded base64url chars>` matching `internal/pushrelay/wire/ids.go`.
  public static func isValidReference(_ raw: String) -> Bool {
    guard raw.hasPrefix("prf_") else { return false }
    let suffix = String(raw.dropFirst(4))
    guard suffix.count >= 24 && suffix.count <= 43 else { return false }
    guard isRawBase64URL(suffix) else { return false }
    return decodeRawBase64URLStrict(suffix) != nil
  }

  /// Validates `op_<24 unpadded base64url chars>` matching `internal/pushrelay/wire/ids.go`.
  public static func isValidCollapseID(_ raw: String) -> Bool {
    guard raw.hasPrefix("op_") else { return false }
    let suffix = String(raw.dropFirst(3))
    guard suffix.count == 24 else { return false }
    guard isRawBase64URL(suffix) else { return false }
    return decodeRawBase64URLStrict(suffix) != nil
  }

  /// Validates a 64-character lowercase hexadecimal SHA-256 digest.
  public static func isValidSHA256Hex(_ raw: String) -> Bool {
    guard raw.count == 64 else { return false }
    for scalar in raw.unicodeScalars {
      let v = scalar.value
      let isDigit = v >= 48 && v <= 57
      let isLowerHex = v >= 97 && v <= 102
      if !isDigit && !isLowerHex {
        return false
      }
    }
    return true
  }

  public static func isRawBase64URL(_ value: String) -> Bool {
    for scalar in value.unicodeScalars {
      let v = scalar.value
      let ok = (v >= 65 && v <= 90) || (v >= 97 && v <= 122) || (v >= 48 && v <= 57) || v == 45 || v == 95
      if !ok {
        return false
      }
    }
    return true
  }

  private static func decodeRawBase64URLStrict(_ raw: String) -> Data? {
    let mod = raw.count % 4
    if mod == 1 { return nil }
    var std = raw
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    if mod == 2 {
      std.append("==")
    } else if mod == 3 {
      std.append("=")
    }
    guard let decoded = Data(base64Encoded: std) else { return nil }
    // Strict canonical check: re-encoding must match input verbatim (rejects non-zero trailing bits).
    let reencoded = decoded.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
    return reencoded == raw ? decoded : nil
  }
}

public struct PendingChallengeContext: Codable, Equatable, Sendable {
  public let deviceId: String
  public let instanceIdHash: String
  public let deviceToken: String

  public init(deviceId: String, instanceIdHash: String, deviceToken: String) {
    self.deviceId = deviceId.trimmingCharacters(in: .whitespacesAndNewlines)
    self.instanceIdHash = instanceIdHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    self.deviceToken = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  public var isValid: Bool {
    !deviceId.isEmpty && !deviceToken.isEmpty && PushReferenceValidator.isValidSHA256Hex(instanceIdHash)
  }

  public static func fromDictionary(_ dict: [String: Any]) -> PendingChallengeContext? {
    guard
      let deviceId = (dict["deviceId"] as? String) ?? (dict["device_id"] as? String),
      let instanceIdHash = (dict["instanceIdHash"] as? String) ?? (dict["instance_id_hash"] as? String),
      let deviceToken = (dict["deviceToken"] as? String) ?? (dict["device_token"] as? String)
    else {
      return nil
    }
    let ctx = PendingChallengeContext(
      deviceId: deviceId,
      instanceIdHash: instanceIdHash,
      deviceToken: deviceToken
    )
    return ctx.isValid ? ctx : nil
  }
}

public struct PushTokenInfo: Equatable, Sendable {
  public let platform: PushPlatform
  public let token: String
  public let apnsEnvironment: ApnsEnvironment?

  public init(platform: PushPlatform = .ios, token: String, apnsEnvironment: ApnsEnvironment?) {
    self.platform = platform
    self.token = token
    self.apnsEnvironment = apnsEnvironment
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "platform": platform.rawValue,
      "token": token,
    ]
    if let apnsEnvironment {
      dict["apnsEnvironment"] = apnsEnvironment.rawValue
    } else {
      dict["apnsEnvironment"] = NSNull()
    }
    return dict
  }
}

public enum PushTokenUnavailableReason: String, Equatable, Sendable {
  case apnsEnvironmentUnsupported = "apns_environment_unsupported"
  case apnsRegistrationFailed = "apns_registration_failed"
  case apnsTokenPending = "apns_token_pending"
}

public struct PushTokenFailure: Equatable, Sendable {
  public let reason: PushTokenUnavailableReason
  public let permanent: Bool
  public let message: String

  public init(
    reason: PushTokenUnavailableReason,
    permanent: Bool,
    message: String
  ) {
    self.reason = reason
    self.permanent = permanent
    self.message = message
  }

  public func toDictionary() -> [String: Any] {
    [
      "status": "unavailable",
      "reason": reason.rawValue,
      "permanent": permanent,
      "message": message,
    ]
  }
}

public enum PushTokenStatus: Equatable, Sendable {
  case ok(PushTokenInfo)
  case unavailable(PushTokenFailure)

  public func toDictionary() -> [String: Any] {
    switch self {
    case .ok(let info):
      var dict = info.toDictionary()
      dict["status"] = "ok"
      return dict
    case .unavailable(let failure):
      return failure.toDictionary()
    }
  }
}

public enum PushAPNsErrorClassifier {
  /// Distinguishes permanent APNs environment limits (iOS Simulator code 3010 or
  /// missing `aps-environment` entitlement code 3000) from transient APNs
  /// registration failures (offline, network timeout, unreachable APNs).
  public static func classify(_ error: Error) -> PushTokenFailure {
    let nsError = error as NSError
    let rawMessage = nsError.localizedDescription.trimmingCharacters(in: .whitespacesAndNewlines)
    let message = rawMessage.isEmpty ? "APNs remote notification registration failed." : rawMessage
    let lowered = message.lowercased()

    let isPermanentCode =
      nsError.domain == NSCocoaErrorDomain && (nsError.code == 3000 || nsError.code == 3010)
    let isPermanentDescription =
      lowered.contains("not supported in the simulator") ||
      lowered.contains("aps-environment") ||
      lowered.contains("entitlement")

    if isPermanentCode || isPermanentDescription {
      return PushTokenFailure(
        reason: .apnsEnvironmentUnsupported,
        permanent: true,
        message: message
      )
    }

    return PushTokenFailure(
      reason: .apnsRegistrationFailed,
      permanent: false,
      message: message
    )
  }
}

public struct PushNotificationDetail: Decodable, Equatable, Sendable {
  public let type: String
  public let eventType: String?
  public let id: String
  public let reference: String?
  public let collapseId: String?
  public let targetKind: String?
  public let targetId: String?
  public let occurrence: String?
  public let title: String
  public let body: String
  public let url: String
  public let tag: String
  public let userId: String?
  public let resolved: Bool

  public enum CodingKeys: String, CodingKey {
    case type
    case eventType = "event_type"
    case id
    case reference
    case collapseId = "collapse_id"
    case targetKind = "target_kind"
    case targetId = "target_id"
    case occurrence
    case title
    case body
    case url
    case tag
    case userId = "user_id"
    case resolved
  }

  public init(
    type: String,
    eventType: String? = nil,
    id: String,
    reference: String? = nil,
    collapseId: String? = nil,
    targetKind: String? = nil,
    targetId: String? = nil,
    occurrence: String? = nil,
    title: String,
    body: String,
    url: String,
    tag: String,
    userId: String? = nil,
    resolved: Bool = false
  ) {
    self.type = type
    self.eventType = eventType
    self.id = id
    self.reference = reference
    self.collapseId = collapseId
    self.targetKind = targetKind
    self.targetId = targetId
    self.occurrence = occurrence
    self.title = title
    self.body = body
    self.url = url
    self.tag = tag
    self.userId = userId
    self.resolved = resolved
  }

  public init(from decoder: Decoder) throws {
    let container = try decoder.container(keyedBy: CodingKeys.self)
    self.type = try container.decodeIfPresent(String.self, forKey: .type) ?? ""
    self.eventType = try container.decodeIfPresent(String.self, forKey: .eventType)
    self.id = try container.decodeIfPresent(String.self, forKey: .id) ?? ""
    self.reference = try container.decodeIfPresent(String.self, forKey: .reference)
    self.collapseId = try container.decodeIfPresent(String.self, forKey: .collapseId)
    self.targetKind = try container.decodeIfPresent(String.self, forKey: .targetKind)
    self.targetId = try container.decodeIfPresent(String.self, forKey: .targetId)
    self.occurrence = try container.decodeIfPresent(String.self, forKey: .occurrence)
    self.title = try container.decodeIfPresent(String.self, forKey: .title) ?? ""
    self.body = try container.decodeIfPresent(String.self, forKey: .body) ?? ""
    self.url = try container.decodeIfPresent(String.self, forKey: .url) ?? ""
    self.tag = try container.decodeIfPresent(String.self, forKey: .tag) ?? ""
    self.userId = try container.decodeIfPresent(String.self, forKey: .userId)
    self.resolved = try container.decodeIfPresent(Bool.self, forKey: .resolved) ?? false
  }

  public var effectiveEventType: String {
    if let eventType, !eventType.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
      return eventType.trimmingCharacters(in: .whitespacesAndNewlines)
    }
    return type.trimmingCharacters(in: .whitespacesAndNewlines)
  }
}

public struct PushNotificationStatusEntry: Decodable, Equatable, Sendable {
  public let resolved: Bool

  public init(resolved: Bool) {
    self.resolved = resolved
  }
}

public struct PushNotificationStatusResponse: Decodable, Equatable, Sendable {
  public let statuses: [String: PushNotificationStatusEntry]
  public let badge: Int?

  public init(statuses: [String: PushNotificationStatusEntry], badge: Int? = nil) {
    self.statuses = statuses
    self.badge = badge
  }
}

public enum SweepDeliveredStatus: String, Equatable, Sendable {
  case ok
  case unavailable
  case unauthenticated
  case error
}

public struct SweepDeliveredResult: Equatable, Sendable {
  public let status: SweepDeliveredStatus
  public let checkedCount: Int
  public let removedCount: Int
  public let badge: Int?
  public let message: String?

  public init(
    status: SweepDeliveredStatus,
    checkedCount: Int = 0,
    removedCount: Int = 0,
    badge: Int? = nil,
    message: String? = nil
  ) {
    self.status = status
    self.checkedCount = checkedCount
    self.removedCount = removedCount
    self.badge = badge
    self.message = message
  }

  public func toDictionary() -> [String: Any] {
    var dict: [String: Any] = [
      "status": status.rawValue,
      "checkedCount": checkedCount,
      "removedCount": removedCount,
    ]
    if let badge {
      dict["badge"] = badge
    } else {
      dict["badge"] = NSNull()
    }
    if let message {
      dict["message"] = message
    }
    return dict
  }
}

public enum PushLaunchMode: String, Equatable, Sendable {
  case coldLaunch = "cold_launch"
  case warmTap = "warm_tap"
}

public enum PushTargetKindNormalizer {
  /// Maps server `target_kind` (`mail_message`, `mail_thread`, `mail_followup`,
  /// `calendar_event`, `task`) into the JS `PushTargetKind` union expected by
  /// `mobile/modules/outpost-push/src/index.ts` (`mail`, `mail_followup`,
  /// `calendar`, `task`).
  public static func normalizeForBridge(_ raw: String?) -> String? {
    guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
      return nil
    }
    switch trimmed {
    case "mail", "mail_message", "mail_thread":
      return "mail"
    case "mail_followup":
      return "mail_followup"
    case "calendar", "calendar_event":
      return "calendar"
    case "task":
      return "task"
    default:
      return nil
    }
  }
}

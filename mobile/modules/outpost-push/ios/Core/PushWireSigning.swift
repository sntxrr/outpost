import CryptoKit
import Foundation
import Security

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public enum PushWireSigning {
  public static let registerSigningDomain = "outpost-push-register-v1"
  public static let challengeSigningDomain = "outpost-push-challenge-v1"
  public static let algorithmES256 = "ES256"

  /// Lowercase 64-character hex SHA-256 digest matching `wire.SHA256Hex` in Go.
  public static func sha256Hex(_ input: String) -> String {
    let digest = SHA256.hash(data: Data(input.utf8))
    return digest.map { String(format: "%02x", $0) }.joined()
  }

  /// Canonical domain-separated bytes signed on device registration, matching
  /// `wire.DeviceRegisterSigningPayload` in `internal/pushrelay/wire/signing.go`:
  /// `"outpost-push-register-v1\n" + platform + "\n" + SHA256_HEX(deviceToken) + "\n" + appId + "\n" + keyCounter`
  public static func deviceRegisterSigningPayload(
    platform: String,
    deviceToken: String,
    appId: String,
    keyCounter: UInt64
  ) -> Data {
    let tokenHash = sha256Hex(deviceToken)
    let canonical = "\(registerSigningDomain)\n\(platform)\n\(tokenHash)\n\(appId)\n\(keyCounter)"
    return Data(canonical.utf8)
  }

  /// Canonical domain-separated bytes signed when answering an Instance-bound
  /// ownership challenge, matching `wire.DeviceChallengeSigningPayload`:
  /// `"outpost-push-challenge-v1\n" + challengeNonce + "\n" + SHA256_HEX(deviceToken) + "\n" + instanceIdHash`
  public static func deviceChallengeSigningPayload(
    challengeNonce: String,
    deviceToken: String,
    instanceIdHash: String
  ) -> Data {
    let tokenHash = sha256Hex(deviceToken)
    let normalizedInstanceHash = instanceIdHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let canonical = "\(challengeSigningDomain)\n\(challengeNonce)\n\(tokenHash)\n\(normalizedInstanceHash)"
    return Data(canonical.utf8)
  }

  /// Encodes raw bytes as unpadded RFC 4648 base64url (matching Go `base64.RawURLEncoding`).
  public static func encodeBase64URL(_ data: Data) -> String {
    data.base64EncodedString()
      .replacingOccurrences(of: "+", with: "-")
      .replacingOccurrences(of: "/", with: "_")
      .replacingOccurrences(of: "=", with: "")
  }

  /// Decodes unpadded base64url bytes.
  public static func decodeBase64URL(_ encoded: String) -> Data? {
    guard !encoded.isEmpty, PushReferenceValidator.isRawBase64URL(encoded) else { return nil }
    let mod = encoded.count % 4
    if mod == 1 { return nil }
    var standard = encoded
      .replacingOccurrences(of: "-", with: "+")
      .replacingOccurrences(of: "_", with: "/")
    if mod == 2 {
      standard.append("==")
    } else if mod == 3 {
      standard.append("=")
    }
    return Data(base64Encoded: standard)
  }
}

public struct SignPushRegistrationResult: Equatable, Sendable {
  public let devicePublicKeyAlg: String
  public let devicePublicKey: String
  public let keyCounter: UInt64
  public let deviceSignature: String

  public init(
    devicePublicKeyAlg: String = PushWireSigning.algorithmES256,
    devicePublicKey: String,
    keyCounter: UInt64,
    deviceSignature: String
  ) {
    self.devicePublicKeyAlg = devicePublicKeyAlg
    self.devicePublicKey = devicePublicKey
    self.keyCounter = keyCounter
    self.deviceSignature = deviceSignature
  }

  public func toDictionary() -> [String: Any] {
    [
      "devicePublicKeyAlg": devicePublicKeyAlg,
      "devicePublicKey": devicePublicKey,
      "keyCounter": Int(clamping: keyCounter),
      "deviceSignature": deviceSignature,
    ]
  }
}

public struct SignPushChallengeResult: Equatable, Sendable {
  public let devicePublicKeyAlg: String
  public let devicePublicKey: String
  public let deviceSignature: String

  public init(
    devicePublicKeyAlg: String = PushWireSigning.algorithmES256,
    devicePublicKey: String,
    deviceSignature: String
  ) {
    self.devicePublicKeyAlg = devicePublicKeyAlg
    self.devicePublicKey = devicePublicKey
    self.deviceSignature = deviceSignature
  }

  public func toDictionary() -> [String: Any] {
    [
      "devicePublicKeyAlg": devicePublicKeyAlg,
      "devicePublicKey": devicePublicKey,
      "deviceSignature": deviceSignature,
    ]
  }
}

public enum PushDeviceKeyError: Error, LocalizedError, Equatable {
  case invalidArgument(String)
  case counterOverflow
  case keychainReadFailed(OSStatus)
  case keychainWriteFailed(OSStatus)
  case keychainDeleteFailed(OSStatus)
  case corruptedKeyRecord
  case signingFailed(String)

  public var errorDescription: String? {
    switch self {
    case .invalidArgument(let message):
      return message
    case .counterOverflow:
      return "Device push key counter reached Int64.max; wipe the device push key to rotate."
    case .keychainReadFailed(let status):
      return "Failed to read device push key from Keychain (OSStatus \(status))."
    case .keychainWriteFailed(let status):
      return "Failed to persist device push key to Keychain (OSStatus \(status))."
    case .keychainDeleteFailed(let status):
      return "Failed to delete device push key from Keychain (OSStatus \(status))."
    case .corruptedKeyRecord:
      return "Stored device push key record could not be decoded."
    case .signingFailed(let detail):
      return "Failed to sign push payload with ECDSA P-256 key: \(detail)"
    }
  }
}

/// Persists an ECDSA P-256 device push keypair and strictly monotonic `UInt64`
/// registration counter in the iOS Keychain using
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` and `kSecAttrSynchronizable = false`.
///
/// Uses Apple Secure Enclave when available on device (with
/// `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` access control so silent
/// background challenges can sign while locked), falling back cleanly to a
/// Keychain-stored software `P256.Signing.PrivateKey` on Simulators and macOS.
public final class PushDeviceKeyStore: @unchecked Sendable {
  public static let defaultService = "com.tumbleweedlabs.outpost.push-device-key"
  public static let defaultAccount = "primary-es256-key"

  private struct StoredKeyRecord: Codable {
    enum Kind: String, Codable {
      case secureEnclave = "secure_enclave"
      case software = "software"
    }

    let kind: Kind
    let keyData: Data
    var keyCounter: UInt64
  }

  public let service: String
  public let account: String
  public let accessGroup: String?
  private let ops: KeychainOperations
  private let preferSecureEnclave: Bool
  private let lock = NSLock()

  public init(
    service: String = PushDeviceKeyStore.defaultService,
    account: String = PushDeviceKeyStore.defaultAccount,
    accessGroup: String? = nil,
    operations: KeychainOperations = SystemKeychainOperations(),
    preferSecureEnclave: Bool = true
  ) {
    self.service = service
    self.account = account
    self.accessGroup = resolveKeychainAccessGroup(accessGroup)
    self.ops = operations
    self.preferSecureEnclave = preferSecureEnclave
  }

  public func signRegistration(
    platform: PushPlatform,
    deviceToken: String,
    appId: String
  ) throws -> SignPushRegistrationResult {
    let trimmedToken = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedAppId = appId.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmedToken.isEmpty else {
      throw PushDeviceKeyError.invalidArgument("deviceToken must be non-empty")
    }
    guard !trimmedAppId.isEmpty else {
      throw PushDeviceKeyError.invalidArgument("appId must be non-empty")
    }

    lock.lock()
    defer { lock.unlock() }

    var record = try loadOrCreateKeyRecord()
    guard record.keyCounter < UInt64(Int64.max) else {
      throw PushDeviceKeyError.counterOverflow
    }
    let nextCounter = record.keyCounter + 1
    record.keyCounter = nextCounter

    let payload = PushWireSigning.deviceRegisterSigningPayload(
      platform: platform.rawValue,
      deviceToken: trimmedToken,
      appId: trimmedAppId,
      keyCounter: nextCounter
    )
    let (pubKeyB64, sigB64) = try signPayload(payload, with: record)

    // Persist incremented monotonic counter before returning the signature so
    // a subsequent call can never reuse a counter value.
    try saveKeyRecord(record)

    return SignPushRegistrationResult(
      devicePublicKeyAlg: PushWireSigning.algorithmES256,
      devicePublicKey: pubKeyB64,
      keyCounter: nextCounter,
      deviceSignature: sigB64
    )
  }

  public func signChallenge(
    challengeNonce: String,
    deviceToken: String,
    instanceIdHash: String
  ) throws -> SignPushChallengeResult {
    let trimmedNonce = challengeNonce.trimmingCharacters(in: .whitespacesAndNewlines)
    let trimmedToken = deviceToken.trimmingCharacters(in: .whitespacesAndNewlines)
    let normalizedInstanceHash = instanceIdHash.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()

    guard !trimmedNonce.isEmpty else {
      throw PushDeviceKeyError.invalidArgument("challengeNonce must be non-empty")
    }
    guard !trimmedToken.isEmpty else {
      throw PushDeviceKeyError.invalidArgument("deviceToken must be non-empty")
    }
    guard PushReferenceValidator.isValidSHA256Hex(normalizedInstanceHash) else {
      throw PushDeviceKeyError.invalidArgument("instanceIdHash must be a 64-char hex SHA-256 digest")
    }

    lock.lock()
    defer { lock.unlock() }

    let record = try loadOrCreateKeyRecord()
    let payload = PushWireSigning.deviceChallengeSigningPayload(
      challengeNonce: trimmedNonce,
      deviceToken: trimmedToken,
      instanceIdHash: normalizedInstanceHash
    )
    let (pubKeyB64, sigB64) = try signPayload(payload, with: record)

    return SignPushChallengeResult(
      devicePublicKeyAlg: PushWireSigning.algorithmES256,
      devicePublicKey: pubKeyB64,
      deviceSignature: sigB64
    )
  }

  public func wipe() throws {
    lock.lock()
    defer { lock.unlock() }

    let status = ops.delete(baseQuery())
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw PushDeviceKeyError.keychainDeleteFailed(status)
    }
  }

  private func baseQuery() -> [String: Any] {
    var query: [String: Any] = [
      kSecClass as String: kSecClassGenericPassword,
      kSecAttrService as String: service,
      kSecAttrAccount as String: account,
      kSecAttrSynchronizable as String: kCFBooleanFalse as Any,
    ]
    if let accessGroup {
      query[kSecAttrAccessGroup as String] = accessGroup
    }
    return query
  }

  private func loadOrCreateKeyRecord() throws -> StoredKeyRecord {
    var query = baseQuery()
    query[kSecReturnData as String] = kCFBooleanTrue
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    let (status, item) = ops.copyMatching(query)
    switch status {
    case errSecSuccess:
      guard let data = item as? Data,
            let decoded = try? JSONDecoder().decode(StoredKeyRecord.self, from: data) else {
        throw PushDeviceKeyError.corruptedKeyRecord
      }
      return decoded
    case errSecItemNotFound:
      let created = try createNewKeyRecord()
      try saveKeyRecord(created)
      return created
    default:
      throw PushDeviceKeyError.keychainReadFailed(status)
    }
  }

  private func createNewKeyRecord() throws -> StoredKeyRecord {
    #if os(iOS)
    if preferSecureEnclave && SecureEnclave.isAvailable {
      if let accessControl = SecAccessControlCreateWithFlags(
        kCFAllocatorDefault,
        kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        .privateKeyUsage,
        nil
      ),
         let seKey = try? SecureEnclave.P256.Signing.PrivateKey(
           compactRepresentable: false,
           accessControl: accessControl
         ) {
        return StoredKeyRecord(kind: .secureEnclave, keyData: seKey.dataRepresentation, keyCounter: 0)
      }
    }
    #endif
    let softwareKey = P256.Signing.PrivateKey(compactRepresentable: false)
    return StoredKeyRecord(kind: .software, keyData: softwareKey.rawRepresentation, keyCounter: 0)
  }

  private func saveKeyRecord(_ record: StoredKeyRecord) throws {
    let encoded = try JSONEncoder().encode(record)
    let query = baseQuery()
    let updateAttributes: [String: Any] = [
      kSecValueData as String: encoded,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]

    let updateStatus = ops.update(query, attributesToUpdate: updateAttributes)
    if updateStatus == errSecSuccess {
      return
    }
    if updateStatus != errSecItemNotFound {
      throw PushDeviceKeyError.keychainWriteFailed(updateStatus)
    }

    var addQuery = query
    addQuery[kSecValueData as String] = encoded
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    let addStatus = ops.add(addQuery)
    guard addStatus == errSecSuccess else {
      throw PushDeviceKeyError.keychainWriteFailed(addStatus)
    }
  }

  private func signPayload(_ payload: Data, with record: StoredKeyRecord) throws -> (String, String) {
    do {
      switch record.kind {
      case .secureEnclave:
        #if os(iOS)
        let seKey = try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: record.keyData)
        let signature = try seKey.signature(for: payload)
        let publicKeyB64 = PushWireSigning.encodeBase64URL(seKey.publicKey.x963Representation)
        let signatureB64 = PushWireSigning.encodeBase64URL(signature.derRepresentation)
        return (publicKeyB64, signatureB64)
        #else
        throw PushDeviceKeyError.signingFailed("Secure Enclave key record is only usable on iOS")
        #endif
      case .software:
        let key = try P256.Signing.PrivateKey(rawRepresentation: record.keyData)
        let signature = try key.signature(for: payload)
        let publicKeyB64 = PushWireSigning.encodeBase64URL(key.publicKey.x963Representation)
        let signatureB64 = PushWireSigning.encodeBase64URL(signature.derRepresentation)
        return (publicKeyB64, signatureB64)
      }
    } catch let err as PushDeviceKeyError {
      throw err
    } catch {
      throw PushDeviceKeyError.signingFailed(error.localizedDescription)
    }
  }
}

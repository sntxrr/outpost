import Foundation
import Security

public protocol CredentialStorage: Sendable {
  func read() -> CredentialReadResult
  func save(_ record: AuthCredentialRecord) throws
  func clear() throws
}

/// Thin seam over Apple Security.framework Keychain functions so unit tests can
/// assert exact query attributes (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`,
/// `kSecAttrSynchronizable == false`, `kSecAttrAccessGroup`) and OSStatus error
/// handling deterministically without requiring a signed host app entitlement.
public protocol KeychainOperations: Sendable {
  func copyMatching(_ query: [String: Any]) -> (OSStatus, Any?)
  func update(_ query: [String: Any], attributesToUpdate: [String: Any]) -> OSStatus
  func add(_ attributes: [String: Any]) -> OSStatus
  func delete(_ query: [String: Any]) -> OSStatus
}

public struct SystemKeychainOperations: KeychainOperations {
  public init() {}

  public func copyMatching(_ query: [String: Any]) -> (OSStatus, Any?) {
    var item: CFTypeRef?
    let status = SecItemCopyMatching(query as CFDictionary, &item)
    return (status, item)
  }

  public func update(_ query: [String: Any], attributesToUpdate: [String: Any]) -> OSStatus {
    SecItemUpdate(query as CFDictionary, attributesToUpdate as CFDictionary)
  }

  public func add(_ attributes: [String: Any]) -> OSStatus {
    SecItemAdd(attributes as CFDictionary, nil)
  }

  public func delete(_ query: [String: Any]) -> OSStatus {
    SecItemDelete(query as CFDictionary)
  }
}

/// Resolves an Info.plist / manifest Keychain access group string for `kSecAttrAccessGroup`.
/// Returns `nil` when absent or still containing unexpanded Xcode build-variable syntax
/// (e.g. `$(AppIdentifierPrefix)...` in unsigned simulator builds), while preserving
/// expanded `<TeamID>.com.tumbleweedlabs.outpost(.dev)` values verbatim.
public func resolveKeychainAccessGroup(_ raw: String?) -> String? {
  guard let trimmed = raw?.trimmingCharacters(in: .whitespacesAndNewlines), !trimmed.isEmpty else {
    return nil
  }
  if trimmed.contains("$(") {
    return nil
  }
  return trimmed
}

/// Stores the full Outpost credential record in the iOS standard Keychain access
/// group using `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` (ADR-0035 / ADR-0036).
public final class KeychainCredentialStorage: CredentialStorage, @unchecked Sendable {
  public static let defaultService = "com.tumbleweedlabs.outpost.auth-store"
  public static let defaultAccount = "primary-credentials"

  public let service: String
  public let account: String
  public let accessGroup: String?
  private let ops: KeychainOperations

  public init(
    service: String = KeychainCredentialStorage.defaultService,
    account: String = KeychainCredentialStorage.defaultAccount,
    accessGroup: String? = nil,
    operations: KeychainOperations = SystemKeychainOperations()
  ) {
    self.service = service
    self.account = account
    self.accessGroup = resolveKeychainAccessGroup(accessGroup)
    self.ops = operations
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

  public func read() -> CredentialReadResult {
    var query = baseQuery()
    query[kSecReturnData as String] = kCFBooleanTrue
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    let (status, item) = ops.copyMatching(query)

    switch status {
    case errSecItemNotFound:
      return .empty
    case errSecSuccess:
      guard let data = item as? Data else {
        return .unreadable(
          code: "invalid_keychain_payload",
          message: "Keychain item did not contain binary data"
        )
      }
      do {
        let record = try JSONDecoder().decode(AuthCredentialRecord.self, from: data)
        guard record.isValid else {
          return .unreadable(
            code: "malformed_record",
            message: "Stored Keychain credential record is missing required fields"
          )
        }
        return .ok(record)
      } catch {
        return .unreadable(
          code: "corrupted_json",
          message: "Stored Keychain credential JSON could not be decoded"
        )
      }
    case errSecInteractionNotAllowed, errSecNotAvailable, errSecUserCanceled, errSecMissingEntitlement:
      // Transient OS / locked-device state (e.g. background launch before first unlock
      // after reboot returns errSecInteractionNotAllowed / -25308). Never trigger wipe.
      return .temporarilyUnavailable(
        code: "keychain_\(status)",
        message: "Keychain temporarily unavailable (OSStatus \(status))"
      )
    default:
      return .unreadable(
        code: "keychain_\(status)",
        message: "Keychain read failed with OSStatus \(status)"
      )
    }
  }

  public func save(_ record: AuthCredentialRecord) throws {
    guard record.isValid else {
      throw AuthStoreError.invalidRecord
    }
    let data = try JSONEncoder().encode(record)
    let query = baseQuery()
    let attributesToUpdate: [String: Any] = [
      kSecValueData as String: data,
      kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
    ]

    let updateStatus = ops.update(query, attributesToUpdate: attributesToUpdate)
    if updateStatus == errSecSuccess {
      return
    }
    if updateStatus != errSecItemNotFound {
      throw AuthStoreError.keychainWriteFailed(updateStatus)
    }

    var addQuery = query
    addQuery[kSecValueData as String] = data
    addQuery[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly

    let addStatus = ops.add(addQuery)
    guard addStatus == errSecSuccess else {
      throw AuthStoreError.keychainWriteFailed(addStatus)
    }
  }

  public func clear() throws {
    let status = ops.delete(baseQuery())
    guard status == errSecSuccess || status == errSecItemNotFound else {
      throw AuthStoreError.keychainDeleteFailed(status)
    }
  }
}

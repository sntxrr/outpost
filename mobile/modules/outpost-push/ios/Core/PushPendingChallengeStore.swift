import Foundation
import Security

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

/// Persists the pending push registration challenge context (`deviceId`,
/// `instanceIdHash`, `deviceToken`) in Keychain (`AfterFirstUnlockThisDeviceOnly`,
/// non-synchronizable) so silent `op: "challenge"` wakeups can verify
/// `instance_id_hash` even while the device is locked or after a background relaunch.
public final class PushPendingChallengeStore: @unchecked Sendable {
  public static let defaultService = "com.tumbleweedlabs.outpost.push-pending-challenge"
  public static let defaultAccount = "pending-challenge-context"

  public let service: String
  public let account: String
  public let accessGroup: String?
  private let ops: KeychainOperations
  private let lock = NSLock()

  public init(
    service: String = PushPendingChallengeStore.defaultService,
    account: String = PushPendingChallengeStore.defaultAccount,
    accessGroup: String? = nil,
    operations: KeychainOperations = SystemKeychainOperations()
  ) {
    self.service = service
    self.account = account
    self.accessGroup = resolveKeychainAccessGroup(accessGroup)
    self.ops = operations
  }

  public func load() -> PendingChallengeContext? {
    lock.lock()
    defer { lock.unlock() }

    var query = baseQuery()
    query[kSecReturnData as String] = kCFBooleanTrue
    query[kSecMatchLimit as String] = kSecMatchLimitOne

    let (status, item) = ops.copyMatching(query)
    guard status == errSecSuccess,
          let data = item as? Data,
          let context = try? JSONDecoder().decode(PendingChallengeContext.self, from: data),
          context.isValid else {
      return nil
    }
    return context
  }

  public func save(_ context: PendingChallengeContext) throws {
    guard context.isValid else {
      throw PushDeviceKeyError.invalidArgument("PendingChallengeContext has missing or invalid fields")
    }

    lock.lock()
    defer { lock.unlock() }

    let encoded = try JSONEncoder().encode(context)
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

  public func clear() throws {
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
}

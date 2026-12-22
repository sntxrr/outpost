import Foundation
import LocalAuthentication

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public protocol ShareBiometricAuthenticator: Sendable {
  func authenticate(reason: String, completion: @escaping @Sendable (Result<Void, Error>) -> Void)
}

/// Real `LAContext` authenticator honoring Face ID, Touch ID, and device passcode
/// fallback (`deviceOwnerAuthentication`) inside the Share Extension.
public final class LAContextBiometricAuthenticator: ShareBiometricAuthenticator, @unchecked Sendable {
  public init() {}

  public func authenticate(
    reason: String,
    completion: @escaping @Sendable (Result<Void, Error>) -> Void
  ) {
    let context = LAContext()
    var canError: NSError?
    guard context.canEvaluatePolicy(.deviceOwnerAuthentication, error: &canError) else {
      completion(
        .failure(
          canError ?? NSError(
            domain: LAErrorDomain,
            code: LAError.passcodeNotSet.rawValue,
            userInfo: [NSLocalizedDescriptionKey: "Biometric or passcode unlock is unavailable."]
          )
        )
      )
      return
    }

    context.evaluatePolicy(.deviceOwnerAuthentication, localizedReason: reason) { success, error in
      if success {
        completion(.success(()))
      } else {
        completion(
          .failure(
            error ?? NSError(
              domain: LAErrorDomain,
              code: LAError.authenticationFailed.rawValue,
              userInfo: [NSLocalizedDescriptionKey: "Authentication failed."]
            )
          )
        )
      }
    }
  }
}

public struct DriveFolderPickerState: Equatable, Sendable {
  public static let lockedPrimaryActionTitle = "Save to Drive (root)"
  public static let unlockedPrimaryActionTitle = "Upload to Drive"
  public static let rootDisplayName = "Drive (root)"

  public let appLockEnabled: Bool
  public let isUnlocked: Bool
  public let visibleFolders: [SharedDriveFolderEntry]
  public let selectedFolderId: String?

  public var requiresUnlockToBrowseFolders: Bool {
    appLockEnabled && !isUnlocked
  }

  public var primaryActionTitle: String {
    requiresUnlockToBrowseFolders ? Self.lockedPrimaryActionTitle : Self.unlockedPrimaryActionTitle
  }

  public var selectedFolderDisplayName: String {
    guard !requiresUnlockToBrowseFolders,
          let selectedFolderId,
          let match = visibleFolders.first(where: { $0.id == selectedFolderId }) else {
      return Self.rootDisplayName
    }
    if let path = match.path, !path.isEmpty {
      return path
    }
    return match.name
  }

  public init(
    appLockEnabled: Bool,
    isUnlocked: Bool,
    visibleFolders: [SharedDriveFolderEntry],
    selectedFolderId: String?
  ) {
    self.appLockEnabled = appLockEnabled
    self.isUnlocked = isUnlocked
    self.visibleFolders = visibleFolders
    self.selectedFolderId = selectedFolderId
  }
}

/// Guards cached Drive folder names behind biometric/passcode unlock whenever
/// `App Lock` is enabled in shared metadata, offering a safe `"Save to Drive (root)"`
/// default before unlock (Spec #1231 / #1242).
public final class ShareAppLockController: @unchecked Sendable {
  public static let unlockReason = "Unlock Outpost to choose a Drive folder when sharing."

  private let lock = NSLock()
  private let appLockEnabled: Bool
  private let cachedFolders: [SharedDriveFolderEntry]
  private let lastUsedFolderId: String?
  private let authenticator: ShareBiometricAuthenticator

  private var isUnlocked: Bool
  private var selectedFolderId: String?

  public init(
    appLockEnabled: Bool,
    cachedFolders: [SharedDriveFolderEntry],
    lastUsedFolderId: String?,
    authenticator: ShareBiometricAuthenticator = LAContextBiometricAuthenticator()
  ) {
    self.appLockEnabled = appLockEnabled
    self.cachedFolders = cachedFolders
    let validLastUsed = lastUsedFolderId.flatMap { id in
      cachedFolders.contains(where: { $0.id == id }) ? id : nil
    }
    self.lastUsedFolderId = validLastUsed
    self.authenticator = authenticator
    if appLockEnabled {
      self.isUnlocked = false
      self.selectedFolderId = nil
    } else {
      self.isUnlocked = true
      self.selectedFolderId = validLastUsed
    }
  }

  public var state: DriveFolderPickerState {
    lock.lock()
    defer { lock.unlock() }
    if appLockEnabled && !isUnlocked {
      return DriveFolderPickerState(
        appLockEnabled: true,
        isUnlocked: false,
        visibleFolders: [],
        selectedFolderId: nil
      )
    }
    return DriveFolderPickerState(
      appLockEnabled: appLockEnabled,
      isUnlocked: true,
      visibleFolders: cachedFolders,
      selectedFolderId: selectedFolderId
    )
  }

  public func selectFolder(id: String?) {
    lock.lock()
    defer { lock.unlock() }
    guard !appLockEnabled || isUnlocked else {
      selectedFolderId = nil
      return
    }
    guard let id else {
      selectedFolderId = nil
      return
    }
    if cachedFolders.contains(where: { $0.id == id }) {
      selectedFolderId = id
    }
  }

  public func unlock(completion: @escaping @Sendable (Bool) -> Void) {
    let alreadyUnlocked = lock.withLock { !appLockEnabled || isUnlocked }
    if alreadyUnlocked {
      completion(true)
      return
    }

    authenticator.authenticate(reason: Self.unlockReason) { [weak self] result in
      guard let self else {
        completion(false)
        return
      }
      switch result {
      case .success:
        self.lock.withLock {
          self.isUnlocked = true
          if self.selectedFolderId == nil {
            self.selectedFolderId = self.lastUsedFolderId
          }
        }
        completion(true)
      case .failure:
        completion(false)
      }
    }
  }
}

import Foundation
import OutpostAuthStore

public enum AccessTokenError: Error, LocalizedError {
  case signedOut
  case unavailable(code: String, message: String)

  public var errorDescription: String? {
    switch self {
    case .signedOut:
      return "No Outpost account is signed in."
    case .unavailable(_, let message):
      return message
    }
  }

  public var code: String {
    switch self {
    case .signedOut:
      return "signed_out"
    case .unavailable(let code, _):
      return code
    }
  }
}

public protocol AccessTokenProvider: Sendable {
  /// Returns a Bearer token valid for at least the next minute, refreshing it
  /// first when needed. Blocking; never call on the main thread.
  func accessToken(protocolRevision: Int, staleAccessToken: String?) throws -> String
}

/// Reads tokens through `outpost-auth-store`, whose refresh is serialized across
/// threads and processes by the App Group `flock`, so a background transfer and
/// the foreground app never rotate the same refresh token twice.
public final class AuthStoreAccessTokenProvider: AccessTokenProvider, @unchecked Sendable {
  private let store: OutpostAuthStoreCore

  public init(store: OutpostAuthStoreCore = OutpostAuthStoreCore.fromBundle()) {
    self.store = store
  }

  public func accessToken(protocolRevision: Int, staleAccessToken: String?) throws -> String {
    let result = store.refresh(
      options: RefreshOptions(
        force: staleAccessToken != nil,
        staleAccessToken: staleAccessToken,
        protocolRevision: protocolRevision
      )
    )
    switch result {
    case .ok(let accessToken, _, _):
      return accessToken
    case .noCredentials, .terminalRejected:
      throw AccessTokenError.signedOut
    case .appTooOld:
      throw AccessTokenError.unavailable(code: "app_too_old", message: "This app version is too old for the Instance.")
    case .transientError(let message, _, let errorCode):
      throw AccessTokenError.unavailable(code: errorCode ?? "token_unavailable", message: message)
    }
  }
}

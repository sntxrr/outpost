import Foundation

/// Small, dependency-free helpers for Outpost's HTTP surface used by native transfers.
public enum TransferHTTP {
  public static func uploadsEndpoint(instanceUrl: String) -> URL? {
    endpoint(instanceUrl: instanceUrl, path: "/api/v1/uploads")
  }

  public static func downloadEndpoint(instanceUrl: String, itemId: String) -> URL? {
    guard itemId.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
    return endpoint(instanceUrl: instanceUrl, path: "/api/v1/drive/items/\(itemId)/download")
  }

  /// HTTPS only, except plain HTTP on loopback for local development.
  public static func endpoint(instanceUrl: String, path: String) -> URL? {
    guard var components = URLComponents(string: instanceUrl.trimmingCharacters(in: .whitespacesAndNewlines)),
          components.user == nil, components.password == nil,
          let scheme = components.scheme?.lowercased(),
          let host = components.host?.lowercased(), !host.isEmpty else {
      return nil
    }
    let loopback = host == "localhost" || host == "127.0.0.1" || host == "::1"
    guard scheme == "https" || (scheme == "http" && loopback) else { return nil }
    let base = components.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
    components.path = base.isEmpty ? path : "/\(base)\(path)"
    components.query = nil
    components.fragment = nil
    return components.url
  }

  /// True when `url` has the same scheme, host and effective port as `instanceUrl`.
  /// A `tus` `Location` (and every later `HEAD`, `PATCH` or `DELETE` sent to it with
  /// the bearer token) must stay on the Instance that issued it.
  public static func isSameOrigin(_ url: URL, instanceUrl: String) -> Bool {
    guard let base = endpoint(instanceUrl: instanceUrl, path: "/"),
          let candidate = URLComponents(url: url, resolvingAgainstBaseURL: true),
          let expected = URLComponents(url: base, resolvingAgainstBaseURL: false),
          candidate.user == nil, candidate.password == nil,
          let scheme = candidate.scheme?.lowercased(), scheme == expected.scheme?.lowercased(),
          let host = candidate.host?.lowercased(), !host.isEmpty, host == expected.host?.lowercased() else {
      return false
    }
    return effectivePort(candidate) == effectivePort(expected)
  }

  private static func effectivePort(_ components: URLComponents) -> Int? {
    if let port = components.port { return port }
    switch components.scheme?.lowercased() {
    case "https": return 443
    case "http": return 80
    default: return nil
    }
  }

  /// Builds a `TransferErrorInfo` from an HTTP failure, preferring the RFC 9457
  /// problem `code` (e.g. `name_conflict`, `upload_offset_mismatch`).
  public static func errorInfo(status: Int, body: Data?, fallbackCode: String) -> TransferErrorInfo {
    var code = fallbackCode
    var message = "Request failed with HTTP \(status)"
    if let body,
       let json = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] {
      if let problemCode = json["code"] as? String, !problemCode.isEmpty {
        code = problemCode
      }
      if let detail = (json["detail"] as? String) ?? (json["title"] as? String), !detail.isEmpty {
        message = detail
      }
    }
    if status == 401 {
      code = "unauthorized"
    }
    // An expired or deleted tus session (24-hour expiry) answers 404 `not_found` (or no
    // body on HEAD). A more specific code, such as a missing parent folder, is kept.
    if (status == 404 || status == 410) && fallbackCode == "upload_failed"
      && (code == fallbackCode || code == "not_found") {
      code = "upload_session_expired"
    }
    return TransferErrorInfo(code: code, message: message, httpStatus: status)
  }

  /// Which request of a `tus` upload failed.
  public enum UploadPhase: Sendable {
    case create, resume, patch
  }

  public enum UploadFailureAction: Equatable, Sendable {
    /// Network or server trouble: try again later.
    case retryLater
    /// The access token was rejected early: force a refresh and try once more.
    case refreshToken
    /// The `tus` session is gone: start a new one from the staged bytes.
    case sessionExpired
    /// The Instance refused the upload (conflict, precondition, quota…): surface it.
    case fail
  }

  /// `status` is nil when no HTTP response arrived.
  public static func classifyUploadFailure(status: Int?, phase: UploadPhase) -> UploadFailureAction {
    guard let status else { return .retryLater }
    if status == 401 { return .refreshToken }
    if status >= 500 || status == 408 || status == 429 { return .retryLater }
    // On a chunk, 409 is `upload_offset_mismatch`; on creation it is a real conflict.
    if status == 409 && phase == .patch { return .retryLater }
    if (status == 404 || status == 410) && phase != .create { return .sessionExpired }
    return .fail
  }
}

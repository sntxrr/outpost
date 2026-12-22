import Foundation

#if canImport(OutpostAuthStoreCore)
import OutpostAuthStoreCore
#elseif canImport(OutpostAuthStore)
import OutpostAuthStore
#endif

public struct FileProviderHttpRequest: Equatable, Sendable {
  public let method: String
  public let url: URL
  public let headers: [String: String]
  public let body: Data?

  public init(
    method: String,
    url: URL,
    headers: [String: String] = [:],
    body: Data? = nil
  ) {
    self.method = method
    self.url = url
    self.headers = headers
    self.body = body
  }
}

public struct FileProviderHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let body: Data

  public init(
    statusCode: Int,
    headers: [String: String] = [:],
    body: Data = Data()
  ) {
    self.statusCode = statusCode
    self.headers = headers
    self.body = body
  }

  public func headerValue(_ name: String) -> String? {
    let target = name.lowercased()
    for (k, v) in headers {
      if k.lowercased() == target {
        return v
      }
    }
    return nil
  }
}

public struct FileProviderDownloadResponse: Equatable, Sendable {
  public let statusCode: Int
  public let headers: [String: String]
  public let fileURL: URL?
  public let errorBody: Data

  public init(
    statusCode: Int,
    headers: [String: String] = [:],
    fileURL: URL? = nil,
    errorBody: Data = Data()
  ) {
    self.statusCode = statusCode
    self.headers = headers
    self.fileURL = fileURL
    self.errorBody = errorBody
  }

  public func headerValue(_ name: String) -> String? {
    let target = name.lowercased()
    for (k, v) in headers {
      if k.lowercased() == target {
        return v
      }
    }
    return nil
  }
}

/// Streaming-first HTTP boundary for `OutpostFileProvider`:
/// - `send` handles small JSON API calls & thumbnails
/// - `downloadToFile` streams file bytes directly to disk without buffering full payloads in RAM
/// - `uploadFile` streams file bytes directly from disk without buffering full payloads in RAM
public protocol FileProviderHttpClient: Sendable {
  func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse
  func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse
  func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse
}

private final class SyncResultBox<T>: @unchecked Sendable {
  var result: Result<T, Error>?
}

/// Ephemeral `URLSession` HTTP client (no shared `URLCache`, no cookies, streaming file
/// tasks) engineered to stay well inside the iOS File Provider ~15–20 MB Jetsam memory cap.
public final class URLSessionFileProviderHttpClient: FileProviderHttpClient, @unchecked Sendable {
  public static let defaultRequestTimeoutSeconds: TimeInterval = 30.0
  public static let defaultTransferTimeoutSeconds: TimeInterval = 300.0

  private let apiSession: URLSession
  private let transferSession: URLSession

  public static func makeEphemeralConfiguration(
    requestTimeoutSeconds: TimeInterval,
    resourceTimeoutSeconds: TimeInterval
  ) -> URLSessionConfiguration {
    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
    config.urlCache = nil
    config.httpCookieStorage = nil
    config.httpShouldSetCookies = false
    config.timeoutIntervalForRequest = requestTimeoutSeconds
    config.timeoutIntervalForResource = resourceTimeoutSeconds
    return config
  }

  public init(
    requestTimeoutSeconds: TimeInterval = URLSessionFileProviderHttpClient.defaultRequestTimeoutSeconds,
    transferTimeoutSeconds: TimeInterval = URLSessionFileProviderHttpClient.defaultTransferTimeoutSeconds
  ) {
    self.apiSession = URLSession(
      configuration: Self.makeEphemeralConfiguration(
        requestTimeoutSeconds: requestTimeoutSeconds,
        resourceTimeoutSeconds: max(requestTimeoutSeconds, 60.0)
      )
    )
    self.transferSession = URLSession(
      configuration: Self.makeEphemeralConfiguration(
        requestTimeoutSeconds: requestTimeoutSeconds,
        resourceTimeoutSeconds: transferTimeoutSeconds
      )
    )
  }

  public func send(_ request: FileProviderHttpRequest) throws -> FileProviderHttpResponse {
    let urlRequest = Self.buildURLRequest(request, includeBody: true)
    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResultBox<FileProviderHttpResponse>()
    let task = apiSession.dataTask(with: urlRequest) { data, response, error in
      if let error {
        box.result = .failure(error)
      } else if let http = response as? HTTPURLResponse {
        box.result = .success(
          FileProviderHttpResponse(
            statusCode: http.statusCode,
            headers: Self.extractHeaders(http),
            body: data ?? Data()
          )
        )
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    task.resume()
    semaphore.wait()
    return try Self.unwrap(box.result)
  }

  public func downloadToFile(
    _ request: FileProviderHttpRequest,
    destinationURL: URL
  ) throws -> FileProviderDownloadResponse {
    let urlRequest = Self.buildURLRequest(request, includeBody: false)
    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResultBox<FileProviderDownloadResponse>()
    let task = transferSession.downloadTask(with: urlRequest) { tempURL, response, error in
      if let error {
        box.result = .failure(error)
        semaphore.signal()
        return
      }
      guard let http = response as? HTTPURLResponse else {
        box.result = .failure(URLError(.badServerResponse))
        semaphore.signal()
        return
      }
      let headers = Self.extractHeaders(http)
      guard (200...299).contains(http.statusCode), let tempURL else {
        let errorData: Data
        if let tempURL {
          // Bound error body reads so an unexpected large error response never spikes memory.
          errorData = (try? Self.readBoundedData(from: tempURL, maxBytes: 64 * 1024)) ?? Data()
        } else {
          errorData = Data()
        }
        box.result = .success(
          FileProviderDownloadResponse(
            statusCode: http.statusCode,
            headers: headers,
            fileURL: nil,
            errorBody: errorData
          )
        )
        semaphore.signal()
        return
      }

      let fileManager = FileManager.default
      do {
        try fileManager.createDirectory(
          at: destinationURL.deletingLastPathComponent(),
          withIntermediateDirectories: true
        )
        if fileManager.fileExists(atPath: destinationURL.path) {
          try fileManager.removeItem(at: destinationURL)
        }
        try fileManager.moveItem(at: tempURL, to: destinationURL)
        box.result = .success(
          FileProviderDownloadResponse(
            statusCode: http.statusCode,
            headers: headers,
            fileURL: destinationURL,
            errorBody: Data()
          )
        )
      } catch {
        box.result = .failure(error)
      }
      semaphore.signal()
    }
    task.resume()
    semaphore.wait()
    return try Self.unwrap(box.result)
  }

  public func uploadFile(
    _ request: FileProviderHttpRequest,
    fileURL: URL
  ) throws -> FileProviderHttpResponse {
    let urlRequest = Self.buildURLRequest(request, includeBody: false)
    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResultBox<FileProviderHttpResponse>()
    let task = transferSession.uploadTask(with: urlRequest, fromFile: fileURL) { data, response, error in
      if let error {
        box.result = .failure(error)
      } else if let http = response as? HTTPURLResponse {
        box.result = .success(
          FileProviderHttpResponse(
            statusCode: http.statusCode,
            headers: Self.extractHeaders(http),
            body: data ?? Data()
          )
        )
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    task.resume()
    semaphore.wait()
    return try Self.unwrap(box.result)
  }

  private static func buildURLRequest(_ request: FileProviderHttpRequest, includeBody: Bool) -> URLRequest {
    var urlRequest = URLRequest(url: request.url)
    urlRequest.httpMethod = request.method
    if includeBody {
      urlRequest.httpBody = request.body
    }
    for (name, value) in request.headers {
      urlRequest.setValue(value, forHTTPHeaderField: name)
    }
    return urlRequest
  }

  private static func extractHeaders(_ response: HTTPURLResponse) -> [String: String] {
    var result: [String: String] = [:]
    for (key, value) in response.allHeaderFields {
      if let k = key as? String {
        result[k] = String(describing: value)
      }
    }
    return result
  }

  private static func readBoundedData(from url: URL, maxBytes: Int) throws -> Data {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    return try handle.read(upToCount: maxBytes) ?? Data()
  }

  private static func unwrap<T>(_ result: Result<T, Error>?) throws -> T {
    switch result {
    case .success(let value):
      return value
    case .failure(let error):
      throw error
    case .none:
      throw URLError(.unknown)
    }
  }
}

public enum FileProviderInstanceURLResolver {
  public static func normalizeOrigin(_ raw: String) -> String? {
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    guard var components = URLComponents(string: trimmed),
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
    components.scheme = scheme
    components.host = host
    if (scheme == "https" && components.port == 443) || (scheme == "http" && components.port == 80) {
      components.port = nil
    }
    components.path = ""
    components.query = nil
    components.fragment = nil
    return components.url?.absoluteString.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
  }

  public static func resolve(
    instanceUrl: String,
    apiPath: String,
    queryItems: [URLQueryItem] = []
  ) -> URL? {
    guard let normalizedOrigin = normalizeOrigin(instanceUrl),
          var components = URLComponents(string: normalizedOrigin) else {
      return nil
    }
    let cleanPath = apiPath.hasPrefix("/") ? apiPath : "/\(apiPath)"
    components.path = cleanPath
    components.queryItems = queryItems.isEmpty ? nil : queryItems
    components.fragment = nil
    return components.url
  }

  public static func isOfflineOrNetworkError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSURLErrorDomain {
      let offlineCodes: Set<Int> = [
        NSURLErrorNotConnectedToInternet,
        NSURLErrorNetworkConnectionLost,
        NSURLErrorTimedOut,
        NSURLErrorCannotFindHost,
        NSURLErrorCannotConnectToHost,
        NSURLErrorDNSLookupFailed,
        NSURLErrorDataNotAllowed,
        NSURLErrorInternationalRoamingOff,
        NSURLErrorCallIsActive,
      ]
      return offlineCodes.contains(nsError.code)
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isOfflineOrNetworkError(underlying)
    }
    return false
  }
}

public enum FileProviderAuthHelper {
  public struct AuthenticatedContext: Equatable, Sendable {
    public let instanceUrl: String
    public let accessToken: String
    public let userId: String?

    public init(instanceUrl: String, accessToken: String, userId: String?) {
      self.instanceUrl = instanceUrl
      self.accessToken = accessToken
      self.userId = userId
    }
  }

  public enum TokenOutcome: Equatable, Sendable {
    case ready(AuthenticatedContext)
    case unauthenticated
    case transientFailure(String)
  }

  public static func acquireAccessToken(
    authStore: OutpostAuthStoreCore,
    now: Date,
    leewaySeconds: TimeInterval = RefreshOptions.defaultLeewaySeconds,
    lockTimeoutSeconds: TimeInterval? = 5.0
  ) -> TokenOutcome {
    let marker = authStore.getSignInMarker()
    guard marker.signedIn else {
      return .unauthenticated
    }

    switch authStore.readCredentials() {
    case .empty, .unreadable:
      return .unauthenticated
    case .temporarilyUnavailable(_, let message):
      return .transientFailure(message)
    case .ok(let record):
      let hasPendingAttempt = !(record.pendingAttemptId?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
      if !hasPendingAttempt,
         !record.accessToken.isEmpty,
         let expiresAt = OutpostAuthStoreCore.parseISO8601(record.accessExpiresAt),
         expiresAt.timeIntervalSince(now) > leewaySeconds {
        return .ready(
          AuthenticatedContext(
            instanceUrl: record.instanceUrl,
            accessToken: record.accessToken,
            userId: marker.userId
          )
        )
      }

      let refreshResult = authStore.refresh(
        options: RefreshOptions(
          force: false,
          staleAccessToken: nil,
          leewaySeconds: leewaySeconds,
          devicePlatform: "ios",
          lockTimeoutSeconds: lockTimeoutSeconds
        )
      )
      return mapRefreshResult(refreshResult, fallbackInstanceUrl: record.instanceUrl, userId: marker.userId)
    }
  }

  public static func refreshAfterUnauthorized(
    authStore: OutpostAuthStoreCore,
    staleAccessToken: String,
    fallbackInstanceUrl: String,
    userId: String?,
    lockTimeoutSeconds: TimeInterval? = 5.0
  ) -> TokenOutcome {
    let refreshResult = authStore.refresh(
      options: RefreshOptions(
        force: true,
        staleAccessToken: staleAccessToken,
        devicePlatform: "ios",
        lockTimeoutSeconds: lockTimeoutSeconds
      )
    )
    return mapRefreshResult(refreshResult, fallbackInstanceUrl: fallbackInstanceUrl, userId: userId)
  }

  private static func mapRefreshResult(
    _ result: RefreshResult,
    fallbackInstanceUrl: String,
    userId: String?
  ) -> TokenOutcome {
    switch result {
    case .ok(let accessToken, _, _):
      return .ready(
        AuthenticatedContext(
          instanceUrl: fallbackInstanceUrl,
          accessToken: accessToken,
          userId: userId
        )
      )
    case .noCredentials, .terminalRejected:
      return .unauthenticated
    case .transientError(let message, _, _):
      return .transientFailure(message)
    case .appTooOld:
      return .transientFailure("Outpost app version requires an update.")
    }
  }
}

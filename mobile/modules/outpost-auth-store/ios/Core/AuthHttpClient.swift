import Foundation

public struct AuthHttpResponse: Equatable, Sendable {
  public let statusCode: Int
  public let body: Data

  public init(statusCode: Int, body: Data) {
    self.statusCode = statusCode
    self.body = body
  }
}

/// Thread-safe cooperative cancellation token used to abort an in-flight token
/// refresh HTTP request immediately when iOS signals background-activity expiration,
/// ensuring the App Group `flock` is always released before suspension (`0xdead10cc`).
public final class RefreshCancelToken: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false
  private var handlers: [@Sendable () -> Void] = []

  public init() {}

  public var isCancelled: Bool {
    lock.lock()
    defer { lock.unlock() }
    return cancelled
  }

  public func onCancel(_ handler: @escaping @Sendable () -> Void) {
    let runImmediately: Bool
    lock.lock()
    if cancelled {
      runImmediately = true
    } else {
      handlers.append(handler)
      runImmediately = false
    }
    lock.unlock()
    if runImmediately {
      handler()
    }
  }

  public func cancel() {
    let toRun: [@Sendable () -> Void]
    lock.lock()
    if cancelled {
      toRun = []
    } else {
      cancelled = true
      toRun = handlers
      handlers.removeAll()
    }
    lock.unlock()
    for handler in toRun {
      handler()
    }
  }
}

/// Wraps locked cross-process refresh work in an iOS expiring-activity assertion
/// (`ProcessInfo.performExpiringActivity`) so the OS grants background completion
/// time while `flock` is held and fires `cancelToken.cancel()` before suspension.
public protocol BackgroundActivityGuard: Sendable {
  func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T
}

public struct ProcessInfoExpiringActivityGuard: BackgroundActivityGuard {
  public init() {}

  public func perform<T: Sendable>(
    reason: String,
    _ body: @escaping @Sendable (RefreshCancelToken) -> T
  ) -> T {
    #if os(iOS)
    let cancelToken = RefreshCancelToken()
    let started = DispatchSemaphore(value: 0)
    let finished = DispatchSemaphore(value: 0)
    let box = GuardResultBox<T>()

    // performExpiringActivity runs the closure on an OS-managed queue with a
    // process assertion; if the OS needs to suspend the process before completion,
    // it invokes the closure a second time with expired == true so we cancel the
    // in-flight HTTP task and unwind the App Group flock cleanly.
    ProcessInfo.processInfo.performExpiringActivity(withReason: reason) { expired in
      if expired {
        cancelToken.cancel()
        return
      }
      started.signal()
      box.value = body(cancelToken)
      finished.signal()
    }

    started.wait()
    finished.wait()
    return box.value!
    #else
    return body(RefreshCancelToken())
    #endif
  }
}

private final class GuardResultBox<T>: @unchecked Sendable {
  var value: T?
}

public protocol AuthHttpClient: Sendable {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse
}

public extension AuthHttpClient {
  func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)]
  ) throws -> AuthHttpResponse {
    try postForm(url: url, headers: headers, formFields: formFields, cancelToken: nil)
  }
}

public enum FormURLEncoder {
  // RFC 3986 unreserved characters allowed unencoded in x-www-form-urlencoded.
  private static let unreserved = CharacterSet(
    charactersIn: "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~"
  )

  public static func encode(_ fields: [(String, String)]) -> String {
    fields.map { key, value in
      "\(escape(key))=\(escape(value))"
    }.joined(separator: "&")
  }

  private static func escape(_ value: String) -> String {
    value.addingPercentEncoding(withAllowedCharacters: unreserved) ?? value
  }
}

private final class SyncResponseBox: @unchecked Sendable {
  var result: Result<AuthHttpResponse, Error>?
}

/// Ephemeral URLSession HTTP client (no shared cache or cookies) for OAuth token refresh.
/// Request/resource timeouts stay well below iOS's background execution budget so an
/// expiring-activity assertion always completes or cancels before `0xdead10cc`.
public final class URLSessionAuthHttpClient: AuthHttpClient, @unchecked Sendable {
  private let session: URLSession

  public init(session: URLSession? = nil) {
    if let session {
      self.session = session
    } else {
      let config = URLSessionConfiguration.ephemeral
      config.requestCachePolicy = .reloadIgnoringLocalAndRemoteCacheData
      config.urlCache = nil
      config.httpCookieStorage = nil
      config.httpShouldSetCookies = false
      config.timeoutIntervalForRequest = 10
      config.timeoutIntervalForResource = 15
      self.session = URLSession(configuration: config)
    }
  }

  public func postForm(
    url: URL,
    headers: [String: String],
    formFields: [(String, String)],
    cancelToken: RefreshCancelToken?
  ) throws -> AuthHttpResponse {
    if cancelToken?.isCancelled == true {
      throw URLError(.cancelled)
    }

    var request = URLRequest(url: url)
    request.httpMethod = "POST"
    request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
    request.setValue("application/json", forHTTPHeaderField: "Accept")
    for (name, value) in headers {
      request.setValue(value, forHTTPHeaderField: name)
    }
    request.httpBody = Data(FormURLEncoder.encode(formFields).utf8)

    let semaphore = DispatchSemaphore(value: 0)
    let box = SyncResponseBox()

    let task = session.dataTask(with: request) { data, response, error in
      if let error {
        box.result = .failure(error)
      } else if let httpResponse = response as? HTTPURLResponse {
        box.result = .success(AuthHttpResponse(statusCode: httpResponse.statusCode, body: data ?? Data()))
      } else {
        box.result = .failure(URLError(.badServerResponse))
      }
      semaphore.signal()
    }
    cancelToken?.onCancel {
      task.cancel()
    }
    task.resume()
    semaphore.wait()

    switch box.result {
    case .success(let response):
      return response
    case .failure(let error):
      throw error
    case .none:
      throw URLError(.unknown)
    }
  }
}

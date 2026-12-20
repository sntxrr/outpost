import Darwin
import Foundation

struct RecordedHttpRequest {
  let method: String
  let target: String
}

/// Minimal loopback-only HTTP/1.1 test server (`127.0.0.1:0`) for real-host
/// `WKWebView` firewall and slow-image layout tests on iOS Simulator.
final class LocalHttpTestServer {
  private var listenFd: Int32 = -1
  private let queue = DispatchQueue(label: "outpost.mail.test-http-server", attributes: .concurrent)
  private let lock = NSLock()
  private var running = false

  public private(set) var port: UInt16 = 0
  private var _requests: [RecordedHttpRequest] = []

  /// Optional per-request handler returning `(status, contentType, body, delayMs)`.
  var handler: ((String, String) -> (Int, String, Data, Int))?

  var requests: [RecordedHttpRequest] {
    lock.lock()
    defer { lock.unlock() }
    return _requests
  }

  func resetRequests() {
    lock.lock()
    _requests.removeAll()
    lock.unlock()
  }

  func start() throws {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw NSError(domain: "LocalHttpTestServer", code: Int(errno), userInfo: nil)
    }

    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")

    let bindRes = withUnsafePointer(to: &addr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        Darwin.bind(fd, sa, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bindRes == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHttpTestServer", code: Int(errno), userInfo: nil)
    }

    var boundAddr = sockaddr_in()
    var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
    let nameRes = withUnsafeMutablePointer(to: &boundAddr) { ptr in
      ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
        getsockname(fd, sa, &addrLen)
      }
    }
    guard nameRes == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHttpTestServer", code: Int(errno), userInfo: nil)
    }

    guard Darwin.listen(fd, 32) == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHttpTestServer", code: Int(errno), userInfo: nil)
    }

    self.listenFd = fd
    self.port = UInt16(bigEndian: boundAddr.sin_port)
    self.running = true

    queue.async { [weak self] in
      self?.acceptLoop()
    }
  }

  func stop() {
    lock.lock()
    running = false
    let fd = listenFd
    listenFd = -1
    lock.unlock()
    if fd >= 0 {
      Darwin.shutdown(fd, SHUT_RDWR)
      Darwin.close(fd)
    }
  }

  deinit {
    stop()
  }

  private func acceptLoop() {
    while true {
      lock.lock()
      let isRunning = running
      let fd = listenFd
      lock.unlock()
      if !isRunning || fd < 0 { break }

      var clientAddr = sockaddr_in()
      var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
      let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
          Darwin.accept(fd, sa, &clientLen)
        }
      }
      if clientFd < 0 {
        continue
      }
      queue.async { [weak self] in
        self?.handleClient(clientFd)
      }
    }
  }

  private func handleClient(_ clientFd: Int32) {
    defer { Darwin.close(clientFd) }
    var buffer = [UInt8](repeating: 0, count: 4096)
    let bytesRead = Darwin.recv(clientFd, &buffer, buffer.count, 0)
    guard bytesRead > 0 else { return }
    let reqText = String(decoding: buffer[0..<bytesRead], as: UTF8.self)
    let firstLine = reqText.split(separator: "\r\n", maxSplits: 1, omittingEmptySubsequences: false).first ?? ""
    let parts = firstLine.split(separator: " ")
    let method = parts.count > 0 ? String(parts[0]) : "GET"
    let target = parts.count > 1 ? String(parts[1]) : "/"

    lock.lock()
    _requests.append(RecordedHttpRequest(method: method, target: target))
    lock.unlock()

    let (status, contentType, body, delayMs) = handler?(method, target) ?? (200, "image/png", Self.samplePngData, 0)
    if delayMs > 0 {
      usleep(useconds_t(delayMs * 1000))
    }

    let statusText = status == 200 ? "OK" : "Error"
    let header =
      "HTTP/1.1 \(status) \(statusText)\r\n" +
      "Content-Type: \(contentType)\r\n" +
      "Content-Length: \(body.count)\r\n" +
      "Cache-Control: no-store\r\n" +
      "Connection: close\r\n\r\n"

    var payload = Data(header.utf8)
    payload.append(body)
    payload.withUnsafeBytes { rawBuf in
      guard let base = rawBuf.baseAddress else { return }
      var sent = 0
      while sent < payload.count {
        let n = Darwin.send(clientFd, base.advanced(by: sent), payload.count - sent, 0)
        if n <= 0 { break }
        sent += n
      }
    }
  }

  /// Valid 1x1 red PNG for lightweight HTTP image responses.
  static let samplePngData = Data(base64Encoded:
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
  )!
}

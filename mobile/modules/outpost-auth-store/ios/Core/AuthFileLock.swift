import Darwin
import Foundation

public protocol AuthLock: Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T
  /// Like `withLock`, but throws `AuthStoreError.lockTimedOut` instead of waiting
  /// longer than `timeout` seconds. `nil` waits as long as it takes.
  func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T
}

extension AuthLock {
  public func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T {
    try withLock(body)
  }
}

/// Serializes credential reads/writes/refreshes across both threads (NSLock)
/// and processes sharing an iOS App Group container (POSIX `flock`).
///
/// To avoid iOS `0xdead10cc` termination on suspension (ADR-0036), the file
/// descriptor is opened, locked, unlocked, and closed strictly within the active
/// critical section and never kept open while idle.
public final class AppGroupFileLock: AuthLock, @unchecked Sendable {
  private let inProcessLock = NSLock()
  public let lockFileURL: URL

  public init(lockFileURL: URL) {
    self.lockFileURL = lockFileURL
  }

  public convenience init(directoryURL: URL, filename: String = "outpost-auth-store.lock") {
    self.init(lockFileURL: directoryURL.appendingPathComponent(filename, isDirectory: false))
  }

  public func withLock<T>(_ body: () throws -> T) throws -> T {
    try withLock(timeout: nil, body)
  }

  /// Background refreshes pass a short timeout (3 s) so a wakeup that finds the
  /// foreground app mid-refresh skips its pass instead of sitting on the lock
  /// until iOS ends the task.
  public func withLock<T>(timeout: TimeInterval?, _ body: () throws -> T) throws -> T {
    let deadline = timeout.map { Date().addingTimeInterval(max(0, $0)) }
    // The flock poll below uses the monotonic clock, so a wall-clock change
    // while waiting cannot stretch (or cut short) the wait.
    let monotonicDeadline = timeout.map { DispatchTime.now() + max(0, $0) }

    if let deadline {
      guard inProcessLock.lock(before: deadline) else {
        throw AuthStoreError.lockTimedOut
      }
    } else {
      inProcessLock.lock()
    }
    defer { inProcessLock.unlock() }

    let fileManager = FileManager.default
    let parentDir = lockFileURL.deletingLastPathComponent()
    try fileManager.createDirectory(at: parentDir, withIntermediateDirectories: true)
    excludeURLFromBackup(parentDir)

    let fd = lockFileURL.withUnsafeFileSystemRepresentation { pathPtr -> Int32 in
      guard let pathPtr else { return -1 }
      return Darwin.open(pathPtr, O_CREAT | O_RDWR, S_IRUSR | S_IWUSR)
    }
    guard fd >= 0 else {
      throw AuthStoreError.lockFailed("open(\(lockFileURL.path)) failed with errno \(errno)")
    }

    excludeURLFromBackup(lockFileURL)

    defer {
      _ = flock(fd, LOCK_UN)
      _ = close(fd)
    }

    if let monotonicDeadline {
      // Non-blocking attempts until the deadline: `flock` itself has no timeout.
      while true {
        if flock(fd, LOCK_EX | LOCK_NB) == 0 {
          break
        }
        let code = errno
        if code == EINTR {
          continue
        }
        guard code == EWOULDBLOCK else {
          throw AuthStoreError.lockFailed("flock(LOCK_EX|LOCK_NB) failed with errno \(code)")
        }
        if DispatchTime.now() >= monotonicDeadline {
          throw AuthStoreError.lockTimedOut
        }
        usleep(25_000)
      }
    } else {
      while true {
        if flock(fd, LOCK_EX) == 0 {
          break
        }
        if errno == EINTR {
          continue
        }
        throw AuthStoreError.lockFailed("flock(LOCK_EX) failed with errno \(errno)")
      }
    }

    return try body()
  }
}

func excludeURLFromBackup(_ url: URL) {
  var mutableURL = url
  var values = URLResourceValues()
  values.isExcludedFromBackup = true
  try? mutableURL.setResourceValues(values)
}

import Darwin
import Foundation

public protocol AuthLock: Sendable {
  func withLock<T>(_ body: () throws -> T) throws -> T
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
    inProcessLock.lock()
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

    while true {
      if flock(fd, LOCK_EX) == 0 {
        break
      }
      if errno == EINTR {
        continue
      }
      throw AuthStoreError.lockFailed("flock(LOCK_EX) failed with errno \(errno)")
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

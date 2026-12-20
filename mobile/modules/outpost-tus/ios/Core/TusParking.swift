import Foundation

/// Keeps paused uploads out of `TUSClient.start()`.
///
/// TUSKit stores each upload as `<UUID><name>` plus `<UUID><name>.plist` in its storage
/// folder, and `start()` reschedules every `.plist` it finds, including uploads the user
/// paused. Parking renames the `.plist` to `.plist.parked` so `start()` skips it;
/// unparking puts it back right before `resume(id:)`. The staged bytes never move.
public enum TusParking {
  static let parkedExtension = "parked"

  /// Parks every metadata file of upload `id`. Returns how many were parked.
  @discardableResult
  public static func park(id: UUID, storage: URL, fileManager: FileManager = .default) -> Int {
    var parked = 0
    for url in metadataFiles(id: id, storage: storage, fileManager: fileManager, parked: false) {
      let target = url.appendingPathExtension(parkedExtension)
      try? fileManager.removeItem(at: target)
      if (try? fileManager.moveItem(at: url, to: target)) != nil {
        parked += 1
      }
    }
    return parked
  }

  /// Restores parked metadata for upload `id`. A live `.plist` next to a parked one was
  /// written by TUSKit after parking (its cancel finishing late), so it is the newer
  /// state and wins; the parked copy is dropped.
  @discardableResult
  public static func unpark(id: UUID, storage: URL, fileManager: FileManager = .default) -> Int {
    var restored = 0
    for url in metadataFiles(id: id, storage: storage, fileManager: fileManager, parked: true) {
      let target = url.deletingPathExtension()
      if fileManager.fileExists(atPath: target.path) {
        try? fileManager.removeItem(at: url)
        restored += 1
      } else if (try? fileManager.moveItem(at: url, to: target)) != nil {
        restored += 1
      }
    }
    return restored
  }

  /// The staged copy of upload `id` (TUSKit's `<UUID><name>`), if it is still there.
  public static func stagedFile(id: UUID, storage: URL, fileManager: FileManager = .default) -> URL? {
    let prefix = id.uuidString
    let contents = (try? fileManager.contentsOfDirectory(at: storage, includingPropertiesForKeys: nil)) ?? []
    return contents.first { url in
      let name = url.lastPathComponent
      return name.hasPrefix(prefix) && url.pathExtension != "plist" && url.pathExtension != parkedExtension
        && !name.hasSuffix("uploadData")
    }
  }

  private static func metadataFiles(id: UUID, storage: URL, fileManager: FileManager, parked: Bool) -> [URL] {
    let prefix = id.uuidString
    let contents = (try? fileManager.contentsOfDirectory(at: storage, includingPropertiesForKeys: nil)) ?? []
    return contents.filter { url in
      guard url.lastPathComponent.hasPrefix(prefix) else { return false }
      if parked {
        return url.pathExtension == parkedExtension && url.deletingPathExtension().pathExtension == "plist"
      }
      return url.pathExtension == "plist"
    }
  }
}

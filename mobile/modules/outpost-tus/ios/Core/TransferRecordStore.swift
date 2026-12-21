import Foundation

/// Thread-safe, crash-safe JSON store of `TransferRecord`s in durable
/// app-private storage (Application Support, excluded from backup).
public final class TransferRecordStore: @unchecked Sendable {
  private let fileURL: URL
  private let lock = NSLock()
  private var records: [String: TransferRecord]
  private let encoder: JSONEncoder
  private let decoder: JSONDecoder

  public init(fileURL: URL) {
    self.fileURL = fileURL
    let encoder = JSONEncoder()
    encoder.dateEncodingStrategy = .iso8601
    encoder.outputFormatting = [.sortedKeys]
    self.encoder = encoder
    let decoder = JSONDecoder()
    decoder.dateDecodingStrategy = .iso8601
    self.decoder = decoder
    if let data = try? Data(contentsOf: fileURL),
       let decoded = try? decoder.decode([String: TransferRecord].self, from: data) {
      records = decoded
    } else {
      records = [:]
    }
  }

  public func get(_ transferId: String) -> TransferRecord? {
    lock.lock()
    defer { lock.unlock() }
    return records[transferId]
  }

  public func find(where predicate: (TransferRecord) -> Bool) -> TransferRecord? {
    lock.lock()
    defer { lock.unlock() }
    return records.values.first(where: predicate)
  }

  public func all() -> [TransferRecord] {
    lock.lock()
    defer { lock.unlock() }
    return records.values.sorted { $0.transferId < $1.transferId }
  }

  public func put(_ record: TransferRecord) {
    lock.lock()
    defer { lock.unlock() }
    records[record.transferId] = record
    persistLocked()
  }

  /// Applies `change` to the stored record and returns the updated copy, or nil
  /// when no record has that id.
  @discardableResult
  public func update(_ transferId: String, persist: Bool = true, _ change: (inout TransferRecord) -> Void) -> TransferRecord? {
    lock.lock()
    defer { lock.unlock() }
    guard var record = records[transferId] else { return nil }
    change(&record)
    records[transferId] = record
    if persist {
      persistLocked()
    }
    return record
  }

  /// Removes every record and returns what was removed.
  @discardableResult
  public func removeAll() -> [TransferRecord] {
    lock.lock()
    defer { lock.unlock() }
    let removed = Array(records.values)
    records = [:]
    persistLocked()
    return removed
  }

  /// Forgets finished or cancelled transfers last touched before `cutoff`.
  public func pruneTerminal(olderThan cutoff: Date) {
    lock.lock()
    defer { lock.unlock() }
    let before = records.count
    records = records.filter { !($0.value.state.isTerminal && $0.value.updatedAt < cutoff) }
    if records.count != before {
      persistLocked()
    }
  }

  private func persistLocked() {
    do {
      try FileManager.default.createDirectory(
        at: fileURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      let data = try encoder.encode(records)
      // Background URLSession events can arrive while the device is locked.
      try data.write(to: fileURL, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      TransferPaths.excludeFromBackup(fileURL)
    } catch {
      NSLog("[OutpostTus] failed to persist transfer records: \(error.localizedDescription)")
    }
  }
}

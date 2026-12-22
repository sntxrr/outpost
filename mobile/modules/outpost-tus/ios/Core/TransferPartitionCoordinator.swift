import Foundation

public struct RemoteUploadRef: Equatable, Sendable {
  public let url: URL
  public let protocolRevision: Int

  public init(url: URL, protocolRevision: Int) {
    self.url = url
    self.protocolRevision = protocolRevision
  }
}

public struct PartitionCancelSummary: Equatable, Sendable {
  public let cancelledTransferIds: [String]
  public let remoteUploadsToDelete: [RemoteUploadRef]

  public init(cancelledTransferIds: [String], remoteUploadsToDelete: [RemoteUploadRef]) {
    self.cancelledTransferIds = cancelledTransferIds
    self.remoteUploadsToDelete = remoteUploadsToDelete
  }
}

private struct SignOutEpochPayload: Codable, Sendable {
  let epoch: Int64
}

/// Coordinates per-process transfer record stores (`app`, `share-extension`,
/// `file-provider`) and a monotonic sign-out cancellation epoch in backup-excluded
/// shared storage. Each process writes only its own partition file atomically so
/// concurrent uploads never corrupt JSON; the main app merges all partitions to
/// surface extension uploads in Transfers and tears down every partition on sign-out.
public final class TransferPartitionCoordinator: @unchecked Sendable {
  public let paths: TransferPaths
  public let ownStore: TransferRecordStore
  private let epochLock = NSLock()

  public init(paths: TransferPaths) {
    self.paths = paths
    self.ownStore = TransferRecordStore(fileURL: paths.recordsFile)
  }

  public func store(for targetProcess: TransferProcess) -> TransferRecordStore {
    if targetProcess == paths.process {
      return ownStore
    }
    return TransferRecordStore(fileURL: paths.recordsFile(for: targetProcess))
  }

  /// Reads and merges records across all process partitions. Because each partition
  /// is persisted atomically by its owning process, concurrent reads never observe
  /// torn JSON.
  public func allRecords() -> [TransferRecord] {
    var byId: [String: TransferRecord] = [:]
    for (partition, url) in paths.allPartitionRecordsFiles() {
      let records: [TransferRecord]
      if partition == paths.process {
        records = ownStore.all()
      } else {
        records = TransferRecordStore(fileURL: url).all()
      }
      for record in records {
        if let existing = byId[record.transferId], existing.updatedAt > record.updatedAt {
          continue
        }
        byId[record.transferId] = record
      }
    }
    return byId.values.sorted { $0.transferId < $1.transferId }
  }

  public func findPartition(for transferId: String) -> (TransferProcess, TransferRecord)? {
    if let own = ownStore.get(transferId) {
      return (paths.process, own)
    }
    for (partition, url) in paths.allPartitionRecordsFiles() where partition != paths.process {
      if let found = TransferRecordStore(fileURL: url).get(transferId) {
        return (partition, found)
      }
    }
    return nil
  }

  public func currentSignOutEpoch() -> Int64 {
    epochLock.lock()
    defer { epochLock.unlock() }
    return readSignOutEpochLocked()
  }

  /// True when a sign-out occurred after `record` was scheduled, telling an active
  /// extension process to cancel and delete its staged upload immediately.
  public func isCancelledBySignOut(_ record: TransferRecord) -> Bool {
    currentSignOutEpoch() > record.signOutEpoch
  }

  @discardableResult
  public func recordSignOutCancellation() -> Int64 {
    epochLock.lock()
    defer { epochLock.unlock() }
    let next = readSignOutEpochLocked() + 1
    writeSignOutEpochLocked(next)
    return next
  }

  /// Sign-out wipe across every process partition: bumps the sign-out epoch first,
  /// removes every partition's records and staged/TUS files, and returns all
  /// non-terminal transfer IDs and same-origin remote `tus` URLs to `DELETE`.
  @discardableResult
  public func cancelAllPartitions(fileManager: FileManager = .default) -> PartitionCancelSummary {
    _ = recordSignOutCancellation()

    var cancelledIds = Set<String>()
    var remoteByURL: [String: RemoteUploadRef] = [:]

    for (partition, url) in paths.allPartitionRecordsFiles() {
      let partitionStore = partition == paths.process ? ownStore : TransferRecordStore(fileURL: url)
      let removed = partitionStore.removeAll()
      for record in removed {
        if !record.state.isTerminal {
          cancelledIds.insert(record.transferId)
          if record.kind == .upload,
             let rawUrl = record.uploadUrl,
             let remote = URL(string: rawUrl),
             TransferHTTP.isSameOrigin(remote, instanceUrl: record.instanceUrl) {
            remoteByURL[remote.absoluteString] = RemoteUploadRef(
              url: remote,
              protocolRevision: record.protocolRevision
            )
          }
        }
      }

      if partition.isExtension {
        let extRoot = paths.processRoot(for: partition)
        try? fileManager.removeItem(at: extRoot)
      }
    }

    return PartitionCancelSummary(
      cancelledTransferIds: cancelledIds.sorted(),
      remoteUploadsToDelete: remoteByURL.values.sorted { $0.url.absoluteString < $1.url.absoluteString }
    )
  }

  private func readSignOutEpochLocked() -> Int64 {
    guard let data = try? Data(contentsOf: paths.signOutEpochFile),
          let payload = try? JSONDecoder().decode(SignOutEpochPayload.self, from: data) else {
      return 0
    }
    return payload.epoch
  }

  private func writeSignOutEpochLocked(_ epoch: Int64) {
    let url = paths.signOutEpochFile
    do {
      try TransferPaths.ensureDirectory(url.deletingLastPathComponent())
      let data = try JSONEncoder().encode(SignOutEpochPayload(epoch: epoch))
      try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
      TransferPaths.excludeFromBackup(url)
    } catch {
      NSLog("[OutpostTus] failed to persist sign-out epoch: \(error.localizedDescription)")
    }
  }
}

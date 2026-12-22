package com.tumbleweedlabs.outpost.tus

import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream

data class RemoteUploadRef(
  val url: String,
  val protocolRevision: Int
)

data class PartitionCancelSummary(
  val cancelledTransferIds: List<String>,
  val remoteUploadsToDelete: List<RemoteUploadRef>
)

/**
 * Coordinates per-process transfer record stores (`app`, `share-extension`,
 * `file-provider`) and a monotonic sign-out cancellation epoch in durable
 * backup-excluded storage (`noBackupFilesDir`, never `cacheDir`).
 */
class TransferPartitionCoordinator(val paths: TransferPaths) {
  val ownStore = TransferRecordStore(paths.recordsFile)
  private val storesByProcess = mutableMapOf(paths.process to ownStore)
  private val storesLock = Any()
  private val epochLock = Any()

  fun store(forProcess: TransferProcess): TransferRecordStore = synchronized(storesLock) {
    storesByProcess.getOrPut(forProcess) {
      TransferRecordStore(paths.recordsFile(forProcess))
    }
  }

  /**
   * Merges records across all process partitions so extension-initiated uploads
   * surface in the main app's Transfers sheet without concurrent write contention.
   */
  fun allRecords(): List<TransferRecord> {
    val byId = LinkedHashMap<String, TransferRecord>()
    for ((partition, file) in paths.allPartitionRecordsFiles()) {
      val records = if (partition == paths.process) {
        ownStore.all()
      } else {
        TransferRecordStore(file).all()
      }
      for (record in records) {
        val existing = byId[record.transferId]
        if (existing != null && existing.updatedAtMs > record.updatedAtMs) {
          continue
        }
        byId[record.transferId] = record
      }
    }
    return byId.values.sortedBy { it.transferId }
  }

  fun findPartition(transferId: String): Pair<TransferProcess, TransferRecord>? {
    ownStore.get(transferId)?.let { return paths.process to it }
    for ((partition, file) in paths.allPartitionRecordsFiles()) {
      if (partition == paths.process) continue
      TransferRecordStore(file).get(transferId)?.let { return partition to it }
    }
    return null
  }

  fun currentSignOutEpoch(): Long = synchronized(epochLock) {
    readSignOutEpochLocked()
  }

  fun isCancelledBySignOut(record: TransferRecord): Boolean =
    currentSignOutEpoch() > record.signOutEpoch

  fun recordSignOutCancellation(): Long = synchronized(epochLock) {
    val next = readSignOutEpochLocked() + 1L
    writeSignOutEpochLocked(next)
    next
  }

  /**
   * Sign-out wipe across every process partition: increments the sign-out epoch
   * first so any in-flight extension upload aborts immediately, removes all
   * partition records and staged bytes, and returns non-terminal IDs and
   * same-origin remote `tus` URLs to `DELETE`.
   */
  fun cancelAllPartitions(): PartitionCancelSummary {
    recordSignOutCancellation()

    val cancelledIds = mutableSetOf<String>()
    val remoteByUrl = LinkedHashMap<String, RemoteUploadRef>()

    for ((partition, file) in paths.allPartitionRecordsFiles()) {
      val partitionStore = if (partition == paths.process) ownStore else TransferRecordStore(file)
      val removed = partitionStore.removeAll()
      for (record in removed) {
        record.stagedPath?.let { File(it).delete() }
        paths.stagedUpload(record.transferId, partition).delete()
        if (!record.state.isTerminal) {
          cancelledIds.add(record.transferId)
          if (record.kind == TransferKind.UPLOAD &&
            record.uploadUrl != null &&
            TransferHttp.isSameOrigin(record.uploadUrl, record.instanceUrl)
          ) {
            remoteByUrl[record.uploadUrl] = RemoteUploadRef(record.uploadUrl, record.protocolRevision)
          }
        }
      }
      if (partition.isExtension) {
        paths.processRoot(partition).deleteRecursively()
      }
    }

    synchronized(storesLock) {
      storesByProcess.keys.filter { it != paths.process }.forEach { storesByProcess.remove(it) }
    }

    return PartitionCancelSummary(
      cancelledTransferIds = cancelledIds.sorted(),
      remoteUploadsToDelete = remoteByUrl.values.sortedBy { it.url }
    )
  }

  private fun readSignOutEpochLocked(): Long {
    val file = paths.signOutEpochFile
    if (!file.exists()) return 0L
    return try {
      JSONObject(file.readText(Charsets.UTF_8)).optLong("epoch", 0L)
    } catch (_: Exception) {
      0L
    }
  }

  private fun writeSignOutEpochLocked(epoch: Long) {
    val file = paths.signOutEpochFile
    file.parentFile?.mkdirs()
    val payload = JSONObject().put("epoch", epoch).toString().toByteArray(Charsets.UTF_8)
    val temp = File(file.parentFile, "${file.name}.tmp")
    FileOutputStream(temp).use { fos ->
      fos.write(payload)
      fos.flush()
      fos.fd.sync()
    }
    if (!temp.renameTo(file)) {
      file.delete()
      temp.renameTo(file)
    }
  }
}

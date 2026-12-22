package com.tumbleweedlabs.outpost.tus

import org.json.JSONArray
import java.io.File
import java.io.FileOutputStream

/**
 * Thread-safe JSON store of [TransferRecord]s in durable app-private storage
 * (never `cacheDir`, which Android may clear). Writes go to a temp file that
 * is renamed over the old one, so a crash mid-write keeps the last good copy.
 */
class TransferRecordStore(private val file: File) {
  private val lock = Any()
  private val records: MutableMap<String, TransferRecord> = load()

  private fun load(): MutableMap<String, TransferRecord> {
    if (!file.exists()) return mutableMapOf()
    return try {
      val array = JSONArray(file.readText())
      (0 until array.length())
        .map { TransferRecord.fromJson(array.getJSONObject(it)) }
        .associateBy { it.transferId }
        .toMutableMap()
    } catch (_: Exception) {
      mutableMapOf()
    }
  }

  fun get(transferId: String): TransferRecord? = synchronized(lock) { records[transferId] }

  fun all(): List<TransferRecord> = synchronized(lock) { records.values.sortedBy { it.transferId } }

  fun put(record: TransferRecord) = synchronized(lock) {
    records[record.transferId] = record
    persistLocked()
  }

  /** Applies [change] and returns the updated record, or null when the id is unknown. */
  fun update(transferId: String, persist: Boolean = true, change: (TransferRecord) -> TransferRecord): TransferRecord? =
    synchronized(lock) {
      val current = records[transferId] ?: return@synchronized null
      val next = change(current)
      records[transferId] = next
      if (persist) persistLocked()
      next
    }

  fun removeAll(): List<TransferRecord> = synchronized(lock) {
    val removed = records.values.toList()
    records.clear()
    persistLocked()
    removed
  }

  fun pruneTerminal(olderThanMs: Long) = synchronized(lock) {
    val before = records.size
    records.entries.removeAll { it.value.state.isTerminal && it.value.updatedAtMs < olderThanMs }
    if (records.size != before) persistLocked()
  }

  private fun persistLocked() {
    file.parentFile?.mkdirs()
    val array = JSONArray()
    records.values.sortedBy { it.transferId }.forEach { array.put(it.toJson()) }
    val temp = File(file.parentFile, "${file.name}.tmp")
    val bytes = array.toString().toByteArray(Charsets.UTF_8)
    FileOutputStream(temp).use { fos ->
      fos.write(bytes)
      fos.flush()
      fos.fd.sync()
    }
    if (!temp.renameTo(file)) {
      file.delete()
      temp.renameTo(file)
    }
  }
}

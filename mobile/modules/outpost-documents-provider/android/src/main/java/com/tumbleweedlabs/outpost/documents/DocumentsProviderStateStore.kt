package com.tumbleweedlabs.outpost.documents

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.security.MessageDigest

/**
 * Streaming byte comparison and SHA-256 hashing using a fixed 64 KiB buffer so
 * conflict checks on large files remain constant-memory.
 */
object DocumentsByteComparator {
  const val CHUNK_SIZE = 64 * 1024

  fun sha256Hex(file: File): String {
    val digest = MessageDigest.getInstance("SHA-256")
    val buffer = ByteArray(CHUNK_SIZE)
    FileInputStream(file).use { input ->
      while (true) {
        val read = input.read(buffer)
        if (read <= 0) break
        digest.update(buffer, 0, read)
      }
    }
    return digest.digest().joinToString("") { "%02x".format(it) }
  }

  fun filesHaveIdenticalContents(fileA: File, fileB: File): Boolean {
    if (!fileA.isFile || !fileB.isFile) return false
    if (fileA.length() != fileB.length()) return false
    val bufA = ByteArray(CHUNK_SIZE)
    val bufB = ByteArray(CHUNK_SIZE)
    FileInputStream(fileA).use { inA ->
      FileInputStream(fileB).use { inB ->
        while (true) {
          val readA = readFullyChunk(inA, bufA)
          val readB = readFullyChunk(inB, bufB)
          if (readA != readB) return false
          if (readA <= 0) return true
          for (i in 0 until readA) {
            if (bufA[i] != bufB[i]) return false
          }
        }
      }
    }
  }

  private fun readFullyChunk(input: FileInputStream, buffer: ByteArray): Int {
    var total = 0
    while (total < buffer.size) {
      val read = input.read(buffer, total, buffer.size - total)
      if (read <= 0) break
      total += read
    }
    return total
  }
}

data class CachedFolderListing(
  val parentDocumentId: String,
  val items: List<DriveDocumentItem>,
  val fetchedAtMs: Long
)

/**
 * Pure-file, backup-excluded storage for `OutpostDocumentsProvider` under
 * `<noBackupFilesDir>/outpost-documents-provider/` (ADR-0036).
 *
 * Strictly self-contained: never opens app-private databases and never stages
 * unsent writes in volatile temporary directories.
 */
class DocumentsProviderStateStore(
  val rootDir: File
) {
  private val lock = Any()

  val configFile: File get() = File(rootDir, CONFIG_FILENAME)
  val metadataFile: File get() = File(rootDir, METADATA_FILENAME)
  val pendingWritesDir: File get() = File(rootDir, PENDING_WRITES_DIRNAME)
  val downloadsDir: File get() = File(rootDir, DOWNLOADS_DIRNAME)

  // MARK: - Provider enabled state

  fun isEnabled(): Boolean = synchronized(lock) {
    readJson(configFile)?.optBoolean("enabled", false) ?: false
  }

  fun setEnabled(enabled: Boolean): Boolean = synchronized(lock) {
    val json = JSONObject().put("enabled", enabled)
    writeAtomically(configFile, json.toString().toByteArray(Charsets.UTF_8))
    enabled
  }

  // MARK: - Lightweight Metadata & Folder Listing Cache

  fun getCachedItem(documentId: String): DriveDocumentItem? = synchronized(lock) {
    val snapshot = readMetadataLocked()
    snapshot.items[documentId]
  }

  fun getWriteETag(documentId: String): String? = synchronized(lock) {
    val snapshot = readMetadataLocked()
    snapshot.writeETags[documentId] ?: snapshot.items[documentId]?.writeETag
  }

  fun saveWriteETag(documentId: String, writeETag: String) = synchronized(lock) {
    val normalized = DocumentMetadataHelper.normalizedStrongETag(writeETag) ?: return
    val snapshot = readMetadataLocked()
    snapshot.writeETags[documentId] = normalized
    snapshot.items[documentId]?.let { existing ->
      snapshot.items[documentId] = existing.copy(writeETag = normalized)
    }
    writeMetadataLocked(snapshot)
  }

  fun upsertItem(item: DriveDocumentItem, addToParentListing: Boolean = false) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val effectiveETag = DocumentMetadataHelper.normalizedStrongETag(item.writeETag)
      ?: snapshot.writeETags[item.id]
    val merged = if (effectiveETag != null) item.copy(writeETag = effectiveETag) else item
    snapshot.items[merged.id] = merged
    if (effectiveETag != null && !merged.isFolder) {
      snapshot.writeETags[merged.id] = effectiveETag
    }
    if (addToParentListing) {
      val parentKey = merged.normalizedParentDocumentId
      val listing = snapshot.listings[parentKey]
      if (listing != null && !listing.childIds.contains(merged.id)) {
        snapshot.listings[parentKey] = listing.copy(childIds = listing.childIds + merged.id)
      }
    }
    writeMetadataLocked(snapshot)
  }

  fun removeItem(documentId: String) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val removed = snapshot.items.remove(documentId)
    snapshot.writeETags.remove(documentId)
    snapshot.listings.remove(documentId)
    for ((parentKey, listing) in snapshot.listings.entries.toList()) {
      if (listing.childIds.contains(documentId)) {
        snapshot.listings[parentKey] = listing.copy(
          childIds = listing.childIds.filter { it != documentId }
        )
      }
    }
    if (removed != null) {
      val parentKey = removed.normalizedParentDocumentId
      snapshot.listings[parentKey]?.let { listing ->
        snapshot.listings[parentKey] = listing.copy(
          childIds = listing.childIds.filter { it != documentId }
        )
      }
    }
    writeMetadataLocked(snapshot)
  }

  fun moveItemInCache(
    documentId: String,
    sourceParentDocumentId: String?,
    targetParentDocumentId: String,
    updatedItem: DriveDocumentItem?
  ) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val existing = updatedItem ?: snapshot.items[documentId]?.copy(
      parentId = targetParentDocumentId.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    )
    if (existing != null) {
      snapshot.items[documentId] = existing
    }
    val sourceKey = sourceParentDocumentId?.takeIf { it.isNotBlank() }
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    snapshot.listings[sourceKey]?.let { listing ->
      snapshot.listings[sourceKey] = listing.copy(childIds = listing.childIds.filter { it != documentId })
    }
    snapshot.listings[targetParentDocumentId]?.let { listing ->
      if (!listing.childIds.contains(documentId)) {
        snapshot.listings[targetParentDocumentId] = listing.copy(childIds = listing.childIds + documentId)
      }
    }
    writeMetadataLocked(snapshot)
  }

  fun getCachedFolderListing(parentDocumentId: String): CachedFolderListing? = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val entry = snapshot.listings[parentDocumentId] ?: return null
    val resolvedItems = entry.childIds.mapNotNull { id ->
      snapshot.items[id]?.let { item ->
        val savedETag = snapshot.writeETags[id]
        if (savedETag != null && item.writeETag == null) item.copy(writeETag = savedETag) else item
      }
    }
    CachedFolderListing(
      parentDocumentId = parentDocumentId,
      items = resolvedItems,
      fetchedAtMs = entry.fetchedAtMs
    )
  }

  fun saveFolderListing(
    parentDocumentId: String,
    items: List<DriveDocumentItem>,
    fetchedAtMs: Long
  ) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val childIds = mutableListOf<String>()
    for (item in items) {
      val normalizedETag = DocumentMetadataHelper.normalizedStrongETag(item.writeETag)
        ?: snapshot.writeETags[item.id]
      val merged = if (normalizedETag != null && !item.isFolder) item.copy(writeETag = normalizedETag) else item
      snapshot.items[merged.id] = merged
      if (normalizedETag != null && !merged.isFolder) {
        snapshot.writeETags[merged.id] = normalizedETag
      }
      childIds.add(merged.id)
    }
    // Preserve any locally queued offline new-file placeholders in this folder so they
    // remain visible until replayed to the server.
    for (pending in listPendingWritesLocked()) {
      if (pending.isNewPendingDocument &&
        (pending.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID) == parentDocumentId &&
        !childIds.contains(pending.documentId)
      ) {
        childIds.add(pending.documentId)
      }
    }
    snapshot.listings[parentDocumentId] = ListingRecord(childIds = childIds, fetchedAtMs = fetchedAtMs)
    writeMetadataLocked(snapshot)
  }

  fun invalidateFolderFreshness(parentDocumentId: String) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    snapshot.listings[parentDocumentId]?.let { existing ->
      snapshot.listings[parentDocumentId] = existing.copy(fetchedAtMs = 0L)
      writeMetadataLocked(snapshot)
    }
  }

  // MARK: - Durable Pending Writes Staging (noBackupFilesDir only)

  fun stagedWritePayloadFile(writeId: String): File {
    pendingWritesDir.mkdirs()
    return File(pendingWritesDir, "$writeId.bin")
  }

  fun stagedWriteMetadataFile(writeId: String): File {
    pendingWritesDir.mkdirs()
    return File(pendingWritesDir, "$writeId.json")
  }

  fun allocateDownloadTempFile(prefix: String): File {
    downloadsDir.mkdirs()
    return File(downloadsDir, "$prefix.bin")
  }

  fun savePendingWrite(record: PendingDocumentWrite) = synchronized(lock) {
    pendingWritesDir.mkdirs()
    // Coalesce repeated offline edits to the same documentId while preserving the
    // original server baseWriteETag so reconnect conflict detection stays accurate.
    val previousForDoc = listPendingWritesLocked().filter {
      it.documentId == record.documentId && it.writeId != record.writeId
    }
    val preservedBaseETag = previousForDoc.firstOrNull()?.baseWriteETag ?: record.baseWriteETag
    val effectiveRecord = if (preservedBaseETag != null && record.baseWriteETag == null) {
      record.copy(baseWriteETag = preservedBaseETag)
    } else {
      record
    }
    writeAtomically(
      stagedWriteMetadataFile(effectiveRecord.writeId),
      effectiveRecord.toJson().toString().toByteArray(Charsets.UTF_8)
    )
    for (old in previousForDoc) {
      File(pendingWritesDir, "${old.writeId}.json").delete()
      File(pendingWritesDir, "${old.writeId}.bin").delete()
    }
  }

  fun getPendingWrite(writeId: String): PendingDocumentWrite? = synchronized(lock) {
    val file = File(pendingWritesDir, "$writeId.json")
    readJson(file)?.let(PendingDocumentWrite::fromJson)
  }

  fun findPendingWriteForDocument(documentId: String): PendingDocumentWrite? = synchronized(lock) {
    listPendingWritesLocked().lastOrNull { it.documentId == documentId }
  }

  fun listPendingWrites(): List<PendingDocumentWrite> = synchronized(lock) {
    listPendingWritesLocked()
  }

  fun removePendingWrite(writeId: String) = synchronized(lock) {
    File(pendingWritesDir, "$writeId.json").delete()
    File(pendingWritesDir, "$writeId.bin").delete()
  }

  fun clearAll() = synchronized(lock) {
    if (rootDir.exists()) {
      rootDir.deleteRecursively()
    }
  }

  // MARK: - Internal helpers

  private data class ListingRecord(
    val childIds: List<String>,
    val fetchedAtMs: Long
  )

  private data class MetadataSnapshot(
    val items: MutableMap<String, DriveDocumentItem> = mutableMapOf(),
    val writeETags: MutableMap<String, String> = mutableMapOf(),
    val listings: MutableMap<String, ListingRecord> = mutableMapOf()
  )

  private fun readMetadataLocked(): MetadataSnapshot {
    val json = readJson(metadataFile) ?: return MetadataSnapshot()
    val snapshot = MetadataSnapshot()

    json.optJSONObject("items")?.let { itemsObj ->
      val keys = itemsObj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        itemsObj.optJSONObject(key)?.let { DriveDocumentItem.fromJson(it) }?.let { item ->
          snapshot.items[key] = item
        }
      }
    }

    json.optJSONObject("writeETags")?.let { etagsObj ->
      val keys = etagsObj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        DocumentMetadataHelper.normalizedStrongETag(etagsObj.optString(key, ""))?.let { etag ->
          snapshot.writeETags[key] = etag
        }
      }
    }

    json.optJSONObject("listings")?.let { listingsObj ->
      val keys = listingsObj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        listingsObj.optJSONObject(key)?.let { entry ->
          val fetchedAtMs = entry.optLong("fetchedAtMs", 0L)
          val idsArray = entry.optJSONArray("childIds")
          val ids = buildList {
            if (idsArray != null) {
              for (i in 0 until idsArray.length()) {
                val id = idsArray.optString(i, "").trim()
                if (id.isNotEmpty()) add(id)
              }
            }
          }
          snapshot.listings[key] = ListingRecord(childIds = ids, fetchedAtMs = fetchedAtMs)
        }
      }
    }

    return snapshot
  }

  private fun writeMetadataLocked(snapshot: MetadataSnapshot) {
    val root = JSONObject()
    val itemsObj = JSONObject()
    for ((k, v) in snapshot.items) {
      itemsObj.put(k, v.toJson())
    }
    val etagsObj = JSONObject()
    for ((k, v) in snapshot.writeETags) {
      etagsObj.put(k, v)
    }
    val listingsObj = JSONObject()
    for ((k, v) in snapshot.listings) {
      listingsObj.put(
        k,
        JSONObject()
          .put("fetchedAtMs", v.fetchedAtMs)
          .put("childIds", JSONArray(v.childIds))
      )
    }
    root.put("items", itemsObj)
    root.put("writeETags", etagsObj)
    root.put("listings", listingsObj)
    writeAtomically(metadataFile, root.toString().toByteArray(Charsets.UTF_8))
  }

  private fun listPendingWritesLocked(): List<PendingDocumentWrite> {
    if (!pendingWritesDir.isDirectory) return emptyList()
    val files = pendingWritesDir.listFiles { file -> file.isFile && file.name.endsWith(".json") }
      ?: return emptyList()
    return files.mapNotNull { readJson(it)?.let(PendingDocumentWrite::fromJson) }
      .sortedWith(compareBy<PendingDocumentWrite> { it.createdAtMs }.thenBy { it.writeId })
  }

  private fun readJson(file: File): JSONObject? {
    if (!file.isFile) return null
    return try {
      JSONObject(file.readText(Charsets.UTF_8))
    } catch (_: Exception) {
      null
    }
  }

  private fun writeAtomically(target: File, bytes: ByteArray) {
    target.parentFile?.mkdirs()
    val tmp = File(target.parentFile, "${target.name}.tmp")
    FileOutputStream(tmp).use { out ->
      out.write(bytes)
      out.fd.sync()
    }
    if (target.exists()) {
      target.delete()
    }
    if (!tmp.renameTo(target)) {
      tmp.copyTo(target, overwrite = true)
      tmp.delete()
    }
  }

  companion object {
    const val DIRECTORY_NAME = "outpost-documents-provider"
    const val CONFIG_FILENAME = "config.json"
    const val METADATA_FILENAME = "metadata-cache.json"
    const val PENDING_WRITES_DIRNAME = "pending-writes"
    const val DOWNLOADS_DIRNAME = "downloads"

    fun defaultRootDir(context: Context): File {
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      return File(baseDir, DIRECTORY_NAME)
    }
  }
}

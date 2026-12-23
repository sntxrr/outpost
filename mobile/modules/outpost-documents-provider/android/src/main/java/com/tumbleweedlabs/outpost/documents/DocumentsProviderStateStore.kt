package com.tumbleweedlabs.outpost.documents

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption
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
    // Overlay local pending creates, renames, moves, and active Trash deletes so a folder
    // refresh never temporarily reverts the user's queued offline changes (L3).
    val pendingMutations = listPendingMutationsLocked()
    val pendingTrashedIds = pendingMutations
      .filter { it.kind == DocumentMutationKind.ITEM_TRASH && it.status == PendingMutationStatus.PENDING }
      .map { resolveServerIdLocked(snapshot, it.documentId) }
      .toSet()
    if (pendingTrashedIds.isNotEmpty()) {
      childIds.removeAll { it in pendingTrashedIds }
    }
    for (pending in pendingMutations) {
      if (pending.status != PendingMutationStatus.PENDING) continue
      when (pending.kind) {
        DocumentMutationKind.FILE_CREATE,
        DocumentMutationKind.FOLDER_CREATE -> {
          val pParent = resolveServerIdLocked(snapshot, pending.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID)
          if (pParent == parentDocumentId && !childIds.contains(pending.documentId)) {
            childIds.add(pending.documentId)
          }
        }
        DocumentMutationKind.ITEM_RENAME -> {
          val resolvedId = resolveServerIdLocked(snapshot, pending.documentId)
          snapshot.items[resolvedId]?.let { existing ->
            snapshot.items[resolvedId] = existing.copy(name = pending.fileName)
          }
        }
        DocumentMutationKind.ITEM_MOVE -> {
          val resolvedId = resolveServerIdLocked(snapshot, pending.documentId)
          val dstParent = resolveServerIdLocked(
            snapshot,
            pending.targetParentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
          )
          if (dstParent == parentDocumentId) {
            if (!childIds.contains(resolvedId)) {
              childIds.add(resolvedId)
            }
            snapshot.items[resolvedId]?.let { existing ->
              snapshot.items[resolvedId] = existing.copy(
                parentId = dstParent.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
              )
            }
          } else {
            childIds.removeAll { it == resolvedId }
          }
        }
        else -> {}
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

  // MARK: - Temp-ID -> Server-ID Mapping & Causal Output Chaining

  fun recordIdMapping(localId: String, serverId: String) = synchronized(lock) {
    if (localId.isBlank() || serverId.isBlank() || localId == serverId) return
    val snapshot = readMetadataLocked()
    snapshot.idMappings[localId] = serverId
    writeMetadataLocked(snapshot)
  }

  fun resolveServerId(rawId: String?): String? = synchronized(lock) {
    val clean = rawId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    val snapshot = readMetadataLocked()
    var cursor = clean
    val visited = mutableSetOf<String>()
    while (visited.add(cursor)) {
      val mapped = snapshot.idMappings[cursor] ?: break
      cursor = mapped
    }
    if (cursor.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX)) null else cursor
  }

  fun resolveIdOrOriginal(rawId: String?): String? = synchronized(lock) {
    val clean = rawId?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    resolveServerIdLocked(readMetadataLocked(), clean)
  }

  /**
   * Atomically records a completed mutation's server outputs (resolved server ID, updated
   * strong `write_etag`, name, parentId, contentSha256) and chains them forward into every
   * remaining queued [PendingDocumentMutation] referencing [localId] or [serverId].
   */
  fun propagateMutationCompletion(
    localId: String,
    serverId: String,
    updatedWriteETag: String? = null,
    updatedName: String? = null,
    updatedParentId: String? = null,
    updatedContentSha256: String? = null,
    excludeMutationId: String? = null
  ) = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val normalizedETag = DocumentMetadataHelper.normalizedStrongETag(updatedWriteETag)
    if (localId.isNotBlank() && serverId.isNotBlank() && localId != serverId) {
      snapshot.idMappings[localId] = serverId
    }
    if (normalizedETag != null) {
      snapshot.writeETags[serverId] = normalizedETag
      if (localId != serverId) {
        snapshot.writeETags[localId] = normalizedETag
      }
      snapshot.items[serverId]?.let { existing ->
        snapshot.items[serverId] = existing.copy(
          writeETag = normalizedETag,
          contentSha256 = updatedContentSha256 ?: existing.contentSha256
        )
      }
    }
    writeMetadataLocked(snapshot)

    // Chain outputs onto remaining queued mutations.
    val mutations = listPendingMutationsLocked()
    for (m in mutations) {
      if (m.mutationId == excludeMutationId) continue
      var changed = false
      var next = m

      val targetsThisItem = m.documentId == localId || m.documentId == serverId
      if (targetsThisItem) {
        if (m.documentId == localId && localId != serverId) {
          next = next.copy(documentId = serverId)
          changed = true
        }
        // Once the initial FILE_CREATE finishes and assigns a server ID, any later
        // follow-up write queued for the same file MUST replay as FILE_EDIT (H4).
        if (next.kind == DocumentMutationKind.FILE_CREATE && !serverId.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX)) {
          next = next.copy(kind = DocumentMutationKind.FILE_EDIT)
          changed = true
        }
        if (normalizedETag != null && !next.isFolder) {
          next = next.copy(baseWriteETag = normalizedETag)
          changed = true
        }
        if (!updatedContentSha256.isNullOrBlank() && !next.isFolder) {
          next = next.copy(baseContentSha256 = updatedContentSha256.lowercase())
          changed = true
        }
        // Only propagate name into follow-up edits/moves/trashes (not an explicit rename's target name).
        if (!updatedName.isNullOrBlank() && next.kind != DocumentMutationKind.ITEM_RENAME) {
          next = next.copy(fileName = updatedName)
          changed = true
        } else if (!updatedName.isNullOrBlank() && next.kind == DocumentMutationKind.ITEM_RENAME) {
          next = next.copy(previousName = updatedName)
          changed = true
        }
        if (updatedParentId != null && next.kind != DocumentMutationKind.ITEM_MOVE) {
          next = next.copy(parentId = updatedParentId.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID })
          changed = true
        }
      }

      if (localId != serverId) {
        if (next.parentId == localId) {
          next = next.copy(parentId = serverId)
          changed = true
        }
        if (next.sourceParentId == localId) {
          next = next.copy(sourceParentId = serverId)
          changed = true
        }
        if (next.targetParentId == localId) {
          next = next.copy(targetParentId = serverId)
          changed = true
        }
      }

      if (changed) {
        writeAtomically(
          stagedWriteMetadataFile(next.mutationId),
          next.toJson().toString().toByteArray(Charsets.UTF_8)
        )
      }
    }
  }

  // MARK: - Durable Unified Pending Mutations & Writes Staging (noBackupFilesDir only)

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

  fun savePendingMutation(mutation: PendingDocumentMutation): PendingDocumentMutation = synchronized(lock) {
    pendingWritesDir.mkdirs()
    val seq = if (mutation.sequence > 0L) mutation.sequence else allocateNextSequenceLocked()
    val effective = mutation.copy(sequence = seq)
    writeAtomically(
      stagedWriteMetadataFile(effective.mutationId),
      effective.toJson().toString().toByteArray(Charsets.UTF_8)
    )
    effective
  }

  fun updatePendingMutation(mutation: PendingDocumentMutation): PendingDocumentMutation = synchronized(lock) {
    pendingWritesDir.mkdirs()
    writeAtomically(
      stagedWriteMetadataFile(mutation.mutationId),
      mutation.toJson().toString().toByteArray(Charsets.UTF_8)
    )
    mutation
  }

  fun getPendingMutation(mutationId: String): PendingDocumentMutation? = synchronized(lock) {
    val file = File(pendingWritesDir, "$mutationId.json")
    readJson(file)?.let(PendingDocumentMutation::fromJson)
  }

  fun listPendingMutations(): List<PendingDocumentMutation> = synchronized(lock) {
    listPendingMutationsLocked()
  }

  fun hasPendingMutationsForDocument(documentId: String): Boolean = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val resolvedTarget = resolveServerIdLocked(snapshot, documentId)
    listPendingMutationsLocked().any { m ->
      m.documentId == documentId || resolveServerIdLocked(snapshot, m.documentId) == resolvedTarget
    }
  }

  /**
   * Returns true if any queued mutation targets a direct or transitive descendant of
   * [folderId] (walking cached parent chains and pending move/create parents) (M8).
   */
  fun hasPendingMutationsUnderFolder(folderId: String): Boolean = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val resolvedFolder = resolveServerIdLocked(snapshot, folderId)
    val mutations = listPendingMutationsLocked()
    mutations.any { m ->
      isMutationInsideFolderLocked(snapshot, mutations, m, resolvedFolder)
    }
  }

  fun isMutationInsideFolder(
    mutation: PendingDocumentMutation,
    folderId: String
  ): Boolean = synchronized(lock) {
    val snapshot = readMetadataLocked()
    val resolvedFolder = resolveServerIdLocked(snapshot, folderId)
    val mutations = listPendingMutationsLocked()
    isMutationInsideFolderLocked(snapshot, mutations, mutation, resolvedFolder)
  }

  private fun isMutationInsideFolderLocked(
    snapshot: MetadataSnapshot,
    allMutations: List<PendingDocumentMutation>,
    mutation: PendingDocumentMutation,
    resolvedFolderId: String
  ): Boolean {
    val candidateParents = listOfNotNull(
      mutation.parentId,
      mutation.sourceParentId,
      mutation.targetParentId,
      snapshot.items[mutation.documentId]?.parentId,
      snapshot.items[resolveServerIdLocked(snapshot, mutation.documentId)]?.parentId
    )
    for (p in candidateParents) {
      if (isSelfOrDescendantOfLocked(snapshot, allMutations, p, resolvedFolderId)) {
        return true
      }
    }
    return false
  }

  private fun isSelfOrDescendantOfLocked(
    snapshot: MetadataSnapshot,
    allMutations: List<PendingDocumentMutation>,
    startId: String,
    targetAncestorId: String
  ): Boolean {
    var cursor: String? = startId
    val visited = mutableSetOf<String>()
    while (!cursor.isNullOrBlank() && cursor != DocumentsProviderConstants.ROOT_DOCUMENT_ID) {
      val resolved = resolveServerIdLocked(snapshot, cursor)
      if (resolved == targetAncestorId || cursor == targetAncestorId) {
        return true
      }
      if (!visited.add(resolved)) break
      val fromCache = snapshot.items[resolved]?.parentId ?: snapshot.items[cursor]?.parentId
      val fromMutation = allMutations.firstOrNull {
        val mid = resolveServerIdLocked(snapshot, it.documentId)
        mid == resolved || it.documentId == cursor
      }?.let { it.sourceParentId ?: it.parentId }
      cursor = fromCache ?: fromMutation
    }
    return false
  }

  /**
   * Transitions any `HELD_CAPABILITY` mutations back to `PENDING` once the connected
   * Instance advertises `drive_mutation_preconditions` (M2).
   */
  fun releaseCapabilityHeldMutations(): Int = synchronized(lock) {
    var count = 0
    for (m in listPendingMutationsLocked()) {
      if (m.status == PendingMutationStatus.HELD_CAPABILITY) {
        writeAtomically(
          stagedWriteMetadataFile(m.mutationId),
          m.copy(status = PendingMutationStatus.PENDING).toJson().toString().toByteArray(Charsets.UTF_8)
        )
        count += 1
      }
    }
    count
  }

  fun removePendingMutation(mutationId: String) = synchronized(lock) {
    File(pendingWritesDir, "$mutationId.json").delete()
    File(pendingWritesDir, "$mutationId.bin").delete()
  }

  fun removePendingMutationsForDocument(documentId: String) = synchronized(lock) {
    for (m in listPendingMutationsLocked()) {
      if (m.documentId == documentId) {
        File(pendingWritesDir, "${m.mutationId}.json").delete()
        File(pendingWritesDir, "${m.mutationId}.bin").delete()
      }
    }
  }

  fun savePendingWrite(
    record: PendingDocumentWrite,
    baseContentSha256: String? = null,
    activeInFlightMutationIds: Set<String> = emptySet()
  ) = synchronized(lock) {
    pendingWritesDir.mkdirs()
    val allForDoc = listPendingMutationsLocked().filter { it.documentId == record.documentId }
    // Coalesce repeated offline edits to the same documentId ONLY when there is no
    // intervening structural mutation and the earlier file write is NOT currently in flight (H4).
    val lastForDoc = allForDoc.lastOrNull()
    val canCoalesceWith = if (lastForDoc != null &&
      lastForDoc.isFileWrite &&
      lastForDoc.status == PendingMutationStatus.PENDING &&
      lastForDoc.mutationId != record.writeId &&
      lastForDoc.mutationId !in activeInFlightMutationIds
    ) {
      lastForDoc
    } else {
      null
    }

    val cachedItem = readMetadataLocked().items[record.documentId]
    val preservedBaseETag = canCoalesceWith?.baseWriteETag ?: record.baseWriteETag
    // Strictly preserve the base SHA captured at open time (never re-reading a potentially
    // refreshed cache entry at commit time!) (C1).
    val preservedBaseSha = canCoalesceWith?.baseContentSha256 ?: baseContentSha256?.trim()?.lowercase()
    val seq = canCoalesceWith?.sequence ?: allocateNextSequenceLocked()
    val hasEarlierCreate = allForDoc.any { it.kind == DocumentMutationKind.FILE_CREATE }
    val effectiveKind = when {
      canCoalesceWith?.kind == DocumentMutationKind.FILE_CREATE -> DocumentMutationKind.FILE_CREATE
      hasEarlierCreate -> DocumentMutationKind.FILE_EDIT
      record.isNewPendingDocument -> DocumentMutationKind.FILE_CREATE
      else -> DocumentMutationKind.FILE_EDIT
    }
    val effectiveMutation = PendingDocumentMutation(
      mutationId = record.writeId,
      sequence = seq,
      kind = effectiveKind,
      status = PendingMutationStatus.PENDING,
      documentId = record.documentId,
      itemKind = "file",
      parentId = record.parentId,
      fileName = record.fileName,
      mimeType = cachedItem?.mimeType,
      baseWriteETag = preservedBaseETag,
      baseContentSha256 = preservedBaseSha,
      byteSize = record.byteSize,
      sha256Hex = record.sha256Hex,
      idempotencyKey = record.idempotencyKey,
      instanceUrl = record.instanceUrl,
      userId = record.userId,
      createdAtMs = record.createdAtMs
    )
    writeAtomically(
      stagedWriteMetadataFile(effectiveMutation.mutationId),
      effectiveMutation.toJson().toString().toByteArray(Charsets.UTF_8)
    )
    if (canCoalesceWith != null) {
      File(pendingWritesDir, "${canCoalesceWith.mutationId}.json").delete()
      File(pendingWritesDir, "${canCoalesceWith.mutationId}.bin").delete()
    }
  }

  fun getPendingWrite(writeId: String): PendingDocumentWrite? = synchronized(lock) {
    getPendingMutation(writeId)?.toPendingDocumentWrite()
  }

  fun findPendingWriteForDocument(documentId: String): PendingDocumentWrite? = synchronized(lock) {
    listPendingMutationsLocked().lastOrNull { it.documentId == documentId && it.isFileWrite }?.toPendingDocumentWrite()
  }

  fun listPendingWrites(): List<PendingDocumentWrite> = synchronized(lock) {
    listPendingMutationsLocked().mapNotNull { it.toPendingDocumentWrite() }
  }

  fun removePendingWrite(writeId: String) = synchronized(lock) {
    removePendingMutation(writeId)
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
    val listings: MutableMap<String, ListingRecord> = mutableMapOf(),
    val idMappings: MutableMap<String, String> = mutableMapOf(),
    var nextMutationSequence: Long = 1L
  )

  private fun allocateNextSequenceLocked(): Long {
    val snapshot = readMetadataLocked()
    val maxExisting = listPendingMutationsLocked().maxOfOrNull { it.sequence } ?: 0L
    val next = maxOf(snapshot.nextMutationSequence, maxExisting + 1L)
    snapshot.nextMutationSequence = next + 1L
    writeMetadataLocked(snapshot)
    return next
  }

  private fun resolveServerIdLocked(snapshot: MetadataSnapshot, id: String): String {
    var cursor = id
    val visited = mutableSetOf<String>()
    while (visited.add(cursor)) {
      val mapped = snapshot.idMappings[cursor] ?: break
      cursor = mapped
    }
    return cursor
  }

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

    json.optJSONObject("idMappings")?.let { mapObj ->
      val keys = mapObj.keys()
      while (keys.hasNext()) {
        val key = keys.next()
        val value = mapObj.optString(key, "").trim()
        if (key.isNotBlank() && value.isNotEmpty()) {
          snapshot.idMappings[key] = value
        }
      }
    }

    snapshot.nextMutationSequence = json.optLong("nextMutationSequence", 1L).coerceAtLeast(1L)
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
    val idMappingsObj = JSONObject()
    for ((k, v) in snapshot.idMappings) {
      idMappingsObj.put(k, v)
    }
    root.put("items", itemsObj)
    root.put("writeETags", etagsObj)
    root.put("listings", listingsObj)
    root.put("idMappings", idMappingsObj)
    root.put("nextMutationSequence", snapshot.nextMutationSequence)
    writeAtomically(metadataFile, root.toString().toByteArray(Charsets.UTF_8))
  }

  private fun listPendingMutationsLocked(): List<PendingDocumentMutation> {
    if (!pendingWritesDir.isDirectory) return emptyList()
    val files = pendingWritesDir.listFiles { file -> file.isFile && file.name.endsWith(".json") }
      ?: return emptyList()
    return files.mapNotNull { readJson(it)?.let(PendingDocumentMutation::fromJson) }
      .sortedWith(
        compareBy<PendingDocumentMutation> { it.sequence }
          .thenBy { it.createdAtMs }
          .thenBy { it.mutationId }
      )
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
    try {
      FileOutputStream(tmp).use { out ->
        out.write(bytes)
        out.fd.sync()
      }
      try {
        Files.move(
          tmp.toPath(),
          target.toPath(),
          StandardCopyOption.REPLACE_EXISTING,
          StandardCopyOption.ATOMIC_MOVE
        )
      } catch (_: AtomicMoveNotSupportedException) {
        Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
      }
    } catch (t: Throwable) {
      tmp.delete()
      throw t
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

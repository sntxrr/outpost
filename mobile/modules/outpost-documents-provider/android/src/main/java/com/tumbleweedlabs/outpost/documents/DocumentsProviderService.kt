package com.tumbleweedlabs.outpost.documents

import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.tus.TransferProcess
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap

/**
 * Pure-Kotlin core engine backing Android's `OutpostDocumentsProvider` (`DocumentsProvider`).
 *
 * Strictly self-contained (`ADR-0036`):
 * - Never opens app-private databases.
 * - Keeps lightweight metadata cache & durable write staging in `<noBackupFilesDir>/outpost-documents-provider/`.
 * - Serves `queryRoots` / `queryChildDocuments` non-blockingly from cache with `EXTRA_LOADING`,
 *   asynchronous `Dispatchers.IO` refresh + freshness TTL guard + `ContentResolver.notifyChange`.
 * - Full read-write parity with iOS `OutpostFileProvider` (#1244) when server advertises `drive_write_etag`;
 *   strictly read-only when server lacks `drive_write_etag`.
 */
class DocumentsProviderService(
  private val authStore: OutpostAuthStoreCore,
  private val httpClient: DocumentsProviderHttpClient,
  val stateStore: DocumentsProviderStateStore,
  private val changeNotifier: DocumentsChangeNotifier,
  private val writeScheduler: DocumentsWriteScheduler,
  private val tusUploader: DocumentsTusUploader,
  private val authBridge: DocumentsAuthBridge = DocumentsAuthBridge(authStore),
  val conflictHandoffStore: DocumentsConflictHandoffStore = DocumentsConflictHandoffStore(
    DocumentsConflictHandoffStore.defaultRootDirFromStateDir(stateStore.rootDir)
  ),
  private val localDeviceName: () -> String? = { defaultLocalDeviceName() },
  private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO,
  private val ioScope: CoroutineScope = CoroutineScope(SupervisorJob() + ioDispatcher),
  private val simpleUploadThresholdBytes: Long = DocumentsProviderConstants.SIMPLE_UPLOAD_THRESHOLD_BYTES,
  private val cacheFreshnessTtlMs: Long = DocumentsProviderConstants.CACHE_FRESHNESS_TTL_MS,
  private val jobPollMaxDurationMs: Long = DocumentsProviderConstants.JOB_POLL_MAX_DURATION_MS,
  private val jobPollScheduleMs: LongArray = DocumentsProviderConstants.JOB_POLL_SCHEDULE_MS,
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val sleep: (Long) -> Unit = { ms -> if (ms > 0) Thread.sleep(ms) },
  private val generateId: () -> String = { UUID.randomUUID().toString().lowercase() }
) {
  private val inFlightRefreshes: MutableSet<String> = ConcurrentHashMap.newKeySet()
  private val inFlightMutationIds: MutableSet<String> = ConcurrentHashMap.newKeySet()
  private val queueProcessLock = Any()

  private class MissingUserIdForConflictHandoff(message: String) : Exception(message)

  // MARK: - Enablement, Capabilities, & Sign-out Teardown

  fun isEnabled(): Boolean = stateStore.isEnabled()

  fun setEnabled(enabled: Boolean): Boolean {
    val updated = stateStore.setEnabled(enabled)
    changeNotifier.notifyRootsChanged()
    return updated
  }

  fun notifyRootsChanged() {
    changeNotifier.notifyRootsChanged()
  }

  fun notifyDocumentsChanged(parentDocumentId: String? = null) {
    val target = parentDocumentId?.trim()?.takeIf { it.isNotEmpty() }
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    stateStore.invalidateFolderFreshness(target)
    changeNotifier.notifyChildDocumentsChanged(target)
  }

  fun clearState() {
    writeScheduler.cancelAll()
    stateStore.clearAll()
    conflictHandoffStore.clearAll()
    inFlightRefreshes.clear()
    changeNotifier.notifyRootsChanged()
  }

  /**
   * Write operations are enabled strictly when signed in AND the shared server
   * capability snapshot for the signed-in Instance advertises `drive_write_etag` (ADR-0037).
   */
  fun isWriteEnabled(): Boolean {
    val marker = authStore.getSignInMarker()
    if (!marker.signedIn) return false
    val markerOrigin = marker.instanceUrl?.let(DocumentsInstanceUrlResolver::normalizeOrigin) ?: return false
    val caps = authStore.getSharedCapabilities() ?: return false
    val capsOrigin = DocumentsInstanceUrlResolver.normalizeOrigin(caps.instanceUrl) ?: return false
    if (markerOrigin != capsOrigin) return false
    return caps.hasCapability(DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY)
  }

  /**
   * Offline structural Drive mutations (rename, move, Trash) and mutation preconditions
   * (`If-Match` / `expected_write_etag` / `Idempotency-Key`) require `drive_mutation_preconditions`
   * alongside `drive_write_etag` (ADR-0036, ADR-0037, ADR-0039).
   */
  fun hasMutationPreconditionsCapability(): Boolean {
    if (!isWriteEnabled()) return false
    val caps = authStore.getSharedCapabilities() ?: return false
    return caps.hasCapability(DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY)
  }

  // MARK: - Non-blocking Binder Queries (Roots, Document, Children + EXTRA_LOADING + TTL Guard)

  fun queryRoots(): QueryRootsResult {
    if (!stateStore.isEnabled()) {
      return QueryRootsResult(roots = emptyList(), isLoading = false)
    }
    val marker = authStore.getSignInMarker()
    if (!marker.signedIn) {
      return QueryRootsResult(roots = emptyList(), isLoading = false)
    }

    val writeEnabled = isWriteEnabled()
    val summary = marker.instanceUrl?.let { raw ->
      runCatching { java.net.URI(raw).host }.getOrNull()
    }
    val rootRow = RootRow(
      rootId = DocumentsProviderConstants.ROOT_ID,
      documentId = DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      title = DocumentsProviderConstants.ROOT_TITLE,
      summary = summary,
      flags = DocumentsProviderFlags.rootFlags(writeEnabled)
    )
    return QueryRootsResult(roots = listOf(rootRow), isLoading = false)
  }

  fun queryDocument(documentId: String): DocumentRow {
    ensureSignedInMarker()
    val writeEnabled = isWriteEnabled()
    val resolvedId = stateStore.resolveIdOrOriginal(documentId) ?: documentId
    if (resolvedId == DocumentsProviderConstants.ROOT_DOCUMENT_ID) {
      val cachedRoot = stateStore.getCachedFolderListing(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
      return DocumentMetadataHelper.rootDocumentRow(
        writeEnabled = writeEnabled,
        lastModifiedMs = cachedRoot?.fetchedAtMs ?: 0L
      )
    }

    stateStore.getCachedItem(resolvedId)?.let { cached ->
      return DocumentMetadataHelper.toDocumentRow(
        item = cached,
        writeEnabled = writeEnabled,
        overrideWriteETag = stateStore.getWriteETag(resolvedId)
      )
    }

    // Stale persisted content:// URI or uncached item -> fetch single item metadata.
    val context = requireAuthenticatedBlocking()
    val fetched = fetchDriveItem(resolvedId, context)
    stateStore.upsertItem(fetched)
    return DocumentMetadataHelper.toDocumentRow(fetched, writeEnabled = writeEnabled)
  }

  /**
   * Non-blocking Binder contract:
   * - Never performs network I/O on the calling Binder thread.
   * - Returns currently cached children immediately plus `isLoading = true` (`EXTRA_LOADING`)
   *   when the folder cache is missing or older than [cacheFreshnessTtlMs].
   * - Launches an async `Dispatchers.IO` refresh (deduplicated per folder) that updates the
   *   cache and fires `ContentResolver.notifyChange`, so the follow-up re-query hits a fresh
   *   cache (`isLoading = false`) with zero infinite refresh loop.
   */
  fun queryChildDocuments(parentDocumentId: String): QueryChildrenResult {
    ensureSignedInMarker()
    val rawParent = parentDocumentId.trim().ifEmpty { DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val normalizedParent = stateStore.resolveIdOrOriginal(rawParent) ?: rawParent
    val writeEnabled = isWriteEnabled()
    val cached = stateStore.getCachedFolderListing(normalizedParent)
    val now = clock()
    val isFresh = cached != null && cached.fetchedAtMs > 0L && (now - cached.fetchedAtMs) < cacheFreshnessTtlMs

    val rows = cached?.items?.map { item ->
      DocumentMetadataHelper.toDocumentRow(
        item = item,
        writeEnabled = writeEnabled,
        overrideWriteETag = stateStore.getWriteETag(item.id)
      )
    } ?: emptyList()

    if (!isFresh && !isPendingDocumentId(normalizedParent)) {
      triggerAsyncFolderRefresh(normalizedParent)
      return QueryChildrenResult(documents = rows, isLoading = true)
    }

    return QueryChildrenResult(documents = rows, isLoading = false)
  }

  private fun triggerAsyncFolderRefresh(parentDocumentId: String) {
    if (!inFlightRefreshes.add(parentDocumentId)) {
      return
    }
    ioScope.launch(ioDispatcher) {
      try {
        refreshFolderListingFromServer(parentDocumentId)
      } catch (_: DocumentsProviderException.AuthenticationRequired) {
        clearState()
      } catch (_: Throwable) {
        // Offline or transient failure: preserve existing cached listing and clear EXTRA_LOADING
        // by notifying observers so the UI stops spinning.
        val existing = stateStore.getCachedFolderListing(parentDocumentId)
        stateStore.saveFolderListing(
          parentDocumentId = parentDocumentId,
          items = existing?.items ?: emptyList(),
          fetchedAtMs = clock()
        )
        changeNotifier.notifyChildDocumentsChanged(parentDocumentId)
      } finally {
        inFlightRefreshes.remove(parentDocumentId)
      }
    }
  }

  internal fun refreshFolderListingFromServer(parentDocumentId: String): List<DriveDocumentItem> {
    val context = requireAuthenticatedBlocking()
    val remoteParentId = parentDocumentId.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val collected = mutableListOf<DriveDocumentItem>()
    var cursor: String? = null
    var pagesFetched = 0

    while (pagesFetched < MAX_LISTING_PAGES) {
      pagesFetched += 1
      val query = buildList {
        add("limit" to DocumentsProviderConstants.DEFAULT_PAGE_LIMIT.toString())
        if (remoteParentId != null) add("parent_id" to remoteParentId)
        if (!cursor.isNullOrBlank()) add("cursor" to cursor!!)
      }
      val response = sendAuthenticated(
        context = context,
        method = "GET",
        apiPath = "/api/v1/drive/items",
        queryParams = query
      )
      if (response.statusCode !in 200..299) {
        throw mapHttpError(response, documentId = parentDocumentId)
      }
      val parsed = parseListingResponse(response.body)
      collected.addAll(parsed.items)
      if (!parsed.hasMore || parsed.nextCursor.isNullOrBlank()) {
        break
      }
      cursor = parsed.nextCursor
    }

    stateStore.saveFolderListing(
      parentDocumentId = parentDocumentId,
      items = collected,
      fetchedAtMs = clock()
    )
    changeNotifier.notifyChildDocumentsChanged(parentDocumentId)
    return collected
  }

  // MARK: - Read & Edit-in-Place (openDocument)

  fun prepareReadFile(documentId: String): File {
    val context = requireAuthenticatedBlocking()
    val resolvedId = stateStore.resolveIdOrOriginal(documentId) ?: documentId

    // If this document has a locally staged pending write, serve the local staged bytes
    // immediately so the user sees their unsent offline edits consistently.
    (stateStore.findPendingWriteForDocument(resolvedId) ?: stateStore.findPendingWriteForDocument(documentId))?.let { pending ->
      val staged = stateStore.stagedWritePayloadFile(pending.writeId)
      if (staged.isFile) {
        val copy = stateStore.allocateDownloadTempFile("read-${generateId()}")
        staged.copyTo(copy, overwrite = true)
        return copy
      }
    }

    val cachedItem = stateStore.getCachedItem(resolvedId)
    val item = cachedItem ?: fetchDriveItem(resolvedId, context).also { stateStore.upsertItem(it) }
    if (item.isFolder) {
      throw DocumentsProviderException.InvalidOperation("Folders cannot be opened as file streams.")
    }

    val destination = stateStore.allocateDownloadTempFile("read-${generateId()}")
    val download = downloadAuthenticated(
      context = context,
      apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(resolvedId)}/download",
      destination = destination
    )
    if (download.statusCode !in 200..299 || download.file == null) {
      destination.delete()
      throw mapHttpError(
        DocumentsHttpResponse(download.statusCode, download.headers, download.errorBody),
        documentId = resolvedId
      )
    }

    val headerWriteETag = DocumentMetadataHelper.normalizedStrongETag(
      download.headerValue("X-Outpost-Write-ETag")
    )
    val effectiveWriteETag = headerWriteETag ?: DocumentMetadataHelper.normalizedStrongETag(item.writeETag)
    if (effectiveWriteETag != null) {
      stateStore.saveWriteETag(item.id, effectiveWriteETag)
    }
    return download.file
  }

  /**
   * Stages a durable writable file under `<noBackupFilesDir>/outpost-documents-provider/pending-writes/`.
   * Called by `OutpostDocumentsProvider.openDocument(documentId, "w"|"rw"|...)`.
   */
  fun prepareWriteSession(documentId: String, truncate: Boolean): StagedWriteSession {
    val context = requireWriteEnabledBlocking()
    val resolvedId = stateStore.resolveIdOrOriginal(documentId) ?: documentId
    val isPendingNew = resolvedId.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX)
    var item = stateStore.getCachedItem(resolvedId) ?: stateStore.getCachedItem(documentId)
    var baseWriteETag = stateStore.getWriteETag(resolvedId) ?: stateStore.getWriteETag(documentId)
    var baseContentSha256 = item?.contentSha256?.trim()?.lowercase()

    if (!isPendingNew && (item == null || baseWriteETag == null)) {
      try {
        val fetched = fetchDriveItem(resolvedId, context)
        item = fetched
        stateStore.upsertItem(fetched)
        if (baseWriteETag == null) {
          baseWriteETag = DocumentMetadataHelper.normalizedStrongETag(fetched.writeETag)
        }
        if (baseContentSha256.isNullOrBlank()) {
          baseContentSha256 = fetched.contentSha256?.trim()?.lowercase()
        }
      } catch (e: Throwable) {
        if (!DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) throw e
        if (item == null) {
          throw DocumentsProviderException.ServerUnreachable(e.message ?: "Offline and item metadata unavailable.", e)
        }
      }
    }

    val resolvedItem = item ?: throw DocumentsProviderException.NotFound(resolvedId)
    if (resolvedItem.isFolder) {
      throw DocumentsProviderException.InvalidOperation("Cannot open a folder for writing.")
    }

    val writeId = generateId()
    val stagedFile = stateStore.stagedWritePayloadFile(writeId)
    stagedFile.parentFile?.mkdirs()

    if (truncate) {
      FileOutputStream(stagedFile).use { it.fd.sync() }
    } else {
      val existingPending = (stateStore.findPendingWriteForDocument(resolvedId)
        ?: stateStore.findPendingWriteForDocument(documentId))
        ?.let { stateStore.stagedWritePayloadFile(it.writeId) }
        ?.takeIf { it.isFile }
      if (existingPending != null) {
        existingPending.copyTo(stagedFile, overwrite = true)
      } else if (!isPendingNew) {
        val download = downloadAuthenticated(
          context = context,
          apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(resolvedId)}/download",
          destination = stagedFile
        )
        if (download.statusCode in 200..299) {
          val headerETag = DocumentMetadataHelper.normalizedStrongETag(download.headerValue("X-Outpost-Write-ETag"))
          if (headerETag != null) {
            baseWriteETag = headerETag
            stateStore.saveWriteETag(resolvedId, headerETag)
          }
          baseContentSha256 = DocumentsByteComparator.sha256Hex(stagedFile)
        } else {
          FileOutputStream(stagedFile).use { it.fd.sync() }
        }
      } else {
        FileOutputStream(stagedFile).use { it.fd.sync() }
      }
    }

    return StagedWriteSession(
      writeId = writeId,
      documentId = resolvedId,
      parentId = resolvedItem.parentId,
      fileName = resolvedItem.name,
      baseWriteETag = baseWriteETag,
      baseContentSha256 = baseContentSha256,
      isNewPendingDocument = isPendingNew,
      stagedFile = stagedFile,
      idempotencyKey = generateId(),
      instanceUrl = context.instanceUrl,
      userId = context.userId
    )
  }

  /**
   * Called from `ParcelFileDescriptor.OnCloseListener` after the caller finishes writing.
   * Persists the durable pending-write manifest, updates the local metadata cache, notifies
   * the parent folder, and enqueues WorkManager to upload even with Outpost closed.
   */
  fun commitWriteSession(session: StagedWriteSession): PendingDocumentWrite {
    val byteSize = if (session.stagedFile.isFile) session.stagedFile.length() else 0L
    val sha256Hex = if (session.stagedFile.isFile) DocumentsByteComparator.sha256Hex(session.stagedFile) else ""
    val now = clock()
    val pending = PendingDocumentWrite(
      writeId = session.writeId,
      documentId = session.documentId,
      parentId = session.parentId,
      fileName = session.fileName,
      baseWriteETag = session.baseWriteETag,
      isNewPendingDocument = session.isNewPendingDocument,
      byteSize = byteSize,
      sha256Hex = sha256Hex,
      idempotencyKey = session.idempotencyKey,
      instanceUrl = session.instanceUrl,
      userId = session.userId,
      createdAtMs = now
    )
    stateStore.savePendingWrite(
      record = pending,
      baseContentSha256 = session.baseContentSha256,
      activeInFlightMutationIds = inFlightMutationIds.toSet()
    )

    val existing = stateStore.getCachedItem(session.documentId)
    val updatedCacheItem = (existing ?: DriveDocumentItem(
      id = session.documentId,
      parentId = session.parentId,
      name = session.fileName,
      kind = "file"
    )).copy(
      sizeBytes = byteSize,
      modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(now)
    )
    stateStore.upsertItem(updatedCacheItem, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(
      session.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    )
    writeScheduler.enqueueUpload(pending.writeId)
    return pending
  }

  fun discardWriteSession(session: StagedWriteSession) {
    session.stagedFile.delete()
  }

  /**
   * Executed by `OutpostDocumentsUploadWorker` (WorkManager) completely independently of
   * the Outpost React Native app. Handles a single queued mutation by ID.
   */
  fun processPendingWrite(writeId: String): PendingWriteProcessResult = synchronized(queueProcessLock) {
    if (hasMutationPreconditionsCapability()) {
      stateStore.releaseCapabilityHeldMutations()
    }
    val mutation = stateStore.getPendingMutation(writeId)
      ?: return@synchronized PendingWriteProcessResult.Discarded("Pending mutation $writeId no longer exists.")

    val allMutations = stateStore.listPendingMutations()
    if (isMutationBlocked(mutation, allMutations)) {
      return@synchronized when (mutation.status) {
        PendingMutationStatus.HELD_SHARE_LINK -> PendingWriteProcessResult.HeldActiveShareLinks(
          mutationId = mutation.mutationId,
          activeShareCount = mutation.observedActiveShareCount,
          affectedItemCount = 1
        )
        PendingMutationStatus.HELD_CAPABILITY -> PendingWriteProcessResult.HeldCapabilityRequired(
          mutationId = mutation.mutationId,
          capability = DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY,
          message = CAPABILITY_PRECONDITIONS_NOTICE
        )
        PendingMutationStatus.PENDING -> PendingWriteProcessResult.RetryOffline(
          "Waiting on prerequisite mutation before replaying ${mutation.mutationId}."
        )
      }
    }

    processSingleMutationLocked(mutation)
  }

  /**
   * Drains all ready mutations in strict causal order while never blocking independent
   * subtrees behind a conflicted or Share-Link-held item (ADR-0039).
   */
  fun processPendingQueue(): PendingQueueDrainResult = synchronized(queueProcessLock) {
    if (hasMutationPreconditionsCapability()) {
      stateStore.releaseCapabilityHeldMutations()
    }
    var succeeded = 0
    var matchedRemote = 0
    var handedOffConflicts = 0
    var heldShareLinks = 0
    var heldCapability = 0
    var s3JobsRunning = 0
    var retryOffline = 0
    var discarded = 0
    var unauthenticated = false

    val skippedInPass = mutableSetOf<String>()
    while (true) {
      val snapshot = stateStore.listPendingMutations()
      val nextReady = snapshot.firstOrNull { m ->
        m.mutationId !in skippedInPass && !isMutationBlocked(m, snapshot)
      } ?: break

      when (val outcome = processSingleMutationLocked(nextReady)) {
        is PendingWriteProcessResult.Succeeded,
        is PendingWriteProcessResult.DeletedItem -> {
          succeeded += 1
        }
        is PendingWriteProcessResult.MatchedRemoteNoDuplicate -> {
          matchedRemote += 1
        }
        is PendingWriteProcessResult.HandedOffConflict -> {
          handedOffConflicts += 1
          skippedInPass.add(nextReady.mutationId)
        }
        is PendingWriteProcessResult.HeldActiveShareLinks -> {
          heldShareLinks += 1
          skippedInPass.add(nextReady.mutationId)
        }
        is PendingWriteProcessResult.HeldCapabilityRequired -> {
          heldCapability += 1
          skippedInPass.add(nextReady.mutationId)
        }
        is PendingWriteProcessResult.S3JobStillRunning -> {
          s3JobsRunning += 1
          skippedInPass.add(nextReady.mutationId)
        }
        is PendingWriteProcessResult.RetryOffline -> {
          retryOffline += 1
          break
        }
        is PendingWriteProcessResult.Discarded -> {
          discarded += 1
        }
        is PendingWriteProcessResult.Unauthenticated -> {
          unauthenticated = true
          break
        }
      }
    }

    val remaining = stateStore.listPendingMutations().size
    PendingQueueDrainResult(
      succeeded = succeeded,
      matchedRemote = matchedRemote,
      handedOffConflicts = handedOffConflicts,
      heldShareLinks = heldShareLinks,
      heldCapability = heldCapability,
      s3JobsRunning = s3JobsRunning,
      retryOffline = retryOffline,
      discarded = discarded,
      remaining = remaining,
      unauthenticated = unauthenticated
    )
  }

  /**
   * Lists offline Trash mutations currently held because of active Share Links (H6, L6).
   */
  fun listHeldTrashShareHolds(): List<HeldTrashShareHold> =
    stateStore.listPendingMutations()
      .filter { it.kind == DocumentMutationKind.ITEM_TRASH && it.status == PendingMutationStatus.HELD_SHARE_LINK }
      .map {
        HeldTrashShareHold(
          mutationId = it.mutationId,
          documentId = it.documentId,
          fileName = it.fileName,
          itemKind = it.itemKind,
          observedActiveShareCount = it.observedActiveShareCount,
          createdAtMs = it.createdAtMs
        )
      }

  /**
   * Confirms revoking the observed active Share Links for a held offline Trash mutation
   * and re-enqueues WorkManager so the delete completes cleanly (L6: non-blocking on uploads).
   */
  fun confirmPendingTrashShareHold(mutationId: String): Boolean {
    val existing = stateStore.getPendingMutation(mutationId) ?: return false
    if (existing.kind != DocumentMutationKind.ITEM_TRASH || existing.status != PendingMutationStatus.HELD_SHARE_LINK) {
      return false
    }
    val updated = existing.copy(
      status = PendingMutationStatus.PENDING,
      confirmedActiveShareCount = maxOf(existing.confirmedActiveShareCount, existing.observedActiveShareCount),
      idempotencyKey = generateId()
    )
    stateStore.updatePendingMutation(updated)
    writeScheduler.enqueueUpload(updated.mutationId)
    return true
  }

  /**
   * Cancels a held offline Trash mutation so the shared item stays intact (L6).
   */
  fun cancelPendingTrashShareHold(mutationId: String): Boolean {
    val existing = stateStore.getPendingMutation(mutationId) ?: return false
    if (existing.kind != DocumentMutationKind.ITEM_TRASH) return false
    stateStore.removePendingMutation(mutationId)
    val parentDocId = existing.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    stateStore.invalidateFolderFreshness(parentDocId)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    return true
  }

  private fun isMutationBlocked(
    mutation: PendingDocumentMutation,
    allMutations: List<PendingDocumentMutation>
  ): Boolean {
    if (mutation.status != PendingMutationStatus.PENDING) return true

    val resolvedDocId = stateStore.resolveIdOrOriginal(mutation.documentId) ?: mutation.documentId
    val resolvedParentId = mutation.parentId?.let { stateStore.resolveIdOrOriginal(it) ?: it }
    val resolvedTargetParentId = mutation.targetParentId?.let { stateStore.resolveIdOrOriginal(it) ?: it }

    // Unresolved pending IDs must wait for their creator mutation to finish.
    if (mutation.kind != DocumentMutationKind.FOLDER_CREATE &&
      mutation.kind != DocumentMutationKind.FILE_CREATE &&
      isPendingDocumentId(resolvedDocId)
    ) {
      return true
    }
    if (isPendingDocumentId(resolvedParentId) || isPendingDocumentId(resolvedTargetParentId)) {
      return true
    }

    val targetParentKey = normalizeParentKey(
      if (mutation.kind == DocumentMutationKind.ITEM_MOVE) resolvedTargetParentId else resolvedParentId
    )
    val targetName = mutation.fileName.trim().lowercase()

    for (earlier in allMutations) {
      if (earlier.mutationId == mutation.mutationId) continue
      val isEarlier = earlier.sequence < mutation.sequence ||
        (earlier.sequence == mutation.sequence && earlier.createdAtMs < mutation.createdAtMs) ||
        (earlier.sequence == mutation.sequence && earlier.createdAtMs == mutation.createdAtMs && earlier.mutationId < mutation.mutationId)
      if (!isEarlier) continue

      val earlierDocId = stateStore.resolveIdOrOriginal(earlier.documentId) ?: earlier.documentId

      // 1. Same item FIFO
      if (earlierDocId == resolvedDocId || earlier.documentId == mutation.documentId) {
        return true
      }

      // 2. Same parent/target folder create must finish first
      if ((earlier.kind == DocumentMutationKind.FOLDER_CREATE || earlier.kind == DocumentMutationKind.FILE_CREATE) &&
        (earlier.documentId == mutation.parentId || earlier.documentId == mutation.targetParentId ||
          earlierDocId == resolvedParentId || earlierDocId == resolvedTargetParentId)
      ) {
        return true
      }

      // 3. Vacating a (parent, name) slot before another item claims that name
      if (targetName.isNotEmpty() && (
          mutation.kind == DocumentMutationKind.FOLDER_CREATE ||
            mutation.kind == DocumentMutationKind.FILE_CREATE ||
            mutation.kind == DocumentMutationKind.ITEM_RENAME ||
            mutation.kind == DocumentMutationKind.ITEM_MOVE
          )
      ) {
        when (earlier.kind) {
          DocumentMutationKind.ITEM_RENAME -> {
            val earlierParent = normalizeParentKey(stateStore.resolveIdOrOriginal(earlier.parentId) ?: earlier.parentId)
            val prevName = earlier.previousName?.trim()?.lowercase().orEmpty()
            val nextName = earlier.fileName.trim().lowercase()
            if (earlierParent == targetParentKey && prevName == targetName && nextName != targetName) {
              return true
            }
          }
          DocumentMutationKind.ITEM_MOVE -> {
            val srcParent = normalizeParentKey(stateStore.resolveIdOrOriginal(earlier.sourceParentId) ?: earlier.sourceParentId)
            val dstParent = normalizeParentKey(stateStore.resolveIdOrOriginal(earlier.targetParentId) ?: earlier.targetParentId)
            if (srcParent == targetParentKey && dstParent != targetParentKey &&
              earlier.fileName.trim().lowercase() == targetName
            ) {
              return true
            }
          }
          DocumentMutationKind.ITEM_TRASH -> {
            val trashParent = normalizeParentKey(stateStore.resolveIdOrOriginal(earlier.parentId) ?: earlier.parentId)
            if (trashParent == targetParentKey && earlier.fileName.trim().lowercase() == targetName) {
              return true
            }
          }
          else -> {}
        }
      }

      // 4. Trashing a folder waits for mutations moving items OUT of it or modifying any
      //    direct or transitive descendant inside it (M8).
      if (mutation.kind == DocumentMutationKind.ITEM_TRASH && mutation.isFolder) {
        if (stateStore.isMutationInsideFolder(earlier, resolvedDocId) ||
          stateStore.isMutationInsideFolder(earlier, mutation.documentId)
        ) {
          return true
        }
      }
    }
    return false
  }

  private fun processSingleMutationLocked(mutation: PendingDocumentMutation): PendingWriteProcessResult {
    val context = try {
      requireWriteEnabledBlocking()
    } catch (_: DocumentsProviderException.AuthenticationRequired) {
      clearState()
      return PendingWriteProcessResult.Unauthenticated
    } catch (_: DocumentsProviderException.ReadOnlyServer) {
      return PendingWriteProcessResult.RetryOffline("Server does not advertise drive_write_etag.")
    } catch (e: DocumentsProviderException.ServerUnreachable) {
      return PendingWriteProcessResult.RetryOffline(e.message ?: "Offline")
    }

    val currentOrigin = DocumentsInstanceUrlResolver.normalizeOrigin(context.instanceUrl)
    val pendingOrigin = DocumentsInstanceUrlResolver.normalizeOrigin(mutation.instanceUrl)
    val userMatches = mutation.userId == null || context.userId == null || mutation.userId == context.userId
    if (currentOrigin != pendingOrigin || !userMatches) {
      stateStore.removePendingMutation(mutation.mutationId)
      return PendingWriteProcessResult.Discarded("Account or instance mismatch.")
    }

    val requiresPreconditionsCap = mutation.kind == DocumentMutationKind.ITEM_RENAME ||
      mutation.kind == DocumentMutationKind.ITEM_MOVE ||
      mutation.kind == DocumentMutationKind.ITEM_TRASH
    if (requiresPreconditionsCap && !hasMutationPreconditionsCapability()) {
      stateStore.updatePendingMutation(mutation.copy(status = PendingMutationStatus.HELD_CAPABILITY))
      return PendingWriteProcessResult.HeldCapabilityRequired(
        mutationId = mutation.mutationId,
        capability = DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY,
        message = CAPABILITY_PRECONDITIONS_NOTICE
      )
    }

    inFlightMutationIds.add(mutation.mutationId)
    return try {
      when (mutation.kind) {
        DocumentMutationKind.FOLDER_CREATE -> replayFolderCreate(mutation, context)
        DocumentMutationKind.FILE_CREATE -> replayFileCreate(mutation, context)
        DocumentMutationKind.FILE_EDIT -> replayFileEdit(mutation, context)
        DocumentMutationKind.ITEM_RENAME -> replayItemRename(mutation, context)
        DocumentMutationKind.ITEM_MOVE -> replayItemMove(mutation, context)
        DocumentMutationKind.ITEM_TRASH -> replayItemTrash(mutation, context)
      }
    } catch (e: Throwable) {
      when {
        e is DocumentsProviderException.AuthenticationRequired -> {
          clearState()
          PendingWriteProcessResult.Unauthenticated
        }
        e is DocumentsProviderException.StorageJobConflict ->
          PendingWriteProcessResult.RetryOffline(e.message ?: "Another Drive storage job is running.")
        e is MissingUserIdForConflictHandoff ->
          PendingWriteProcessResult.RetryOffline(e.message ?: "Waiting for signed-in userId.")
        DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e) ->
          PendingWriteProcessResult.RetryOffline(e.message ?: "Network unavailable.")
        e is DocumentsProviderException.HttpError && isRetryableHttpStatus(e.statusCode) ->
          PendingWriteProcessResult.RetryOffline(e.message ?: "Temporary server error (${e.statusCode}).")
        e is DocumentsProviderException.HttpError && e.statusCode in 400..499 && !mutation.isFileWrite -> {
          stateStore.removePendingMutation(mutation.mutationId)
          if (mutation.kind == DocumentMutationKind.FOLDER_CREATE && isPendingDocumentId(mutation.documentId)) {
            handOffOrphanedDependents(mutation.documentId, context)
          }
          PendingWriteProcessResult.Discarded(e.message ?: "Mutation rejected (${e.statusCode}).")
        }
        e is DocumentsProviderException.InvalidName ||
          e is DocumentsProviderException.InvalidOperation -> {
          stateStore.removePendingMutation(mutation.mutationId)
          PendingWriteProcessResult.Discarded(e.message ?: "Invalid mutation.")
        }
        else -> {
          // Never silently delete user edits on unexpected transient errors (H1).
          PendingWriteProcessResult.RetryOffline(e.message ?: "Temporary failure replaying mutation.")
        }
      }
    } finally {
      inFlightMutationIds.remove(mutation.mutationId)
    }
  }

  private fun replayFolderCreate(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val resolvedParent = resolveRemoteParentId(mutation.parentId)
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    // Always resend the exact identical body with the original Idempotency-Key so server
    // idempotency replays cleanly without 422 idempotency_key_reused (H2).
    val payload = JSONObject().apply {
      put("name", mutation.fileName)
      if (resolvedParent != null) put("parent_id", resolvedParent)
    }.toString().toByteArray(Charsets.UTF_8)

    val response = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/items/folders",
        extraHeaders = mapOf(
          "Content-Type" to "application/json",
          "Idempotency-Key" to mutation.idempotencyKey
        ),
        body = payload
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        stateStore.updatePendingMutation(mutation.copy(createDispatched = true))
      }
      throw e
    }

    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (isRetryableHttpStatus(response.statusCode)) {
      stateStore.updatePendingMutation(mutation.copy(createDispatched = true))
      throw DocumentsProviderException.ServerUnreachable("Temporary server error creating folder (${response.statusCode}).")
    }
    if (response.statusCode == 404 || response.statusCode == 410) {
      val handed = handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = DocumentMutationKind.FOLDER_CREATE.wireName,
        itemId = mutation.documentId,
        itemKind = "folder",
        itemName = mutation.fileName,
        parentId = resolvedParent,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        mutationId = mutation.mutationId,
        remoteItem = null,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      handOffOrphanedDependents(mutation.documentId, context)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }

    if (isNameCollision409(response)) {
      val existingNameHint = extractJsonString(response.body, "existing_name")
      val remote = findRemoteItemByNameInParent(resolvedParent, mutation.fileName, existingNameHint, context)
      if (remote != null && remote.isFolder && mutation.createDispatched) {
        stateStore.propagateMutationCompletion(
          localId = mutation.documentId,
          serverId = remote.id,
          updatedName = remote.name,
          updatedParentId = remote.parentId,
          excludeMutationId = mutation.mutationId
        )
        stateStore.removePendingMutation(mutation.mutationId)
        if (isPendingDocumentId(mutation.documentId)) {
          stateStore.removeItem(mutation.documentId)
        }
        stateStore.upsertItem(remote, addToParentListing = true)
        changeNotifier.notifyChildDocumentsChanged(parentDocId)
        return PendingWriteProcessResult.Succeeded(remote)
      }
      val handed = handOffConflict(
        conflictKind = "name_collision",
        mutationKind = DocumentMutationKind.FOLDER_CREATE.wireName,
        itemId = mutation.documentId,
        itemKind = remote?.kind ?: "folder",
        itemName = mutation.fileName,
        itemPath = remote?.path,
        parentId = resolvedParent,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        mutationId = mutation.mutationId,
        remoteItem = remote,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      handOffOrphanedDependents(mutation.documentId, context)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }

    if (response.statusCode !in 200..299) {
      throw mapHttpError(response)
    }

    val created = parseDriveItem(response.body)
    stateStore.propagateMutationCompletion(
      localId = mutation.documentId,
      serverId = created.id,
      updatedName = created.name,
      updatedParentId = created.parentId,
      excludeMutationId = mutation.mutationId
    )
    stateStore.removePendingMutation(mutation.mutationId)
    if (isPendingDocumentId(mutation.documentId)) {
      stateStore.removeItem(mutation.documentId)
    }
    stateStore.upsertItem(created, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    return PendingWriteProcessResult.Succeeded(created)
  }

  private fun replayFileCreate(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val payloadFile = stateStore.stagedWritePayloadFile(mutation.mutationId)
    if (!payloadFile.isFile) {
      stateStore.removePendingMutation(mutation.mutationId)
      return PendingWriteProcessResult.Discarded("Staged payload missing for ${mutation.mutationId}.")
    }

    val resolvedParent = resolveRemoteParentId(mutation.parentId)
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val byteSize = payloadFile.length()

    if (byteSize > simpleUploadThresholdBytes) {
      val outcome = tusUploader.uploadViaTus(
        DocumentsTusUploadRequest(
          transferId = generateId(),
          instanceUrl = context.instanceUrl,
          sourceFile = payloadFile,
          fileName = mutation.fileName,
          parentId = resolvedParent,
          byteSize = byteSize,
          collision = null,
          ifMatch = null,
          idempotencyKey = mutation.idempotencyKey,
          ownerProcess = TransferProcess.FILE_PROVIDER
        )
      )
      return when (outcome) {
        is DocumentsTusUploadOutcome.NameCollision -> resolveCreate409Collision(
          mutation = mutation,
          resolvedParent = resolvedParent,
          existingNameHint = outcome.existingName,
          localFile = payloadFile,
          context = context
        )
        is DocumentsTusUploadOutcome.StorageJobConflict ->
          throw DocumentsProviderException.StorageJobConflict(outcome.message)
        else -> {
          val uploaded = handleTusOutcome(
            outcome = outcome,
            fallbackId = null,
            parentId = resolvedParent,
            fileName = mutation.fileName,
            byteSize = byteSize,
            context = context
          )
          completeFileCreate(mutation, uploaded, parentDocId)
        }
      }
    }

    val query = buildList {
      add("name" to mutation.fileName)
      if (resolvedParent != null) add("parent_id" to resolvedParent)
    }
    val response = uploadAuthenticated(
      context = context,
      apiPath = "/api/v1/drive/items/upload",
      queryParams = query,
      extraHeaders = mapOf(
        "Content-Type" to "application/octet-stream",
        "Idempotency-Key" to mutation.idempotencyKey
      ),
      sourceFile = payloadFile
    )
    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (response.statusCode == 404 || response.statusCode == 410) {
      val localSha = mutation.sha256Hex.trim().lowercase().ifEmpty {
        DocumentsByteComparator.sha256Hex(payloadFile)
      }
      val handed = handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = DocumentMutationKind.FILE_CREATE.wireName,
        itemId = mutation.documentId,
        itemKind = "file",
        itemName = mutation.fileName,
        parentId = resolvedParent,
        mimeType = mutation.mimeType,
        idempotencyKey = mutation.idempotencyKey,
        localFile = payloadFile,
        localSha256 = localSha,
        localModifiedAtMs = mutation.createdAtMs,
        mutationId = mutation.mutationId,
        remoteItem = null,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      handOffOrphanedDependents(mutation.documentId, context)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }
    if (isNameCollision409(response)) {
      val existingNameHint = extractJsonString(response.body, "existing_name")
      return resolveCreate409Collision(
        mutation = mutation,
        resolvedParent = resolvedParent,
        existingNameHint = existingNameHint,
        localFile = payloadFile,
        context = context
      )
    }
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response)
    }
    val uploaded = decodeUploadItem(response)
    return completeFileCreate(mutation, uploaded, parentDocId)
  }

  private fun completeFileCreate(
    mutation: PendingDocumentMutation,
    uploaded: DriveDocumentItem,
    parentDocId: String
  ): PendingWriteProcessResult.Succeeded {
    stateStore.propagateMutationCompletion(
      localId = mutation.documentId,
      serverId = uploaded.id,
      updatedWriteETag = uploaded.writeETag,
      updatedName = uploaded.name,
      updatedParentId = uploaded.parentId,
      updatedContentSha256 = uploaded.contentSha256 ?: mutation.sha256Hex.takeIf { it.isNotBlank() },
      excludeMutationId = mutation.mutationId
    )
    stateStore.removePendingMutation(mutation.mutationId)
    if (isPendingDocumentId(mutation.documentId)) {
      stateStore.removeItem(mutation.documentId)
    }
    stateStore.upsertItem(uploaded, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    return PendingWriteProcessResult.Succeeded(uploaded)
  }

  private fun resolveCreate409Collision(
    mutation: PendingDocumentMutation,
    resolvedParent: String?,
    existingNameHint: String?,
    localFile: File,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val localSha = mutation.sha256Hex.trim().lowercase().ifEmpty {
      DocumentsByteComparator.sha256Hex(localFile)
    }
    val remote = findRemoteItemByNameInParent(resolvedParent, mutation.fileName, existingNameHint, context)
    if (remote != null && !remote.isFolder) {
      val remoteSha = remote.contentSha256?.trim()?.lowercase()
      if (!remoteSha.isNullOrEmpty() && remoteSha == localSha) {
        stateStore.propagateMutationCompletion(
          localId = mutation.documentId,
          serverId = remote.id,
          updatedWriteETag = remote.writeETag,
          updatedName = remote.name,
          updatedParentId = remote.parentId,
          updatedContentSha256 = remoteSha,
          excludeMutationId = mutation.mutationId
        )
        stateStore.removePendingMutation(mutation.mutationId)
        if (isPendingDocumentId(mutation.documentId)) {
          stateStore.removeItem(mutation.documentId)
        }
        stateStore.upsertItem(remote, addToParentListing = true)
        changeNotifier.notifyChildDocumentsChanged(parentDocId)
        return PendingWriteProcessResult.MatchedRemoteNoDuplicate(remote)
      }

      val compareFile = stateStore.allocateDownloadTempFile("conflict-409-${generateId()}")
      try {
        val download = downloadAuthenticated(
          context = context,
          apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(remote.id)}/download",
          destination = compareFile
        )
        if (isRetryableHttpStatus(download.statusCode)) {
          throw DocumentsProviderException.ServerUnreachable("Temporary error downloading conflicting file (${download.statusCode}).")
        }
        val downloaded = if (download.statusCode in 200..299 && download.file != null) download.file else null
        val headerETag = DocumentMetadataHelper.normalizedStrongETag(download.headerValue("X-Outpost-Write-ETag"))
        val mergedRemote = if (headerETag != null) remote.copy(writeETag = headerETag) else remote
        if (downloaded != null && DocumentsByteComparator.filesHaveIdenticalContents(localFile, downloaded)) {
          stateStore.propagateMutationCompletion(
            localId = mutation.documentId,
            serverId = mergedRemote.id,
            updatedWriteETag = mergedRemote.writeETag,
            updatedName = mergedRemote.name,
            updatedParentId = mergedRemote.parentId,
            updatedContentSha256 = localSha,
            excludeMutationId = mutation.mutationId
          )
          stateStore.removePendingMutation(mutation.mutationId)
          if (isPendingDocumentId(mutation.documentId)) {
            stateStore.removeItem(mutation.documentId)
          }
          stateStore.upsertItem(mergedRemote, addToParentListing = true)
          changeNotifier.notifyChildDocumentsChanged(parentDocId)
          return PendingWriteProcessResult.MatchedRemoteNoDuplicate(mergedRemote)
        }

        // Genuine divergence on offline create: hand off name_collision and NEVER map
        // the pending local ID to the unrelated server file!
        val handed = handOffConflict(
          conflictKind = "name_collision",
          mutationKind = DocumentMutationKind.FILE_CREATE.wireName,
          itemId = mutation.documentId,
          itemKind = "file",
          itemName = mutation.fileName,
          itemPath = mergedRemote.path,
          parentId = resolvedParent,
          mimeType = mutation.mimeType ?: mergedRemote.mimeType,
          idempotencyKey = mutation.idempotencyKey,
          localFile = localFile,
          localSha256 = localSha,
          localModifiedAtMs = mutation.createdAtMs,
          mutationId = mutation.mutationId,
          remoteItem = mergedRemote,
          serverFile = downloaded,
          context = context
        )
        stateStore.removePendingMutation(mutation.mutationId)
        handOffOrphanedDependents(mutation.documentId, context)
        changeNotifier.notifyChildDocumentsChanged(parentDocId)
        return handed
      } finally {
        compareFile.delete()
      }
    }

    val handed = handOffConflict(
      conflictKind = "name_collision",
      mutationKind = DocumentMutationKind.FILE_CREATE.wireName,
      itemId = mutation.documentId,
      itemKind = "file",
      itemName = mutation.fileName,
      itemPath = remote?.path,
      parentId = resolvedParent,
      mimeType = mutation.mimeType,
      idempotencyKey = mutation.idempotencyKey,
      localFile = localFile,
      localSha256 = localSha,
      localModifiedAtMs = mutation.createdAtMs,
      mutationId = mutation.mutationId,
      remoteItem = remote,
      context = context
    )
    stateStore.removePendingMutation(mutation.mutationId)
    handOffOrphanedDependents(mutation.documentId, context)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    return handed
  }

  /**
   * When an offline `FOLDER_CREATE` or `FILE_CREATE` (`pending:...`) fails or is handed off
   * as a conflict with no server ID mapping, cascade-hand off any queued child/dependent
   * mutations referencing that unresolved ID (including staged file bytes!) so nothing is
   * permanently stranded silently in the queue (H3).
   */
  private fun handOffOrphanedDependents(
    failedLocalId: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ) {
    if (!isPendingDocumentId(failedLocalId)) return
    val failedIds = mutableSetOf(failedLocalId)
    var madeProgress = true
    while (madeProgress) {
      madeProgress = false
      for (m in stateStore.listPendingMutations()) {
        val referencesFailed = m.documentId in failedIds ||
          m.parentId in failedIds ||
          m.targetParentId in failedIds
        if (!referencesFailed) continue
        val stagedFile = if (m.isFileWrite) stateStore.stagedWritePayloadFile(m.mutationId).takeIf { it.isFile } else null
        val localSha = stagedFile?.let {
          m.sha256Hex.trim().lowercase().ifEmpty { DocumentsByteComparator.sha256Hex(it) }
        }
        handOffConflict(
          conflictKind = "name_collision",
          mutationKind = m.kind.wireName,
          itemId = m.documentId,
          itemKind = m.itemKind,
          itemName = m.fileName,
          parentId = m.parentId?.takeUnless { isPendingDocumentId(it) },
          destinationId = m.targetParentId?.takeUnless { isPendingDocumentId(it) },
          previousName = m.previousName,
          mimeType = m.mimeType,
          idempotencyKey = m.idempotencyKey,
          localFile = stagedFile,
          localSha256 = localSha,
          localModifiedAtMs = m.createdAtMs,
          baseWriteETag = m.baseWriteETag,
          mutationId = m.mutationId,
          remoteItem = null,
          context = context
        )
        stateStore.removePendingMutation(m.mutationId)
        if (isPendingDocumentId(m.documentId)) {
          failedIds.add(m.documentId)
        }
        madeProgress = true
      }
    }
  }

  private fun replayFileEdit(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val payloadFile = stateStore.stagedWritePayloadFile(mutation.mutationId)
    if (!payloadFile.isFile) {
      stateStore.removePendingMutation(mutation.mutationId)
      return PendingWriteProcessResult.Discarded("Staged payload missing for ${mutation.mutationId}.")
    }

    val resolvedDocId = stateStore.resolveIdOrOriginal(mutation.documentId) ?: mutation.documentId
    val resolvedParent = resolveRemoteParentId(mutation.parentId)
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val baseETag = mutation.baseWriteETag
    // When an edit has no base write_etag, compare against live remote via resolve412Conflict
    // (self-heals identical bytes or hands off version_conflict / edit_vs_remote_delete) rather
    // than uploading create-only and losing bytes on 409 (M1).
    val result = if (baseETag == null) {
      resolve412Conflict(
        mutation = mutation,
        documentId = resolvedDocId,
        parentId = resolvedParent,
        fileName = mutation.fileName,
        baseWriteETag = null,
        localFile = payloadFile,
        localSha256 = mutation.sha256Hex,
        localModifiedAtMs = mutation.createdAtMs,
        idempotencyKey = mutation.idempotencyKey,
        context = context
      )
    } else {
      replaceFileWithConflictHandling(
        mutation = mutation,
        documentId = resolvedDocId,
        parentId = resolvedParent,
        fileName = mutation.fileName,
        ifMatch = baseETag,
        sourceFile = payloadFile,
        localSha256 = mutation.sha256Hex,
        localModifiedAtMs = mutation.createdAtMs,
        idempotencyKey = mutation.idempotencyKey,
        context = context
      )
    }
    when (result) {
      is PendingWriteProcessResult.Succeeded -> {
        stateStore.propagateMutationCompletion(
          localId = mutation.documentId,
          serverId = result.item.id,
          updatedWriteETag = result.item.writeETag,
          updatedName = result.item.name,
          updatedParentId = result.item.parentId,
          updatedContentSha256 = result.item.contentSha256 ?: mutation.sha256Hex.takeIf { it.isNotBlank() },
          excludeMutationId = mutation.mutationId
        )
        stateStore.removePendingMutation(mutation.mutationId)
      }
      is PendingWriteProcessResult.MatchedRemoteNoDuplicate -> {
        stateStore.propagateMutationCompletion(
          localId = mutation.documentId,
          serverId = result.item.id,
          updatedWriteETag = result.item.writeETag,
          updatedName = result.item.name,
          updatedParentId = result.item.parentId,
          updatedContentSha256 = result.item.contentSha256 ?: mutation.sha256Hex.takeIf { it.isNotBlank() },
          excludeMutationId = mutation.mutationId
        )
        stateStore.removePendingMutation(mutation.mutationId)
      }
      is PendingWriteProcessResult.HandedOffConflict -> {
        stateStore.removePendingMutation(mutation.mutationId)
      }
      else -> {}
    }
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    return result
  }

  private fun replayItemRename(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val serverId = stateStore.resolveIdOrOriginal(mutation.documentId) ?: mutation.documentId
    val resolvedParent = resolveRemoteParentId(mutation.parentId)
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    if (!mutation.pendingJobId.isNullOrBlank()) {
      return finishS3MutationJob(mutation, serverId, parentDocId, null, context)
    }

    val headers = linkedMapOf(
      "Content-Type" to "application/json",
      "Idempotency-Key" to mutation.idempotencyKey
    )
    if (!mutation.isFolder && !mutation.baseWriteETag.isNullOrBlank()) {
      headers["If-Match"] = mutation.baseWriteETag
    }
    val body = JSONObject().put("name", mutation.fileName).toString().toByteArray(Charsets.UTF_8)
    val response = sendAuthenticated(
      context = context,
      method = "PATCH",
      apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(serverId)}",
      extraHeaders = headers,
      body = body
    )

    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      val tracked = mutation.copy(pendingJobId = jobId, jobMissingRetries = 0)
      stateStore.updatePendingMutation(tracked)
      return finishS3MutationJob(tracked, serverId, parentDocId, null, context)
    }
    if (response.statusCode == 404 || response.statusCode == 410) {
      val handed = handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = DocumentMutationKind.ITEM_RENAME.wireName,
        itemId = serverId,
        itemKind = mutation.itemKind,
        itemName = mutation.fileName,
        parentId = resolvedParent,
        previousName = mutation.previousName,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        baseWriteETag = mutation.baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = null,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }
    if (response.statusCode == 412 || isNameCollision409(response)) {
      val remote = fetchRemoteItemForConflict(serverId, context)
      if (response.statusCode == 412 && tryRecoverPathEtagShift(mutation, remote, context)) {
        val refreshedMutation = stateStore.getPendingMutation(mutation.mutationId)!!
        return replayItemRename(refreshedMutation, context)
      }
      val handed = handOffConflict(
        conflictKind = if (response.statusCode == 409) "name_collision" else "version_conflict",
        mutationKind = DocumentMutationKind.ITEM_RENAME.wireName,
        itemId = serverId,
        itemKind = mutation.itemKind,
        itemName = mutation.fileName,
        itemPath = remote?.path,
        parentId = remote?.parentId ?: resolvedParent,
        previousName = mutation.previousName,
        mimeType = remote?.mimeType ?: mutation.mimeType,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        baseWriteETag = mutation.baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = remote,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = serverId)
    }

    val renamed = decodeItemWithHeaderETag(response)
    stateStore.propagateMutationCompletion(
      localId = mutation.documentId,
      serverId = renamed.id,
      updatedWriteETag = renamed.writeETag,
      updatedName = renamed.name,
      updatedParentId = renamed.parentId,
      updatedContentSha256 = renamed.contentSha256,
      excludeMutationId = mutation.mutationId
    )
    stateStore.removePendingMutation(mutation.mutationId)
    stateStore.upsertItem(renamed, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(renamed.normalizedParentDocumentId)
    return PendingWriteProcessResult.Succeeded(renamed)
  }

  private fun replayItemMove(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val serverId = stateStore.resolveIdOrOriginal(mutation.documentId) ?: mutation.documentId
    val resolvedSourceParent = resolveRemoteParentId(mutation.sourceParentId ?: mutation.parentId)
    val resolvedTargetParent = resolveRemoteParentId(mutation.targetParentId)
    val sourceDocId = resolvedSourceParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val targetDocId = resolvedTargetParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    if (!mutation.pendingJobId.isNullOrBlank()) {
      return finishS3MutationJob(mutation, serverId, sourceDocId, targetDocId, context)
    }

    val bodyObj = JSONObject().apply {
      put("item_ids", JSONArray(listOf(serverId)))
      put("operation", "move")
      if (resolvedTargetParent != null) put("destination_id", resolvedTargetParent)
      if (!mutation.isFolder && !mutation.baseWriteETag.isNullOrBlank()) {
        put("expected_write_etag", JSONObject().put(serverId, mutation.baseWriteETag))
      }
    }
    val response = sendAuthenticated(
      context = context,
      method = "POST",
      apiPath = "/api/v1/drive/items/transfer",
      extraHeaders = mapOf(
        "Content-Type" to "application/json",
        "Idempotency-Key" to mutation.idempotencyKey
      ),
      body = bodyObj.toString().toByteArray(Charsets.UTF_8)
    )

    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      val tracked = mutation.copy(pendingJobId = jobId, jobMissingRetries = 0)
      stateStore.updatePendingMutation(tracked)
      return finishS3MutationJob(tracked, serverId, sourceDocId, targetDocId, context)
    }
    if (response.statusCode == 404 || response.statusCode == 410) {
      val handed = handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = DocumentMutationKind.ITEM_MOVE.wireName,
        itemId = serverId,
        itemKind = mutation.itemKind,
        itemName = mutation.fileName,
        parentId = resolvedSourceParent,
        destinationId = resolvedTargetParent,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        baseWriteETag = mutation.baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = null,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      changeNotifier.notifyChildDocumentsChanged(sourceDocId)
      changeNotifier.notifyChildDocumentsChanged(targetDocId)
      return handed
    }
    if (response.statusCode == 412 || isNameCollision409(response)) {
      val remote = fetchRemoteItemForConflict(serverId, context)
      if (response.statusCode == 412 && tryRecoverPathEtagShift(mutation, remote, context)) {
        val refreshedMutation = stateStore.getPendingMutation(mutation.mutationId)!!
        return replayItemMove(refreshedMutation, context)
      }
      val handed = handOffConflict(
        conflictKind = if (response.statusCode == 409) "name_collision" else "move_conflict",
        mutationKind = DocumentMutationKind.ITEM_MOVE.wireName,
        itemId = serverId,
        itemKind = mutation.itemKind,
        itemName = mutation.fileName,
        itemPath = remote?.path,
        parentId = resolvedSourceParent,
        destinationId = resolvedTargetParent,
        mimeType = remote?.mimeType ?: mutation.mimeType,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        baseWriteETag = mutation.baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = remote,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      changeNotifier.notifyChildDocumentsChanged(sourceDocId)
      changeNotifier.notifyChildDocumentsChanged(targetDocId)
      return handed
    }
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = serverId)
    }

    val moved = parseTransferFirstItem(response.body)
      ?: DriveDocumentItem(
        id = serverId,
        parentId = resolvedTargetParent,
        name = mutation.fileName,
        kind = mutation.itemKind
      )
    stateStore.propagateMutationCompletion(
      localId = mutation.documentId,
      serverId = moved.id,
      updatedWriteETag = moved.writeETag,
      updatedName = moved.name,
      updatedParentId = moved.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      updatedContentSha256 = moved.contentSha256,
      excludeMutationId = mutation.mutationId
    )
    stateStore.removePendingMutation(mutation.mutationId)
    stateStore.moveItemInCache(serverId, sourceDocId, targetDocId, moved)
    changeNotifier.notifyChildDocumentsChanged(sourceDocId)
    changeNotifier.notifyChildDocumentsChanged(targetDocId)
    return PendingWriteProcessResult.Succeeded(moved)
  }

  private fun replayItemTrash(
    mutation: PendingDocumentMutation,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val serverId = stateStore.resolveIdOrOriginal(mutation.documentId) ?: mutation.documentId
    val resolvedParent = resolveRemoteParentId(mutation.parentId)
    val parentDocId = resolvedParent ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    if (!mutation.pendingJobId.isNullOrBlank()) {
      return finishS3MutationJob(mutation, serverId, parentDocId, null, context)
    }

    // 1. Check POST /api/v1/drive/trash/impact before revoking any active Share Links.
    val impactResponse = sendAuthenticated(
      context = context,
      method = "POST",
      apiPath = "/api/v1/drive/trash/impact",
      extraHeaders = mapOf("Content-Type" to "application/json"),
      body = JSONObject().put("item_ids", JSONArray(listOf(serverId))).toString().toByteArray(Charsets.UTF_8)
    )
    if (isStorageJobConflict(impactResponse)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (impactResponse.statusCode == 404 || impactResponse.statusCode == 410) {
      stateStore.removePendingMutation(mutation.mutationId)
      stateStore.removeItem(serverId)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return PendingWriteProcessResult.DeletedItem(serverId)
    }
    if (impactResponse.statusCode !in 200..299) {
      throw mapHttpError(impactResponse, documentId = serverId)
    }
    val impactJson = runCatching { JSONObject(impactResponse.body.toString(Charsets.UTF_8)) }.getOrNull()
    val activeShares = impactJson?.optInt("active_share_count", 0)?.coerceAtLeast(0) ?: 0
    val affectedItems = impactJson?.optInt("affected_item_count", 0)?.coerceAtLeast(0) ?: 0
    if (activeShares > mutation.confirmedActiveShareCount) {
      stateStore.updatePendingMutation(
        mutation.copy(
          status = PendingMutationStatus.HELD_SHARE_LINK,
          observedActiveShareCount = activeShares
        )
      )
      stateStore.invalidateFolderFreshness(parentDocId)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return PendingWriteProcessResult.HeldActiveShareLinks(
        mutationId = mutation.mutationId,
        activeShareCount = activeShares,
        affectedItemCount = affectedItems
      )
    }

    // 2. Post Trash-only delete with expected_write_etag (files only) and Idempotency-Key.
    val trashObj = JSONObject().apply {
      put("item_ids", JSONArray(listOf(serverId)))
      if (!mutation.isFolder && !mutation.baseWriteETag.isNullOrBlank()) {
        put("expected_write_etag", JSONObject().put(serverId, mutation.baseWriteETag))
      }
    }
    val response = sendAuthenticated(
      context = context,
      method = "POST",
      apiPath = "/api/v1/drive/trash",
      extraHeaders = mapOf(
        "Content-Type" to "application/json",
        "Idempotency-Key" to mutation.idempotencyKey
      ),
      body = trashObj.toString().toByteArray(Charsets.UTF_8)
    )

    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (response.statusCode == 404 || response.statusCode == 410 || response.statusCode == 204 || response.statusCode == 200) {
      stateStore.removePendingMutation(mutation.mutationId)
      stateStore.removeItem(serverId)
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return PendingWriteProcessResult.DeletedItem(serverId)
    }
    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      val tracked = mutation.copy(pendingJobId = jobId, jobMissingRetries = 0)
      stateStore.updatePendingMutation(tracked)
      return finishS3MutationJob(tracked, serverId, parentDocId, null, context)
    }
    if (response.statusCode == 412) {
      val remote = fetchRemoteItemForConflict(serverId, context)
      if (tryRecoverPathEtagShift(mutation, remote, context)) {
        val refreshedMutation = stateStore.getPendingMutation(mutation.mutationId)!!
        return replayItemTrash(refreshedMutation, context)
      }
      val handed = handOffConflict(
        conflictKind = "trash_conflict",
        mutationKind = DocumentMutationKind.ITEM_TRASH.wireName,
        itemId = serverId,
        itemKind = mutation.itemKind,
        itemName = remote?.name ?: mutation.fileName,
        itemPath = remote?.path,
        parentId = remote?.parentId ?: resolvedParent,
        mimeType = remote?.mimeType ?: mutation.mimeType,
        idempotencyKey = mutation.idempotencyKey,
        localModifiedAtMs = mutation.createdAtMs,
        baseWriteETag = mutation.baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = remote,
        context = context
      )
      stateStore.removePendingMutation(mutation.mutationId)
      if (remote != null) {
        stateStore.upsertItem(remote, addToParentListing = true)
      }
      changeNotifier.notifyChildDocumentsChanged(parentDocId)
      return handed
    }

    throw mapHttpError(response, documentId = serverId)
  }

  private fun finishS3MutationJob(
    mutation: PendingDocumentMutation,
    serverId: String,
    sourceParentDocId: String,
    targetParentDocId: String?,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val jobId = mutation.pendingJobId ?: return PendingWriteProcessResult.Discarded("Missing S3 job ID.")
    val outcome = try {
      pollJob(jobId, context)
    } catch (_: DocumentsProviderException.NotFound) {
      // Job record temporarily missing or pruned (M5): retry up to 3 times before inspecting
      // the target item itself so we never silently discard a completed or still-needed op.
      val nextRetries = mutation.jobMissingRetries + 1
      if (nextRetries < 3) {
        stateStore.updatePendingMutation(mutation.copy(jobMissingRetries = nextRetries))
        return PendingWriteProcessResult.RetryOffline("Storage job $jobId not found yet; retrying.")
      }
      val remote = fetchRemoteItemForConflict(serverId, context)
      if (mutation.kind == DocumentMutationKind.ITEM_TRASH && remote == null) {
        stateStore.removePendingMutation(mutation.mutationId)
        stateStore.removeItem(serverId)
        changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
        return PendingWriteProcessResult.DeletedItem(serverId)
      }
      val targetRemoteParent = resolveRemoteParentId(mutation.targetParentId)
      val alreadyApplied = when (mutation.kind) {
        DocumentMutationKind.ITEM_RENAME -> remote != null && remote.name == mutation.fileName
        DocumentMutationKind.ITEM_MOVE -> remote != null && remote.parentId == targetRemoteParent
        else -> false
      }
      if (alreadyApplied && remote != null) {
        stateStore.propagateMutationCompletion(
          localId = mutation.documentId,
          serverId = remote.id,
          updatedWriteETag = remote.writeETag,
          updatedName = remote.name,
          updatedParentId = remote.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID,
          updatedContentSha256 = remote.contentSha256,
          excludeMutationId = mutation.mutationId
        )
        stateStore.removePendingMutation(mutation.mutationId)
        if (mutation.kind == DocumentMutationKind.ITEM_MOVE && targetParentDocId != null) {
          stateStore.moveItemInCache(serverId, sourceParentDocId, targetParentDocId, remote)
          changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
          changeNotifier.notifyChildDocumentsChanged(targetParentDocId)
        } else {
          stateStore.upsertItem(remote, addToParentListing = true)
          changeNotifier.notifyChildDocumentsChanged(remote.normalizedParentDocumentId)
        }
        return PendingWriteProcessResult.Succeeded(remote)
      }
      // Reset job tracking with a fresh Idempotency-Key and retry cleanly.
      stateStore.updatePendingMutation(
        mutation.copy(pendingJobId = null, jobMissingRetries = 0, idempotencyKey = generateId())
      )
      return PendingWriteProcessResult.RetryOffline("Storage job $jobId expired before completion; replaying.")
    } catch (e: DocumentsProviderException.JobFailed) {
      val errLower = (e.message ?: "").lowercase()
      val cleared = mutation.copy(pendingJobId = null, jobMissingRetries = 0, idempotencyKey = generateId())
      if (errLower.contains("share link") && mutation.kind == DocumentMutationKind.ITEM_TRASH) {
        stateStore.updatePendingMutation(cleared.copy(status = PendingMutationStatus.HELD_SHARE_LINK, observedActiveShareCount = maxOf(1, cleared.observedActiveShareCount)))
        stateStore.invalidateFolderFreshness(sourceParentDocId)
        changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
        return PendingWriteProcessResult.HeldActiveShareLinks(
          mutationId = mutation.mutationId,
          activeShareCount = maxOf(1, cleared.observedActiveShareCount),
          affectedItemCount = 1
        )
      }
      val isDestCollision = errLower.contains("destination changed") ||
        errLower.contains("already exists") ||
        errLower.contains("name taken") ||
        errLower.contains("name_conflict")
      val isSourceChanged = errLower.contains("source item changed") ||
        errLower.contains("version_conflict") ||
        errLower.contains("precondition")
      if (isDestCollision || isSourceChanged) {
        val remote = fetchRemoteItemForConflict(serverId, context)
        val conflictKind = when {
          isDestCollision -> "name_collision"
          mutation.kind == DocumentMutationKind.ITEM_MOVE -> "move_conflict"
          mutation.kind == DocumentMutationKind.ITEM_TRASH -> "trash_conflict"
          else -> "version_conflict"
        }
        val handed = handOffConflict(
          conflictKind = conflictKind,
          mutationKind = mutation.kind.wireName,
          itemId = serverId,
          itemKind = mutation.itemKind,
          itemName = mutation.fileName,
          itemPath = remote?.path,
          parentId = remote?.parentId ?: resolveRemoteParentId(mutation.parentId),
          destinationId = resolveRemoteParentId(mutation.targetParentId),
          previousName = mutation.previousName,
          mimeType = remote?.mimeType ?: mutation.mimeType,
          idempotencyKey = mutation.idempotencyKey,
          localModifiedAtMs = mutation.createdAtMs,
          baseWriteETag = mutation.baseWriteETag,
          mutationId = mutation.mutationId,
          remoteItem = remote,
          context = context
        )
        stateStore.removePendingMutation(mutation.mutationId)
        changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
        if (targetParentDocId != null) changeNotifier.notifyChildDocumentsChanged(targetParentDocId)
        return handed
      }
      stateStore.removePendingMutation(mutation.mutationId)
      return PendingWriteProcessResult.Discarded(e.message ?: "S3 job failed.")
    }

    return when (outcome) {
      is JobPollOutcome.StillRunning -> PendingWriteProcessResult.S3JobStillRunning(
        mutationId = mutation.mutationId,
        jobId = outcome.jobId
      )
      is JobPollOutcome.Succeeded -> {
        if (mutation.kind == DocumentMutationKind.ITEM_TRASH) {
          stateStore.removePendingMutation(mutation.mutationId)
          stateStore.removeItem(serverId)
          changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
          PendingWriteProcessResult.DeletedItem(serverId)
        } else {
          val refreshed = fetchDriveItem(serverId, context)
          stateStore.propagateMutationCompletion(
            localId = mutation.documentId,
            serverId = refreshed.id,
            updatedWriteETag = refreshed.writeETag,
            updatedName = refreshed.name,
            updatedParentId = refreshed.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID,
            updatedContentSha256 = refreshed.contentSha256,
            excludeMutationId = mutation.mutationId
          )
          stateStore.removePendingMutation(mutation.mutationId)
          if (mutation.kind == DocumentMutationKind.ITEM_MOVE && targetParentDocId != null) {
            stateStore.moveItemInCache(serverId, sourceParentDocId, targetParentDocId, refreshed)
            changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
            changeNotifier.notifyChildDocumentsChanged(targetParentDocId)
          } else {
            stateStore.upsertItem(refreshed, addToParentListing = true)
            changeNotifier.notifyChildDocumentsChanged(refreshed.normalizedParentDocumentId)
          }
          PendingWriteProcessResult.Succeeded(refreshed)
        }
      }
    }
  }

  /**
   * Fetches a remote item strictly for conflict inspection: returns `null` ONLY on a
   * confirmed `404`/`410`, rethrowing network/5xx/401 errors so callers retry instead of
   * staging false conflicts (M4).
   */
  private fun fetchRemoteItemForConflict(
    id: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DriveDocumentItem? = try {
    fetchDriveItem(id, context)
  } catch (_: DocumentsProviderException.NotFound) {
    null
  }

  private fun isRetryableHttpStatus(statusCode: Int): Boolean =
    statusCode == 408 || statusCode == 425 || statusCode == 429 ||
      statusCode == 500 || statusCode == 502 || statusCode == 503 || statusCode == 504 || statusCode == 507

  private fun extractJsonString(body: ByteArray, key: String): String? =
    runCatching { JSONObject(body.toString(Charsets.UTF_8)).optString(key, "").trim().takeIf { it.isNotEmpty() } }
      .getOrNull()

  private fun isStorageJobConflict(response: DocumentsHttpResponse): Boolean =
    response.statusCode == 409 && extractJsonString(response.body, "code") == "storage_job_conflict"

  private fun isNameCollision409(response: DocumentsHttpResponse): Boolean {
    if (response.statusCode != 409) return false
    val code = extractJsonString(response.body, "code")
    if (code == "storage_job_conflict") return false
    return code == null || code == "already_exists" || code == "name_conflict"
  }

  /**
   * Local Disk ETags incorporate relative path; moving/renaming a parent folder shifts child
   * ETags even when bytes are unchanged. If `baseContentSha256` still matches the server's
   * live content, adopt the server's refreshed `write_etag` and retry once cleanly.
   */
  private fun tryRecoverPathEtagShift(
    mutation: PendingDocumentMutation,
    remote: DriveDocumentItem?,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): Boolean {
    if (mutation.pathEtagRecovered || mutation.isFolder) return false
    val baseSha = mutation.baseContentSha256?.trim()?.lowercase()
    if (baseSha.isNullOrEmpty() || remote == null || remote.isFolder || remote.writeETag.isNullOrBlank()) {
      return false
    }
    var remoteSha = remote.contentSha256?.trim()?.lowercase()
    if (remoteSha.isNullOrEmpty()) {
      val tmp = stateStore.allocateDownloadTempFile("etag-shift-${generateId()}")
      try {
        val dl = downloadAuthenticated(
          context = context,
          apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(remote.id)}/download",
          destination = tmp
        )
        if (isRetryableHttpStatus(dl.statusCode)) {
          throw DocumentsProviderException.ServerUnreachable("Temporary error inspecting remote bytes (${dl.statusCode}).")
        }
        if (dl.statusCode in 200..299 && dl.file != null) {
          remoteSha = DocumentsByteComparator.sha256Hex(dl.file)
        }
      } finally {
        tmp.delete()
      }
    }
    if (remoteSha != baseSha) return false
    stateStore.updatePendingMutation(
      mutation.copy(
        baseWriteETag = remote.writeETag,
        pathEtagRecovered = true,
        idempotencyKey = generateId()
      )
    )
    stateStore.saveWriteETag(remote.id, remote.writeETag)
    return true
  }

  private fun findRemoteItemByNameInParent(
    parentId: String?,
    name: String,
    existingNameHint: String?,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DriveDocumentItem? {
    val exactTargets = listOfNotNull(existingNameHint?.trim(), name.trim()).filter { it.isNotEmpty() }.toSet()
    val foldedTargets = exactTargets.map { it.lowercase() }.toSet()
    var cursor: String? = null
    var foldedMatch: DriveDocumentItem? = null
    for (page in 0 until MAX_LISTING_PAGES) {
      val query = buildList {
        add("show_hidden" to "true")
        add("limit" to DocumentsProviderConstants.DEFAULT_PAGE_LIMIT.toString())
        if (!parentId.isNullOrBlank()) add("parent_id" to parentId)
        if (!cursor.isNullOrBlank()) add("cursor" to cursor!!)
      }
      val response = sendAuthenticated(
        context = context,
        method = "GET",
        apiPath = "/api/v1/drive/items",
        queryParams = query
      )
      if (response.statusCode == 404 || response.statusCode == 410) {
        return foldedMatch
      }
      if (response.statusCode !in 200..299) {
        throw mapHttpError(response, documentId = parentId)
      }
      val parsed = parseListingResponse(response.body)
      for (item in parsed.items) {
        if (item.name in exactTargets) return item
        if (foldedMatch == null && item.name.lowercase() in foldedTargets) {
          foldedMatch = item
        }
      }
      if (!parsed.hasMore || parsed.nextCursor.isNullOrBlank()) break
      cursor = parsed.nextCursor
    }
    return foldedMatch
  }

  private fun resolveRemoteParentId(rawParentId: String?): String? {
    val clean = rawParentId?.trim()?.takeIf { it.isNotEmpty() && it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
      ?: return null
    val resolved = stateStore.resolveIdOrOriginal(clean) ?: clean
    return resolved.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
  }

  private fun isPendingDocumentId(id: String?): Boolean =
    !id.isNullOrBlank() && id.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX)

  private fun normalizeParentKey(parentId: String?): String =
    parentId?.trim()?.takeIf { it.isNotEmpty() && it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

  // MARK: - Create Document / Create Folder (Online + Unified Offline Queue)

  fun createDocument(
    parentDocumentId: String,
    mimeType: String,
    displayName: String
  ): String {
    val context = requireWriteEnabledBlocking()
    val trimmedName = displayName.trim()
    if (trimmedName.isEmpty()) {
      throw DocumentsProviderException.InvalidName("Filename must not be empty.")
    }
    val normalizedParent = parentDocumentId.trim().ifEmpty { DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val remoteParentId = resolveRemoteParentId(normalizedParent)
    val parentIsPending = isPendingDocumentId(remoteParentId)

    if (mimeType == DocumentsProviderConstants.DIRECTORY_MIME_TYPE) {
      val idempotencyKey = generateId()
      if (!parentIsPending) {
        val payload = JSONObject().apply {
          put("name", trimmedName)
          if (remoteParentId != null) put("parent_id", remoteParentId)
        }.toString().toByteArray(Charsets.UTF_8)

        val response = try {
          sendAuthenticated(
            context = context,
            method = "POST",
            apiPath = "/api/v1/drive/items/folders",
            extraHeaders = mapOf(
              "Content-Type" to "application/json",
              "Idempotency-Key" to idempotencyKey
            ),
            body = payload
          )
        } catch (e: Throwable) {
          if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
            return queueOfflineFolderCreate(
              parentId = remoteParentId,
              normalizedParent = normalizedParent,
              name = trimmedName,
              idempotencyKey = idempotencyKey,
              createDispatched = true,
              context = context
            )
          }
          throw e
        }

        if (response.statusCode !in 200..299) {
          throw mapHttpError(response)
        }
        val created = parseDriveItem(response.body)
        stateStore.upsertItem(created, addToParentListing = true)
        changeNotifier.notifyChildDocumentsChanged(normalizedParent)
        return created.id
      }

      return queueOfflineFolderCreate(
        parentId = remoteParentId,
        normalizedParent = normalizedParent,
        name = trimmedName,
        idempotencyKey = idempotencyKey,
        createDispatched = false,
        context = context
      )
    }

    if (parentIsPending) {
      return createOfflinePendingFilePlaceholder(
        parentId = remoteParentId,
        normalizedParent = normalizedParent,
        name = trimmedName,
        mimeType = mimeType
      )
    }

    // Regular online file: create 0-byte placeholder on server via collision=keep_both -> stable itm_... + write_etag.
    val emptyFile = stateStore.allocateDownloadTempFile("empty-${generateId()}")
    try {
      FileOutputStream(emptyFile).use { it.fd.sync() }
      val created = uploadNewFile(
        parentId = remoteParentId,
        fileName = trimmedName,
        sourceFile = emptyFile,
        idempotencyKey = generateId(),
        collision = "keep_both",
        context = context
      )
      stateStore.upsertItem(created, addToParentListing = true)
      changeNotifier.notifyChildDocumentsChanged(normalizedParent)
      return created.id
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        return createOfflinePendingFilePlaceholder(
          parentId = remoteParentId,
          normalizedParent = normalizedParent,
          name = trimmedName,
          mimeType = mimeType
        )
      }
      throw e
    } finally {
      emptyFile.delete()
    }
  }

  private fun queueOfflineFolderCreate(
    parentId: String?,
    normalizedParent: String,
    name: String,
    idempotencyKey: String,
    createDispatched: Boolean = false,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): String {
    val pendingFolderId = "${DocumentsProviderConstants.PENDING_FOLDER_PREFIX}${generateId()}"
    val now = clock()
    val placeholder = DriveDocumentItem(
      id = pendingFolderId,
      parentId = parentId,
      name = name,
      kind = "folder",
      sizeBytes = 0L,
      modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(now)
    )
    val mutation = PendingDocumentMutation(
      mutationId = generateId(),
      kind = DocumentMutationKind.FOLDER_CREATE,
      documentId = pendingFolderId,
      itemKind = "folder",
      parentId = parentId,
      fileName = name,
      idempotencyKey = idempotencyKey,
      instanceUrl = context.instanceUrl,
      userId = context.userId,
      createdAtMs = now,
      createDispatched = createDispatched
    )
    stateStore.savePendingMutation(mutation)
    stateStore.upsertItem(placeholder, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(normalizedParent)
    writeScheduler.enqueueUpload(mutation.mutationId)
    return pendingFolderId
  }

  private fun createOfflinePendingFilePlaceholder(
    parentId: String?,
    normalizedParent: String,
    name: String,
    mimeType: String
  ): String {
    val pendingId = "${DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX}${generateId()}"
    val placeholder = DriveDocumentItem(
      id = pendingId,
      parentId = parentId,
      name = name,
      kind = "file",
      sizeBytes = 0L,
      modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
      mimeType = mimeType
    )
    stateStore.upsertItem(placeholder, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(normalizedParent)
    return pendingId
  }

  // MARK: - Structural Mutations (Unified Online + Offline Queue: Rename, Move, Delete -> Trash)

  fun renameDocument(documentId: String, displayName: String): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val trimmedName = displayName.trim()
    if (trimmedName.isEmpty()) {
      throw DocumentsProviderException.InvalidName("Filename must not be empty.")
    }
    val resolvedDocId = stateStore.resolveIdOrOriginal(documentId) ?: documentId
    val cachedItem = stateStore.getCachedItem(resolvedDocId) ?: stateStore.getCachedItem(documentId)
    val existingParent = cachedItem?.normalizedParentDocumentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val remoteParentId = resolveRemoteParentId(existingParent)
    val isFolder = cachedItem?.isFolder == true || resolvedDocId.startsWith(DocumentsProviderConstants.PENDING_FOLDER_PREFIX)
    val currentWriteETag = if (isFolder) null else stateStore.getWriteETag(resolvedDocId) ?: stateStore.getWriteETag(documentId)
    val preconditionsEnabled = hasMutationPreconditionsCapability()
    val idempotencyKey = generateId()

    val isPendingUnwrittenFile = isPendingDocumentId(resolvedDocId) &&
      !isFolder &&
      !stateStore.hasPendingMutationsForDocument(documentId)
    if (isPendingUnwrittenFile) {
      // Unwritten offline file placeholder (no FILE_CREATE queued yet): rename directly
      // in local cache so subsequent commitWriteSession uses the new name with zero deadlock (H5).
      val updated = (cachedItem ?: DriveDocumentItem(
        id = resolvedDocId,
        parentId = remoteParentId,
        name = trimmedName,
        kind = "file"
      )).copy(name = trimmedName, modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(clock()))
      stateStore.upsertItem(updated, addToParentListing = true)
      changeNotifier.notifyChildDocumentsChanged(existingParent)
      return MutationOutcome(documentId = resolvedDocId, item = updated, queuedOffline = true)
    }

    if (isPendingDocumentId(resolvedDocId) || stateStore.hasPendingMutationsForDocument(documentId)) {
      if (!preconditionsEnabled) {
        throw DocumentsProviderException.OfflineMutationNotSupported(
          operation = "rename items",
          message = "$CAPABILITY_PRECONDITIONS_NOTICE to rename items while offline."
        )
      }
      return queueOfflineRename(
        documentId = resolvedDocId,
        cachedItem = cachedItem,
        isFolder = isFolder,
        parentId = remoteParentId,
        parentDocId = existingParent,
        newName = trimmedName,
        baseWriteETag = currentWriteETag,
        idempotencyKey = idempotencyKey,
        context = context
      )
    }

    val headers = linkedMapOf("Content-Type" to "application/json")
    if (preconditionsEnabled) {
      headers["Idempotency-Key"] = idempotencyKey
      if (!isFolder && currentWriteETag != null) {
        headers["If-Match"] = currentWriteETag
      }
    }
    val payload = JSONObject().put("name", trimmedName).toString().toByteArray(Charsets.UTF_8)
    var response = try {
      sendAuthenticated(
        context = context,
        method = "PATCH",
        apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(resolvedDocId)}",
        extraHeaders = headers,
        body = payload
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        if (!preconditionsEnabled) {
          throw DocumentsProviderException.OfflineMutationNotSupported(
            operation = "rename items",
            message = "$CAPABILITY_PRECONDITIONS_NOTICE to rename items while offline."
          )
        }
        return queueOfflineRename(
          documentId = resolvedDocId,
          cachedItem = cachedItem,
          isFolder = isFolder,
          parentId = remoteParentId,
          parentDocId = existingParent,
          newName = trimmedName,
          baseWriteETag = currentWriteETag,
          idempotencyKey = idempotencyKey,
          context = context
        )
      }
      throw e
    }

    // Online path-ETag recovery (L2): if bytes did not change remotely, adopt refreshed ETag and retry once.
    if (response.statusCode == 412 && preconditionsEnabled && !isFolder) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      val cachedSha = cachedItem?.contentSha256?.trim()?.lowercase()
      if (remote != null && !cachedSha.isNullOrEmpty() && remote.contentSha256 == cachedSha && !remote.writeETag.isNullOrBlank()) {
        stateStore.saveWriteETag(remote.id, remote.writeETag)
        val retryHeaders = linkedMapOf(
          "Content-Type" to "application/json",
          "Idempotency-Key" to generateId(),
          "If-Match" to remote.writeETag
        )
        response = sendAuthenticated(
          context = context,
          method = "PATCH",
          apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(resolvedDocId)}",
          extraHeaders = retryHeaders,
          body = payload
        )
      }
    }

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          val refreshed = fetchDriveItem(resolvedDocId, context)
          stateStore.upsertItem(refreshed, addToParentListing = true)
          changeNotifier.notifyChildDocumentsChanged(refreshed.normalizedParentDocumentId)
          MutationOutcome(documentId = refreshed.id, item = refreshed, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.invalidateFolderFreshness(existingParent)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = resolvedDocId, item = null, jobStillRunning = true)
        }
      }
    }

    if (response.statusCode == 412) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      handOffConflict(
        conflictKind = "version_conflict",
        mutationKind = DocumentMutationKind.ITEM_RENAME.wireName,
        itemId = resolvedDocId,
        itemKind = if (isFolder) "folder" else "file",
        itemName = trimmedName,
        itemPath = remote?.path ?: cachedItem?.path,
        parentId = remote?.parentId ?: remoteParentId,
        previousName = cachedItem?.name,
        mimeType = remote?.mimeType ?: cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localModifiedAtMs = clock(),
        baseWriteETag = currentWriteETag,
        remoteItem = remote,
        context = context
      )
      throw mapHttpError(response, documentId = resolvedDocId)
    }

    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = resolvedDocId)
    }
    val renamed = decodeItemWithHeaderETag(response)
    stateStore.upsertItem(renamed, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(renamed.normalizedParentDocumentId)
    return MutationOutcome(documentId = renamed.id, item = renamed, jobStillRunning = false)
  }

  private fun queueOfflineRename(
    documentId: String,
    cachedItem: DriveDocumentItem?,
    isFolder: Boolean,
    parentId: String?,
    parentDocId: String,
    newName: String,
    baseWriteETag: String?,
    idempotencyKey: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): MutationOutcome {
    val now = clock()
    val mutation = PendingDocumentMutation(
      mutationId = generateId(),
      kind = DocumentMutationKind.ITEM_RENAME,
      documentId = documentId,
      itemKind = if (isFolder) "folder" else "file",
      parentId = parentId,
      fileName = newName,
      previousName = cachedItem?.name ?: newName,
      mimeType = cachedItem?.mimeType,
      baseWriteETag = baseWriteETag,
      baseContentSha256 = cachedItem?.contentSha256,
      idempotencyKey = idempotencyKey,
      instanceUrl = context.instanceUrl,
      userId = context.userId,
      createdAtMs = now
    )
    stateStore.savePendingMutation(mutation)
    val optimistic = (cachedItem ?: DriveDocumentItem(
      id = documentId,
      parentId = parentId,
      name = newName,
      kind = if (isFolder) "folder" else "file"
    )).copy(
      name = newName,
      modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(now)
    )
    stateStore.upsertItem(optimistic, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    writeScheduler.enqueueUpload(mutation.mutationId)
    return MutationOutcome(
      documentId = documentId,
      item = optimistic,
      queuedOffline = true,
      pendingMutationId = mutation.mutationId
    )
  }

  fun moveDocument(
    sourceDocumentId: String,
    sourceParentDocumentId: String?,
    targetParentDocumentId: String
  ): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val resolvedDocId = stateStore.resolveIdOrOriginal(sourceDocumentId) ?: sourceDocumentId
    val normalizedTarget = targetParentDocumentId.trim().ifEmpty { DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val remoteDestinationId = resolveRemoteParentId(normalizedTarget)
    val cachedItem = stateStore.getCachedItem(resolvedDocId) ?: stateStore.getCachedItem(sourceDocumentId)
    val normalizedSourceParent = sourceParentDocumentId?.trim()?.takeIf { it.isNotEmpty() }
      ?: cachedItem?.normalizedParentDocumentId
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val remoteSourceParentId = resolveRemoteParentId(normalizedSourceParent)
    val isFolder = cachedItem?.isFolder == true || resolvedDocId.startsWith(DocumentsProviderConstants.PENDING_FOLDER_PREFIX)
    val currentWriteETag = if (isFolder) null else stateStore.getWriteETag(resolvedDocId) ?: stateStore.getWriteETag(sourceDocumentId)
    val preconditionsEnabled = hasMutationPreconditionsCapability()
    val idempotencyKey = generateId()

    val isPendingUnwrittenFile = isPendingDocumentId(resolvedDocId) &&
      !isFolder &&
      !stateStore.hasPendingMutationsForDocument(sourceDocumentId)
    if (isPendingUnwrittenFile) {
      // Unwritten offline file placeholder: update parent in local cache directly (H5).
      val updated = (cachedItem ?: DriveDocumentItem(
        id = resolvedDocId,
        parentId = remoteDestinationId,
        name = resolvedDocId,
        kind = "file"
      )).copy(parentId = remoteDestinationId, modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(clock()))
      stateStore.moveItemInCache(resolvedDocId, normalizedSourceParent, normalizedTarget, updated)
      changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
      changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
      return MutationOutcome(documentId = resolvedDocId, item = updated, queuedOffline = true)
    }

    val mustQueue = isPendingDocumentId(resolvedDocId) ||
      isPendingDocumentId(remoteDestinationId) ||
      stateStore.hasPendingMutationsForDocument(sourceDocumentId) ||
      (remoteDestinationId != null && stateStore.hasPendingMutationsForDocument(remoteDestinationId))
    if (mustQueue) {
      if (!preconditionsEnabled) {
        throw DocumentsProviderException.OfflineMutationNotSupported(
          operation = "move items",
          message = "$CAPABILITY_PRECONDITIONS_NOTICE to move items while offline."
        )
      }
      return queueOfflineMove(
        documentId = resolvedDocId,
        cachedItem = cachedItem,
        isFolder = isFolder,
        sourceParentId = remoteSourceParentId,
        sourceParentDocId = normalizedSourceParent,
        targetParentId = remoteDestinationId,
        targetParentDocId = normalizedTarget,
        baseWriteETag = currentWriteETag,
        idempotencyKey = idempotencyKey,
        context = context
      )
    }

    val payloadObj = JSONObject().apply {
      put("item_ids", JSONArray(listOf(resolvedDocId)))
      put("operation", "move")
      if (remoteDestinationId != null) put("destination_id", remoteDestinationId)
      if (preconditionsEnabled && !isFolder && currentWriteETag != null) {
        put("expected_write_etag", JSONObject().put(resolvedDocId, currentWriteETag))
      }
    }
    val headers = linkedMapOf("Content-Type" to "application/json")
    if (preconditionsEnabled) {
      headers["Idempotency-Key"] = idempotencyKey
    }

    var response = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/items/transfer",
        extraHeaders = headers,
        body = payloadObj.toString().toByteArray(Charsets.UTF_8)
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        if (!preconditionsEnabled) {
          throw DocumentsProviderException.OfflineMutationNotSupported(
            operation = "move items",
            message = "$CAPABILITY_PRECONDITIONS_NOTICE to move items while offline."
          )
        }
        return queueOfflineMove(
          documentId = resolvedDocId,
          cachedItem = cachedItem,
          isFolder = isFolder,
          sourceParentId = remoteSourceParentId,
          sourceParentDocId = normalizedSourceParent,
          targetParentId = remoteDestinationId,
          targetParentDocId = normalizedTarget,
          baseWriteETag = currentWriteETag,
          idempotencyKey = idempotencyKey,
          context = context
        )
      }
      throw e
    }

    // Online path-ETag recovery (L2)
    if (response.statusCode == 412 && preconditionsEnabled && !isFolder) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      val cachedSha = cachedItem?.contentSha256?.trim()?.lowercase()
      if (remote != null && !cachedSha.isNullOrEmpty() && remote.contentSha256 == cachedSha && !remote.writeETag.isNullOrBlank()) {
        stateStore.saveWriteETag(remote.id, remote.writeETag)
        val retryPayload = JSONObject().apply {
          put("item_ids", JSONArray(listOf(resolvedDocId)))
          put("operation", "move")
          if (remoteDestinationId != null) put("destination_id", remoteDestinationId)
          put("expected_write_etag", JSONObject().put(resolvedDocId, remote.writeETag))
        }
        response = sendAuthenticated(
          context = context,
          method = "POST",
          apiPath = "/api/v1/drive/items/transfer",
          extraHeaders = mapOf(
            "Content-Type" to "application/json",
            "Idempotency-Key" to generateId()
          ),
          body = retryPayload.toString().toByteArray(Charsets.UTF_8)
        )
      }
    }

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          val refreshed = fetchDriveItem(resolvedDocId, context)
          stateStore.moveItemInCache(resolvedDocId, normalizedSourceParent, normalizedTarget, refreshed)
          changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
          changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
          MutationOutcome(documentId = refreshed.id, item = refreshed, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.invalidateFolderFreshness(normalizedSourceParent)
          stateStore.invalidateFolderFreshness(normalizedTarget)
          changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
          changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
          MutationOutcome(documentId = resolvedDocId, item = null, jobStillRunning = true)
        }
      }
    }

    if (response.statusCode == 412) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      handOffConflict(
        conflictKind = "move_conflict",
        mutationKind = DocumentMutationKind.ITEM_MOVE.wireName,
        itemId = resolvedDocId,
        itemKind = if (isFolder) "folder" else "file",
        itemName = cachedItem?.name ?: remote?.name ?: resolvedDocId,
        itemPath = remote?.path ?: cachedItem?.path,
        parentId = remoteSourceParentId,
        destinationId = remoteDestinationId,
        mimeType = remote?.mimeType ?: cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localModifiedAtMs = clock(),
        baseWriteETag = currentWriteETag,
        remoteItem = remote,
        context = context
      )
      throw mapHttpError(response, documentId = resolvedDocId)
    }

    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = resolvedDocId)
    }
    val moved = parseTransferFirstItem(response.body)
    if (moved != null && !moved.writeETag.isNullOrBlank()) {
      stateStore.saveWriteETag(moved.id, moved.writeETag)
    }
    stateStore.moveItemInCache(resolvedDocId, normalizedSourceParent, normalizedTarget, moved)
    changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
    changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
    return MutationOutcome(documentId = moved?.id ?: resolvedDocId, item = moved, jobStillRunning = false)
  }

  private fun queueOfflineMove(
    documentId: String,
    cachedItem: DriveDocumentItem?,
    isFolder: Boolean,
    sourceParentId: String?,
    sourceParentDocId: String,
    targetParentId: String?,
    targetParentDocId: String,
    baseWriteETag: String?,
    idempotencyKey: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): MutationOutcome {
    val now = clock()
    val name = cachedItem?.name ?: documentId
    val mutation = PendingDocumentMutation(
      mutationId = generateId(),
      kind = DocumentMutationKind.ITEM_MOVE,
      documentId = documentId,
      itemKind = if (isFolder) "folder" else "file",
      parentId = sourceParentId,
      sourceParentId = sourceParentId,
      targetParentId = targetParentId,
      fileName = name,
      mimeType = cachedItem?.mimeType,
      baseWriteETag = baseWriteETag,
      baseContentSha256 = cachedItem?.contentSha256,
      idempotencyKey = idempotencyKey,
      instanceUrl = context.instanceUrl,
      userId = context.userId,
      createdAtMs = now
    )
    stateStore.savePendingMutation(mutation)
    val optimistic = (cachedItem ?: DriveDocumentItem(
      id = documentId,
      parentId = targetParentId,
      name = name,
      kind = if (isFolder) "folder" else "file"
    )).copy(
      parentId = targetParentId,
      modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(now)
    )
    stateStore.moveItemInCache(documentId, sourceParentDocId, targetParentDocId, optimistic)
    changeNotifier.notifyChildDocumentsChanged(sourceParentDocId)
    changeNotifier.notifyChildDocumentsChanged(targetParentDocId)
    writeScheduler.enqueueUpload(mutation.mutationId)
    return MutationOutcome(
      documentId = documentId,
      item = optimistic,
      queuedOffline = true,
      pendingMutationId = mutation.mutationId
    )
  }

  /**
   * Deletes an item strictly by moving it to Outpost Trash (`POST /api/v1/drive/trash`)
   * after checking `POST /api/v1/drive/trash/impact` for active Share Links.
   * Never invokes permanent Trash purge endpoints (ADR-0039).
   */
  fun deleteDocument(documentId: String): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val resolvedDocId = stateStore.resolveIdOrOriginal(documentId) ?: documentId
    val cachedItem = stateStore.getCachedItem(resolvedDocId) ?: stateStore.getCachedItem(documentId)
    val existingParent = cachedItem?.normalizedParentDocumentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
    val remoteParentId = resolveRemoteParentId(existingParent)
    val isFolder = cachedItem?.isFolder == true || resolvedDocId.startsWith(DocumentsProviderConstants.PENDING_FOLDER_PREFIX)
    val currentWriteETag = if (isFolder) null else stateStore.getWriteETag(resolvedDocId) ?: stateStore.getWriteETag(documentId)
    val preconditionsEnabled = hasMutationPreconditionsCapability()
    val idempotencyKey = generateId()

    val isPendingUnwrittenFile = isPendingDocumentId(resolvedDocId) &&
      !isFolder &&
      !stateStore.hasPendingMutationsForDocument(documentId)
    if (isPendingUnwrittenFile) {
      // Unwritten offline file placeholder: remove cleanly without queueing a deadlocked delete (H5).
      stateStore.removeItem(resolvedDocId)
      changeNotifier.notifyChildDocumentsChanged(existingParent)
      return MutationOutcome(documentId = resolvedDocId, queuedOffline = true)
    }

    val mustQueueTrash = isPendingDocumentId(resolvedDocId) ||
      stateStore.hasPendingMutationsForDocument(documentId) ||
      (isFolder && stateStore.hasPendingMutationsUnderFolder(resolvedDocId))
    if (mustQueueTrash) {
      if (!preconditionsEnabled) {
        throw DocumentsProviderException.OfflineMutationNotSupported(
          operation = "delete items",
          message = "$CAPABILITY_PRECONDITIONS_NOTICE to delete items while offline."
        )
      }
      return queueOfflineTrash(
        documentId = resolvedDocId,
        cachedItem = cachedItem,
        isFolder = isFolder,
        parentId = remoteParentId,
        parentDocId = existingParent,
        baseWriteETag = currentWriteETag,
        idempotencyKey = idempotencyKey,
        context = context
      )
    }

    // 1. Check active Share Link impact before Trashing.
    val impactResponse = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/trash/impact",
        extraHeaders = mapOf("Content-Type" to "application/json"),
        body = JSONObject().put("item_ids", JSONArray(listOf(resolvedDocId))).toString().toByteArray(Charsets.UTF_8)
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        if (!preconditionsEnabled) {
          throw DocumentsProviderException.OfflineMutationNotSupported(
            operation = "delete items",
            message = "$CAPABILITY_PRECONDITIONS_NOTICE to delete items while offline."
          )
        }
        return queueOfflineTrash(
          documentId = resolvedDocId,
          cachedItem = cachedItem,
          isFolder = isFolder,
          parentId = remoteParentId,
          parentDocId = existingParent,
          baseWriteETag = currentWriteETag,
          idempotencyKey = idempotencyKey,
          context = context
        )
      }
      throw e
    }

    if (impactResponse.statusCode == 404 || impactResponse.statusCode == 410) {
      stateStore.removeItem(resolvedDocId)
      changeNotifier.notifyChildDocumentsChanged(existingParent)
      return MutationOutcome(documentId = resolvedDocId, jobStillRunning = false)
    }
    if (impactResponse.statusCode in 200..299) {
      val impactJson = runCatching { JSONObject(impactResponse.body.toString(Charsets.UTF_8)) }.getOrNull()
      val activeShares = impactJson?.optInt("active_share_count", 0)?.coerceAtLeast(0) ?: 0
      val affectedItems = impactJson?.optInt("affected_item_count", 0)?.coerceAtLeast(0) ?: 0
      if (activeShares > 0) {
        throw DocumentsProviderException.ActiveShareLinksHold(activeShares, affectedItems)
      }
    } else {
      throw mapHttpError(impactResponse, documentId = resolvedDocId)
    }

    val payloadObj = JSONObject().apply {
      put("item_ids", JSONArray(listOf(resolvedDocId)))
      if (preconditionsEnabled && !isFolder && currentWriteETag != null) {
        put("expected_write_etag", JSONObject().put(resolvedDocId, currentWriteETag))
      }
    }
    val headers = linkedMapOf("Content-Type" to "application/json")
    if (preconditionsEnabled) {
      headers["Idempotency-Key"] = idempotencyKey
    }

    var response = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/trash",
        extraHeaders = headers,
        body = payloadObj.toString().toByteArray(Charsets.UTF_8)
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        if (!preconditionsEnabled) {
          throw DocumentsProviderException.OfflineMutationNotSupported(
            operation = "delete items",
            message = "$CAPABILITY_PRECONDITIONS_NOTICE to delete items while offline."
          )
        }
        return queueOfflineTrash(
          documentId = resolvedDocId,
          cachedItem = cachedItem,
          isFolder = isFolder,
          parentId = remoteParentId,
          parentDocId = existingParent,
          baseWriteETag = currentWriteETag,
          idempotencyKey = idempotencyKey,
          context = context
        )
      }
      throw e
    }

    // Online path-ETag recovery (L2)
    if (response.statusCode == 412 && preconditionsEnabled && !isFolder) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      val cachedSha = cachedItem?.contentSha256?.trim()?.lowercase()
      if (remote != null && !cachedSha.isNullOrEmpty() && remote.contentSha256 == cachedSha && !remote.writeETag.isNullOrBlank()) {
        stateStore.saveWriteETag(remote.id, remote.writeETag)
        val retryPayload = JSONObject().apply {
          put("item_ids", JSONArray(listOf(resolvedDocId)))
          put("expected_write_etag", JSONObject().put(resolvedDocId, remote.writeETag))
        }
        response = sendAuthenticated(
          context = context,
          method = "POST",
          apiPath = "/api/v1/drive/trash",
          extraHeaders = mapOf(
            "Content-Type" to "application/json",
            "Idempotency-Key" to generateId()
          ),
          body = retryPayload.toString().toByteArray(Charsets.UTF_8)
        )
      }
    }

    if (response.statusCode == 204 || response.statusCode == 200) {
      stateStore.removeItem(resolvedDocId)
      changeNotifier.notifyChildDocumentsChanged(existingParent)
      return MutationOutcome(documentId = resolvedDocId, jobStillRunning = false)
    }

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          stateStore.removeItem(resolvedDocId)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = resolvedDocId, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.removeItem(resolvedDocId)
          stateStore.invalidateFolderFreshness(existingParent)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = resolvedDocId, jobStillRunning = true)
        }
      }
    }

    if (response.statusCode == 412) {
      val remote = fetchRemoteItemForConflict(resolvedDocId, context)
      handOffConflict(
        conflictKind = "trash_conflict",
        mutationKind = DocumentMutationKind.ITEM_TRASH.wireName,
        itemId = resolvedDocId,
        itemKind = if (isFolder) "folder" else "file",
        itemName = cachedItem?.name ?: remote?.name ?: resolvedDocId,
        itemPath = remote?.path ?: cachedItem?.path,
        parentId = remote?.parentId ?: remoteParentId,
        mimeType = remote?.mimeType ?: cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localModifiedAtMs = clock(),
        baseWriteETag = currentWriteETag,
        remoteItem = remote,
        context = context
      )
      throw mapHttpError(response, documentId = resolvedDocId)
    }

    throw mapHttpError(response, documentId = resolvedDocId)
  }

  private fun queueOfflineTrash(
    documentId: String,
    cachedItem: DriveDocumentItem?,
    isFolder: Boolean,
    parentId: String?,
    parentDocId: String,
    baseWriteETag: String?,
    idempotencyKey: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): MutationOutcome {
    val now = clock()
    val mutation = PendingDocumentMutation(
      mutationId = generateId(),
      kind = DocumentMutationKind.ITEM_TRASH,
      documentId = documentId,
      itemKind = if (isFolder) "folder" else "file",
      parentId = parentId,
      fileName = cachedItem?.name ?: documentId,
      mimeType = cachedItem?.mimeType,
      baseWriteETag = baseWriteETag,
      baseContentSha256 = cachedItem?.contentSha256,
      idempotencyKey = idempotencyKey,
      instanceUrl = context.instanceUrl,
      userId = context.userId,
      createdAtMs = now,
      confirmedActiveShareCount = 0
    )
    stateStore.savePendingMutation(mutation)
    stateStore.removeItem(documentId)
    changeNotifier.notifyChildDocumentsChanged(parentDocId)
    writeScheduler.enqueueUpload(mutation.mutationId)
    return MutationOutcome(
      documentId = documentId,
      queuedOffline = true,
      pendingMutationId = mutation.mutationId
    )
  }

  // MARK: - Best-Effort Thumbnails

  /**
   * Fetches a best-effort thumbnail from `GET /api/v1/drive/items/{id}/thumbnail`.
   * - `200`/`206` with non-empty bytes -> returns bytes.
   * - `202 Accepted` -> performs at most 2 short retries, then returns `null`.
   * - `415`, `503`, `404`, `413`, timeout, or error -> returns `null` immediately
   *   so Android Files falls back instantaneously to the OS MIME icon.
   */
  fun fetchThumbnail(documentId: String): ByteArray? {
    val context = try {
      requireAuthenticatedBlocking()
    } catch (_: Throwable) {
      return null
    }
    val resolvedId = stateStore.resolveIdOrOriginal(documentId) ?: documentId
    val apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(resolvedId)}/thumbnail"
    for (attempt in 0..DocumentsProviderConstants.THUMBNAIL_MAX_202_RETRIES) {
      val response = try {
        sendAuthenticated(context = context, method = "GET", apiPath = apiPath)
      } catch (_: Throwable) {
        return null
      }
      if ((response.statusCode == 200 || response.statusCode == 206) && response.body.isNotEmpty()) {
        return response.body
      }
      if (response.statusCode == 202 && attempt < DocumentsProviderConstants.THUMBNAIL_MAX_202_RETRIES) {
        val retryAfterSec = response.headerValue("Retry-After")?.trim()?.toDoubleOrNull()
        val delayMs = if (retryAfterSec != null) {
          (retryAfterSec * 1000.0).toLong().coerceIn(
            DocumentsProviderConstants.THUMBNAIL_MIN_RETRY_DELAY_MS,
            DocumentsProviderConstants.THUMBNAIL_MAX_RETRY_DELAY_MS
          )
        } else {
          DocumentsProviderConstants.THUMBNAIL_DEFAULT_RETRY_DELAY_MS
        }
        sleep(delayMs)
        continue
      }
      return null
    }
    return null
  }

  // MARK: - S3 202 Accepted Bounded Job Polling

  fun pollJob(
    jobId: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): JobPollOutcome {
    val startMs = clock()
    var stepIndex = 0
    val apiPath = "/api/v1/jobs/${DocumentsInstanceUrlResolver.encodePathSegment(jobId)}"

    while (true) {
      val response = sendAuthenticated(context = context, method = "GET", apiPath = apiPath)
      if (response.statusCode in 200..299) {
        val json = runCatching { JSONObject(response.body.toString(Charsets.UTF_8)) }.getOrNull()
        val status = json?.optString("status", "")?.lowercase().orEmpty()
        when (status) {
          "succeeded" -> return JobPollOutcome.Succeeded
          "failed", "cancelled" -> {
            val err = json?.optString("last_error", "")?.takeIf { it.isNotBlank() }
              ?: "Storage operation $status."
            throw DocumentsProviderException.JobFailed(err)
          }
        }
      } else if (response.statusCode == 404 || response.statusCode == 410) {
        throw DocumentsProviderException.NotFound(jobId)
      } else {
        throw mapHttpError(response)
      }

      val elapsed = clock() - startMs
      if (elapsed >= jobPollMaxDurationMs) {
        return JobPollOutcome.StillRunning(jobId)
      }

      val nextDelay = if (stepIndex < jobPollScheduleMs.size) {
        jobPollScheduleMs[stepIndex]
      } else {
        jobPollScheduleMs.lastOrNull() ?: 1_000L
      }
      stepIndex += 1

      val remaining = jobPollMaxDurationMs - elapsed
      val clamped = minOf(nextDelay, maxOf(remaining, 0L))
      if (clamped > 0L) {
        sleep(clamped)
      }
      if ((clock() - startMs) >= jobPollMaxDurationMs) {
        return JobPollOutcome.StillRunning(jobId)
      }
    }
  }

  // MARK: - Private Upload & Conflict Resolution Helpers

  private fun uploadNewFile(
    parentId: String?,
    fileName: String,
    sourceFile: File,
    idempotencyKey: String,
    collision: String? = "keep_both",
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DriveDocumentItem {
    val byteSize = sourceFile.length()
    if (byteSize > simpleUploadThresholdBytes) {
      val outcome = tusUploader.uploadViaTus(
        DocumentsTusUploadRequest(
          transferId = generateId(),
          instanceUrl = context.instanceUrl,
          sourceFile = sourceFile,
          fileName = fileName,
          parentId = parentId,
          byteSize = byteSize,
          collision = collision,
          ifMatch = null,
          idempotencyKey = idempotencyKey,
          ownerProcess = TransferProcess.FILE_PROVIDER
        )
      )
      return handleTusOutcome(outcome, fallbackId = null, parentId = parentId, fileName = fileName, byteSize = byteSize, context = context)
    }

    val query = buildList {
      add("name" to fileName)
      if (!collision.isNullOrBlank()) add("collision" to collision)
      if (parentId != null) add("parent_id" to parentId)
    }
    val response = uploadAuthenticated(
      context = context,
      apiPath = "/api/v1/drive/items/upload",
      queryParams = query,
      extraHeaders = mapOf(
        "Content-Type" to "application/octet-stream",
        "Idempotency-Key" to idempotencyKey
      ),
      sourceFile = sourceFile
    )
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response)
    }
    return decodeUploadItem(response)
  }

  private fun replaceFileWithConflictHandling(
    mutation: PendingDocumentMutation,
    documentId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String,
    sourceFile: File,
    localSha256: String,
    localModifiedAtMs: Long,
    idempotencyKey: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val byteSize = sourceFile.length()
    if (byteSize > simpleUploadThresholdBytes) {
      val outcome = tusUploader.uploadViaTus(
        DocumentsTusUploadRequest(
          transferId = generateId(),
          instanceUrl = context.instanceUrl,
          sourceFile = sourceFile,
          fileName = fileName,
          parentId = parentId,
          byteSize = byteSize,
          collision = "replace",
          ifMatch = ifMatch,
          idempotencyKey = idempotencyKey,
          ownerProcess = TransferProcess.FILE_PROVIDER
        )
      )
      return when (outcome) {
        is DocumentsTusUploadOutcome.Conflict -> resolve412Conflict(
          mutation = mutation,
          documentId = documentId,
          parentId = parentId,
          fileName = fileName,
          baseWriteETag = ifMatch,
          localFile = sourceFile,
          localSha256 = localSha256,
          localModifiedAtMs = localModifiedAtMs,
          idempotencyKey = idempotencyKey,
          context = context
        )
        is DocumentsTusUploadOutcome.StorageJobConflict ->
          throw DocumentsProviderException.StorageJobConflict(outcome.message)
        else -> {
          val item = handleTusOutcome(outcome, fallbackId = documentId, parentId = parentId, fileName = fileName, byteSize = byteSize, context = context)
          stateStore.upsertItem(item, addToParentListing = true)
          PendingWriteProcessResult.Succeeded(item)
        }
      }
    }

    val query = buildList {
      add("name" to fileName)
      add("collision" to "replace")
      if (parentId != null) add("parent_id" to parentId)
    }
    val response = uploadAuthenticated(
      context = context,
      apiPath = "/api/v1/drive/items/upload",
      queryParams = query,
      extraHeaders = mapOf(
        "Content-Type" to "application/octet-stream",
        "If-Match" to ifMatch,
        "Idempotency-Key" to idempotencyKey
      ),
      sourceFile = sourceFile
    )
    if (isStorageJobConflict(response)) {
      throw DocumentsProviderException.StorageJobConflict()
    }
    if (response.statusCode == 404 || response.statusCode == 410) {
      val effectiveLocalSha = localSha256.trim().lowercase().ifEmpty {
        DocumentsByteComparator.sha256Hex(sourceFile)
      }
      val cachedItem = stateStore.getCachedItem(documentId)
      return handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = "file_edit",
        itemId = documentId,
        itemKind = "file",
        itemName = fileName,
        itemPath = cachedItem?.path,
        parentId = parentId,
        mimeType = cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localFile = sourceFile,
        localSha256 = effectiveLocalSha,
        localModifiedAtMs = localModifiedAtMs,
        baseWriteETag = ifMatch,
        mutationId = mutation.mutationId,
        remoteItem = null,
        serverFile = null,
        context = context
      )
    }
    if (response.statusCode == 412) {
      return resolve412Conflict(
        mutation = mutation,
        documentId = documentId,
        parentId = parentId,
        fileName = fileName,
        baseWriteETag = ifMatch,
        localFile = sourceFile,
        localSha256 = localSha256,
        localModifiedAtMs = localModifiedAtMs,
        idempotencyKey = idempotencyKey,
        context = context
      )
    }
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = documentId)
    }
    val item = decodeUploadItem(response)
    stateStore.upsertItem(item, addToParentListing = true)
    return PendingWriteProcessResult.Succeeded(item)
  }

  /**
   * On HTTP `412 version_conflict`:
   * 1. Inspect current remote item metadata via `GET /api/v1/drive/items/{id}`.
   *    - If `404`/`410`, hand off `edit_vs_remote_delete` to the shared conflict hand-off store.
   * 2. Recover Local Disk path-ETag shifts cleanly if `baseContentSha256` still matches remote
   *    (adopting `remoteItem.name` & `remoteItem.parentId` so edits survive remote renames/moves!).
   * 3. Fast-path: if `remote.content_sha256` matches the local SHA-256 -> self-heal with ZERO
   *    download and ZERO duplicate.
   * 4. Fallback when `content_sha256` is absent: stream remote bytes into a temporary file and
   *    compare in 64 KiB chunks; identical bytes self-heal with ZERO duplicate.
   * 5. Genuine divergence: stage local bytes + read-only server bytes and write an atomic
   *    conflict hand-off envelope with both versions' timestamps and device attribution
   *    (`last_modified_device_name` / `last_modified_source`) — NEVER creating silent
   *    `keep_both` numbered copies.
   */
  private fun resolve412Conflict(
    mutation: PendingDocumentMutation,
    documentId: String,
    parentId: String?,
    fileName: String,
    baseWriteETag: String?,
    localFile: File,
    localSha256: String,
    localModifiedAtMs: Long,
    idempotencyKey: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val effectiveLocalSha = localSha256.trim().lowercase().ifEmpty {
      DocumentsByteComparator.sha256Hex(localFile)
    }
    val cachedItem = stateStore.getCachedItem(documentId)
    val remoteItem = fetchRemoteItemForConflict(documentId, context)
      ?: return handOffConflict(
        conflictKind = "edit_vs_remote_delete",
        mutationKind = "file_edit",
        itemId = documentId,
        itemKind = "file",
        itemName = fileName,
        itemPath = cachedItem?.path,
        parentId = parentId,
        mimeType = cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localFile = localFile,
        localSha256 = effectiveLocalSha,
        localModifiedAtMs = localModifiedAtMs,
        baseWriteETag = baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = null,
        serverFile = null,
        context = context
      )

    // 1. Fast-path content_sha256 checks (no download needed when server supplies content_sha256).
    val remoteSha = remoteItem.contentSha256?.trim()?.lowercase()
    if (!remoteSha.isNullOrEmpty()) {
      if (remoteSha == effectiveLocalSha) {
        stateStore.upsertItem(remoteItem, addToParentListing = true)
        return PendingWriteProcessResult.MatchedRemoteNoDuplicate(remoteItem)
      }
      if (!mutation.pathEtagRecovered &&
        !mutation.baseContentSha256.isNullOrBlank() &&
        remoteSha == mutation.baseContentSha256.lowercase() &&
        !remoteItem.writeETag.isNullOrBlank()
      ) {
        val refreshed = mutation.copy(
          fileName = remoteItem.name,
          parentId = remoteItem.parentId,
          baseWriteETag = remoteItem.writeETag,
          pathEtagRecovered = true,
          idempotencyKey = generateId()
        )
        stateStore.updatePendingMutation(refreshed)
        stateStore.saveWriteETag(remoteItem.id, remoteItem.writeETag)
        return replaceFileWithConflictHandling(
          mutation = refreshed,
          documentId = documentId,
          parentId = remoteItem.parentId,
          fileName = remoteItem.name,
          ifMatch = remoteItem.writeETag,
          sourceFile = localFile,
          localSha256 = effectiveLocalSha,
          localModifiedAtMs = localModifiedAtMs,
          idempotencyKey = refreshed.idempotencyKey,
          context = context
        )
      }
    }

    // 2. Single streaming download of remote bytes (used for byte-comparison self-heal fallback,
    //    path-ETag shift recovery when content_sha256 is absent, and read-only server conflict copy).
    val compareFile = stateStore.allocateDownloadTempFile("conflict-${generateId()}")
    try {
      val download = downloadAuthenticated(
        context = context,
        apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}/download",
        destination = compareFile
      )
      if (isRetryableHttpStatus(download.statusCode)) {
        throw DocumentsProviderException.ServerUnreachable("Temporary error downloading remote version (${download.statusCode}).")
      }
      val downloadedFile = if (download.statusCode in 200..299 && download.file != null) {
        download.file
      } else {
        null
      }
      val headerWriteETag = DocumentMetadataHelper.normalizedStrongETag(
        download.headerValue("X-Outpost-Write-ETag")
      )
      val effectiveRemoteETag = headerWriteETag ?: remoteItem.writeETag
      val mergedRemote = if (effectiveRemoteETag != null) {
        remoteItem.copy(writeETag = effectiveRemoteETag)
      } else {
        remoteItem
      }

      if (downloadedFile != null) {
        if (DocumentsByteComparator.filesHaveIdenticalContents(localFile, downloadedFile)) {
          stateStore.upsertItem(mergedRemote, addToParentListing = true)
          return PendingWriteProcessResult.MatchedRemoteNoDuplicate(mergedRemote)
        }
        val downloadedSha = DocumentsByteComparator.sha256Hex(downloadedFile)
        if (!mutation.pathEtagRecovered &&
          !mutation.baseContentSha256.isNullOrBlank() &&
          downloadedSha == mutation.baseContentSha256.lowercase() &&
          !mergedRemote.writeETag.isNullOrBlank()
        ) {
          val refreshed = mutation.copy(
            fileName = mergedRemote.name,
            parentId = mergedRemote.parentId,
            baseWriteETag = mergedRemote.writeETag,
            pathEtagRecovered = true,
            idempotencyKey = generateId()
          )
          stateStore.updatePendingMutation(refreshed)
          stateStore.saveWriteETag(mergedRemote.id, mergedRemote.writeETag)
          return replaceFileWithConflictHandling(
            mutation = refreshed,
            documentId = documentId,
            parentId = mergedRemote.parentId,
            fileName = mergedRemote.name,
            ifMatch = mergedRemote.writeETag,
            sourceFile = localFile,
            localSha256 = effectiveLocalSha,
            localModifiedAtMs = localModifiedAtMs,
            idempotencyKey = refreshed.idempotencyKey,
            context = context
          )
        }
      }

      return handOffConflict(
        conflictKind = "version_conflict",
        mutationKind = "file_edit",
        itemId = mergedRemote.id,
        itemKind = "file",
        itemName = mergedRemote.name,
        itemPath = mergedRemote.path ?: cachedItem?.path,
        parentId = mergedRemote.parentId ?: parentId,
        mimeType = mergedRemote.mimeType ?: cachedItem?.mimeType,
        idempotencyKey = idempotencyKey,
        localFile = localFile,
        localSha256 = effectiveLocalSha,
        localModifiedAtMs = localModifiedAtMs,
        baseWriteETag = baseWriteETag,
        mutationId = mutation.mutationId,
        remoteItem = mergedRemote,
        serverFile = downloadedFile,
        context = context
      )
    } finally {
      compareFile.delete()
    }
  }

  private fun handOffConflict(
    conflictKind: String,
    mutationKind: String,
    itemId: String,
    itemKind: String,
    itemName: String,
    itemPath: String? = null,
    parentId: String? = null,
    destinationId: String? = null,
    previousName: String? = null,
    mimeType: String? = null,
    idempotencyKey: String,
    localFile: File? = null,
    localSha256: String? = null,
    localModifiedAtMs: Long,
    baseWriteETag: String? = null,
    mutationId: String? = null,
    remoteItem: DriveDocumentItem? = null,
    serverFile: File? = null,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult.HandedOffConflict {
    // Deterministic conflictId derived from mutationId so a crash between hand-off write
    // and queue removal never creates duplicate conflict entries (L4).
    val safeSuffix = (mutationId?.trim()?.takeIf { it.isNotEmpty() } ?: generateId())
      .replace(Regex("[^A-Za-z0-9._-]"), "_")
    val conflictId = "android_cnf_$safeSuffix".take(128)
    val nowIso = OutpostAuthStoreCore.formatIso8601Utc(clock())
    val localModifiedIso = OutpostAuthStoreCore.formatIso8601Utc(
      if (localModifiedAtMs > 0L) localModifiedAtMs else clock()
    )
    // Missing userId in sign-in marker must hold/retry WITHOUT triggering AuthenticationRequired
    // wipe (M6).
    val resolvedUserId = context.userId?.trim()?.takeIf { it.isNotEmpty() }
      ?: authStore.getSignInMarker().userId?.trim()?.takeIf { it.isNotEmpty() }
      ?: throw MissingUserIdForConflictHandoff("Missing signed-in userId for conflict hand-off; retrying later.")

    val serverVersion = remoteItem?.let { remote ->
      val serverSha = serverFile?.takeIf { it.isFile }?.let { DocumentsByteComparator.sha256Hex(it) }
        ?: remote.contentSha256
      ConflictHandoffServerVersion(
        contentSha256 = serverSha,
        byteSize = if (remote.isFolder) null else (serverFile?.takeIf { it.isFile }?.length() ?: remote.sizeBytes),
        writeEtag = remote.writeETag,
        modifiedAt = remote.modifiedAt,
        lastModifiedDeviceName = remote.lastModifiedDeviceName,
        lastModifiedSource = remote.lastModifiedSource
      )
    }

    val envelope = ConflictHandoffEnvelope(
      conflictId = conflictId,
      instanceUrl = context.instanceUrl,
      userId = resolvedUserId,
      source = DocumentsConflictHandoffStore.SOURCE_ANDROID_DOCUMENTS_PROVIDER,
      conflictKind = conflictKind,
      mutationKind = mutationKind,
      itemId = itemId,
      itemKind = itemKind,
      itemName = itemName,
      itemPath = itemPath,
      parentId = parentId,
      destinationId = destinationId,
      previousName = previousName,
      mimeType = mimeType,
      idempotencyKey = idempotencyKey,
      createdAt = nowIso,
      localVersion = ConflictHandoffLocalVersion(
        contentSha256 = localSha256?.takeIf { it.isNotBlank() },
        byteSize = localFile?.takeIf { it.isFile }?.length(),
        modifiedAt = localModifiedIso,
        deviceName = localDeviceName()?.trim()?.takeIf { it.isNotEmpty() },
        baseWriteEtag = baseWriteETag
      ),
      serverVersion = serverVersion
    )

    val envelopeFile = conflictHandoffStore.writeConflict(
      envelope = envelope,
      localSourceFile = localFile,
      serverSourceFile = serverFile
    )
    return PendingWriteProcessResult.HandedOffConflict(
      conflictId = conflictId,
      conflictKind = conflictKind,
      envelopeFile = envelopeFile
    )
  }

  private fun handleTusOutcome(
    outcome: DocumentsTusUploadOutcome,
    fallbackId: String?,
    parentId: String?,
    fileName: String,
    byteSize: Long,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DriveDocumentItem = when (outcome) {
    is DocumentsTusUploadOutcome.Completed -> {
      val resolvedId = outcome.itemId ?: fallbackId ?: generateId()
      if (outcome.writeETag != null) {
        stateStore.saveWriteETag(resolvedId, outcome.writeETag)
      }
      val fetched = runCatching { fetchDriveItem(resolvedId, context) }.getOrNull()
      val base = fetched ?: DriveDocumentItem(
        id = resolvedId,
        parentId = parentId,
        name = fileName,
        kind = "file",
        sizeBytes = byteSize,
        modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        writeETag = outcome.writeETag
      )
      val merged = if (outcome.writeETag != null) base.copy(writeETag = outcome.writeETag) else base
      stateStore.upsertItem(merged, addToParentListing = true)
      merged
    }
    is DocumentsTusUploadOutcome.Conflict ->
      throw DocumentsProviderException.VersionConflict(outcome.currentETag)
    is DocumentsTusUploadOutcome.NameCollision ->
      throw DocumentsProviderException.FilenameCollision(outcome.existingName)
    is DocumentsTusUploadOutcome.StorageJobConflict ->
      throw DocumentsProviderException.StorageJobConflict(outcome.message)
    is DocumentsTusUploadOutcome.Unauthenticated -> {
      clearState()
      throw DocumentsProviderException.AuthenticationRequired()
    }
    is DocumentsTusUploadOutcome.Offline ->
      throw DocumentsProviderException.ServerUnreachable(outcome.message)
    is DocumentsTusUploadOutcome.Failed ->
      throw DocumentsProviderException.LocalIoError(outcome.message)
  }

  // MARK: - Authenticated HTTP Helpers (Single 401 Refresh Retry)

  private fun ensureSignedInMarker() {
    val marker = authStore.getSignInMarker()
    if (!marker.signedIn) {
      throw DocumentsProviderException.AuthenticationRequired()
    }
  }

  private fun requireAuthenticatedBlocking(): DocumentsAuthBridge.AuthenticatedContext = runBlocking {
    when (val outcome = authBridge.acquireAccessToken()) {
      is DocumentsAuthBridge.TokenOutcome.Ready -> outcome.context
      is DocumentsAuthBridge.TokenOutcome.Unauthenticated -> {
        clearState()
        throw DocumentsProviderException.AuthenticationRequired()
      }
      is DocumentsAuthBridge.TokenOutcome.TransientFailure ->
        throw DocumentsProviderException.ServerUnreachable(outcome.message)
    }
  }

  private fun requireWriteEnabledBlocking(): DocumentsAuthBridge.AuthenticatedContext {
    val context = requireAuthenticatedBlocking()
    if (!isWriteEnabled()) {
      throw DocumentsProviderException.ReadOnlyServer()
    }
    return context
  }

  private fun sendAuthenticated(
    context: DocumentsAuthBridge.AuthenticatedContext,
    method: String,
    apiPath: String,
    queryParams: List<Pair<String, String>> = emptyList(),
    extraHeaders: Map<String, String> = emptyMap(),
    body: ByteArray? = null
  ): DocumentsHttpResponse {
    val url = DocumentsInstanceUrlResolver.resolve(context.instanceUrl, apiPath, queryParams)
      ?: throw DocumentsProviderException.InvalidOperation("Invalid Outpost Instance URL.")
    val first = httpClient.send(
      DocumentsHttpRequest(
        method = method,
        url = url,
        headers = baseHeaders(context.accessToken) + extraHeaders,
        body = body
      )
    )
    if (first.statusCode != 401) return first

    val refreshed = refreshAfter401Blocking(context)
    val second = httpClient.send(
      DocumentsHttpRequest(
        method = method,
        url = url,
        headers = baseHeaders(refreshed.accessToken) + extraHeaders,
        body = body
      )
    )
    if (second.statusCode == 401) {
      clearState()
      throw DocumentsProviderException.AuthenticationRequired()
    }
    return second
  }

  private fun downloadAuthenticated(
    context: DocumentsAuthBridge.AuthenticatedContext,
    apiPath: String,
    destination: File
  ): DocumentsDownloadResponse {
    val url = DocumentsInstanceUrlResolver.resolve(context.instanceUrl, apiPath)
      ?: throw DocumentsProviderException.InvalidOperation("Invalid Outpost Instance URL.")
    val first = httpClient.downloadToFile(
      DocumentsHttpRequest(method = "GET", url = url, headers = baseHeaders(context.accessToken)),
      destination = destination
    )
    if (first.statusCode != 401) return first

    val refreshed = refreshAfter401Blocking(context)
    val second = httpClient.downloadToFile(
      DocumentsHttpRequest(method = "GET", url = url, headers = baseHeaders(refreshed.accessToken)),
      destination = destination
    )
    if (second.statusCode == 401) {
      clearState()
      throw DocumentsProviderException.AuthenticationRequired()
    }
    return second
  }

  private fun uploadAuthenticated(
    context: DocumentsAuthBridge.AuthenticatedContext,
    apiPath: String,
    queryParams: List<Pair<String, String>>,
    extraHeaders: Map<String, String>,
    sourceFile: File
  ): DocumentsHttpResponse {
    val url = DocumentsInstanceUrlResolver.resolve(context.instanceUrl, apiPath, queryParams)
      ?: throw DocumentsProviderException.InvalidOperation("Invalid Outpost Instance URL.")
    val first = httpClient.uploadFile(
      DocumentsHttpRequest(
        method = "POST",
        url = url,
        headers = baseHeaders(context.accessToken) + extraHeaders
      ),
      sourceFile = sourceFile
    )
    if (first.statusCode != 401) return first

    val refreshed = refreshAfter401Blocking(context)
    val second = httpClient.uploadFile(
      DocumentsHttpRequest(
        method = "POST",
        url = url,
        headers = baseHeaders(refreshed.accessToken) + extraHeaders
      ),
      sourceFile = sourceFile
    )
    if (second.statusCode == 401) {
      clearState()
      throw DocumentsProviderException.AuthenticationRequired()
    }
    return second
  }

  private fun refreshAfter401Blocking(
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DocumentsAuthBridge.AuthenticatedContext = runBlocking {
    when (val outcome = authBridge.refreshAfterUnauthorized(context.accessToken, context.instanceUrl, context.userId)) {
      is DocumentsAuthBridge.TokenOutcome.Ready -> outcome.context
      is DocumentsAuthBridge.TokenOutcome.Unauthenticated -> {
        clearState()
        throw DocumentsProviderException.AuthenticationRequired()
      }
      is DocumentsAuthBridge.TokenOutcome.TransientFailure ->
        throw DocumentsProviderException.ServerUnreachable(outcome.message)
    }
  }

  private fun baseHeaders(accessToken: String): Map<String, String> = mapOf(
    "Authorization" to "Bearer $accessToken",
    "Accept" to "application/json",
    "X-Outpost-Mobile-Protocol" to DocumentsProviderConstants.DEFAULT_PROTOCOL_REVISION.toString()
  )

  private fun fetchDriveItem(
    id: String,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): DriveDocumentItem {
    val response = sendAuthenticated(
      context = context,
      method = "GET",
      apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(id)}"
    )
    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = id)
    }
    return parseDriveItem(response.body)
  }

  private fun decodeUploadItem(response: DocumentsHttpResponse): DriveDocumentItem =
    decodeItemWithHeaderETag(response)

  private fun decodeItemWithHeaderETag(response: DocumentsHttpResponse): DriveDocumentItem {
    val item = parseDriveItem(response.body)
    val headerETag = DocumentMetadataHelper.normalizedStrongETag(response.headerValue("ETag"))
    val effectiveETag = headerETag ?: item.writeETag
    if (effectiveETag != null) {
      stateStore.saveWriteETag(item.id, effectiveETag)
      return item.copy(writeETag = effectiveETag)
    }
    return item
  }

  // MARK: - JSON Parsing & HTTP Error Mapping

  private data class ParsedListing(
    val items: List<DriveDocumentItem>,
    val nextCursor: String?,
    val hasMore: Boolean
  )

  private fun parseListingResponse(body: ByteArray): ParsedListing {
    val json = try {
      JSONObject(body.toString(Charsets.UTF_8))
    } catch (e: Exception) {
      throw DocumentsProviderException.HttpError(200, "malformed_response", "Failed to decode Drive listing.")
    }
    val arr = json.optJSONArray("items")
    val items = buildList {
      if (arr != null) {
        for (i in 0 until arr.length()) {
          arr.optJSONObject(i)?.let(DriveDocumentItem::fromJson)?.let { add(it) }
        }
      }
    }
    val nextCursor = json.optString("next_cursor", "").trim().takeIf { it.isNotEmpty() && it != "null" }
    val hasMore = json.optBoolean("has_more", false) && nextCursor != null
    return ParsedListing(items = items, nextCursor = nextCursor, hasMore = hasMore)
  }

  private fun parseDriveItem(body: ByteArray): DriveDocumentItem {
    val json = try {
      JSONObject(body.toString(Charsets.UTF_8))
    } catch (e: Exception) {
      throw DocumentsProviderException.HttpError(200, "malformed_response", "Failed to decode Drive item.")
    }
    return DriveDocumentItem.fromJson(json)
      ?: throw DocumentsProviderException.HttpError(200, "malformed_response", "Drive item JSON missing required fields.")
  }

  private fun parseTransferFirstItem(body: ByteArray): DriveDocumentItem? {
    val json = runCatching { JSONObject(body.toString(Charsets.UTF_8)) }.getOrNull() ?: return null
    val arr = json.optJSONArray("items") ?: return null
    if (arr.length() == 0) return null
    return arr.optJSONObject(0)?.let(DriveDocumentItem::fromJson)
  }

  private fun parseAcceptedJobId(response: DocumentsHttpResponse): String {
    val json = runCatching { JSONObject(response.body.toString(Charsets.UTF_8)) }.getOrNull()
    val bodyJobId = json?.optString("job_id", "")?.trim().orEmpty()
    if (bodyJobId.isNotEmpty()) return bodyJobId
    val locationSegment = response.headerValue("Location")?.trim()?.substringAfterLast('/')?.trim().orEmpty()
    if (locationSegment.isNotEmpty()) return locationSegment
    throw DocumentsProviderException.HttpError(
      statusCode = response.statusCode,
      code = "malformed_response",
      message = "202 Accepted response did not include a job_id."
    )
  }

  private fun mapHttpError(
    response: DocumentsHttpResponse,
    documentId: String? = null
  ): DocumentsProviderException {
    val json = runCatching { JSONObject(response.body.toString(Charsets.UTF_8)) }.getOrNull()
    val code = json?.optString("code", "")?.takeIf { it.isNotBlank() }
    val detail = json?.optString("detail", "")?.takeIf { it.isNotBlank() }
    val title = json?.optString("title", "")?.takeIf { it.isNotBlank() }
    val message = detail ?: title ?: code ?: ""

    return when (response.statusCode) {
      401 -> DocumentsProviderException.AuthenticationRequired()
      403 -> if (code == "storage_read_only") {
        DocumentsProviderException.ReadOnlyServer()
      } else {
        DocumentsProviderException.HttpError(403, code, message)
      }
      404, 410 -> DocumentsProviderException.NotFound(documentId ?: "")
      408, 425, 429, 500, 502, 503, 504, 507 -> DocumentsProviderException.ServerUnreachable(
        message.ifEmpty { "Outpost server is temporarily unavailable (${response.statusCode})." }
      )
      409 -> when (code) {
        "storage_job_conflict" -> DocumentsProviderException.StorageJobConflict(
          message.ifEmpty { "Another Drive storage operation is running; retrying shortly." }
        )
        "already_exists", "name_conflict" -> {
          val existingName = json?.optString("existing_name", "")?.takeIf { it.isNotBlank() }
          DocumentsProviderException.FilenameCollision(existingName)
        }
        else -> DocumentsProviderException.HttpError(409, code, message)
      }
      412 -> {
        val etag = json?.optString("etag", "")?.takeIf { it.isNotBlank() }
          ?: json?.optString("current_etag", "")?.takeIf { it.isNotBlank() }
          ?: response.headerValue("ETag")
        DocumentsProviderException.VersionConflict(etag)
      }
      422 -> if (code == "invalid_name") {
        DocumentsProviderException.InvalidName(message.ifEmpty { "Invalid filename." })
      } else {
        DocumentsProviderException.HttpError(422, code, message)
      }
      else -> DocumentsProviderException.HttpError(response.statusCode, code, message)
    }
  }

  companion object {
    private const val MAX_LISTING_PAGES = 25
    const val CAPABILITY_PRECONDITIONS_NOTICE = "Needs Outpost server 1.1.0 or later"

    fun defaultLocalDeviceName(): String {
      val model = runCatching { android.os.Build.MODEL }.getOrNull()?.trim().orEmpty()
      val manufacturer = runCatching { android.os.Build.MANUFACTURER }.getOrNull()?.trim().orEmpty()
      return when {
        model.isNotEmpty() && manufacturer.isNotEmpty() && !model.startsWith(manufacturer, ignoreCase = true) ->
          "$manufacturer $model"
        model.isNotEmpty() -> model
        manufacturer.isNotEmpty() -> manufacturer
        else -> "Android"
      }
    }
  }
}

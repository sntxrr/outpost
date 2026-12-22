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
    if (documentId == DocumentsProviderConstants.ROOT_DOCUMENT_ID) {
      val cachedRoot = stateStore.getCachedFolderListing(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
      return DocumentMetadataHelper.rootDocumentRow(
        writeEnabled = writeEnabled,
        lastModifiedMs = cachedRoot?.fetchedAtMs ?: 0L
      )
    }

    stateStore.getCachedItem(documentId)?.let { cached ->
      return DocumentMetadataHelper.toDocumentRow(
        item = cached,
        writeEnabled = writeEnabled,
        overrideWriteETag = stateStore.getWriteETag(documentId)
      )
    }

    // Stale persisted content:// URI or uncached item -> fetch single item metadata.
    val context = requireAuthenticatedBlocking()
    val fetched = fetchDriveItem(documentId, context)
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
    val normalizedParent = parentDocumentId.trim().ifEmpty { DocumentsProviderConstants.ROOT_DOCUMENT_ID }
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

    if (!isFresh) {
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

    // If this document has a locally staged pending write, serve the local staged bytes
    // immediately so the user sees their unsent offline edits consistently.
    stateStore.findPendingWriteForDocument(documentId)?.let { pending ->
      val staged = stateStore.stagedWritePayloadFile(pending.writeId)
      if (staged.isFile) {
        val copy = stateStore.allocateDownloadTempFile("read-${generateId()}")
        staged.copyTo(copy, overwrite = true)
        return copy
      }
    }

    val cachedItem = stateStore.getCachedItem(documentId)
    val item = cachedItem ?: fetchDriveItem(documentId, context).also { stateStore.upsertItem(it) }
    if (item.isFolder) {
      throw DocumentsProviderException.InvalidOperation("Folders cannot be opened as file streams.")
    }

    val destination = stateStore.allocateDownloadTempFile("read-${generateId()}")
    val download = downloadAuthenticated(
      context = context,
      apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}/download",
      destination = destination
    )
    if (download.statusCode !in 200..299 || download.file == null) {
      destination.delete()
      throw mapHttpError(
        DocumentsHttpResponse(download.statusCode, download.headers, download.errorBody),
        documentId = documentId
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
    val isPendingNew = documentId.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX)
    var item = stateStore.getCachedItem(documentId)
    var baseWriteETag = stateStore.getWriteETag(documentId)

    if (!isPendingNew && (item == null || baseWriteETag == null)) {
      try {
        val fetched = fetchDriveItem(documentId, context)
        item = fetched
        stateStore.upsertItem(fetched)
        if (baseWriteETag == null) {
          baseWriteETag = DocumentMetadataHelper.normalizedStrongETag(fetched.writeETag)
        }
      } catch (e: Throwable) {
        if (!DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) throw e
        if (item == null) {
          throw DocumentsProviderException.ServerUnreachable(e.message ?: "Offline and item metadata unavailable.", e)
        }
      }
    }

    val resolvedItem = item ?: throw DocumentsProviderException.NotFound(documentId)
    if (resolvedItem.isFolder) {
      throw DocumentsProviderException.InvalidOperation("Cannot open a folder for writing.")
    }

    val writeId = generateId()
    val stagedFile = stateStore.stagedWritePayloadFile(writeId)
    stagedFile.parentFile?.mkdirs()

    if (truncate) {
      FileOutputStream(stagedFile).use { it.fd.sync() }
    } else {
      val existingPending = stateStore.findPendingWriteForDocument(documentId)
        ?.let { stateStore.stagedWritePayloadFile(it.writeId) }
        ?.takeIf { it.isFile }
      if (existingPending != null) {
        existingPending.copyTo(stagedFile, overwrite = true)
      } else if (!isPendingNew) {
        val download = downloadAuthenticated(
          context = context,
          apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}/download",
          destination = stagedFile
        )
        if (download.statusCode in 200..299) {
          val headerETag = DocumentMetadataHelper.normalizedStrongETag(download.headerValue("X-Outpost-Write-ETag"))
          if (headerETag != null) {
            baseWriteETag = headerETag
            stateStore.saveWriteETag(documentId, headerETag)
          }
        } else {
          FileOutputStream(stagedFile).use { it.fd.sync() }
        }
      } else {
        FileOutputStream(stagedFile).use { it.fd.sync() }
      }
    }

    return StagedWriteSession(
      writeId = writeId,
      documentId = documentId,
      parentId = resolvedItem.parentId,
      fileName = resolvedItem.name,
      baseWriteETag = baseWriteETag,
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
    stateStore.savePendingWrite(pending)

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
   * the Outpost React Native app. Handles:
   * - Simple upload (`<= 5 MiB`) and `outpost-tus` (`> 5 MiB`, `TransferProcess.FILE_PROVIDER`).
   * - `If-Match` replace with content-checked `412` conflict resolution (`keep_both` only on
   *   true byte divergence; zero duplicate when bytes match remote).
   * - Offline retention (`RetryOffline`) so WorkManager replays when connectivity returns.
   * - Account/instance mismatch protection.
   */
  fun processPendingWrite(writeId: String): PendingWriteProcessResult {
    val pending = stateStore.getPendingWrite(writeId)
      ?: return PendingWriteProcessResult.Discarded("Pending write $writeId no longer exists.")

    val payloadFile = stateStore.stagedWritePayloadFile(writeId)
    if (!payloadFile.isFile) {
      stateStore.removePendingWrite(writeId)
      return PendingWriteProcessResult.Discarded("Staged payload missing for $writeId.")
    }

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
    val pendingOrigin = DocumentsInstanceUrlResolver.normalizeOrigin(pending.instanceUrl)
    val userMatches = pending.userId == null || context.userId == null || pending.userId == context.userId
    if (currentOrigin != pendingOrigin || !userMatches) {
      stateStore.removePendingWrite(writeId)
      return PendingWriteProcessResult.Discarded("Account or instance mismatch.")
    }

    return try {
      val parentDocId = pending.parentId ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID
      if (pending.isNewPendingDocument || pending.baseWriteETag == null) {
        val uploaded = uploadNewFile(
          parentId = pending.parentId,
          fileName = pending.fileName,
          sourceFile = payloadFile,
          idempotencyKey = pending.idempotencyKey,
          context = context
        )
        stateStore.removePendingWrite(writeId)
        if (pending.isNewPendingDocument) {
          stateStore.removeItem(pending.documentId)
        }
        stateStore.upsertItem(uploaded, addToParentListing = true)
        changeNotifier.notifyChildDocumentsChanged(parentDocId)
        PendingWriteProcessResult.Succeeded(uploaded)
      } else {
        val result = replaceFileWithConflictHandling(
          documentId = pending.documentId,
          parentId = pending.parentId,
          fileName = pending.fileName,
          ifMatch = pending.baseWriteETag,
          sourceFile = payloadFile,
          idempotencyKey = pending.idempotencyKey,
          context = context
        )
        stateStore.removePendingWrite(writeId)
        changeNotifier.notifyChildDocumentsChanged(parentDocId)
        result
      }
    } catch (e: Throwable) {
      when {
        e is DocumentsProviderException.AuthenticationRequired -> {
          clearState()
          PendingWriteProcessResult.Unauthenticated
        }
        DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e) ->
          PendingWriteProcessResult.RetryOffline(e.message ?: "Network unavailable.")
        else -> {
          stateStore.removePendingWrite(writeId)
          PendingWriteProcessResult.Discarded(e.message ?: "Upload failed.")
        }
      }
    }
  }

  // MARK: - Create Document / Create Folder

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
    val remoteParentId = normalizedParent.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }

    if (mimeType == DocumentsProviderConstants.DIRECTORY_MIME_TYPE) {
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
            "Idempotency-Key" to generateId()
          ),
          body = payload
        )
      } catch (e: Throwable) {
        if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
          throw DocumentsProviderException.OfflineMutationNotSupported("create folders")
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

    // Regular file: create 0-byte placeholder on server via collision=keep_both -> stable itm_... + write_etag.
    val emptyFile = stateStore.allocateDownloadTempFile("empty-${generateId()}")
    try {
      FileOutputStream(emptyFile).use { it.fd.sync() }
      val created = uploadNewFile(
        parentId = remoteParentId,
        fileName = trimmedName,
        sourceFile = emptyFile,
        idempotencyKey = generateId(),
        context = context
      )
      stateStore.upsertItem(created, addToParentListing = true)
      changeNotifier.notifyChildDocumentsChanged(normalizedParent)
      return created.id
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        // Offline file save: allocate a durable pending placeholder so openDocument("w")
        // can stage bytes and WorkManager uploads with collision=keep_both on reconnect.
        val pendingId = "${DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX}${generateId()}"
        val placeholder = DriveDocumentItem(
          id = pendingId,
          parentId = remoteParentId,
          name = trimmedName,
          kind = "file",
          sizeBytes = 0L,
          modifiedAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
          mimeType = mimeType
        )
        stateStore.upsertItem(placeholder, addToParentListing = true)
        changeNotifier.notifyChildDocumentsChanged(normalizedParent)
        return pendingId
      }
      throw e
    } finally {
      emptyFile.delete()
    }
  }

  // MARK: - Structural Mutations (Online-Only: Rename, Move, Delete -> Trash)

  fun renameDocument(documentId: String, displayName: String): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val trimmedName = displayName.trim()
    if (trimmedName.isEmpty()) {
      throw DocumentsProviderException.InvalidName("Filename must not be empty.")
    }
    val payload = JSONObject().put("name", trimmedName).toString().toByteArray(Charsets.UTF_8)
    val response = try {
      sendAuthenticated(
        context = context,
        method = "PATCH",
        apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}",
        extraHeaders = mapOf("Content-Type" to "application/json"),
        body = payload
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        throw DocumentsProviderException.OfflineMutationNotSupported("rename items")
      }
      throw e
    }

    val existingParent = stateStore.getCachedItem(documentId)?.normalizedParentDocumentId
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          val refreshed = fetchDriveItem(documentId, context)
          stateStore.upsertItem(refreshed, addToParentListing = true)
          changeNotifier.notifyChildDocumentsChanged(refreshed.normalizedParentDocumentId)
          MutationOutcome(documentId = refreshed.id, item = refreshed, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.invalidateFolderFreshness(existingParent)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = documentId, item = null, jobStillRunning = true)
        }
      }
    }

    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = documentId)
    }
    val renamed = parseDriveItem(response.body)
    stateStore.upsertItem(renamed, addToParentListing = true)
    changeNotifier.notifyChildDocumentsChanged(renamed.normalizedParentDocumentId)
    return MutationOutcome(documentId = renamed.id, item = renamed, jobStillRunning = false)
  }

  fun moveDocument(
    sourceDocumentId: String,
    sourceParentDocumentId: String?,
    targetParentDocumentId: String
  ): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val normalizedTarget = targetParentDocumentId.trim().ifEmpty { DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val remoteDestinationId = normalizedTarget.takeIf { it != DocumentsProviderConstants.ROOT_DOCUMENT_ID }
    val normalizedSourceParent = sourceParentDocumentId?.trim()?.takeIf { it.isNotEmpty() }
      ?: stateStore.getCachedItem(sourceDocumentId)?.normalizedParentDocumentId
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    val payload = JSONObject().apply {
      put("item_ids", JSONArray(listOf(sourceDocumentId)))
      put("operation", "move")
      if (remoteDestinationId != null) put("destination_id", remoteDestinationId)
    }.toString().toByteArray(Charsets.UTF_8)

    val response = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/items/transfer",
        extraHeaders = mapOf("Content-Type" to "application/json"),
        body = payload
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        throw DocumentsProviderException.OfflineMutationNotSupported("move items")
      }
      throw e
    }

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          val refreshed = fetchDriveItem(sourceDocumentId, context)
          stateStore.moveItemInCache(sourceDocumentId, normalizedSourceParent, normalizedTarget, refreshed)
          changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
          changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
          MutationOutcome(documentId = refreshed.id, item = refreshed, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.invalidateFolderFreshness(normalizedSourceParent)
          stateStore.invalidateFolderFreshness(normalizedTarget)
          changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
          changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
          MutationOutcome(documentId = sourceDocumentId, item = null, jobStillRunning = true)
        }
      }
    }

    if (response.statusCode !in 200..299) {
      throw mapHttpError(response, documentId = sourceDocumentId)
    }
    val moved = parseTransferFirstItem(response.body)
    stateStore.moveItemInCache(sourceDocumentId, normalizedSourceParent, normalizedTarget, moved)
    changeNotifier.notifyChildDocumentsChanged(normalizedSourceParent)
    changeNotifier.notifyChildDocumentsChanged(normalizedTarget)
    return MutationOutcome(documentId = moved?.id ?: sourceDocumentId, item = moved, jobStillRunning = false)
  }

  /**
   * Deletes an item by moving it to Outpost Trash (`POST /api/v1/drive/trash`).
   * Trash browsing remains inside the Outpost app.
   */
  fun deleteDocument(documentId: String): MutationOutcome {
    val context = requireWriteEnabledBlocking()
    val existingParent = stateStore.getCachedItem(documentId)?.normalizedParentDocumentId
      ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

    val payload = JSONObject()
      .put("item_ids", JSONArray(listOf(documentId)))
      .toString()
      .toByteArray(Charsets.UTF_8)

    val response = try {
      sendAuthenticated(
        context = context,
        method = "POST",
        apiPath = "/api/v1/drive/trash",
        extraHeaders = mapOf("Content-Type" to "application/json"),
        body = payload
      )
    } catch (e: Throwable) {
      if (DocumentsInstanceUrlResolver.isOfflineOrNetworkError(e)) {
        throw DocumentsProviderException.OfflineMutationNotSupported("delete items")
      }
      throw e
    }

    if (response.statusCode == 204 || response.statusCode == 200) {
      stateStore.removeItem(documentId)
      changeNotifier.notifyChildDocumentsChanged(existingParent)
      return MutationOutcome(documentId = documentId, jobStillRunning = false)
    }

    if (response.statusCode == 202) {
      val jobId = parseAcceptedJobId(response)
      return when (pollJob(jobId, context)) {
        is JobPollOutcome.Succeeded -> {
          stateStore.removeItem(documentId)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = documentId, jobStillRunning = false)
        }
        is JobPollOutcome.StillRunning -> {
          stateStore.removeItem(documentId)
          stateStore.invalidateFolderFreshness(existingParent)
          changeNotifier.notifyChildDocumentsChanged(existingParent)
          MutationOutcome(documentId = documentId, jobStillRunning = true)
        }
      }
    }

    throw mapHttpError(response, documentId = documentId)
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
    val apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}/thumbnail"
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
      } else if (response.statusCode == 404) {
        throw DocumentsProviderException.JobFailed("Background storage job $jobId was not found.")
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
          collision = "keep_both",
          ifMatch = null,
          idempotencyKey = idempotencyKey,
          ownerProcess = TransferProcess.FILE_PROVIDER
        )
      )
      return handleTusOutcome(outcome, fallbackId = null, parentId = parentId, fileName = fileName, byteSize = byteSize, context = context)
    }

    val query = buildList {
      add("name" to fileName)
      add("collision" to "keep_both")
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
    documentId: String,
    parentId: String?,
    fileName: String,
    ifMatch: String,
    sourceFile: File,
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
          documentId = documentId,
          parentId = parentId,
          fileName = fileName,
          localFile = sourceFile,
          context = context
        )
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
    if (response.statusCode == 412) {
      return resolve412Conflict(
        documentId = documentId,
        parentId = parentId,
        fileName = fileName,
        localFile = sourceFile,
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
   * 1. Stream current remote bytes into a temporary file.
   * 2. Compare local bytes vs remote bytes using constant-memory 64 KiB chunks.
   * 3. If identical -> treat as succeeded with ZERO duplicate.
   * 4. If genuinely diverged -> upload a numbered conflict copy (`collision=keep_both`)
   *    and trigger parent folder refresh.
   */
  private fun resolve412Conflict(
    documentId: String,
    parentId: String?,
    fileName: String,
    localFile: File,
    context: DocumentsAuthBridge.AuthenticatedContext
  ): PendingWriteProcessResult {
    val compareFile = stateStore.allocateDownloadTempFile("conflict-${generateId()}")
    try {
      val download = downloadAuthenticated(
        context = context,
        apiPath = "/api/v1/drive/items/${DocumentsInstanceUrlResolver.encodePathSegment(documentId)}/download",
        destination = compareFile
      )
      if (download.statusCode in 200..299 && download.file != null) {
        if (DocumentsByteComparator.filesHaveIdenticalContents(localFile, download.file)) {
          val remoteWriteETag = DocumentMetadataHelper.normalizedStrongETag(
            download.headerValue("X-Outpost-Write-ETag")
          )
          val remoteItem = fetchDriveItem(documentId, context)
          val effectiveETag = remoteWriteETag ?: remoteItem.writeETag
          val merged = if (effectiveETag != null) remoteItem.copy(writeETag = effectiveETag) else remoteItem
          stateStore.upsertItem(merged, addToParentListing = true)
          return PendingWriteProcessResult.MatchedRemoteNoDuplicate(merged)
        }
      }
    } finally {
      compareFile.delete()
    }

    val conflictItem = uploadNewFile(
      parentId = parentId,
      fileName = fileName,
      sourceFile = localFile,
      idempotencyKey = generateId(),
      context = context
    )
    stateStore.upsertItem(conflictItem, addToParentListing = true)
    return PendingWriteProcessResult.UploadedConflictCopy(conflictItem)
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

  private fun decodeUploadItem(response: DocumentsHttpResponse): DriveDocumentItem {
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
      404 -> DocumentsProviderException.NotFound(documentId ?: "")
      409 -> if (code == "already_exists") {
        val existingName = json?.optString("existing_name", "")?.takeIf { it.isNotBlank() }
        DocumentsProviderException.FilenameCollision(existingName)
      } else {
        DocumentsProviderException.HttpError(409, code, message)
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
      503 -> DocumentsProviderException.ServerUnreachable(
        message.ifEmpty { "Outpost server is temporarily unavailable." }
      )
      else -> DocumentsProviderException.HttpError(response.statusCode, code, message)
    }
  }

  companion object {
    private const val MAX_LISTING_PAGES = 25
  }
}

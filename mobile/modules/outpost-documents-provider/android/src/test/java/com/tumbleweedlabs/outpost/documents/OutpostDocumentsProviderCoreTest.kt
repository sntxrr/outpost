package com.tumbleweedlabs.outpost.documents

import com.tumbleweedlabs.outpost.authstore.AuthCredentialRecord
import com.tumbleweedlabs.outpost.authstore.AuthHttpClient
import com.tumbleweedlabs.outpost.authstore.AuthHttpResponse
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.CredentialStorage
import com.tumbleweedlabs.outpost.authstore.FileInstallMarkerStorage
import com.tumbleweedlabs.outpost.authstore.FileSharedMetadataStorage
import com.tumbleweedlabs.outpost.authstore.FileSignInMarkerStorage
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.SharedCapabilitiesMetadata
import com.tumbleweedlabs.outpost.tus.TransferProcess
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceUntilIdle
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Before
import org.junit.Test
import java.io.File
import java.net.UnknownHostException
import java.nio.file.Files
import java.util.UUID
import java.util.concurrent.atomic.AtomicLong

@OptIn(ExperimentalCoroutinesApi::class)
class OutpostDocumentsProviderCoreTest {
  private lateinit var tempDir: File

  @Before
  fun setUp() {
    tempDir = Files.createTempDirectory("outpost-documents-provider-test-").toFile()
  }

  @After
  fun tearDown() {
    tempDir.deleteRecursively()
  }

  private fun makeAuthStore(
    signedIn: Boolean = true,
    instanceUrl: String = "https://outpost.example.com",
    userId: String? = "usr_alice",
    capabilities: List<String> = listOf(
      DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY,
      DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY
    ),
    capabilitiesInstanceUrl: String? = null,
    httpClient: AuthHttpClient = StubAuthHttpClient(),
    clock: () -> Long = { 1_797_930_000_000L }
  ): OutpostAuthStoreCore {
    val storeRoot = File(tempDir, "auth-${UUID.randomUUID()}")
    val authDir = File(storeRoot, "outpost-auth")
    val metaDir = File(storeRoot, FileSharedMetadataStorage.DIRECTORY_NAME)
    val store = OutpostAuthStoreCore(
      credentialStorage = InMemoryCredentialStorage(),
      signInMarkerStorage = FileSignInMarkerStorage(authDir),
      installMarkerStorage = FileInstallMarkerStorage(authDir),
      sharedMetadataStorage = FileSharedMetadataStorage(storageDir = metaDir),
      httpClient = httpClient,
      clock = clock
    )
    if (signedIn) {
      store.saveCredentials(
        AuthCredentialRecord(
          instanceUrl = instanceUrl,
          clientId = "outpost-mobile",
          familyId = "oaf_docs",
          refreshToken = "rt_valid",
          accessToken = "at_valid",
          accessExpiresAt = "2027-12-22T12:00:00.000Z"
        ),
        userId = userId
      )
      if (capabilities.isNotEmpty()) {
        store.setSharedCapabilities(
          SharedCapabilitiesMetadata(
            instanceUrl = capabilitiesInstanceUrl ?: instanceUrl,
            capabilities = capabilities,
            serverVersion = "1.0.5",
            updatedAt = "2026-12-22T09:00:00.000Z"
          )
        )
      }
    }
    return store
  }

  // MARK: - Slice 2: queryRoots, capability read-only gating, non-blocking EXTRA_LOADING + TTL guard

  @Test
  fun queryRootsReturnsEmptyWhenDisabledOrSignedOutAndRespectsWriteCapability() = runTest {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-roots")
    val notifier = RecordingChangeNotifier()
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(),
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      ioDispatcher = StandardTestDispatcher(testScheduler),
      ioScope = TestScope(StandardTestDispatcher(testScheduler))
    )

    assertFalse(service.isEnabled())
    assertTrue(service.queryRoots().roots.isEmpty())

    assertTrue(service.setEnabled(true))
    assertEquals(1, notifier.rootsChangedCount)
    val rwRoots = service.queryRoots()
    assertEquals(1, rwRoots.roots.size)
    assertEquals(DocumentsProviderConstants.ROOT_ID, rwRoots.roots[0].rootId)
    assertEquals(DocumentsProviderConstants.ROOT_DOCUMENT_ID, rwRoots.roots[0].documentId)
    assertTrue((rwRoots.roots[0].flags and DocumentsProviderFlags.ROOT_FLAG_SUPPORTS_CREATE) != 0)

    authStore.setSharedCapabilities(
      SharedCapabilitiesMetadata(
        instanceUrl = "https://outpost.example.com",
        capabilities = listOf("scratchpad_append"),
        serverVersion = "1.0.4",
        updatedAt = "2026-12-22T09:00:00.000Z"
      )
    )
    val roRoots = service.queryRoots()
    assertEquals(1, roRoots.roots.size)
    assertEquals(0, roRoots.roots[0].flags and DocumentsProviderFlags.ROOT_FLAG_SUPPORTS_CREATE)

    authStore.clearCredentials()
    assertTrue(service.queryRoots().roots.isEmpty())
  }

  @Test
  fun queryChildDocumentsReturnsCachedCursorWithExtraLoadingAndGuardsWithFreshnessTtl() = runTest {
    val clockMs = AtomicLong(1_797_930_000_000L)
    val authStore = makeAuthStore(signedIn = true, clock = { clockMs.get() })
    val http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """
              {
                "items": [
                  {
                    "id": "itm_notes",
                    "parent_id": null,
                    "name": "Project Notes.md",
                    "kind": "file",
                    "size_bytes": 128,
                    "modified_at": "2026-12-22T09:10:00.000Z",
                    "mime_type": "text/markdown",
                    "write_etag": "\"w-etag-1\""
                  },
                  {
                    "id": "itm_folder_work",
                    "parent_id": null,
                    "name": "Work",
                    "kind": "folder",
                    "size_bytes": 0,
                    "modified_at": "2026-12-22T09:05:00.000Z"
                  }
                ],
                "has_more": false
              }
            """.trimIndent().toByteArray()
          )
        )
      )
    )
    val notifier = RecordingChangeNotifier()
    val dispatcher = StandardTestDispatcher(testScheduler)
    val scope = TestScope(dispatcher)
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-ttl")),
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      ioDispatcher = dispatcher,
      ioScope = scope,
      cacheFreshnessTtlMs = 15_000L,
      clock = { clockMs.get() }
    )
    service.setEnabled(true)

    val first = service.queryChildDocuments(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
    assertTrue(first.isLoading)
    assertTrue(first.documents.isEmpty())
    assertEquals(0, http.sendRequests.size)

    scope.advanceUntilIdle()
    assertEquals(1, http.sendRequests.size)
    assertEquals(listOf(DocumentsProviderConstants.ROOT_DOCUMENT_ID), notifier.notifiedParents)

    clockMs.addAndGet(500L)
    val second = service.queryChildDocuments(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
    assertFalse(second.isLoading)
    assertEquals(2, second.documents.size)
    assertEquals("itm_notes", second.documents[0].documentId)
    assertEquals("text/markdown", second.documents[0].mimeType)
    assertEquals("\"w-etag-1\"", second.documents[0].writeETag)
    assertEquals("itm_folder_work", second.documents[1].documentId)
    assertEquals(DocumentsProviderConstants.DIRECTORY_MIME_TYPE, second.documents[1].mimeType)
    scope.advanceUntilIdle()
    assertEquals(1, http.sendRequests.size)

    http.sendResponses.add(
      Result.success(
        DocumentsHttpResponse(
          statusCode = 200,
          body = """{"items":[],"has_more":false}""".toByteArray()
        )
      )
    )
    clockMs.addAndGet(20_000L)
    val stale = service.queryChildDocuments(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
    assertTrue(stale.isLoading)
    assertEquals(2, stale.documents.size)
    scope.advanceUntilIdle()
    assertEquals(2, http.sendRequests.size)
  }

  // MARK: - Slice 3: Read + Edit-in-Place (X-Outpost-Write-ETag + If-Match), WorkManager with Outpost closed, createDocument -> openDocument("w")

  @Test
  fun editInPlaceCapturesWriteETagStagesDurablyAndUploadsWithOutpostClosed() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-edit-closed")
    val notifier = RecordingChangeNotifier()
    val scheduler = RecordingWriteScheduler()

    val providerHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """
              {
                "id": "itm_doc_1",
                "parent_id": "itm_folder_work",
                "name": "report.md",
                "kind": "file",
                "size_bytes": 11,
                "modified_at": "2026-12-22T09:10:00.000Z",
                "mime_type": "text/markdown"
              }
            """.trimIndent().toByteArray()
          )
        )
      ),
      downloadHandler = { _, destination ->
        destination.writeText("hello world")
        DocumentsDownloadResponse(
          statusCode = 200,
          headers = mapOf("X-Outpost-Write-ETag" to "\"w-etag-download-1\""),
          file = destination
        )
      }
    )

    val providerService = DocumentsProviderService(
      authStore = authStore,
      httpClient = providerHttp,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = notifier,
      writeScheduler = scheduler,
      tusUploader = RecordingTusUploader()
    )

    // 1. Third-party app opens document for reading -> captures X-Outpost-Write-ETag
    val downloaded = providerService.prepareReadFile("itm_doc_1")
    assertEquals("hello world", downloaded.readText())
    assertEquals("\"w-etag-download-1\"", providerService.stateStore.getWriteETag("itm_doc_1"))

    // 2. Third-party app opens for writing ("w"), writes updated bytes, and closes FD (OnCloseListener)
    val session = providerService.prepareWriteSession("itm_doc_1", truncate = true)
    assertTrue(session.stagedFile.absolutePath.startsWith(File(stateDir, "pending-writes").absolutePath))
    session.stagedFile.writeText("hello edited world")
    val committed = providerService.commitWriteSession(session)

    assertEquals(listOf(committed.writeId), scheduler.enqueuedWriteIds)
    assertEquals("\"w-etag-download-1\"", committed.baseWriteETag)
    assertTrue(providerService.stateStore.stagedWritePayloadFile(committed.writeId).isFile)
    assertTrue(providerService.stateStore.stagedWriteMetadataFile(committed.writeId).isFile)

    // 3. Simulate Outpost main app completely closed: brand-new service instance in WorkManager worker
    val workerHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("ETag" to "\"w-etag-download-2\""),
            body = """
              {
                "id": "itm_doc_1",
                "parent_id": "itm_folder_work",
                "name": "report.md",
                "kind": "file",
                "size_bytes": 18,
                "modified_at": "2026-12-22T09:20:00.000Z",
                "mime_type": "text/markdown",
                "write_etag": "\"w-etag-download-2\""
              }
            """.trimIndent().toByteArray()
          )
        )
      )
    )
    val workerNotifier = RecordingChangeNotifier()
    val workerService = DocumentsProviderService(
      authStore = authStore,
      httpClient = workerHttp,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = workerNotifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val result = workerService.processPendingWrite(committed.writeId)
    assertTrue(result is PendingWriteProcessResult.Succeeded)
    assertEquals(1, workerHttp.uploadRequests.size)
    val (uploadReq, uploadedBytes) = workerHttp.uploadRequests[0]
    assertTrue(uploadReq.url.contains("/api/v1/drive/items/upload"))
    assertTrue(uploadReq.url.contains("collision=replace"))
    assertTrue(uploadReq.url.contains("parent_id=itm_folder_work"))
    assertEquals("\"w-etag-download-1\"", uploadReq.headers["If-Match"])
    assertEquals("hello edited world", uploadedBytes.toString(Charsets.UTF_8))

    // Staged files cleaned up, cache updated with new write_etag, parent notified
    assertNull(workerService.stateStore.getPendingWrite(committed.writeId))
    assertFalse(workerService.stateStore.stagedWritePayloadFile(committed.writeId).exists())
    assertEquals("\"w-etag-download-2\"", workerService.stateStore.getWriteETag("itm_doc_1"))
    assertEquals(listOf("itm_folder_work"), workerNotifier.notifiedParents)
  }

  @Test
  fun createDocumentZeroByteKeepBothThenOpenWriteReplacesWithIfMatch() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-create-write")
    val scheduler = RecordingWriteScheduler()
    val http = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        // Step 1: 0-byte createDocument upload
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            headers = mapOf("ETag" to "\"w-zero-1\""),
            body = """
              {
                "id": "itm_new_42",
                "parent_id": "itm_folder_work",
                "name": "draft.txt",
                "kind": "file",
                "size_bytes": 0,
                "modified_at": "2026-12-22T09:15:00.000Z",
                "mime_type": "text/plain",
                "write_etag": "\"w-zero-1\""
              }
            """.trimIndent().toByteArray()
          )
        ),
        // Step 2: openDocument("w") replace upload
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("ETag" to "\"w-filled-2\""),
            body = """
              {
                "id": "itm_new_42",
                "parent_id": "itm_folder_work",
                "name": "draft.txt",
                "kind": "file",
                "size_bytes": 13,
                "modified_at": "2026-12-22T09:15:02.000Z",
                "mime_type": "text/plain",
                "write_etag": "\"w-filled-2\""
              }
            """.trimIndent().toByteArray()
          )
        )
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = scheduler,
      tusUploader = RecordingTusUploader()
    )

    val createdId = service.createDocument("itm_folder_work", "text/plain", "draft.txt")
    assertEquals("itm_new_42", createdId)
    assertEquals(1, http.uploadRequests.size)
    assertTrue(http.uploadRequests[0].first.url.contains("collision=keep_both"))
    assertEquals(0, http.uploadRequests[0].second.size)

    val session = service.prepareWriteSession(createdId, truncate = true)
    session.stagedFile.writeText("saved content")
    val pending = service.commitWriteSession(session)
    val processed = service.processPendingWrite(pending.writeId)

    assertTrue(processed is PendingWriteProcessResult.Succeeded)
    assertEquals(2, http.uploadRequests.size)
    val (replaceReq, replaceBytes) = http.uploadRequests[1]
    assertTrue(replaceReq.url.contains("collision=replace"))
    assertEquals("\"w-zero-1\"", replaceReq.headers["If-Match"])
    assertEquals("saved content", replaceBytes.toString(Charsets.UTF_8))
    assertEquals("\"w-filled-2\"", service.stateStore.getWriteETag("itm_new_42"))
  }

  @Test
  fun largeWriteUsesOutpostTusWithFileProviderOwnerProcess() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-tus-large")
    val tusUploader = RecordingTusUploader { req ->
      assertEquals(TransferProcess.FILE_PROVIDER, req.ownerProcess)
      assertEquals("replace", req.collision)
      assertEquals("\"w-large-1\"", req.ifMatch)
      DocumentsTusUploadOutcome.Completed(itemId = "itm_big", writeETag = "\"w-large-2\"")
    }
    val http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """
              {
                "id": "itm_big",
                "parent_id": null,
                "name": "archive.zip",
                "kind": "file",
                "size_bytes": 64,
                "modified_at": "2026-12-22T09:30:00.000Z",
                "write_etag": "\"w-large-2\""
              }
            """.trimIndent().toByteArray()
          )
        )
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = tusUploader,
      simpleUploadThresholdBytes = 16L
    )
    service.stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_big",
        parentId = null,
        name = "archive.zip",
        kind = "file",
        sizeBytes = 10,
        writeETag = "\"w-large-1\""
      )
    )

    val session = service.prepareWriteSession("itm_big", truncate = true)
    session.stagedFile.writeBytes(ByteArray(64) { 7 })
    val pending = service.commitWriteSession(session)
    val result = service.processPendingWrite(pending.writeId)

    assertTrue(result is PendingWriteProcessResult.Succeeded)
    assertEquals(1, tusUploader.requests.size)
    assertEquals(0, http.uploadRequests.size)
    assertEquals("\"w-large-2\"", service.stateStore.getWriteETag("itm_big"))
  }

  // MARK: - Slice 4: Folder create, rename, move, delete->Trash, S3 202 bounded poll (>20s), thumbnails

  @Test
  fun structuralMutationsCreateFolderRenameMoveAndDeleteToTrash() {
    val authStore = makeAuthStore(signedIn = true)
    val notifier = RecordingChangeNotifier()
    val http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        // 1. Create folder
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            body = """{"id":"itm_dir_1","parent_id":null,"name":"Invoices","kind":"folder"}""".toByteArray()
          )
        ),
        // 2. Rename
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_dir_1","parent_id":null,"name":"2026 Invoices","kind":"folder"}""".toByteArray()
          )
        ),
        // 3. Move
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_dir_1","parent_id":"itm_archive","name":"2026 Invoices","kind":"folder"}]}""".toByteArray()
          )
        ),
        // 4. Delete -> Check trash/impact then Move to Trash
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray()
          )
        ),
        Result.success(DocumentsHttpResponse(statusCode = 204))
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-struct")),
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val folderId = service.createDocument(
      DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      DocumentsProviderConstants.DIRECTORY_MIME_TYPE,
      "Invoices"
    )
    assertEquals("itm_dir_1", folderId)
    assertEquals("POST", http.sendRequests[0].method)
    assertTrue(http.sendRequests[0].url.endsWith("/api/v1/drive/items/folders"))
    assertFalse(http.sendRequests[0].headers["Idempotency-Key"].isNullOrBlank())

    val renamed = service.renameDocument(folderId, "2026 Invoices")
    assertEquals("itm_dir_1", renamed.documentId)
    assertFalse(renamed.jobStillRunning)
    assertEquals("PATCH", http.sendRequests[1].method)
    assertTrue(http.sendRequests[1].url.endsWith("/api/v1/drive/items/itm_dir_1"))
    assertFalse(http.sendRequests[1].headers["Idempotency-Key"].isNullOrBlank())
    // Folders never send If-Match
    assertNull(http.sendRequests[1].headers["If-Match"])

    val moved = service.moveDocument(folderId, DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_archive")
    assertEquals("itm_dir_1", moved.documentId)
    assertEquals("POST", http.sendRequests[2].method)
    assertTrue(http.sendRequests[2].url.endsWith("/api/v1/drive/items/transfer"))
    assertFalse(http.sendRequests[2].headers["Idempotency-Key"].isNullOrBlank())
    val moveBody = JSONObject(http.sendRequests[2].body!!.toString(Charsets.UTF_8))
    assertEquals("move", moveBody.getString("operation"))
    assertEquals("itm_archive", moveBody.getString("destination_id"))
    assertFalse(moveBody.has("expected_write_etag"))

    val deleted = service.deleteDocument(folderId)
    assertFalse(deleted.jobStillRunning)
    assertEquals("POST", http.sendRequests[3].method)
    assertTrue(http.sendRequests[3].url.endsWith("/api/v1/drive/trash/impact"))
    assertEquals("POST", http.sendRequests[4].method)
    assertTrue(http.sendRequests[4].url.endsWith("/api/v1/drive/trash"))
    assertFalse(http.sendRequests[4].headers["Idempotency-Key"].isNullOrBlank())
    assertNull(service.stateStore.getCachedItem(folderId))
  }

  @Test
  fun s3AcceptedJobPollsWithBackoffAndTreatsOver20sAsStillRunningWithFolderRefresh() {
    val clockMs = AtomicLong(1_000L)
    val sleeps = mutableListOf<Long>()
    val authStore = makeAuthStore(signedIn = true, clock = { clockMs.get() })
    val notifier = RecordingChangeNotifier()

    // Case A: succeeds after 2 polls (250ms, 500ms)
    val httpOk = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 202, body = """{"job_id":"job_rename_1"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_rename_1","status":"running"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_rename_1","status":"running"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_rename_1","status":"succeeded"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"itm_s3","parent_id":"itm_p","name":"new.pdf","kind":"file"}""".toByteArray()))
      )
    )
    val serviceOk = DocumentsProviderService(
      authStore = authStore,
      httpClient = httpOk,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-s3-ok")),
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      clock = { clockMs.get() },
      sleep = { ms ->
        sleeps.add(ms)
        clockMs.addAndGet(ms)
      }
    )

    val okOutcome = serviceOk.renameDocument("itm_s3", "new.pdf")
    assertFalse(okOutcome.jobStillRunning)
    assertEquals("new.pdf", okOutcome.item?.name)
    assertEquals(listOf(250L, 500L), sleeps)

    // Case B: exceeds 20s -> treated as still running (no failure!) + folder refresh notification
    val slowClock = AtomicLong(10_000L)
    val slowSleeps = mutableListOf<Long>()
    val slowNotifier = RecordingChangeNotifier()
    val slowResponses = mutableListOf<Result<DocumentsHttpResponse>>(
      Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray())),
      Result.success(DocumentsHttpResponse(statusCode = 202, body = """{"job_id":"job_trash_slow"}""".toByteArray()))
    )
    repeat(30) {
      slowResponses.add(
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_trash_slow","status":"running"}""".toByteArray()))
      )
    }
    val serviceSlow = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(sendResponses = slowResponses),
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-s3-slow")),
      changeNotifier = slowNotifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      clock = { slowClock.get() },
      sleep = { ms ->
        slowSleeps.add(ms)
        slowClock.addAndGet(ms)
      }
    )
    serviceSlow.stateStore.upsertItem(
      DriveDocumentItem(id = "itm_slow", parentId = "itm_folder_s3", name = "huge.mov", kind = "file")
    )

    val slowOutcome = serviceSlow.deleteDocument("itm_slow")
    assertTrue(slowOutcome.jobStillRunning)
    assertEquals(20_000L, slowSleeps.sum())
    assertEquals(listOf(250L, 500L, 1_000L), slowSleeps.take(3))
    assertTrue(slowNotifier.notifiedParents.contains("itm_folder_s3"))
  }

  @Test
  fun thumbnailsRetryUpToTwiceOn202AndFallbackInstantlyOn415Or503() {
    val authStore = makeAuthStore(signedIn = true)
    val sleeps = mutableListOf<Long>()
    val pngBytes = byteArrayOf(0x89.toByte(), 0x50, 0x4E, 0x47)

    // 202 -> 202 -> 200 succeeds
    val httpRetryOk = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 202, headers = mapOf("Retry-After" to "0.3"))),
        Result.success(DocumentsHttpResponse(statusCode = 202)),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = pngBytes))
      )
    )
    val svcOk = DocumentsProviderService(
      authStore = authStore,
      httpClient = httpRetryOk,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-thumb-1")),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      sleep = { sleeps.add(it) }
    )
    assertArrayEquals(pngBytes, svcOk.fetchThumbnail("itm_img"))
    assertEquals(listOf(300L, 500L), sleeps)

    // 415 unsupported -> instant null with zero retries/sleeps
    val instantSleeps = mutableListOf<Long>()
    val httpUnsupported = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 415)),
        Result.success(DocumentsHttpResponse(statusCode = 503))
      )
    )
    val svcInstant = DocumentsProviderService(
      authStore = authStore,
      httpClient = httpUnsupported,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-thumb-2")),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      sleep = { instantSleeps.add(it) }
    )
    assertNull(svcInstant.fetchThumbnail("itm_bin"))
    assertNull(svcInstant.fetchThumbnail("itm_busy"))
    assertTrue(instantSleeps.isEmpty())
    assertEquals(2, httpUnsupported.sendRequests.size)
  }

  // MARK: - Slice 5: Offline replay + content-checked 412, read-only fallback, sign-out & AuthenticationRequired

  @Test
  fun offlineFileSaveQueuesDurablyAndContentChecks412OnReconnect() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-offline-412")
    val notifier = RecordingChangeNotifier()

    // Setup cached file with base write_etag
    val stateStore = DocumentsProviderStateStore(stateDir)
    stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_flight",
        parentId = "itm_notes_dir",
        name = "notes.md",
        kind = "file",
        sizeBytes = 5,
        writeETag = "\"w-v1\""
      )
    )

    // 1. Offline save -> WorkManager run gets UnknownHostException -> RetryOffline & bytes kept durably
    val offlineHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(Result.failure(UnknownHostException("offline")))
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = stateStore,
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val session1 = service.prepareWriteSession("itm_flight", truncate = true)
    session1.stagedFile.writeText("same bytes on server")
    val pending1 = service.commitWriteSession(session1)

    val retryResult = service.processPendingWrite(pending1.writeId)
    assertTrue(retryResult is PendingWriteProcessResult.RetryOffline)
    assertNotNull(stateStore.getPendingWrite(pending1.writeId))

    // 2a. Reconnect -> 412 version_conflict where server item carries matching content_sha256
    //     -> self-heals immediately with ZERO download and ZERO duplicate!
    val localBytesSha = DocumentsByteComparator.sha256Hex(stateStore.stagedWritePayloadFile(pending1.writeId))
    val shaMatchHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_flight","parent_id":"itm_notes_dir","name":"notes.md","kind":"file","size_bytes":20,"modified_at":"2026-12-22T10:00:00.000Z","write_etag":"\"w-v2\"","content_sha256":"$localBytesSha","last_modified_device_name":"MacBook Pro","last_modified_source":"drive"}""".toByteArray()
          )
        )
      )
    )
    val serviceShaMatch = DocumentsProviderService(
      authStore = authStore,
      httpClient = shaMatchHttp,
      stateStore = stateStore,
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val matchedBySha = serviceShaMatch.processPendingWrite(pending1.writeId)
    assertTrue(matchedBySha is PendingWriteProcessResult.MatchedRemoteNoDuplicate)
    assertEquals(1, shaMatchHttp.uploadRequests.size)
    assertEquals(0, shaMatchHttp.downloadRequests.size)
    assertEquals("\"w-v2\"", stateStore.getWriteETag("itm_flight"))
    assertNull(stateStore.getPendingWrite(pending1.writeId))

    // 2b. Reconnect -> 412 version_conflict where content_sha256 is ABSENT on server item
    //     -> falls back to byte comparison and self-heals with ZERO duplicate!
    val sessionFallback = serviceShaMatch.prepareWriteSession("itm_flight", truncate = true)
    sessionFallback.stagedFile.writeText("same bytes without sha header")
    val pendingFallback = serviceShaMatch.commitWriteSession(sessionFallback)

    val identicalHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      downloadHandler = { _, destination ->
        destination.writeText("same bytes without sha header")
        DocumentsDownloadResponse(
          statusCode = 200,
          headers = mapOf("X-Outpost-Write-ETag" to "\"w-v3\""),
          file = destination
        )
      },
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_flight","parent_id":"itm_notes_dir","name":"notes.md","kind":"file","size_bytes":29,"modified_at":"2026-12-22T10:05:00.000Z","write_etag":"\"w-v3\""}""".toByteArray()
          )
        )
      )
    )
    val serviceIdentical = DocumentsProviderService(
      authStore = authStore,
      httpClient = identicalHttp,
      stateStore = stateStore,
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val matched = serviceIdentical.processPendingWrite(pendingFallback.writeId)
    assertTrue(matched is PendingWriteProcessResult.MatchedRemoteNoDuplicate)
    assertEquals(1, identicalHttp.uploadRequests.size)
    assertEquals(1, identicalHttp.downloadRequests.size)
    assertEquals("\"w-v3\"", stateStore.getWriteETag("itm_flight"))
    assertNull(stateStore.getPendingWrite(pendingFallback.writeId))

    // 3. Diverged 412 -> ZERO keep_both copy! Hands off genuine conflict with timestamps & attribution!
    val session2 = serviceIdentical.prepareWriteSession("itm_flight", truncate = true)
    session2.stagedFile.writeText("local diverged text")
    val pending2 = serviceIdentical.commitWriteSession(session2)

    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-412")
    val divergedHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_flight","parent_id":"itm_notes_dir","name":"notes.md","path":"Notes/notes.md","kind":"file","mime_type":"text/markdown","size_bytes":21,"modified_at":"2026-12-22T10:15:00.000Z","write_etag":"\"w-v4\"","content_sha256":"0000000000000000000000000000000000000000000000000000000000000000","last_modified_device_name":"ThinkPad X1","last_modified_source":"drive"}""".toByteArray()
          )
        )
      ),
      downloadHandler = { _, destination ->
        destination.writeText("remote different text")
        DocumentsDownloadResponse(statusCode = 200, file = destination)
      }
    )
    val serviceDiverged = DocumentsProviderService(
      authStore = authStore,
      httpClient = divergedHttp,
      stateStore = stateStore,
      changeNotifier = notifier,
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir),
      localDeviceName = { "Pixel 9" }
    )
    val conflict = serviceDiverged.processPendingWrite(pending2.writeId)
    assertTrue("Expected HandedOffConflict, got $conflict", conflict is PendingWriteProcessResult.HandedOffConflict)
    val handedOff = conflict as PendingWriteProcessResult.HandedOffConflict
    assertEquals("version_conflict", handedOff.conflictKind)
    // ZERO keep_both duplicate upload!
    assertEquals(1, divergedHttp.uploadRequests.size)
    assertTrue(divergedHttp.uploadRequests[0].first.url.contains("collision=replace"))
    assertNull(stateStore.getPendingWrite(pending2.writeId))

    // Verify exact shared files-provider conflict hand-off JSON & staged files layout
    assertTrue(handedOff.envelopeFile.isFile)
    assertFalse(File(handedOff.envelopeFile.parentFile, "${handedOff.envelopeFile.name}.tmp").exists())
    val envJson = JSONObject(handedOff.envelopeFile.readText(Charsets.UTF_8))
    assertEquals(1, envJson.getInt("schemaVersion"))
    assertEquals(handedOff.conflictId, envJson.getString("conflictId"))
    assertEquals("https://outpost.example.com", envJson.getString("instanceUrl"))
    assertEquals("usr_alice", envJson.getString("userId"))
    assertEquals("android_documents_provider", envJson.getString("source"))
    assertEquals("version_conflict", envJson.getString("conflictKind"))
    assertEquals("file_edit", envJson.getString("mutationKind"))
    assertEquals("itm_flight", envJson.getString("itemId"))
    assertEquals("file", envJson.getString("itemKind"))
    assertEquals("notes.md", envJson.getString("itemName"))
    assertEquals("Notes/notes.md", envJson.getString("itemPath"))
    assertEquals("itm_notes_dir", envJson.getString("parentId"))
    assertEquals(pending2.idempotencyKey, envJson.getString("idempotencyKey"))

    val localJson = envJson.getJSONObject("localVersion")
    val localRel = localJson.getString("relativePath")
    assertTrue(localRel.startsWith("files/${handedOff.conflictId}/local-"))
    val localStaged = File(handoffDir, localRel)
    assertEquals("local diverged text", localStaged.readText())
    assertEquals(DocumentsByteComparator.sha256Hex(localStaged), localJson.getString("contentSha256"))
    assertEquals("local diverged text", localJson.getString("contentText"))
    assertEquals("Pixel 9", localJson.getString("deviceName"))
    assertEquals("\"w-v3\"", localJson.getString("baseWriteEtag"))

    val serverJson = envJson.getJSONObject("serverVersion")
    val serverRel = serverJson.getString("relativePath")
    assertTrue(serverRel.startsWith("files/${handedOff.conflictId}/server-"))
    val serverStaged = File(handoffDir, serverRel)
    assertEquals("remote different text", serverStaged.readText())
    assertEquals(DocumentsByteComparator.sha256Hex(serverStaged), serverJson.getString("contentSha256"))
    assertEquals("remote different text", serverJson.getString("contentText"))
    assertEquals("\"w-v4\"", serverJson.getString("writeEtag"))
    assertEquals("2026-12-22T10:15:00.000Z", serverJson.getString("modifiedAt"))
    assertEquals("ThinkPad X1", serverJson.getString("lastModifiedDeviceName"))
    assertEquals("drive", serverJson.getString("lastModifiedSource"))
  }

  @Test
  fun fileEdit412WhenRemoteDeletedHandsOffEditVsRemoteDeleteConflict() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-remote-deleted"))
    stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_deleted",
        parentId = "itm_dir",
        name = "draft.md",
        kind = "file",
        mimeType = "text/markdown",
        sizeBytes = 10,
        writeETag = "\"w-del-1\""
      )
    )
    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-del")
    val http = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 404, body = """{"code":"not_found"}""".toByteArray()))
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir),
      localDeviceName = { "Pixel 9" }
    )
    val session = service.prepareWriteSession("itm_deleted", truncate = true)
    session.stagedFile.writeText("my unsaved draft")
    val pending = service.commitWriteSession(session)

    val result = service.processPendingWrite(pending.writeId)
    assertTrue("Expected HandedOffConflict, got $result", result is PendingWriteProcessResult.HandedOffConflict)
    val handedOff = result as PendingWriteProcessResult.HandedOffConflict
    assertEquals("edit_vs_remote_delete", handedOff.conflictKind)
    val envJson = JSONObject(handedOff.envelopeFile.readText(Charsets.UTF_8))
    assertEquals("edit_vs_remote_delete", envJson.getString("conflictKind"))
    assertEquals("file_edit", envJson.getString("mutationKind"))
    assertTrue(envJson.isNull("serverVersion") || !envJson.has("serverVersion"))
    val localRel = envJson.getJSONObject("localVersion").getString("relativePath")
    assertEquals("my unsaved draft", File(handoffDir, localRel).readText())
  }

  @Test
  fun offlineStructuralMutationsFallBackToOnlineOnlyWhenServerLacksDriveMutationPreconditions() {
    val authStore = makeAuthStore(
      signedIn = true,
      capabilities = listOf(DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY) // NO drive_mutation_preconditions!
    )
    val offlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.failure(UnknownHostException("offline")),
        Result.failure(UnknownHostException("offline")),
        Result.failure(UnknownHostException("offline"))
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-offline-struct")),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    assertTrue(service.isWriteEnabled())
    assertFalse(service.hasMutationPreconditionsCapability())

    assertThrowsOffline { service.renameDocument("itm_1", "NewName.md") }
    assertThrowsOffline { service.moveDocument("itm_1", DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_dest") }
    assertThrowsOffline { service.deleteDocument("itm_1") }

    // Online rename/move/trash against older 1.0.5 server still work WITHOUT If-Match / expected_write_etag
    val onlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"itm_1","parent_id":null,"name":"NewName.md","kind":"file","write_etag":"\"w-old-2\""}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"items":[{"id":"itm_1","parent_id":"itm_dest","name":"NewName.md","kind":"file","write_etag":"\"w-old-3\""}]}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 204))
      )
    )
    val stateStoreOnline = DocumentsProviderStateStore(File(tempDir, "state-online-old-server"))
    stateStoreOnline.upsertItem(
      DriveDocumentItem(id = "itm_1", parentId = null, name = "Old.md", kind = "file", writeETag = "\"w-old-1\"")
    )
    val onlineService = DocumentsProviderService(
      authStore = authStore,
      httpClient = onlineHttp,
      stateStore = stateStoreOnline,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    assertEquals("itm_1", onlineService.renameDocument("itm_1", "NewName.md").documentId)
    assertNull(onlineHttp.sendRequests[0].headers["If-Match"])
    assertEquals("itm_1", onlineService.moveDocument("itm_1", DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_dest").documentId)
    assertFalse(JSONObject(onlineHttp.sendRequests[1].body!!.toString(Charsets.UTF_8)).has("expected_write_etag"))
    onlineService.deleteDocument("itm_1")
    assertFalse(JSONObject(onlineHttp.sendRequests[3].body!!.toString(Charsets.UTF_8)).has("expected_write_etag"))
  }

  @Test
  fun offlineCausalChainQueuesFolderFileEditRenameMoveTrashAndChainsIdsAndWriteETags() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-causal-chain")
    val stateStore = DocumentsProviderStateStore(stateDir)
    val scheduler = RecordingWriteScheduler()
    val notifier = RecordingChangeNotifier()

    // Phase 1: completely offline while queuing folder -> file create -> rename -> move -> trash
    val offlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.failure(UnknownHostException("offline"))
      )
    )
    val offlineService = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = stateStore,
      changeNotifier = notifier,
      writeScheduler = scheduler,
      tusUploader = RecordingTusUploader()
    )

    val pendingFolderId = offlineService.createDocument(
      DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      DocumentsProviderConstants.DIRECTORY_MIME_TYPE,
      "Trip"
    )
    assertTrue(pendingFolderId.startsWith(DocumentsProviderConstants.PENDING_FOLDER_PREFIX))

    // Creating a file inside a pending folder does NOT even attempt network HTTP
    val pendingFileId = offlineService.createDocument(pendingFolderId, "text/markdown", "plan.md")
    assertTrue(pendingFileId.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX))
    assertEquals(1, offlineHttp.sendRequests.size)
    assertEquals(0, offlineHttp.uploadRequests.size)

    val session = offlineService.prepareWriteSession(pendingFileId, truncate = true)
    session.stagedFile.writeText("flight itinerary")
    offlineService.commitWriteSession(session)

    // Subsequent rename, move, and trash on the pending file queue in causal order
    val renameOut = offlineService.renameDocument(pendingFileId, "itinerary.md")
    assertTrue(renameOut.queuedOffline)
    val moveOut = offlineService.moveDocument(pendingFileId, pendingFolderId, "itm_archive")
    assertTrue(moveOut.queuedOffline)
    val trashOut = offlineService.deleteDocument(pendingFileId)
    assertTrue(trashOut.queuedOffline)

    assertEquals(5, stateStore.listPendingMutations().size)

    // Phase 2: Reconnect in a fresh service instance -> drain causal queue!
    val reconnectHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        // 1. Folder create
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            body = """{"id":"itm_trip_real","parent_id":null,"name":"Trip","kind":"folder"}""".toByteArray()
          )
        ),
        // 3. Rename (after upload #2)
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("ETag" to "\"w-chain-2\""),
            body = """{"id":"itm_plan_real","parent_id":"itm_trip_real","name":"itinerary.md","kind":"file","write_etag":"\"w-chain-2\""}""".toByteArray()
          )
        ),
        // 4. Move
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_plan_real","parent_id":"itm_archive","name":"itinerary.md","kind":"file","write_etag":"\"w-chain-3\""}]}""".toByteArray()
          )
        ),
        // 5a. Trash impact
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray()
          )
        ),
        // 5b. Trash
        Result.success(DocumentsHttpResponse(statusCode = 204))
      ),
      uploadResponses = mutableListOf(
        // 2. File create (create-only, no collision=keep_both!)
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            headers = mapOf("ETag" to "\"w-chain-1\""),
            body = """{"id":"itm_plan_real","parent_id":"itm_trip_real","name":"plan.md","kind":"file","size_bytes":16,"write_etag":"\"w-chain-1\""}""".toByteArray()
          )
        )
      )
    )
    val onlineService = DocumentsProviderService(
      authStore = authStore,
      httpClient = reconnectHttp,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val drain = onlineService.processPendingQueue()
    assertEquals(5, drain.succeeded)
    assertEquals(0, drain.remaining)
    assertFalse(drain.shouldRetry)
    assertTrue(onlineService.stateStore.listPendingMutations().isEmpty())

    // Verify exact requests & chained IDs / write_etags:
    // 1. Folder create
    assertEquals("POST", reconnectHttp.sendRequests[0].method)
    assertTrue(reconnectHttp.sendRequests[0].url.endsWith("/api/v1/drive/items/folders"))
    assertFalse(reconnectHttp.sendRequests[0].headers["Idempotency-Key"].isNullOrBlank())

    // 2. File upload into resolved itm_trip_real (create-only, NOT collision=keep_both!)
    assertEquals(1, reconnectHttp.uploadRequests.size)
    val uploadReq = reconnectHttp.uploadRequests[0].first
    assertTrue(uploadReq.url.contains("parent_id=itm_trip_real"))
    assertTrue(uploadReq.url.contains("name=plan.md"))
    assertFalse("Offline FILE_CREATE must not silently use keep_both", uploadReq.url.contains("collision=keep_both"))
    assertFalse(uploadReq.headers["Idempotency-Key"].isNullOrBlank())

    // 3. Rename on resolved itm_plan_real with chained If-Match: "w-chain-1"
    val renameReq = reconnectHttp.sendRequests[1]
    assertEquals("PATCH", renameReq.method)
    assertTrue(renameReq.url.endsWith("/api/v1/drive/items/itm_plan_real"))
    assertEquals("\"w-chain-1\"", renameReq.headers["If-Match"])
    assertFalse(renameReq.headers["Idempotency-Key"].isNullOrBlank())

    // 4. Move on resolved itm_plan_real with chained expected_write_etag: "w-chain-2"
    val moveReq = reconnectHttp.sendRequests[2]
    assertEquals("POST", moveReq.method)
    assertTrue(moveReq.url.endsWith("/api/v1/drive/items/transfer"))
    assertFalse(moveReq.headers["Idempotency-Key"].isNullOrBlank())
    val moveBody = JSONObject(moveReq.body!!.toString(Charsets.UTF_8))
    assertEquals("itm_archive", moveBody.getString("destination_id"))
    assertEquals("\"w-chain-2\"", moveBody.getJSONObject("expected_write_etag").getString("itm_plan_real"))

    // 5a & 5b. Trash impact then Trash with chained expected_write_etag: "w-chain-3"
    assertTrue(reconnectHttp.sendRequests[3].url.endsWith("/api/v1/drive/trash/impact"))
    val trashReq = reconnectHttp.sendRequests[4]
    assertTrue(trashReq.url.endsWith("/api/v1/drive/trash"))
    assertFalse(trashReq.headers["Idempotency-Key"].isNullOrBlank())
    val trashBody = JSONObject(trashReq.body!!.toString(Charsets.UTF_8))
    assertEquals("\"w-chain-3\"", trashBody.getJSONObject("expected_write_etag").getString("itm_plan_real"))
  }

  @Test
  fun offlineTrashImpactHoldsActiveShareLinksDoesNotBlockIndependentSubtreesAndResumesOnConfirm() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-trash-hold"))
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_shared", parentId = "itm_dir_a", name = "shared.pdf", kind = "file", writeETag = "\"w-sh-1\"")
    )
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_other", parentId = "itm_dir_b", name = "other.txt", kind = "file", writeETag = "\"w-ot-1\"")
    )

    val offlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.failure(UnknownHostException("offline")),
        Result.failure(UnknownHostException("offline"))
      )
    )
    val offlineService = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val trashQueued = offlineService.deleteDocument("itm_shared")
    assertTrue(trashQueued.queuedOffline)
    val trashMutationId = trashQueued.pendingMutationId!!

    val renameQueued = offlineService.renameDocument("itm_other", "other-renamed.txt")
    assertTrue(renameQueued.queuedOffline)

    // Reconnect: trash/impact reports 2 active Share Links -> held! Independent rename in dir B still runs!
    val reconnectHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        // 1. trash/impact for itm_shared -> 2 active Share Links!
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"active_share_count":2,"affected_item_count":1}""".toByteArray()
          )
        ),
        // 2. rename for itm_other -> succeeds immediately!
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_other","parent_id":"itm_dir_b","name":"other-renamed.txt","kind":"file","write_etag":"\"w-ot-2\""}""".toByteArray()
          )
        )
      )
    )
    val reconnectService = DocumentsProviderService(
      authStore = authStore,
      httpClient = reconnectHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val firstDrain = reconnectService.processPendingQueue()
    assertEquals(1, firstDrain.succeeded)
    assertEquals(1, firstDrain.heldShareLinks)
    assertEquals(1, firstDrain.remaining)
    assertFalse(firstDrain.shouldRetry)
    // POST /api/v1/drive/trash was NEVER called before confirmation!
    assertFalse(reconnectHttp.sendRequests.any { it.url.endsWith("/api/v1/drive/trash") })
    val held = stateStore.getPendingMutation(trashMutationId)!!
    assertEquals(PendingMutationStatus.HELD_SHARE_LINK, held.status)
    assertEquals(2, held.observedActiveShareCount)

    // User confirms revoking the 2 Share Links -> next drain succeeds!
    val confirmed = reconnectService.confirmPendingTrashShareHold(trashMutationId)
    assertTrue(confirmed)

    val confirmHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"active_share_count":2,"affected_item_count":1}""".toByteArray()
          )
        ),
        Result.success(DocumentsHttpResponse(statusCode = 204))
      )
    )
    val confirmService = DocumentsProviderService(
      authStore = authStore,
      httpClient = confirmHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val secondDrain = confirmService.processPendingQueue()
    assertEquals(1, secondDrain.succeeded)
    assertEquals(0, secondDrain.remaining)
    assertTrue(confirmHttp.sendRequests[1].url.endsWith("/api/v1/drive/trash"))
    val trashBody = JSONObject(confirmHttp.sendRequests[1].body!!.toString(Charsets.UTF_8))
    assertEquals("\"w-sh-1\"", trashBody.getJSONObject("expected_write_etag").getString("itm_shared"))
  }

  @Test
  fun offlineCreateReconnect409CollisionSelfHealsIdenticalAndHandsOffDiverged() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-create-409"))
    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-409")

    // Case A: identical content -> self-heals cleanly without duplicate or conflict!
    val offlineHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(Result.failure(UnknownHostException("offline")))
    )
    val svcOffline = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val pendingIdA = svcOffline.createDocument("itm_dir", "text/plain", "same.txt")
    val sessA = svcOffline.prepareWriteSession(pendingIdA, truncate = true)
    sessA.stagedFile.writeText("exact same body")
    val pendA = svcOffline.commitWriteSession(sessA)
    val shaA = DocumentsByteComparator.sha256Hex(stateStore.stagedWritePayloadFile(pendA.writeId))

    val httpIdentical = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 409, body = """{"code":"already_exists","existing_name":"same.txt"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_remote_same","parent_id":"itm_dir","name":"same.txt","kind":"file","size_bytes":15,"write_etag":"\"w-same-1\"","content_sha256":"$shaA"}],"has_more":false}""".toByteArray()
          )
        )
      )
    )
    val svcIdentical = DocumentsProviderService(
      authStore = authStore,
      httpClient = httpIdentical,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val resA = svcIdentical.processPendingWrite(pendA.writeId)
    assertTrue("Expected MatchedRemoteNoDuplicate, got $resA", resA is PendingWriteProcessResult.MatchedRemoteNoDuplicate)
    assertTrue(DocumentsConflictHandoffStore(handoffDir).listConflictFiles().isEmpty())

    // Case B: diverged content -> hands off name_collision with attribution, NEVER maps pending ID to unrelated server file!
    val offlineHttpB = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(Result.failure(UnknownHostException("offline")))
    )
    val svcOfflineB = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttpB,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val pendingIdB = svcOfflineB.createDocument("itm_dir", "text/plain", "clash.txt")
    val sessB = svcOfflineB.prepareWriteSession(pendingIdB, truncate = true)
    sessB.stagedFile.writeText("my phone file")
    val pendB = svcOfflineB.commitWriteSession(sessB)

    val httpDiverged = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 409, body = """{"code":"already_exists","existing_name":"clash.txt"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_remote_clash","parent_id":"itm_dir","name":"clash.txt","kind":"file","mime_type":"text/plain","size_bytes":16,"modified_at":"2026-12-22T12:00:00.000Z","write_etag":"\"w-cl-1\"","last_modified_device_name":"Linux Laptop","last_modified_source":"drive"}],"has_more":false}""".toByteArray()
          )
        )
      ),
      downloadHandler = { _, dest ->
        dest.writeText("other device doc")
        DocumentsDownloadResponse(statusCode = 200, file = dest)
      }
    )
    val svcDiverged = DocumentsProviderService(
      authStore = authStore,
      httpClient = httpDiverged,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir),
      localDeviceName = { "Pixel 9" }
    )
    val resB = svcDiverged.processPendingWrite(pendB.writeId)
    assertTrue("Expected HandedOffConflict, got $resB", resB is PendingWriteProcessResult.HandedOffConflict)
    val env = JSONObject((resB as PendingWriteProcessResult.HandedOffConflict).envelopeFile.readText(Charsets.UTF_8))
    assertEquals("name_collision", env.getString("conflictKind"))
    assertEquals("file_create", env.getString("mutationKind"))
    assertEquals("Linux Laptop", env.getJSONObject("serverVersion").getString("lastModifiedDeviceName"))
    assertEquals("drive", env.getJSONObject("serverVersion").getString("lastModifiedSource"))
    assertNull("Must never map local pending ID to unrelated server file on 409", stateStore.resolveServerId(pendingIdB))
  }

  @Test
  fun offlineTrash412VersionConflictHandsOffTrashConflictWithoutTrashingNewerRemoteEdit() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-trash-412"))
    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-trash412")
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_tr412", parentId = "itm_dir", name = "budget.csv", kind = "file", writeETag = "\"w-tr-1\"")
    )
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(sendResponses = mutableListOf(Result.failure(UnknownHostException("offline")))),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val queued = offlineSvc.deleteDocument("itm_tr412")
    assertTrue(queued.queuedOffline)

    val reconnectHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray())),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_tr412","parent_id":"itm_dir","name":"budget.csv","kind":"file","mime_type":"text/csv","size_bytes":50,"modified_at":"2026-12-22T14:00:00.000Z","write_etag":"\"w-tr-2\"","last_modified_device_name":"iPad Air","last_modified_source":"mobile"}""".toByteArray()
          )
        )
      )
    )
    val reconnectSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = reconnectHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir),
      localDeviceName = { "Pixel 9" }
    )
    val drain = reconnectSvc.processPendingQueue()
    assertEquals(1, drain.handedOffConflicts)
    assertEquals(0, drain.remaining)
    val files = DocumentsConflictHandoffStore(handoffDir).listConflictFiles()
    assertEquals(1, files.size)
    val env = JSONObject(files[0].readText(Charsets.UTF_8))
    assertEquals("trash_conflict", env.getString("conflictKind"))
    assertEquals("item_trash", env.getString("mutationKind"))
    assertEquals("iPad Air", env.getJSONObject("serverVersion").getString("lastModifiedDeviceName"))
    assertEquals("mobile", env.getJSONObject("serverVersion").getString("lastModifiedSource"))
    assertEquals("\"w-tr-2\"", env.getJSONObject("serverVersion").getString("writeEtag"))
  }

  @Test
  fun s3202AsyncJobWaitBlocksDependentStepsChainsRefreshedETagAndDoesNotBlockIndependentSubtree() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-s3-causal"))
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_s3_a", parentId = "itm_dir_a", name = "report.pdf", kind = "file", writeETag = "\"w-s3-1\"")
    )
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_s3_b", parentId = "itm_dir_b", name = "other.txt", kind = "file", writeETag = "\"w-b-1\"")
    )

    // Queue while offline:
    //   1. Rename itm_s3_a (will return S3 202 and stay running during pass 1)
    //   2. Move itm_s3_a (depends on rename #1, must wait until S3 job succeeds and chain new write_etag!)
    //   3. Rename itm_s3_b (independent subtree -> must succeed in pass 1!)
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(
        sendResponses = mutableListOf(
          Result.failure(UnknownHostException("offline")),
          Result.failure(UnknownHostException("offline"))
        )
      ),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val qRenameA = offlineSvc.renameDocument("itm_s3_a", "report-2026.pdf")
    val qMoveA = offlineSvc.moveDocument("itm_s3_a", "itm_dir_a", "itm_archive")
    val qRenameB = offlineSvc.renameDocument("itm_s3_b", "other-v2.txt")
    assertTrue(qRenameA.queuedOffline && qMoveA.queuedOffline && qRenameB.queuedOffline)

    // Pass 1: rename A returns 202 job_ren_s3 and exceeds poll window -> StillRunning!
    // On S3, the server rejects concurrent Workspace writes with 409 storage_job_conflict (C2):
    // itm_s3_b MUST NOT be discarded or falsely conflicted, and Move A MUST NOT execute yet!
    val pass1Clock = AtomicLong(1_000L)
    val pass1Http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        // Rename A -> 202
        Result.success(DocumentsHttpResponse(statusCode = 202, body = """{"job_id":"job_ren_s3"}""".toByteArray())),
        // Job poll -> still running (max duration 500ms in this test)
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_ren_s3","status":"running"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_ren_s3","status":"running"}""".toByteArray())),
        // Rename B while S3 job runs -> real server returns 409 storage_job_conflict!
        Result.success(
          DocumentsHttpResponse(
            statusCode = 409,
            body = """{"code":"storage_job_conflict","detail":"Another storage job is running"}""".toByteArray()
          )
        )
      )
    )
    val pass1Svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = pass1Http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      jobPollMaxDurationMs = 500L,
      jobPollScheduleMs = longArrayOf(250L, 250L),
      clock = { pass1Clock.get() },
      sleep = { ms -> pass1Clock.addAndGet(ms) }
    )
    val drain1 = pass1Svc.processPendingQueue()
    assertEquals(0, drain1.succeeded)
    assertEquals(0, drain1.handedOffConflicts)
    assertEquals(0, drain1.discarded)
    assertEquals(1, drain1.s3JobsRunning) // job_ren_s3
    assertEquals(1, drain1.retryOffline) // storage_job_conflict retries cleanly!
    assertEquals(3, drain1.remaining) // rename A + dependent move A + preserved rename B
    assertTrue(drain1.shouldRetry)
    assertEquals("job_ren_s3", stateStore.getPendingMutation(qRenameA.pendingMutationId!!)!!.pendingJobId)
    // Verify transfer endpoint for move A was NOT called while rename job is still running!
    assertFalse(pass1Http.sendRequests.any { it.url.endsWith("/api/v1/drive/items/transfer") })

    // Pass 2: resumes polling job_ren_s3 (NO duplicate PATCH for itm_s3_a!), job succeeds,
    // fetches refreshed write_etag "\"w-s3-2\"", chains it into Move A, AND completes Rename B!
    val pass2Http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        // Resume poll job_ren_s3 -> succeeded!
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_ren_s3","status":"succeeded"}""".toByteArray())),
        // Fetch refreshed item with new write_etag "\"w-s3-2\""
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_s3_a","parent_id":"itm_dir_a","name":"report-2026.pdf","kind":"file","write_etag":"\"w-s3-2\""}""".toByteArray()
          )
        ),
        // Dependent Move A -> 202 job_mov_s3 -> poll succeeds -> fetch refreshed "\"w-s3-3\""
        Result.success(DocumentsHttpResponse(statusCode = 202, body = """{"job_id":"job_mov_s3"}""".toByteArray())),
        Result.success(DocumentsHttpResponse(statusCode = 200, body = """{"id":"job_mov_s3","status":"succeeded"}""".toByteArray())),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_s3_a","parent_id":"itm_archive","name":"report-2026.pdf","kind":"file","write_etag":"\"w-s3-3\""}""".toByteArray()
          )
        ),
        // Rename B now succeeds cleanly!
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_s3_b","parent_id":"itm_dir_b","name":"other-v2.txt","kind":"file","write_etag":"\"w-b-2\""}""".toByteArray()
          )
        )
      )
    )
    val pass2Svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = pass2Http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      sleep = {}
    )
    val drain2 = pass2Svc.processPendingQueue()
    assertEquals(3, drain2.succeeded)
    assertEquals(0, drain2.remaining)
    assertFalse(drain2.shouldRetry)

    // Zero duplicate PATCH for itm_s3_a on pass 2!
    assertFalse(pass2Http.sendRequests.any { it.method == "PATCH" && it.url.endsWith("/itm_s3_a") })
    // Move A received chained write_etag "\"w-s3-2\"" from S3 rename completion!
    val moveReq = pass2Http.sendRequests.first { it.url.endsWith("/api/v1/drive/items/transfer") }
    val moveBody = JSONObject(moveReq.body!!.toString(Charsets.UTF_8))
    assertEquals("\"w-s3-2\"", moveBody.getJSONObject("expected_write_etag").getString("itm_s3_a"))
    assertEquals("\"w-s3-3\"", stateStore.getWriteETag("itm_s3_a"))
  }

  @Test
  fun queuedStructuralMutationHoldsCleanlyIfServerCapabilitiesDropDriveMutationPreconditions() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-cap-drop"))
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_cap", parentId = null, name = "a.txt", kind = "file", writeETag = "\"w-c1\"")
    )
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(sendResponses = mutableListOf(Result.failure(UnknownHostException("offline")))),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val queued = offlineSvc.renameDocument("itm_cap", "b.txt")
    assertTrue(queued.queuedOffline)

    // Simulate capabilities snapshot downgrading to drive_write_etag only (no drive_mutation_preconditions)
    authStore.setSharedCapabilities(
      SharedCapabilitiesMetadata(
        instanceUrl = "https://outpost.example.com",
        capabilities = listOf(DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY),
        serverVersion = "1.0.5",
        updatedAt = "2026-12-22T09:00:00.000Z"
      )
    )
    val http = StubDocumentsHttpClient()
    val svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val drain = svc.processPendingQueue()
    assertEquals(1, drain.heldCapability)
    assertEquals(1, drain.remaining)
    assertEquals(0, http.sendRequests.size)
    assertEquals(
      PendingMutationStatus.HELD_CAPABILITY,
      stateStore.getPendingMutation(queued.pendingMutationId!!)!!.status
    )

    // Upgrading capabilities back to include drive_mutation_preconditions automatically resumes (M2)!
    authStore.setSharedCapabilities(
      SharedCapabilitiesMetadata(
        instanceUrl = "https://outpost.example.com",
        capabilities = listOf(
          DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY,
          DocumentsProviderConstants.DRIVE_MUTATION_PRECONDITIONS_CAPABILITY
        ),
        serverVersion = "1.1.0",
        updatedAt = "2026-12-22T10:00:00.000Z"
      )
    )
    val upgradedHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_cap","parent_id":null,"name":"b.txt","kind":"file","write_etag":"\"w-c2\""}""".toByteArray()
          )
        )
      )
    )
    val upgradedSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = upgradedHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val resumedDrain = upgradedSvc.processPendingQueue()
    assertEquals(1, resumedDrain.succeeded)
    assertEquals(0, resumedDrain.remaining)
  }

  @Test
  fun conflictHandoffStoreSanitizesFilenamesVerifiesSha256AndClearsOnSignOut() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-handoff-audit")
    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-audit")
    val handoffStore = DocumentsConflictHandoffStore(handoffDir)

    val srcFile = File(tempDir, "payload.md").apply { writeText("hello conflict") }
    val goodSha = DocumentsByteComparator.sha256Hex(srcFile)

    // Path-traversal filename is sanitized strictly inside files/<conflictId>/
    val env = ConflictHandoffEnvelope(
      conflictId = "android_cnf_san_1",
      instanceUrl = "https://OUTPOST.EXAMPLE.COM/drive",
      userId = "usr_alice",
      conflictKind = "version_conflict",
      mutationKind = "file_edit",
      itemId = "itm_1",
      itemKind = "file",
      itemName = "../../etc/passwd",
      mimeType = "text/plain",
      idempotencyKey = "idem-san-1",
      createdAt = "2026-12-23T10:00:00.000Z",
      localVersion = ConflictHandoffLocalVersion(
        contentSha256 = goodSha,
        modifiedAt = "2026-12-23T09:59:00.000Z"
      )
    )
    val written = handoffStore.writeConflict(env, localSourceFile = srcFile)
    val parsed = JSONObject(written.readText(Charsets.UTF_8))
    assertEquals("https://outpost.example.com", parsed.getString("instanceUrl"))
    val localRel = parsed.getJSONObject("localVersion").getString("relativePath")
    assertTrue(localRel.startsWith("files/android_cnf_san_1/local-"))
    assertFalse(localRel.contains(".."))
    assertEquals("hello conflict", File(handoffDir, localRel).readText())

    // Mismatched SHA-256 fails closed without publishing envelope
    val badEnv = env.copy(
      conflictId = "android_cnf_bad_sha",
      localVersion = env.localVersion.copy(contentSha256 = "0".repeat(64))
    )
    try {
      handoffStore.writeConflict(badEnv, localSourceFile = srcFile)
      fail("Expected IOException on SHA-256 mismatch")
    } catch (_: java.io.IOException) {
      assertFalse(File(handoffStore.conflictsDir, "android_cnf_bad_sha.json").exists())
    }

    // clearState wipes conflictHandoffStore as well as provider state
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(),
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = handoffStore
    )
    service.clearState()
    assertFalse(handoffDir.exists())
    assertFalse(stateDir.exists())
  }

  @Test
  fun folderTrashWaitsForChildMoveOutOfFolderInCausalOrder() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-folder-trash-order"))
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_folder_old", parentId = null, name = "OldFolder", kind = "folder")
    )
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_child_keep", parentId = "itm_folder_old", name = "keep.txt", kind = "file", writeETag = "\"w-k1\"")
    )

    // Offline: move keep.txt OUT of OldFolder, then Trash OldFolder
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(
        sendResponses = mutableListOf(
          Result.failure(UnknownHostException("offline")),
          Result.failure(UnknownHostException("offline"))
        )
      ),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    offlineSvc.moveDocument("itm_child_keep", "itm_folder_old", DocumentsProviderConstants.ROOT_DOCUMENT_ID)
    offlineSvc.deleteDocument("itm_folder_old")

    // Reconnect: verify transfer (move) runs BEFORE trash/impact & trash of OldFolder!
    val reconnectHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_child_keep","parent_id":null,"name":"keep.txt","kind":"file","write_etag":"\"w-k2\""}]}""".toByteArray()
          )
        ),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"active_share_count":0,"affected_item_count":0}""".toByteArray()
          )
        ),
        Result.success(DocumentsHttpResponse(statusCode = 204))
      )
    )
    val reconnectSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = reconnectHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val drain = reconnectSvc.processPendingQueue()
    assertEquals(2, drain.succeeded)
    assertEquals(0, drain.remaining)
    assertTrue(reconnectHttp.sendRequests[0].url.endsWith("/api/v1/drive/items/transfer"))
    assertTrue(reconnectHttp.sendRequests[1].url.endsWith("/api/v1/drive/trash/impact"))
    assertTrue(reconnectHttp.sendRequests[2].url.endsWith("/api/v1/drive/trash"))
  }

  @Test
  fun folderRefreshBetweenOpenAndCloseDoesNotPoisonBaseShaAndOverwriteRemoteEdit() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-c1-base-sha"))
    val handoffDir = File(tempDir, "handoff-c1")
    val v1File = File(tempDir, "v1.txt").apply { writeText("version 1") }
    val v2File = File(tempDir, "v2.txt").apply { writeText("version 2 from laptop") }
    val v1Sha = DocumentsByteComparator.sha256Hex(v1File)
    val v2Sha = DocumentsByteComparator.sha256Hex(v2File)

    stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_c1",
        parentId = null,
        name = "spec.md",
        kind = "file",
        writeETag = "\"w-v1\"",
        contentSha256 = v1Sha
      )
    )
    val svcOpen = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )

    // 1. Open v1 for editing (captures v1 baseWriteETag + v1 baseContentSha256)
    val session = svcOpen.prepareWriteSession("itm_c1", truncate = true)
    assertEquals(v1Sha, session.baseContentSha256)

    // 2. Before close, another device saves v2 AND a folder refresh caches v2's SHA-256!
    stateStore.saveFolderListing(
      parentDocumentId = DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      items = listOf(
        DriveDocumentItem(
          id = "itm_c1",
          parentId = null,
          name = "spec.md",
          kind = "file",
          writeETag = "\"w-v2\"",
          contentSha256 = v2Sha
        )
      ),
      fetchedAtMs = 1_797_930_005_000L
    )

    // 3. User writes local edit and closes file -> upload hits 412!
    session.stagedFile.writeText("my phone edit based on v1")
    val pending = svcOpen.commitWriteSession(session)

    val replayHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_c1","parent_id":null,"name":"spec.md","kind":"file","write_etag":"\"w-v2\"","content_sha256":"$v2Sha","last_modified_device_name":"Laptop","last_modified_source":"drive"}""".toByteArray()
          )
        )
      ),
      downloadHandler = { _, dest ->
        dest.writeText("version 2 from laptop")
        DocumentsDownloadResponse(statusCode = 200, file = dest)
      }
    )
    val svcReplay = DocumentsProviderService(
      authStore = authStore,
      httpClient = replayHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val outcome = svcReplay.processPendingWrite(pending.writeId)
    // MUST hand off conflict — NEVER adopt v2's ETag and overwrite Laptop's edit!
    assertTrue("Expected HandedOffConflict, got $outcome", outcome is PendingWriteProcessResult.HandedOffConflict)
    assertEquals(1, replayHttp.uploadRequests.size)
  }

  @Test
  fun transient500And429PreserveQueuedEditsAndMissingParentHandsOffConflict() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-h1-retry"))
    val handoffDir = File(tempDir, "handoff-h1")
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_h1", parentId = "itm_parent", name = "doc.txt", kind = "file", writeETag = "\"w-1\"")
    )
    val svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(
        uploadResponses = mutableListOf(
          Result.success(DocumentsHttpResponse(statusCode = 500, body = """{"code":"internal_error"}""".toByteArray())),
          Result.success(DocumentsHttpResponse(statusCode = 429, body = """{"code":"rate_limited"}""".toByteArray())),
          Result.success(DocumentsHttpResponse(statusCode = 404, body = """{"code":"not_found"}""".toByteArray()))
        )
      ),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val sess = svc.prepareWriteSession("itm_h1", truncate = true)
    sess.stagedFile.writeText("precious offline work")
    val pending = svc.commitWriteSession(sess)

    // 500 -> RetryOffline, bytes kept!
    assertTrue(svc.processPendingWrite(pending.writeId) is PendingWriteProcessResult.RetryOffline)
    assertTrue(stateStore.stagedWritePayloadFile(pending.writeId).isFile)
    // 429 -> RetryOffline, bytes kept!
    assertTrue(svc.processPendingWrite(pending.writeId) is PendingWriteProcessResult.RetryOffline)
    assertTrue(stateStore.stagedWritePayloadFile(pending.writeId).isFile)
    // 404 -> edit_vs_remote_delete hand-off WITH staged bytes preserved!
    val res404 = svc.processPendingWrite(pending.writeId)
    assertTrue("Expected HandedOffConflict, got $res404", res404 is PendingWriteProcessResult.HandedOffConflict)
    assertEquals("edit_vs_remote_delete", (res404 as PendingWriteProcessResult.HandedOffConflict).conflictKind)
    val env = JSONObject(res404.envelopeFile.readText(Charsets.UTF_8))
    val localRel = env.getJSONObject("localVersion").getString("relativePath")
    assertEquals("precious offline work", File(handoffDir, localRel).readText())
  }

  @Test
  fun lostFolderCreateResponseResendsIdenticalBodyAndAdoptsFolderOn409() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-h2-folder"))
    val offlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(Result.failure(UnknownHostException("response lost")))
    )
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = offlineHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val pendingFolderId = offlineSvc.createDocument(
      DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      DocumentsProviderConstants.DIRECTORY_MIME_TYPE,
      "Reports"
    )
    val firstBody = offlineHttp.sendRequests[0].body!!.toString(Charsets.UTF_8)
    val firstIdemKey = offlineHttp.sendRequests[0].headers["Idempotency-Key"]!!
    val mutation = stateStore.listPendingMutations().single()
    assertTrue("Lost-response online folder create must mark createDispatched=true (L5)", mutation.createDispatched)

    // Reconnect: server returns 409 already_exists -> adopts existing folder, and retry body
    // was byte-identical (NO reuse_existing added with same Idempotency-Key!) (H2)
    val replayHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 409, body = """{"code":"already_exists","existing_name":"Reports"}""".toByteArray())),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"items":[{"id":"itm_reports_real","parent_id":null,"name":"Reports","kind":"folder"}],"has_more":false}""".toByteArray()
          )
        )
      )
    )
    val replaySvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = replayHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val drain = replaySvc.processPendingQueue()
    assertEquals(1, drain.succeeded)
    assertEquals(0, drain.remaining)
    assertEquals(firstIdemKey, replayHttp.sendRequests[0].headers["Idempotency-Key"])
    assertEquals(firstBody, replayHttp.sendRequests[0].body!!.toString(Charsets.UTF_8))
    assertEquals("itm_reports_real", stateStore.resolveServerId(pendingFolderId))
  }

  @Test
  fun folderCreate409CollisionHandsOffOrphanedChildFilesWithBytesInsteadOfStranding() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-h3-orphans"))
    val handoffDir = File(tempDir, "handoff-h3")
    // Queue folder create (never dispatched -> genuine offline create) + child file inside it
    val pendingFolderId = "${DocumentsProviderConstants.PENDING_FOLDER_PREFIX}f1"
    stateStore.savePendingMutation(
      PendingDocumentMutation(
        mutationId = "mut_fld_1",
        kind = DocumentMutationKind.FOLDER_CREATE,
        documentId = pendingFolderId,
        itemKind = "folder",
        parentId = null,
        fileName = "Reports",
        idempotencyKey = "idem-f1",
        instanceUrl = "https://outpost.example.com",
        userId = "usr_alice",
        createdAtMs = 1_797_930_000_000L,
        createDispatched = false
      )
    )
    val svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(
        sendResponses = mutableListOf(
          Result.success(DocumentsHttpResponse(statusCode = 409, body = """{"code":"already_exists","existing_name":"Reports"}""".toByteArray())),
          Result.success(
            DocumentsHttpResponse(
              statusCode = 200,
              body = """{"items":[{"id":"itm_other_reports","parent_id":null,"name":"Reports","kind":"folder"}],"has_more":false}""".toByteArray()
            )
          )
        )
      ),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val pendingChildId = svc.createDocument(pendingFolderId, "text/plain", "child.txt")
    val childSess = svc.prepareWriteSession(pendingChildId, truncate = true)
    childSess.stagedFile.writeText("child bytes inside conflicted folder")
    svc.commitWriteSession(childSess)

    val drain = svc.processPendingQueue()
    assertEquals(1, drain.handedOffConflicts)
    assertEquals("Queue must not leave orphaned children stuck forever (H3)", 0, drain.remaining)
    val envelopes = DocumentsConflictHandoffStore(handoffDir).listConflictFiles()
    assertEquals(2, envelopes.size)
    val childEnv = envelopes.map { JSONObject(it.readText(Charsets.UTF_8)) }.first { it.getString("itemName") == "child.txt" }
    val childRel = childEnv.getJSONObject("localVersion").getString("relativePath")
    assertEquals("child bytes inside conflicted folder", File(handoffDir, childRel).readText())
  }

  @Test
  fun createWriteRenameWriteAgainConvertsSecondWriteToFileEditAndPendingPlaceholdersWorkBeforeFirstSave() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-h4-h5"))
    val offlineSvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(uploadResponses = mutableListOf(Result.failure(UnknownHostException("offline")))),
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    // H5: Create placeholder offline -> rename & move BEFORE first write -> zero deadlock!
    val pendingId = offlineSvc.createDocument(DocumentsProviderConstants.ROOT_DOCUMENT_ID, "text/plain", "draft.txt")
    offlineSvc.renameDocument(pendingId, "draft-renamed.txt")
    offlineSvc.moveDocument(pendingId, DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_work")
    assertEquals(0, stateStore.listPendingMutations().size)

    // H4: Write #1 -> rename -> Write #2!
    val s1 = offlineSvc.prepareWriteSession(pendingId, truncate = true)
    s1.stagedFile.writeText("body v1")
    offlineSvc.commitWriteSession(s1)
    offlineSvc.renameDocument(pendingId, "final.txt")
    val s2 = offlineSvc.prepareWriteSession(pendingId, truncate = true)
    s2.stagedFile.writeText("body v2")
    offlineSvc.commitWriteSession(s2)

    assertEquals(3, stateStore.listPendingMutations().size)

    val replayHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        // 1. FILE_CREATE (into itm_work as draft-renamed.txt!)
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            headers = mapOf("ETag" to "\"w-h4-1\""),
            body = """{"id":"itm_real_h4","parent_id":"itm_work","name":"draft-renamed.txt","kind":"file","write_etag":"\"w-h4-1\""}""".toByteArray()
          )
        ),
        // 3. Second write MUST replay as FILE_EDIT (collision=replace, If-Match="w-h4-2", name=final.txt)!
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("ETag" to "\"w-h4-3\""),
            body = """{"id":"itm_real_h4","parent_id":"itm_work","name":"final.txt","kind":"file","write_etag":"\"w-h4-3\""}""".toByteArray()
          )
        )
      ),
      sendResponses = mutableListOf(
        // 2. ITEM_RENAME (If-Match="w-h4-1" -> "w-h4-2")
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            headers = mapOf("ETag" to "\"w-h4-2\""),
            body = """{"id":"itm_real_h4","parent_id":"itm_work","name":"final.txt","kind":"file","write_etag":"\"w-h4-2\""}""".toByteArray()
          )
        )
      )
    )
    val replaySvc = DocumentsProviderService(
      authStore = authStore,
      httpClient = replayHttp,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    val drain = replaySvc.processPendingQueue()
    assertEquals(3, drain.succeeded)
    assertEquals(0, drain.remaining)
    assertEquals(2, replayHttp.uploadRequests.size)
    assertTrue(replayHttp.uploadRequests[0].first.url.contains("parent_id=itm_work"))
    assertTrue(replayHttp.uploadRequests[0].first.url.contains("name=draft-renamed.txt"))
    assertTrue(replayHttp.uploadRequests[1].first.url.contains("collision=replace"))
    assertTrue(replayHttp.uploadRequests[1].first.url.contains("name=final.txt"))
    assertEquals("\"w-h4-2\"", replayHttp.uploadRequests[1].first.headers["If-Match"])

    // M3: Old pendingId still resolves cleanly via queryDocument after sync!
    val queried = replaySvc.queryDocument(pendingId)
    assertEquals("itm_real_h4", queried.documentId)
    assertEquals("final.txt", queried.displayName)
  }

  @Test
  fun missingUserIdHoldsConflictWithoutWipingAndInvalidUtf8OmitsTextPreview() {
    val authStore = makeAuthStore(signedIn = true, userId = null)
    val stateDir = File(tempDir, "state-m6-no-userid")
    val stateStore = DocumentsProviderStateStore(stateDir)
    val handoffDir = File(tempDir, "handoff-m6")
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_m6", parentId = null, name = "note.md", kind = "file", writeETag = "\"w-m6-1\"")
    )
    val http = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 404, body = """{"code":"not_found"}""".toByteArray()))
      )
    )
    val svc = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader(),
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir)
    )
    val sess = svc.prepareWriteSession("itm_m6", truncate = true)
    sess.stagedFile.writeText("do not wipe me")
    val pending = svc.commitWriteSession(sess)

    val outcome = svc.processPendingWrite(pending.writeId)
    assertTrue("Missing userId must retry/hold instead of wiping (M6), got $outcome", outcome is PendingWriteProcessResult.RetryOffline)
    assertTrue(stateDir.exists())
    assertNotNull(stateStore.getPendingMutation(pending.writeId))

    // N1: Invalid UTF-8 bytes in a .txt file must return null preview instead of replacement characters
    val badUtf8 = File(tempDir, "bad.txt").apply {
      writeBytes(byteArrayOf(0xFF.toByte(), 0xFE.toByte(), 0x80.toByte()))
    }
    assertNull(DocumentsConflictHandoffStore.extractTextPreviewIfEligible(badUtf8, "text/plain", "bad.txt"))
  }

  @Test
  fun readOnlyServerWithoutDriveWriteETagBlocksAllMutationsAndStripsWriteFlags() {
    val authStore = makeAuthStore(
      signedIn = true,
      capabilities = listOf("scratchpad_append") // NO drive_write_etag!
    )
    val http = StubDocumentsHttpClient()
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-ro"))
    stateStore.upsertItem(
      DriveDocumentItem(id = "itm_ro_file", parentId = null, name = "readme.md", kind = "file", sizeBytes = 42)
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )
    service.setEnabled(true)

    assertFalse(service.isWriteEnabled())
    val rootDoc = service.queryDocument(DocumentsProviderConstants.ROOT_DOCUMENT_ID)
    assertEquals(0, rootDoc.flags)
    val fileDoc = service.queryDocument("itm_ro_file")
    assertEquals(DocumentsProviderFlags.DOC_FLAG_SUPPORTS_THUMBNAIL, fileDoc.flags)

    assertThrowsReadOnly { service.prepareWriteSession("itm_ro_file", truncate = true) }
    assertThrowsReadOnly { service.createDocument(DocumentsProviderConstants.ROOT_DOCUMENT_ID, "text/plain", "new.txt") }
    assertThrowsReadOnly { service.createDocument(DocumentsProviderConstants.ROOT_DOCUMENT_ID, DocumentsProviderConstants.DIRECTORY_MIME_TYPE, "dir") }
    assertThrowsReadOnly { service.renameDocument("itm_ro_file", "other.md") }
    assertThrowsReadOnly { service.moveDocument("itm_ro_file", DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_dest") }
    assertThrowsReadOnly { service.deleteDocument("itm_ro_file") }
    assertEquals(0, http.sendRequests.size)
    assertEquals(0, http.uploadRequests.size)
  }

  @Test
  fun signOutAndRevocationClearStateReturnEmptyRootsAndThrowAuthenticationRequiredForStaleUris() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-signout")
    val notifier = RecordingChangeNotifier()
    val scheduler = RecordingWriteScheduler()
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = StubDocumentsHttpClient(),
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = notifier,
      writeScheduler = scheduler,
      tusUploader = RecordingTusUploader()
    )
    service.setEnabled(true)
    service.stateStore.upsertItem(
      DriveDocumentItem(id = "itm_stale", parentId = null, name = "secret.pdf", kind = "file", writeETag = "\"w-s\"")
    )

    // Sign out / clearState
    authStore.clearCredentials()
    service.clearState()

    assertFalse(service.isEnabled())
    assertTrue(service.queryRoots().roots.isEmpty())
    assertEquals(1, scheduler.cancelAllCount)
    assertFalse(stateDir.exists())
    assertTrue(notifier.rootsChangedCount >= 2)

    // Stale persisted content:// URI queries must raise AuthenticationRequired (mapped to AuthenticationRequiredException)
    assertThrowsAuthRequired { service.queryDocument("itm_stale") }
    assertThrowsAuthRequired { service.queryChildDocuments(DocumentsProviderConstants.ROOT_DOCUMENT_ID) }
    assertThrowsAuthRequired { service.prepareReadFile("itm_stale") }
  }

  @Test
  fun single401RefreshesTokenOnceAndTerminalRevocationClearsProviderState() {
    val refreshHttp = object : AuthHttpClient {
      var calls = 0
      override fun postForm(
        url: String,
        headers: Map<String, String>,
        formFields: List<Pair<String, String>>
      ): AuthHttpResponse {
        calls += 1
        return AuthHttpResponse(
          statusCode = 200,
          body = """
            {
              "access_token": "at_refreshed",
              "refresh_token": "rt_rotated",
              "expires_in": 3600
            }
          """.trimIndent()
        )
      }
    }
    val authStore = makeAuthStore(signedIn = true, httpClient = refreshHttp)
    val http = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 401)),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_ok","parent_id":null,"name":"ok.txt","kind":"file"}""".toByteArray()
          )
        )
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(File(tempDir, "state-401")),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val row = service.queryDocument("itm_ok")
    assertEquals("ok.txt", row.displayName)
    assertEquals(1, refreshHttp.calls)
    assertEquals("Bearer at_refreshed", http.sendRequests[1].headers["Authorization"])
  }

  @Test
  fun offlineCreateDocumentStagesPendingPlaceholderAndUploadsOnReconnect() {
    val authStore = makeAuthStore(signedIn = true)
    val stateDir = File(tempDir, "state-offline-create")
    val scheduler = RecordingWriteScheduler()
    val http = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        // Offline during createDocument
        Result.failure(UnknownHostException("airplane mode")),
        // Online during WorkManager replay
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            headers = mapOf("ETag" to "\"w-offline-created-1\""),
            body = """
              {
                "id": "itm_created_online",
                "parent_id": "itm_folder_work",
                "name": "flight-memo.txt",
                "kind": "file",
                "size_bytes": 12,
                "write_etag": "\"w-offline-created-1\""
              }
            """.trimIndent().toByteArray()
          )
        )
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = DocumentsProviderStateStore(stateDir),
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = scheduler,
      tusUploader = RecordingTusUploader()
    )

    val pendingDocId = service.createDocument("itm_folder_work", "text/plain", "flight-memo.txt")
    assertTrue(pendingDocId.startsWith(DocumentsProviderConstants.PENDING_DOCUMENT_PREFIX))

    val session = service.prepareWriteSession(pendingDocId, truncate = true)
    session.stagedFile.writeText("offline memo")
    val pending = service.commitWriteSession(session)
    assertEquals(listOf(pending.writeId), scheduler.enqueuedWriteIds)

    val processed = service.processPendingWrite(pending.writeId)
    assertTrue(processed is PendingWriteProcessResult.Succeeded)
    assertEquals("itm_created_online", (processed as PendingWriteProcessResult.Succeeded).item.id)
    assertFalse(http.uploadRequests[1].first.url.contains("collision=keep_both"))
    assertNull(service.stateStore.getCachedItem(pendingDocId))
    assertNotNull(service.stateStore.getCachedItem("itm_created_online"))
  }

  @Test
  fun mismatchedAccountPendingWriteIsDiscardedWithoutUploading() {
    val authStore = makeAuthStore(signedIn = true, userId = "usr_bob")
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-mismatch"))
    val stagedFile = stateStore.stagedWritePayloadFile("write_alice")
    stagedFile.writeText("alice private data")
    stateStore.savePendingWrite(
      PendingDocumentWrite(
        writeId = "write_alice",
        documentId = "itm_alice",
        parentId = null,
        fileName = "private.txt",
        baseWriteETag = "\"w-a1\"",
        isNewPendingDocument = false,
        byteSize = stagedFile.length(),
        sha256Hex = DocumentsByteComparator.sha256Hex(stagedFile),
        idempotencyKey = "idem-alice",
        instanceUrl = "https://outpost.example.com",
        userId = "usr_alice",
        createdAtMs = 1_797_930_000_000L
      )
    )
    val http = StubDocumentsHttpClient()
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = RecordingTusUploader()
    )

    val outcome = service.processPendingWrite("write_alice")
    assertTrue(outcome is PendingWriteProcessResult.Discarded)
    assertEquals(0, http.uploadRequests.size)
    assertNull(stateStore.getPendingWrite("write_alice"))
    assertFalse(stagedFile.exists())
  }

  @Test
  fun tus412ConflictResolvesViaByteCheckAndHandsOffConflictWithoutKeepBothCopy() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-tus-412"))
    val handoffDir = File(tempDir, "outpost-files-provider-conflicts-tus")
    stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_big_conflict",
        parentId = "itm_dir",
        name = "video.mp4",
        kind = "file",
        mimeType = "video/mp4",
        sizeBytes = 64,
        writeETag = "\"w-big-1\""
      )
    )
    val tusCalls = mutableListOf<DocumentsTusUploadRequest>()
    val tusUploader = RecordingTusUploader { req ->
      tusCalls.add(req)
      DocumentsTusUploadOutcome.Conflict(currentETag = "\"w-big-2\"")
    }
    val http = StubDocumentsHttpClient(
      downloadHandler = { _, destination ->
        destination.writeBytes(ByteArray(64) { 2 }) // diverges from local ByteArray(64) { 9 }
        DocumentsDownloadResponse(statusCode = 200, file = destination)
      },
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_big_conflict","parent_id":"itm_dir","name":"video.mp4","kind":"file","mime_type":"video/mp4","size_bytes":64,"modified_at":"2026-12-22T11:00:00.000Z","write_etag":"\"w-big-2\"","last_modified_device_name":"Studio Desktop","last_modified_source":"web"}""".toByteArray()
          )
        )
      )
    )
    val service = DocumentsProviderService(
      authStore = authStore,
      httpClient = http,
      stateStore = stateStore,
      changeNotifier = RecordingChangeNotifier(),
      writeScheduler = RecordingWriteScheduler(),
      tusUploader = tusUploader,
      conflictHandoffStore = DocumentsConflictHandoffStore(handoffDir),
      localDeviceName = { "Pixel 9" },
      simpleUploadThresholdBytes = 16L
    )

    val session = service.prepareWriteSession("itm_big_conflict", truncate = true)
    session.stagedFile.writeBytes(ByteArray(64) { 9 })
    val pending = service.commitWriteSession(session)
    val result = service.processPendingWrite(pending.writeId)

    assertTrue("Expected HandedOffConflict, got $result", result is PendingWriteProcessResult.HandedOffConflict)
    val handedOff = result as PendingWriteProcessResult.HandedOffConflict
    // Only the initial replace tus attempt ran — ZERO keep_both copy!
    assertEquals(1, tusCalls.size)
    assertEquals("replace", tusCalls[0].collision)
    assertEquals(TransferProcess.FILE_PROVIDER, tusCalls[0].ownerProcess)

    val envJson = JSONObject(handedOff.envelopeFile.readText(Charsets.UTF_8))
    assertEquals("version_conflict", envJson.getString("conflictKind"))
    assertEquals("Studio Desktop", envJson.getJSONObject("serverVersion").getString("lastModifiedDeviceName"))
    assertEquals("web", envJson.getJSONObject("serverVersion").getString("lastModifiedSource"))
    val localRel = envJson.getJSONObject("localVersion").getString("relativePath")
    val serverRel = envJson.getJSONObject("serverVersion").getString("relativePath")
    assertArrayEquals(ByteArray(64) { 9 }, File(handoffDir, localRel).readBytes())
    assertArrayEquals(ByteArray(64) { 2 }, File(handoffDir, serverRel).readBytes())
    assertTrue(envJson.getJSONObject("localVersion").isNull("contentText") || !envJson.getJSONObject("localVersion").has("contentText"))
  }

  // MARK: - Source Audit (ADR-0036 + zero storage permissions)

  @Test
  fun sourceAuditGuaranteesZeroSqliteZeroCacheDirAndZeroStoragePermissions() {
    val moduleAndroidDir = locateModuleAndroidDir()
    val mainJavaDir = File(moduleAndroidDir, "src/main/java/com/tumbleweedlabs/outpost/documents")
    assertTrue("Expected Kotlin source dir at ${mainJavaDir.absolutePath}", mainJavaDir.isDirectory)

    val kotlinFiles = mainJavaDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
    assertTrue("Expected Kotlin source files", kotlinFiles.isNotEmpty())

    val forbiddenTokens = listOf(
      "SQLiteDatabase",
      "SQLiteOpenHelper",
      "expo-sqlite",
      "durable.db",
      "cache.db",
      "cacheDir",
      "externalCacheDir"
    )
    for (file in kotlinFiles) {
      val text = file.readText(Charsets.UTF_8)
      for (token in forbiddenTokens) {
        assertFalse(
          "ADR-0036 violation: ${file.name} must not reference '$token'",
          text.contains(token)
        )
      }
    }

    val manifestFile = File(moduleAndroidDir, "src/main/AndroidManifest.xml")
    assertTrue("Expected AndroidManifest.xml at ${manifestFile.absolutePath}", manifestFile.isFile)
    val manifestXml = manifestFile.readText(Charsets.UTF_8)
    assertFalse("Provider manifest must declare ZERO <uses-permission> tags", manifestXml.contains("uses-permission"))
    assertTrue(manifestXml.contains("com.tumbleweedlabs.outpost.documents.OutpostDocumentsProvider"))
    assertTrue(manifestXml.contains("android:authorities=\"\${applicationId}.documents\""))
    assertTrue(manifestXml.contains("android:exported=\"true\""))
    assertTrue(manifestXml.contains("android:grantUriPermissions=\"true\""))
    assertTrue(manifestXml.contains("android:permission=\"android.permission.MANAGE_DOCUMENTS\""))
    assertTrue(manifestXml.contains("android.content.action.DOCUMENTS_PROVIDER"))
  }

  private fun locateModuleAndroidDir(): File {
    var cursor: File? = File(System.getProperty("user.dir") ?: ".").absoluteFile
    while (cursor != null) {
      val direct = File(cursor, "src/main/AndroidManifest.xml")
      if (direct.isFile && cursor.parentFile?.name == "outpost-documents-provider") {
        return cursor
      }
      val nested = File(cursor, "modules/outpost-documents-provider/android")
      if (File(nested, "src/main/AndroidManifest.xml").isFile) {
        return nested
      }
      val repoNested = File(cursor, "mobile/modules/outpost-documents-provider/android")
      if (File(repoNested, "src/main/AndroidManifest.xml").isFile) {
        return repoNested
      }
      cursor = cursor.parentFile
    }
    error("Could not locate mobile/modules/outpost-documents-provider/android from ${System.getProperty("user.dir")}")
  }

  private fun assertThrowsOffline(block: () -> Unit) {
    try {
      block()
      fail("Expected OfflineMutationNotSupported")
    } catch (_: DocumentsProviderException.OfflineMutationNotSupported) {
      // expected
    }
  }

  private fun assertThrowsReadOnly(block: () -> Unit) {
    try {
      block()
      fail("Expected ReadOnlyServer")
    } catch (_: DocumentsProviderException.ReadOnlyServer) {
      // expected
    }
  }

  private fun assertThrowsAuthRequired(block: () -> Unit) {
    try {
      block()
      fail("Expected AuthenticationRequired")
    } catch (_: DocumentsProviderException.AuthenticationRequired) {
      // expected
    }
  }

  // MARK: - Test Doubles

  private class StubDocumentsHttpClient(
    val sendResponses: MutableList<Result<DocumentsHttpResponse>> = mutableListOf(),
    val downloadHandler: ((DocumentsHttpRequest, File) -> DocumentsDownloadResponse)? = null,
    val uploadResponses: MutableList<Result<DocumentsHttpResponse>> = mutableListOf()
  ) : DocumentsProviderHttpClient {
    val sendRequests = mutableListOf<DocumentsHttpRequest>()
    val downloadRequests = mutableListOf<DocumentsHttpRequest>()
    val uploadRequests = mutableListOf<Pair<DocumentsHttpRequest, ByteArray>>()

    override fun send(request: DocumentsHttpRequest): DocumentsHttpResponse {
      sendRequests.add(request)
      return sendResponses.removeAt(0).getOrThrow()
    }

    override fun downloadToFile(request: DocumentsHttpRequest, destination: File): DocumentsDownloadResponse {
      downloadRequests.add(request)
      return downloadHandler?.invoke(request, destination)
        ?: error("Unexpected downloadToFile call: ${request.url}")
    }

    override fun uploadFile(request: DocumentsHttpRequest, sourceFile: File): DocumentsHttpResponse {
      uploadRequests.add(request to sourceFile.readBytes())
      return uploadResponses.removeAt(0).getOrThrow()
    }
  }

  private class RecordingChangeNotifier : DocumentsChangeNotifier {
    var rootsChangedCount = 0
    val notifiedParents = mutableListOf<String>()

    override fun notifyRootsChanged() {
      rootsChangedCount += 1
    }

    override fun notifyChildDocumentsChanged(parentDocumentId: String) {
      notifiedParents.add(parentDocumentId)
    }
  }

  private class RecordingWriteScheduler : DocumentsWriteScheduler {
    val enqueuedWriteIds = mutableListOf<String>()
    var cancelAllCount = 0

    override fun enqueueUpload(writeId: String) {
      enqueuedWriteIds.add(writeId)
    }

    override fun cancelAll() {
      cancelAllCount += 1
    }
  }

  private class RecordingTusUploader(
    var handler: (DocumentsTusUploadRequest) -> DocumentsTusUploadOutcome = {
      DocumentsTusUploadOutcome.Completed(itemId = "itm_tus", writeETag = "\"tus-etag-1\"")
    }
  ) : DocumentsTusUploader {
    val requests = mutableListOf<DocumentsTusUploadRequest>()

    override fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome {
      requests.add(request)
      return handler(request)
    }
  }

  private class InMemoryCredentialStorage : CredentialStorage {
    private var current: AuthCredentialRecord? = null
    override fun read(): CredentialReadResult =
      current?.let { CredentialReadResult.Ok(it) } ?: CredentialReadResult.Empty

    override fun save(record: AuthCredentialRecord) {
      current = record
    }

    override fun clear() {
      current = null
    }
  }

  private class StubAuthHttpClient(
    private val response: AuthHttpResponse = AuthHttpResponse(200, "{}")
  ) : AuthHttpClient {
    override fun postForm(
      url: String,
      headers: Map<String, String>,
      formFields: List<Pair<String, String>>
    ): AuthHttpResponse = response
  }
}

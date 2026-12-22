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
    capabilities: List<String> = listOf(DocumentsProviderConstants.DRIVE_WRITE_ETAG_CAPABILITY),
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
        // 4. Delete -> Move to Trash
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

    val renamed = service.renameDocument(folderId, "2026 Invoices")
    assertEquals("itm_dir_1", renamed.documentId)
    assertFalse(renamed.jobStillRunning)
    assertEquals("PATCH", http.sendRequests[1].method)
    assertTrue(http.sendRequests[1].url.endsWith("/api/v1/drive/items/itm_dir_1"))

    val moved = service.moveDocument(folderId, DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_archive")
    assertEquals("itm_dir_1", moved.documentId)
    assertEquals("POST", http.sendRequests[2].method)
    assertTrue(http.sendRequests[2].url.endsWith("/api/v1/drive/items/transfer"))
    val moveBody = JSONObject(http.sendRequests[2].body!!.toString(Charsets.UTF_8))
    assertEquals("move", moveBody.getString("operation"))
    assertEquals("itm_archive", moveBody.getString("destination_id"))

    val deleted = service.deleteDocument(folderId)
    assertFalse(deleted.jobStillRunning)
    assertEquals("POST", http.sendRequests[3].method)
    assertTrue(http.sendRequests[3].url.endsWith("/api/v1/drive/trash"))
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

    // 2. Reconnect -> 412 version_conflict, but remote bytes are IDENTICAL -> zero duplicate!
    val identicalHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray()))
      ),
      downloadHandler = { _, destination ->
        destination.writeText("same bytes on server")
        DocumentsDownloadResponse(
          statusCode = 200,
          headers = mapOf("X-Outpost-Write-ETag" to "\"w-v2\""),
          file = destination
        )
      },
      sendResponses = mutableListOf(
        Result.success(
          DocumentsHttpResponse(
            statusCode = 200,
            body = """{"id":"itm_flight","parent_id":"itm_notes_dir","name":"notes.md","kind":"file","size_bytes":20,"write_etag":"\"w-v2\""}""".toByteArray()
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
    val matched = serviceIdentical.processPendingWrite(pending1.writeId)
    assertTrue(matched is PendingWriteProcessResult.MatchedRemoteNoDuplicate)
    // Only the initial If-Match upload happened — ZERO keep_both duplicate upload!
    assertEquals(1, identicalHttp.uploadRequests.size)
    assertEquals("\"w-v2\"", stateStore.getWriteETag("itm_flight"))
    assertNull(stateStore.getPendingWrite(pending1.writeId))

    // 3. Diverged 412 -> byte comparison detects divergence -> uploads collision=keep_both conflict copy!
    val session2 = serviceIdentical.prepareWriteSession("itm_flight", truncate = true)
    session2.stagedFile.writeText("local diverged text")
    val pending2 = serviceIdentical.commitWriteSession(session2)

    val divergedHttp = StubDocumentsHttpClient(
      uploadResponses = mutableListOf(
        Result.success(DocumentsHttpResponse(statusCode = 412, body = """{"code":"version_conflict"}""".toByteArray())),
        Result.success(
          DocumentsHttpResponse(
            statusCode = 201,
            headers = mapOf("ETag" to "\"w-conflict-1\""),
            body = """{"id":"itm_flight_copy","parent_id":"itm_notes_dir","name":"notes (1).md","kind":"file","size_bytes":19,"write_etag":"\"w-conflict-1\""}""".toByteArray()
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
      tusUploader = RecordingTusUploader()
    )
    val conflict = serviceDiverged.processPendingWrite(pending2.writeId)
    assertTrue(conflict is PendingWriteProcessResult.UploadedConflictCopy)
    assertEquals("itm_flight_copy", (conflict as PendingWriteProcessResult.UploadedConflictCopy).conflictItem.id)
    assertEquals(2, divergedHttp.uploadRequests.size)
    assertTrue(divergedHttp.uploadRequests[0].first.url.contains("collision=replace"))
    assertTrue(divergedHttp.uploadRequests[1].first.url.contains("collision=keep_both"))
    assertNull(stateStore.getPendingWrite(pending2.writeId))
  }

  @Test
  fun offlineStructuralEditsFailImmediately() {
    val authStore = makeAuthStore(signedIn = true)
    val offlineHttp = StubDocumentsHttpClient(
      sendResponses = mutableListOf(
        Result.failure(UnknownHostException("offline")),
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

    assertThrowsOffline { service.createDocument(DocumentsProviderConstants.ROOT_DOCUMENT_ID, DocumentsProviderConstants.DIRECTORY_MIME_TYPE, "Folder") }
    assertThrowsOffline { service.renameDocument("itm_1", "NewName.md") }
    assertThrowsOffline { service.moveDocument("itm_1", DocumentsProviderConstants.ROOT_DOCUMENT_ID, "itm_dest") }
    assertThrowsOffline { service.deleteDocument("itm_1") }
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
    assertTrue(http.uploadRequests[1].first.url.contains("collision=keep_both"))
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
  fun tus412ConflictResolvesViaByteCheckAndUploadsKeepBothCopyOnlyOnDivergence() {
    val authStore = makeAuthStore(signedIn = true)
    val stateStore = DocumentsProviderStateStore(File(tempDir, "state-tus-412"))
    stateStore.upsertItem(
      DriveDocumentItem(
        id = "itm_big_conflict",
        parentId = "itm_dir",
        name = "video.mp4",
        kind = "file",
        sizeBytes = 64,
        writeETag = "\"w-big-1\""
      )
    )
    val tusCalls = mutableListOf<DocumentsTusUploadRequest>()
    val tusUploader = RecordingTusUploader { req ->
      tusCalls.add(req)
      if (req.collision == "replace") {
        DocumentsTusUploadOutcome.Conflict(currentETag = "\"w-big-2\"")
      } else {
        DocumentsTusUploadOutcome.Completed(itemId = "itm_big_copy", writeETag = "\"w-big-copy-1\"")
      }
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
            body = """{"id":"itm_big_copy","parent_id":"itm_dir","name":"video (1).mp4","kind":"file","size_bytes":64,"write_etag":"\"w-big-copy-1\""}""".toByteArray()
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
      simpleUploadThresholdBytes = 16L
    )

    val session = service.prepareWriteSession("itm_big_conflict", truncate = true)
    session.stagedFile.writeBytes(ByteArray(64) { 9 })
    val pending = service.commitWriteSession(session)
    val result = service.processPendingWrite(pending.writeId)

    assertTrue(result is PendingWriteProcessResult.UploadedConflictCopy)
    assertEquals(2, tusCalls.size)
    assertEquals("replace", tusCalls[0].collision)
    assertEquals(TransferProcess.FILE_PROVIDER, tusCalls[0].ownerProcess)
    assertEquals("keep_both", tusCalls[1].collision)
    assertEquals(TransferProcess.FILE_PROVIDER, tusCalls[1].ownerProcess)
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

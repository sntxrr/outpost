package com.tumbleweedlabs.outpost.tus

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class OutpostTusCoreTest {
  @get:Rule
  val tmp = TemporaryFolder()

  private fun record(id: String, state: TransferState, updatedAtMs: Long = System.currentTimeMillis()) = TransferRecord(
    transferId = id,
    kind = TransferKind.UPLOAD,
    state = state,
    instanceUrl = "https://outpost.example.com",
    protocolRevision = 1,
    requiresUnmeteredNetwork = true,
    totalBytes = 10,
    updatedAtMs = updatedAtMs,
    fileName = "clip.mov",
    parentId = "folder-1",
    collision = "replace",
    ifMatch = "\"v1\"",
    idempotencyKey = "key",
    chunkSizeBytes = 4 * 1024 * 1024,
    uploadUrl = "https://outpost.example.com/api/v1/uploads/abc",
    error = TransferErrorInfo("network_error", "lost", 503)
  )

  @Test
  fun uploadLocationMustStayOnTheInstanceOrigin() {
    val instance = "https://outpost.example.com/"
    listOf(
      "https://outpost.example.com/api/v1/uploads/abc",
      "https://OUTPOST.example.com:443/api/v1/uploads/abc",
      "HTTPS://outpost.example.com/elsewhere?x=1"
    ).forEach { assertTrue(it, TransferHttp.isSameOrigin(it, instance)) }
    listOf(
      "https://evil.example.com/api/v1/uploads/abc",
      "https://outpost.example.com.evil.example/api/v1/uploads/abc",
      "https://outpost.example.com:8443/api/v1/uploads/abc",
      "http://outpost.example.com/api/v1/uploads/abc",
      "https://user@outpost.example.com/api/v1/uploads/abc",
      "ftp://outpost.example.com/api/v1/uploads/abc",
      "/api/v1/uploads/abc",
      "not a url"
    ).forEach { assertFalse(it, TransferHttp.isSameOrigin(it, instance)) }
    assertFalse(TransferHttp.isSameOrigin("https://host.ts.net/api/v1/uploads/abc", "https://host.ts.net:5200"))
    assertTrue(TransferHttp.isSameOrigin("http://localhost:8080/api/v1/uploads/abc", "http://localhost:8080"))
    // An instanceUrl that is not a valid Instance origin trusts nothing.
    assertFalse(TransferHttp.isSameOrigin("http://outpost.example.com/x", "http://outpost.example.com"))
  }

  @Test
  fun recordJsonRoundTripKeepsEveryField() {
    val original = record("a", TransferState.PAUSED)
    assertEquals(original, TransferRecord.fromJson(original.toJson()))
  }

  @Test
  fun storeSurvivesReloadAndPrunesOnlyOldTerminalRecords() {
    val file = File(tmp.root, "records.json")
    val store = TransferRecordStore(file)
    store.put(record("done-old", TransferState.COMPLETED, 1_000))
    store.put(record("paused-old", TransferState.PAUSED, 1_000))
    store.put(record("done-new", TransferState.COMPLETED))
    store.update("paused-old") { it.copy(bytesTransferred = 7) }

    val reloaded = TransferRecordStore(file)
    assertEquals(7L, reloaded.get("paused-old")?.bytesTransferred)
    reloaded.pruneTerminal(2_000)
    assertEquals(listOf("done-new", "paused-old"), reloaded.all().map { it.transferId })
    assertNull(TransferRecordStore(file).get("done-old"))
  }

  @Test
  fun unpersistedProgressStaysInMemoryUntilTheNextWrite() {
    val file = File(tmp.root, "records.json")
    val store = TransferRecordStore(file)
    store.put(record("a", TransferState.RUNNING))
    store.update("a", persist = false) { it.copy(bytesTransferred = 5) }
    assertEquals(5L, store.get("a")?.bytesTransferred)
    assertEquals(0L, TransferRecordStore(file).get("a")?.bytesTransferred)
  }

  @Test
  fun offlineDestinationStaysInsideTheOfflineRootAndNeverUsesCache() {
    val paths = TransferPaths(tmp.root)
    assertEquals(
      File(tmp.root, "outpost-offline/item/etag/report.pdf").canonicalPath,
      paths.offlineDestination("item/etag/report.pdf")?.path
    )
    for (bad in listOf("", "/etc/passwd", "../outpost-transfers/records.json", "a/../../b", "a//b", "./a", "a\\b")) {
      assertNull(bad, paths.offlineDestination(bad))
    }
    assertFalse(paths.stagedUpload("t").path.contains("cache"))
    assertTrue(paths.stagedUpload("t").path.startsWith(tmp.root.path))
  }

  @Test
  fun endpointsRequireHttpsExceptLoopback() {
    assertEquals("https://host.ts.net:5200/api/v1/uploads", TransferHttp.uploadsEndpoint("https://host.ts.net:5200/"))
    assertEquals(
      "https://outpost.example.com/api/v1/drive/items/abc-123/download",
      TransferHttp.downloadEndpoint("https://outpost.example.com", "abc-123")
    )
    assertEquals("http://localhost:8080/api/v1/uploads", TransferHttp.uploadsEndpoint("http://localhost:8080"))
    assertNull(TransferHttp.uploadsEndpoint("http://outpost.example.com"))
    assertNull(TransferHttp.uploadsEndpoint("https://user:pw@outpost.example.com"))
    assertNull(TransferHttp.downloadEndpoint("https://outpost.example.com", "../admin"))
  }

  @Test
  fun errorInfoPrefersProblemCodeAndMapsExpiredSessions() {
    assertEquals(
      TransferErrorInfo("name_conflict", "A file with that name exists.", 409),
      TransferHttp.errorInfo(409, """{"code":"name_conflict","detail":"A file with that name exists."}""", TransferHttp.UPLOAD_FAILED)
    )
    assertEquals("upload_session_expired", TransferHttp.errorInfo(404, """{"code":"not_found"}""", TransferHttp.UPLOAD_FAILED).code)
    assertEquals("upload_session_expired", TransferHttp.errorInfo(410, null, TransferHttp.UPLOAD_FAILED).code)
    assertEquals("parent_not_found", TransferHttp.errorInfo(404, """{"code":"parent_not_found"}""", TransferHttp.UPLOAD_FAILED).code)
    assertEquals("download_failed", TransferHttp.errorInfo(404, null, TransferHttp.DOWNLOAD_FAILED).code)
    assertEquals("unauthorized", TransferHttp.errorInfo(401, "not json", TransferHttp.DOWNLOAD_FAILED).code)
  }

  @Test
  fun jobIdsAreStablePositiveAndDistinct() {
    val a = TransferHttp.jobIdFor("0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01")
    assertEquals(a, TransferHttp.jobIdFor("0b6a4b0e-8f4a-4c55-9a43-5f5f0d6f6a01"))
    assertTrue(a > 0)
    assertTrue(a != TransferHttp.jobIdFor("7d7c3a2e-2b4f-4d0e-8f1e-2c9b8c1a2d33"))
  }

  @Test
  fun snapshotOnlyExposesUploadUrlOnceCompleted() {
    val running = record("a", TransferState.RUNNING)
    assertNull(running.snapshot()["result"])
    val done = running.copy(state = TransferState.COMPLETED, itemId = "item-1")
    @Suppress("UNCHECKED_CAST")
    val result = done.snapshot()["result"] as Map<String, Any?>
    assertEquals("item-1", result["itemId"])
    assertEquals("https://outpost.example.com/api/v1/uploads/abc", result["uploadUrl"])
  }

  @Test
  fun tusMetadataCarriesNameParentAndCollisionButNotTheStagingFileName() {
    assertEquals(
      mapOf("filename" to "clip.mov", "parent_id" to "folder-1", "collision" to "replace"),
      OutpostTusClient.metadataFor(record("a", TransferState.QUEUED))
    )
  }

  @Test
  fun uploadFailuresSurfaceConflictsButRetryOffsetMismatchesAndRecoverExpiredSessions() {
    val create = TransferHttp.UploadPhase.CREATE
    val patch = TransferHttp.UploadPhase.PATCH
    val resume = TransferHttp.UploadPhase.RESUME
    assertEquals(TransferHttp.UploadFailureAction.FAIL, TransferHttp.classifyUploadFailure(409, create))
    assertEquals(TransferHttp.UploadFailureAction.RETRY_LATER, TransferHttp.classifyUploadFailure(409, patch))
    assertEquals(TransferHttp.UploadFailureAction.REFRESH_TOKEN, TransferHttp.classifyUploadFailure(401, patch))
    assertEquals(TransferHttp.UploadFailureAction.SESSION_EXPIRED, TransferHttp.classifyUploadFailure(404, resume))
    assertEquals(TransferHttp.UploadFailureAction.SESSION_EXPIRED, TransferHttp.classifyUploadFailure(410, patch))
    assertEquals(TransferHttp.UploadFailureAction.FAIL, TransferHttp.classifyUploadFailure(404, create))
    assertEquals(TransferHttp.UploadFailureAction.FAIL, TransferHttp.classifyUploadFailure(412, create))
    assertEquals(TransferHttp.UploadFailureAction.RETRY_LATER, TransferHttp.classifyUploadFailure(-1, create))
    assertEquals(TransferHttp.UploadFailureAction.RETRY_LATER, TransferHttp.classifyUploadFailure(503, patch))
  }

  @Test
  fun uploadMetadataHeaderEncodesEachValue() {
    val header = TransferHttp.uploadMetadataHeader(linkedMapOf("filename" to "Ünïcode.mov", "collision" to "keep_both")) {
      java.util.Base64.getEncoder().encodeToString(it)
    }
    assertEquals("filename w5xuw69jb2RlLm1vdg==,collision a2VlcF9ib3Ro", header)
  }

  @Test
  fun partitionedProcessPathsKeepStagingDurableAndIsolatedPerProcess() {
    val appPaths = TransferPaths(tmp.root, TransferProcess.APP)
    val sharePaths = TransferPaths(tmp.root, TransferProcess.SHARE_EXTENSION)
    val fpPaths = TransferPaths(tmp.root, TransferProcess.FILE_PROVIDER)

    assertTrue(appPaths.recordsFile != sharePaths.recordsFile)
    assertTrue(sharePaths.recordsFile != fpPaths.recordsFile)
    assertTrue(appPaths.stagedUpload("t1") != sharePaths.stagedUpload("t1"))
    assertTrue(sharePaths.stagedUpload("t1") != fpPaths.stagedUpload("t1"))
    for (p in listOf(appPaths, sharePaths, fpPaths)) {
      assertFalse(p.stagedUpload("t1").path.contains("cache"))
      assertTrue(p.stagedUpload("t1").path.startsWith(tmp.root.path))
    }
    assertTrue(appPaths.handoffDir.path.startsWith(tmp.root.path))
    assertFalse(appPaths.handoffDir.path.contains("cache"))
  }

  @Test
  fun concurrentTwoProcessUploadsKeepPartitionedRecordStoresUncorruptedAndSurfaceInApp() {
    val appCoordinator = TransferPartitionCoordinator(TransferPaths(tmp.root, TransferProcess.APP))
    val shareCoordinator = TransferPartitionCoordinator(TransferPaths(tmp.root, TransferProcess.SHARE_EXTENSION))
    val fpCoordinator = TransferPartitionCoordinator(TransferPaths(tmp.root, TransferProcess.FILE_PROVIDER))

    val pool = java.util.concurrent.Executors.newFixedThreadPool(3)
    try {
      val futures = (0 until 25).flatMap { i ->
        listOf(
          pool.submit {
            appCoordinator.ownStore.put(
              record("app-$i", TransferState.RUNNING).copy(
                ownerProcess = TransferProcess.APP,
                fileName = "app-$i.bin",
                totalBytes = 100
              )
            )
          },
          pool.submit {
            shareCoordinator.ownStore.put(
              record("share-$i", TransferState.RUNNING).copy(
                ownerProcess = TransferProcess.SHARE_EXTENSION,
                fileName = "photo-$i.jpg",
                parentId = "fld_photos",
                totalBytes = 1024 // Small file uses tus in background (ADR-0013)
              )
            )
          },
          pool.submit {
            fpCoordinator.ownStore.put(
              record("fp-$i", TransferState.COMPLETED).copy(
                ownerProcess = TransferProcess.FILE_PROVIDER,
                fileName = "empty-$i.txt",
                totalBytes = 0 // 0-byte background tus upload
              )
            )
          }
        )
      }
      futures.forEach { it.get() }
    } finally {
      pool.shutdownNow()
    }

    val merged = appCoordinator.allRecords()
    assertEquals(75, merged.size)
    val shareSample = merged.first { it.transferId == "share-0" }
    assertEquals(TransferProcess.SHARE_EXTENSION, shareSample.ownerProcess)
    val snapshot = shareSample.snapshot()
    assertEquals("share-extension", snapshot["ownerProcess"])
    assertEquals("photo-0.jpg", snapshot["fileName"])
    assertEquals("fld_photos", snapshot["parentId"])
    assertEquals("https://outpost.example.com", snapshot["instanceUrl"])
  }

  @Test
  fun signOutMidExtensionUploadCancelsAndCleansUpAllPartitionsAndFlagsAbort() {
    val appPaths = TransferPaths(tmp.root, TransferProcess.APP)
    val sharePaths = TransferPaths(tmp.root, TransferProcess.SHARE_EXTENSION)
    val appCoordinator = TransferPartitionCoordinator(appPaths)
    val shareCoordinator = TransferPartitionCoordinator(sharePaths)

    val initialEpoch = shareCoordinator.currentSignOutEpoch()
    val stagedShare = sharePaths.stagedUpload("ext-upl-1")
    stagedShare.parentFile!!.mkdirs()
    stagedShare.writeText("secret-shared-bytes")

    val shareRec = record("ext-upl-1", TransferState.RUNNING).copy(
      ownerProcess = TransferProcess.SHARE_EXTENSION,
      signOutEpoch = initialEpoch,
      stagedPath = stagedShare.absolutePath,
      uploadUrl = "https://outpost.example.com/api/v1/uploads/ext-1"
    )
    shareCoordinator.ownStore.put(shareRec)

    val appRec = record("app-upl-1", TransferState.RUNNING).copy(
      ownerProcess = TransferProcess.APP,
      signOutEpoch = initialEpoch,
      uploadUrl = "https://outpost.example.com/api/v1/uploads/app-1"
    )
    appCoordinator.ownStore.put(appRec)

    assertFalse(shareCoordinator.isCancelledBySignOut(shareRec))

    val summary = appCoordinator.cancelAllPartitions()
    assertEquals(listOf("app-upl-1", "ext-upl-1"), summary.cancelledTransferIds)
    assertEquals(
      listOf(
        "https://outpost.example.com/api/v1/uploads/app-1",
        "https://outpost.example.com/api/v1/uploads/ext-1"
      ),
      summary.remoteUploadsToDelete.map { it.url }.sorted()
    )
    assertFalse(stagedShare.exists())
    assertTrue(appCoordinator.allRecords().isEmpty())
    assertTrue(shareCoordinator.isCancelledBySignOut(shareRec))
    assertTrue(shareCoordinator.currentSignOutEpoch() > initialEpoch)
  }
}

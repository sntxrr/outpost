package com.tumbleweedlabs.outpost.share

import com.tumbleweedlabs.outpost.authstore.AuthCredentialRecord
import com.tumbleweedlabs.outpost.authstore.AuthHttpClient
import com.tumbleweedlabs.outpost.authstore.AuthHttpResponse
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.CredentialStorage
import com.tumbleweedlabs.outpost.authstore.FileInstallMarkerStorage
import com.tumbleweedlabs.outpost.authstore.FileSharedMetadataStorage
import com.tumbleweedlabs.outpost.authstore.FileSignInMarkerStorage
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.SharedAppLockMetadata
import com.tumbleweedlabs.outpost.authstore.SharedCapabilitiesMetadata
import com.tumbleweedlabs.outpost.authstore.SharedDriveFolderEntry
import com.tumbleweedlabs.outpost.authstore.SharedDriveFolderSnapshot
import com.tumbleweedlabs.outpost.tus.TransferProcess
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicInteger
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.io.InputStream
import java.nio.file.Files
import java.util.UUID

class OutpostShareCoreTest {
  private lateinit var tempDir: File

  @Before
  fun setUp() {
    tempDir = Files.createTempDirectory("outpost-share-android-test-").toFile()
  }

  @After
  fun tearDown() {
    tempDir.deleteRecursively()
  }

  private fun makeAuthStore(
    signedIn: Boolean = true,
    instanceUrl: String = "https://outpost.example.com",
    userId: String? = "usr_alice",
    capabilities: List<String> = listOf("scratchpad_append"),
    appLockEnabled: Boolean = false,
    driveFolders: List<SharedDriveFolderEntry> = emptyList(),
    lastUsedFolderId: String? = null,
    driveSnapshotInstanceUrl: String? = null,
    driveSnapshotUserId: String? = null,
    httpClient: AuthHttpClient = StubAuthHttpClient(),
    clock: () -> Long = { OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:15:00.000Z")!! }
  ): Pair<OutpostAuthStoreCore, File> {
    val storeRoot = File(tempDir, "store-${UUID.randomUUID()}")
    val authDir = File(storeRoot, "outpost-auth")
    val metaDir = File(storeRoot, FileSharedMetadataStorage.DIRECTORY_NAME)
    val handoffDir = File(storeRoot, FileSharedMetadataStorage.SHARE_HANDOFF_DIRECTORY_NAME)
    val store = OutpostAuthStoreCore(
      credentialStorage = InMemoryCredentialStorage(),
      signInMarkerStorage = FileSignInMarkerStorage(authDir),
      installMarkerStorage = FileInstallMarkerStorage(authDir),
      sharedMetadataStorage = FileSharedMetadataStorage(
        storageDir = metaDir,
        shareHandoffDir = handoffDir
      ),
      httpClient = httpClient,
      clock = clock
    )

    if (signedIn) {
      store.saveCredentials(
        AuthCredentialRecord(
          instanceUrl = instanceUrl,
          clientId = "outpost-mobile",
          familyId = "oaf_test",
          refreshToken = "rt_valid",
          accessToken = "at_valid",
          accessExpiresAt = "2026-12-22T12:00:00.000Z"
        ),
        userId = userId
      )
      if (capabilities.isNotEmpty()) {
        store.setSharedCapabilities(
          SharedCapabilitiesMetadata(
            instanceUrl = instanceUrl,
            capabilities = capabilities,
            serverVersion = "1.0.5",
            updatedAt = "2026-12-22T09:00:00.000Z"
          )
        )
      }
      store.setSharedAppLock(SharedAppLockMetadata(appLockEnabled = appLockEnabled))
      if (driveFolders.isNotEmpty() || lastUsedFolderId != null) {
        store.setSharedDriveFolderSnapshot(
          SharedDriveFolderSnapshot(
            instanceUrl = driveSnapshotInstanceUrl ?: instanceUrl,
            userId = driveSnapshotUserId ?: userId,
            folders = driveFolders,
            lastUsedFolderId = lastUsedFolderId,
            updatedAt = "2026-12-22T09:00:00.000Z"
          )
        )
      }
    }

    return store to handoffDir
  }

  // MARK: - Slice 1: Signed-out guard, destination routing, and Intent parsing

  @Test
  fun signedOutGuardShowsSignInPromptAndOpenOutpostUri() {
    val (authStore, handoffDir) = makeAuthStore(signedIn = false)
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      oauthScheme = "com.tumbleweedlabs.outpost"
    )
    val input = ShareInput(urls = listOf("https://example.com/article"))
    val state = coordinator.prepareSession(input)

    assertTrue("Expected SignedOut state, got $state", state is ShareSessionState.SignedOut)
    val prompt = (state as ShareSessionState.SignedOut).prompt
    assertEquals("Sign in to Outpost first", prompt.message)
    assertEquals("Open Outpost", prompt.actionTitle)
    assertEquals("com.tumbleweedlabs.outpost://", prompt.openAppUri)
    assertFalse(handoffDir.exists())
  }

  @Test
  fun promotesOpenInOutpostForSignedInInstanceWorkspaceUrlAndSkipsExcludedPaths() {
    val (authStore, handoffDir) = makeAuthStore()
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      oauthScheme = "com.tumbleweedlabs.outpost"
    )

    val workspaceState = coordinator.prepareSession(
      ShareInput(urls = listOf("https://outpost.example.com/tasks/tsk_42?view=board"))
    )
    val session = (workspaceState as ShareSessionState.Ready).session
    assertEquals(ShareHandoffKind.OPEN_WORKSPACE_URL, session.destinations.first().kind)
    assertEquals("Open in Outpost", session.destinations.first().title)
    assertEquals(
      listOf(
        ShareHandoffKind.OPEN_WORKSPACE_URL,
        ShareHandoffKind.SCRATCHPAD_APPEND,
        ShareHandoffKind.NEW_NOTE,
        ShareHandoffKind.QUICK_TASK,
        ShareHandoffKind.MAIL_COMPOSE
      ),
      session.destinations.map { it.kind }
    )

    for (excludedPath in listOf("/s/abc123", "/login", "/setup", "/oauth/callback", "/api/v1/notes")) {
      val excludedState = coordinator.prepareSession(
        ShareInput(urls = listOf("https://outpost.example.com$excludedPath"))
      )
      val excludedSession = (excludedState as ShareSessionState.Ready).session
      assertFalse(
        "Expected $excludedPath not to be promoted",
        excludedSession.destinations.any { it.kind == ShareHandoffKind.OPEN_WORKSPACE_URL }
      )
    }

    val otherOrigin = (coordinator.prepareSession(
      ShareInput(urls = listOf("https://other.example.com/tasks/tsk_42"))
    ) as ShareSessionState.Ready).session
    assertFalse(otherOrigin.destinations.any { it.kind == ShareHandoffKind.OPEN_WORKSPACE_URL })
  }

  @Test
  fun promotesWebcalSubscribeAndIcsVcfImportsAndFileDestinations() {
    val (authStore, handoffDir) = makeAuthStore()
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir
    )

    val webcalSession = (coordinator.prepareSession(
      ShareInput(urls = listOf("webcals://cal.example.org/team.ics"))
    ) as ShareSessionState.Ready).session
    assertEquals(ShareHandoffKind.WEBCAL_SUBSCRIBE, webcalSession.destinations.first().kind)
    assertEquals("Subscribe to Calendar", webcalSession.destinations.first().title)

    val icsSession = (coordinator.prepareSession(
      ShareInput(
        files = listOf(
          ShareInputFile(uri = "content://provider/1", fileName = "meeting.ics", mimeType = "text/calendar")
        )
      )
    ) as ShareSessionState.Ready).session
    assertEquals(
      listOf(ShareHandoffKind.IMPORT_ICS, ShareHandoffKind.DRIVE_UPLOAD, ShareHandoffKind.MAIL_COMPOSE),
      icsSession.destinations.map { it.kind }
    )

    val vcfSession = (coordinator.prepareSession(
      ShareInput(
        files = listOf(
          ShareInputFile(uri = "content://provider/2", fileName = "alice.vcf", mimeType = "text/x-vcard")
        )
      )
    ) as ShareSessionState.Ready).session
    assertEquals(
      listOf(ShareHandoffKind.IMPORT_VCF, ShareHandoffKind.DRIVE_UPLOAD, ShareHandoffKind.MAIL_COMPOSE),
      vcfSession.destinations.map { it.kind }
    )

    val photoSession = (coordinator.prepareSession(
      ShareInput(
        files = listOf(
          ShareInputFile(
            uri = "content://provider/3",
            fileName = "photo.jpg",
            mimeType = "image/jpeg",
            isImage = true
          )
        )
      )
    ) as ShareSessionState.Ready).session
    assertEquals(
      listOf(ShareHandoffKind.DRIVE_UPLOAD, ShareHandoffKind.MAIL_COMPOSE),
      photoSession.destinations.map { it.kind }
    )
    assertEquals("Attach in Mail", photoSession.destinations.last().title)
  }

  @Test
  fun intentParserExtractsActionSendAndActionSendMultipleInputs() {
    val contentSource = InMemoryShareContentSource(
      mapOf(
        "content://media/photo1" to InMemoryShareContentSource.Entry(
          bytes = "img1".toByteArray(),
          displayName = "vacation.jpg",
          mimeType = "image/jpeg"
        ),
        "content://media/video1" to InMemoryShareContentSource.Entry(
          bytes = "vid1".toByteArray(),
          displayName = "clip.mp4",
          mimeType = "video/mp4"
        ),
        "content://docs/invite" to InMemoryShareContentSource.Entry(
          bytes = "BEGIN:VCALENDAR\nEND:VCALENDAR".toByteArray(),
          displayName = "invite.ics",
          mimeType = "text/calendar"
        )
      )
    )

    // ACTION_SEND with plain text containing a URL
    val textInput = ShareIntentParser.parse(
      ShareIntentData(
        action = ShareIntentParser.ACTION_SEND,
        mimeType = "text/plain",
        subject = "Check this out",
        text = "Read https://outpost.example.com/notes/n_1 when free"
      ),
      contentSource = contentSource
    )
    assertEquals("Check this out", textInput.subject)
    assertEquals(listOf("https://outpost.example.com/notes/n_1"), textInput.urls)
    assertEquals("Read https://outpost.example.com/notes/n_1 when free", textInput.plainText)

    // ACTION_SEND with standalone webcal URL
    val webcalInput = ShareIntentParser.parse(
      ShareIntentData(
        action = ShareIntentParser.ACTION_SEND,
        mimeType = "text/plain",
        text = "webcal://cal.example.org/holidays.ics"
      ),
      contentSource = contentSource
    )
    assertEquals(listOf("webcal://cal.example.org/holidays.ics"), webcalInput.urls)
    assertNull(webcalInput.plainText)

    // ACTION_SEND_MULTIPLE with photo + video + .ics
    val multiInput = ShareIntentParser.parse(
      ShareIntentData(
        action = ShareIntentParser.ACTION_SEND_MULTIPLE,
        mimeType = "*/*",
        streamUris = listOf("content://media/photo1", "content://media/video1", "content://docs/invite")
      ),
      contentSource = contentSource
    )
    assertEquals(3, multiInput.files.size)
    assertTrue(multiInput.files[0].isImage)
    assertEquals("vacation.jpg", multiInput.files[0].fileName)
    assertTrue(multiInput.files[1].isVideo)
    assertEquals("clip.mp4", multiInput.files[1].fileName)
    assertTrue(multiInput.files[2].isIcsFile)
    assertNotNull(multiInput.primaryIcsFile)
  }

  // MARK: - Slice 2: App Lock Share Sheet privacy & Drive folder picker

  @Test
  fun driveFolderPickerDefaultsToLastUsedFolderWhenAppLockDisabledAndIgnoresCrossAccountSnapshots() {
    val folders = listOf(
      SharedDriveFolderEntry(id = "fld_work", name = "Work", parentId = null, path = "/Work"),
      SharedDriveFolderEntry(id = "fld_receipts", name = "Receipts", parentId = "fld_work", path = "/Work/Receipts")
    )
    val (authStore, handoffDir) = makeAuthStore(
      appLockEnabled = false,
      driveFolders = folders,
      lastUsedFolderId = "fld_receipts"
    )
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir
    )
    val session = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://doc/1", fileName = "invoice.pdf")))
    ) as ShareSessionState.Ready).session

    val state = session.driveFolderPicker.state
    assertFalse(state.appLockEnabled)
    assertFalse(state.requiresUnlockToBrowseFolders)
    assertEquals(folders, state.visibleFolders)
    assertEquals("fld_receipts", state.selectedFolderId)
    assertEquals("/Work/Receipts", state.selectedFolderDisplayName)

    // Cross-account snapshot (different userId) must be ignored completely.
    val (crossStore, crossHandoffDir) = makeAuthStore(
      userId = "usr_alice",
      appLockEnabled = false,
      driveFolders = folders,
      lastUsedFolderId = "fld_receipts",
      driveSnapshotUserId = "usr_bob"
    )
    val crossCoordinator = ShareActivityCoordinator(
      authStore = crossStore,
      handoffRootDir = crossHandoffDir
    )
    val crossSession = (crossCoordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://doc/1", fileName = "invoice.pdf")))
    ) as ShareSessionState.Ready).session
    assertEquals(emptyList<SharedDriveFolderEntry>(), crossSession.driveFolderPicker.state.visibleFolders)
    assertNull(crossSession.driveFolderPicker.state.selectedFolderId)
  }

  @Test
  fun appLockHidesDriveFolderNamesUntilBiometricUnlockAndOffersSafeRootDefault() {
    val folders = listOf(
      SharedDriveFolderEntry(id = "fld_taxes", name = "2026 Taxes", parentId = null, path = "/2026 Taxes"),
      SharedDriveFolderEntry(id = "fld_medical", name = "Medical Records", parentId = null, path = "/Medical Records")
    )
    val (authStore, handoffDir) = makeAuthStore(
      appLockEnabled = true,
      driveFolders = folders,
      lastUsedFolderId = "fld_taxes"
    )
    val authenticator = StubBiometricAuthenticator(shouldSucceed = false)
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      biometricAuthenticator = authenticator
    )
    val session = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://doc/2", fileName = "scan.pdf")))
    ) as ShareSessionState.Ready).session

    // Before unlock: zero folder names exposed, safe root default offered.
    val locked = session.driveFolderPicker.state
    assertTrue(locked.appLockEnabled)
    assertTrue(locked.requiresUnlockToBrowseFolders)
    assertEquals(emptyList<SharedDriveFolderEntry>(), locked.visibleFolders)
    assertNull(locked.selectedFolderId)
    assertEquals("Save to Drive (root)", locked.primaryActionTitle)
    assertEquals("Drive (root)", locked.selectedFolderDisplayName)

    // Attempting to select a folder while locked is ignored.
    session.driveFolderPicker.selectFolder("fld_medical")
    assertNull(session.driveFolderPicker.state.selectedFolderId)

    // Denied biometric attempt keeps folders hidden.
    var deniedResult: Boolean? = null
    session.driveFolderPicker.unlock { deniedResult = it }
    assertEquals(false, deniedResult)
    assertEquals(1, authenticator.attemptCount)
    assertTrue(session.driveFolderPicker.state.requiresUnlockToBrowseFolders)
    assertEquals(emptyList<SharedDriveFolderEntry>(), session.driveFolderPicker.state.visibleFolders)

    // Successful biometric/device-credential unlock reveals folders and restores lastUsedFolderId.
    authenticator.shouldSucceed = true
    var okResult: Boolean? = null
    session.driveFolderPicker.unlock { okResult = it }
    assertEquals(true, okResult)
    assertEquals(2, authenticator.attemptCount)

    val unlocked = session.driveFolderPicker.state
    assertFalse(unlocked.requiresUnlockToBrowseFolders)
    assertEquals(folders, unlocked.visibleFolders)
    assertEquals("fld_taxes", unlocked.selectedFolderId)
    assertEquals("Upload to Drive", unlocked.primaryActionTitle)

    // Selecting another folder now works.
    session.driveFolderPicker.selectFolder("fld_medical")
    assertEquals("fld_medical", session.driveFolderPicker.state.selectedFolderId)
  }

  // MARK: - Slice 3: Durable staging, Drive tus upload, & interactive hand-offs

  @Test
  fun uploadToDriveStagesStartsBackgroundTusWithKeepBothAndDismissesImmediately() {
    val folders = listOf(
      SharedDriveFolderEntry(id = "fld_receipts", name = "Receipts", parentId = null, path = "/Receipts")
    )
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:15:00.000Z")!!
    val (authStore, handoffDir) = makeAuthStore(
      appLockEnabled = false,
      driveFolders = folders,
      lastUsedFolderId = "fld_receipts",
      clock = { fixedNow }
    )
    val contentSource = InMemoryShareContentSource(
      mapOf(
        "content://photos/1" to InMemoryShareContentSource.Entry("first-image".toByteArray(), "receipt.jpg", "image/jpeg"),
        "content://photos/2" to InMemoryShareContentSource.Entry("second-image-bytes".toByteArray(), "receipt.jpg", "image/jpeg")
      )
    )
    val uploader = RecordingDriveUploader(succeed = true)
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      oauthScheme = "com.tumbleweedlabs.outpost",
      contentSource = contentSource,
      driveUploader = uploader,
      clock = { fixedNow }
    )

    val session = (coordinator.prepareSession(
      ShareInput(
        files = listOf(
          ShareInputFile(uri = "content://photos/1", fileName = "../receipt.jpg", mimeType = "image/jpeg", isImage = true),
          ShareInputFile(uri = "content://photos/2", fileName = "receipt.jpg", mimeType = "image/jpeg", isImage = true)
        )
      )
    ) as ShareSessionState.Ready).session

    val outcome = coordinator.uploadToDrive(session)
    assertTrue("Expected DismissImmediately, got $outcome", outcome is ShareActionOutcome.DismissImmediately)
    assertTrue((outcome as ShareActionOutcome.DismissImmediately).message.isNotEmpty())

    assertEquals(2, uploader.requests.size)
    assertEquals("keep_both", uploader.requests[0].collision)
    assertEquals(TransferProcess.SHARE_EXTENSION, uploader.requests[0].ownerProcess)
    assertEquals("fld_receipts", uploader.requests[0].parentId)
    assertEquals("receipt.jpg", uploader.requests[0].fileName)
    assertEquals(11L, uploader.requests[0].byteSize)
    assertTrue(uploader.requests[0].sourceFile.absolutePath.startsWith(handoffDir.absolutePath))
    assertEquals("receipt-2.jpg", uploader.requests[1].fileName)
    assertEquals(18L, uploader.requests[1].byteSize)

    val capturesDir = File(handoffDir, "captures")
    val captureFiles = capturesDir.listFiles()?.toList().orEmpty()
    assertEquals(1, captureFiles.size)
    assertTrue(captureFiles[0].name.endsWith(".json"))

    val json = JSONObject(captureFiles[0].readText(Charsets.UTF_8))
    assertEquals(1, json.getInt("schemaVersion"))
    assertEquals("https://outpost.example.com", json.getString("instanceUrl"))
    assertEquals("usr_alice", json.getString("userId"))
    assertEquals("2026-12-22T09:15:00.000Z", json.getString("createdAt"))
    assertEquals("android", json.getString("sourcePlatform"))
    assertEquals("drive_upload", json.getString("kind"))
    assertTrue(json.getString("captureId").startsWith("cap_"))

    val payload = json.getJSONObject("payload")
    assertEquals("fld_receipts", payload.getString("parentId"))
    assertEquals(0, payload.getJSONArray("files").length())
    assertEquals(2, payload.getJSONArray("nativeTransferIds").length())
  }

  @Test
  fun uploadToDrivePersistsLastUsedFolderIdForFolderAndRootWhilePreservingSnapshot() {
    val folders = listOf(
      SharedDriveFolderEntry(id = "fld_work", name = "Work", parentId = null, path = "/Work"),
      SharedDriveFolderEntry(id = "fld_receipts", name = "Receipts", parentId = "fld_work", path = "/Work/Receipts")
    )
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:16:00.000Z")!!
    val (authStore, handoffDir) = makeAuthStore(
      appLockEnabled = false,
      driveFolders = folders,
      lastUsedFolderId = "fld_work",
      clock = { fixedNow }
    )
    val contentSource = InMemoryShareContentSource(
      mapOf(
        "content://docs/1" to InMemoryShareContentSource.Entry("pdf".toByteArray(), "doc.pdf", "application/pdf")
      )
    )
    val uploader = RecordingDriveUploader(succeed = true)
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      contentSource = contentSource,
      driveUploader = uploader,
      clock = { fixedNow }
    )

    // 1. Select a different folder and upload -> persists new lastUsedFolderId & preserves folders.
    val session1 = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://docs/1", fileName = "doc.pdf", mimeType = "application/pdf")))
    ) as ShareSessionState.Ready).session
    session1.driveFolderPicker.selectFolder("fld_receipts")
    coordinator.uploadToDrive(session1)

    val snapAfterFolder = authStore.getSharedDriveFolderSnapshot()
    assertNotNull(snapAfterFolder)
    assertEquals("https://outpost.example.com", snapAfterFolder!!.instanceUrl)
    assertEquals("usr_alice", snapAfterFolder.userId)
    assertEquals(folders, snapAfterFolder.folders)
    assertEquals("fld_receipts", snapAfterFolder.lastUsedFolderId)

    // 2. Next share session picks Drive (root) -> clears lastUsedFolderId to null while preserving folders.
    val session2 = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://docs/1", fileName = "doc.pdf", mimeType = "application/pdf")))
    ) as ShareSessionState.Ready).session
    assertEquals("fld_receipts", session2.driveFolderPicker.state.selectedFolderId)
    session2.driveFolderPicker.selectFolder(null)
    coordinator.uploadToDrive(session2)

    val snapAfterRoot = authStore.getSharedDriveFolderSnapshot()
    assertNotNull(snapAfterRoot)
    assertEquals("https://outpost.example.com", snapAfterRoot!!.instanceUrl)
    assertEquals("usr_alice", snapAfterRoot.userId)
    assertEquals(folders, snapAfterRoot.folders)
    assertNull(snapAfterRoot.lastUsedFolderId)
  }

  @Test
  fun uploadToDriveFallsBackToStagedHandoffFilesWhenNativeTusStartFails() {
    val (authStore, handoffDir) = makeAuthStore(appLockEnabled = true)
    val contentSource = InMemoryShareContentSource(
      mapOf(
        "content://docs/notes" to InMemoryShareContentSource.Entry("pdf-payload".toByteArray(), "notes.pdf", "application/pdf")
      )
    )
    val uploader = RecordingDriveUploader(succeed = false)
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      contentSource = contentSource,
      driveUploader = uploader
    )

    val session = (coordinator.prepareSession(
      ShareInput(
        files = listOf(ShareInputFile(uri = "content://docs/notes", fileName = "notes.pdf", mimeType = "application/pdf"))
      )
    ) as ShareSessionState.Ready).session

    // App Lock is enabled and locked -> safe root upload (parentId == null).
    val outcome = coordinator.uploadToDrive(session)
    assertTrue(outcome is ShareActionOutcome.DismissImmediately)

    val captureFile = File(handoffDir, "captures").listFiles()!!.first()
    val json = JSONObject(captureFile.readText(Charsets.UTF_8))
    assertEquals("android", json.getString("sourcePlatform"))
    val payload = json.getJSONObject("payload")
    assertFalse(payload.has("parentId"))
    assertFalse(payload.has("nativeTransferIds"))
    val files = payload.getJSONArray("files")
    assertEquals(1, files.length())
    val relPath = files.getJSONObject(0).getString("relativePath")
    assertTrue(relPath.startsWith("files/cap_"))
    val stagedFile = File(handoffDir, relPath)
    assertTrue(stagedFile.isFile)
    assertEquals("pdf-payload", stagedFile.readText(Charsets.UTF_8))
  }

  @Test
  fun interactiveHandoffsEmitContractJsonAndWakeMainApp() {
    val (authStore, handoffDir) = makeAuthStore()
    val contentSource = InMemoryShareContentSource(
      mapOf(
        "content://photos/pic" to InMemoryShareContentSource.Entry("png-data".toByteArray(), "pic.png", "image/png"),
        "content://cal/invite" to InMemoryShareContentSource.Entry("BEGIN:VCALENDAR\nEND:VCALENDAR\n".toByteArray(), "invite.ics", "text/calendar"),
        "content://contacts/vcf" to InMemoryShareContentSource.Entry("BEGIN:VCARD\nEND:VCARD\n".toByteArray(), "contact.vcf", "text/vcard")
      )
    )
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      oauthScheme = "com.tumbleweedlabs.outpost.dev",
      contentSource = contentSource
    )

    // 1. Attach in Mail
    val mailSession = (coordinator.prepareSession(
      ShareInput(
        files = listOf(ShareInputFile(uri = "content://photos/pic", fileName = "pic.png", mimeType = "image/png", isImage = true)),
        plainText = "See attached",
        subject = "Photo"
      )
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.OpenMainApp("com.tumbleweedlabs.outpost.dev://share"),
      coordinator.handoffToMailCompose(mailSession)
    )

    // 2. Promoted Open in Outpost
    val urlSession = (coordinator.prepareSession(
      ShareInput(urls = listOf("https://outpost.example.com/mail/threads/thr_9"))
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.OpenMainApp("com.tumbleweedlabs.outpost.dev://share"),
      coordinator.handoffOpenWorkspaceUrl(urlSession)
    )

    // 3. webcal:// Subscribe to Calendar
    val webcalSession = (coordinator.prepareSession(
      ShareInput(urls = listOf("webcal://cal.example.org/holidays.ics"), subject = "Holidays")
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.OpenMainApp("com.tumbleweedlabs.outpost.dev://share"),
      coordinator.handoffWebcalSubscribe(webcalSession)
    )

    // 4. .ics import & .vcf import
    val icsSession = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://cal/invite", fileName = "invite.ics", mimeType = "text/calendar")))
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.OpenMainApp("com.tumbleweedlabs.outpost.dev://share"),
      coordinator.handoffImportIcs(icsSession)
    )

    val vcfSession = (coordinator.prepareSession(
      ShareInput(files = listOf(ShareInputFile(uri = "content://contacts/vcf", fileName = "contact.vcf", mimeType = "text/vcard")))
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.OpenMainApp("com.tumbleweedlabs.outpost.dev://share"),
      coordinator.handoffImportVcf(vcfSession)
    )

    val captureFiles = File(handoffDir, "captures").listFiles()?.toList().orEmpty()
    assertEquals(5, captureFiles.size)
    assertTrue(captureFiles.all { it.name.endsWith(".json") })
    val parsedByKind = captureFiles.associate { file ->
      val obj = JSONObject(file.readText(Charsets.UTF_8))
      assertEquals(1, obj.getInt("schemaVersion"))
      assertEquals("android", obj.getString("sourcePlatform"))
      obj.getString("kind") to obj.getJSONObject("payload")
    }
    assertEquals(
      setOf("mail_compose", "open_workspace_url", "webcal_subscribe", "import_ics", "import_vcf"),
      parsedByKind.keys
    )
    assertEquals("Photo", parsedByKind.getValue("mail_compose").getString("subject"))
    assertEquals("See attached", parsedByKind.getValue("mail_compose").getString("body"))
    assertEquals(1, parsedByKind.getValue("mail_compose").getJSONArray("files").length())
    assertEquals("/mail/threads/thr_9", parsedByKind.getValue("open_workspace_url").getString("path"))
    assertEquals("Holidays", parsedByKind.getValue("webcal_subscribe").getString("initialName"))
    assertTrue(
      File(handoffDir, parsedByKind.getValue("import_ics").getJSONObject("file").getString("relativePath")).isFile
    )
    assertTrue(
      File(handoffDir, parsedByKind.getValue("import_vcf").getJSONObject("file").getString("relativePath")).isFile
    )
  }

  // MARK: - Slice 4: Inline Scratchpad, New Note, Quick-add Task (online + 401 refresh + offline fallback)

  @Test
  fun appendToScratchpadOnlineAndOfflineFallbackPreservingIdempotencyKeyAndMissingCapability() = runTest {
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:20:00.000Z")!!

    // 1. Online with scratchpad_append capability -> POST /api/v1/notes/scratchpad/append, no capture written.
    val httpClient = StubShareHttpClient(
      mutableListOf(Result.success(ShareHttpResponse(200, """{"ok":true}""".toByteArray())))
    )
    val (authStore, handoffDir) = makeAuthStore(capabilities = listOf("scratchpad_append"), clock = { fixedNow })
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      httpClient = httpClient,
      clock = { fixedNow }
    )
    val session = (coordinator.prepareSession(
      ShareInput(
        urls = listOf("https://example.com/guide"),
        plainText = "Great guide"
      )
    ) as ShareSessionState.Ready).session

    val onlineOutcome = coordinator.appendToScratchpad(session, "Great guide\nhttps://example.com/guide")
    assertEquals(ShareActionOutcome.CompletedOnline("Appended to Scratchpad"), onlineOutcome)
    assertEquals(1, httpClient.requests.size)
    val req = httpClient.requests[0]
    assertEquals("POST", req.method)
    assertEquals("https://outpost.example.com/api/v1/notes/scratchpad/append", req.url)
    assertEquals("Bearer at_valid", req.headers["Authorization"])
    assertEquals("1", req.headers["X-Outpost-Mobile-Protocol"])
    assertNotNull(req.headers["Idempotency-Key"])
    val bodyObj = JSONObject(String(req.body!!, Charsets.UTF_8))
    assertEquals("Great guide\nhttps://example.com/guide", bodyObj.getString("text"))
    assertFalse(handoffDir.exists())

    // 2. Network error during online append -> falls back to durable offline capture preserving exact Idempotency-Key.
    val failingClient = StubShareHttpClient(
      mutableListOf(Result.failure(java.io.IOException("Offline")))
    )
    val offlineCoordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      httpClient = failingClient,
      clock = { fixedNow }
    )
    val fallbackOutcome = offlineCoordinator.appendToScratchpad(session, "Offline snippet")
    assertEquals(
      ShareActionOutcome.SavedOffline("Saved offline — will sync when online"),
      fallbackOutcome
    )
    assertEquals(1, failingClient.requests.size)
    val attemptedKey = failingClient.requests[0].headers["Idempotency-Key"]!!

    val captureFile = File(handoffDir, "captures").listFiles()!!.first()
    val captureJson = JSONObject(captureFile.readText(Charsets.UTF_8))
    assertEquals("scratchpad_append", captureJson.getString("kind"))
    assertEquals("android", captureJson.getString("sourcePlatform"))
    assertEquals(attemptedKey, captureJson.getString("idempotencyKey"))
    assertEquals("Offline snippet", captureJson.getJSONObject("payload").getString("text"))
    assertEquals("https://example.com/guide", captureJson.getJSONObject("payload").getString("sourceUrl"))

    // 3. Missing scratchpad_append capability -> skips HTTP completely and writes offline capture.
    val (legacyStore, legacyHandoffDir) = makeAuthStore(capabilities = emptyList(), clock = { fixedNow })
    val untouchedHttp = StubShareHttpClient(mutableListOf())
    val legacyCoordinator = ShareActivityCoordinator(
      authStore = legacyStore,
      handoffRootDir = legacyHandoffDir,
      httpClient = untouchedHttp,
      clock = { fixedNow }
    )
    val legacySession = (legacyCoordinator.prepareSession(
      ShareInput(plainText = "Older server snippet")
    ) as ShareSessionState.Ready).session
    assertEquals(
      ShareActionOutcome.SavedOffline("Saved offline — will sync when online"),
      legacyCoordinator.appendToScratchpad(legacySession, "Older server snippet")
    )
    assertEquals(0, untouchedHttp.requests.size)
  }

  @Test
  fun newNoteAndQuickAddTaskOnlineAndOfflineFallback() = runTest {
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:25:00.000Z")!!
    val httpClient = StubShareHttpClient(
      mutableListOf(
        Result.success(ShareHttpResponse(201, """{"id":"itm_1"}""".toByteArray())),
        Result.success(ShareHttpResponse(201, """{"id":"tsk_1"}""".toByteArray())),
        Result.success(ShareHttpResponse(503, ByteArray(0))),
        Result.failure(java.net.SocketTimeoutException("Timed out"))
      )
    )
    val (authStore, handoffDir) = makeAuthStore(clock = { fixedNow })
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      httpClient = httpClient,
      clock = { fixedNow }
    )
    val session = (coordinator.prepareSession(
      ShareInput(plainText = "Call dentist tomorrow")
    ) as ShareSessionState.Ready).session

    // 1. Online New Note
    assertEquals(
      ShareActionOutcome.CompletedOnline("Saved to Notes"),
      coordinator.createNewNote(session, title = "Dentist Reminder", content = "Call dentist tomorrow")
    )
    assertEquals("https://outpost.example.com/api/v1/notes", httpClient.requests[0].url)
    val noteBody = JSONObject(String(httpClient.requests[0].body!!, Charsets.UTF_8))
    assertEquals("Dentist Reminder.md", noteBody.getString("name"))
    assertEquals("Call dentist tomorrow", noteBody.getString("content"))
    assertTrue(noteBody.getBoolean("auto_number"))

    // 2. Online Quick-add Task (Inbox Stage -> omits column_id)
    assertEquals(
      ShareActionOutcome.CompletedOnline("Added to Tasks"),
      coordinator.createQuickTask(session, title = "Call dentist tomorrow", description = "Ask for morning slot")
    )
    assertEquals("https://outpost.example.com/api/v1/tasks", httpClient.requests[1].url)
    assertNotNull(httpClient.requests[1].headers["Idempotency-Key"])
    val taskBody = JSONObject(String(httpClient.requests[1].body!!, Charsets.UTF_8))
    assertEquals("Call dentist tomorrow", taskBody.getString("title"))
    assertEquals("Ask for morning slot", taskBody.getString("description"))
    assertFalse(taskBody.has("column_id"))

    // 3. Offline fallback for New Note (503) & Quick-add Task (timeout)
    assertEquals(
      ShareActionOutcome.SavedOffline("Saved offline — will sync when online"),
      coordinator.createNewNote(session, title = "Draft", content = "Offline note")
    )
    assertEquals(
      ShareActionOutcome.SavedOffline("Saved offline — will sync when online"),
      coordinator.createQuickTask(session, title = "Offline task", description = null)
    )

    val parsed = File(handoffDir, "captures").listFiles()!!.map {
      JSONObject(it.readText(Charsets.UTF_8))
    }
    assertEquals(2, parsed.size)
    val noteCap = parsed.first { it.getString("kind") == "new_note" }
    assertEquals("Draft", noteCap.getJSONObject("payload").getString("title"))
    assertEquals("Offline note", noteCap.getJSONObject("payload").getString("content"))

    val taskCap = parsed.first { it.getString("kind") == "quick_task" }
    assertEquals("Offline task", taskCap.getJSONObject("payload").getString("title"))
    assertFalse(taskCap.getJSONObject("payload").has("columnId"))
  }

  @Test
  fun unauthorizedOnlineActionRefreshesTokenOnceWithMutexAndRetriesWithSameIdempotencyKey() = runTest {
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:30:00.000Z")!!
    val authHttp = StubAuthHttpClient(
      AuthHttpResponse(
        statusCode = 200,
        body = """{"access_token":"at_refreshed","refresh_token":"rt_new","expires_in":3600,"family_id":"oaf_test"}"""
      )
    )
    val (authStore, handoffDir) = makeAuthStore(httpClient = authHttp, clock = { fixedNow })
    // Save a stale token that appears valid locally until the server returns 401.
    authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl = "https://outpost.example.com",
        clientId = "outpost-mobile",
        familyId = "oaf_test",
        refreshToken = "rt_old",
        accessToken = "at_stale",
        accessExpiresAt = "2026-12-22T12:00:00.000Z"
      ),
      userId = "usr_alice"
    )

    val shareHttp = StubShareHttpClient(
      mutableListOf(
        Result.success(ShareHttpResponse(401, ByteArray(0))),
        Result.success(ShareHttpResponse(201, """{"id":"tsk_2"}""".toByteArray()))
      )
    )
    val coordinator = ShareActivityCoordinator(
      authStore = authStore,
      handoffRootDir = handoffDir,
      httpClient = shareHttp,
      clock = { fixedNow }
    )
    val session = (coordinator.prepareSession(
      ShareInput(plainText = "Retry task")
    ) as ShareSessionState.Ready).session

    assertEquals(
      ShareActionOutcome.CompletedOnline("Added to Tasks"),
      coordinator.createQuickTask(session, title = "Retry task", description = null)
    )
    assertEquals(2, shareHttp.requests.size)
    assertEquals("Bearer at_stale", shareHttp.requests[0].headers["Authorization"])
    assertEquals("Bearer at_refreshed", shareHttp.requests[1].headers["Authorization"])
    assertEquals(
      shareHttp.requests[0].headers["Idempotency-Key"],
      shareHttp.requests[1].headers["Idempotency-Key"]
    )
  }

  @Test
  fun shareAuthBridgeSerializesConcurrentRefreshesThroughKotlinMutex() = runTest {
    val fixedNow = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-22T09:30:00.000Z")!!
    val refreshCalls = AtomicInteger(0)
    val countingAuthHttp = object : AuthHttpClient {
      override fun postForm(
        url: String,
        headers: Map<String, String>,
        formFields: List<Pair<String, String>>
      ): AuthHttpResponse {
        val call = refreshCalls.incrementAndGet()
        return AuthHttpResponse(
          statusCode = 200,
          body = """{"access_token":"at_rotated_$call","refresh_token":"rt_new_$call","expires_in":3600,"family_id":"oaf_test"}"""
        )
      }
    }
    val (authStore, _) = makeAuthStore(httpClient = countingAuthHttp, clock = { fixedNow })
    authStore.saveCredentials(
      AuthCredentialRecord(
        instanceUrl = "https://outpost.example.com",
        clientId = "outpost-mobile",
        familyId = "oaf_test",
        refreshToken = "rt_old",
        accessToken = "at_stale",
        accessExpiresAt = "2026-12-22T12:00:00.000Z"
      ),
      userId = "usr_alice"
    )

    val sharedMutex = Mutex()
    val bridge = ShareAuthBridge(authStore = authStore, refreshMutex = sharedMutex, clock = { fixedNow })
    val results = listOf(
      async(Dispatchers.Default) {
        bridge.refreshAfterUnauthorized("at_stale", "https://outpost.example.com")
      },
      async(Dispatchers.Default) {
        bridge.refreshAfterUnauthorized("at_stale", "https://outpost.example.com")
      }
    ).awaitAll()

    assertEquals(1, refreshCalls.get())
    assertTrue(results.all { it is ShareAuthBridge.AccessTokenOutcome.Ready && it.accessToken == "at_rotated_1" })
  }

  @Test
  fun zeroSqliteZeroReactNativeAndZeroCacheDirInShareSources() {
    val mainSrcDir = listOf(
      File("src/main/java/com/tumbleweedlabs/outpost/share"),
      File("modules/outpost-share/android/src/main/java/com/tumbleweedlabs/outpost/share"),
      File("../modules/outpost-share/android/src/main/java/com/tumbleweedlabs/outpost/share")
    ).firstOrNull { it.isDirectory }
      ?: error("Could not locate outpost-share Kotlin main source directory from ${File(".").absolutePath}")

    val forbiddenTokens = listOf(
      "SQLiteDatabase",
      "SQLiteOpenHelper",
      "android.database.sqlite",
      "durable.db",
      "cache.db",
      "cacheDir",
      "getCacheDir",
      "externalCacheDir",
      "com.facebook.react",
      "expo.modules.kotlin"
    )

    val kotlinFiles = mainSrcDir.walkTopDown().filter { it.isFile && it.extension == "kt" }.toList()
    assertTrue("Expected at least one Kotlin source file in $mainSrcDir", kotlinFiles.isNotEmpty())
    for (file in kotlinFiles) {
      val content = file.readText(Charsets.UTF_8)
      for (token in forbiddenTokens) {
        assertFalse(
          "Forbidden token \"$token\" found in ${file.name}",
          content.contains(token)
        )
      }
    }
  }

  // MARK: - Test Doubles

  private class StubShareHttpClient(
    private val responses: MutableList<Result<ShareHttpResponse>>
  ) : ShareHttpClient {
    val requests = mutableListOf<ShareHttpRequest>()
    override fun send(request: ShareHttpRequest): ShareHttpResponse {
      requests.add(request)
      val next = responses.removeAt(0)
      return next.getOrThrow()
    }
  }

  private class RecordingDriveUploader(
    private val succeed: Boolean
  ) : ShareDriveUploader {
    val requests = mutableListOf<ShareDriveUploadRequest>()
    override fun startBackgroundUpload(request: ShareDriveUploadRequest) {
      requests.add(request)
      if (!succeed) {
        throw IllegalStateException("Background uploader unavailable")
      }
    }
  }

  private class StubBiometricAuthenticator(
    var shouldSucceed: Boolean
  ) : ShareBiometricAuthenticator {
    var attemptCount: Int = 0
    override fun authenticate(reason: String, onResult: (Boolean) -> Unit) {
      attemptCount += 1
      onResult(shouldSucceed)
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

  class InMemoryShareContentSource(
    private val entries: Map<String, Entry>
  ) : ShareContentSource {
    data class Entry(
      val bytes: ByteArray,
      val displayName: String? = null,
      val mimeType: String? = null,
      val byteSize: Long? = bytes.size.toLong()
    )

    override fun openInputStream(uri: String): InputStream? =
      entries[uri]?.bytes?.let { ByteArrayInputStream(it) }

    override fun getMimeType(uri: String): String? = entries[uri]?.mimeType
    override fun getDisplayName(uri: String): String? = entries[uri]?.displayName
    override fun getSizeBytes(uri: String): Long? = entries[uri]?.byteSize
  }
}

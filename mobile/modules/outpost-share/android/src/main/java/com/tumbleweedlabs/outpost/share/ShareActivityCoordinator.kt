package com.tumbleweedlabs.outpost.share

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreProvider
import com.tumbleweedlabs.outpost.authstore.RefreshOptions
import com.tumbleweedlabs.outpost.authstore.SharedDriveFolderSnapshot
import kotlinx.coroutines.sync.Mutex
import org.json.JSONObject
import java.io.File

data class ShareSession(
  val instanceUrl: String,
  val userId: String?,
  val input: ShareInput,
  val destinations: List<ShareDestination>,
  val promotedWorkspaceUrl: String?,
  val promotedWorkspacePath: String?,
  val driveFolderPicker: ShareAppLockController
)

sealed class ShareSessionState {
  data class SignedOut(val prompt: ShareSignedOutPrompt) : ShareSessionState()
  data class Ready(val session: ShareSession) : ShareSessionState()
}

sealed class ShareActionOutcome {
  data class DismissImmediately(val message: String) : ShareActionOutcome()
  data class OpenMainApp(val uri: String) : ShareActionOutcome()
  data class CompletedOnline(val message: String) : ShareActionOutcome()
  data class SavedOffline(val message: String) : ShareActionOutcome()
}

class ShareActivityCoordinator(
  val authStore: OutpostAuthStoreCore,
  val handoffRootDir: File,
  oauthScheme: String = DEFAULT_OAUTH_SCHEME,
  val contentSource: ShareContentSource? = null,
  val biometricAuthenticator: ShareBiometricAuthenticator = UnavailableBiometricAuthenticator(),
  val driveUploader: ShareDriveUploader = UnavailableDriveUploader(),
  val httpClient: ShareHttpClient = HttpUrlConnectionShareHttpClient(),
  refreshMutex: Mutex = ShareAuthBridge.SharedRefreshLock.mutex,
  private val clock: () -> Long = { System.currentTimeMillis() }
) {
  val oauthScheme: String = oauthScheme.trim().ifEmpty { DEFAULT_OAUTH_SCHEME }
  val handoffWriter: ShareHandoffWriter = ShareHandoffWriter(handoffRootDir, contentSource)
  val authBridge: ShareAuthBridge = ShareAuthBridge(authStore, refreshMutex, clock)

  val openAppUri: String get() = "$oauthScheme://"
  val wakeShareUri: String get() = "$oauthScheme://share"

  fun prepareSession(input: ShareInput): ShareSessionState {
    val marker = authStore.getSignInMarker()
    val rawInstanceUrl = marker.instanceUrl
    val normalizedInstance = rawInstanceUrl?.let { ShareUrlClassifier.normalizeOrigin(it) }
    if (!marker.signedIn || normalizedInstance == null) {
      return ShareSessionState.SignedOut(
        ShareSignedOutPrompt(
          message = SIGNED_OUT_MESSAGE,
          actionTitle = OPEN_OUTPOST_ACTION_TITLE,
          openAppUri = openAppUri
        )
      )
    }

    val snapshot = authStore.getSharedDriveFolderSnapshot()
    val matchingSnapshot = if (snapshot != null &&
      ShareUrlClassifier.normalizeOrigin(snapshot.instanceUrl) == normalizedInstance
    ) {
      if (marker.userId != null && snapshot.userId != null && marker.userId != snapshot.userId) {
        null
      } else {
        snapshot
      }
    } else {
      null
    }
    val resolvedUserId = marker.userId ?: matchingSnapshot?.userId

    var matchedUrl: String? = null
    var matchedPath: String? = null
    for (url in input.urls) {
      val path = ShareUrlClassifier.promotedWorkspacePath(url, normalizedInstance)
      if (path != null) {
        matchedUrl = url
        matchedPath = path
        break
      }
    }

    val destinations = ShareUrlClassifier.destinations(input, normalizedInstance)
    val appLock = authStore.getSharedAppLock()
    val folderPicker = ShareAppLockController(
      appLockEnabled = appLock.appLockEnabled,
      cachedFolders = matchingSnapshot?.folders ?: emptyList(),
      lastUsedFolderId = matchingSnapshot?.lastUsedFolderId,
      authenticator = biometricAuthenticator
    )

    return ShareSessionState.Ready(
      ShareSession(
        instanceUrl = normalizedInstance,
        userId = resolvedUserId,
        input = input,
        destinations = destinations,
        promotedWorkspaceUrl = matchedUrl,
        promotedWorkspacePath = matchedPath,
        driveFolderPicker = folderPicker
      )
    )
  }

  // MARK: - Upload to Drive (background tus + hand-off capture + immediate dismiss)

  fun uploadToDrive(session: ShareSession): ShareActionOutcome {
    if (!session.input.hasFiles) {
      throw ShareHandoffException("No files selected for Drive upload.")
    }
    val userId = requireUserId(session)
    val captureId = ShareHandoffWriter.makeCaptureId()
    val captureIdempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    val parentId = session.driveFolderPicker.state.selectedFolderId

    val stagedHandles = handoffWriter.stageFiles(session.input.files, captureId)
    val startedTransferIds = mutableListOf<String>()
    val fallbackFiles = mutableListOf<ShareHandoffStagedFile>()

    stagedHandles.forEachIndexed { index, handle ->
      val transferId = if (stagedHandles.size == 1) {
        "share_ext_$captureId"
      } else {
        "share_ext_${captureId}_$index"
      }
      val uploadIdempotencyKey = if (stagedHandles.size == 1) {
        captureIdempotencyKey
      } else {
        ShareHandoffWriter.makeIdempotencyKey()
      }

      val request = ShareDriveUploadRequest(
        transferId = transferId,
        instanceUrl = session.instanceUrl,
        sourceFile = handle.destinationFile,
        fileName = handle.file.fileName,
        parentId = parentId,
        byteSize = handle.byteSize,
        idempotencyKey = uploadIdempotencyKey
      )
      try {
        driveUploader.startBackgroundUpload(request)
        startedTransferIds.add(transferId)
        handoffWriter.removeStagedFile(handle)
      } catch (_: Throwable) {
        fallbackFiles.add(handle.file)
      }
    }

    val payload = ShareHandoffPayload.DriveUpload(
      files = fallbackFiles,
      parentId = parentId,
      nativeTransferIds = startedTransferIds.takeIf { it.isNotEmpty() }
    )
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = captureId,
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = captureIdempotencyKey,
        kind = ShareHandoffKind.DRIVE_UPLOAD,
        payload = payload
      )
    )
    persistLastUsedFolderId(parentId, session, userId)

    val count = stagedHandles.size
    val message = if (count == 1) "Uploading to Drive…" else "Uploading $count files to Drive…"
    return ShareActionOutcome.DismissImmediately(message)
  }

  // MARK: - Interactive Main-App Hand-offs (Mail, Open in Outpost, webcal, .ics, .vcf)

  fun handoffToMailCompose(
    session: ShareSession,
    subject: String? = null,
    body: String? = null
  ): ShareActionOutcome {
    val userId = requireUserId(session)
    val captureId = ShareHandoffWriter.makeCaptureId()
    val stagedHandles = handoffWriter.stageFiles(session.input.files, captureId)

    val resolvedSubject = (subject ?: session.input.normalizedSubject)?.trim()?.takeIf { it.isNotEmpty() }
    val rawBody = body ?: if (session.input.hasTextOrUrl) session.input.defaultTextBody else null
    val resolvedBody = rawBody?.trim()?.takeIf { it.isNotEmpty() }

    val payload = ShareHandoffPayload.MailCompose(
      subject = resolvedSubject,
      body = resolvedBody,
      files = stagedHandles.map { it.file }.takeIf { it.isNotEmpty() }
    )
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = captureId,
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = ShareHandoffWriter.makeIdempotencyKey(),
        kind = ShareHandoffKind.MAIL_COMPOSE,
        payload = payload
      )
    )
    return ShareActionOutcome.OpenMainApp(wakeShareUri)
  }

  fun handoffOpenWorkspaceUrl(session: ShareSession): ShareActionOutcome {
    val url = session.promotedWorkspaceUrl
      ?: throw ShareHandoffException("No Outpost Workspace URL available to open.")
    val userId = requireUserId(session)
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = ShareHandoffWriter.makeCaptureId(),
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = ShareHandoffWriter.makeIdempotencyKey(),
        kind = ShareHandoffKind.OPEN_WORKSPACE_URL,
        payload = ShareHandoffPayload.OpenWorkspaceUrl(
          url = url,
          path = session.promotedWorkspacePath
        )
      )
    )
    return ShareActionOutcome.OpenMainApp(wakeShareUri)
  }

  fun handoffWebcalSubscribe(session: ShareSession): ShareActionOutcome {
    val webcalUrl = session.input.primaryWebcalUrl
      ?: throw ShareHandoffException("No webcal:// calendar URL available.")
    val userId = requireUserId(session)
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = ShareHandoffWriter.makeCaptureId(),
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = ShareHandoffWriter.makeIdempotencyKey(),
        kind = ShareHandoffKind.WEBCAL_SUBSCRIBE,
        payload = ShareHandoffPayload.WebcalSubscribe(
          url = webcalUrl,
          initialName = session.input.normalizedSubject
        )
      )
    )
    return ShareActionOutcome.OpenMainApp(wakeShareUri)
  }

  fun handoffImportIcs(session: ShareSession): ShareActionOutcome {
    val icsFile = session.input.primaryIcsFile
      ?: throw ShareHandoffException("No .ics calendar file available.")
    val userId = requireUserId(session)
    val captureId = ShareHandoffWriter.makeCaptureId()
    val staged = handoffWriter.stageFiles(listOf(icsFile), captureId).firstOrNull()
      ?: throw ShareHandoffException("Could not stage shared file \"${icsFile.fileName}\".")
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = captureId,
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = ShareHandoffWriter.makeIdempotencyKey(),
        kind = ShareHandoffKind.IMPORT_ICS,
        payload = ShareHandoffPayload.ImportFile(staged.file)
      )
    )
    return ShareActionOutcome.OpenMainApp(wakeShareUri)
  }

  fun handoffImportVcf(session: ShareSession): ShareActionOutcome {
    val vcfFile = session.input.primaryVcfFile
      ?: throw ShareHandoffException("No .vcf contact file available.")
    val userId = requireUserId(session)
    val captureId = ShareHandoffWriter.makeCaptureId()
    val staged = handoffWriter.stageFiles(listOf(vcfFile), captureId).firstOrNull()
      ?: throw ShareHandoffException("Could not stage shared file \"${vcfFile.fileName}\".")
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = captureId,
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = ShareHandoffWriter.makeIdempotencyKey(),
        kind = ShareHandoffKind.IMPORT_VCF,
        payload = ShareHandoffPayload.ImportFile(staged.file)
      )
    )
    return ShareActionOutcome.OpenMainApp(wakeShareUri)
  }

  // MARK: - Inline Text / URL Actions (Online + 401 Refresh + Durable Offline Capture Fallback)

  suspend fun appendToScratchpad(
    session: ShareSession,
    text: String
  ): ShareActionOutcome {
    if (text.trim().isEmpty()) {
      throw ShareHandoffException("Enter text to append to Scratchpad.")
    }

    val idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    if (hasCapability("scratchpad_append", session.instanceUrl)) {
      val body = JSONObject().put("text", text).toString().toByteArray(Charsets.UTF_8)
      if (attemptOnlinePost(
          instanceUrl = session.instanceUrl,
          apiPath = "/api/v1/notes/scratchpad/append",
          idempotencyKey = idempotencyKey,
          body = body
        )
      ) {
        return ShareActionOutcome.CompletedOnline("Appended to Scratchpad")
      }
    }

    val userId = requireUserId(session)
    val sourceUrl = session.input.urls.firstOrNull()
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = ShareHandoffWriter.makeCaptureId(),
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = idempotencyKey,
        kind = ShareHandoffKind.SCRATCHPAD_APPEND,
        payload = ShareHandoffPayload.ScratchpadAppend(text = text, sourceUrl = sourceUrl)
      )
    )
    return ShareActionOutcome.SavedOffline(SAVED_OFFLINE_MESSAGE)
  }

  suspend fun createNewNote(
    session: ShareSession,
    title: String?,
    content: String,
    parentId: String? = null
  ): ShareActionOutcome {
    val normalizedTitle = title?.trim()?.takeIf { it.isNotEmpty() }
    if (normalizedTitle == null && content.trim().isEmpty()) {
      throw ShareHandoffException("Enter a note title or content.")
    }

    val idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    val json = JSONObject().apply {
      put("content", content)
      put("auto_number", true)
      if (normalizedTitle != null) {
        put("name", noteFileName(normalizedTitle))
      }
      parentId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("parent_id", it) }
    }
    if (attemptOnlinePost(
        instanceUrl = session.instanceUrl,
        apiPath = "/api/v1/notes",
        idempotencyKey = idempotencyKey,
        body = json.toString().toByteArray(Charsets.UTF_8)
      )
    ) {
      return ShareActionOutcome.CompletedOnline("Saved to Notes")
    }

    val userId = requireUserId(session)
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = ShareHandoffWriter.makeCaptureId(),
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = idempotencyKey,
        kind = ShareHandoffKind.NEW_NOTE,
        payload = ShareHandoffPayload.NewNote(
          title = normalizedTitle,
          content = content,
          parentId = parentId?.trim()?.takeIf { it.isNotEmpty() }
        )
      )
    )
    return ShareActionOutcome.SavedOffline(SAVED_OFFLINE_MESSAGE)
  }

  suspend fun createQuickTask(
    session: ShareSession,
    title: String,
    description: String?
  ): ShareActionOutcome {
    val trimmedTitle = title.trim()
    if (trimmedTitle.isEmpty()) {
      throw ShareHandoffException("Enter a task title.")
    }
    val normalizedDesc = description?.trim()?.takeIf { it.isNotEmpty() }

    val idempotencyKey = ShareHandoffWriter.makeIdempotencyKey()
    val json = JSONObject().apply {
      put("title", trimmedTitle)
      if (normalizedDesc != null) {
        put("description", normalizedDesc)
      }
    }
    if (attemptOnlinePost(
        instanceUrl = session.instanceUrl,
        apiPath = "/api/v1/tasks",
        idempotencyKey = idempotencyKey,
        body = json.toString().toByteArray(Charsets.UTF_8)
      )
    ) {
      return ShareActionOutcome.CompletedOnline("Added to Tasks")
    }

    val userId = requireUserId(session)
    handoffWriter.writeCapture(
      ShareHandoffEnvelope(
        captureId = ShareHandoffWriter.makeCaptureId(),
        instanceUrl = session.instanceUrl,
        userId = userId,
        createdAt = OutpostAuthStoreCore.formatIso8601Utc(clock()),
        idempotencyKey = idempotencyKey,
        kind = ShareHandoffKind.QUICK_TASK,
        payload = ShareHandoffPayload.QuickTask(
          title = trimmedTitle,
          description = normalizedDesc,
          columnId = null
        )
      )
    )
    return ShareActionOutcome.SavedOffline(SAVED_OFFLINE_MESSAGE)
  }

  private fun hasCapability(capability: String, instanceUrl: String): Boolean {
    val caps = authStore.getSharedCapabilities() ?: return false
    val capsOrigin = ShareUrlClassifier.normalizeOrigin(caps.instanceUrl) ?: return false
    return capsOrigin == instanceUrl && caps.hasCapability(capability)
  }

  private suspend fun attemptOnlinePost(
    instanceUrl: String,
    apiPath: String,
    idempotencyKey: String,
    body: ByteArray
  ): Boolean {
    val url = ShareInstanceUrlResolver.resolve(instanceUrl, apiPath) ?: return false
    val initial = authBridge.acquireAccessToken()
    if (initial !is ShareAuthBridge.AccessTokenOutcome.Ready) {
      return false
    }

    fun sendWithToken(token: String): ShareHttpResponse? {
      val request = ShareHttpRequest(
        method = "POST",
        url = url,
        headers = mapOf(
          "Authorization" to "Bearer $token",
          "Content-Type" to "application/json",
          "Accept" to "application/json",
          "Idempotency-Key" to idempotencyKey,
          "X-Outpost-Mobile-Protocol" to RefreshOptions.DEFAULT_PROTOCOL_REVISION.toString()
        ),
        body = body
      )
      return try {
        httpClient.send(request)
      } catch (_: Throwable) {
        null
      }
    }

    val firstResponse = sendWithToken(initial.accessToken) ?: return false
    if (firstResponse.statusCode in 200..299) {
      return true
    }
    if (firstResponse.statusCode == 401) {
      val refreshed = authBridge.refreshAfterUnauthorized(
        staleAccessToken = initial.accessToken,
        fallbackInstanceUrl = instanceUrl
      )
      if (refreshed is ShareAuthBridge.AccessTokenOutcome.Ready) {
        val retryResponse = sendWithToken(refreshed.accessToken)
        if (retryResponse != null && retryResponse.statusCode in 200..299) {
          return true
        }
      }
    }
    return false
  }

  private fun persistLastUsedFolderId(
    parentId: String?,
    session: ShareSession,
    userId: String
  ) {
    val existing = authStore.getSharedDriveFolderSnapshot()
    val matchingExisting = if (existing != null &&
      ShareUrlClassifier.normalizeOrigin(existing.instanceUrl) == session.instanceUrl &&
      (existing.userId == null || existing.userId == userId)
    ) {
      existing
    } else {
      null
    }
    val updated = SharedDriveFolderSnapshot(
      instanceUrl = matchingExisting?.instanceUrl ?: session.instanceUrl,
      userId = matchingExisting?.userId ?: userId,
      folders = matchingExisting?.folders ?: emptyList(),
      lastUsedFolderId = parentId,
      updatedAt = OutpostAuthStoreCore.formatIso8601Utc(clock())
    )
    runCatching { authStore.setSharedDriveFolderSnapshot(updated) }
  }

  private fun requireUserId(session: ShareSession): String {
    val userId = session.userId?.trim()
    if (userId.isNullOrEmpty()) {
      throw ShareHandoffException("Open Outpost to finish signing in before sharing.")
    }
    return userId
  }

  companion object {
    const val DEFAULT_OAUTH_SCHEME = "com.tumbleweedlabs.outpost"
    const val SIGNED_OUT_MESSAGE = "Sign in to Outpost first"
    const val OPEN_OUTPOST_ACTION_TITLE = "Open Outpost"
    const val SAVED_OFFLINE_MESSAGE = "Saved offline — will sync when online"

    private fun noteFileName(title: String): String {
      val trimmed = title.trim()
      return if (trimmed.lowercase().endsWith(".md")) trimmed else "$trimmed.md"
    }

    fun fromContext(
      context: Context,
      biometricAuthenticator: ShareBiometricAuthenticator
    ): ShareActivityCoordinator {
      val appContext = context.applicationContext
      val authStore = OutpostAuthStoreProvider.get(appContext)
      val handoffRootDir = ShareHandoffWriter.defaultHandoffRootDir(appContext)
      // Android applicationId equals the custom OAuth/deep-link scheme for both
      // production (`com.tumbleweedlabs.outpost`) and development (`com.tumbleweedlabs.outpost.dev`).
      val scheme = appContext.packageName.takeIf { it.isNotBlank() } ?: DEFAULT_OAUTH_SCHEME
      return ShareActivityCoordinator(
        authStore = authStore,
        handoffRootDir = handoffRootDir,
        oauthScheme = scheme,
        contentSource = AndroidContentResolverShareSource(appContext),
        biometricAuthenticator = biometricAuthenticator,
        driveUploader = OutpostTusShareDriveUploader(appContext),
        httpClient = HttpUrlConnectionShareHttpClient()
      )
    }
  }
}

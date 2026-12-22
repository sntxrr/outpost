package com.tumbleweedlabs.outpost.tus

import android.content.Context
import android.net.Uri
import android.util.Base64
import android.util.Log
import com.tumbleweedlabs.outpost.tus.TransferHttp.UploadFailureAction
import com.tumbleweedlabs.outpost.tus.TransferHttp.UploadPhase
import io.tus.java.client.ProtocolException
import io.tus.java.client.TusUpload
import io.tus.java.client.TusUploader
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.util.UUID
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

data class UploadRequest(
  val transferId: String,
  val instanceUrl: String,
  val sourceUri: String,
  val fileName: String,
  val parentId: String?,
  val byteSize: Long,
  val chunkSizeBytes: Int,
  val collision: String?,
  val ifMatch: String?,
  val idempotencyKey: String,
  val requiresUnmeteredNetwork: Boolean,
  val protocolRevision: Int,
  val ownerProcess: TransferProcess = TransferProcess.APP
)

data class DownloadRequest(
  val transferId: String,
  val instanceUrl: String,
  val itemId: String,
  val relativePath: String,
  val expectedBytes: Long,
  val requiresUnmeteredNetwork: Boolean,
  val protocolRevision: Int
)

class TransferStartException(val code: String, message: String) : Exception(message)

enum class RunOutcome {
  /** Finished, failed for good, or stopped by the user: do not reschedule. */
  DONE,
  /** Interrupted by the network or the system: let JobScheduler/WorkManager retry. */
  RETRY
}

/**
 * Owns every native background transfer on Android. JobScheduler (Android 14+
 * User-Initiated Data Transfer) or WorkManager (below 14) decide *when* a
 * transfer runs; this class decides *what* runs and keeps durable state.
 */
class OutpostTransferManager private constructor(context: Context) {
  private val appContext = context.applicationContext
  val paths = TransferPaths(appContext.noBackupFilesDir ?: appContext.filesDir, TransferProcess.APP)
  val coordinator = TransferPartitionCoordinator(paths)
  val store: TransferRecordStore
    get() = coordinator.ownStore

  @Volatile
  var tokenProvider: AccessTokenProvider = AuthStoreAccessTokenProvider(appContext)

  @Volatile
  private var sink: ((String, Map<String, Any?>) -> Unit)? = null
  private val stopFlags = ConcurrentHashMap<String, AtomicBoolean>()
  private val lastPersistedBytes = ConcurrentHashMap<String, Long>()
  /** Transfers with a run in progress in this process: at most one run per transfer. */
  private val activeRuns: MutableSet<String> = ConcurrentHashMap.newKeySet()
  private val background = Executors.newSingleThreadExecutor()

  init {
    paths.transfersRoot.mkdirs()
    paths.stagingDir.mkdirs()
    paths.partialDir.mkdirs()
    paths.offlineRoot.mkdirs()
    paths.handoffDir.mkdirs()
    for (process in TransferProcess.entries) {
      val partitionStore = coordinator.store(process)
      partitionStore.pruneTerminal(System.currentTimeMillis() - TERMINAL_RETENTION_MS)
      // A fresh process runs nothing yet: a record still marked running lost its job to a
      // crash, reboot or force-stop. Queue it so the next job (or resume) picks it up.
      partitionStore.all().filter { it.state == TransferState.RUNNING }.forEach { record ->
        partitionStore.update(record.transferId) { it.copy(state = TransferState.QUEUED, updatedAtMs = now()) }
      }
    }
  }

  fun setEventSink(newSink: ((String, Map<String, Any?>) -> Unit)?) {
    sink = newSink
  }

  private fun emitState(record: TransferRecord?) {
    if (record != null) sink?.invoke(STATE_EVENT, record.snapshot())
  }

  fun listTransfers(): List<Map<String, Any?>> = coordinator.allRecords().map { it.snapshot() }

  private fun findRecord(transferId: String): TransferRecord? =
    coordinator.findPartition(transferId)?.second

  private fun storeFor(transferId: String): TransferRecordStore {
    val owner = coordinator.findPartition(transferId)?.first ?: TransferProcess.APP
    return coordinator.store(owner)
  }

  // region Public operations

  fun startUpload(request: UploadRequest) {
    findRecord(request.transferId)?.let {
      if (!it.state.isTerminal) throw TransferStartException("duplicate_transfer", "Transfer ${request.transferId} is already scheduled.")
    }
    TransferHttp.uploadsEndpoint(request.instanceUrl)
      ?: throw TransferStartException("invalid_instance_url", "instanceUrl must be an HTTPS origin.")
    if (request.chunkSizeBytes != CHUNK_4_MIB && request.chunkSizeBytes != CHUNK_16_MIB) {
      throw TransferStartException("invalid_chunk_size", "Unsupported chunk size ${request.chunkSizeBytes}.")
    }
    val source = Uri.parse(request.sourceUri)
    if (source.scheme != "file" || source.path == null) {
      throw TransferStartException("invalid_source", "sourceUri must be a file:// URI.")
    }
    val sourceFile = File(source.path!!)
    if (!sourceFile.isFile) throw TransferStartException("invalid_source", "sourceUri must point at an existing local file.")
    // A size mismatch means the source is still being written or was swapped; never
    // upload a truncated or different file under the caller's name.
    if (sourceFile.length() != request.byteSize) {
      throw TransferStartException(
        "source_size_mismatch",
        "sourceUri is ${sourceFile.length()} bytes but byteSize is ${request.byteSize}."
      )
    }

    // Stage into durable app-private storage partitioned by owner process: never cacheDir.
    val stagingDir = paths.stagingDir(request.ownerProcess)
    val staged = paths.stagedUpload(request.transferId, request.ownerProcess)
    try {
      stagingDir.mkdirs()
      sourceFile.inputStream().use { input -> FileOutputStream(staged).use { input.copyTo(it, BUFFER_BYTES) } }
    } catch (e: IOException) {
      staged.delete()
      throw TransferStartException("staging_failed", e.message ?: "Could not stage the upload.")
    }
    if (staged.length() != request.byteSize) {
      staged.delete()
      throw TransferStartException("source_size_mismatch", "The file changed while it was being staged.")
    }

    val record = TransferRecord(
      transferId = request.transferId,
      kind = TransferKind.UPLOAD,
      state = TransferState.QUEUED,
      instanceUrl = request.instanceUrl,
      protocolRevision = request.protocolRevision,
      requiresUnmeteredNetwork = request.requiresUnmeteredNetwork,
      totalBytes = staged.length(),
      updatedAtMs = System.currentTimeMillis(),
      ownerProcess = request.ownerProcess,
      signOutEpoch = coordinator.currentSignOutEpoch(),
      fileName = request.fileName,
      parentId = request.parentId,
      collision = request.collision,
      ifMatch = request.ifMatch,
      idempotencyKey = request.idempotencyKey,
      chunkSizeBytes = request.chunkSizeBytes,
      stagedPath = staged.absolutePath
    )
    coordinator.store(request.ownerProcess).put(record)
    emitState(record)
    TransferScheduler.schedule(appContext, record)
  }

  fun startDownload(request: DownloadRequest) {
    store.get(request.transferId)?.let {
      if (!it.state.isTerminal) throw TransferStartException("duplicate_transfer", "Transfer ${request.transferId} is already scheduled.")
    }
    TransferHttp.downloadEndpoint(request.instanceUrl, request.itemId)
      ?: throw TransferStartException("invalid_instance_url", "instanceUrl and itemId must form an HTTPS Drive URL.")
    paths.offlineDestination(request.relativePath)
      ?: throw TransferStartException("invalid_destination", "relativePath must stay inside the offline folder.")
    val record = TransferRecord(
      transferId = request.transferId,
      kind = TransferKind.DOWNLOAD,
      state = TransferState.QUEUED,
      instanceUrl = request.instanceUrl,
      protocolRevision = request.protocolRevision,
      requiresUnmeteredNetwork = request.requiresUnmeteredNetwork,
      totalBytes = request.expectedBytes.coerceAtLeast(0),
      updatedAtMs = System.currentTimeMillis(),
      downloadItemId = request.itemId,
      relativePath = request.relativePath
    )
    paths.partialDownload(request.transferId).delete()
    store.put(record)
    emitState(record)
    TransferScheduler.schedule(appContext, record)
  }

  fun pause(transferId: String): Boolean {
    val (owner, record) = coordinator.findPartition(transferId) ?: return false
    if (record.state != TransferState.RUNNING && record.state != TransferState.QUEUED) return false
    val paused = coordinator.store(owner).update(transferId) { it.copy(state = TransferState.PAUSED, updatedAtMs = now()) }
    stopFlags[transferId]?.set(true)
    TransferScheduler.cancel(appContext, transferId)
    emitState(paused)
    return true
  }

  fun resume(transferId: String): Boolean {
    val (owner, record) = coordinator.findPartition(transferId) ?: return false
    // QUEUED is accepted so a transfer whose job the OS dropped (reboot, force-stop) can
    // be started again; one that is running right now is left alone.
    val resumable = record.state == TransferState.PAUSED || record.state == TransferState.FAILED ||
      (record.state == TransferState.QUEUED && transferId !in activeRuns)
    if (!resumable) return false
    if (record.kind == TransferKind.UPLOAD && record.stagedPath?.let { File(it).isFile } != true) {
      fail(transferId, TransferErrorInfo("not_resumable", "The staged upload is gone."))
      return false
    }
    val queued = coordinator.store(owner).update(transferId) { it.copy(state = TransferState.QUEUED, error = null, updatedAtMs = now()) }
    emitState(queued)
    TransferScheduler.schedule(appContext, queued!!)
    return true
  }

  fun cancel(transferId: String): Boolean {
    val (owner, record) = coordinator.findPartition(transferId) ?: return false
    if (record.state.isTerminal) return false
    stopFlags[transferId]?.set(true)
    TransferScheduler.cancel(appContext, transferId)
    deleteLocalBytes(record)
    if (record.kind == TransferKind.UPLOAD) {
      record.uploadUrl?.takeIf { TransferHttp.isSameOrigin(it, record.instanceUrl) }
        ?.let { url -> background.execute { sendTusDelete(url, record.protocolRevision) } }
    }
    val cancelled = coordinator.store(owner).update(transferId) { it.copy(state = TransferState.CANCELLED, updatedAtMs = now()) }
    emitState(cancelled)
    return true
  }

  /**
   * Sign-out wipe: stops every job and worker across app and extension partitions,
   * bumps the sign-out epoch, deletes staged and partial bytes, asks the Instance
   * to drop unfinished `tus` sessions, and forgets every record.
   */
  fun cancelAllTransfers(): List<String> {
    val allRecords = coordinator.allRecords()
    allRecords.forEach { stopFlags[it.transferId]?.set(true) }
    TransferScheduler.cancelAll(appContext, allRecords.map { it.transferId })
    allRecords.forEach { deleteLocalBytes(it) }
    val summary = coordinator.cancelAllPartitions()
    paths.stagingDir.deleteRecursively()
    paths.partialDir.deleteRecursively()
    paths.stagingDir.mkdirs()
    paths.partialDir.mkdirs()
    if (summary.remoteUploadsToDelete.isNotEmpty()) {
      background.execute {
        summary.remoteUploadsToDelete.forEach { sendTusDelete(it.url, it.protocolRevision) }
      }
    }
    lastPersistedBytes.clear()
    return summary.cancelledTransferIds
  }

  /** Called from `onStopJob` / worker stop: true when the OS (not the user) interrupted it. */
  fun shouldReschedule(transferId: String): Boolean {
    stopFlags[transferId]?.set(true)
    val state = findRecord(transferId)?.state ?: return false
    return state == TransferState.RUNNING || state == TransferState.QUEUED
  }

  // endregion

  // region Running transfers (called on JobService / Worker threads)

  fun runTransfer(transferId: String, systemStopped: () -> Boolean, onProgress: (Long, Long) -> Unit): RunOutcome {
    val record = findRecord(transferId) ?: return RunOutcome.DONE
    if (record.state != TransferState.QUEUED && record.state != TransferState.RUNNING) return RunOutcome.DONE
    if (coordinator.isCancelledBySignOut(record)) {
      deleteLocalBytes(record)
      return RunOutcome.DONE
    }
    // A pause-then-resume can start a new job while the old one is still unwinding from a
    // blocking read. Let the scheduler retry instead of writing the same files twice.
    if (!activeRuns.add(transferId)) return RunOutcome.RETRY
    try {
      return runTransferExclusive(transferId, record, systemStopped, onProgress)
    } finally {
      activeRuns.remove(transferId)
    }
  }

  private fun runTransferExclusive(
    transferId: String,
    record: TransferRecord,
    systemStopped: () -> Boolean,
    onProgress: (Long, Long) -> Unit
  ): RunOutcome {
    val stopFlag = AtomicBoolean(false)
    stopFlags[transferId] = stopFlag
    val stopped = { stopFlag.get() || systemStopped() || coordinator.isCancelledBySignOut(record) }
    val partitionStore = coordinator.store(record.ownerProcess)
    val running = partitionStore.update(transferId) { it.copy(state = TransferState.RUNNING, updatedAtMs = now()) }
    emitState(running)
    return try {
      when (record.kind) {
        TransferKind.UPLOAD -> runUpload(running!!, stopped, onProgress)
        TransferKind.DOWNLOAD -> runDownload(running!!, stopped, onProgress)
      }
    } catch (e: AccessTokenException) {
      fail(transferId, TransferErrorInfo(e.code, e.message ?: "Sign-in unavailable"))
      RunOutcome.DONE
    } finally {
      stopFlags.remove(transferId, stopFlag)
    }
  }

  private fun runUpload(record: TransferRecord, stopped: () -> Boolean, onProgress: (Long, Long) -> Unit): RunOutcome {
    val transferId = record.transferId
    val partitionStore = coordinator.store(record.ownerProcess)
    val staged = record.stagedPath?.let(::File)
    if (staged == null || !staged.isFile) {
      fail(transferId, TransferErrorInfo("not_resumable", "The staged upload is gone."))
      return RunOutcome.DONE
    }
    var staleToken: String? = null
    var refreshedToken = false
    var recreatedSession = false

    while (true) {
      val current = partitionStore.get(transferId) ?: return RunOutcome.DONE
      if (current.state != TransferState.RUNNING) return RunOutcome.DONE
      if (coordinator.isCancelledBySignOut(current)) {
        staged.delete()
        return RunOutcome.DONE
      }

      // A session URL saved by an older build is checked before the token is sent to it.
      if (current.uploadUrl != null && !TransferHttp.isSameOrigin(current.uploadUrl, current.instanceUrl)) {
        fail(transferId, foreignUploadLocationError())
        return RunOutcome.DONE
      }

      // 1. Creation POST (only when there is no live session yet).
      val uploadUrl = current.uploadUrl ?: run {
        val created = try {
          createSession(current, staged.length(), staleToken)
        } catch (e: IOException) {
          return retryOrStop(transferId, e)
        }
        staleToken = null
        if (created.foreignLocation) {
          fail(transferId, foreignUploadLocationError())
          return RunOutcome.DONE
        }
        if (created.location != null) {
          partitionStore.update(transferId) { it.copy(uploadUrl = created.location) }
          return@run created.location
        }
        when (TransferHttp.classifyUploadFailure(created.status, UploadPhase.CREATE)) {
          UploadFailureAction.REFRESH_TOKEN -> if (!refreshedToken) {
            refreshedToken = true
            staleToken = created.token
            continue
          }
          UploadFailureAction.RETRY_LATER -> return retryOrStop(transferId)
          else -> Unit
        }
        fail(transferId, TransferHttp.errorInfo(created.status, created.body, TransferHttp.UPLOAD_FAILED))
        return RunOutcome.DONE
      }

      // 2. Resume HEAD + chunk PATCHes through tus-java-client.
      val client = OutpostTusClient(current, tokenProvider).apply { staleAccessToken = staleToken }
      staleToken = null
      val upload = TusUpload(staged).apply {
        metadata = OutpostTusClient.metadataFor(current)
        fingerprint = transferId
      }
      var uploader: TusUploader? = null
      var phase = UploadPhase.RESUME
      try {
        uploader = client.beginOrResumeUploadFromURL(upload, URL(uploadUrl))
        phase = UploadPhase.PATCH
        uploader.chunkSize = BUFFER_BYTES
        uploader.requestPayloadSize = current.chunkSizeBytes ?: CHUNK_4_MIB
        progress(transferId, TransferKind.UPLOAD, uploader.offset, current.totalBytes, onProgress)
        while (true) {
          if (stopped()) {
            // Closing mid-request sends what was written; the Instance keeps those bytes.
            runCatching { uploader.finish() }
            if (coordinator.isCancelledBySignOut(current)) {
              staged.delete()
              return RunOutcome.DONE
            }
            return stoppedOutcome(transferId)
          }
          if (uploader.uploadChunk() < 0) break
          progress(transferId, TransferKind.UPLOAD, uploader.offset, current.totalBytes, onProgress)
        }
        uploader.finish()
      } catch (e: ProtocolException) {
        if (stoppedByUser(transferId) || coordinator.isCancelledBySignOut(current)) return RunOutcome.DONE
        // tus-java-client disconnects before throwing, so only the status survives.
        val status = runCatching { e.causingConnection?.responseCode ?: -1 }.getOrDefault(-1)
        when (TransferHttp.classifyUploadFailure(status, phase)) {
          UploadFailureAction.REFRESH_TOKEN -> if (!refreshedToken) {
            refreshedToken = true
            staleToken = client.lastAccessToken
            continue
          }
          UploadFailureAction.RETRY_LATER -> return retryOrStop(transferId, e)
          UploadFailureAction.SESSION_EXPIRED -> if (!recreatedSession) {
            // Start a new session from the staged bytes. A fresh Idempotency-Key is
            // required: the old one would replay the expired session.
            recreatedSession = true
            partitionStore.update(transferId) {
              it.copy(uploadUrl = null, idempotencyKey = UUID.randomUUID().toString(), bytesTransferred = 0)
            }
            progress(transferId, TransferKind.UPLOAD, 0, current.totalBytes, onProgress)
            continue
          }
          UploadFailureAction.FAIL -> Unit
        }
        fail(transferId, TransferHttp.errorInfo(status, null, TransferHttp.UPLOAD_FAILED))
        return RunOutcome.DONE
      } catch (e: IOException) {
        if (stoppedByUser(transferId) || coordinator.isCancelledBySignOut(current)) return RunOutcome.DONE
        runCatching { uploader?.finish() }
        return retryOrStop(transferId, e)
      }

      // 3. Committed: read which Drive item it became.
      val (itemId, etag) = fetchCommittedItem(uploadUrl, current.protocolRevision)
      staged.delete()
      val completed = partitionStore.update(transferId) {
        it.copy(
          state = TransferState.COMPLETED,
          bytesTransferred = it.totalBytes,
          uploadUrl = uploadUrl,
          itemId = itemId,
          etag = etag,
          stagedPath = null,
          error = null,
          updatedAtMs = now()
        )
      }
      lastPersistedBytes.remove(transferId)
      emitState(completed)
      return RunOutcome.DONE
    }
  }

  private class CreatedSession(
    val status: Int,
    val location: String?,
    val body: String?,
    val token: String,
    val foreignLocation: Boolean = false
  )

  /**
   * Sends the `tus` creation `POST` directly (not through tus-java-client) so a refusal's
   * RFC 9457 body (`name_conflict`, `precondition_failed`, …) can still be read.
   */
  private fun createSession(record: TransferRecord, length: Long, staleToken: String?): CreatedSession {
    val endpoint = URL(TransferHttp.uploadsEndpoint(record.instanceUrl)!!)
    val token = tokenProvider.accessToken(record.protocolRevision, staleToken)
    val conn = (endpoint.openConnection() as HttpURLConnection).apply {
      requestMethod = "POST"
      connectTimeout = 30_000
      readTimeout = 60_000
      instanceFollowRedirects = false
      setRequestProperty("Tus-Resumable", "1.0.0")
      setRequestProperty("Upload-Length", length.toString())
      setRequestProperty(
        "Upload-Metadata",
        TransferHttp.uploadMetadataHeader(OutpostTusClient.metadataFor(record)) { Base64.encodeToString(it, Base64.NO_WRAP) }
      )
      setRequestProperty("Authorization", "Bearer $token")
      setRequestProperty("X-Outpost-Mobile-Protocol", record.protocolRevision.toString())
      record.idempotencyKey?.let { setRequestProperty("Idempotency-Key", it) }
      record.ifMatch?.let { setRequestProperty("If-Match", it) }
      setFixedLengthStreamingMode(0)
      doOutput = true
    }
    try {
      conn.outputStream.close()
      val status = conn.responseCode
      if (status in 200..299) {
        val location = conn.getHeaderField("Location")?.let { URL(endpoint, it).toString() }
        if (location != null) {
          // The token goes to this URL on every HEAD/PATCH/DELETE: never follow it off the Instance.
          if (!TransferHttp.isSameOrigin(location, record.instanceUrl)) {
            return CreatedSession(status, null, null, token, foreignLocation = true)
          }
          return CreatedSession(status, location, null, token)
        }
      }
      val body = runCatching { conn.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull()
      return CreatedSession(status, null, body, token)
    } finally {
      conn.disconnect()
    }
  }

  private fun runDownload(record: TransferRecord, stopped: () -> Boolean, onProgress: (Long, Long) -> Unit): RunOutcome {
    val destination = record.relativePath?.let(paths::offlineDestination)
    val endpoint = record.downloadItemId?.let { TransferHttp.downloadEndpoint(record.instanceUrl, it) }
    if (destination == null || endpoint == null) {
      fail(record.transferId, TransferErrorInfo("invalid_request", "Download request is incomplete."))
      return RunOutcome.DONE
    }
    val partial = paths.partialDownload(record.transferId)
    paths.partialDir.mkdirs()
    var staleToken: String? = null
    var refreshedToken = false
    var restartedFromZero = false
    while (true) {
      val existing = if (partial.isFile) partial.length() else 0L
      val token = tokenProvider.accessToken(record.protocolRevision, staleToken)
      staleToken = null
      val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
        connectTimeout = 30_000
        readTimeout = 60_000
        setRequestProperty("Authorization", "Bearer $token")
        setRequestProperty("X-Outpost-Mobile-Protocol", record.protocolRevision.toString())
        if (existing > 0) {
          setRequestProperty("Range", "bytes=$existing-")
          // Only append when the file has not changed since the partial bytes were fetched.
          store.get(record.transferId)?.etag?.let { setRequestProperty("If-Range", it) }
        }
      }
      try {
        val status = conn.responseCode
        if (status == 401 && !refreshedToken) {
          refreshedToken = true
          staleToken = token
          continue
        }
        if (status == 416 && existing > 0 && !restartedFromZero) {
          // The partial file no longer fits the item (it changed, or the last run died
          // after the final byte): start over instead of failing on every resume.
          restartedFromZero = true
          partial.delete()
          store.update(record.transferId) { it.copy(etag = null, bytesTransferred = 0) }
          continue
        }
        if (status !in 200..299) {
          val body = runCatching { conn.errorStream?.bufferedReader()?.use { it.readText() } }.getOrNull()
          if (status >= 500) return retryOrStop(record.transferId)
          fail(record.transferId, TransferHttp.errorInfo(status, body, TransferHttp.DOWNLOAD_FAILED))
          return RunOutcome.DONE
        }
        val append = status == 206 && existing > 0
        val offset = if (append) existing else 0L
        val length = conn.contentLengthLong
        val total = if (length >= 0) offset + length else record.totalBytes
        val etag = conn.getHeaderField("ETag")
        store.update(record.transferId) { it.copy(etag = etag ?: it.etag, totalBytes = total) }
        var written = offset
        conn.inputStream.use { input ->
          FileOutputStream(partial, append).use { output ->
            val buffer = ByteArray(BUFFER_BYTES)
            while (true) {
              if (stopped()) {
                output.flush()
                return stoppedOutcome(record.transferId)
              }
              val read = input.read(buffer)
              if (read < 0) break
              output.write(buffer, 0, read)
              written += read
              progress(record.transferId, TransferKind.DOWNLOAD, written, total, onProgress)
            }
            output.fd.sync()
          }
        }
        if (stoppedByUser(record.transferId) || store.get(record.transferId) == null) {
          // Paused, cancelled or wiped (sign-out) after the last byte: never move the file
          // into Available Offline storage behind the user's back.
          if (store.get(record.transferId)?.state != TransferState.PAUSED) partial.delete()
          return RunOutcome.DONE
        }
        destination.parentFile?.mkdirs()
        if (destination.exists()) destination.delete()
        if (!partial.renameTo(destination)) {
          partial.copyTo(destination, overwrite = true)
          partial.delete()
        }
        val completed = store.update(record.transferId) {
          it.copy(
            state = TransferState.COMPLETED,
            bytesTransferred = destination.length(),
            totalBytes = destination.length(),
            fileUri = Uri.fromFile(destination).toString(),
            error = null,
            updatedAtMs = now()
          )
        }
        lastPersistedBytes.remove(record.transferId)
        emitState(completed)
        return RunOutcome.DONE
      } catch (e: IOException) {
        if (stoppedByUser(record.transferId)) return RunOutcome.DONE
        return retryOrStop(record.transferId, e)
      } finally {
        conn.disconnect()
      }
    }
  }

  private fun stoppedOutcome(transferId: String): RunOutcome {
    val state = findRecord(transferId)?.state
    // A user pause/cancel already updated the record; a system stop should run again.
    return if (state == TransferState.RUNNING) RunOutcome.RETRY else RunOutcome.DONE
  }

  private fun retryOrStop(transferId: String, error: Exception? = null): RunOutcome {
    val targetStore = storeFor(transferId)
    val state = targetStore.get(transferId)?.state
    if (state != TransferState.RUNNING) return RunOutcome.DONE
    if (error != null) Log.w(TAG, "transfer $transferId interrupted: ${error.message}")
    val queued = targetStore.update(transferId) {
      it.copy(
        state = TransferState.QUEUED,
        error = TransferErrorInfo("network_error", error?.message ?: "The connection was interrupted."),
        updatedAtMs = now()
      )
    }
    emitState(queued)
    return RunOutcome.RETRY
  }

  /** True once the user paused or cancelled (or a wipe removed) the transfer. */
  private fun stoppedByUser(transferId: String): Boolean {
    val state = findRecord(transferId)?.state ?: return true
    return state == TransferState.PAUSED || state == TransferState.CANCELLED
  }

  private fun fail(transferId: String, error: TransferErrorInfo) {
    // Errors that surface while a pause or cancel tears down a request must not
    // overwrite the user's choice.
    if (stoppedByUser(transferId)) return
    val failed = storeFor(transferId).update(transferId) { it.copy(state = TransferState.FAILED, error = error, updatedAtMs = now()) }
    emitState(failed)
  }

  private fun progress(transferId: String, kind: TransferKind, bytes: Long, total: Long, onProgress: (Long, Long) -> Unit) {
    val last = lastPersistedBytes[transferId] ?: 0L
    val persist = bytes - last >= PERSIST_EVERY_BYTES || bytes >= total
    if (persist) lastPersistedBytes[transferId] = bytes
    storeFor(transferId).update(transferId, persist) { it.copy(bytesTransferred = bytes, totalBytes = if (total > 0) total else it.totalBytes) }
    onProgress(bytes, total)
    sink?.invoke(
      PROGRESS_EVENT,
      mapOf(
        "transferId" to transferId,
        "kind" to kind.wire,
        "bytesTransferred" to bytes.toDouble(),
        "totalBytes" to total.toDouble()
      )
    )
  }

  /** `HEAD` on a finished `tus` upload returns the committed `X-Outpost-Item-Id` and `ETag`. */
  private fun fetchCommittedItem(uploadUrl: String, protocolRevision: Int): Pair<String?, String?> = try {
    val token = tokenProvider.accessToken(protocolRevision, null)
    val conn = (URL(uploadUrl).openConnection() as HttpURLConnection).apply {
      requestMethod = "HEAD"
      connectTimeout = 15_000
      readTimeout = 15_000
      setRequestProperty("Tus-Resumable", "1.0.0")
      setRequestProperty("Authorization", "Bearer $token")
      setRequestProperty("X-Outpost-Mobile-Protocol", protocolRevision.toString())
    }
    try {
      conn.responseCode
      conn.getHeaderField("X-Outpost-Item-Id") to conn.getHeaderField("ETag")
    } finally {
      conn.disconnect()
    }
  } catch (e: Exception) {
    Log.w(TAG, "could not read committed item for $uploadUrl: ${e.message}")
    null to null
  }

  private fun foreignUploadLocationError() =
    TransferErrorInfo("invalid_upload_location", "The Instance sent an upload address on another server.")

  private fun sendTusDelete(uploadUrl: String, protocolRevision: Int) {
    try {
      val token = tokenProvider.accessToken(protocolRevision, null)
      val conn = (URL(uploadUrl).openConnection() as HttpURLConnection).apply {
        requestMethod = "DELETE"
        connectTimeout = 15_000
        readTimeout = 15_000
        setRequestProperty("Tus-Resumable", "1.0.0")
        setRequestProperty("Authorization", "Bearer $token")
        setRequestProperty("X-Outpost-Mobile-Protocol", protocolRevision.toString())
      }
      try {
        conn.responseCode
      } finally {
        conn.disconnect()
      }
    } catch (e: Exception) {
      Log.w(TAG, "tus DELETE failed for $uploadUrl: ${e.message}")
    }
  }

  private fun deleteLocalBytes(record: TransferRecord) {
    record.stagedPath?.let { File(it).delete() }
    paths.stagedUpload(record.transferId, record.ownerProcess).delete()
    paths.partialDownload(record.transferId).delete()
  }

  // endregion

  private fun now() = System.currentTimeMillis()

  companion object {
    const val STATE_EVENT = "onTransferStateChange"
    const val PROGRESS_EVENT = "onTransferProgress"
    const val CHUNK_4_MIB = 4 * 1024 * 1024
    const val CHUNK_16_MIB = 16 * 1024 * 1024
    private const val BUFFER_BYTES = 64 * 1024
    private const val PERSIST_EVERY_BYTES = 4L * 1024 * 1024
    private const val TERMINAL_RETENTION_MS = 7L * 24 * 60 * 60 * 1000
    private const val TAG = "OutpostTus"

    @Volatile
    private var instance: OutpostTransferManager? = null

    fun get(context: Context): OutpostTransferManager =
      instance ?: synchronized(this) {
        instance ?: OutpostTransferManager(context).also { instance = it }
      }
  }
}

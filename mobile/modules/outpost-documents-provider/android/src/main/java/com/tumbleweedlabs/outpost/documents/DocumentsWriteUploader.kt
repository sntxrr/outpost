package com.tumbleweedlabs.outpost.documents

import android.content.Context
import android.provider.DocumentsContract
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.tumbleweedlabs.outpost.tus.OutpostTransferManager
import com.tumbleweedlabs.outpost.tus.RunOutcome
import com.tumbleweedlabs.outpost.tus.TransferProcess
import com.tumbleweedlabs.outpost.tus.TransferState
import com.tumbleweedlabs.outpost.tus.UploadRequest
import java.io.File
import java.util.concurrent.TimeUnit

/**
 * Abstraction for notifying Android `ContentResolver` about root or folder changes.
 */
interface DocumentsChangeNotifier {
  fun notifyRootsChanged()
  fun notifyChildDocumentsChanged(parentDocumentId: String)
}

class AndroidDocumentsChangeNotifier(
  private val context: Context
) : DocumentsChangeNotifier {
  private val appContext = context.applicationContext
  private val authority: String = "${appContext.packageName}.documents"

  override fun notifyRootsChanged() {
    val rootsUri = DocumentsContract.buildRootsUri(authority)
    appContext.contentResolver.notifyChange(rootsUri, null)
  }

  override fun notifyChildDocumentsChanged(parentDocumentId: String) {
    val childUri = DocumentsContract.buildChildDocumentsUri(authority, parentDocumentId)
    appContext.contentResolver.notifyChange(childUri, null)
  }
}

/**
 * Schedules durable background uploads via WorkManager after `ParcelFileDescriptor.OnCloseListener`
 * fires, so edits finish reliably even if the Outpost main app is closed or offline.
 */
interface DocumentsWriteScheduler {
  fun enqueueUpload(writeId: String)
  fun cancelAll()
}

class WorkManagerDocumentsWriteScheduler(
  private val context: Context
) : DocumentsWriteScheduler {
  private val appContext = context.applicationContext

  override fun enqueueUpload(writeId: String) {
    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.CONNECTED)
      .build()
    val input = Data.Builder()
      .putString(OutpostDocumentsUploadWorker.EXTRA_WRITE_ID, writeId)
      .build()
    val request = OneTimeWorkRequestBuilder<OutpostDocumentsUploadWorker>()
      .setConstraints(constraints)
      .setInputData(input)
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
      .addTag(WORK_TAG)
      .build()

    WorkManager.getInstance(appContext).enqueueUniqueWork(
      QUEUE_UNIQUE_WORK_NAME,
      ExistingWorkPolicy.APPEND_OR_REPLACE,
      request
    )
  }

  override fun cancelAll() {
    WorkManager.getInstance(appContext).cancelAllWorkByTag(WORK_TAG)
  }

  companion object {
    const val WORK_TAG = "outpost-documents-provider-upload"
    private const val QUEUE_UNIQUE_WORK_NAME = "outpost-documents-provider-queue"
  }
}

/**
 * Large-file (`>5 MiB`) `tus` upload bridge into `outpost-tus` under
 * `TransferProcess.FILE_PROVIDER`.
 */
data class DocumentsTusUploadRequest(
  val transferId: String,
  val instanceUrl: String,
  val sourceFile: File,
  val fileName: String,
  val parentId: String?,
  val byteSize: Long,
  val collision: String?,
  val ifMatch: String?,
  val idempotencyKey: String,
  val protocolRevision: Int = DocumentsProviderConstants.DEFAULT_PROTOCOL_REVISION,
  val ownerProcess: TransferProcess = TransferProcess.FILE_PROVIDER
) {
  val sourceUri: String
    get() = "file://${sourceFile.absolutePath.let { if (it.startsWith("/")) it else "/$it" }}"
}

sealed class DocumentsTusUploadOutcome {
  data class Completed(val itemId: String?, val writeETag: String?) : DocumentsTusUploadOutcome()
  data class Conflict(val currentETag: String?) : DocumentsTusUploadOutcome()
  data class NameCollision(val existingName: String? = null) : DocumentsTusUploadOutcome()
  data class StorageJobConflict(val message: String) : DocumentsTusUploadOutcome()
  data class Offline(val message: String) : DocumentsTusUploadOutcome()
  object Unauthenticated : DocumentsTusUploadOutcome()
  data class Failed(val message: String) : DocumentsTusUploadOutcome()
}

interface DocumentsTusUploader {
  fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome
}

/**
 * Production `outpost-tus` uploader running in the `TransferProcess.FILE_PROVIDER`
 * partition. Works with the Outpost main app completely closed and surfaces active
 * transfers in the `FILE_PROVIDER` partition of `OutpostTransferManager`.
 */
class OutpostTusDocumentsUploader(
  private val context: Context
) : DocumentsTusUploader {
  override fun uploadViaTus(request: DocumentsTusUploadRequest): DocumentsTusUploadOutcome {
    val manager = OutpostTransferManager.get(context.applicationContext)
    val uploadRequest = UploadRequest(
      transferId = request.transferId,
      instanceUrl = request.instanceUrl,
      sourceUri = request.sourceUri,
      fileName = request.fileName,
      parentId = request.parentId,
      byteSize = request.byteSize,
      chunkSizeBytes = OutpostTransferManager.CHUNK_4_MIB,
      collision = request.collision,
      ifMatch = request.ifMatch,
      idempotencyKey = request.idempotencyKey,
      requiresUnmeteredNetwork = false,
      protocolRevision = request.protocolRevision,
      ownerProcess = request.ownerProcess
    )
    manager.startUpload(uploadRequest)
    val outcome = manager.runTransfer(
      transferId = request.transferId,
      systemStopped = { false },
      onProgress = { _, _ -> }
    )
    if (outcome == RunOutcome.RETRY) {
      return DocumentsTusUploadOutcome.Offline("Network interrupted during tus upload.")
    }
    val record = manager.coordinator.findPartition(request.transferId)?.second
      ?: return DocumentsTusUploadOutcome.Failed("Transfer record disappeared after run.")
    return when (record.state) {
      TransferState.COMPLETED -> DocumentsTusUploadOutcome.Completed(
        itemId = record.itemId,
        writeETag = DocumentMetadataHelper.normalizedStrongETag(record.etag)
      )
      TransferState.FAILED -> {
        val code = record.error?.code.orEmpty()
        val msg = record.error?.message ?: "tus upload failed."
        when {
          code == "version_conflict" || code == "precondition_failed" || code == "http_412" ->
            DocumentsTusUploadOutcome.Conflict(currentETag = null)
          code == "storage_job_conflict" ->
            DocumentsTusUploadOutcome.StorageJobConflict(msg)
          code == "already_exists" || code == "name_conflict" || code == "http_409" ->
            DocumentsTusUploadOutcome.NameCollision()
          code == "unauthenticated" || code == "http_401" || code == "auth_unavailable" ->
            DocumentsTusUploadOutcome.Unauthenticated
          code == "network_error" || code == "http_408" || code == "http_425" || code == "http_429" ||
            code == "http_500" || code == "http_502" || code == "http_503" || code == "http_504" || code == "http_507" ->
            DocumentsTusUploadOutcome.Offline(msg)
          else -> DocumentsTusUploadOutcome.Failed(msg)
        }
      }
      TransferState.CANCELLED -> DocumentsTusUploadOutcome.Unauthenticated
      else -> DocumentsTusUploadOutcome.Offline("Transfer did not complete yet.")
    }
  }
}

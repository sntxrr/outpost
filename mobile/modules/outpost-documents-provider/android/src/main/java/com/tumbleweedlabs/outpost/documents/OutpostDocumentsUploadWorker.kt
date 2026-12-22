package com.tumbleweedlabs.outpost.documents

import android.content.Context
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Background WorkManager worker that uploads durably staged `OutpostDocumentsProvider`
 * file edits (`<noBackupFilesDir>/outpost-documents-provider/pending-writes/`) via
 * direct upload (`<= 5 MiB`) or `outpost-tus` (`> 5 MiB`, `TransferProcess.FILE_PROVIDER`),
 * completely independently of the Outpost main app lifecycle.
 */
class OutpostDocumentsUploadWorker(
  context: Context,
  params: WorkerParameters
) : Worker(context, params) {
  override fun doWork(): Result {
    val writeId = inputData.getString(EXTRA_WRITE_ID)?.trim().orEmpty()
    if (writeId.isEmpty()) {
      return Result.failure()
    }
    val service = OutpostDocumentsProviderRuntime.get(applicationContext)
    return when (service.processPendingWrite(writeId)) {
      is PendingWriteProcessResult.Succeeded,
      is PendingWriteProcessResult.MatchedRemoteNoDuplicate,
      is PendingWriteProcessResult.UploadedConflictCopy,
      is PendingWriteProcessResult.Discarded -> Result.success()
      is PendingWriteProcessResult.RetryOffline -> Result.retry()
      is PendingWriteProcessResult.Unauthenticated -> Result.failure()
    }
  }

  companion object {
    const val EXTRA_WRITE_ID = "outpost_documents_write_id"
  }
}

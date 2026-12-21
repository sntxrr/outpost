package com.tumbleweedlabs.outpost.tus

import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.os.Build
import android.os.PersistableBundle
import android.util.Log
import androidx.annotation.RequiresApi
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequest
import androidx.work.WorkManager
import androidx.work.workDataOf
import java.util.concurrent.TimeUnit

/**
 * Chooses how a transfer runs in the background:
 * - Android 14+ (API 34): a JobScheduler User-Initiated Data Transfer job
 *   (`setUserInitiated(true)`, needs `RUN_USER_INITIATED_JOBS`).
 * - Below 14, or if the system refuses the UIDT job (for example when it is
 *   scheduled while the app is not visible): a WorkManager worker that runs
 *   as a `dataSync` foreground service.
 */
object TransferScheduler {
  const val EXTRA_TRANSFER_ID = "transferId"
  const val WORK_TAG = "outpost-transfer"
  private const val TAG = "OutpostTus"

  fun uniqueWorkName(transferId: String) = "outpost-transfer-$transferId"

  fun schedule(context: Context, record: TransferRecord) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE && scheduleUserInitiatedJob(context, record)) {
      return
    }
    scheduleWork(context, record)
  }

  @RequiresApi(Build.VERSION_CODES.UPSIDE_DOWN_CAKE)
  private fun scheduleUserInitiatedJob(context: Context, record: TransferRecord): Boolean {
    val scheduler = context.getSystemService(JobScheduler::class.java) ?: return false
    val remaining = (record.totalBytes - record.bytesTransferred).coerceAtLeast(0)
    val builder = JobInfo.Builder(
      TransferHttp.jobIdFor(record.transferId),
      ComponentName(context, OutpostTransferJobService::class.java)
    )
      .setUserInitiated(true)
      .setRequiredNetworkType(
        if (record.requiresUnmeteredNetwork) JobInfo.NETWORK_TYPE_UNMETERED else JobInfo.NETWORK_TYPE_ANY
      )
      .setExtras(PersistableBundle().apply { putString(EXTRA_TRANSFER_ID, record.transferId) })
    if (remaining > 0) {
      if (record.kind == TransferKind.UPLOAD) {
        builder.setEstimatedNetworkBytes(JobInfo.NETWORK_BYTES_UNKNOWN.toLong(), remaining)
      } else {
        builder.setEstimatedNetworkBytes(remaining, JobInfo.NETWORK_BYTES_UNKNOWN.toLong())
      }
    }
    return try {
      scheduler.schedule(builder.build()) == JobScheduler.RESULT_SUCCESS
    } catch (e: RuntimeException) {
      Log.w(TAG, "UIDT job refused for ${record.transferId}, using WorkManager: ${e.message}")
      false
    }
  }

  private fun scheduleWork(context: Context, record: TransferRecord) {
    val request = OneTimeWorkRequest.Builder(OutpostTransferWorker::class.java)
      .setConstraints(
        Constraints.Builder()
          .setRequiredNetworkType(
            if (record.requiresUnmeteredNetwork) NetworkType.UNMETERED else NetworkType.CONNECTED
          )
          .build()
      )
      .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 30, TimeUnit.SECONDS)
      .setInputData(workDataOf(EXTRA_TRANSFER_ID to record.transferId))
      .addTag(WORK_TAG)
      .build()
    WorkManager.getInstance(context)
      .enqueueUniqueWork(uniqueWorkName(record.transferId), ExistingWorkPolicy.REPLACE, request)
  }

  fun cancel(context: Context, transferId: String) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      context.getSystemService(JobScheduler::class.java)?.cancel(TransferHttp.jobIdFor(transferId))
    }
    WorkManager.getInstance(context).cancelUniqueWork(uniqueWorkName(transferId))
  }

  fun cancelAll(context: Context, transferIds: List<String>) {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      val scheduler = context.getSystemService(JobScheduler::class.java)
      transferIds.forEach { scheduler?.cancel(TransferHttp.jobIdFor(it)) }
      // Jobs whose records were already lost still belong to this service.
      scheduler?.allPendingJobs
        ?.filter { it.service.className == OutpostTransferJobService::class.java.name }
        ?.forEach { scheduler.cancel(it.id) }
    }
    WorkManager.getInstance(context).cancelAllWorkByTag(WORK_TAG)
  }
}

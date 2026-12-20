package com.tumbleweedlabs.outpost.tus

import android.content.Context
import android.content.pm.ServiceInfo
import android.os.Build
import android.util.Log
import androidx.work.ForegroundInfo
import androidx.work.Worker
import androidx.work.WorkerParameters

/**
 * Below Android 14 (no UIDT jobs), runs a transfer as a WorkManager worker
 * promoted to a `dataSync` foreground service.
 */
class OutpostTransferWorker(context: Context, params: WorkerParameters) : Worker(context, params) {
  private val transferId = params.inputData.getString(TransferScheduler.EXTRA_TRANSFER_ID)

  override fun getForegroundInfo(): ForegroundInfo = foregroundInfo(0, 0)

  private fun foregroundInfo(bytes: Long, total: Long): ForegroundInfo {
    val id = transferId ?: "unknown"
    val record = OutpostTransferManager.get(applicationContext).store.get(id)
    val notification = TransferNotifications.build(applicationContext, record, bytes, total)
    return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      ForegroundInfo(TransferNotifications.notificationId(id), notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
    } else {
      ForegroundInfo(TransferNotifications.notificationId(id), notification)
    }
  }

  override fun doWork(): Result {
    val id = transferId ?: return Result.failure()
    var promoted = false
    try {
      setForegroundAsync(foregroundInfo(0, 0)).get()
      promoted = true
    } catch (e: Exception) {
      // Android 12+ may refuse a foreground start from the background; the
      // transfer still runs as ordinary work and resumes from its offset if stopped.
      Log.w("OutpostTus", "could not promote transfer $id to a foreground service: ${e.message}")
    }
    var lastPercent = -1
    val outcome = OutpostTransferManager.get(applicationContext).runTransfer(id, { isStopped }) { bytes, total ->
      val percent = if (total > 0) ((bytes * 100) / total).toInt() else -1
      // Only a promoted worker owns a foreground notification to update.
      if (promoted && percent != lastPercent && !isStopped) {
        lastPercent = percent
        runCatching { setForegroundAsync(foregroundInfo(bytes, total)) }
      }
    }
    return if (outcome == RunOutcome.RETRY) Result.retry() else Result.success()
  }

  override fun onStopped() {
    transferId?.let { OutpostTransferManager.get(applicationContext).shouldReschedule(it) }
    super.onStopped()
  }
}

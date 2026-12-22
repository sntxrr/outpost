package com.tumbleweedlabs.outpost.tus

import android.app.job.JobParameters
import android.app.job.JobService
import android.os.Build
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger

/** Runs User-Initiated Data Transfer jobs (Android 14+) for uploads and offline downloads. */
class OutpostTransferJobService : JobService() {
  private val threadIndex = AtomicInteger(1)
  private val executor = Executors.newFixedThreadPool(4) { runnable ->
    Thread(runnable, "outpost-tus-job-${threadIndex.getAndIncrement()}").apply {
      isDaemon = true
    }
  }
  private val stopFlags = ConcurrentHashMap<String, AtomicBoolean>()

  override fun onStartJob(params: JobParameters): Boolean {
    val transferId = params.extras.getString(TransferScheduler.EXTRA_TRANSFER_ID) ?: return false
    val manager = OutpostTransferManager.get(this)
    val record = manager.store.get(transferId)
    val notificationId = TransferNotifications.notificationId(transferId)
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
      // UIDT jobs must post their notification right away.
      setNotification(
        params,
        notificationId,
        TransferNotifications.build(this, record),
        JOB_END_NOTIFICATION_POLICY_REMOVE
      )
    }
    val stopFlag = AtomicBoolean(false)
    stopFlags[transferId] = stopFlag
    executor.execute {
      var lastPercent = -1
      val outcome = manager.runTransfer(transferId, { stopFlag.get() }) { bytes, total ->
        val percent = if (total > 0) ((bytes * 100) / total).toInt() else -1
        // After onStopJob the job is no longer ours: JobScheduler rejects further updates.
        if (percent != lastPercent && !stopFlag.get() && Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
          lastPercent = percent
          runCatching {
            setNotification(
              params,
              notificationId,
              TransferNotifications.build(this, record, bytes, total),
              JOB_END_NOTIFICATION_POLICY_REMOVE
            )
            if (record?.kind == TransferKind.UPLOAD) {
              updateTransferredNetworkBytes(params, 0, bytes)
            } else {
              updateTransferredNetworkBytes(params, bytes, 0)
            }
          }
        }
      }
      stopFlags.remove(transferId, stopFlag)
      if (!stopFlag.get()) {
        jobFinished(params, outcome == RunOutcome.RETRY)
      }
    }
    return true
  }

  override fun onStopJob(params: JobParameters): Boolean {
    val transferId = params.extras.getString(TransferScheduler.EXTRA_TRANSFER_ID) ?: return false
    stopFlags[transferId]?.set(true)
    return OutpostTransferManager.get(this).shouldReschedule(transferId)
  }

  override fun onDestroy() {
    executor.shutdown()
    super.onDestroy()
  }
}

package com.tumbleweedlabs.outpost.tus

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build

/** The ongoing notification Android requires for UIDT jobs and dataSync foreground workers. */
object TransferNotifications {
  private const val CHANNEL_ID = "outpost-transfers"

  private fun ensureChannel(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    if (manager.getNotificationChannel(CHANNEL_ID) != null) return
    manager.createNotificationChannel(
      NotificationChannel(CHANNEL_ID, "Uploads and offline files", NotificationManager.IMPORTANCE_LOW).apply {
        description = "Shows Drive uploads and Available Offline downloads in progress."
        setShowBadge(false)
      }
    )
  }

  fun notificationId(transferId: String): Int = TransferHttp.jobIdFor(transferId)

  fun build(context: Context, record: TransferRecord?, bytes: Long = 0, total: Long = 0): Notification {
    ensureChannel(context)
    val title = when (record?.kind) {
      TransferKind.DOWNLOAD -> "Saving for offline"
      else -> record?.fileName?.let { "Uploading $it" } ?: "Uploading to Drive"
    }
    val builder = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      Notification.Builder(context, CHANNEL_ID)
    } else {
      @Suppress("DEPRECATION")
      Notification.Builder(context)
    }
    val percent = if (total > 0) ((bytes * 100) / total).toInt().coerceIn(0, 100) else 0
    return builder
      .setContentTitle(title)
      // Status-bar icons must be monochrome with transparency; the launcher icon is not.
      .setSmallIcon(
        if (record?.kind == TransferKind.DOWNLOAD) android.R.drawable.stat_sys_download else android.R.drawable.stat_sys_upload
      )
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setCategory(Notification.CATEGORY_PROGRESS)
      .setProgress(100, percent, total <= 0)
      .build()
  }
}

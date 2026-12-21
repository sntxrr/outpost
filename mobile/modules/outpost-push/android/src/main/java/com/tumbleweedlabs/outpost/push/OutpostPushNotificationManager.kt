package com.tumbleweedlabs.outpost.push

import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

data class ActiveDeliveredNotification(
  val tag: String?,
  val id: Int,
  val reference: String?,
  val collapseId: String?,
  val extras: Map<String, Any?> = emptyMap()
)

/**
 * Narrow interface around Android `NotificationManager` / `NotificationManagerCompat`
 * so message processing, hydration replacement, dismissal, and active-notification
 * sweeping are 100% unit-testable on the JVM.
 */
interface PushNotificationPresenter {
  fun ensureChannels()
  fun postNotification(
    collapseId: String,
    payload: PushNotificationPayload,
    onlyAlertOnce: Boolean
  )
  fun cancelNotification(collapseId: String, id: Int = OutpostPushExtras.FIXED_NOTIFICATION_ID)
  fun cancelAllNotifications()
  fun listActiveNotifications(): List<ActiveDeliveredNotification>
  fun isNotificationActive(
    collapseId: String,
    id: Int = OutpostPushExtras.FIXED_NOTIFICATION_ID
  ): Boolean = listActiveNotifications().any { (it.tag == collapseId || it.collapseId == collapseId) && it.id == id }
}

class AndroidPushNotificationPresenter(
  private val context: Context,
  private val clock: () -> Long = { System.currentTimeMillis() }
) : PushNotificationPresenter {

  private val appContext: Context = context.applicationContext

  override fun ensureChannels() {
    OutpostPushChannels.ensureChannels(appContext)
  }

  override fun postNotification(
    collapseId: String,
    payload: PushNotificationPayload,
    onlyAlertOnce: Boolean
  ) {
    ensureChannels()
    val stampedPayload = if (payload.postedAtMs != null) payload else payload.copy(postedAtMs = clock())
    val channelId = OutpostPushChannels.channelIdForEventType(stampedPayload.eventType)
    val extrasBundle = stampedPayload.toAndroidBundle()

    val launchIntent = buildTapIntent(stampedPayload)
    val pendingIntent = if (launchIntent != null) {
      val requestCode = (collapseId.hashCode() and 0x7fffffff)
      PendingIntent.getActivity(
        appContext,
        requestCode,
        launchIntent,
        PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
      )
    } else {
      null
    }

    val title = stampedPayload.title?.takeIf { it.isNotBlank() }
      ?: OutpostPushExtras.fallbackTitle(stampedPayload.eventType)
    val body = stampedPayload.body?.takeIf { it.isNotBlank() }
      ?: if (stampedPayload.isFallback) OutpostPushExtras.FALLBACK_BODY_OPEN else ""

    val builder = NotificationCompat.Builder(appContext, channelId)
      .setSmallIcon(OutpostPushChannels.resolveSmallIconResId(appContext, stampedPayload.eventType))
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setAutoCancel(true)
      .setOnlyAlertOnce(onlyAlertOnce)
      .setPriority(
        if (channelId == OutpostPushChannels.CHANNEL_MAIL) {
          NotificationCompat.PRIORITY_DEFAULT
        } else {
          NotificationCompat.PRIORITY_HIGH
        }
      )
      .setCategory(categoryForEventType(stampedPayload.eventType))
      .addExtras(extrasBundle)

    if (pendingIntent != null) {
      builder.setContentIntent(pendingIntent)
    }

    try {
      NotificationManagerCompat.from(appContext)
        .notify(collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID, builder.build())
    } catch (_: SecurityException) {
      // POST_NOTIFICATIONS denied on Android 13+; degrade cleanly without crashing.
    }
  }

  override fun cancelNotification(collapseId: String, id: Int) {
    NotificationManagerCompat.from(appContext).cancel(collapseId, id)
  }

  override fun cancelAllNotifications() {
    NotificationManagerCompat.from(appContext).cancelAll()
  }

  override fun listActiveNotifications(): List<ActiveDeliveredNotification> {
    val manager = appContext.getSystemService(NotificationManager::class.java) ?: return emptyList()
    val active = runCatching { manager.activeNotifications }.getOrNull() ?: return emptyList()
    return active.map { sbn ->
      val extras = sbn.notification?.extras
      val reference = extras?.getString(OutpostPushExtras.REFERENCE)?.trim()?.takeIf { it.isNotEmpty() }
      val collapseId = extras?.getString(OutpostPushExtras.COLLAPSE_ID)?.trim()?.takeIf { it.isNotEmpty() }
        ?: sbn.tag?.trim()?.takeIf { it.isNotEmpty() }
      ActiveDeliveredNotification(
        tag = sbn.tag,
        id = sbn.id,
        reference = reference,
        collapseId = collapseId
      )
    }
  }

  private fun buildTapIntent(payload: PushNotificationPayload): Intent? {
    val launch = appContext.packageManager?.getLaunchIntentForPackage(appContext.packageName) ?: return null
    launch.addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP)
    payload.writeToIntent(launch)
    return launch
  }

  private fun categoryForEventType(eventType: String?): String = when (OutpostPushExtras.normalizeEventType(eventType)) {
    OutpostPushExtras.EVENT_CALENDAR_REMINDER,
    OutpostPushExtras.EVENT_TASK_REMINDER -> NotificationCompat.CATEGORY_REMINDER
    else -> NotificationCompat.CATEGORY_EMAIL
  }
}

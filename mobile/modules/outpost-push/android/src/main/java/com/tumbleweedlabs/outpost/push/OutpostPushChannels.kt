package com.tumbleweedlabs.outpost.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.content.Context
import android.os.Build

data class PushChannelSpec(
  val id: String,
  val name: String,
  val description: String,
  val importance: Int,
  val showBadge: Boolean = true
)

/**
 * Manages the four Wave 4 Android Notification Channels (**Mail**, **Follow-up
 * Reminders**, **Calendar**, **Tasks**) without touching Wave 1's
 * `Waiting to send` channel (`outpost-waiting-mail-send`) or Drive's
 * `outpost-transfers` channel.
 */
object OutpostPushChannels {
  const val CHANNEL_MAIL = "outpost_mail"
  const val CHANNEL_MAIL_FOLLOWUP = "outpost_mail_followup"
  const val CHANNEL_CALENDAR = "outpost_calendar"
  const val CHANNEL_TASKS = "outpost_tasks"
  /**
   * Low-visibility background channel created lazily ONLY on Android < 12 when
   * WorkManager runs an expedited hydration job as a short foreground service
   * (`getForegroundInfo`), keeping it off the 4 user-facing alert channels.
   */
  const val CHANNEL_EXPEDITED_SYNC_PRE_S = "outpost_push_sync"

  // Importance values match NotificationManager.IMPORTANCE_MIN (1),
  // IMPORTANCE_DEFAULT (3), and IMPORTANCE_HIGH (4) without relying on Android
  // framework stubs during JVM unit tests.
  const val IMPORTANCE_MIN = 1
  const val IMPORTANCE_DEFAULT = 3
  const val IMPORTANCE_HIGH = 4

  val ALL_SPECS: List<PushChannelSpec> = listOf(
    PushChannelSpec(
      id = CHANNEL_MAIL,
      name = "Mail",
      description = "New Inbox email alerts.",
      importance = IMPORTANCE_DEFAULT,
      showBadge = true
    ),
    PushChannelSpec(
      id = CHANNEL_MAIL_FOLLOWUP,
      name = "Follow-up Reminders",
      description = "Due email follow-up reminders.",
      importance = IMPORTANCE_HIGH,
      showBadge = true
    ),
    PushChannelSpec(
      id = CHANNEL_CALENDAR,
      name = "Calendar",
      description = "Calendar event reminders.",
      importance = IMPORTANCE_HIGH,
      showBadge = true
    ),
    PushChannelSpec(
      id = CHANNEL_TASKS,
      name = "Tasks",
      description = "Task reminders.",
      importance = IMPORTANCE_HIGH,
      showBadge = true
    )
  )

  fun channelIdForEventType(eventType: String?): String = when (OutpostPushExtras.normalizeEventType(eventType)) {
    OutpostPushExtras.EVENT_MAIL_FOLLOWUP -> CHANNEL_MAIL_FOLLOWUP
    OutpostPushExtras.EVENT_CALENDAR_REMINDER -> CHANNEL_CALENDAR
    OutpostPushExtras.EVENT_TASK_REMINDER -> CHANNEL_TASKS
    else -> CHANNEL_MAIL
  }

  /**
   * Creates any missing push channels via an injectable creator (for JVM tests).
   * Never deletes or modifies unrelated channels such as Wave 1's `Waiting to send`.
   */
  fun ensureChannels(
    existingChannelIds: Set<String>,
    createChannel: (PushChannelSpec) -> Unit
  ): List<PushChannelSpec> {
    val created = mutableListOf<PushChannelSpec>()
    for (spec in ALL_SPECS) {
      if (!existingChannelIds.contains(spec.id)) {
        createChannel(spec)
        created.add(spec)
      }
    }
    return created
  }

  fun ensureChannels(context: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val manager = context.getSystemService(NotificationManager::class.java) ?: return
    val existingIds = manager.notificationChannels?.map { it.id }?.toSet() ?: emptySet()
    ensureChannels(existingIds) { spec ->
      val channel = NotificationChannel(spec.id, spec.name, spec.importance).apply {
        description = spec.description
        setShowBadge(spec.showBadge)
      }
      manager.createNotificationChannel(channel)
    }
  }

  /**
   * Creates the `IMPORTANCE_MIN`, no-badge sync channel lazily on Android 8–11
   * when WorkManager calls `getForegroundInfo()` for expedited work so the
   * transient foreground-service entry never duplicates a user-facing alert on
   * the Mail / Follow-up Reminders / Calendar / Tasks channels.
   */
  fun ensureExpeditedSyncChannel(context: Context): String {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      val manager = context.getSystemService(NotificationManager::class.java)
      if (manager != null && manager.getNotificationChannel(CHANNEL_EXPEDITED_SYNC_PRE_S) == null) {
        val channel = NotificationChannel(
          CHANNEL_EXPEDITED_SYNC_PRE_S,
          "Notification updates",
          NotificationManager.IMPORTANCE_MIN
        ).apply {
          description = "Background updates for incoming notifications."
          setShowBadge(false)
        }
        manager.createNotificationChannel(channel)
      }
    }
    return CHANNEL_EXPEDITED_SYNC_PRE_S
  }

  fun resolveSmallIconResId(context: Context, eventType: String?): Int {
    val res = context.resources
    val pkg = context.packageName
    for (name in listOf("notification_icon", "ic_notification")) {
      val id = res.getIdentifier(name, "drawable", pkg)
      if (id != 0) return id
    }
    return when (OutpostPushExtras.normalizeEventType(eventType)) {
      OutpostPushExtras.EVENT_CALENDAR_REMINDER,
      OutpostPushExtras.EVENT_TASK_REMINDER -> android.R.drawable.ic_popup_reminder
      else -> android.R.drawable.ic_dialog_email
    }
  }
}

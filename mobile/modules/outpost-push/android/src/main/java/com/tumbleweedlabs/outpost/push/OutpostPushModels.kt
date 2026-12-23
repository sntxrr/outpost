package com.tumbleweedlabs.outpost.push

import android.content.Intent
import android.os.Bundle
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone

/**
 * Canonical constants, wire models, and notification extras mappings for Android
 * zero-content push notifications (Spec #1161 / Ticket #1174).
 */
object OutpostPushExtras {
  const val REFERENCE = "reference"
  const val COLLAPSE_ID = "collapse_id"
  const val OUTPOST_TAG = "outpost_tag"
  const val URL = "url"
  const val EVENT_TYPE = "event_type"
  const val TARGET_KIND = "target_kind"
  const val TARGET_ID = "target_id"
  const val OCCURRENCE = "occurrence"

  const val TITLE = "title"
  const val BODY = "body"
  const val IS_FALLBACK = "is_fallback"
  const val NOTIFICATION_ID = "notification_id"
  const val POSTED_AT_MS = "posted_at_ms"
  const val MARKER_OUTPOST_PUSH = "outpost_push_notification"
  const val MARKER_CONSUMED = "outpost_push_consumed"

  const val FIXED_NOTIFICATION_ID = 1001
  const val FAST_PATH_TIMEOUT_MS = 3_000L
  const val CACHED_TOKEN_INSPECT_TIMEOUT_MS = 500L
  const val SERVICE_SILENT_OP_TIMEOUT_MS = 10_000L
  const val BACKGROUND_REFRESH_LOCK_TIMEOUT_MS = 3_000L
  const val HYDRATION_HTTP_TIMEOUT_MS = 8_000
  const val STATUS_BATCH_LIMIT = 200
  const val MOBILE_PROTOCOL_REVISION = 1
  const val BUFFERED_CHALLENGE_TTL_MS = 300_000L

  const val REASON_FIREBASE_NOT_CONFIGURED = "firebase_not_configured"
  const val REASON_TOKEN_FETCH_FAILED = "token_fetch_failed"

  const val OP_NOTIFY = "notify"
  const val OP_DISMISS = "dismiss"
  const val OP_SWEEP = "sweep"
  const val OP_CHALLENGE = "challenge"

  const val TRIGGER_PUSH_NEW_MAIL = "push_new_mail"

  const val EVENT_MAIL = "mail"
  const val EVENT_MAIL_FOLLOWUP = "mail_followup"
  const val EVENT_CALENDAR_REMINDER = "calendar_reminder"
  const val EVENT_TASK_REMINDER = "task_reminder"

  const val FALLBACK_BODY_OPEN = "Open Outpost to view."
  const val FALLBACK_BODY_SIGN_IN = "Sign in to view."

  val VALID_EVENT_TYPES = setOf(
    EVENT_MAIL,
    EVENT_MAIL_FOLLOWUP,
    EVENT_CALENDAR_REMINDER,
    EVENT_TASK_REMINDER
  )

  fun normalizeEventType(raw: String?): String? {
    val trimmed = raw?.trim()?.takeIf { it.isNotEmpty() } ?: return null
    return if (VALID_EVENT_TYPES.contains(trimmed)) trimmed else null
  }

  /**
   * Normalizes server `PushNotificationDetail.target_kind` (`mail_message`,
   * `mail_thread`, `mail_followup`, `calendar_event`, `task`) into the JS
   * `PushTargetKind` union (`mail`, `mail_followup`, `calendar`, `task`).
   */
  fun normalizeTargetKind(raw: String?, eventType: String? = null): String? {
    return when (raw?.trim()) {
      "mail", "mail_message", "mail_thread" -> "mail"
      "mail_followup" -> "mail_followup"
      "calendar", "calendar_event" -> "calendar"
      "task" -> "task"
      else -> when (normalizeEventType(eventType)) {
        EVENT_MAIL -> "mail"
        EVENT_MAIL_FOLLOWUP -> "mail_followup"
        EVENT_CALENDAR_REMINDER -> "calendar"
        EVENT_TASK_REMINDER -> "task"
        else -> null
      }
    }
  }

  fun fallbackTitle(eventType: String?): String = when (normalizeEventType(eventType)) {
    EVENT_MAIL_FOLLOWUP -> "Follow-up reminder"
    EVENT_CALENDAR_REMINDER -> "Calendar reminder"
    EVENT_TASK_REMINDER -> "Task reminder"
    else -> "New mail"
  }

  fun fallbackUrl(eventType: String?): String = when (normalizeEventType(eventType)) {
    EVENT_MAIL_FOLLOWUP -> "/mail?view=follow_ups"
    EVENT_CALENDAR_REMINDER -> "/calendar"
    EVENT_TASK_REMINDER -> "/tasks"
    else -> "/mail"
  }

  fun sanitizeAppUrl(raw: String?, fallbackEventType: String? = null): String {
    val trimmed = raw?.trim()
    if (trimmed.isNullOrEmpty() || !trimmed.startsWith("/") || trimmed.startsWith("//") || trimmed.startsWith("/\\")) {
      return fallbackUrl(fallbackEventType)
    }
    return trimmed
  }

  fun formatIso8601Utc(epochMs: Long): String {
    val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
    fmt.timeZone = TimeZone.getTimeZone("UTC")
    return fmt.format(Date(epochMs))
  }

  fun isValidSha256Hex(raw: String): Boolean {
    if (raw.length != 64) return false
    for (ch in raw) {
      val ok = (ch in '0'..'9') || (ch in 'a'..'f')
      if (!ok) return false
    }
    return true
  }
}

/**
 * Structured payload carried in `NotificationCompat.Builder.addExtras(...)`,
 * tap `PendingIntent`s, foreground alerts, and tap events.
 */
data class PushNotificationPayload(
  val reference: String? = null,
  val collapseId: String? = null,
  val outpostTag: String? = null,
  val url: String? = null,
  val eventType: String? = null,
  val targetKind: String? = null,
  val targetId: String? = null,
  val occurrence: String? = null,
  val title: String? = null,
  val body: String? = null,
  val isFallback: Boolean = false,
  val postedAtMs: Long? = null
) {
  /**
   * Exact extras map written into BOTH `NotificationCompat.Builder.addExtras(...)`
   * and the tap `PendingIntent`. Always includes the 8 canonical keys when present.
   */
  fun toExtrasMap(): Map<String, Any?> = buildMap {
    put(OutpostPushExtras.MARKER_OUTPOST_PUSH, true)
    put(OutpostPushExtras.IS_FALLBACK, isFallback)
    reference?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.REFERENCE, it) }
    collapseId?.takeIf { it.isNotEmpty() }?.let {
      put(OutpostPushExtras.COLLAPSE_ID, it)
      put(OutpostPushExtras.NOTIFICATION_ID, it)
    }
    outpostTag?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.OUTPOST_TAG, it) }
    url?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.URL, it) }
    eventType?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.EVENT_TYPE, it) }
    targetKind?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.TARGET_KIND, it) }
    targetId?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.TARGET_ID, it) }
    occurrence?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.OCCURRENCE, it) }
    title?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.TITLE, it) }
    body?.takeIf { it.isNotEmpty() }?.let { put(OutpostPushExtras.BODY, it) }
    postedAtMs?.let { put(OutpostPushExtras.POSTED_AT_MS, it) }
  }

  fun toAndroidBundle(): Bundle = Bundle().apply {
    putBoolean(OutpostPushExtras.MARKER_OUTPOST_PUSH, true)
    putBoolean(OutpostPushExtras.IS_FALLBACK, isFallback)
    reference?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.REFERENCE, it) }
    collapseId?.takeIf { it.isNotEmpty() }?.let {
      putString(OutpostPushExtras.COLLAPSE_ID, it)
      putString(OutpostPushExtras.NOTIFICATION_ID, it)
    }
    outpostTag?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.OUTPOST_TAG, it) }
    url?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.URL, it) }
    eventType?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.EVENT_TYPE, it) }
    targetKind?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.TARGET_KIND, it) }
    targetId?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.TARGET_ID, it) }
    occurrence?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.OCCURRENCE, it) }
    title?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.TITLE, it) }
    body?.takeIf { it.isNotEmpty() }?.let { putString(OutpostPushExtras.BODY, it) }
    postedAtMs?.let { putLong(OutpostPushExtras.POSTED_AT_MS, it) }
  }

  fun writeToIntent(intent: Intent) {
    intent.putExtras(toAndroidBundle())
  }

  fun toJsEventMap(): MutableMap<String, Any?> = mutableMapOf<String, Any?>(
    "reference" to reference,
    "collapseId" to collapseId,
    "outpostTag" to outpostTag,
    "url" to url,
    "eventType" to eventType,
    "targetKind" to targetKind,
    "targetId" to targetId,
    "occurrence" to occurrence,
    "title" to title,
    "body" to body,
    "isFallback" to isFallback
  )

  companion object {
    fun fromExtrasMap(map: Map<String, Any?>): PushNotificationPayload? {
      val isMarker = map[OutpostPushExtras.MARKER_OUTPOST_PUSH] as? Boolean ?: false
      val ref = (map[OutpostPushExtras.REFERENCE] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      val collapse = (map[OutpostPushExtras.COLLAPSE_ID] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      val url = (map[OutpostPushExtras.URL] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      if (!isMarker && ref == null && collapse == null && url == null) {
        return null
      }
      val eventType = OutpostPushExtras.normalizeEventType(map[OutpostPushExtras.EVENT_TYPE] as? String)
      return PushNotificationPayload(
        reference = ref,
        collapseId = collapse,
        outpostTag = (map[OutpostPushExtras.OUTPOST_TAG] as? String)?.trim()?.takeIf { it.isNotEmpty() },
        url = url,
        eventType = eventType,
        targetKind = OutpostPushExtras.normalizeTargetKind(map[OutpostPushExtras.TARGET_KIND] as? String, eventType),
        targetId = (map[OutpostPushExtras.TARGET_ID] as? String)?.trim()?.takeIf { it.isNotEmpty() },
        occurrence = (map[OutpostPushExtras.OCCURRENCE] as? String)?.trim()?.takeIf { it.isNotEmpty() },
        title = (map[OutpostPushExtras.TITLE] as? String)?.takeIf { it.isNotEmpty() },
        body = (map[OutpostPushExtras.BODY] as? String)?.takeIf { it.isNotEmpty() },
        isFallback = map[OutpostPushExtras.IS_FALLBACK] as? Boolean ?: false,
        postedAtMs = (map[OutpostPushExtras.POSTED_AT_MS] as? Number)?.toLong()
      )
    }

    fun fromBundle(bundle: Bundle?): PushNotificationPayload? {
      if (bundle == null) return null
      if (!bundle.getBoolean(OutpostPushExtras.MARKER_OUTPOST_PUSH, false)) {
        return null
      }
      val eventType = OutpostPushExtras.normalizeEventType(bundle.getString(OutpostPushExtras.EVENT_TYPE))
      val postedAt = if (bundle.containsKey(OutpostPushExtras.POSTED_AT_MS)) {
        bundle.getLong(OutpostPushExtras.POSTED_AT_MS)
      } else {
        null
      }
      return PushNotificationPayload(
        reference = bundle.getString(OutpostPushExtras.REFERENCE)?.trim()?.takeIf { it.isNotEmpty() },
        collapseId = bundle.getString(OutpostPushExtras.COLLAPSE_ID)?.trim()?.takeIf { it.isNotEmpty() },
        outpostTag = bundle.getString(OutpostPushExtras.OUTPOST_TAG)?.trim()?.takeIf { it.isNotEmpty() },
        url = bundle.getString(OutpostPushExtras.URL)?.trim()?.takeIf { it.isNotEmpty() },
        eventType = eventType,
        targetKind = OutpostPushExtras.normalizeTargetKind(bundle.getString(OutpostPushExtras.TARGET_KIND), eventType),
        targetId = bundle.getString(OutpostPushExtras.TARGET_ID)?.trim()?.takeIf { it.isNotEmpty() },
        occurrence = bundle.getString(OutpostPushExtras.OCCURRENCE)?.trim()?.takeIf { it.isNotEmpty() },
        title = bundle.getString(OutpostPushExtras.TITLE)?.takeIf { it.isNotEmpty() },
        body = bundle.getString(OutpostPushExtras.BODY)?.takeIf { it.isNotEmpty() },
        isFallback = bundle.getBoolean(OutpostPushExtras.IS_FALLBACK, false),
        postedAtMs = postedAt
      )
    }

    fun fallback(
      reference: String?,
      collapseId: String?,
      eventType: String?,
      body: String = OutpostPushExtras.FALLBACK_BODY_OPEN
    ): PushNotificationPayload {
      val normalizedEvent = OutpostPushExtras.normalizeEventType(eventType)
      return PushNotificationPayload(
        reference = reference?.trim()?.takeIf { it.isNotEmpty() },
        collapseId = collapseId?.trim()?.takeIf { it.isNotEmpty() },
        outpostTag = null,
        url = OutpostPushExtras.fallbackUrl(normalizedEvent),
        eventType = normalizedEvent,
        targetKind = OutpostPushExtras.normalizeTargetKind(null, normalizedEvent),
        targetId = null,
        occurrence = null,
        title = OutpostPushExtras.fallbackTitle(normalizedEvent),
        body = body,
        isFallback = true
      )
    }
  }
}

/**
 * Parsed response from `GET /api/v1/push/notifications/{reference}`.
 */
data class PushNotificationDetail(
  val eventType: String,
  val reference: String?,
  val collapseId: String?,
  val outpostTag: String?,
  val targetKind: String?,
  val targetId: String?,
  val occurrence: String?,
  val title: String,
  val body: String,
  val url: String,
  val resolved: Boolean
) {
  fun toPayload(fallbackReference: String?, fallbackCollapseId: String?): PushNotificationPayload {
    return PushNotificationPayload(
      reference = reference ?: fallbackReference,
      collapseId = collapseId ?: fallbackCollapseId,
      outpostTag = outpostTag,
      url = url,
      eventType = eventType,
      targetKind = targetKind,
      targetId = targetId,
      occurrence = occurrence,
      title = title,
      body = body,
      isFallback = false
    )
  }

  companion object {
    fun fromJson(
      json: JSONObject,
      fallbackEventType: String?,
      fallbackReference: String?,
      fallbackCollapseId: String?
    ): PushNotificationDetail {
      val rawEventType = json.optString("event_type", "").takeIf { it.isNotBlank() }
        ?: json.optString("type", "").takeIf { it.isNotBlank() }
        ?: fallbackEventType
      val normalizedEvent = OutpostPushExtras.normalizeEventType(rawEventType) ?: OutpostPushExtras.EVENT_MAIL
      val rawTargetKind = json.optString("target_kind", "").takeIf { it.isNotBlank() }
      val targetKind = OutpostPushExtras.normalizeTargetKind(rawTargetKind, normalizedEvent)
      val targetId = json.optString("target_id", "").takeIf { it.isNotBlank() }
        ?: json.optString("id", "").takeIf { it.isNotBlank() }
      val title = json.optString("title", "").trim().ifEmpty { OutpostPushExtras.fallbackTitle(normalizedEvent) }
      val body = json.optString("body", "").trim()
      val url = OutpostPushExtras.sanitizeAppUrl(json.optString("url", ""), normalizedEvent)
      val tag = json.optString("tag", "").trim().takeIf { it.isNotEmpty() }
      val ref = json.optString("reference", "").trim().takeIf { it.isNotEmpty() } ?: fallbackReference
      val collapse = json.optString("collapse_id", "").trim().takeIf { it.isNotEmpty() } ?: fallbackCollapseId
      val occurrence = json.optString("occurrence", "").trim().takeIf { it.isNotEmpty() }
      val resolved = json.optBoolean("resolved", false)

      return PushNotificationDetail(
        eventType = normalizedEvent,
        reference = ref,
        collapseId = collapse,
        outpostTag = tag,
        targetKind = targetKind,
        targetId = targetId,
        occurrence = occurrence,
        title = title,
        body = body,
        url = url,
        resolved = resolved
      )
    }
  }
}

data class PendingChallengeContext(
  val deviceId: String,
  val instanceIdHash: String,
  val deviceToken: String
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("deviceId", deviceId)
    put("instanceIdHash", instanceIdHash.trim().lowercase(Locale.US))
    put("deviceToken", deviceToken)
  }

  companion object {
    fun fromJson(json: JSONObject): PendingChallengeContext? {
      val deviceId = json.optString("deviceId", "").trim()
      val instanceIdHash = json.optString("instanceIdHash", "").trim().lowercase(Locale.US)
      val deviceToken = json.optString("deviceToken", "").trim()
      if (deviceId.isEmpty() || instanceIdHash.isEmpty() || deviceToken.isEmpty()) return null
      return PendingChallengeContext(deviceId, instanceIdHash, deviceToken)
    }

    fun fromMap(map: Map<String, Any?>?): PendingChallengeContext? {
      if (map == null) return null
      val deviceId = (map["deviceId"] as? String)?.trim() ?: return null
      val instanceIdHash = (map["instanceIdHash"] as? String)?.trim()?.lowercase(Locale.US) ?: return null
      val deviceToken = (map["deviceToken"] as? String)?.trim() ?: return null
      if (deviceId.isEmpty() || instanceIdHash.isEmpty() || deviceToken.isEmpty()) return null
      return PendingChallengeContext(deviceId, instanceIdHash, deviceToken)
    }
  }
}

data class SweepDeliveredResult(
  val status: String,
  val checkedCount: Int,
  val removedCount: Int,
  val badge: Int? = null,
  val message: String? = null
) {
  fun toMap(): Map<String, Any?> = buildMap {
    put("status", status)
    put("checkedCount", checkedCount)
    put("removedCount", removedCount)
    put("badge", badge)
    if (message != null) put("message", message)
  }
}

data class NotificationTapEvent(
  val payload: PushNotificationPayload,
  val notificationId: String?,
  val launchMode: String,
  val tappedAt: String
) {
  fun toMap(): Map<String, Any?> = payload.toJsEventMap().apply {
    put("notificationId", notificationId ?: payload.collapseId)
    put("launchMode", launchMode)
    put("tappedAt", tappedAt)
  }
}

data class ForegroundPushAlertEvent(
  val payload: PushNotificationPayload,
  val receivedAt: String
) {
  fun toMap(): Map<String, Any?> = payload.toJsEventMap().apply {
    put("receivedAt", receivedAt)
  }
}

data class ChallengeVerifiedEvent(
  val deviceId: String,
  val verifiedAt: String
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "deviceId" to deviceId,
    "verifiedAt" to verifiedAt
  )
}

data class PushTokenEvent(
  val platform: String = "android",
  val token: String,
  val apnsEnvironment: String? = null
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "platform" to platform,
    "token" to token,
    "apnsEnvironment" to apnsEnvironment
  )
}

sealed class PushTokenFetchResult {
  data class Ok(val token: String) : PushTokenFetchResult()
  data class Unavailable(
    val reason: String,
    val permanent: Boolean,
    val message: String? = null
  ) : PushTokenFetchResult()

  fun toMap(): Map<String, Any?> = when (this) {
    is Ok -> mapOf(
      "status" to "ok",
      "platform" to "android",
      "token" to token,
      "apnsEnvironment" to null
    )
    is Unavailable -> buildMap {
      put("status", "unavailable")
      put("reason", reason)
      put("permanent", permanent)
      if (!message.isNullOrBlank()) {
        put("message", message)
      }
    }
  }
}

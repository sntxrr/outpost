package com.tumbleweedlabs.outpost.push

import android.content.Intent
import java.util.concurrent.atomic.AtomicBoolean

interface PushForegroundState {
  fun isAppForegrounded(): Boolean
}

interface PushEventSink {
  fun emitForegroundPushAlert(event: ForegroundPushAlertEvent)
  fun emitNotificationTap(event: NotificationTapEvent)
  fun emitChallengeVerified(event: ChallengeVerifiedEvent) {}
  fun emitPushToken(event: PushTokenEvent) {}
}

/**
 * Process-wide foreground state and event bridge shared between
 * `OutpostFirebaseMessagingService`, `OutpostPushHydrationWorker`, and
 * `OutpostPushModule` (Expo module).
 *
 * Handles:
 * - Accurate foreground/background state tracking: only suppresses OS banners
 *   when the app is foregrounded AND a JS event listener is attached (so alerts
 *   are never silently dropped during a React Native reload).
 * - Cold-launch initial-tap capture & single-consumption (`getInitialNotificationTap()`),
 *   persisting the consumed tap fingerprint so Android process-death Activity
 *   recreation never replays the same launch `Intent` twice.
 * - Warm-tap (`OnNewIntent`) & foreground push alert emission to JS listeners.
 */
class OutpostPushEventBus(
  private val clock: () -> Long = { System.currentTimeMillis() }
) : PushForegroundState, PushEventSink {
  private val foregrounded = AtomicBoolean(false)
  private val lock = Any()

  private var jsEventEmitter: ((eventName: String, body: Map<String, Any?>) -> Unit)? = null
  private var stateStorage: PushStateStorage? = null
  private var initialColdTap: NotificationTapEvent? = null
  private var lastConsumedTapKeyInMemory: String? = null

  /**
   * Returns true only when an Activity is foregrounded AND the JS bridge
   * emitter is attached to receive `onForegroundPushAlert`.
   */
  override fun isAppForegrounded(): Boolean {
    if (!foregrounded.get()) return false
    return synchronized(lock) { jsEventEmitter != null }
  }

  fun setAppForegrounded(isForeground: Boolean) {
    foregrounded.set(isForeground)
  }

  fun attachStateStorage(storage: PushStateStorage?) {
    synchronized(lock) {
      stateStorage = storage
    }
  }

  fun attachEventEmitter(emitter: ((eventName: String, body: Map<String, Any?>) -> Unit)?) {
    synchronized(lock) {
      jsEventEmitter = emitter
    }
  }

  override fun emitForegroundPushAlert(event: ForegroundPushAlertEvent) {
    val emitter = synchronized(lock) { jsEventEmitter }
    emitter?.invoke(EVENT_FOREGROUND_PUSH_ALERT, event.toMap())
  }

  override fun emitChallengeVerified(event: ChallengeVerifiedEvent) {
    val emitter = synchronized(lock) { jsEventEmitter }
    emitter?.invoke(EVENT_CHALLENGE_VERIFIED, event.toMap())
  }

  override fun emitPushToken(event: PushTokenEvent) {
    val emitter = synchronized(lock) { jsEventEmitter }
    emitter?.invoke(EVENT_PUSH_TOKEN, event.toMap())
  }

  override fun emitNotificationTap(event: NotificationTapEvent) {
    if (event.launchMode == LAUNCH_MODE_COLD) {
      synchronized(lock) {
        initialColdTap = event
      }
      return
    }
    val emitter = synchronized(lock) {
      val current = jsEventEmitter
      if (current == null) {
        initialColdTap = event
      }
      current
    }
    emitter?.invoke(EVENT_NOTIFICATION_TAP, event.toMap())
  }

  /**
   * Captures a cold-launch notification tap from an Activity's launch `Intent`
   * if it carries Outpost push extras and has not already been consumed (either
   * in memory or persisted across Activity recreation).
   */
  fun captureLaunchIntent(intent: Intent?): NotificationTapEvent? {
    val event = extractTapEventFromIntent(intent, LAUNCH_MODE_COLD) ?: return null
    synchronized(lock) {
      initialColdTap = event
    }
    return event
  }

  /**
   * Pure-JVM counterpart of `captureLaunchIntent` operating on an extras map,
   * sharing the exact dedup/persistence logic so JVM unit tests verify
   * cross-recreation dedup directly.
   */
  fun captureLaunchExtrasMap(extras: Map<String, Any?>): NotificationTapEvent? {
    val event = extractTapEventFromExtrasMap(extras, LAUNCH_MODE_COLD) ?: return null
    synchronized(lock) {
      initialColdTap = event
    }
    return event
  }

  /**
   * Handles a warm-tap `Intent` delivered via `OnNewIntent` while the app is
   * already running, emitting `onNotificationTap` to JS immediately (or storing
   * it as initial tap if JS has not attached yet).
   */
  fun handleNewIntent(intent: Intent?): NotificationTapEvent? {
    val event = extractTapEventFromIntent(intent, LAUNCH_MODE_WARM) ?: return null
    emitNotificationTap(event)
    return event
  }

  fun recordColdLaunchTap(payload: PushNotificationPayload, notificationId: String? = payload.collapseId) {
    synchronized(lock) {
      initialColdTap = NotificationTapEvent(
        payload = payload,
        notificationId = notificationId,
        launchMode = LAUNCH_MODE_COLD,
        tappedAt = OutpostPushExtras.formatIso8601Utc(clock())
      )
    }
  }

  fun consumeInitialTap(fallbackLaunchIntent: Intent? = null): NotificationTapEvent? {
    if (fallbackLaunchIntent != null) {
      synchronized(lock) {
        if (initialColdTap == null) {
          extractTapEventFromIntent(fallbackLaunchIntent, LAUNCH_MODE_COLD)?.let {
            initialColdTap = it
          }
        }
      }
    }
    return synchronized(lock) {
      val tap = initialColdTap
      initialColdTap = null
      tap
    }
  }

  fun clearPendingTaps() {
    synchronized(lock) {
      initialColdTap = null
      lastConsumedTapKeyInMemory = null
      runCatching { stateStorage?.writeLastConsumedTapKey(null) }
    }
  }

  private fun extractTapEventFromIntent(intent: Intent?, launchMode: String): NotificationTapEvent? {
    if (intent == null) return null
    val extras = intent.extras ?: return null
    if (extras.getBoolean(OutpostPushExtras.MARKER_CONSUMED, false)) return null
    val payload = PushNotificationPayload.fromBundle(extras) ?: return null
    val tapKey = tapFingerprint(payload)
    if (isTapKeyAlreadyConsumed(tapKey)) {
      intent.putExtra(OutpostPushExtras.MARKER_CONSUMED, true)
      return null
    }
    intent.putExtra(OutpostPushExtras.MARKER_CONSUMED, true)
    markTapKeyConsumed(tapKey)
    val notificationId = extras.getString(OutpostPushExtras.NOTIFICATION_ID)?.trim()?.takeIf { it.isNotEmpty() }
      ?: payload.collapseId
    return NotificationTapEvent(
      payload = payload,
      notificationId = notificationId,
      launchMode = launchMode,
      tappedAt = OutpostPushExtras.formatIso8601Utc(clock())
    )
  }

  fun extractTapEventFromExtrasMap(extras: Map<String, Any?>, launchMode: String): NotificationTapEvent? {
    if (extras[OutpostPushExtras.MARKER_CONSUMED] as? Boolean == true) return null
    val payload = PushNotificationPayload.fromExtrasMap(extras) ?: return null
    val tapKey = tapFingerprint(payload)
    if (isTapKeyAlreadyConsumed(tapKey)) return null
    markTapKeyConsumed(tapKey)
    val notificationId = (extras[OutpostPushExtras.NOTIFICATION_ID] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      ?: payload.collapseId
    return NotificationTapEvent(
      payload = payload,
      notificationId = notificationId,
      launchMode = launchMode,
      tappedAt = OutpostPushExtras.formatIso8601Utc(clock())
    )
  }

  private fun isTapKeyAlreadyConsumed(tapKey: String): Boolean = synchronized(lock) {
    if (lastConsumedTapKeyInMemory == tapKey) return@synchronized true
    val persisted = runCatching { stateStorage?.readLastConsumedTapKey() }.getOrNull()
    if (persisted != null && persisted == tapKey) {
      lastConsumedTapKeyInMemory = persisted
      return@synchronized true
    }
    false
  }

  private fun markTapKeyConsumed(tapKey: String) {
    synchronized(lock) {
      lastConsumedTapKeyInMemory = tapKey
      runCatching { stateStorage?.writeLastConsumedTapKey(tapKey) }
    }
  }

  companion object {
    const val EVENT_FOREGROUND_PUSH_ALERT = "onForegroundPushAlert"
    const val EVENT_NOTIFICATION_TAP = "onNotificationTap"
    const val EVENT_CHALLENGE_VERIFIED = "onChallengeVerified"
    const val EVENT_PUSH_TOKEN = "onPushToken"
    const val LAUNCH_MODE_COLD = "cold_launch"
    const val LAUNCH_MODE_WARM = "warm_tap"

    fun tapFingerprint(payload: PushNotificationPayload): String {
      return listOf(
        payload.collapseId ?: "",
        payload.reference ?: "",
        payload.url ?: "",
        payload.postedAtMs?.toString() ?: ""
      ).joinToString("|")
    }

    val shared: OutpostPushEventBus = OutpostPushEventBus()
  }
}

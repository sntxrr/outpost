package com.tumbleweedlabs.outpost.push

import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.provider.Settings
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import kotlinx.coroutines.runBlocking
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Expo native module bridging `mobile/modules/outpost-push/src/index.ts` to
 * Android ECDSA P-256 Keystore signing, FCM token lookup (clean no-op when
 * `google-services.json` is absent), native `sweepDelivered()`, cold/warm
 * notification tap events, foreground push alert suppression, and sign-out wipe.
 */
class OutpostPushModule : Module() {
  private val threadIndex = AtomicInteger(1)
  private val executor: ExecutorService = Executors.newFixedThreadPool(4) { runnable ->
    Thread(runnable, "outpost-push-${threadIndex.getAndIncrement()}").apply {
      isDaemon = true
    }
  }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun stateStorage(): FilePushStateStorage = OutpostPushProvider.stateStorage(context)

  private fun crypto(): OutpostPushCrypto = OutpostPushProvider.crypto(context)

  private fun sweeper(): OutpostPushSweeper {
    val appCtx = context.applicationContext
    val scheduler = WorkManagerHydrationScheduler(appCtx)
    return OutpostPushSweeper(
      authBridge = OutpostPushProvider.authBridge(appCtx),
      httpClient = HttpUrlConnectionPushHttpClient(),
      presenter = AndroidPushNotificationPresenter(appCtx),
      hydrationScheduler = scheduler
    )
  }

  private fun messageProcessor(): OutpostPushMessageProcessor {
    val appCtx = context.applicationContext
    val authBridge = OutpostPushProvider.authBridge(appCtx)
    val httpClient = HttpUrlConnectionPushHttpClient()
    val presenter = AndroidPushNotificationPresenter(appCtx)
    val scheduler = WorkManagerHydrationScheduler(appCtx)
    val sweeper = OutpostPushSweeper(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler
    )
    return OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = sweeper,
      crypto = OutpostPushProvider.crypto(appCtx),
      stateStorage = OutpostPushProvider.stateStorage(appCtx),
      foregroundState = OutpostPushEventBus.shared,
      eventSink = OutpostPushEventBus.shared,
      challengeBuffer = OutpostPushProvider.challengeBuffer
    )
  }

  override fun definition() = ModuleDefinition {
    Name("OutpostPush")

    Events(
      OutpostPushEventBus.EVENT_FOREGROUND_PUSH_ALERT,
      OutpostPushEventBus.EVENT_NOTIFICATION_TAP,
      OutpostPushEventBus.EVENT_CHALLENGE_VERIFIED,
      OutpostPushEventBus.EVENT_PUSH_TOKEN
    )

    OnCreate {
      runCatching { OutpostPushChannels.ensureChannels(context) }
      runCatching { OutpostPushEventBus.shared.attachStateStorage(stateStorage()) }
      OutpostPushEventBus.shared.attachEventEmitter { name, body ->
        sendEvent(name, body)
      }
      val activity = appContext.currentActivity
      if (activity != null) {
        OutpostPushEventBus.shared.setAppForegrounded(!activity.isFinishing)
        OutpostPushEventBus.shared.captureLaunchIntent(activity.intent)
      }
    }

    OnActivityEntersForeground {
      OutpostPushEventBus.shared.setAppForegrounded(true)
      appContext.currentActivity?.intent?.let { intent ->
        OutpostPushEventBus.shared.captureLaunchIntent(intent)
      }
    }

    OnActivityEntersBackground {
      OutpostPushEventBus.shared.setAppForegrounded(false)
    }

    OnNewIntent { intent ->
      OutpostPushEventBus.shared.handleNewIntent(intent)
    }

    OnDestroy {
      OutpostPushEventBus.shared.attachEventEmitter(null)
      OutpostPushEventBus.shared.setAppForegrounded(false)
      executor.shutdown()
    }

    AsyncFunction("signRegistration") { input: Map<String, Any?>, promise: Promise ->
      executor.execute {
        try {
          val platform = (input["platform"] as? String)?.trim()
            ?: throw IllegalArgumentException("platform is required")
          val deviceToken = (input["deviceToken"] as? String)?.trim()
            ?: throw IllegalArgumentException("deviceToken is required")
          val appId = (input["appId"] as? String)?.trim()
            ?: throw IllegalArgumentException("appId is required")
          val result = crypto().signRegistration(platform, deviceToken, appId)
          promise.resolve(result.toMap())
        } catch (t: Throwable) {
          promise.reject("SIGN_REGISTRATION_FAILED", t.message ?: "Failed to sign registration", t)
        }
      }
    }

    AsyncFunction("signChallenge") { input: Map<String, Any?>, promise: Promise ->
      executor.execute {
        try {
          val challengeNonce = (input["challengeNonce"] as? String)?.trim()
            ?: throw IllegalArgumentException("challengeNonce is required")
          val deviceToken = (input["deviceToken"] as? String)?.trim()
            ?: throw IllegalArgumentException("deviceToken is required")
          val instanceIdHash = (input["instanceIdHash"] as? String)?.trim()
            ?: throw IllegalArgumentException("instanceIdHash is required")
          val result = crypto().signChallenge(challengeNonce, deviceToken, instanceIdHash)
          promise.resolve(result.toMap())
        } catch (t: Throwable) {
          promise.reject("SIGN_CHALLENGE_FAILED", t.message ?: "Failed to sign challenge", t)
        }
      }
    }

    AsyncFunction("setPendingChallengeContext") { rawContext: Map<String, Any?>?, promise: Promise ->
      executor.execute {
        try {
          val parsed = if (rawContext == null) null else PendingChallengeContext.fromMap(rawContext)
          if (rawContext != null && parsed == null) {
            promise.reject("INVALID_CHALLENGE_CONTEXT", "PendingChallengeContext is missing required fields", null)
            return@execute
          }
          if (parsed == null) {
            OutpostPushProvider.challengeBuffer.clear()
            stateStorage().writePendingChallengeContext(null)
            promise.resolve(null)
            return@execute
          }
          stateStorage().writePendingChallengeContext(parsed)
          promise.resolve(null)
          // Replay any silent challenge that arrived before the registration HTTP
          // response persisted PendingChallengeContext without blocking JS.
          // Guard separately so executor shutdown during module teardown never
          // rejects an already-resolved promise.
          runCatching {
            executor.execute {
              runCatching {
                runBlocking {
                  messageProcessor().replayBufferedChallengeIfMatched()
                }
              }
            }
          }
        } catch (t: Throwable) {
          promise.reject("SET_PENDING_CHALLENGE_FAILED", t.message ?: "Failed to store challenge context", t)
        }
      }
    }

    AsyncFunction("getPushTokenInfo") { promise: Promise ->
      executor.execute {
        try {
          val token = OutpostFirebaseTokenProvider(context, stateStorage()).getFcmToken()
          if (token.isNullOrEmpty()) {
            promise.resolve(null)
          } else {
            promise.resolve(
              mapOf(
                "platform" to "android",
                "token" to token,
                "apnsEnvironment" to null
              )
            )
          }
        } catch (_: Throwable) {
          // Clean no-op when google-services.json is absent or Firebase is unavailable.
          promise.resolve(null)
        }
      }
    }

    AsyncFunction("getPushTokenStatus") { forceRefresh: Boolean?, promise: Promise ->
      executor.execute {
        try {
          val result = OutpostFirebaseTokenProvider(context, stateStorage())
            .getFcmTokenStatus(forceRefresh = forceRefresh == true)
          promise.resolve(result.toMap())
        } catch (t: Throwable) {
          promise.resolve(
            PushTokenFetchResult.Unavailable(
              reason = OutpostPushExtras.REASON_TOKEN_FETCH_FAILED,
              permanent = false,
              message = t.message ?: "Could not fetch a push token from Google Play Services."
            ).toMap()
          )
        }
      }
    }

    AsyncFunction("getApnsEnvironment") { promise: Promise ->
      promise.resolve(null)
    }

    AsyncFunction("sweepDelivered") { promise: Promise ->
      executor.execute {
        try {
          val result = runBlocking { sweeper().sweepDelivered() }
          promise.resolve(result.toMap())
        } catch (t: Throwable) {
          promise.resolve(
            SweepDeliveredResult(
              status = "error",
              checkedCount = 0,
              removedCount = 0,
              badge = null,
              message = t.message ?: "sweepDelivered failed"
            ).toMap()
          )
        }
      }
    }

    AsyncFunction("setBadgeCount") { count: Int, promise: Promise ->
      // Android launchers derive dots/badges from active notifications in the shade (ADR-0026).
      if (count < 0) {
        promise.reject("INVALID_BADGE_COUNT", "Badge count must be non-negative", null)
      } else {
        promise.resolve(false)
      }
    }

    AsyncFunction("clearAllNotificationsAndBadge") { promise: Promise ->
      executor.execute {
        try {
          val appCtx = context.applicationContext
          WorkManagerHydrationScheduler(appCtx).cancelAll()
          WorkManagerMailSyncWakeScheduler(appCtx).cancelAll()
          AndroidPushNotificationPresenter(appCtx).cancelAllNotifications()
          OutpostPushEventBus.shared.clearPendingTaps()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("CLEAR_NOTIFICATIONS_FAILED", t.message ?: "Failed to clear notifications", t)
        }
      }
    }

    AsyncFunction("wipeDevicePushKey") { promise: Promise ->
      executor.execute {
        try {
          crypto().wipeDevicePushKey()
          OutpostPushProvider.challengeBuffer.clear()
          OutpostPushEventBus.shared.clearPendingTaps()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("WIPE_PUSH_KEY_FAILED", t.message ?: "Failed to wipe device push key", t)
        }
      }
    }

    AsyncFunction("getInitialNotificationTap") { promise: Promise ->
      try {
        val tap = OutpostPushEventBus.shared.consumeInitialTap(appContext.currentActivity?.intent)
        promise.resolve(tap?.toMap())
      } catch (t: Throwable) {
        promise.reject("GET_INITIAL_TAP_FAILED", t.message ?: "Failed to read initial tap", t)
      }
    }

    AsyncFunction("openNotificationSettings") { promise: Promise ->
      val launcherContext = appContext.currentActivity ?: appContext.reactContext
      if (launcherContext == null) {
        promise.resolve(false)
        return@AsyncFunction
      }
      try {
        val intent = Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
          .putExtra(Settings.EXTRA_APP_PACKAGE, launcherContext.packageName)
          .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        launcherContext.startActivity(intent)
        promise.resolve(true)
      } catch (_: ActivityNotFoundException) {
        promise.resolve(false)
      } catch (_: SecurityException) {
        promise.resolve(false)
      }
    }
  }
}

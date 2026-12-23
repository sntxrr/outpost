package com.tumbleweedlabs.outpost.push

import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import kotlinx.coroutines.runBlocking

/**
 * Native Android FCM service registered at manifest priority `0` by
 * `mobile/plugins/with-android-push.js` (strictly outranking `expo-notifications`'s
 * `-1`), handling zero-content `notify`, `dismiss`, `sweep`, and `challenge`
 * data-only pushes without booting React Native.
 */
class OutpostFirebaseMessagingService : FirebaseMessagingService() {

  private fun buildDependencies(): Triple<OutpostPushMessageProcessor, OutpostPushSweeper, FilePushStateStorage> {
    val appContext = applicationContext
    val stateStorage = OutpostPushProvider.stateStorage(appContext)
    val authBridge = OutpostPushProvider.authBridge(appContext)
    val httpClient = HttpUrlConnectionPushHttpClient()
    val presenter = AndroidPushNotificationPresenter(appContext)
    val scheduler = WorkManagerHydrationScheduler(appContext)
    val mailSyncWakeScheduler = WorkManagerMailSyncWakeScheduler(appContext)
    val sweeper = OutpostPushSweeper(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler
    )
    val crypto = OutpostPushProvider.crypto(appContext)
    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = sweeper,
      crypto = crypto,
      stateStorage = stateStorage,
      foregroundState = OutpostPushEventBus.shared,
      eventSink = OutpostPushEventBus.shared,
      challengeBuffer = OutpostPushProvider.challengeBuffer,
      mailSyncWakeScheduler = mailSyncWakeScheduler
    )
    return Triple(processor, sweeper, stateStorage)
  }

  override fun onCreate() {
    super.onCreate()
    OutpostPushChannels.ensureChannels(applicationContext)
  }

  override fun onMessageReceived(remoteMessage: RemoteMessage) {
    val data = remoteMessage.data
    if (data.isEmpty()) return
    val (processor, _, _) = buildDependencies()
    runBlocking {
      processor.handleMessage(data)
    }
  }

  override fun onDeletedMessages() {
    val (processor, _, _) = buildDependencies()
    runBlocking {
      processor.handleDeletedMessages()
    }
  }

  override fun onNewToken(token: String) {
    val trimmed = token.trim()
    if (trimmed.isEmpty()) return
    runCatching {
      OutpostPushProvider.stateStorage(applicationContext).writeCachedFcmToken(trimmed)
    }
    OutpostPushEventBus.shared.emitPushToken(
      PushTokenEvent(
        platform = "android",
        token = trimmed,
        apnsEnvironment = null
      )
    )
  }
}

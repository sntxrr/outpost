package com.tumbleweedlabs.outpost.push

import android.content.Context
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import java.util.concurrent.TimeUnit

interface PushTokenProvider {
  fun getFcmToken(): String?
}

/**
 * Safe Firebase Messaging token lookup that degrades to a clean `null` no-op
 * when `google-services.json` is absent in local OSS dev builds (so FirebaseApp
 * is uninitialized or Firebase classes are unavailable).
 */
class OutpostFirebaseTokenProvider(
  private val context: Context,
  private val stateStorage: PushStateStorage = FilePushStateStorage.forContext(context),
  private val firebaseReadyCheck: () -> Boolean = { isFirebaseInitialized(context) },
  private val liveTokenFetcher: () -> String? = { fetchLiveFirebaseToken() }
) : PushTokenProvider {

  override fun getFcmToken(): String? {
    if (!firebaseReadyCheck()) {
      return null
    }
    val live = runCatching { liveTokenFetcher() }.getOrNull()?.trim()?.takeIf { it.isNotEmpty() }
    if (live != null) {
      runCatching { stateStorage.writeCachedFcmToken(live) }
      return live
    }
    return stateStorage.readCachedFcmToken()
  }

  companion object {
    private const val TOKEN_FETCH_TIMEOUT_SECONDS = 5L

    fun isFirebaseInitialized(context: Context): Boolean {
      return try {
        FirebaseApp.getApps(context.applicationContext).isNotEmpty()
      } catch (_: Throwable) {
        false
      }
    }

    private fun fetchLiveFirebaseToken(): String? {
      return try {
        Tasks.await(FirebaseMessaging.getInstance().token, TOKEN_FETCH_TIMEOUT_SECONDS, TimeUnit.SECONDS)
      } catch (_: Throwable) {
        null
      }
    }
  }
}

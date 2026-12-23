package com.tumbleweedlabs.outpost.push

import android.content.Context
import com.google.android.gms.tasks.Tasks
import com.google.firebase.FirebaseApp
import com.google.firebase.messaging.FirebaseMessaging
import java.util.concurrent.TimeUnit

interface PushTokenProvider {
  fun getFcmToken(): String?
  fun getFcmTokenStatus(forceRefresh: Boolean = false): PushTokenFetchResult
}

/**
 * Safe Firebase Messaging token lookup that exposes structured unavailability
 * reasons (`firebase_not_configured` vs. transient `token_fetch_failed`)
 * instead of collapsing failures to `null`, while degrading cleanly when
 * `google-services.json` is absent in local OSS dev builds.
 */
class OutpostFirebaseTokenProvider(
  private val context: Context,
  private val stateStorage: PushStateStorage = FilePushStateStorage.forContext(context),
  private val firebaseReadyCheck: () -> Boolean = { isFirebaseInitialized(context) },
  private val liveTokenFetcher: () -> String? = { fetchLiveFirebaseToken() }
) : PushTokenProvider {

  override fun getFcmToken(): String? {
    return (getFcmTokenStatus(forceRefresh = false) as? PushTokenFetchResult.Ok)?.token
  }

  override fun getFcmTokenStatus(forceRefresh: Boolean): PushTokenFetchResult {
    if (!firebaseReadyCheck()) {
      return PushTokenFetchResult.Unavailable(
        reason = OutpostPushExtras.REASON_FIREBASE_NOT_CONFIGURED,
        permanent = true,
        message = "Firebase Cloud Messaging is not configured in this build."
      )
    }

    var fetchErrorMessage: String? = null
    val live = try {
      liveTokenFetcher()?.trim()?.takeIf { it.isNotEmpty() }
    } catch (t: Throwable) {
      fetchErrorMessage = extractFailureMessage(t)
      null
    }

    if (live != null) {
      runCatching { stateStorage.writeCachedFcmToken(live) }
      return PushTokenFetchResult.Ok(live)
    }

    if (!forceRefresh) {
      val cached = runCatching { stateStorage.readCachedFcmToken() }.getOrNull()
      if (!cached.isNullOrEmpty()) {
        return PushTokenFetchResult.Ok(cached)
      }
    }

    return PushTokenFetchResult.Unavailable(
      reason = OutpostPushExtras.REASON_TOKEN_FETCH_FAILED,
      permanent = false,
      message = fetchErrorMessage ?: "Could not fetch a push token from Google Play Services."
    )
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
      return Tasks.await(
        FirebaseMessaging.getInstance().token,
        TOKEN_FETCH_TIMEOUT_SECONDS,
        TimeUnit.SECONDS
      )
    }

    private fun extractFailureMessage(t: Throwable): String? {
      val root = generateSequence(t) { it.cause }.lastOrNull() ?: t
      return root.message?.trim()?.takeIf { it.isNotEmpty() }
        ?: t.message?.trim()?.takeIf { it.isNotEmpty() }
        ?: root.javaClass.simpleName.takeIf { it.isNotEmpty() }
    }
  }
}

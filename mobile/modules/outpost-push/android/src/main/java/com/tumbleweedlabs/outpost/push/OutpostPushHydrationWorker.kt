package com.tumbleweedlabs.outpost.push

import android.content.Context
import androidx.core.app.NotificationCompat
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.ForegroundInfo
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.currentCoroutineContext
import kotlinx.coroutines.isActive
import org.json.JSONObject
import java.util.TimeZone

enum class HydrationWorkerOutcome {
  SUCCESS,
  RETRY
}

/**
 * Pure-JVM execution core for `OutpostPushHydrationWorker`:
 * - Refreshes credentials under the shared Kotlin `Mutex`.
 * - Hydrates `GET /api/v1/push/notifications/{reference}`.
 * - Checks cancellation AND confirms the fallback notification is still active
 *   before replacing in place (`setOnlyAlertOnce(true)`), so dismissed, swept,
 *   swiped-away, or signed-out notifications are never resurrected.
 * - Cancels the fallback notification if `resolved: true`.
 * - Updates the fallback body to `"Sign in to view."` strictly on `401` or terminal auth rejection.
 * - Preserves `"Open Outpost to view."` on `404`, offline, or exhausted transient errors.
 */
class OutpostPushHydrationCore(
  private val authBridge: PushAuthBridge,
  private val httpClient: PushHttpClient,
  private val presenter: PushNotificationPresenter,
  private val foregroundState: PushForegroundState,
  private val eventSink: PushEventSink,
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val timezoneProvider: () -> String = { TimeZone.getDefault().id }
) {
  suspend fun execute(
    request: HydrationWorkRequest,
    runAttemptCount: Int,
    isCancelled: () -> Boolean = { false }
  ): HydrationWorkerOutcome {
    if (isCancelled() || !presenter.isNotificationActive(request.collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)) {
      return HydrationWorkerOutcome.SUCCESS
    }

    var authToken = when (
      val res = authBridge.acquireAccessToken(
        force = !request.staleTokenSha256.isNullOrBlank(),
        staleTokenSha256 = request.staleTokenSha256
      )
    ) {
      is PushAuthTokenResult.Ok -> res
      is PushAuthTokenResult.SignedOut -> {
        postSignInFallbackIfStillActive(request, isCancelled)
        return HydrationWorkerOutcome.SUCCESS
      }
      is PushAuthTokenResult.TransientError -> {
        return if (!isCancelled() && runAttemptCount < MAX_TRANSIENT_RETRIES) {
          HydrationWorkerOutcome.RETRY
        } else {
          HydrationWorkerOutcome.SUCCESS
        }
      }
    }

    var retriedAfter401 = !request.staleTokenSha256.isNullOrBlank()

    while (true) {
      if (isCancelled()) return HydrationWorkerOutcome.SUCCESS

      val detailUrl = PushInstanceUrls.detailUrl(authToken.instanceUrl, request.reference, request.eventType)
        ?: return HydrationWorkerOutcome.SUCCESS

      val response = try {
        httpClient.get(
          url = detailUrl,
          headers = buildHeaders(authToken.accessToken),
          timeoutMs = OutpostPushExtras.HYDRATION_HTTP_TIMEOUT_MS
        )
      } catch (e: CancellationException) {
        throw e
      } catch (_: Exception) {
        return if (!isCancelled() && runAttemptCount < MAX_TRANSIENT_RETRIES) {
          HydrationWorkerOutcome.RETRY
        } else {
          HydrationWorkerOutcome.SUCCESS
        }
      }

      if (isCancelled()) return HydrationWorkerOutcome.SUCCESS

      when {
        response.statusCode == 401 -> {
          if (!retriedAfter401) {
            retriedAfter401 = true
            when (
              val refreshed = authBridge.acquireAccessToken(
                force = true,
                staleAccessToken = authToken.accessToken
              )
            ) {
              is PushAuthTokenResult.Ok -> {
                authToken = refreshed
                continue
              }
              is PushAuthTokenResult.SignedOut -> {
                postSignInFallbackIfStillActive(request, isCancelled)
                return HydrationWorkerOutcome.SUCCESS
              }
              is PushAuthTokenResult.TransientError -> {
                return if (!isCancelled() && runAttemptCount < MAX_TRANSIENT_RETRIES) {
                  HydrationWorkerOutcome.RETRY
                } else {
                  HydrationWorkerOutcome.SUCCESS
                }
              }
            }
          }
          postSignInFallbackIfStillActive(request, isCancelled)
          return HydrationWorkerOutcome.SUCCESS
        }

        response.statusCode == 404 -> {
          // Leave coarse "Open Outpost to view." fallback in place; never claim session expired on 404.
          return HydrationWorkerOutcome.SUCCESS
        }

        response.statusCode in 200..299 -> {
          val json = runCatching { JSONObject(response.body) }.getOrNull()
            ?: return HydrationWorkerOutcome.SUCCESS
          val detail = PushNotificationDetail.fromJson(
            json = json,
            fallbackEventType = request.eventType,
            fallbackReference = request.reference,
            fallbackCollapseId = request.collapseId
          )
          if (detail.resolved) {
            presenter.cancelNotification(request.collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)
            return HydrationWorkerOutcome.SUCCESS
          }
          if (isCancelled() || !presenter.isNotificationActive(request.collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)) {
            return HydrationWorkerOutcome.SUCCESS
          }
          val payload = detail.toPayload(request.reference, request.collapseId)
          if (foregroundState.isAppForegrounded()) {
            presenter.cancelNotification(request.collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)
            eventSink.emitForegroundPushAlert(
              ForegroundPushAlertEvent(
                payload = payload,
                receivedAt = OutpostPushExtras.formatIso8601Utc(clock())
              )
            )
            return HydrationWorkerOutcome.SUCCESS
          }
          presenter.postNotification(request.collapseId, payload, onlyAlertOnce = true)
          return HydrationWorkerOutcome.SUCCESS
        }

        else -> {
          return if (!isCancelled() && runAttemptCount < MAX_TRANSIENT_RETRIES) {
            HydrationWorkerOutcome.RETRY
          } else {
            HydrationWorkerOutcome.SUCCESS
          }
        }
      }
    }
  }

  private fun postSignInFallbackIfStillActive(
    request: HydrationWorkRequest,
    isCancelled: () -> Boolean
  ) {
    if (isCancelled() || !presenter.isNotificationActive(request.collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)) {
      return
    }
    val payload = PushNotificationPayload.fallback(
      reference = request.reference,
      collapseId = request.collapseId,
      eventType = request.eventType,
      body = OutpostPushExtras.FALLBACK_BODY_SIGN_IN
    )
    presenter.postNotification(request.collapseId, payload, onlyAlertOnce = true)
  }

  private fun buildHeaders(accessToken: String): Map<String, String> = buildMap {
    put("Authorization", "Bearer $accessToken")
    put("X-Outpost-Mobile-Protocol", OutpostPushExtras.MOBILE_PROTOCOL_REVISION.toString())
    val tz = timezoneProvider().trim()
    if (tz.isNotEmpty() && tz != "Local") {
      put("X-Outpost-Timezone", tz)
    }
  }

  companion object {
    const val MAX_TRANSIENT_RETRIES = 2
  }
}

/**
 * Expedited WorkManager `CoroutineWorker` replacing coarse fallback notifications
 * in place (`setOnlyAlertOnce(true)`). Uses cooperative coroutine cancellation
 * so `dismiss`, `sweep`, `REPLACE`, and sign-out immediately abort in-flight
 * HTTP work. Implements `getForegroundInfo()` on a dedicated `IMPORTANCE_MIN`,
 * no-badge channel created lazily only on Android < 12 so Android 11 (API 30 /
 * Galaxy S10+) never displays a duplicate alert on the user-facing channels.
 */
class OutpostPushHydrationWorker(
  context: Context,
  params: WorkerParameters
) : CoroutineWorker(context, params) {

  override suspend fun getForegroundInfo(): ForegroundInfo {
    val eventType = inputData.getString(KEY_EVENT_TYPE)
    val syncChannelId = OutpostPushChannels.ensureExpeditedSyncChannel(applicationContext)
    val notification = NotificationCompat.Builder(applicationContext, syncChannelId)
      .setSmallIcon(OutpostPushChannels.resolveSmallIconResId(applicationContext, eventType))
      .setContentTitle("Updating notification…")
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setPriority(NotificationCompat.PRIORITY_MIN)
      .build()
    return ForegroundInfo(EXPEDITED_FOREGROUND_NOTIFICATION_ID, notification)
  }

  override suspend fun doWork(): Result {
    val reference = inputData.getString(KEY_REFERENCE)?.trim()?.takeIf { it.isNotEmpty() }
      ?: return Result.success()
    val collapseId = inputData.getString(KEY_COLLAPSE_ID)?.trim()?.takeIf { it.isNotEmpty() }
      ?: return Result.success()
    val eventType = inputData.getString(KEY_EVENT_TYPE)?.trim()?.takeIf { it.isNotEmpty() }
    val staleTokenSha256 = inputData.getString(KEY_STALE_TOKEN_SHA256)?.trim()?.takeIf { it.isNotEmpty() }

    val core = OutpostPushHydrationCore(
      authBridge = OutpostPushProvider.authBridge(applicationContext),
      httpClient = HttpUrlConnectionPushHttpClient(),
      presenter = AndroidPushNotificationPresenter(applicationContext),
      foregroundState = OutpostPushEventBus.shared,
      eventSink = OutpostPushEventBus.shared
    )

    val coroutineCtx = currentCoroutineContext()
    val outcome = core.execute(
      request = HydrationWorkRequest(
        reference = reference,
        collapseId = collapseId,
        eventType = eventType,
        staleTokenSha256 = staleTokenSha256
      ),
      runAttemptCount = runAttemptCount,
      isCancelled = { isStopped || !coroutineCtx.isActive }
    )

    return when (outcome) {
      HydrationWorkerOutcome.RETRY -> Result.retry()
      HydrationWorkerOutcome.SUCCESS -> Result.success()
    }
  }

  companion object {
    const val WORK_TAG = "outpost_push_hydration"
    const val EXPEDITED_FOREGROUND_NOTIFICATION_ID = 1002
    const val KEY_REFERENCE = "reference"
    const val KEY_COLLAPSE_ID = "collapse_id"
    const val KEY_EVENT_TYPE = "event_type"
    const val KEY_STALE_TOKEN_SHA256 = "stale_token_sha256"

    fun uniqueWorkName(collapseId: String): String = "outpost-push-hydrate-$collapseId"
  }
}

class WorkManagerHydrationScheduler(context: Context) : PushHydrationScheduler {
  private val appContext = context.applicationContext

  override fun enqueueExpedited(request: HydrationWorkRequest) {
    val input = Data.Builder()
      .putString(OutpostPushHydrationWorker.KEY_REFERENCE, request.reference)
      .putString(OutpostPushHydrationWorker.KEY_COLLAPSE_ID, request.collapseId)
      .apply {
        request.eventType?.let { putString(OutpostPushHydrationWorker.KEY_EVENT_TYPE, it) }
        request.staleTokenSha256?.let { putString(OutpostPushHydrationWorker.KEY_STALE_TOKEN_SHA256, it) }
      }
      .build()

    val work = OneTimeWorkRequestBuilder<OutpostPushHydrationWorker>()
      .setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
      .setInputData(input)
      .addTag(OutpostPushHydrationWorker.WORK_TAG)
      .build()

    WorkManager.getInstance(appContext).enqueueUniqueWork(
      OutpostPushHydrationWorker.uniqueWorkName(request.collapseId),
      ExistingWorkPolicy.REPLACE,
      work
    )
  }

  override fun cancel(collapseId: String) {
    runCatching {
      WorkManager.getInstance(appContext)
        .cancelUniqueWork(OutpostPushHydrationWorker.uniqueWorkName(collapseId))
    }
  }

  override fun cancelAll() {
    runCatching {
      WorkManager.getInstance(appContext)
        .cancelAllWorkByTag(OutpostPushHydrationWorker.WORK_TAG)
    }
  }
}

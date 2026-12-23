package com.tumbleweedlabs.outpost.push

import kotlinx.coroutines.withTimeoutOrNull
import org.json.JSONObject
import java.security.MessageDigest
import java.util.Locale
import java.util.TimeZone

data class HydrationWorkRequest(
  val reference: String,
  val collapseId: String,
  val eventType: String?,
  /** SHA-256 hex digest of a rejected access token (never the raw bearer token). */
  val staleTokenSha256: String? = null
)

interface PushHydrationScheduler {
  fun enqueueExpedited(request: HydrationWorkRequest)
  fun cancel(collapseId: String)
  fun cancelAll()
}

enum class MessageHandlingOutcome {
  FOREGROUND_EMITTED,
  FOREGROUND_SUPPRESSED_RESOLVED,
  FAST_PATH_POSTED,
  FAST_PATH_SKIPPED_RESOLVED,
  FALLBACK_AND_ENQUEUED,
  FALLBACK_ONLY,
  DISMISSED,
  SWEPT,
  CHALLENGE_VERIFIED,
  CHALLENGE_BUFFERED_AWAITING_CONTEXT,
  CHALLENGE_REJECTED_MISMATCH,
  CHALLENGE_FAILED,
  IGNORED
}

data class BufferedPushChallenge(
  val challengeNonce: String,
  val instanceIdHash: String,
  val receivedAtMs: Long
)

/**
 * Thread-safe in-memory buffer for early silent `op: "challenge"` pushes that
 * arrive via FCM before the `POST /api/v1/push/mobile/devices` HTTP response
 * reaches JS and persists `PendingChallengeContext` (matching iOS
 * `PushChallengeHandler`'s 5-minute TTL).
 */
class OutpostPushChallengeBuffer {
  private val lock = Any()
  private var buffered: BufferedPushChallenge? = null

  fun store(challenge: BufferedPushChallenge) {
    synchronized(lock) {
      buffered = challenge
    }
  }

  fun storeIfEmpty(challenge: BufferedPushChallenge) {
    synchronized(lock) {
      if (buffered == null) {
        buffered = challenge
      }
    }
  }

  fun takeValid(
    nowMs: Long,
    ttlMs: Long = OutpostPushExtras.BUFFERED_CHALLENGE_TTL_MS
  ): BufferedPushChallenge? {
    synchronized(lock) {
      val current = buffered ?: return null
      buffered = null
      if (nowMs < current.receivedAtMs || (nowMs - current.receivedAtMs) > ttlMs) {
        return null
      }
      return current
    }
  }

  fun clear() {
    synchronized(lock) {
      buffered = null
    }
  }
}

/**
 * Pure-JVM processor for all incoming FCM data-only messages (`notify`,
 * `dismiss`, `sweep`, `challenge`) and `onDeletedMessages()`.
 */
class OutpostPushMessageProcessor(
  private val authBridge: PushAuthBridge,
  private val httpClient: PushHttpClient,
  private val presenter: PushNotificationPresenter,
  private val hydrationScheduler: PushHydrationScheduler,
  private val sweeper: OutpostPushSweeper,
  private val crypto: OutpostPushCrypto,
  private val stateStorage: PushStateStorage,
  private val foregroundState: PushForegroundState,
  private val eventSink: PushEventSink,
  private val fastPathTimeoutMs: Long = OutpostPushExtras.FAST_PATH_TIMEOUT_MS,
  private val cachedTokenInspectTimeoutMs: Long = OutpostPushExtras.CACHED_TOKEN_INSPECT_TIMEOUT_MS,
  private val silentOpTimeoutMs: Long = OutpostPushExtras.SERVICE_SILENT_OP_TIMEOUT_MS,
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val timezoneProvider: () -> String = { TimeZone.getDefault().id },
  private val challengeBuffer: OutpostPushChallengeBuffer = OutpostPushChallengeBuffer(),
  private val mailSyncWakeScheduler: PushMailSyncWakeScheduler? = null
) {

  suspend fun handleMessage(data: Map<String, String>): MessageHandlingOutcome {
    return when (data["op"]?.trim()) {
      OutpostPushExtras.OP_NOTIFY -> handleNotify(data)
      OutpostPushExtras.OP_DISMISS -> handleDismiss(data)
      OutpostPushExtras.OP_SWEEP -> handleSweep()
      OutpostPushExtras.OP_CHALLENGE -> handleChallenge(data)
      else -> MessageHandlingOutcome.IGNORED
    }
  }

  suspend fun handleDeletedMessages(): SweepDeliveredResult {
    return withTimeoutOrNull(silentOpTimeoutMs) {
      sweeper.sweepDelivered()
    } ?: SweepDeliveredResult(
      status = "error",
      checkedCount = 0,
      removedCount = 0,
      badge = null,
      message = "Sweep timed out within service window."
    )
  }

  private suspend fun handleNotify(data: Map<String, String>): MessageHandlingOutcome {
    val reference = data[OutpostPushExtras.REFERENCE]?.trim()?.takeIf { it.isNotEmpty() }
    val eventType = OutpostPushExtras.normalizeEventType(data[OutpostPushExtras.EVENT_TYPE])
    val collapseId = data[OutpostPushExtras.COLLAPSE_ID]?.trim()?.takeIf { it.isNotEmpty() }
      ?: reference?.let { "outpost-push-$it" }
      ?: "outpost-push-generic"

    if (foregroundState.isAppForegrounded()) {
      return handleForegroundNotify(reference, collapseId, eventType)
    }

    presenter.ensureChannels()

    if (reference == null) {
      val fallback = PushNotificationPayload.fallback(null, collapseId, eventType)
      presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
      return MessageHandlingOutcome.FALLBACK_ONLY
    }

    // Bound cached-token inspection so an in-flight token refresh on another thread
    // can never stall `onMessageReceived` past Firebase's execution window.
    val cached = withTimeoutOrNull(cachedTokenInspectTimeoutMs) {
      authBridge.inspectCachedToken()
    } ?: CachedTokenCheck.NeedsRefresh(null)

    return when (cached) {
      is CachedTokenCheck.SignedOut -> {
        val fallback = PushNotificationPayload.fallback(
          reference = reference,
          collapseId = collapseId,
          eventType = eventType,
          body = OutpostPushExtras.FALLBACK_BODY_SIGN_IN
        )
        presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
        MessageHandlingOutcome.FALLBACK_ONLY
      }

      is CachedTokenCheck.NeedsRefresh -> {
        val fallback = PushNotificationPayload.fallback(
          reference = reference,
          collapseId = collapseId,
          eventType = eventType,
          body = OutpostPushExtras.FALLBACK_BODY_OPEN
        )
        presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
        hydrationScheduler.enqueueExpedited(
          HydrationWorkRequest(
            reference = reference,
            collapseId = collapseId,
            eventType = eventType
          )
        )
        maybeEnqueueNewMailSyncWake(reference, collapseId, eventType)
        MessageHandlingOutcome.FALLBACK_AND_ENQUEUED
      }

      is CachedTokenCheck.Valid -> {
        val fastPathResult = attemptFastPathHydration(
          instanceUrl = cached.instanceUrl,
          accessToken = cached.accessToken,
          reference = reference,
          collapseId = collapseId,
          eventType = eventType
        )
        when (fastPathResult) {
          is FastPathResult.Resolved -> {
            presenter.cancelNotification(collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)
            MessageHandlingOutcome.FAST_PATH_SKIPPED_RESOLVED
          }

          is FastPathResult.Hydrated -> {
            presenter.postNotification(collapseId, fastPathResult.payload, onlyAlertOnce = false)
            maybeEnqueueNewMailSyncWake(reference, collapseId, eventType)
            MessageHandlingOutcome.FAST_PATH_POSTED
          }

          is FastPathResult.Unauthorized -> {
            // Cached token was rejected; post coarse fallback now and pass only a
            // SHA-256 hash to WorkManager so no raw token is written to disk.
            val fallback = PushNotificationPayload.fallback(
              reference = reference,
              collapseId = collapseId,
              eventType = eventType,
              body = OutpostPushExtras.FALLBACK_BODY_OPEN
            )
            presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
            hydrationScheduler.enqueueExpedited(
              HydrationWorkRequest(
                reference = reference,
                collapseId = collapseId,
                eventType = eventType,
                staleTokenSha256 = Base64UrlCodec.sha256Hex(cached.accessToken)
              )
            )
            maybeEnqueueNewMailSyncWake(reference, collapseId, eventType)
            MessageHandlingOutcome.FALLBACK_AND_ENQUEUED
          }

          is FastPathResult.NotFound -> {
            val fallback = PushNotificationPayload.fallback(
              reference = reference,
              collapseId = collapseId,
              eventType = eventType,
              body = OutpostPushExtras.FALLBACK_BODY_OPEN
            )
            presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
            MessageHandlingOutcome.FALLBACK_ONLY
          }

          is FastPathResult.TimedOutOrTransient -> {
            val fallback = PushNotificationPayload.fallback(
              reference = reference,
              collapseId = collapseId,
              eventType = eventType,
              body = OutpostPushExtras.FALLBACK_BODY_OPEN
            )
            presenter.postNotification(collapseId, fallback, onlyAlertOnce = false)
            hydrationScheduler.enqueueExpedited(
              HydrationWorkRequest(
                reference = reference,
                collapseId = collapseId,
                eventType = eventType
              )
            )
            maybeEnqueueNewMailSyncWake(reference, collapseId, eventType)
            MessageHandlingOutcome.FALLBACK_AND_ENQUEUED
          }
        }
      }
    }
  }

  private fun maybeEnqueueNewMailSyncWake(
    reference: String,
    collapseId: String,
    eventType: String?
  ) {
    if (eventType != OutpostPushExtras.EVENT_MAIL) {
      return
    }
    mailSyncWakeScheduler?.enqueueNewMailWake(
      PushMailSyncWakeRequest(
        reference = reference,
        collapseId = collapseId,
        eventType = OutpostPushExtras.EVENT_MAIL
      )
    )
  }

  private suspend fun handleForegroundNotify(
    reference: String?,
    collapseId: String,
    eventType: String?
  ): MessageHandlingOutcome {
    if (reference != null) {
      val cached = withTimeoutOrNull(cachedTokenInspectTimeoutMs) {
        authBridge.inspectCachedToken()
      }
      if (cached is CachedTokenCheck.Valid) {
        when (
          val res = attemptFastPathHydration(
            instanceUrl = cached.instanceUrl,
            accessToken = cached.accessToken,
            reference = reference,
            collapseId = collapseId,
            eventType = eventType
          )
        ) {
          is FastPathResult.Resolved -> return MessageHandlingOutcome.FOREGROUND_SUPPRESSED_RESOLVED
          is FastPathResult.Hydrated -> {
            eventSink.emitForegroundPushAlert(
              ForegroundPushAlertEvent(
                payload = res.payload,
                receivedAt = OutpostPushExtras.formatIso8601Utc(clock())
              )
            )
            return MessageHandlingOutcome.FOREGROUND_EMITTED
          }
          else -> {
            // Fall through and emit coarse foreground alert event without posting an OS banner.
          }
        }
      }
    }

    val fallback = PushNotificationPayload.fallback(reference, collapseId, eventType)
    eventSink.emitForegroundPushAlert(
      ForegroundPushAlertEvent(
        payload = fallback,
        receivedAt = OutpostPushExtras.formatIso8601Utc(clock())
      )
    )
    return MessageHandlingOutcome.FOREGROUND_EMITTED
  }

  private fun handleDismiss(data: Map<String, String>): MessageHandlingOutcome {
    val collapseId = data[OutpostPushExtras.COLLAPSE_ID]?.trim()?.takeIf { it.isNotEmpty() }
      ?: return MessageHandlingOutcome.IGNORED
    hydrationScheduler.cancel(collapseId)
    presenter.cancelNotification(collapseId, OutpostPushExtras.FIXED_NOTIFICATION_ID)
    return MessageHandlingOutcome.DISMISSED
  }

  private suspend fun handleSweep(): MessageHandlingOutcome {
    withTimeoutOrNull(silentOpTimeoutMs) {
      sweeper.sweepDelivered()
    }
    return MessageHandlingOutcome.SWEPT
  }

  private suspend fun handleChallenge(data: Map<String, String>): MessageHandlingOutcome {
    val challengeNonce = data["challenge_nonce"]?.trim()?.takeIf { it.isNotEmpty() }
      ?: return MessageHandlingOutcome.IGNORED
    val incomingInstanceHash = data["instance_id_hash"]?.trim()?.lowercase(Locale.US)
      ?.takeIf { OutpostPushExtras.isValidSha256Hex(it) }
      ?: return MessageHandlingOutcome.IGNORED

    val pending = stateStorage.readPendingChallengeContext()
    if (pending == null) {
      challengeBuffer.store(
        BufferedPushChallenge(
          challengeNonce = challengeNonce,
          instanceIdHash = incomingInstanceHash,
          receivedAtMs = clock()
        )
      )
      // Re-check after buffering to close the narrow window where JS wrote
      // PendingChallengeContext and ran replay between reading null and storing.
      if (stateStorage.readPendingChallengeContext() != null) {
        return replayBufferedChallengeIfMatched()
          ?: MessageHandlingOutcome.CHALLENGE_BUFFERED_AWAITING_CONTEXT
      }
      return MessageHandlingOutcome.CHALLENGE_BUFFERED_AWAITING_CONTEXT
    }

    return verifyChallenge(challengeNonce, incomingInstanceHash, pending)
  }

  /**
   * Checks whether an early silent FCM challenge arrived before
   * `setPendingChallengeContext` ran. If present, unexpired, and matching
   * `pending.instanceIdHash`, signs and verifies it immediately.
   */
  suspend fun replayBufferedChallengeIfMatched(): MessageHandlingOutcome? {
    val pending = stateStorage.readPendingChallengeContext() ?: return null
    val candidate = challengeBuffer.takeValid(clock()) ?: return null

    val expectedBytes = pending.instanceIdHash.trim().lowercase(Locale.US).toByteArray(Charsets.UTF_8)
    val incomingBytes = candidate.instanceIdHash.toByteArray(Charsets.UTF_8)
    if (!MessageDigest.isEqual(expectedBytes, incomingBytes)) {
      challengeBuffer.storeIfEmpty(candidate)
      return MessageHandlingOutcome.CHALLENGE_REJECTED_MISMATCH
    }

    val outcome = verifyChallenge(candidate.challengeNonce, candidate.instanceIdHash, pending)
    if (outcome != MessageHandlingOutcome.CHALLENGE_VERIFIED) {
      challengeBuffer.storeIfEmpty(candidate)
    }
    return outcome
  }

  private suspend fun verifyChallenge(
    challengeNonce: String,
    incomingInstanceHash: String,
    pending: PendingChallengeContext
  ): MessageHandlingOutcome {
    val expectedBytes = pending.instanceIdHash.trim().lowercase(Locale.US).toByteArray(Charsets.UTF_8)
    val incomingBytes = incomingInstanceHash.toByteArray(Charsets.UTF_8)
    if (!MessageDigest.isEqual(expectedBytes, incomingBytes)) {
      return MessageHandlingOutcome.CHALLENGE_REJECTED_MISMATCH
    }

    return withTimeoutOrNull(silentOpTimeoutMs) {
      val signed = runCatching {
        crypto.signChallenge(
          challengeNonce = challengeNonce,
          deviceToken = pending.deviceToken,
          instanceIdHash = incomingInstanceHash
        )
      }.getOrNull() ?: return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_FAILED

      var authToken = when (val res = authBridge.acquireAccessToken(force = false)) {
        is PushAuthTokenResult.Ok -> res
        else -> return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_FAILED
      }

      val verifyBody = JSONObject().apply {
        put("challenge_nonce", challengeNonce)
        put("device_signature", signed.deviceSignature)
        put("device_public_key_alg", signed.devicePublicKeyAlg)
        put("device_public_key", signed.devicePublicKey)
      }.toString()

      var retriedAfter401 = false
      while (true) {
        val verifyUrl = PushInstanceUrls.verifyDeviceUrl(authToken.instanceUrl, pending.deviceId)
          ?: return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_FAILED

        val response = try {
          httpClient.postJson(
            url = verifyUrl,
            headers = mapOf(
              "Authorization" to "Bearer ${authToken.accessToken}",
              "X-Outpost-Mobile-Protocol" to OutpostPushExtras.MOBILE_PROTOCOL_REVISION.toString()
            ),
            jsonBody = verifyBody,
            timeoutMs = OutpostPushExtras.HYDRATION_HTTP_TIMEOUT_MS
          )
        } catch (_: Exception) {
          return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_FAILED
        }

        if (response.statusCode in 200..299) {
          stateStorage.writePendingChallengeContext(null)
          challengeBuffer.clear()
          eventSink.emitChallengeVerified(
            ChallengeVerifiedEvent(
              deviceId = pending.deviceId,
              verifiedAt = OutpostPushExtras.formatIso8601Utc(clock())
            )
          )
          return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_VERIFIED
        }

        if (response.statusCode == 401 && !retriedAfter401) {
          retriedAfter401 = true
          val refreshed = authBridge.acquireAccessToken(
            force = true,
            staleAccessToken = authToken.accessToken
          )
          if (refreshed is PushAuthTokenResult.Ok) {
            authToken = refreshed
            continue
          }
        }

        return@withTimeoutOrNull MessageHandlingOutcome.CHALLENGE_FAILED
      }
      @Suppress("UNREACHABLE_CODE")
      MessageHandlingOutcome.CHALLENGE_FAILED
    } ?: MessageHandlingOutcome.CHALLENGE_FAILED
  }

  private sealed class FastPathResult {
    data class Hydrated(val payload: PushNotificationPayload) : FastPathResult()
    object Resolved : FastPathResult()
    object Unauthorized : FastPathResult()
    object NotFound : FastPathResult()
    object TimedOutOrTransient : FastPathResult()
  }

  private suspend fun attemptFastPathHydration(
    instanceUrl: String,
    accessToken: String,
    reference: String,
    collapseId: String,
    eventType: String?
  ): FastPathResult {
    val detailUrl = PushInstanceUrls.detailUrl(instanceUrl, reference, eventType)
      ?: return FastPathResult.TimedOutOrTransient

    val response = withTimeoutOrNull(fastPathTimeoutMs) {
      try {
        httpClient.get(
          url = detailUrl,
          headers = buildHeaders(accessToken),
          timeoutMs = fastPathTimeoutMs.toInt().coerceAtLeast(1)
        )
      } catch (_: Exception) {
        null
      }
    } ?: return FastPathResult.TimedOutOrTransient

    return when {
      response.statusCode == 401 -> FastPathResult.Unauthorized
      response.statusCode == 404 -> FastPathResult.NotFound
      response.statusCode in 200..299 -> {
        val json = runCatching { JSONObject(response.body) }.getOrNull()
          ?: return FastPathResult.TimedOutOrTransient
        val detail = PushNotificationDetail.fromJson(json, eventType, reference, collapseId)
        if (detail.resolved) {
          FastPathResult.Resolved
        } else {
          FastPathResult.Hydrated(detail.toPayload(reference, collapseId))
        }
      }
      else -> FastPathResult.TimedOutOrTransient
    }
  }

  private fun buildHeaders(accessToken: String): Map<String, String> = buildMap {
    put("Authorization", "Bearer $accessToken")
    put("X-Outpost-Mobile-Protocol", OutpostPushExtras.MOBILE_PROTOCOL_REVISION.toString())
    val tz = timezoneProvider().trim()
    if (tz.isNotEmpty() && tz != "Local") {
      put("X-Outpost-Timezone", tz)
    }
  }
}

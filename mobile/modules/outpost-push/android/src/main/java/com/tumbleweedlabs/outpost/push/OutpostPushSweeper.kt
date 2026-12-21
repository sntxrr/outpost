package com.tumbleweedlabs.outpost.push

import org.json.JSONArray
import org.json.JSONObject
import java.util.TimeZone

/**
 * Native `sweepDelivered()` implementation reading `reference` and `collapse_id`
 * from active notifications' `Notification.extras`, calling
 * `POST /api/v1/push/notifications/status` in chunks of up to 200, and cancelling
 * every notification reported as `resolved: true`.
 */
class OutpostPushSweeper(
  private val authBridge: PushAuthBridge,
  private val httpClient: PushHttpClient,
  private val presenter: PushNotificationPresenter,
  private val hydrationScheduler: PushHydrationScheduler? = null,
  private val timezoneProvider: () -> String = { TimeZone.getDefault().id }
) {
  suspend fun sweepDelivered(): SweepDeliveredResult {
    val active = presenter.listActiveNotifications()
    val withRefs = active.filter { !it.reference.isNullOrBlank() }
    if (withRefs.isEmpty()) {
      return SweepDeliveredResult(
        status = "ok",
        checkedCount = 0,
        removedCount = 0,
        badge = null
      )
    }

    var authToken = when (val tokenRes = authBridge.acquireAccessToken(force = false)) {
      is PushAuthTokenResult.Ok -> tokenRes
      is PushAuthTokenResult.SignedOut -> return SweepDeliveredResult(
        status = "unauthenticated",
        checkedCount = withRefs.size,
        removedCount = 0,
        badge = null
      )
      is PushAuthTokenResult.TransientError -> return SweepDeliveredResult(
        status = "error",
        checkedCount = withRefs.size,
        removedCount = 0,
        badge = null,
        message = tokenRes.message
      )
    }

    val byReference = LinkedHashMap<String, MutableList<ActiveDeliveredNotification>>()
    for (item in withRefs) {
      val ref = item.reference!!.trim()
      byReference.getOrPut(ref) { mutableListOf() }.add(item)
    }

    val allRefs = byReference.keys.toList()
    var removedCount = 0
    var latestBadge: Int? = null
    var refreshedOn401 = false

    var offset = 0
    while (offset < allRefs.size) {
      val batch = allRefs.subList(offset, minOf(offset + OutpostPushExtras.STATUS_BATCH_LIMIT, allRefs.size))
      val statusUrl = PushInstanceUrls.statusUrl(authToken.instanceUrl)
        ?: return SweepDeliveredResult(
          status = "error",
          checkedCount = withRefs.size,
          removedCount = removedCount,
          badge = latestBadge,
          message = "Stored Instance URL is invalid."
        )

      val body = JSONObject().put("references", JSONArray(batch)).toString()
      val response = try {
        httpClient.postJson(
          url = statusUrl,
          headers = buildHeaders(authToken.accessToken),
          jsonBody = body,
          timeoutMs = OutpostPushExtras.HYDRATION_HTTP_TIMEOUT_MS
        )
      } catch (e: Exception) {
        return SweepDeliveredResult(
          status = "error",
          checkedCount = withRefs.size,
          removedCount = removedCount,
          badge = latestBadge,
          message = e.message ?: "Network error checking notification status."
        )
      }

      if (response.statusCode == 401) {
        if (!refreshedOn401) {
          refreshedOn401 = true
          val retryToken = authBridge.acquireAccessToken(
            force = true,
            staleAccessToken = authToken.accessToken
          )
          when (retryToken) {
            is PushAuthTokenResult.Ok -> {
              authToken = retryToken
              continue
            }
            is PushAuthTokenResult.SignedOut -> return SweepDeliveredResult(
              status = "unauthenticated",
              checkedCount = withRefs.size,
              removedCount = removedCount,
              badge = latestBadge
            )
            is PushAuthTokenResult.TransientError -> return SweepDeliveredResult(
              status = "error",
              checkedCount = withRefs.size,
              removedCount = removedCount,
              badge = latestBadge,
              message = retryToken.message
            )
          }
        }
        return SweepDeliveredResult(
          status = "unauthenticated",
          checkedCount = withRefs.size,
          removedCount = removedCount,
          badge = latestBadge
        )
      }

      if (response.statusCode !in 200..299) {
        return SweepDeliveredResult(
          status = "error",
          checkedCount = withRefs.size,
          removedCount = removedCount,
          badge = latestBadge,
          message = "Status check failed with HTTP ${response.statusCode}."
        )
      }

      val parsed = runCatching { JSONObject(response.body) }.getOrNull()
        ?: return SweepDeliveredResult(
          status = "error",
          checkedCount = withRefs.size,
          removedCount = removedCount,
          badge = latestBadge,
          message = "Malformed status response."
        )

      if (parsed.has("badge") && !parsed.isNull("badge")) {
        val b = parsed.optInt("badge", -1)
        if (b >= 0) latestBadge = b
      }

      val statuses = parsed.optJSONObject("statuses")
      if (statuses != null) {
        for (ref in batch) {
          val entry = statuses.optJSONObject(ref)
          if (entry != null && entry.optBoolean("resolved", false)) {
            val targets = byReference[ref].orEmpty()
            for (target in targets) {
              val cancelTag = target.tag ?: target.collapseId
              if (!cancelTag.isNullOrEmpty()) {
                presenter.cancelNotification(cancelTag, target.id)
                hydrationScheduler?.cancel(cancelTag)
                removedCount += 1
              }
            }
          }
        }
      }

      offset += batch.size
    }

    return SweepDeliveredResult(
      status = "ok",
      checkedCount = withRefs.size,
      removedCount = removedCount,
      badge = latestBadge
    )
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

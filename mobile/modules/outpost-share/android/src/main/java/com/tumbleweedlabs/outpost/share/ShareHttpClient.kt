package com.tumbleweedlabs.outpost.share

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreProvider
import com.tumbleweedlabs.outpost.authstore.RefreshOptions
import com.tumbleweedlabs.outpost.authstore.RefreshResult
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.ByteArrayOutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL

data class ShareHttpRequest(
  val method: String,
  val url: String,
  val headers: Map<String, String> = emptyMap(),
  val body: ByteArray? = null
)

data class ShareHttpResponse(
  val statusCode: Int,
  val body: ByteArray
)

interface ShareHttpClient {
  fun send(request: ShareHttpRequest): ShareHttpResponse
}

/**
 * Ephemeral `HttpURLConnection`-backed HTTP client (no caches, no cookies, tight
 * timeouts) tailored to Android's native Share Activity responsiveness budget.
 */
class HttpUrlConnectionShareHttpClient(
  private val connectTimeoutMs: Int = DEFAULT_TIMEOUT_MS,
  private val readTimeoutMs: Int = DEFAULT_TIMEOUT_MS
) : ShareHttpClient {
  override fun send(request: ShareHttpRequest): ShareHttpResponse {
    val connection = (URL(request.url).openConnection() as HttpURLConnection).apply {
      requestMethod = request.method
      connectTimeout = connectTimeoutMs
      readTimeout = readTimeoutMs
      useCaches = false
      defaultUseCaches = false
      instanceFollowRedirects = false
      for ((name, value) in request.headers) {
        setRequestProperty(name, value)
      }
      if (request.body != null) {
        doOutput = true
        setFixedLengthStreamingMode(request.body.size)
      }
    }

    try {
      if (request.body != null) {
        connection.outputStream.use { out ->
          out.write(request.body)
          out.flush()
        }
      }
      val statusCode = connection.responseCode
      val stream = if (statusCode in 200..399) connection.inputStream else connection.errorStream
      val responseBytes = stream?.use { input ->
        val buffer = ByteArrayOutputStream()
        val chunk = ByteArray(8192)
        while (true) {
          val read = input.read(chunk)
          if (read <= 0) break
          buffer.write(chunk, 0, read)
        }
        buffer.toByteArray()
      } ?: ByteArray(0)
      return ShareHttpResponse(statusCode = statusCode, body = responseBytes)
    } finally {
      connection.disconnect()
    }
  }

  companion object {
    const val DEFAULT_TIMEOUT_MS = 8_000
  }
}

object ShareInstanceUrlResolver {
  fun resolve(instanceUrl: String, apiPath: String): String? {
    val normalizedOrigin = ShareUrlClassifier.normalizeOrigin(instanceUrl) ?: return null
    val baseUri = try {
      URI(normalizedOrigin)
    } catch (_: Exception) {
      return null
    }
    val cleanPath = if (apiPath.startsWith("/")) apiPath else "/$apiPath"
    return try {
      URI(baseUri.scheme, null, baseUri.host, baseUri.port, cleanPath, null, null).toASCIIString()
    } catch (_: Exception) {
      null
    }
  }
}

/**
 * Authenticates Share Activity inline HTTP requests via [OutpostAuthStoreCore]
 * (obtained from [OutpostAuthStoreProvider]) and an in-process Kotlin [Mutex] so
 * concurrent token refreshes serialize cleanly without racing refresh-token rotation.
 */
class ShareAuthBridge(
  private val authStore: OutpostAuthStoreCore,
  private val refreshMutex: Mutex = SharedRefreshLock.mutex,
  private val clock: () -> Long = { System.currentTimeMillis() }
) {
  sealed class AccessTokenOutcome {
    data class Ready(val instanceUrl: String, val accessToken: String) : AccessTokenOutcome()
    object Unauthenticated : AccessTokenOutcome()
    data class TransientFailure(val message: String) : AccessTokenOutcome()
  }

  suspend fun acquireAccessToken(
    leewaySeconds: Long = RefreshOptions.DEFAULT_LEEWAY_SECONDS,
    lockTimeoutMs: Long? = DEFAULT_LOCK_TIMEOUT_MS
  ): AccessTokenOutcome = refreshMutex.withLock {
    when (val read = authStore.readCredentials()) {
      is CredentialReadResult.Empty, is CredentialReadResult.Unreadable -> AccessTokenOutcome.Unauthenticated
      is CredentialReadResult.TemporarilyUnavailable -> AccessTokenOutcome.TransientFailure(read.message)
      is CredentialReadResult.Ok -> {
        val record = read.record
        val hasPendingAttempt = !record.pendingAttemptId.isNullOrBlank()
        val expiresMs = OutpostAuthStoreCore.parseIso8601UtcMillis(record.accessExpiresAt)
        val isFresh = expiresMs != null && (expiresMs - clock()) > leewaySeconds * 1000L
        if (!hasPendingAttempt && record.accessToken.isNotBlank() && isFresh) {
          return@withLock AccessTokenOutcome.Ready(
            instanceUrl = record.instanceUrl,
            accessToken = record.accessToken
          )
        }
        val refreshResult = authStore.refresh(
          RefreshOptions(
            force = false,
            staleAccessToken = null,
            leewaySeconds = leewaySeconds,
            devicePlatform = "android",
            lockTimeoutMs = lockTimeoutMs
          )
        )
        mapRefreshResult(refreshResult, fallbackInstanceUrl = record.instanceUrl)
      }
    }
  }

  suspend fun refreshAfterUnauthorized(
    staleAccessToken: String,
    fallbackInstanceUrl: String,
    lockTimeoutMs: Long? = DEFAULT_LOCK_TIMEOUT_MS
  ): AccessTokenOutcome = refreshMutex.withLock {
    val refreshResult = authStore.refresh(
      RefreshOptions(
        force = true,
        staleAccessToken = staleAccessToken,
        devicePlatform = "android",
        lockTimeoutMs = lockTimeoutMs
      )
    )
    mapRefreshResult(refreshResult, fallbackInstanceUrl = fallbackInstanceUrl)
  }

  private fun mapRefreshResult(
    result: RefreshResult,
    fallbackInstanceUrl: String
  ): AccessTokenOutcome = when (result) {
    is RefreshResult.Ok -> AccessTokenOutcome.Ready(
      instanceUrl = fallbackInstanceUrl,
      accessToken = result.accessToken
    )
    is RefreshResult.NoCredentials, is RefreshResult.TerminalRejected -> AccessTokenOutcome.Unauthenticated
    is RefreshResult.TransientError -> AccessTokenOutcome.TransientFailure(result.message)
    is RefreshResult.AppTooOld -> AccessTokenOutcome.TransientFailure("Outpost app version requires update.")
  }

  object SharedRefreshLock {
    val mutex: Mutex = Mutex()
  }

  companion object {
    const val DEFAULT_LOCK_TIMEOUT_MS = 3_000L

    fun forContext(context: Context): ShareAuthBridge {
      return ShareAuthBridge(OutpostAuthStoreProvider.get(context))
    }
  }
}

package com.tumbleweedlabs.outpost.push

import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.withContext
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.util.Locale
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException

data class PushHttpResponse(
  val statusCode: Int,
  val body: String
)

interface PushHttpClient {
  @Throws(IOException::class)
  suspend fun get(
    url: String,
    headers: Map<String, String>,
    timeoutMs: Int
  ): PushHttpResponse

  @Throws(IOException::class)
  suspend fun postJson(
    url: String,
    headers: Map<String, String>,
    jsonBody: String,
    timeoutMs: Int
  ): PushHttpResponse
}

/**
 * `HttpURLConnection`-backed push HTTP client that respects Android's
 * `network_security_config.xml` (trusting user-installed CAs per ADR-0035)
 * and disconnects sockets immediately when a coroutine timeout cancels.
 */
class HttpUrlConnectionPushHttpClient : PushHttpClient {
  override suspend fun get(
    url: String,
    headers: Map<String, String>,
    timeoutMs: Int
  ): PushHttpResponse = execute("GET", url, headers, null, timeoutMs)

  override suspend fun postJson(
    url: String,
    headers: Map<String, String>,
    jsonBody: String,
    timeoutMs: Int
  ): PushHttpResponse = execute("POST", url, headers, jsonBody, timeoutMs)

  private suspend fun execute(
    method: String,
    url: String,
    headers: Map<String, String>,
    jsonBody: String?,
    timeoutMs: Int
  ): PushHttpResponse = withContext(Dispatchers.IO) {
    val connection = (URL(url).openConnection() as HttpURLConnection).apply {
      requestMethod = method
      useCaches = false
      instanceFollowRedirects = false
      connectTimeout = timeoutMs
      readTimeout = timeoutMs
      setRequestProperty("Accept", "application/json")
      if (jsonBody != null) {
        doOutput = true
        setRequestProperty("Content-Type", "application/json; charset=utf-8")
      }
      for ((k, v) in headers) {
        setRequestProperty(k, v)
      }
    }

    suspendCancellableCoroutine { cont ->
      cont.invokeOnCancellation {
        runCatching { connection.disconnect() }
      }
      try {
        if (jsonBody != null) {
          val bytes = jsonBody.toByteArray(Charsets.UTF_8)
          connection.setFixedLengthStreamingMode(bytes.size)
          connection.outputStream.use { out ->
            out.write(bytes)
            out.flush()
          }
        }
        val statusCode = connection.responseCode
        val stream = if (statusCode in 200..299) connection.inputStream else connection.errorStream
        val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        if (cont.isActive) {
          cont.resume(PushHttpResponse(statusCode = statusCode, body = body))
        }
      } catch (t: Throwable) {
        if (cont.isActive) {
          cont.resumeWithException(t)
        }
      } finally {
        runCatching { connection.disconnect() }
      }
    }
  }
}

object PushInstanceUrls {
  fun resolveApiUrl(instanceUrl: String, encodedRelativePath: String, query: String? = null): String? {
    val trimmed = instanceUrl.trim()
    val uri = try {
      URI(trimmed)
    } catch (_: Exception) {
      return null
    }
    if (!uri.userInfo.isNullOrEmpty()) return null
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
    val host = uri.host?.lowercase(Locale.US) ?: return null
    if (host.isEmpty()) return null

    val allowed = when (scheme) {
      "https" -> true
      "http" -> host == "localhost" || host.endsWith(".localhost") || host == "127.0.0.1" || host == "::1" || host == "[::1]"
      else -> false
    }
    if (!allowed) return null

    val basePath = (uri.rawPath ?: "").trimEnd('/')
    val cleanRel = if (encodedRelativePath.startsWith("/")) encodedRelativePath else "/$encodedRelativePath"
    val origin = URI(scheme, null, uri.host, uri.port, null, null, null).toASCIIString()
    val base = "$origin$basePath$cleanRel"
    return if (!query.isNullOrEmpty()) "$base?$query" else base
  }

  fun detailUrl(instanceUrl: String, reference: String, eventType: String?): String? {
    val encodedRef = encodePathSegment(reference)
    val query = eventType?.trim()?.takeIf { it.isNotEmpty() }?.let { "type=${encodeQueryParam(it)}" }
    return resolveApiUrl(instanceUrl, "/api/v1/push/notifications/$encodedRef", query)
  }

  fun statusUrl(instanceUrl: String): String? =
    resolveApiUrl(instanceUrl, "/api/v1/push/notifications/status")

  fun verifyDeviceUrl(instanceUrl: String, deviceId: String): String? =
    resolveApiUrl(instanceUrl, "/api/v1/push/mobile/devices/${encodePathSegment(deviceId)}/verify")

  private fun encodePathSegment(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

  private fun encodeQueryParam(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")
}

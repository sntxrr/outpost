package com.tumbleweedlabs.outpost.documents

import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.RefreshOptions
import com.tumbleweedlabs.outpost.authstore.RefreshResult
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.net.ConnectException
import java.net.HttpURLConnection
import java.net.NoRouteToHostException
import java.net.SocketException
import java.net.SocketTimeoutException
import java.net.URI
import java.net.URL
import java.net.URLEncoder
import java.net.UnknownHostException

data class DocumentsHttpRequest(
  val method: String,
  val url: String,
  val headers: Map<String, String> = emptyMap(),
  val body: ByteArray? = null
)

data class DocumentsHttpResponse(
  val statusCode: Int,
  val headers: Map<String, String> = emptyMap(),
  val body: ByteArray = ByteArray(0)
) {
  fun headerValue(name: String): String? =
    headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
}

data class DocumentsDownloadResponse(
  val statusCode: Int,
  val headers: Map<String, String> = emptyMap(),
  val file: File? = null,
  val errorBody: ByteArray = ByteArray(0)
) {
  fun headerValue(name: String): String? =
    headers.entries.firstOrNull { it.key.equals(name, ignoreCase = true) }?.value
}

/**
 * Streaming-first HTTP seam for `OutpostDocumentsProvider`:
 * - `send`: small JSON API requests & thumbnails
 * - `downloadToFile`: streams response bytes directly to disk
 * - `uploadFile`: streams file bytes directly from disk
 */
interface DocumentsProviderHttpClient {
  fun send(request: DocumentsHttpRequest): DocumentsHttpResponse
  fun downloadToFile(request: DocumentsHttpRequest, destination: File): DocumentsDownloadResponse
  fun uploadFile(request: DocumentsHttpRequest, sourceFile: File): DocumentsHttpResponse
}

class HttpUrlConnectionDocumentsHttpClient(
  private val connectTimeoutMs: Int = DEFAULT_CONNECT_TIMEOUT_MS,
  private val readTimeoutMs: Int = DEFAULT_READ_TIMEOUT_MS,
  private val transferReadTimeoutMs: Int = DEFAULT_TRANSFER_READ_TIMEOUT_MS
) : DocumentsProviderHttpClient {
  override fun send(request: DocumentsHttpRequest): DocumentsHttpResponse {
    val conn = openConnection(request, readTimeoutMs)
    try {
      if (request.body != null) {
        conn.doOutput = true
        conn.setFixedLengthStreamingMode(request.body.size)
        conn.outputStream.use { out ->
          out.write(request.body)
          out.flush()
        }
      }
      val status = conn.responseCode
      val headers = extractHeaders(conn)
      val stream = if (status in 200..399) conn.inputStream else conn.errorStream
      val bytes = stream?.use { readBounded(it, MAX_JSON_RESPONSE_BYTES) } ?: ByteArray(0)
      return DocumentsHttpResponse(statusCode = status, headers = headers, body = bytes)
    } finally {
      conn.disconnect()
    }
  }

  override fun downloadToFile(request: DocumentsHttpRequest, destination: File): DocumentsDownloadResponse {
    val conn = openConnection(request, transferReadTimeoutMs)
    try {
      val status = conn.responseCode
      val headers = extractHeaders(conn)
      if (status !in 200..299) {
        val errBytes = conn.errorStream?.use { readBounded(it, MAX_ERROR_BODY_BYTES) } ?: ByteArray(0)
        return DocumentsDownloadResponse(statusCode = status, headers = headers, file = null, errorBody = errBytes)
      }
      destination.parentFile?.mkdirs()
      val tmp = File(destination.parentFile, "${destination.name}.part")
      conn.inputStream.use { input ->
        FileOutputStream(tmp).use { output ->
          val buffer = ByteArray(STREAM_BUFFER_BYTES)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            output.write(buffer, 0, read)
          }
          output.fd.sync()
        }
      }
      if (destination.exists()) destination.delete()
      if (!tmp.renameTo(destination)) {
        tmp.copyTo(destination, overwrite = true)
        tmp.delete()
      }
      return DocumentsDownloadResponse(statusCode = status, headers = headers, file = destination)
    } finally {
      conn.disconnect()
    }
  }

  override fun uploadFile(request: DocumentsHttpRequest, sourceFile: File): DocumentsHttpResponse {
    val conn = openConnection(request, transferReadTimeoutMs)
    try {
      conn.doOutput = true
      conn.setFixedLengthStreamingMode(sourceFile.length())
      conn.outputStream.use { output ->
        FileInputStream(sourceFile).use { input ->
          val buffer = ByteArray(STREAM_BUFFER_BYTES)
          while (true) {
            val read = input.read(buffer)
            if (read <= 0) break
            output.write(buffer, 0, read)
          }
        }
        output.flush()
      }
      val status = conn.responseCode
      val headers = extractHeaders(conn)
      val stream = if (status in 200..399) conn.inputStream else conn.errorStream
      val bytes = stream?.use { readBounded(it, MAX_JSON_RESPONSE_BYTES) } ?: ByteArray(0)
      return DocumentsHttpResponse(statusCode = status, headers = headers, body = bytes)
    } finally {
      conn.disconnect()
    }
  }

  private fun openConnection(request: DocumentsHttpRequest, socketReadTimeoutMs: Int): HttpURLConnection =
    (URL(request.url).openConnection() as HttpURLConnection).apply {
      requestMethod = request.method
      connectTimeout = connectTimeoutMs
      readTimeout = socketReadTimeoutMs
      useCaches = false
      defaultUseCaches = false
      instanceFollowRedirects = false
      for ((name, value) in request.headers) {
        setRequestProperty(name, value)
      }
    }

  private fun extractHeaders(conn: HttpURLConnection): Map<String, String> {
    val result = linkedMapOf<String, String>()
    for ((k, values) in conn.headerFields) {
      if (k != null && !values.isNullOrEmpty()) {
        result[k] = values.last()
      }
    }
    return result
  }

  private fun readBounded(stream: java.io.InputStream, maxBytes: Int): ByteArray {
    val out = ByteArrayOutputStream()
    val buf = ByteArray(8192)
    var total = 0
    while (total < maxBytes) {
      val toRead = minOf(buf.size, maxBytes - total)
      val read = stream.read(buf, 0, toRead)
      if (read <= 0) break
      out.write(buf, 0, read)
      total += read
    }
    return out.toByteArray()
  }

  companion object {
    const val DEFAULT_CONNECT_TIMEOUT_MS = 15_000
    const val DEFAULT_READ_TIMEOUT_MS = 30_000
    const val DEFAULT_TRANSFER_READ_TIMEOUT_MS = 300_000
    private const val STREAM_BUFFER_BYTES = 64 * 1024
    private const val MAX_JSON_RESPONSE_BYTES = 4 * 1024 * 1024
    private const val MAX_ERROR_BODY_BYTES = 64 * 1024
  }
}

object DocumentsInstanceUrlResolver {
  fun normalizeOrigin(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val uri = try {
      URI(trimmed)
    } catch (_: Exception) {
      return null
    }
    if (!uri.userInfo.isNullOrEmpty()) return null
    val scheme = uri.scheme?.lowercase() ?: return null
    val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    val allowed = when (scheme) {
      "https" -> true
      "http" -> host == "localhost" || host.endsWith(".localhost") || host == "127.0.0.1" || host == "::1"
      else -> false
    }
    if (!allowed) return null
    val normalizedPort = when {
      scheme == "https" && uri.port == 443 -> -1
      scheme == "http" && uri.port == 80 -> -1
      else -> uri.port
    }
    return try {
      URI(scheme, null, host, normalizedPort, "", null, null).toASCIIString().trimEnd('/')
    } catch (_: Exception) {
      null
    }
  }

  fun resolve(
    instanceUrl: String,
    apiPath: String,
    queryParams: List<Pair<String, String>> = emptyList()
  ): String? {
    val origin = normalizeOrigin(instanceUrl) ?: return null
    val cleanPath = if (apiPath.startsWith("/")) apiPath else "/$apiPath"
    val base = "$origin$cleanPath"
    if (queryParams.isEmpty()) return base
    val query = queryParams.joinToString("&") { (k, v) ->
      "${encodeQueryComponent(k)}=${encodeQueryComponent(v)}"
    }
    return "$base?$query"
  }

  fun encodePathSegment(segment: String): String =
    URLEncoder.encode(segment, "UTF-8").replace("+", "%20")

  private fun encodeQueryComponent(value: String): String =
    URLEncoder.encode(value, "UTF-8").replace("+", "%20")

  fun isOfflineOrNetworkError(error: Throwable): Boolean {
    if (error is DocumentsProviderException.ServerUnreachable) return true
    if (error is UnknownHostException ||
      error is ConnectException ||
      error is SocketTimeoutException ||
      error is NoRouteToHostException ||
      error is SocketException
    ) {
      return true
    }
    if (error is IOException && error !is DocumentsProviderException) {
      return true
    }
    val cause = error.cause
    return cause != null && cause !== error && isOfflineOrNetworkError(cause)
  }
}

/**
 * Authenticates `OutpostDocumentsProvider` calls via [OutpostAuthStoreCore] serialized
 * behind a shared Kotlin [Mutex] so concurrent SAF queries and background uploads never
 * race refresh-token rotation.
 */
class DocumentsAuthBridge(
  private val authStore: OutpostAuthStoreCore,
  private val refreshMutex: Mutex = SharedRefreshLock.mutex,
  private val clock: () -> Long = { System.currentTimeMillis() }
) {
  data class AuthenticatedContext(
    val instanceUrl: String,
    val accessToken: String,
    val userId: String?
  )

  sealed class TokenOutcome {
    data class Ready(val context: AuthenticatedContext) : TokenOutcome()
    object Unauthenticated : TokenOutcome()
    data class TransientFailure(val message: String) : TokenOutcome()
  }

  suspend fun acquireAccessToken(
    leewaySeconds: Long = RefreshOptions.DEFAULT_LEEWAY_SECONDS,
    lockTimeoutMs: Long? = DEFAULT_LOCK_TIMEOUT_MS
  ): TokenOutcome = refreshMutex.withLock {
    val marker = authStore.getSignInMarker()
    if (!marker.signedIn) {
      return@withLock TokenOutcome.Unauthenticated
    }

    when (val read = authStore.readCredentials()) {
      is CredentialReadResult.Empty, is CredentialReadResult.Unreadable -> TokenOutcome.Unauthenticated
      is CredentialReadResult.TemporarilyUnavailable -> TokenOutcome.TransientFailure(read.message)
      is CredentialReadResult.Ok -> {
        val record = read.record
        val hasPendingAttempt = !record.pendingAttemptId.isNullOrBlank()
        val expiresMs = OutpostAuthStoreCore.parseIso8601UtcMillis(record.accessExpiresAt)
        val isFresh = expiresMs != null && (expiresMs - clock()) > leewaySeconds * 1000L
        if (!hasPendingAttempt && record.accessToken.isNotBlank() && isFresh) {
          return@withLock TokenOutcome.Ready(
            AuthenticatedContext(
              instanceUrl = record.instanceUrl,
              accessToken = record.accessToken,
              userId = marker.userId
            )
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
        mapRefreshResult(refreshResult, fallbackInstanceUrl = record.instanceUrl, userId = marker.userId)
      }
    }
  }

  suspend fun refreshAfterUnauthorized(
    staleAccessToken: String,
    fallbackInstanceUrl: String,
    userId: String?,
    lockTimeoutMs: Long? = DEFAULT_LOCK_TIMEOUT_MS
  ): TokenOutcome = refreshMutex.withLock {
    val refreshResult = authStore.refresh(
      RefreshOptions(
        force = true,
        staleAccessToken = staleAccessToken,
        devicePlatform = "android",
        lockTimeoutMs = lockTimeoutMs
      )
    )
    mapRefreshResult(refreshResult, fallbackInstanceUrl = fallbackInstanceUrl, userId = userId)
  }

  private fun mapRefreshResult(
    result: RefreshResult,
    fallbackInstanceUrl: String,
    userId: String?
  ): TokenOutcome = when (result) {
    is RefreshResult.Ok -> TokenOutcome.Ready(
      AuthenticatedContext(
        instanceUrl = fallbackInstanceUrl,
        accessToken = result.accessToken,
        userId = userId
      )
    )
    is RefreshResult.NoCredentials, is RefreshResult.TerminalRejected -> TokenOutcome.Unauthenticated
    is RefreshResult.TransientError -> TokenOutcome.TransientFailure(result.message)
    is RefreshResult.AppTooOld -> TokenOutcome.TransientFailure("Outpost app version requires update.")
  }

  object SharedRefreshLock {
    val mutex: Mutex = Mutex()
  }

  companion object {
    const val DEFAULT_LOCK_TIMEOUT_MS = 5_000L
  }
}

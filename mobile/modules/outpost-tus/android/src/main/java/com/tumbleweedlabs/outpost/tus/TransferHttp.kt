package com.tumbleweedlabs.outpost.tus

import org.json.JSONObject
import java.net.URI

/** Dependency-free helpers for Outpost's HTTP surface used by native transfers. */
object TransferHttp {
  const val UPLOAD_FAILED = "upload_failed"
  const val DOWNLOAD_FAILED = "download_failed"
  private val itemIdPattern = Regex("^[A-Za-z0-9_-]+$")

  fun uploadsEndpoint(instanceUrl: String): String? = endpoint(instanceUrl, "/api/v1/uploads")

  fun downloadEndpoint(instanceUrl: String, itemId: String): String? =
    if (itemIdPattern.matches(itemId)) endpoint(instanceUrl, "/api/v1/drive/items/$itemId/download") else null

  /** HTTPS only, except plain HTTP on loopback for local development. */
  fun endpoint(instanceUrl: String, path: String): String? {
    val uri = try {
      URI(instanceUrl.trim())
    } catch (_: Exception) {
      return null
    }
    val scheme = uri.scheme?.lowercase() ?: return null
    val host = uri.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return null
    if (uri.userInfo != null) return null
    val loopback = host == "localhost" || host == "127.0.0.1" || host == "[::1]" || host == "::1"
    if (scheme != "https" && !(scheme == "http" && loopback)) return null
    val base = (uri.path ?: "").trim('/')
    val fullPath = if (base.isEmpty()) path else "/$base$path"
    return "$scheme://${uri.rawAuthority}$fullPath"
  }

  /**
   * True when [url] has the same scheme, host and effective port as [instanceUrl]. A `tus`
   * `Location` (and every later `HEAD`, `PATCH` or `DELETE` sent to it with the bearer
   * token) must stay on the Instance that issued it.
   */
  fun isSameOrigin(url: String, instanceUrl: String): Boolean {
    val expected = endpoint(instanceUrl, "/")?.let { runCatching { URI(it) }.getOrNull() } ?: return false
    val candidate = try {
      URI(url.trim())
    } catch (_: Exception) {
      return false
    }
    if (candidate.userInfo != null) return false
    val scheme = candidate.scheme?.lowercase() ?: return false
    val host = candidate.host?.lowercase()?.takeIf { it.isNotEmpty() } ?: return false
    if (scheme != expected.scheme?.lowercase() || host != expected.host?.lowercase()) return false
    return effectivePort(candidate) == effectivePort(expected)
  }

  private fun effectivePort(uri: URI): Int = when {
    uri.port != -1 -> uri.port
    uri.scheme.equals("https", ignoreCase = true) -> 443
    uri.scheme.equals("http", ignoreCase = true) -> 80
    else -> -1
  }

  /** Prefers the RFC 9457 problem `code` (e.g. `name_conflict`) over [fallbackCode]. */
  fun errorInfo(status: Int, body: String?, fallbackCode: String): TransferErrorInfo {
    var code = fallbackCode
    var message = "Request failed with HTTP $status"
    if (!body.isNullOrBlank()) {
      try {
        val json = JSONObject(body)
        json.optString("code").takeIf { it.isNotEmpty() }?.let { code = it }
        (json.optString("detail").takeIf { it.isNotEmpty() } ?: json.optString("title").takeIf { it.isNotEmpty() })
          ?.let { message = it }
      } catch (_: Exception) {
        // Non-JSON body: keep the generic message.
      }
    }
    if (status == 401) code = "unauthorized"
    // An expired or deleted tus session (24-hour expiry) answers 404 `not_found` (or no
    // body on HEAD). A more specific code, such as a missing parent folder, is kept.
    if ((status == 404 || status == 410) && fallbackCode == UPLOAD_FAILED && (code == fallbackCode || code == "not_found")) {
      code = "upload_session_expired"
    }
    return TransferErrorInfo(code = code, message = message, httpStatus = status)
  }

  /** Which request of a `tus` upload failed: the creation `POST`, the resume `HEAD`, or a chunk `PATCH`. */
  enum class UploadPhase { CREATE, RESUME, PATCH }

  enum class UploadFailureAction {
    /** Network or server trouble: let the scheduler run the transfer again later. */
    RETRY_LATER,
    /** The access token was rejected early: force a refresh and try once more. */
    REFRESH_TOKEN,
    /** The `tus` session is gone (expired or deleted): start a new one from the staged bytes. */
    SESSION_EXPIRED,
    /** The Instance refused the upload (conflict, precondition, quota…): surface it. */
    FAIL
  }

  /** [status] is -1 when no HTTP response arrived. */
  fun classifyUploadFailure(status: Int, phase: UploadPhase): UploadFailureAction = when {
    status == 401 -> UploadFailureAction.REFRESH_TOKEN
    status == -1 || status >= 500 || status == 408 || status == 429 -> UploadFailureAction.RETRY_LATER
    // On a chunk, 409 is `upload_offset_mismatch`: HEAD again and continue. On creation
    // it is a real conflict such as `name_conflict` and must reach the user.
    status == 409 && phase == UploadPhase.PATCH -> UploadFailureAction.RETRY_LATER
    (status == 404 || status == 410) && phase != UploadPhase.CREATE -> UploadFailureAction.SESSION_EXPIRED
    else -> UploadFailureAction.FAIL
  }

  /** `tus` `Upload-Metadata`: comma-separated `key base64(value)` pairs. */
  fun uploadMetadataHeader(metadata: Map<String, String>, encode: (ByteArray) -> String): String =
    metadata.entries.joinToString(",") { (key, value) -> "$key ${encode(value.toByteArray(Charsets.UTF_8))}" }

  /** Stable positive job id for a transfer, used for JobScheduler and notifications. */
  fun jobIdFor(transferId: String): Int = (transferId.hashCode() and 0x3fffffff) or 0x40000000
}

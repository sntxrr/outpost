package com.tumbleweedlabs.outpost.authstore

import org.json.JSONException
import org.json.JSONObject
import java.net.URI
import java.text.ParseException
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.TimeZone
import java.util.UUID
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

class OutpostAuthStoreCore(
  private val credentialStorage: CredentialStorage,
  private val signInMarkerStorage: SignInMarkerStorage,
  private val installMarkerStorage: InstallMarkerStorage,
  private val sharedMetadataStorage: SharedMetadataStorage = NoOpSharedMetadataStorage(),
  private val httpClient: AuthHttpClient = HttpUrlConnectionAuthHttpClient(),
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val generateAttemptId: () -> String = { UUID.randomUUID().toString().lowercase(Locale.US) },
  private val onBeforeRefreshRequest: ((AuthCredentialRecord) -> Unit)? = null
) {
  private val lock = ReentrantLock()

  fun readCredentials(): CredentialReadResult = lock.withLock {
    credentialStorage.read()
  }

  fun saveCredentials(record: AuthCredentialRecord, userId: String? = null) = lock.withLock {
    require(record.isValid()) { "AuthCredentialRecord is missing required fields" }
    credentialStorage.save(record)
    val existing = signInMarkerStorage.read()
    val resolvedUserId = userId?.trim()?.takeIf { it.isNotEmpty() }
      ?: if (existing.signedIn && existing.instanceUrl == record.instanceUrl && existing.familyId == record.familyId) {
        existing.userId
      } else {
        null
      }
    signInMarkerStorage.write(
      SignInMarker(
        signedIn = true,
        instanceUrl = record.instanceUrl,
        familyId = record.familyId,
        userId = resolvedUserId,
        updatedAt = formatIso8601Utc(clock())
      )
    )
  }

  /**
   * Updates the optional `user_id` field on an already-signed-in marker.
   * Safe no-op when signed out so metadata updates never mark a device signed in.
   */
  fun updateSignInMarkerUserId(userId: String?) = lock.withLock {
    val read = credentialStorage.read()
    if (read !is CredentialReadResult.Ok) {
      return@withLock
    }
    val record = read.record
    val existing = signInMarkerStorage.read()
    val normalizedUserId = userId?.trim()?.takeIf { it.isNotEmpty() }
    if (existing.signedIn &&
      existing.instanceUrl == record.instanceUrl &&
      existing.familyId == record.familyId &&
      existing.userId == normalizedUserId
    ) {
      return@withLock
    }
    signInMarkerStorage.write(
      SignInMarker(
        signedIn = true,
        instanceUrl = record.instanceUrl,
        familyId = record.familyId,
        userId = normalizedUserId,
        updatedAt = formatIso8601Utc(clock())
      )
    )
  }

  fun clearCredentials() = lock.withLock {
    var firstError: Throwable? = null
    try {
      credentialStorage.clear()
    } catch (t: Throwable) {
      firstError = t
    }
    try {
      signInMarkerStorage.clear()
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    try {
      sharedMetadataStorage.clearAll()
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    if (firstError != null) {
      throw firstError
    }
  }

  fun getSignInMarker(): SignInMarker = lock.withLock {
    signInMarkerStorage.read()
  }

  fun getSharedCapabilities(): SharedCapabilitiesMetadata? = sharedMetadataStorage.readCapabilities()

  fun setSharedCapabilities(metadata: SharedCapabilitiesMetadata) {
    sharedMetadataStorage.writeCapabilities(metadata)
  }

  fun getSharedAppLock(): SharedAppLockMetadata = sharedMetadataStorage.readAppLock()

  fun setSharedAppLock(metadata: SharedAppLockMetadata) {
    sharedMetadataStorage.writeAppLock(metadata)
  }

  fun getSharedDriveFolderSnapshot(): SharedDriveFolderSnapshot? = sharedMetadataStorage.readDriveFolderSnapshot()

  fun setSharedDriveFolderSnapshot(snapshot: SharedDriveFolderSnapshot) {
    sharedMetadataStorage.writeDriveFolderSnapshot(snapshot)
  }

  fun clearSharedMetadata() {
    sharedMetadataStorage.clearAll()
  }

  fun clearShareHandoff() {
    sharedMetadataStorage.clearShareHandoff()
  }

  fun hasInstallMarker(): Boolean = installMarkerStorage.exists()

  fun writeInstallMarker() {
    installMarkerStorage.write()
  }

  fun refresh(options: RefreshOptions = RefreshOptions()): RefreshResult {
    val timeoutMs = options.lockTimeoutMs ?: return lock.withLock { performLockedRefresh(options) }
    // A background refresh that finds another refresh in progress skips instead of queueing.
    val acquired = try {
      lock.tryLock(timeoutMs, TimeUnit.MILLISECONDS)
    } catch (_: InterruptedException) {
      // The OS cancelled the background work while it waited. Keep the interrupt
      // for the caller and report a skip, never a failed refresh.
      Thread.currentThread().interrupt()
      return RefreshResult.TransientError(
        message = "Background refresh was cancelled while waiting for another refresh.",
        errorCode = "lock_timeout"
      )
    }
    if (!acquired) {
      return RefreshResult.TransientError(
        message = "Another refresh is in progress; skipped this refresh.",
        errorCode = "lock_timeout"
      )
    }
    try {
      return performLockedRefresh(options)
    } finally {
      lock.unlock()
    }
  }

  private fun performLockedRefresh(options: RefreshOptions): RefreshResult {
    val record = when (val read = credentialStorage.read()) {
      is CredentialReadResult.Empty -> return RefreshResult.NoCredentials
      is CredentialReadResult.TemporarilyUnavailable -> return RefreshResult.TransientError(
        message = read.message,
        errorCode = read.code
      )
      is CredentialReadResult.Unreadable -> return RefreshResult.TerminalRejected(
        reason = TerminalRejectionReason.UNREADABLE_CREDENTIALS,
        errorCode = read.code,
        message = read.message
      )
      is CredentialReadResult.Ok -> read.record
    }

    val nowMs = clock()
    val pendingAttempt = record.pendingAttemptId?.trim()?.takeIf { it.isNotEmpty() }
    val hasPendingAttempt = pendingAttempt != null

    val tokenChangedSinceCallerFailed =
      !options.staleAccessToken.isNullOrEmpty() && record.accessToken != options.staleAccessToken

    val currentAccessValid =
      record.accessToken.isNotEmpty() &&
        isTokenStillValid(record.accessExpiresAt, nowMs, options.leewaySeconds)

    if (!hasPendingAttempt && currentAccessValid && (tokenChangedSinceCallerFailed || !options.force)) {
      return RefreshResult.Ok(
        accessToken = record.accessToken,
        accessExpiresAt = record.accessExpiresAt,
        familyId = record.familyId
      )
    }

    val tokenEndpoint = resolveTokenEndpointUrl(record.instanceUrl)
      ?: return RefreshResult.TransientError(
        message = "Stored instance URL is not a valid HTTPS origin",
        errorCode = "invalid_instance_url"
      )

    // Persist pending_attempt_id BEFORE sending the HTTP request so a crash or
    // lost response can safely retry with the same attempt_id within 72 hours.
    val attemptId: String
    val activeRecord: AuthCredentialRecord
    if (pendingAttempt != null) {
      attemptId = pendingAttempt
      activeRecord = record
    } else {
      attemptId = generateAttemptId()
      activeRecord = record.copy(pendingAttemptId = attemptId)
      try {
        credentialStorage.save(activeRecord)
      } catch (e: Exception) {
        return RefreshResult.TransientError(
          message = "Unable to persist pending_attempt_id before refresh: ${e.message ?: "storage error"}",
          errorCode = "storage_write_failed"
        )
      }
    }

    onBeforeRefreshRequest?.invoke(activeRecord)

    val formFields = mutableListOf(
      "grant_type" to "refresh_token",
      "client_id" to activeRecord.clientId,
      "refresh_token" to activeRecord.refreshToken,
      "attempt_id" to attemptId
    )
    options.deviceName?.takeIf { it.isNotEmpty() }?.let { formFields.add("device_name" to it) }
    options.devicePlatform?.takeIf { it.isNotEmpty() }?.let { formFields.add("device_platform" to it) }
    options.appVersion?.takeIf { it.isNotEmpty() }?.let { formFields.add("app_version" to it) }

    val requestStartedMs = clock()
    val response = try {
      httpClient.postForm(
        url = tokenEndpoint,
        headers = mapOf("X-Outpost-Mobile-Protocol" to options.protocolRevision.toString()),
        formFields = formFields
      )
    } catch (e: Exception) {
      return RefreshResult.TransientError(
        message = e.message ?: "Network error during token refresh",
        errorCode = "network_error"
      )
    }

    val json = parseJsonSafely(response.body)
    val errorField = json?.optString("error", "")?.takeIf { it.isNotEmpty() }
      ?: json?.optString("code", "")?.takeIf { it.isNotEmpty() }

    // 1. app_too_old: preserve stored credentials, pending_attempt_id, and sign-in marker untouched.
    if (response.statusCode == 426 || errorField == "app_too_old") {
      val minRev = if (json != null && json.has("min_mobile_protocol_revision") && !json.isNull("min_mobile_protocol_revision")) {
        json.optInt("min_mobile_protocol_revision", -1).takeIf { it >= 0 }
      } else {
        null
      }
      val serverVersion = json?.optString("server_version", "")?.takeIf { it.isNotEmpty() }
      return RefreshResult.AppTooOld(
        minMobileProtocolRevision = minRev,
        serverVersion = serverVersion
      )
    }

    // 2. Success: store new tokens and clear pending_attempt_id atomically.
    if (response.statusCode in 200..299) {
      val accessToken = json?.optString("access_token", "")?.trim() ?: ""
      val refreshToken = json?.optString("refresh_token", "")?.trim() ?: ""
      val expiresIn = if (json != null && json.has("expires_in") && !json.isNull("expires_in")) {
        json.optDouble("expires_in", Double.NaN).takeIf { it.isFinite() && it > 0.0 }
      } else {
        null
      }

      if (accessToken.isEmpty() || refreshToken.isEmpty() || expiresIn == null) {
        return RefreshResult.TransientError(
          message = "Malformed token response from Instance",
          httpStatus = response.statusCode,
          errorCode = "malformed_response"
        )
      }

      val familyId = json?.optString("family_id", "")?.trim()?.takeIf { it.isNotEmpty() }
        ?: activeRecord.familyId
      val accessExpiresAt = formatIso8601Utc(requestStartedMs + (expiresIn * 1000.0).toLong())

      val updated = activeRecord.copy(
        familyId = familyId,
        refreshToken = refreshToken,
        accessToken = accessToken,
        accessExpiresAt = accessExpiresAt,
        pendingAttemptId = null
      )

      try {
        credentialStorage.save(updated)
        try {
          val existingMarker = signInMarkerStorage.read()
          val preservedUserId =
            if (existingMarker.signedIn &&
              existingMarker.instanceUrl == updated.instanceUrl &&
              existingMarker.familyId == familyId
            ) {
              existingMarker.userId
            } else {
              null
            }
          signInMarkerStorage.write(
            SignInMarker(
              signedIn = true,
              instanceUrl = updated.instanceUrl,
              familyId = familyId,
              userId = preservedUserId,
              updatedAt = formatIso8601Utc(clock())
            )
          )
        } catch (_: Exception) {
          // Best-effort marker update; credentials are already safely persisted.
        }
      } catch (e: Exception) {
        return RefreshResult.TransientError(
          message = "Failed to persist refreshed tokens: ${e.message ?: "storage error"}",
          httpStatus = response.statusCode,
          errorCode = "storage_write_failed"
        )
      }

      return RefreshResult.Ok(
        accessToken = accessToken,
        accessExpiresAt = accessExpiresAt,
        familyId = familyId
      )
    }

    // 3. Definitive OAuth rejection: clear stored credentials, sign-in marker, and shared metadata.
    if (response.statusCode == 400 && errorField != null && DEFINITIVE_OAUTH_ERRORS.contains(errorField)) {
      try {
        credentialStorage.clear()
      } catch (_: Exception) {
      }
      try {
        signInMarkerStorage.clear()
      } catch (_: Exception) {
      }
      try {
        sharedMetadataStorage.clearAll()
      } catch (_: Exception) {
      }
      val description = json?.optString("error_description", "")?.takeIf { it.isNotEmpty() }
        ?: "Refresh token rejected ($errorField)"
      return RefreshResult.TerminalRejected(
        reason = TerminalRejectionReason.REFRESH_REJECTED,
        errorCode = errorField,
        message = description
      )
    }

    // 4. Transient error: preserve credentials and pending_attempt_id.
    val description = json?.optString("error_description", "")?.takeIf { it.isNotEmpty() }
      ?: "Token refresh failed with HTTP ${response.statusCode}"
    return RefreshResult.TransientError(
      message = description,
      httpStatus = response.statusCode,
      errorCode = errorField
    )
  }

  companion object {
    private val DEFINITIVE_OAUTH_ERRORS = setOf(
      "invalid_grant",
      "invalid_client",
      "invalid_scope",
      "unauthorized_client"
    )

    fun resolveTokenEndpointUrl(instanceUrl: String): String? {
      val trimmed = instanceUrl.trim()
      val uri = try {
        URI(trimmed)
      } catch (_: Exception) {
        return null
      }
      if (!uri.userInfo.isNullOrEmpty()) {
        return null
      }
      val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
      val host = uri.host?.lowercase(Locale.US) ?: return null
      if (host.isEmpty()) return null

      val allowed = when (scheme) {
        "https" -> true
        "http" -> host == "localhost" || host.endsWith(".localhost") || host == "127.0.0.1" || host == "::1" || host == "[::1]"
        else -> false
      }
      if (!allowed) return null

      val basePath = (uri.path ?: "").trimEnd('/')
      val normalized = URI(scheme, null, uri.host, uri.port, "$basePath/api/v1/oauth/token", null, null)
      return normalized.toASCIIString()
    }

    fun formatIso8601Utc(epochMs: Long): String {
      val fmt = SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS'Z'", Locale.US)
      fmt.timeZone = TimeZone.getTimeZone("UTC")
      return fmt.format(Date(epochMs))
    }

    private val ISO_FRACTION_REGEX = Regex("""(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2})\.(\d+)(Z|[+-]\d{2}:?\d{2})""")

    fun parseIso8601UtcMillis(raw: String): Long? {
      val trimmed = raw.trim()
      if (trimmed.isEmpty()) return null
      val normalized = ISO_FRACTION_REGEX.replace(trimmed) { match ->
        val base = match.groupValues[1]
        val frac = match.groupValues[2]
        val tz = match.groupValues[3]
        val millis = when {
          frac.length >= 3 -> frac.substring(0, 3)
          else -> frac.padEnd(3, '0')
        }
        "$base.$millis$tz"
      }
      val patterns = listOf(
        "yyyy-MM-dd'T'HH:mm:ss.SSS'Z'",
        "yyyy-MM-dd'T'HH:mm:ss'Z'",
        "yyyy-MM-dd'T'HH:mm:ss.SSSXXX",
        "yyyy-MM-dd'T'HH:mm:ssXXX"
      )
      for (pattern in patterns) {
        try {
          val fmt = SimpleDateFormat(pattern, Locale.US).apply {
            isLenient = false
            timeZone = TimeZone.getTimeZone("UTC")
          }
          val parsed = fmt.parse(normalized)
          if (parsed != null) {
            return parsed.time
          }
        } catch (_: ParseException) {
          // Try next format.
        } catch (_: IllegalArgumentException) {
          // Try next format.
        }
      }
      return null
    }

    private fun isTokenStillValid(
      accessExpiresAt: String,
      nowMs: Long,
      leewaySeconds: Long
    ): Boolean {
      val expiresMs = parseIso8601UtcMillis(accessExpiresAt) ?: return false
      return (expiresMs - nowMs) > leewaySeconds * 1000L
    }

    private fun parseJsonSafely(body: String): JSONObject? {
      if (body.isBlank()) return null
      return try {
        JSONObject(body)
      } catch (_: JSONException) {
        null
      }
    }
  }
}

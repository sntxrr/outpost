package com.tumbleweedlabs.outpost.authstore

import org.json.JSONObject

data class AuthCredentialRecord(
  val instanceUrl: String,
  val clientId: String,
  val familyId: String,
  val refreshToken: String,
  val accessToken: String,
  val accessExpiresAt: String,
  val pendingAttemptId: String? = null
) {
  fun isValid(): Boolean {
    return instanceUrl.trim().isNotEmpty() &&
      clientId.trim().isNotEmpty() &&
      familyId.trim().isNotEmpty() &&
      refreshToken.trim().isNotEmpty() &&
      accessToken.trim().isNotEmpty() &&
      accessExpiresAt.trim().isNotEmpty()
  }

  fun toJson(): JSONObject {
    return JSONObject().apply {
      put("instance_url", instanceUrl)
      put("client_id", clientId)
      put("family_id", familyId)
      put("refresh_token", refreshToken)
      put("access_token", accessToken)
      put("access_expires_at", accessExpiresAt)
      put("pending_attempt_id", pendingAttemptId ?: JSONObject.NULL)
    }
  }

  fun toMap(): Map<String, Any?> {
    return mapOf(
      "instance_url" to instanceUrl,
      "client_id" to clientId,
      "family_id" to familyId,
      "refresh_token" to refreshToken,
      "access_token" to accessToken,
      "access_expires_at" to accessExpiresAt,
      "pending_attempt_id" to pendingAttemptId
    )
  }

  companion object {
    fun fromJson(json: JSONObject): AuthCredentialRecord? {
      val instanceUrl = json.optString("instance_url", "")
      val clientId = json.optString("client_id", "")
      val familyId = json.optString("family_id", "")
      val refreshToken = json.optString("refresh_token", "")
      val accessToken = json.optString("access_token", "")
      val accessExpiresAt = json.optString("access_expires_at", "")
      val pendingAttemptId = if (json.isNull("pending_attempt_id")) {
        null
      } else {
        json.optString("pending_attempt_id", "").takeIf { it.isNotEmpty() }
      }

      val record = AuthCredentialRecord(
        instanceUrl = instanceUrl,
        clientId = clientId,
        familyId = familyId,
        refreshToken = refreshToken,
        accessToken = accessToken,
        accessExpiresAt = accessExpiresAt,
        pendingAttemptId = pendingAttemptId
      )
      return if (record.isValid()) record else null
    }

    fun fromMap(map: Map<String, Any?>): AuthCredentialRecord? {
      val instanceUrl = (map["instance_url"] as? String) ?: (map["instanceUrl"] as? String) ?: return null
      val clientId = (map["client_id"] as? String) ?: (map["clientId"] as? String) ?: return null
      val familyId = (map["family_id"] as? String) ?: (map["familyId"] as? String) ?: return null
      val refreshToken = (map["refresh_token"] as? String) ?: (map["refreshToken"] as? String) ?: return null
      val accessToken = (map["access_token"] as? String) ?: (map["accessToken"] as? String) ?: return null
      val accessExpiresAt = (map["access_expires_at"] as? String) ?: (map["accessExpiresAt"] as? String) ?: return null
      val rawPending = map["pending_attempt_id"] ?: map["pendingAttemptId"]
      val pendingAttemptId = (rawPending as? String)?.takeIf { it.isNotEmpty() }

      val record = AuthCredentialRecord(
        instanceUrl = instanceUrl,
        clientId = clientId,
        familyId = familyId,
        refreshToken = refreshToken,
        accessToken = accessToken,
        accessExpiresAt = accessExpiresAt,
        pendingAttemptId = pendingAttemptId
      )
      return if (record.isValid()) record else null
    }
  }
}

sealed class CredentialReadResult {
  object Empty : CredentialReadResult()
  data class Ok(val record: AuthCredentialRecord) : CredentialReadResult()
  data class TemporarilyUnavailable(val code: String, val message: String) : CredentialReadResult()
  data class Unreadable(val code: String, val message: String) : CredentialReadResult()

  fun toMap(): Map<String, Any?> = when (this) {
    is Empty -> mapOf("status" to "empty")
    is Ok -> mapOf("status" to "ok", "record" to record.toMap())
    is TemporarilyUnavailable -> mapOf(
      "status" to "temporarily_unavailable",
      "code" to code,
      "message" to message
    )
    is Unreadable -> mapOf("status" to "unreadable", "code" to code, "message" to message)
  }
}

data class SignInMarker(
  val signedIn: Boolean,
  val instanceUrl: String? = null,
  val familyId: String? = null,
  val userId: String? = null,
  val updatedAt: String? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("signedIn", signedIn)
    if (instanceUrl != null) put("instanceUrl", instanceUrl)
    if (familyId != null) put("familyId", familyId)
    if (!userId.isNullOrBlank()) put("user_id", userId.trim())
    if (updatedAt != null) put("updatedAt", updatedAt)
  }

  fun toMap(): Map<String, Any?> {
    val map = mutableMapOf<String, Any?>("signedIn" to signedIn)
    if (instanceUrl != null) map["instanceUrl"] = instanceUrl
    if (familyId != null) map["familyId"] = familyId
    if (!userId.isNullOrBlank()) map["userId"] = userId.trim()
    if (updatedAt != null) map["updatedAt"] = updatedAt
    return map
  }

  companion object {
    val SIGNED_OUT = SignInMarker(signedIn = false)

    fun fromJson(json: JSONObject): SignInMarker {
      if (!json.optBoolean("signedIn", false)) {
        return SIGNED_OUT
      }
      val userId = json.optString("user_id", "").trim().takeIf { it.isNotEmpty() }
        ?: json.optString("userId", "").trim().takeIf { it.isNotEmpty() }
      return SignInMarker(
        signedIn = true,
        instanceUrl = json.optString("instanceUrl", "").takeIf { it.isNotEmpty() },
        familyId = json.optString("familyId", "").takeIf { it.isNotEmpty() },
        userId = userId,
        updatedAt = json.optString("updatedAt", "").takeIf { it.isNotEmpty() }
      )
    }
  }
}

data class RefreshOptions(
  val force: Boolean = false,
  val staleAccessToken: String? = null,
  val leewaySeconds: Long = DEFAULT_LEEWAY_SECONDS,
  val protocolRevision: Int = DEFAULT_PROTOCOL_REVISION,
  val deviceName: String? = null,
  val devicePlatform: String? = null,
  val appVersion: String? = null,
  /** Gives up on the refresh lock after this many ms (`null` waits). Background refreshes use 3000. */
  val lockTimeoutMs: Long? = null
) {
  companion object {
    const val DEFAULT_LEEWAY_SECONDS: Long = 60L
    const val DEFAULT_PROTOCOL_REVISION: Int = 1

    fun fromMap(map: Map<String, Any?>?): RefreshOptions {
      if (map == null) return RefreshOptions()
      val force = (map["force"] as? Boolean) ?: false
      val staleAccessToken = map["staleAccessToken"] as? String
      val leewaySeconds = (map["leewaySeconds"] as? Number)?.toLong() ?: DEFAULT_LEEWAY_SECONDS
      val protocolRevision = (map["protocolRevision"] as? Number)?.toInt() ?: DEFAULT_PROTOCOL_REVISION
      val deviceName = map["deviceName"] as? String
      val devicePlatform = map["devicePlatform"] as? String
      val appVersion = map["appVersion"] as? String
      val lockTimeoutMs = (map["lockTimeoutMs"] as? Number)?.toLong()?.takeIf { it >= 0 }
      return RefreshOptions(
        force = force,
        staleAccessToken = staleAccessToken,
        leewaySeconds = leewaySeconds,
        protocolRevision = protocolRevision,
        deviceName = deviceName,
        devicePlatform = devicePlatform,
        appVersion = appVersion,
        lockTimeoutMs = lockTimeoutMs
      )
    }
  }
}

enum class TerminalRejectionReason(val wireValue: String) {
  REFRESH_REJECTED("refresh_rejected"),
  UNREADABLE_CREDENTIALS("unreadable_credentials")
}

sealed class RefreshResult {
  data class Ok(
    val accessToken: String,
    val accessExpiresAt: String,
    val familyId: String
  ) : RefreshResult()

  object NoCredentials : RefreshResult()

  data class TransientError(
    val message: String,
    val httpStatus: Int? = null,
    val errorCode: String? = null
  ) : RefreshResult()

  data class AppTooOld(
    val minMobileProtocolRevision: Int? = null,
    val serverVersion: String? = null
  ) : RefreshResult()

  data class TerminalRejected(
    val reason: TerminalRejectionReason,
    val errorCode: String? = null,
    val message: String? = null
  ) : RefreshResult()

  fun toMap(): Map<String, Any?> = when (this) {
    is Ok -> mapOf(
      "status" to "ok",
      "accessToken" to accessToken,
      "accessExpiresAt" to accessExpiresAt,
      "familyId" to familyId
    )
    is NoCredentials -> mapOf("status" to "no_credentials")
    is TransientError -> buildMap {
      put("status", "transient_error")
      put("message", message)
      if (httpStatus != null) put("httpStatus", httpStatus)
      if (errorCode != null) put("errorCode", errorCode)
    }
    is AppTooOld -> buildMap {
      put("status", "app_too_old")
      if (minMobileProtocolRevision != null) put("minMobileProtocolRevision", minMobileProtocolRevision)
      if (serverVersion != null) put("serverVersion", serverVersion)
    }
    is TerminalRejected -> buildMap {
      put("status", "terminal_rejected")
      put("reason", reason.wireValue)
      if (errorCode != null) put("errorCode", errorCode)
      if (message != null) put("message", message)
    }
  }
}

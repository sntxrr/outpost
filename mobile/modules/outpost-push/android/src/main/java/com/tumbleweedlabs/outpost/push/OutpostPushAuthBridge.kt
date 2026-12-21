package com.tumbleweedlabs.outpost.push

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreProvider
import com.tumbleweedlabs.outpost.authstore.RefreshOptions
import com.tumbleweedlabs.outpost.authstore.RefreshResult
import kotlinx.coroutines.CoroutineDispatcher
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext

sealed class CachedTokenCheck {
  data class Valid(val instanceUrl: String, val accessToken: String) : CachedTokenCheck()
  data class NeedsRefresh(val instanceUrl: String?) : CachedTokenCheck()
  object SignedOut : CachedTokenCheck()
}

sealed class PushAuthTokenResult {
  data class Ok(val instanceUrl: String, val accessToken: String) : PushAuthTokenResult()
  object SignedOut : PushAuthTokenResult()
  data class TransientError(val message: String, val errorCode: String? = null) : PushAuthTokenResult()
}

interface PushAuthBridge {
  suspend fun inspectCachedToken(leewaySeconds: Long = RefreshOptions.DEFAULT_LEEWAY_SECONDS): CachedTokenCheck
  suspend fun acquireAccessToken(
    force: Boolean = false,
    staleAccessToken: String? = null,
    staleTokenSha256: String? = null,
    lockTimeoutMs: Long? = OutpostPushExtras.BACKGROUND_REFRESH_LOCK_TIMEOUT_MS
  ): PushAuthTokenResult
}

/**
 * Shared credential & token-refresh bridge built directly on top of
 * `OutpostAuthStoreProvider` plus an in-process Kotlin `Mutex` so concurrent
 * push wakeups, WorkManager hydrations, sweeps, and challenge verifications
 * serialize cleanly without racing refresh-token rotation.
 */
class OutpostPushAuthBridge(
  private val authStore: OutpostAuthStoreCore,
  private val clock: () -> Long = { System.currentTimeMillis() },
  private val refreshMutex: Mutex = SharedRefreshLock.mutex,
  private val ioDispatcher: CoroutineDispatcher = Dispatchers.IO
) : PushAuthBridge {

  override suspend fun inspectCachedToken(leewaySeconds: Long): CachedTokenCheck {
    // If another push coroutine is actively refreshing, don't block the 3s fast path.
    if (refreshMutex.isLocked) {
      return CachedTokenCheck.NeedsRefresh(null)
    }
    return when (val read = withContext(ioDispatcher) { authStore.readCredentials() }) {
      is CredentialReadResult.Empty, is CredentialReadResult.Unreadable -> CachedTokenCheck.SignedOut
      is CredentialReadResult.TemporarilyUnavailable -> CachedTokenCheck.NeedsRefresh(null)
      is CredentialReadResult.Ok -> {
        val record = read.record
        val hasPendingAttempt = !record.pendingAttemptId.isNullOrBlank()
        val expiresMs = OutpostAuthStoreCore.parseIso8601UtcMillis(record.accessExpiresAt)
        val isFresh = expiresMs != null && (expiresMs - clock()) > leewaySeconds * 1000L
        if (!hasPendingAttempt && record.accessToken.isNotBlank() && isFresh) {
          CachedTokenCheck.Valid(instanceUrl = record.instanceUrl, accessToken = record.accessToken)
        } else {
          CachedTokenCheck.NeedsRefresh(instanceUrl = record.instanceUrl)
        }
      }
    }
  }

  override suspend fun acquireAccessToken(
    force: Boolean,
    staleAccessToken: String?,
    staleTokenSha256: String?,
    lockTimeoutMs: Long?
  ): PushAuthTokenResult = refreshMutex.withLock {
    val record = when (val read = withContext(ioDispatcher) { authStore.readCredentials() }) {
      is CredentialReadResult.Empty, is CredentialReadResult.Unreadable -> return@withLock PushAuthTokenResult.SignedOut
      is CredentialReadResult.TemporarilyUnavailable -> return@withLock PushAuthTokenResult.TransientError(
        message = read.message,
        errorCode = read.code
      )
      is CredentialReadResult.Ok -> read.record
    }

    // Resolve staleTokenSha256 in memory so raw rejected bearer tokens never have
    // to be persisted in WorkManager's unencrypted SQLite Data table.
    val effectiveForce: Boolean
    val effectiveStaleToken: String?
    if (!staleTokenSha256.isNullOrBlank()) {
      val currentHash = Base64UrlCodec.sha256Hex(record.accessToken)
      if (currentHash == staleTokenSha256) {
        effectiveForce = true
        effectiveStaleToken = record.accessToken
      } else {
        // Another caller already rotated the token while WorkManager was queued.
        effectiveForce = false
        effectiveStaleToken = null
      }
    } else {
      effectiveForce = force
      effectiveStaleToken = staleAccessToken
    }

    val refreshResult = withContext(ioDispatcher) {
      authStore.refresh(
        RefreshOptions(
          force = effectiveForce,
          staleAccessToken = effectiveStaleToken,
          protocolRevision = OutpostPushExtras.MOBILE_PROTOCOL_REVISION,
          lockTimeoutMs = lockTimeoutMs
        )
      )
    }

    when (refreshResult) {
      is RefreshResult.Ok -> PushAuthTokenResult.Ok(
        instanceUrl = record.instanceUrl,
        accessToken = refreshResult.accessToken
      )
      is RefreshResult.NoCredentials, is RefreshResult.TerminalRejected -> PushAuthTokenResult.SignedOut
      is RefreshResult.AppTooOld -> PushAuthTokenResult.TransientError(
        message = "This app version is too old for the Instance.",
        errorCode = "app_too_old"
      )
      is RefreshResult.TransientError -> PushAuthTokenResult.TransientError(
        message = refreshResult.message,
        errorCode = refreshResult.errorCode
      )
    }
  }

  object SharedRefreshLock {
    val mutex: Mutex = Mutex()
  }

  companion object {
    fun forContext(context: Context): OutpostPushAuthBridge {
      return OutpostPushAuthBridge(OutpostAuthStoreProvider.get(context))
    }
  }
}

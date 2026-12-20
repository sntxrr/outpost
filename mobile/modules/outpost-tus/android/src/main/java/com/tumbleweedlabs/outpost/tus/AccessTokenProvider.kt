package com.tumbleweedlabs.outpost.tus

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreProvider
import com.tumbleweedlabs.outpost.authstore.RefreshOptions
import com.tumbleweedlabs.outpost.authstore.RefreshResult

class AccessTokenException(val code: String, message: String) : Exception(message)

fun interface AccessTokenProvider {
  /**
   * Returns a Bearer token valid for at least the next minute, refreshing it
   * first when needed. Blocking; call from a worker thread only.
   */
  fun accessToken(protocolRevision: Int, staleAccessToken: String?): String
}

/**
 * Reads tokens through the process-wide `outpost-auth-store` core, whose lock
 * serializes refresh-token rotation with the JS app.
 */
class AuthStoreAccessTokenProvider(private val context: Context) : AccessTokenProvider {
  override fun accessToken(protocolRevision: Int, staleAccessToken: String?): String {
    val result = OutpostAuthStoreProvider.get(context).refresh(
      RefreshOptions(
        force = staleAccessToken != null,
        staleAccessToken = staleAccessToken,
        protocolRevision = protocolRevision
      )
    )
    return when (result) {
      is RefreshResult.Ok -> result.accessToken
      is RefreshResult.NoCredentials, is RefreshResult.TerminalRejected ->
        throw AccessTokenException("signed_out", "No Outpost account is signed in.")
      is RefreshResult.AppTooOld -> throw AccessTokenException("app_too_old", "This app version is too old for the Instance.")
      is RefreshResult.TransientError ->
        throw AccessTokenException(result.errorCode ?: "token_unavailable", result.message)
    }
  }
}

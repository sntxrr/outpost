package com.tumbleweedlabs.outpost.tus

import io.tus.java.client.TusClient
import java.net.HttpURLConnection

/**
 * `TusClient` for the resume `HEAD` and chunk `PATCH` requests: stamps each
 * with a fresh Bearer token and the mobile protocol header. The creation `POST`
 * is sent by [OutpostTransferManager] itself so its problem body stays readable.
 */
class OutpostTusClient(
  private val record: TransferRecord,
  private val tokenProvider: AccessTokenProvider
) : TusClient() {
  @Volatile
  var lastAccessToken: String? = null
    private set

  /** A token the Instance rejected with 401: the next request forces a refresh past it, once. */
  @Volatile
  var staleAccessToken: String? = null

  override fun prepareConnection(connection: HttpURLConnection) {
    super.prepareConnection(connection)
    val token = tokenProvider.accessToken(record.protocolRevision, staleAccessToken)
    staleAccessToken = null
    lastAccessToken = token
    connection.setRequestProperty("Authorization", "Bearer $token")
    connection.setRequestProperty("X-Outpost-Mobile-Protocol", record.protocolRevision.toString())
    connection.readTimeout = 60_000
  }

  companion object {
    fun metadataFor(record: TransferRecord): Map<String, String> = buildMap {
      put("filename", record.fileName ?: "upload")
      record.parentId?.let { put("parent_id", it) }
      record.collision?.let { put("collision", it) }
    }
  }
}

package com.tumbleweedlabs.outpost.tus

import org.json.JSONObject

enum class TransferKind(val wire: String) {
  UPLOAD("upload"),
  DOWNLOAD("download");

  companion object {
    fun fromWire(value: String): TransferKind = entries.first { it.wire == value }
  }
}

enum class TransferState(val wire: String) {
  QUEUED("queued"),
  RUNNING("running"),
  PAUSED("paused"),
  COMPLETED("completed"),
  FAILED("failed"),
  CANCELLED("cancelled");

  /** Completed and cancelled transfers hold no staged bytes and never run again. */
  val isTerminal: Boolean get() = this == COMPLETED || this == CANCELLED

  companion object {
    fun fromWire(value: String): TransferState = entries.first { it.wire == value }
  }
}

data class TransferErrorInfo(
  val code: String,
  val message: String,
  val httpStatus: Int? = null
) {
  fun toMap(): Map<String, Any?> = buildMap {
    put("code", code)
    put("message", message)
    if (httpStatus != null) put("httpStatus", httpStatus)
  }
}

/**
 * Durable record of one upload or download, kept across process death so the
 * Transfers sheet can show work the OS finished while the app was closed.
 */
data class TransferRecord(
  val transferId: String,
  val kind: TransferKind,
  val state: TransferState,
  val instanceUrl: String,
  val protocolRevision: Int,
  val requiresUnmeteredNetwork: Boolean,
  val bytesTransferred: Long = 0,
  val totalBytes: Long = 0,
  val updatedAtMs: Long,
  val error: TransferErrorInfo? = null,
  val ownerProcess: TransferProcess = TransferProcess.APP,
  val signOutEpoch: Long = 0,
  // Uploads
  val fileName: String? = null,
  val parentId: String? = null,
  val collision: String? = null,
  val ifMatch: String? = null,
  val idempotencyKey: String? = null,
  val chunkSizeBytes: Int? = null,
  val stagedPath: String? = null,
  val uploadUrl: String? = null,
  val itemId: String? = null,
  val etag: String? = null,
  // Downloads
  val downloadItemId: String? = null,
  val relativePath: String? = null,
  val fileUri: String? = null
) {
  /** The shape JS receives in `onTransferStateChange` and `listTransfers()`. */
  fun snapshot(): Map<String, Any?> = buildMap {
    put("transferId", transferId)
    put("kind", kind.wire)
    put("state", state.wire)
    put("ownerProcess", ownerProcess.wire)
    put("instanceUrl", instanceUrl)
    put("bytesTransferred", bytesTransferred.toDouble())
    put("totalBytes", totalBytes.toDouble())
    fileName?.let { put("fileName", it) }
    parentId?.let { put("parentId", it) }
    error?.let { put("error", it.toMap()) }
    val result = buildMap<String, Any?> {
      itemId?.let { put("itemId", it) }
      etag?.let { put("etag", it) }
      if (state == TransferState.COMPLETED) uploadUrl?.let { put("uploadUrl", it) }
      fileUri?.let { put("fileUri", it) }
    }
    if (result.isNotEmpty()) put("result", result)
  }

  fun toJson(): JSONObject = JSONObject().apply {
    put("transferId", transferId)
    put("kind", kind.wire)
    put("state", state.wire)
    put("ownerProcess", ownerProcess.wire)
    put("signOutEpoch", signOutEpoch)
    put("instanceUrl", instanceUrl)
    put("protocolRevision", protocolRevision)
    put("requiresUnmeteredNetwork", requiresUnmeteredNetwork)
    put("bytesTransferred", bytesTransferred)
    put("totalBytes", totalBytes)
    put("updatedAtMs", updatedAtMs)
    error?.let {
      put("error", JSONObject().apply {
        put("code", it.code)
        put("message", it.message)
        it.httpStatus?.let { status -> put("httpStatus", status) }
      })
    }
    putOpt("fileName", fileName)
    putOpt("parentId", parentId)
    putOpt("collision", collision)
    putOpt("ifMatch", ifMatch)
    putOpt("idempotencyKey", idempotencyKey)
    putOpt("chunkSizeBytes", chunkSizeBytes)
    putOpt("stagedPath", stagedPath)
    putOpt("uploadUrl", uploadUrl)
    putOpt("itemId", itemId)
    putOpt("etag", etag)
    putOpt("downloadItemId", downloadItemId)
    putOpt("relativePath", relativePath)
    putOpt("fileUri", fileUri)
  }

  companion object {
    private fun JSONObject.optStringOrNull(key: String): String? =
      if (has(key) && !isNull(key)) getString(key) else null

    fun fromJson(json: JSONObject): TransferRecord = TransferRecord(
      transferId = json.getString("transferId"),
      kind = TransferKind.fromWire(json.getString("kind")),
      state = TransferState.fromWire(json.getString("state")),
      ownerProcess = TransferProcess.fromWire(json.optStringOrNull("ownerProcess")),
      signOutEpoch = json.optLong("signOutEpoch", 0L),
      instanceUrl = json.getString("instanceUrl"),
      protocolRevision = json.optInt("protocolRevision", 1),
      requiresUnmeteredNetwork = json.optBoolean("requiresUnmeteredNetwork", false),
      bytesTransferred = json.optLong("bytesTransferred", 0),
      totalBytes = json.optLong("totalBytes", 0),
      updatedAtMs = json.optLong("updatedAtMs", 0),
      error = json.optJSONObject("error")?.let {
        TransferErrorInfo(
          code = it.getString("code"),
          message = it.optString("message"),
          httpStatus = if (it.has("httpStatus")) it.getInt("httpStatus") else null
        )
      },
      fileName = json.optStringOrNull("fileName"),
      parentId = json.optStringOrNull("parentId"),
      collision = json.optStringOrNull("collision"),
      ifMatch = json.optStringOrNull("ifMatch"),
      idempotencyKey = json.optStringOrNull("idempotencyKey"),
      chunkSizeBytes = if (json.has("chunkSizeBytes")) json.getInt("chunkSizeBytes") else null,
      stagedPath = json.optStringOrNull("stagedPath"),
      uploadUrl = json.optStringOrNull("uploadUrl"),
      itemId = json.optStringOrNull("itemId"),
      etag = json.optStringOrNull("etag"),
      downloadItemId = json.optStringOrNull("downloadItemId"),
      relativePath = json.optStringOrNull("relativePath"),
      fileUri = json.optStringOrNull("fileUri")
    )
  }
}

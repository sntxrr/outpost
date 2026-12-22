package com.tumbleweedlabs.outpost.share

import android.content.Context
import com.tumbleweedlabs.outpost.tus.OutpostTransferManager
import com.tumbleweedlabs.outpost.tus.TransferProcess
import com.tumbleweedlabs.outpost.tus.UploadRequest
import java.io.File

/**
 * Extension-safe upload request parameters mirrored onto `OutpostTransferManager.startUpload`
 * (`ownerProcess = TransferProcess.SHARE_EXTENSION`, `collision = "keep_both"`).
 */
data class ShareDriveUploadRequest(
  val transferId: String,
  val instanceUrl: String,
  val sourceFile: File,
  val fileName: String,
  val parentId: String?,
  val byteSize: Long,
  val chunkSizeBytes: Int = DEFAULT_CHUNK_SIZE_BYTES,
  val collision: String = DEFAULT_COLLISION_POLICY,
  val idempotencyKey: String,
  val requiresUnmeteredNetwork: Boolean = false,
  val protocolRevision: Int = DEFAULT_PROTOCOL_REVISION,
  val ownerProcess: TransferProcess = TransferProcess.SHARE_EXTENSION
) {
  val sourceUri: String
    get() = "file://${sourceFile.absolutePath.let { if (it.startsWith("/")) it else "/$it" }}"

  companion object {
    const val DEFAULT_CHUNK_SIZE_BYTES = OutpostTransferManager.CHUNK_4_MIB
    const val DEFAULT_COLLISION_POLICY = "keep_both"
    const val DEFAULT_PROTOCOL_REVISION = 1
  }
}

interface ShareDriveUploader {
  fun startBackgroundUpload(request: ShareDriveUploadRequest)
}

class UnavailableDriveUploader : ShareDriveUploader {
  override fun startBackgroundUpload(request: ShareDriveUploadRequest) {
    throw IllegalStateException("Background uploader is unavailable.")
  }
}

/**
 * Bridges [ShareDriveUploader] onto Android's [OutpostTransferManager] so Drive uploads
 * from `OutpostShareActivity` start immediately as background `tus` transfers in
 * durable `noBackupFilesDir` storage (`TransferProcess.SHARE_EXTENSION`,
 * `collision = "keep_both"`) without booting React Native or touching app SQLite.
 */
class OutpostTusShareDriveUploader(
  private val context: Context
) : ShareDriveUploader {
  override fun startBackgroundUpload(request: ShareDriveUploadRequest) {
    val manager = OutpostTransferManager.get(context.applicationContext)
    val tusRequest = UploadRequest(
      transferId = request.transferId,
      instanceUrl = request.instanceUrl,
      sourceUri = request.sourceUri,
      fileName = request.fileName,
      parentId = request.parentId,
      byteSize = request.byteSize,
      chunkSizeBytes = request.chunkSizeBytes,
      collision = request.collision,
      ifMatch = null,
      idempotencyKey = request.idempotencyKey,
      requiresUnmeteredNetwork = request.requiresUnmeteredNetwork,
      protocolRevision = request.protocolRevision,
      ownerProcess = request.ownerProcess
    )
    manager.startUpload(tusRequest)
  }
}

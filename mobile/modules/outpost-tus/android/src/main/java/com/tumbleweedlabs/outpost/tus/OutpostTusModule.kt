package com.tumbleweedlabs.outpost.tus

import android.content.Context
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private class TransferCodedException(code: String, message: String) : CodedException(code, message, null)

class OutpostTusModule : Module() {
  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private val manager: OutpostTransferManager
    get() = OutpostTransferManager.get(context)

  override fun definition() = ModuleDefinition {
    Name("OutpostTus")

    Events(OutpostTransferManager.STATE_EVENT, OutpostTransferManager.PROGRESS_EVENT)

    OnCreate {
      manager.setEventSink { name, body -> sendEvent(name, body) }
    }

    OnDestroy {
      manager.setEventSink(null)
    }

    AsyncFunction("startTusUpload") { options: Map<String, Any?> ->
      val request = uploadRequest(options)
        ?: throw TransferCodedException("invalid_request", "startTusUpload options are incomplete.")
      try {
        manager.startUpload(request)
      } catch (e: TransferStartException) {
        throw TransferCodedException(e.code, e.message ?: e.code)
      }
    }

    AsyncFunction("startDownload") { options: Map<String, Any?> ->
      val request = downloadRequest(options)
        ?: throw TransferCodedException("invalid_request", "startDownload options are incomplete.")
      try {
        manager.startDownload(request)
      } catch (e: TransferStartException) {
        throw TransferCodedException(e.code, e.message ?: e.code)
      }
    }

    AsyncFunction("pauseTransfer") { transferId: String -> manager.pause(transferId) }

    AsyncFunction("resumeTransfer") { transferId: String -> manager.resume(transferId) }

    AsyncFunction("cancelTransfer") { transferId: String -> manager.cancel(transferId) }

    AsyncFunction("cancelAllTransfers") {
      mapOf("cancelledTransferIds" to manager.cancelAllTransfers())
    }

    AsyncFunction("listTransfers") { manager.listTransfers() }
  }

  companion object {
    private fun Map<String, Any?>.string(key: String): String? = (this[key] as? String)?.takeIf { it.isNotEmpty() }
    private fun Map<String, Any?>.long(key: String): Long? = (this[key] as? Number)?.toLong()

    fun uploadRequest(options: Map<String, Any?>): UploadRequest? {
      return UploadRequest(
        transferId = options.string("transferId") ?: return null,
        instanceUrl = options.string("instanceUrl") ?: return null,
        sourceUri = options.string("sourceUri") ?: return null,
        fileName = options.string("fileName") ?: return null,
        parentId = options.string("parentId"),
        byteSize = options.long("byteSize") ?: return null,
        chunkSizeBytes = options.long("chunkSizeBytes")?.toInt() ?: return null,
        collision = options.string("collision"),
        ifMatch = options.string("ifMatch"),
        idempotencyKey = options.string("idempotencyKey") ?: return null,
        requiresUnmeteredNetwork = options["requiresUnmeteredNetwork"] as? Boolean ?: false,
        protocolRevision = options.long("protocolRevision")?.toInt() ?: 1,
        ownerProcess = TransferProcess.fromWire(options.string("ownerProcess"))
      )
    }

    fun downloadRequest(options: Map<String, Any?>): DownloadRequest? {
      return DownloadRequest(
        transferId = options.string("transferId") ?: return null,
        instanceUrl = options.string("instanceUrl") ?: return null,
        itemId = options.string("itemId") ?: return null,
        relativePath = options.string("relativePath") ?: return null,
        expectedBytes = options.long("expectedBytes") ?: -1,
        requiresUnmeteredNetwork = options["requiresUnmeteredNetwork"] as? Boolean ?: false,
        protocolRevision = options.long("protocolRevision")?.toInt() ?: 1
      )
    }
  }
}

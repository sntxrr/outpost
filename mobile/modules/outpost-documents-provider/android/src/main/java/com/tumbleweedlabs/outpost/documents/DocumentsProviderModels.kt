package com.tumbleweedlabs.outpost.documents

import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import org.json.JSONObject
import java.io.File

object DocumentsProviderConstants {
  const val ROOT_ID = "outpost-drive"
  const val ROOT_DOCUMENT_ID = "root"
  const val ROOT_TITLE = "Outpost Drive"
  const val DIRECTORY_MIME_TYPE = "vnd.android.document/directory"
  const val DRIVE_WRITE_ETAG_CAPABILITY = "drive_write_etag"
  const val DRIVE_MUTATION_PRECONDITIONS_CAPABILITY = "drive_mutation_preconditions"
  const val SIMPLE_UPLOAD_THRESHOLD_BYTES = 5L * 1024L * 1024L
  const val DEFAULT_PAGE_LIMIT = 200
  const val DEFAULT_PROTOCOL_REVISION = 1
  const val CACHE_FRESHNESS_TTL_MS = 15_000L
  const val JOB_POLL_MAX_DURATION_MS = 20_000L
  val JOB_POLL_SCHEDULE_MS = longArrayOf(250L, 500L, 1_000L)
  const val THUMBNAIL_MAX_202_RETRIES = 2
  const val THUMBNAIL_DEFAULT_RETRY_DELAY_MS = 500L
  const val THUMBNAIL_MIN_RETRY_DELAY_MS = 100L
  const val THUMBNAIL_MAX_RETRY_DELAY_MS = 1_000L
  const val PENDING_DOCUMENT_PREFIX = "pending:"
  const val PENDING_FOLDER_PREFIX = "pending:fld_"
}

/**
 * Mirrors `DocumentsContract.Root.FLAG_*` and `DocumentsContract.Document.FLAG_*`
 * integer bitmasks so pure-JVM tests can verify flag contracts without relying on
 * Android framework stubs returning 0.
 */
object DocumentsProviderFlags {
  // DocumentsContract.Root
  const val ROOT_FLAG_SUPPORTS_CREATE = 1 shl 0

  // DocumentsContract.Document
  const val DOC_FLAG_SUPPORTS_THUMBNAIL = 1 shl 0
  const val DOC_FLAG_SUPPORTS_WRITE = 1 shl 1
  const val DOC_FLAG_SUPPORTS_DELETE = 1 shl 2
  const val DOC_FLAG_DIR_SUPPORTS_CREATE = 1 shl 3
  const val DOC_FLAG_SUPPORTS_RENAME = 1 shl 6
  const val DOC_FLAG_SUPPORTS_MOVE = 1 shl 8

  fun rootFlags(writeEnabled: Boolean): Int =
    if (writeEnabled) ROOT_FLAG_SUPPORTS_CREATE else 0

  fun documentFlags(isFolder: Boolean, isRoot: Boolean, writeEnabled: Boolean): Int {
    if (!writeEnabled) {
      return if (isFolder) 0 else DOC_FLAG_SUPPORTS_THUMBNAIL
    }
    if (isFolder) {
      return if (isRoot) {
        DOC_FLAG_DIR_SUPPORTS_CREATE
      } else {
        DOC_FLAG_DIR_SUPPORTS_CREATE or
          DOC_FLAG_SUPPORTS_RENAME or
          DOC_FLAG_SUPPORTS_MOVE or
          DOC_FLAG_SUPPORTS_DELETE
      }
    }
    return DOC_FLAG_SUPPORTS_WRITE or
      DOC_FLAG_SUPPORTS_RENAME or
      DOC_FLAG_SUPPORTS_MOVE or
      DOC_FLAG_SUPPORTS_DELETE or
      DOC_FLAG_SUPPORTS_THUMBNAIL
  }
}

data class DriveDocumentItem(
  val id: String,
  val parentId: String? = null,
  val name: String,
  val kind: String,
  val sizeBytes: Long = 0L,
  val modifiedAt: String? = null,
  val path: String? = null,
  val mimeType: String? = null,
  val writeETag: String? = null,
  val contentSha256: String? = null,
  val lastModifiedDeviceName: String? = null,
  val lastModifiedSource: String? = null,
  val starred: Boolean = false,
  val hidden: Boolean = false
) {
  val isFolder: Boolean
    get() = kind.equals("folder", ignoreCase = true)

  val normalizedParentDocumentId: String
    get() = parentId?.takeIf { it.isNotBlank() } ?: DocumentsProviderConstants.ROOT_DOCUMENT_ID

  val modifiedAtMs: Long
    get() = modifiedAt?.let { OutpostAuthStoreCore.parseIso8601UtcMillis(it) } ?: 0L

  fun toJson(): JSONObject = JSONObject().apply {
    put("id", id)
    if (!parentId.isNullOrBlank()) put("parent_id", parentId)
    put("name", name)
    put("kind", kind)
    put("size_bytes", sizeBytes)
    if (!modifiedAt.isNullOrBlank()) put("modified_at", modifiedAt)
    if (!path.isNullOrBlank()) put("path", path)
    if (!mimeType.isNullOrBlank()) put("mime_type", mimeType)
    if (!writeETag.isNullOrBlank()) put("write_etag", writeETag)
    if (!contentSha256.isNullOrBlank()) put("content_sha256", contentSha256.lowercase())
    if (!lastModifiedDeviceName.isNullOrBlank()) put("last_modified_device_name", lastModifiedDeviceName)
    if (!lastModifiedSource.isNullOrBlank()) put("last_modified_source", lastModifiedSource.lowercase())
    put("starred", starred)
    put("hidden", hidden)
  }

  companion object {
    fun fromJson(json: JSONObject): DriveDocumentItem? {
      val id = json.optString("id", "").trim()
      val name = json.optString("name", "").trim()
      if (id.isEmpty() || name.isEmpty()) return null
      val parentId = json.optString("parent_id", "").trim().takeIf { it.isNotEmpty() && it != "null" }
      val kind = json.optString("kind", "file").trim().ifEmpty { "file" }
      val sizeBytes = json.optLong("size_bytes", 0L).coerceAtLeast(0L)
      val modifiedAt = json.optString("modified_at", "").trim().takeIf { it.isNotEmpty() && it != "null" }
      val path = json.optString("path", "").trim().takeIf { it.isNotEmpty() && it != "null" }
      val mimeType = json.optString("mime_type", "").trim().takeIf { it.isNotEmpty() && it != "null" }
      val rawWriteETag = json.optString("write_etag", "").trim().takeIf { it.isNotEmpty() && it != "null" }
        ?: json.optString("etag", "").trim().takeIf { it.isNotEmpty() && it != "null" }
      val contentSha256 = json.optString("content_sha256", "").trim()
        .takeIf { it.isNotEmpty() && it != "null" }
        ?.lowercase()
      val lastModifiedDeviceName = json.optString("last_modified_device_name", "").trim()
        .takeIf { it.isNotEmpty() && it != "null" }
      val lastModifiedSource = json.optString("last_modified_source", "").trim()
        .takeIf { it.isNotEmpty() && it != "null" }
        ?.lowercase()
      return DriveDocumentItem(
        id = id,
        parentId = parentId,
        name = name,
        kind = kind,
        sizeBytes = sizeBytes,
        modifiedAt = modifiedAt,
        path = path,
        mimeType = mimeType,
        writeETag = DocumentMetadataHelper.normalizedStrongETag(rawWriteETag),
        contentSha256 = contentSha256,
        lastModifiedDeviceName = lastModifiedDeviceName,
        lastModifiedSource = lastModifiedSource,
        starred = json.optBoolean("starred", false),
        hidden = json.optBoolean("hidden", false)
      )
    }
  }
}

data class RootRow(
  val rootId: String,
  val documentId: String,
  val title: String,
  val summary: String?,
  val flags: Int,
  val mimeTypes: String = "*/*"
)

data class DocumentRow(
  val documentId: String,
  val parentDocumentId: String,
  val displayName: String,
  val mimeType: String,
  val sizeBytes: Long,
  val lastModifiedMs: Long,
  val flags: Int,
  val writeETag: String?,
  val isFolder: Boolean
)

data class QueryRootsResult(
  val roots: List<RootRow>,
  val isLoading: Boolean = false
)

data class QueryChildrenResult(
  val documents: List<DocumentRow>,
  val isLoading: Boolean
)

data class StagedWriteSession(
  val writeId: String,
  val documentId: String,
  val parentId: String?,
  val fileName: String,
  val baseWriteETag: String?,
  val baseContentSha256: String? = null,
  val isNewPendingDocument: Boolean,
  val stagedFile: File,
  val idempotencyKey: String,
  val instanceUrl: String,
  val userId: String?
)

data class HeldTrashShareHold(
  val mutationId: String,
  val documentId: String,
  val fileName: String,
  val itemKind: String,
  val observedActiveShareCount: Int,
  val createdAtMs: Long
) {
  fun toMap(): Map<String, Any?> = mapOf(
    "mutationId" to mutationId,
    "documentId" to documentId,
    "fileName" to fileName,
    "itemKind" to itemKind,
    "observedActiveShareCount" to observedActiveShareCount,
    "createdAtMs" to createdAtMs
  )
}

data class PendingDocumentWrite(
  val writeId: String,
  val documentId: String,
  val parentId: String?,
  val fileName: String,
  val baseWriteETag: String?,
  val isNewPendingDocument: Boolean,
  val byteSize: Long,
  val sha256Hex: String,
  val idempotencyKey: String,
  val instanceUrl: String,
  val userId: String?,
  val createdAtMs: Long
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("writeId", writeId)
    put("documentId", documentId)
    if (!parentId.isNullOrBlank()) put("parentId", parentId)
    put("fileName", fileName)
    if (!baseWriteETag.isNullOrBlank()) put("baseWriteETag", baseWriteETag)
    put("isNewPendingDocument", isNewPendingDocument)
    put("byteSize", byteSize)
    put("sha256Hex", sha256Hex)
    put("idempotencyKey", idempotencyKey)
    put("instanceUrl", instanceUrl)
    if (!userId.isNullOrBlank()) put("userId", userId)
    put("createdAtMs", createdAtMs)
  }

  companion object {
    fun fromJson(json: JSONObject): PendingDocumentWrite? {
      val writeId = json.optString("writeId", "").trim()
      val documentId = json.optString("documentId", "").trim()
      val fileName = json.optString("fileName", "").trim()
      val idempotencyKey = json.optString("idempotencyKey", "").trim()
      val instanceUrl = json.optString("instanceUrl", "").trim()
      if (writeId.isEmpty() || documentId.isEmpty() || fileName.isEmpty() || idempotencyKey.isEmpty() || instanceUrl.isEmpty()) {
        return null
      }
      return PendingDocumentWrite(
        writeId = writeId,
        documentId = documentId,
        parentId = json.optString("parentId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        fileName = fileName,
        baseWriteETag = DocumentMetadataHelper.normalizedStrongETag(
          json.optString("baseWriteETag", "").trim().takeIf { it.isNotEmpty() && it != "null" }
        ),
        isNewPendingDocument = json.optBoolean("isNewPendingDocument", false),
        byteSize = json.optLong("byteSize", 0L).coerceAtLeast(0L),
        sha256Hex = json.optString("sha256Hex", ""),
        idempotencyKey = idempotencyKey,
        instanceUrl = instanceUrl,
        userId = json.optString("userId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        createdAtMs = json.optLong("createdAtMs", 0L)
      )
    }
  }
}

enum class DocumentMutationKind(val wireName: String) {
  FILE_CREATE("file_create"),
  FILE_EDIT("file_edit"),
  FOLDER_CREATE("folder_create"),
  ITEM_RENAME("item_rename"),
  ITEM_MOVE("item_move"),
  ITEM_TRASH("item_trash");

  companion object {
    fun fromWireName(raw: String?): DocumentMutationKind? =
      values().firstOrNull { it.wireName.equals(raw?.trim(), ignoreCase = true) }
  }
}

enum class PendingMutationStatus(val wireName: String) {
  PENDING("pending"),
  HELD_SHARE_LINK("held_share_link"),
  HELD_CAPABILITY("held_capability");

  companion object {
    fun fromWireName(raw: String?): PendingMutationStatus =
      values().firstOrNull { it.wireName.equals(raw?.trim(), ignoreCase = true) } ?: PENDING
  }
}

data class PendingDocumentMutation(
  val mutationId: String,
  val sequence: Long = 0L,
  val kind: DocumentMutationKind,
  val status: PendingMutationStatus = PendingMutationStatus.PENDING,
  val documentId: String,
  val itemKind: String = "file",
  val parentId: String? = null,
  val sourceParentId: String? = null,
  val targetParentId: String? = null,
  val fileName: String,
  val previousName: String? = null,
  val mimeType: String? = null,
  val baseWriteETag: String? = null,
  val baseContentSha256: String? = null,
  val byteSize: Long = 0L,
  val sha256Hex: String = "",
  val idempotencyKey: String,
  val instanceUrl: String,
  val userId: String? = null,
  val createdAtMs: Long,
  val confirmedActiveShareCount: Int = 0,
  val observedActiveShareCount: Int = 0,
  val pendingJobId: String? = null,
  val jobMissingRetries: Int = 0,
  val createDispatched: Boolean = false,
  val pathEtagRecovered: Boolean = false
) {
  val isFileWrite: Boolean
    get() = kind == DocumentMutationKind.FILE_CREATE || kind == DocumentMutationKind.FILE_EDIT

  val isFolder: Boolean
    get() = itemKind.equals("folder", ignoreCase = true)

  fun toPendingDocumentWrite(): PendingDocumentWrite? {
    if (!isFileWrite) return null
    return PendingDocumentWrite(
      writeId = mutationId,
      documentId = documentId,
      parentId = parentId,
      fileName = fileName,
      baseWriteETag = baseWriteETag,
      isNewPendingDocument = kind == DocumentMutationKind.FILE_CREATE,
      byteSize = byteSize,
      sha256Hex = sha256Hex,
      idempotencyKey = idempotencyKey,
      instanceUrl = instanceUrl,
      userId = userId,
      createdAtMs = createdAtMs
    )
  }

  fun toJson(): JSONObject = JSONObject().apply {
    put("writeId", mutationId)
    put("mutationId", mutationId)
    put("sequence", sequence)
    put("mutationKind", kind.wireName)
    put("status", status.wireName)
    put("documentId", documentId)
    put("itemKind", itemKind)
    if (!parentId.isNullOrBlank()) put("parentId", parentId)
    if (!sourceParentId.isNullOrBlank()) put("sourceParentId", sourceParentId)
    if (!targetParentId.isNullOrBlank()) put("targetParentId", targetParentId)
    put("fileName", fileName)
    if (!previousName.isNullOrBlank()) put("previousName", previousName)
    if (!mimeType.isNullOrBlank()) put("mimeType", mimeType)
    if (!baseWriteETag.isNullOrBlank()) put("baseWriteETag", baseWriteETag)
    if (!baseContentSha256.isNullOrBlank()) put("baseContentSha256", baseContentSha256.lowercase())
    put("isNewPendingDocument", kind == DocumentMutationKind.FILE_CREATE)
    put("byteSize", byteSize)
    put("sha256Hex", sha256Hex)
    put("idempotencyKey", idempotencyKey)
    put("instanceUrl", instanceUrl)
    if (!userId.isNullOrBlank()) put("userId", userId)
    put("createdAtMs", createdAtMs)
    put("confirmedActiveShareCount", confirmedActiveShareCount)
    put("observedActiveShareCount", observedActiveShareCount)
    if (!pendingJobId.isNullOrBlank()) put("pendingJobId", pendingJobId)
    put("jobMissingRetries", jobMissingRetries)
    put("createDispatched", createDispatched)
    put("pathEtagRecovered", pathEtagRecovered)
  }

  companion object {
    fun fromPendingWrite(write: PendingDocumentWrite, sequence: Long = 0L, mimeType: String? = null, baseContentSha256: String? = null): PendingDocumentMutation =
      PendingDocumentMutation(
        mutationId = write.writeId,
        sequence = sequence,
        kind = if (write.isNewPendingDocument) DocumentMutationKind.FILE_CREATE else DocumentMutationKind.FILE_EDIT,
        status = PendingMutationStatus.PENDING,
        documentId = write.documentId,
        itemKind = "file",
        parentId = write.parentId,
        fileName = write.fileName,
        mimeType = mimeType,
        baseWriteETag = write.baseWriteETag,
        baseContentSha256 = baseContentSha256?.lowercase(),
        byteSize = write.byteSize,
        sha256Hex = write.sha256Hex,
        idempotencyKey = write.idempotencyKey,
        instanceUrl = write.instanceUrl,
        userId = write.userId,
        createdAtMs = write.createdAtMs
      )

    fun fromJson(json: JSONObject): PendingDocumentMutation? {
      val mutationId = json.optString("mutationId", "").trim()
        .ifEmpty { json.optString("writeId", "").trim() }
      val documentId = json.optString("documentId", "").trim()
      val fileName = json.optString("fileName", "").trim()
      val idempotencyKey = json.optString("idempotencyKey", "").trim()
      val instanceUrl = json.optString("instanceUrl", "").trim()
      if (mutationId.isEmpty() || documentId.isEmpty() || fileName.isEmpty() || idempotencyKey.isEmpty() || instanceUrl.isEmpty()) {
        return null
      }
      val rawKind = json.optString("mutationKind", "").trim()
      val kind = DocumentMutationKind.fromWireName(rawKind)
        ?: if (json.optBoolean("isNewPendingDocument", false)) DocumentMutationKind.FILE_CREATE else DocumentMutationKind.FILE_EDIT
      val defaultItemKind = if (kind == DocumentMutationKind.FOLDER_CREATE) "folder" else "file"
      val itemKind = json.optString("itemKind", defaultItemKind).trim().ifEmpty { defaultItemKind }
      return PendingDocumentMutation(
        mutationId = mutationId,
        sequence = json.optLong("sequence", 0L).coerceAtLeast(0L),
        kind = kind,
        status = PendingMutationStatus.fromWireName(json.optString("status", "")),
        documentId = documentId,
        itemKind = itemKind,
        parentId = json.optString("parentId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        sourceParentId = json.optString("sourceParentId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        targetParentId = json.optString("targetParentId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        fileName = fileName,
        previousName = json.optString("previousName", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        mimeType = json.optString("mimeType", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        baseWriteETag = DocumentMetadataHelper.normalizedStrongETag(
          json.optString("baseWriteETag", "").trim().takeIf { it.isNotEmpty() && it != "null" }
        ),
        baseContentSha256 = json.optString("baseContentSha256", "").trim()
          .takeIf { it.isNotEmpty() && it != "null" }
          ?.lowercase(),
        byteSize = json.optLong("byteSize", 0L).coerceAtLeast(0L),
        sha256Hex = json.optString("sha256Hex", ""),
        idempotencyKey = idempotencyKey,
        instanceUrl = instanceUrl,
        userId = json.optString("userId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        createdAtMs = json.optLong("createdAtMs", 0L),
        confirmedActiveShareCount = json.optInt("confirmedActiveShareCount", 0).coerceAtLeast(0),
        observedActiveShareCount = json.optInt("observedActiveShareCount", 0).coerceAtLeast(0),
        pendingJobId = json.optString("pendingJobId", "").trim().takeIf { it.isNotEmpty() && it != "null" },
        jobMissingRetries = json.optInt("jobMissingRetries", 0).coerceAtLeast(0),
        createDispatched = json.optBoolean("createDispatched", false),
        pathEtagRecovered = json.optBoolean("pathEtagRecovered", false)
      )
    }
  }
}

sealed class JobPollOutcome {
  object Succeeded : JobPollOutcome()
  data class StillRunning(val jobId: String) : JobPollOutcome()
}

data class MutationOutcome(
  val documentId: String,
  val item: DriveDocumentItem? = null,
  val jobStillRunning: Boolean = false,
  val queuedOffline: Boolean = false,
  val pendingMutationId: String? = null
)

data class PendingQueueDrainResult(
  val succeeded: Int = 0,
  val matchedRemote: Int = 0,
  val handedOffConflicts: Int = 0,
  val heldShareLinks: Int = 0,
  val heldCapability: Int = 0,
  val s3JobsRunning: Int = 0,
  val retryOffline: Int = 0,
  val discarded: Int = 0,
  val remaining: Int = 0,
  val unauthenticated: Boolean = false
) {
  val shouldRetry: Boolean
    get() = !unauthenticated && (retryOffline > 0 || s3JobsRunning > 0)
}

sealed class PendingWriteProcessResult {
  data class Succeeded(val item: DriveDocumentItem) : PendingWriteProcessResult()
  data class DeletedItem(val documentId: String) : PendingWriteProcessResult()
  data class MatchedRemoteNoDuplicate(val item: DriveDocumentItem) : PendingWriteProcessResult()
  data class HandedOffConflict(
    val conflictId: String,
    val conflictKind: String,
    val envelopeFile: File
  ) : PendingWriteProcessResult()
  data class HeldActiveShareLinks(
    val mutationId: String,
    val activeShareCount: Int,
    val affectedItemCount: Int
  ) : PendingWriteProcessResult()
  data class HeldCapabilityRequired(
    val mutationId: String,
    val capability: String,
    val message: String
  ) : PendingWriteProcessResult()
  data class S3JobStillRunning(
    val mutationId: String,
    val jobId: String
  ) : PendingWriteProcessResult()
  data class RetryOffline(val message: String) : PendingWriteProcessResult()
  object Unauthenticated : PendingWriteProcessResult()
  data class Discarded(val reason: String) : PendingWriteProcessResult()
}

sealed class DocumentsProviderException(message: String, cause: Throwable? = null) : Exception(message, cause) {
  class AuthenticationRequired(
    message: String = "Sign in to Outpost to access your Drive files."
  ) : DocumentsProviderException(message)

  class ReadOnlyServer(
    message: String = "Needs Outpost server 1.0.5 or later to edit files in the Files app."
  ) : DocumentsProviderException(message)

  class OfflineMutationNotSupported(
    val operation: String,
    message: String = "Cannot $operation while offline. Connect to your Outpost server and try again."
  ) : DocumentsProviderException(message)

  class ActiveShareLinksHold(
    val activeShareCount: Int,
    val affectedItemCount: Int = 1
  ) : DocumentsProviderException(
    "This item has $activeShareCount active Share Link${if (activeShareCount == 1) "" else "s"}. Open Outpost to confirm moving it to Trash."
  )

  class ServerUnreachable(
    message: String,
    cause: Throwable? = null
  ) : DocumentsProviderException(message, cause)

  class StorageJobConflict(
    message: String = "Another Drive storage operation is running; retrying shortly."
  ) : DocumentsProviderException(message)

  class NotFound(
    val documentId: String
  ) : DocumentsProviderException("Drive item not found ($documentId).")

  class FilenameCollision(
    val existingName: String?
  ) : DocumentsProviderException(
    if (!existingName.isNullOrBlank()) {
      "An item named \"$existingName\" already exists in this folder."
    } else {
      "An item with that name already exists in this folder."
    }
  )

  class VersionConflict(
    val currentETag: String?
  ) : DocumentsProviderException("The file changed on your Outpost server.")

  class InvalidName(message: String) : DocumentsProviderException(message)
  class InvalidOperation(message: String) : DocumentsProviderException(message)
  class JobFailed(message: String) : DocumentsProviderException(message)
  class HttpError(
    val statusCode: Int,
    val code: String?,
    message: String
  ) : DocumentsProviderException(message.ifEmpty { "Outpost server returned HTTP $statusCode." })

  class LocalIoError(message: String, cause: Throwable? = null) : DocumentsProviderException(message, cause)
}

object DocumentMetadataHelper {
  private val EXTENSION_MIME_TYPES = mapOf(
    "txt" to "text/plain",
    "md" to "text/markdown",
    "markdown" to "text/markdown",
    "json" to "application/json",
    "xml" to "application/xml",
    "csv" to "text/csv",
    "html" to "text/html",
    "htm" to "text/html",
    "pdf" to "application/pdf",
    "png" to "image/png",
    "jpg" to "image/jpeg",
    "jpeg" to "image/jpeg",
    "gif" to "image/gif",
    "webp" to "image/webp",
    "heic" to "image/heic",
    "svg" to "image/svg+xml",
    "mp4" to "video/mp4",
    "mov" to "video/quicktime",
    "webm" to "video/webm",
    "mp3" to "audio/mpeg",
    "m4a" to "audio/mp4",
    "wav" to "audio/wav",
    "ogg" to "audio/ogg",
    "zip" to "application/zip",
    "ics" to "text/calendar",
    "vcf" to "text/vcard",
    "doc" to "application/msword",
    "docx" to "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "xls" to "application/vnd.ms-excel",
    "xlsx" to "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    "ppt" to "application/vnd.ms-powerpoint",
    "pptx" to "application/vnd.openxmlformats-officedocument.presentationml.presentation"
  )

  fun normalizedStrongETag(raw: String?): String? {
    val trimmed = raw?.trim() ?: return null
    if (trimmed.length < 2 || !trimmed.startsWith("\"") || !trimmed.endsWith("\"")) {
      return null
    }
    return trimmed
  }

  fun resolveMimeType(isFolder: Boolean, mimeType: String?, fileName: String): String {
    if (isFolder) return DocumentsProviderConstants.DIRECTORY_MIME_TYPE
    val cleaned = mimeType?.substringBefore(';')?.trim()?.lowercase()
    if (!cleaned.isNullOrEmpty() && cleaned != "application/octet-stream") {
      return cleaned
    }
    val ext = fileName.substringAfterLast('.', "").trim().lowercase()
    if (ext.isNotEmpty()) {
      EXTENSION_MIME_TYPES[ext]?.let { return it }
    }
    return cleaned?.takeIf { it.isNotEmpty() } ?: "application/octet-stream"
  }

  fun rootDocumentRow(writeEnabled: Boolean, lastModifiedMs: Long = 0L): DocumentRow =
    DocumentRow(
      documentId = DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      parentDocumentId = DocumentsProviderConstants.ROOT_DOCUMENT_ID,
      displayName = DocumentsProviderConstants.ROOT_TITLE,
      mimeType = DocumentsProviderConstants.DIRECTORY_MIME_TYPE,
      sizeBytes = 0L,
      lastModifiedMs = lastModifiedMs,
      flags = DocumentsProviderFlags.documentFlags(isFolder = true, isRoot = true, writeEnabled = writeEnabled),
      writeETag = null,
      isFolder = true
    )

  fun toDocumentRow(
    item: DriveDocumentItem,
    writeEnabled: Boolean,
    overrideWriteETag: String? = null
  ): DocumentRow {
    val effectiveETag = normalizedStrongETag(overrideWriteETag) ?: normalizedStrongETag(item.writeETag)
    return DocumentRow(
      documentId = item.id,
      parentDocumentId = item.normalizedParentDocumentId,
      displayName = item.name,
      mimeType = resolveMimeType(item.isFolder, item.mimeType, item.name),
      sizeBytes = if (item.isFolder) 0L else item.sizeBytes,
      lastModifiedMs = item.modifiedAtMs,
      flags = DocumentsProviderFlags.documentFlags(isFolder = item.isFolder, isRoot = false, writeEnabled = writeEnabled),
      writeETag = effectiveETag,
      isFolder = item.isFolder
    )
  }
}

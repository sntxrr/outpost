package com.tumbleweedlabs.outpost.share

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.FileSharedMetadataStorage
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.util.Locale
import java.util.UUID

data class ShareHandoffStagedFile(
  val relativePath: String,
  val fileName: String,
  val mimeType: String? = null,
  val byteSize: Long? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("relativePath", relativePath)
    put("fileName", fileName)
    if (!mimeType.isNullOrBlank()) put("mimeType", mimeType)
    if (byteSize != null) put("byteSize", byteSize)
  }
}

sealed interface ShareHandoffPayload {
  fun toJson(): JSONObject

  data class DriveUpload(
    val files: List<ShareHandoffStagedFile>,
    val parentId: String? = null,
    val nativeTransferIds: List<String>? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      val filesArray = JSONArray()
      files.forEach { filesArray.put(it.toJson()) }
      put("files", filesArray)
      if (!parentId.isNullOrBlank()) put("parentId", parentId)
      if (!nativeTransferIds.isNullOrEmpty()) {
        val idsArray = JSONArray()
        nativeTransferIds.forEach { idsArray.put(it) }
        put("nativeTransferIds", idsArray)
      }
    }
  }

  data class ScratchpadAppend(
    val text: String,
    val sourceUrl: String? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      put("text", text)
      if (!sourceUrl.isNullOrBlank()) put("sourceUrl", sourceUrl)
    }
  }

  data class NewNote(
    val title: String? = null,
    val content: String,
    val parentId: String? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      if (!title.isNullOrBlank()) put("title", title)
      put("content", content)
      if (!parentId.isNullOrBlank()) put("parentId", parentId)
    }
  }

  data class QuickTask(
    val title: String,
    val description: String? = null,
    val columnId: String? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      put("title", title)
      if (!description.isNullOrBlank()) put("description", description)
      if (!columnId.isNullOrBlank()) put("columnId", columnId)
    }
  }

  data class MailCompose(
    val subject: String? = null,
    val body: String? = null,
    val to: List<String>? = null,
    val files: List<ShareHandoffStagedFile>? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      if (!subject.isNullOrBlank()) put("subject", subject)
      if (body != null) put("body", body)
      if (!to.isNullOrEmpty()) {
        val toArray = JSONArray()
        to.forEach { toArray.put(it) }
        put("to", toArray)
      }
      if (!files.isNullOrEmpty()) {
        val filesArray = JSONArray()
        files.forEach { filesArray.put(it.toJson()) }
        put("files", filesArray)
      }
    }
  }

  data class OpenWorkspaceUrl(
    val url: String,
    val path: String? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      put("url", url)
      if (!path.isNullOrBlank()) put("path", path)
    }
  }

  data class WebcalSubscribe(
    val url: String,
    val initialName: String? = null
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      put("url", url)
      if (!initialName.isNullOrBlank()) put("initialName", initialName)
    }
  }

  data class ImportFile(
    val file: ShareHandoffStagedFile
  ) : ShareHandoffPayload {
    override fun toJson(): JSONObject = JSONObject().apply {
      put("file", file.toJson())
    }
  }
}

data class ShareHandoffEnvelope(
  val captureId: String,
  val instanceUrl: String,
  val userId: String,
  val createdAt: String,
  val idempotencyKey: String,
  val kind: ShareHandoffKind,
  val payload: ShareHandoffPayload,
  val schemaVersion: Int = 1,
  val sourcePlatform: String = "android"
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("schemaVersion", schemaVersion)
    put("captureId", captureId)
    put("instanceUrl", instanceUrl)
    put("userId", userId)
    put("createdAt", createdAt)
    put("idempotencyKey", idempotencyKey)
    put("sourcePlatform", sourcePlatform)
    put("kind", kind.wireValue)
    put("payload", payload.toJson())
  }
}

data class StagedHandoffFileHandle(
  val file: ShareHandoffStagedFile,
  val destinationFile: File,
  val byteSize: Long
)

class ShareHandoffException(message: String) : Exception(message)

/**
 * Writes backup-excluded unique-ID capture files (`captures/<captureId>.json`
 * atomically via `.tmp` rename) and durable staged file copies
 * (`files/<captureId>/<sanitizedFileName>`) inside `<noBackupFilesDir>/outpost-handoff/`
 * — strictly durable storage, never temporary caches (`ADR-0036`).
 */
class ShareHandoffWriter(
  val handoffRootDir: File,
  private val contentSource: ShareContentSource? = null
) {
  val capturesDir: File get() = File(handoffRootDir, CAPTURES_SUBDIR)
  val filesDir: File get() = File(handoffRootDir, FILES_SUBDIR)

  fun stageFiles(
    inputFiles: List<ShareInputFile>,
    captureId: String
  ): List<StagedHandoffFileHandle> {
    if (inputFiles.isEmpty()) return emptyList()
    val source = contentSource
      ?: throw ShareHandoffException("No content source available to stage shared files.")

    val captureFilesDir = File(filesDir, captureId)
    if (!captureFilesDir.exists() && !captureFilesDir.mkdirs()) {
      throw IOException("Could not create durable share staging directory: ${captureFilesDir.absolutePath}")
    }

    val usedNames = mutableSetOf<String>()
    val staged = mutableListOf<StagedHandoffFileHandle>()

    for (input in inputFiles) {
      val baseSanitized = sanitizeFileName(input.fileName)
      val uniqueName = deduplicateFileName(baseSanitized, usedNames)
      val destFile = File(captureFilesDir, uniqueName)
      val tempFile = File(captureFilesDir, "$uniqueName.tmp")
      if (tempFile.exists()) tempFile.delete()

      val inputStream = source.openInputStream(input.uri)
        ?: throw ShareHandoffException("Could not stage shared file \"${input.fileName}\".")

      var totalBytes = 0L
      try {
        inputStream.use { stream ->
          FileOutputStream(tempFile).use { out ->
            val buffer = ByteArray(COPY_BUFFER_BYTES)
            while (true) {
              val read = stream.read(buffer)
              if (read <= 0) break
              out.write(buffer, 0, read)
              totalBytes += read
            }
            out.fd.sync()
          }
        }
        if (destFile.exists()) destFile.delete()
        if (!tempFile.renameTo(destFile)) {
          tempFile.copyTo(destFile, overwrite = true)
          tempFile.delete()
        }
      } catch (t: Throwable) {
        tempFile.delete()
        throw t
      }

      val relPath = "$FILES_SUBDIR/$captureId/$uniqueName"
      val stagedFile = ShareHandoffStagedFile(
        relativePath = relPath,
        fileName = uniqueName,
        mimeType = input.mimeType,
        byteSize = totalBytes
      )
      staged.add(
        StagedHandoffFileHandle(
          file = stagedFile,
          destinationFile = destFile,
          byteSize = totalBytes
        )
      )
    }

    return staged
  }

  fun removeStagedFile(handle: StagedHandoffFileHandle) {
    handle.destinationFile.delete()
    val parentDir = handle.destinationFile.parentFile
    if (parentDir != null && parentDir.isDirectory && parentDir.list()?.isEmpty() == true) {
      parentDir.delete()
    }
  }

  /**
   * Atomically writes `captures/<captureId>.json` via `captures/<captureId>.json.tmp`
   * + fsync + rename so foreground ingestion never observes a partial file.
   */
  fun writeCapture(envelope: ShareHandoffEnvelope): File {
    if (!capturesDir.exists() && !capturesDir.mkdirs()) {
      throw IOException("Could not create durable share captures directory: ${capturesDir.absolutePath}")
    }
    val finalFile = File(capturesDir, "${envelope.captureId}.json")
    val tempFile = File(capturesDir, "${envelope.captureId}.json.tmp")
    val bytes = envelope.toJson().toString().toByteArray(Charsets.UTF_8)

    try {
      FileOutputStream(tempFile).use { out ->
        out.write(bytes)
        out.fd.sync()
      }
      if (finalFile.exists()) finalFile.delete()
      if (!tempFile.renameTo(finalFile)) {
        tempFile.copyTo(finalFile, overwrite = true)
        tempFile.delete()
      }
      return finalFile
    } catch (t: Throwable) {
      tempFile.delete()
      throw t
    }
  }

  private fun deduplicateFileName(baseName: String, used: MutableSet<String>): String {
    val lower = baseName.lowercase(Locale.US)
    if (used.add(lower)) {
      return baseName
    }
    val dotIndex = baseName.lastIndexOf('.')
    val hasExt = dotIndex > 0 && dotIndex < baseName.length - 1
    val stem = if (hasExt) baseName.substring(0, dotIndex) else baseName
    val ext = if (hasExt) baseName.substring(dotIndex + 1) else ""
    var counter = 2
    while (true) {
      val candidate = if (hasExt) "$stem-$counter.$ext" else "$stem-$counter"
      if (used.add(candidate.lowercase(Locale.US))) {
        return candidate
      }
      counter += 1
    }
  }

  companion object {
    const val CAPTURES_SUBDIR = "captures"
    const val FILES_SUBDIR = "files"
    private const val COPY_BUFFER_BYTES = 16 * 1024

    /**
     * Canonical backup-excluded durable hand-off root on Android:
     * `<noBackupFilesDir>/outpost-handoff/` (never temporary cache storage).
     */
    fun defaultHandoffRootDir(context: Context): File {
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      return File(baseDir, FileSharedMetadataStorage.SHARE_HANDOFF_DIRECTORY_NAME)
    }

    fun makeCaptureId(): String = "cap_${UUID.randomUUID().toString().lowercase(Locale.US)}"

    fun makeIdempotencyKey(): String = UUID.randomUUID().toString().lowercase(Locale.US)

    fun sanitizeFileName(raw: String): String = ShareIntentParser.sanitizeLeafFileName(raw)
  }
}

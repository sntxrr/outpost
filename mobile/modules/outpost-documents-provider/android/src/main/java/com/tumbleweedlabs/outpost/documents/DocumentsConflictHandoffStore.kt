package com.tumbleweedlabs.outpost.documents

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.ByteBuffer
import java.nio.charset.CodingErrorAction
import java.nio.file.AtomicMoveNotSupportedException
import java.nio.file.Files
import java.nio.file.StandardCopyOption

data class ConflictHandoffLocalVersion(
  val relativePath: String? = null,
  val contentText: String? = null,
  val contentSha256: String? = null,
  val byteSize: Long? = null,
  val modifiedAt: String,
  val deviceName: String? = null,
  val baseWriteEtag: String? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    if (!relativePath.isNullOrBlank()) put("relativePath", relativePath)
    if (contentText != null) put("contentText", contentText)
    if (!contentSha256.isNullOrBlank()) put("contentSha256", contentSha256.lowercase())
    if (byteSize != null && byteSize >= 0L) put("byteSize", byteSize)
    put("modifiedAt", modifiedAt)
    if (!deviceName.isNullOrBlank()) put("deviceName", deviceName.trim())
    if (!baseWriteEtag.isNullOrBlank()) put("baseWriteEtag", baseWriteEtag.trim())
  }
}

data class ConflictHandoffServerVersion(
  val relativePath: String? = null,
  val contentText: String? = null,
  val contentSha256: String? = null,
  val byteSize: Long? = null,
  val writeEtag: String? = null,
  val modifiedAt: String? = null,
  val lastModifiedDeviceName: String? = null,
  val lastModifiedSource: String? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    if (!relativePath.isNullOrBlank()) put("relativePath", relativePath)
    if (contentText != null) put("contentText", contentText)
    if (!contentSha256.isNullOrBlank()) put("contentSha256", contentSha256.lowercase())
    if (byteSize != null && byteSize >= 0L) put("byteSize", byteSize)
    if (!writeEtag.isNullOrBlank()) put("writeEtag", writeEtag.trim())
    if (!modifiedAt.isNullOrBlank()) put("modifiedAt", modifiedAt.trim())
    if (!lastModifiedDeviceName.isNullOrBlank()) put("lastModifiedDeviceName", lastModifiedDeviceName.trim())
    val normalizedSource = lastModifiedSource?.trim()?.lowercase()
    if (normalizedSource != null && DocumentsConflictHandoffStore.VALID_MODIFIED_SOURCES.contains(normalizedSource)) {
      put("lastModifiedSource", normalizedSource)
    }
  }
}

data class ConflictHandoffEnvelope(
  val conflictId: String,
  val instanceUrl: String,
  val userId: String,
  val source: String = DocumentsConflictHandoffStore.SOURCE_ANDROID_DOCUMENTS_PROVIDER,
  val conflictKind: String,
  val mutationKind: String,
  val itemId: String,
  val itemKind: String,
  val itemName: String,
  val itemPath: String? = null,
  val parentId: String? = null,
  val destinationId: String? = null,
  val previousName: String? = null,
  val mimeType: String? = null,
  val idempotencyKey: String,
  val createdAt: String,
  val localVersion: ConflictHandoffLocalVersion,
  val serverVersion: ConflictHandoffServerVersion? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("schemaVersion", DocumentsConflictHandoffStore.SCHEMA_VERSION)
    put("conflictId", conflictId)
    put("instanceUrl", instanceUrl)
    put("userId", userId)
    put("source", source)
    put("conflictKind", conflictKind)
    put("mutationKind", mutationKind)
    put("itemId", itemId)
    put("itemKind", itemKind)
    put("itemName", itemName)
    if (!itemPath.isNullOrBlank()) put("itemPath", itemPath.trim())
    if (!parentId.isNullOrBlank()) put("parentId", parentId.trim())
    if (!destinationId.isNullOrBlank()) put("destinationId", destinationId.trim())
    if (!previousName.isNullOrBlank()) put("previousName", previousName.trim())
    if (!mimeType.isNullOrBlank()) put("mimeType", mimeType.trim())
    put("idempotencyKey", idempotencyKey)
    put("createdAt", createdAt)
    put("localVersion", localVersion.toJson())
    if (serverVersion != null) {
      put("serverVersion", serverVersion.toJson())
    }
  }
}

/**
 * Pure-file, backup-excluded conflict hand-off writer matching the shared contract in
 * `mobile/src/files-provider/conflict-handoff-schema.ts` and `conflict-handoff-storage.ts`.
 *
 * Directory layout (`<noBackupFilesDir>/outpost-files-provider-conflicts/`):
 * - `conflicts/<conflictId>.json` — staged as `.json.tmp`, fsynced, atomically renamed.
 * - `files/<conflictId>/local-<sanitizedName>` — durable copy of the user's local bytes.
 * - `files/<conflictId>/server-<sanitizedName>` — optional read-only copy of server bytes.
 */
class DocumentsConflictHandoffStore(
  val rootDir: File
) {
  private val lock = Any()

  val conflictsDir: File get() = File(rootDir, CONFLICTS_SUBDIR)
  val filesDir: File get() = File(rootDir, FILES_SUBDIR)

  fun writeConflict(
    envelope: ConflictHandoffEnvelope,
    localSourceFile: File? = null,
    serverSourceFile: File? = null
  ): File = synchronized(lock) {
    val conflictId = envelope.conflictId.trim()
    require(SAFE_ID_REGEX.matches(conflictId)) {
      "Invalid conflictId: $conflictId"
    }
    val normalizedOrigin = DocumentsInstanceUrlResolver.normalizeOrigin(envelope.instanceUrl)
      ?: throw IllegalArgumentException("Invalid instanceUrl: ${envelope.instanceUrl}")
    val userId = envelope.userId.trim()
    require(userId.isNotEmpty()) { "Conflict hand-off requires a non-empty userId." }
    require(VALID_CONFLICT_KINDS.contains(envelope.conflictKind)) {
      "Unsupported conflictKind: ${envelope.conflictKind}"
    }
    require(VALID_MUTATION_KINDS.contains(envelope.mutationKind)) {
      "Unsupported mutationKind: ${envelope.mutationKind}"
    }
    val itemKind = if (envelope.itemKind.equals("folder", ignoreCase = true)) "folder" else "file"
    val sanitizedName = sanitizeFileSegment(envelope.itemName)

    var updatedLocal = envelope.localVersion
    if (localSourceFile != null && localSourceFile.isFile) {
      val localRel = "$FILES_SUBDIR/$conflictId/local-$sanitizedName"
      val localDest = File(rootDir, localRel)
      copyFileAtomically(localSourceFile, localDest)
      val actualSha = DocumentsByteComparator.sha256Hex(localDest)
      val expectedSha = updatedLocal.contentSha256?.trim()?.lowercase()
      if (!expectedSha.isNullOrEmpty() && actualSha != expectedSha) {
        localDest.delete()
        throw IOException("Staged local conflict file SHA-256 verification failed.")
      }
      val preview = updatedLocal.contentText
        ?: extractTextPreviewIfEligible(localDest, envelope.mimeType, envelope.itemName)
      updatedLocal = updatedLocal.copy(
        relativePath = localRel,
        contentSha256 = actualSha,
        byteSize = localDest.length(),
        contentText = preview
      )
    }

    var updatedServer = envelope.serverVersion
    if (updatedServer != null && serverSourceFile != null && serverSourceFile.isFile) {
      val serverRel = "$FILES_SUBDIR/$conflictId/server-$sanitizedName"
      val serverDest = File(rootDir, serverRel)
      copyFileAtomically(serverSourceFile, serverDest)
      val serverSha = updatedServer.contentSha256?.trim()?.lowercase()?.takeIf { it.isNotEmpty() }
        ?: DocumentsByteComparator.sha256Hex(serverDest)
      val preview = updatedServer.contentText
        ?: extractTextPreviewIfEligible(serverDest, envelope.mimeType, envelope.itemName)
      updatedServer = updatedServer.copy(
        relativePath = serverRel,
        contentSha256 = serverSha,
        byteSize = updatedServer.byteSize ?: serverDest.length(),
        contentText = preview
      )
    }

    val finalEnvelope = envelope.copy(
      conflictId = conflictId,
      instanceUrl = normalizedOrigin,
      userId = userId,
      itemKind = itemKind,
      localVersion = updatedLocal,
      serverVersion = updatedServer
    )

    conflictsDir.mkdirs()
    val targetFile = File(conflictsDir, "$conflictId.json")
    writeBytesAtomically(targetFile, finalEnvelope.toJson().toString().toByteArray(Charsets.UTF_8))
    targetFile
  }

  fun listConflictFiles(): List<File> = synchronized(lock) {
    if (!conflictsDir.isDirectory) return emptyList()
    conflictsDir.listFiles { f -> f.isFile && f.name.endsWith(".json") }
      ?.sortedBy { it.name }
      ?: emptyList()
  }

  fun clearAll() = synchronized(lock) {
    if (rootDir.exists()) {
      rootDir.deleteRecursively()
    }
  }

  private fun copyFileAtomically(source: File, target: File) {
    target.parentFile?.mkdirs()
    val tmp = File(target.parentFile, "${target.name}.tmp")
    try {
      FileInputStream(source).use { input ->
        FileOutputStream(tmp).use { output ->
          val buf = ByteArray(DocumentsByteComparator.CHUNK_SIZE)
          while (true) {
            val read = input.read(buf)
            if (read <= 0) break
            output.write(buf, 0, read)
          }
          output.fd.sync()
        }
      }
      atomicReplace(tmp, target)
    } catch (t: Throwable) {
      tmp.delete()
      throw t
    }
  }

  private fun writeBytesAtomically(target: File, bytes: ByteArray) {
    target.parentFile?.mkdirs()
    val tmp = File(target.parentFile, "${target.name}.tmp")
    try {
      FileOutputStream(tmp).use { output ->
        output.write(bytes)
        output.fd.sync()
      }
      atomicReplace(tmp, target)
    } catch (t: Throwable) {
      tmp.delete()
      throw t
    }
  }

  private fun atomicReplace(tmp: File, target: File) {
    try {
      Files.move(
        tmp.toPath(),
        target.toPath(),
        StandardCopyOption.REPLACE_EXISTING,
        StandardCopyOption.ATOMIC_MOVE
      )
    } catch (_: AtomicMoveNotSupportedException) {
      Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.REPLACE_EXISTING)
    }
  }

  companion object {
    const val SCHEMA_VERSION = 1
    const val DIRECTORY_NAME = "outpost-files-provider-conflicts"
    const val CONFLICTS_SUBDIR = "conflicts"
    const val FILES_SUBDIR = "files"
    const val SOURCE_ANDROID_DOCUMENTS_PROVIDER = "android_documents_provider"
    const val TEXT_PREVIEW_MAX_BYTES = 512 * 1024

    val SAFE_ID_REGEX = Regex("^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$")

    val VALID_CONFLICT_KINDS = setOf(
      "version_conflict",
      "edit_vs_remote_delete",
      "name_collision",
      "move_conflict",
      "trash_conflict"
    )

    val VALID_MUTATION_KINDS = setOf(
      "file_create",
      "file_edit",
      "folder_create",
      "item_rename",
      "item_move",
      "item_trash"
    )

    val VALID_MODIFIED_SOURCES = setOf(
      "drive",
      "mobile",
      "desktop",
      "web",
      "mcp",
      "server",
      "external"
    )

    private val PREVIEWABLE_EXTENSIONS = setOf(
      "md", "markdown", "txt", "csv", "tsv", "json", "yaml", "yml",
      "toml", "xml", "html", "htm", "css", "js", "ts", "tsx", "jsx",
      "go", "rs", "py", "sh", "ini", "cfg", "log"
    )

    fun defaultRootDir(context: Context): File {
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      return File(baseDir, DIRECTORY_NAME)
    }

    fun defaultRootDirFromStateDir(stateRootDir: File): File {
      val parent = stateRootDir.parentFile ?: stateRootDir
      return File(parent, DIRECTORY_NAME)
    }

    fun sanitizeFileSegment(raw: String): String {
      val replaced = raw.trim().map { ch ->
        if (ch < ' ' || ch in listOf('/', '\\', ':', '*', '?', '"', '<', '>', '|')) '_' else ch
      }.joinToString("")
      val withoutDotRuns = replaced.replace(Regex("\\.{2,}"), "_")
      val withoutLeadingDots = withoutDotRuns.dropWhile { it == '.' }
      return withoutLeadingDots.take(120).ifEmpty { "file" }
    }

    fun isLikelyTextMimeOrName(mimeType: String?, fileName: String): Boolean {
      val mime = mimeType?.substringBefore(';')?.trim()?.lowercase().orEmpty()
      if (mime.startsWith("text/") ||
        mime == "application/json" ||
        mime == "application/xml" ||
        mime == "application/javascript" ||
        mime == "application/x-yaml" ||
        mime == "application/yaml"
      ) {
        return true
      }
      val ext = fileName.trim().substringAfterLast('.', "").lowercase()
      return ext.isNotEmpty() && PREVIEWABLE_EXTENSIONS.contains(ext)
    }

    fun extractTextPreviewIfEligible(file: File, mimeType: String?, fileName: String): String? {
      if (!file.isFile || file.length() > TEXT_PREVIEW_MAX_BYTES) return null
      if (!isLikelyTextMimeOrName(mimeType, fileName)) return null
      return runCatching {
        val bytes = file.readBytes()
        val decoder = Charsets.UTF_8.newDecoder()
          .onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT)
        decoder.decode(ByteBuffer.wrap(bytes)).toString()
      }.getOrNull()
    }
  }
}

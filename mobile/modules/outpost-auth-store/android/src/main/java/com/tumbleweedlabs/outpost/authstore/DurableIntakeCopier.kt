package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.io.InputStream
import java.nio.charset.StandardCharsets
import java.util.Locale
import java.util.UUID

/**
 * Narrow content-provider source abstraction so [DurableIntakeCopier] can be verified
 * directly on the JVM without Robolectric or an Android emulator.
 */
interface IntakeContentSource {
  fun openInputStream(uri: String): InputStream?
  fun getMimeType(uri: String): String?
  fun getDisplayName(uri: String): String?
}

/**
 * Android [android.content.ContentResolver] implementation of [IntakeContentSource].
 */
class AndroidContentResolverIntakeSource(
  private val context: Context
) : IntakeContentSource {
  override fun openInputStream(uri: String): InputStream? {
    val parsed = Uri.parse(uri)
    return context.contentResolver.openInputStream(parsed)
  }

  override fun getMimeType(uri: String): String? {
    val parsed = Uri.parse(uri)
    return context.contentResolver.getType(parsed)
  }

  override fun getDisplayName(uri: String): String? {
    val parsed = Uri.parse(uri)
    return try {
      context.contentResolver.query(
        parsed,
        arrayOf(OpenableColumns.DISPLAY_NAME),
        null,
        null,
        null
      )?.use { cursor ->
        if (cursor.moveToFirst()) {
          val index = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME)
          if (index >= 0) cursor.getString(index) else null
        } else {
          null
        }
      }
    } catch (_: Throwable) {
      null
    }
  }
}

data class CopiedIntakeFile(
  val id: String,
  val kind: String,
  val filePath: String,
  val fileUri: String,
  val originalName: String,
  val mimeType: String,
  val sizeBytes: Long
) {
  fun toMap(): Map<String, Any> = mapOf(
    "id" to id,
    "kind" to kind,
    "filePath" to filePath,
    "fileUri" to fileUri,
    "originalName" to originalName,
    "mimeType" to mimeType,
    "sizeBytes" to sizeBytes
  )
}

/**
 * Streams Android `ACTION_VIEW` `content://` or `file://` `.ics` / `.vcf` files into
 * Outpost's backup-excluded durable intake folder (`noBackupFilesDir/outpost-intake`,
 * never `cacheDir`) so opened files survive temporary URI grant expiry and OS kills
 * while App Lock is active (#1240).
 */
class DurableIntakeCopier(
  private val intakeRootDir: File,
  private val source: IntakeContentSource,
  private val maxIcsBytes: Long = MAX_ICS_BYTES,
  private val maxVcfBytes: Long = MAX_VCF_BYTES,
  private val idGenerator: () -> String = { "intake_${UUID.randomUUID()}" }
) {
  companion object {
    const val INTAKE_DIR_NAME: String = "outpost-intake"
    const val MAX_ICS_BYTES: Long = 5L * 1024L * 1024L
    const val MAX_VCF_BYTES: Long = 25L * 1024L * 1024L
    private const val SNIFF_BYTES: Int = 4096
    private const val BUFFER_BYTES: Int = 16 * 1024

    fun defaultIntakeDir(context: Context): File =
      File(context.noBackupFilesDir ?: context.filesDir, INTAKE_DIR_NAME)
  }

  fun copyToDurableIntake(uri: String): CopiedIntakeFile {
    val trimmedUri = uri.trim()
    if (trimmedUri.isEmpty()) {
      throw IllegalArgumentException("Import URI must not be empty.")
    }
    val lowerUri = trimmedUri.lowercase(Locale.US)
    if (!lowerUri.startsWith("content://") && !lowerUri.startsWith("file://")) {
      throw IllegalArgumentException("Unsupported import URI scheme.")
    }

    val rawMime = source.getMimeType(trimmedUri)
    val queriedName = source.getDisplayName(trimmedUri)
    val uriLeafName = extractUriBasename(trimmedUri)
    val rawDisplayName = queriedName
      ?: uriLeafName?.takeIf { classifyExtension(it) != null || lowerUri.startsWith("file://") }
    val stream = source.openInputStream(trimmedUri)
      ?: throw IllegalStateException("Could not open input stream for import URI.")

    if (!intakeRootDir.exists() && !intakeRootDir.mkdirs()) {
      stream.close()
      throw IllegalStateException("Could not create durable intake directory.")
    }

    val id = sanitizeToken(idGenerator())
    val tempFile = File(intakeRootDir, "$id.tmp")
    val hardLimit = maxOf(maxIcsBytes, maxVcfBytes)
    val headerBuffer = ByteArrayOutputStream(SNIFF_BYTES)
    var totalBytes = 0L

    try {
      stream.use { input ->
        FileOutputStream(tempFile).use { output ->
          val chunk = ByteArray(BUFFER_BYTES)
          while (true) {
            val read = input.read(chunk)
            if (read <= 0) break
            totalBytes += read
            if (totalBytes > hardLimit) {
              throw IllegalArgumentException("Import file exceeds the maximum supported size.")
            }
            output.write(chunk, 0, read)
            val remainingSniff = SNIFF_BYTES - headerBuffer.size()
            if (remainingSniff > 0) {
              headerBuffer.write(chunk, 0, minOf(read, remainingSniff))
            }
          }
          output.fd.sync()
        }
      }

      if (totalBytes == 0L) {
        throw IllegalArgumentException("The selected import file is empty.")
      }

      val kind = classifyKind(rawMime, rawDisplayName, headerBuffer.toByteArray())
        ?: throw IllegalArgumentException("Unsupported import file type. Expected .ics or .vcf.")

      val kindLimit = if (kind == "ics") maxIcsBytes else maxVcfBytes
      if (totalBytes > kindLimit) {
        val label = if (kind == "ics") "iCalendar file exceeds 5 MiB limit." else "vCard file exceeds 25 MiB limit."
        throw IllegalArgumentException(label)
      }

      val canonicalMime = if (kind == "ics") "text/calendar" else "text/vcard"
      val safeOriginalName = sanitizeOriginalName(rawDisplayName, kind)
      val destFile = File(intakeRootDir, "$id.$kind")

      if (!tempFile.renameTo(destFile)) {
        tempFile.copyTo(destFile, overwrite = true)
        tempFile.delete()
      }

      val normalizedFileUri = "file://${destFile.absolutePath.let { if (it.startsWith("/")) it else "/$it" }}"

      return CopiedIntakeFile(
        id = id,
        kind = kind,
        filePath = destFile.absolutePath,
        fileUri = normalizedFileUri,
        originalName = safeOriginalName,
        mimeType = canonicalMime,
        sizeBytes = totalBytes
      )
    } catch (t: Throwable) {
      tempFile.delete()
      throw t
    }
  }

  fun clearIntakeDir() {
    if (intakeRootDir.exists()) {
      intakeRootDir.deleteRecursively()
    }
  }

  private fun classifyExtension(name: String?): String? {
    val ext = name?.substringAfterLast('.', "")?.trim()?.lowercase(Locale.US)
    return when (ext) {
      "ics", "ical", "ifb", "icalendar" -> "ics"
      "vcf", "vcard" -> "vcf"
      else -> null
    }
  }

  private fun classifyKind(rawMime: String?, displayName: String?, headerBytes: ByteArray): String? {
    val mime = rawMime?.substringBefore(';')?.trim()?.lowercase(Locale.US)
    when (mime) {
      "text/calendar", "application/ics" -> return "ics"
      "text/vcard", "text/x-vcard", "text/directory" -> return "vcf"
    }

    classifyExtension(displayName)?.let { return it }

    val headerText = stripUtf8Bom(headerBytes).uppercase(Locale.US)
    if (headerText.contains("BEGIN:VCALENDAR")) {
      return "ics"
    }
    if (headerText.contains("BEGIN:VCARD")) {
      return "vcf"
    }
    return null
  }

  private fun stripUtf8Bom(bytes: ByteArray): String {
    val offset = if (
      bytes.size >= 3 &&
      bytes[0] == 0xEF.toByte() &&
      bytes[1] == 0xBB.toByte() &&
      bytes[2] == 0xBF.toByte()
    ) 3 else 0
    return String(bytes, offset, bytes.size - offset, StandardCharsets.UTF_8)
  }

  private fun extractUriBasename(uri: String): String? {
    val withoutQuery = uri.substringBefore('?').substringBefore('#')
    val last = withoutQuery.substringAfterLast('/', "")
    return last.takeIf { it.isNotBlank() }
  }

  private fun sanitizeToken(raw: String): String {
    val cleaned = raw.replace(Regex("[^A-Za-z0-9_-]"), "")
    return cleaned.ifEmpty { "intake_${UUID.randomUUID().toString().replace("-", "")}" }
  }

  private fun sanitizeOriginalName(raw: String?, kind: String): String {
    val fallback = if (kind == "ics") "calendar.ics" else "contacts.vcf"
    if (raw.isNullOrBlank()) return fallback
    val leaf = raw
      .replace('\\', '/')
      .substringAfterLast('/')
      .replace(Regex("[\\r\\n\\u0000]"), "")
      .trim()
    if (leaf.isEmpty() || leaf == "." || leaf == "..") {
      return fallback
    }
    return leaf
  }
}

package com.tumbleweedlabs.outpost.share

import android.content.Context
import android.net.Uri
import android.provider.OpenableColumns
import java.io.File
import java.io.FileInputStream
import java.io.InputStream
import java.util.Locale

/**
 * Narrow content-provider source abstraction so [ShareIntentParser] and
 * [ShareHandoffWriter] run directly on the JVM without Robolectric or restricted
 * storage permissions (reads strictly through OS-granted URI permissions).
 */
interface ShareContentSource {
  fun openInputStream(uri: String): InputStream?
  fun getMimeType(uri: String): String?
  fun getDisplayName(uri: String): String?
  fun getSizeBytes(uri: String): Long?
}

class AndroidContentResolverShareSource(
  private val context: Context
) : ShareContentSource {
  override fun openInputStream(uri: String): InputStream? {
    val parsed = Uri.parse(uri)
    if (parsed.scheme.equals("file", ignoreCase = true)) {
      val path = parsed.path ?: return null
      val file = File(path)
      return if (file.isFile) FileInputStream(file) else null
    }
    return context.contentResolver.openInputStream(parsed)
  }

  override fun getMimeType(uri: String): String? {
    val parsed = Uri.parse(uri)
    return try {
      context.contentResolver.getType(parsed)
    } catch (_: Throwable) {
      null
    }
  }

  override fun getDisplayName(uri: String): String? {
    val parsed = Uri.parse(uri)
    if (parsed.scheme.equals("file", ignoreCase = true)) {
      return parsed.lastPathSegment
    }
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

  override fun getSizeBytes(uri: String): Long? {
    val parsed = Uri.parse(uri)
    if (parsed.scheme.equals("file", ignoreCase = true)) {
      val path = parsed.path ?: return null
      val file = File(path)
      return if (file.isFile) file.length() else null
    }
    return try {
      context.contentResolver.query(
        parsed,
        arrayOf(OpenableColumns.SIZE),
        null,
        null,
        null
      )?.use { cursor ->
        if (cursor.moveToFirst()) {
          val index = cursor.getColumnIndex(OpenableColumns.SIZE)
          if (index >= 0 && !cursor.isNull(index)) cursor.getLong(index) else null
        } else {
          null
        }
      }
    } catch (_: Throwable) {
      null
    }
  }
}

internal fun guessExtensionForMimeType(mimeType: String?): String? {
  val normalized = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.US) ?: return null
  return when (normalized) {
    "image/jpeg" -> "jpg"
    "image/png" -> "png"
    "image/webp" -> "webp"
    "image/gif" -> "gif"
    "image/heic" -> "heic"
    "video/mp4" -> "mp4"
    "video/quicktime" -> "mov"
    "video/webm" -> "webm"
    "application/pdf" -> "pdf"
    "text/calendar", "application/ics" -> "ics"
    "text/vcard", "text/x-vcard" -> "vcf"
    "text/plain" -> "txt"
    else -> null
  }
}

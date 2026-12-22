package com.tumbleweedlabs.outpost.share

import android.content.Intent
import android.net.Uri
import android.os.Build
import java.util.Locale

data class ShareIntentData(
  val action: String?,
  val mimeType: String? = null,
  val subject: String? = null,
  val text: String? = null,
  val multipleTexts: List<String> = emptyList(),
  val streamUris: List<String> = emptyList()
)

object ShareIntentParser {
  const val ACTION_SEND = Intent.ACTION_SEND
  const val ACTION_SEND_MULTIPLE = Intent.ACTION_SEND_MULTIPLE

  @Suppress("DEPRECATION")
  fun extractIntentData(intent: Intent?): ShareIntentData {
    if (intent == null) {
      return ShareIntentData(action = null)
    }
    val action = intent.action
    val subject = intent.getStringExtra(Intent.EXTRA_SUBJECT)
      ?: intent.getStringExtra(Intent.EXTRA_TITLE)
    val singleText = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString()

    val multipleTexts = buildList {
      val list = intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT)
      if (list != null) {
        for (entry in list) {
          val str = entry?.toString()?.trim()
          if (!str.isNullOrEmpty()) add(str)
        }
      }
    }

    val streamUris = linkedSetOf<String>()
    if (action == ACTION_SEND) {
      val uri: Uri? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        intent.getParcelableExtra(Intent.EXTRA_STREAM)
      }
      if (uri != null) {
        streamUris.add(uri.toString())
      }
    } else if (action == ACTION_SEND_MULTIPLE) {
      val uris: ArrayList<Uri>? = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri::class.java)
      } else {
        intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM)
      }
      if (uris != null) {
        for (u in uris) {
          streamUris.add(u.toString())
        }
      }
    }

    // Fallback to ClipData URIs when sharing apps attach streams via ClipData.
    val clipData = intent.clipData
    if (clipData != null) {
      for (i in 0 until clipData.itemCount) {
        val item = clipData.getItemAt(i)
        val uri = item?.uri
        if (uri != null) {
          streamUris.add(uri.toString())
        }
      }
    }

    return ShareIntentData(
      action = action,
      mimeType = intent.type,
      subject = subject,
      text = singleText,
      multipleTexts = multipleTexts,
      streamUris = streamUris.toList()
    )
  }

  fun parse(intent: Intent?, contentSource: ShareContentSource): ShareInput {
    return parse(extractIntentData(intent), contentSource)
  }

  fun parse(data: ShareIntentData, contentSource: ShareContentSource): ShareInput {
    if (data.action != ACTION_SEND && data.action != ACTION_SEND_MULTIPLE) {
      return ShareInput()
    }

    val files = data.streamUris.mapIndexed { index, uri ->
      val resolvedMime = contentSource.getMimeType(uri)
        ?: data.mimeType?.takeIf { it != "*/*" }
      val queriedName = contentSource.getDisplayName(uri)
      val fileName = resolveFileName(queriedName, uri, resolvedMime, index)
      val byteSize = contentSource.getSizeBytes(uri)
      val normalizedMime = resolvedMime?.substringBefore(';')?.trim()?.lowercase(Locale.US)
      ShareInputFile(
        uri = uri,
        fileName = fileName,
        mimeType = resolvedMime,
        byteSize = byteSize,
        isImage = normalizedMime?.startsWith("image/") == true,
        isVideo = normalizedMime?.startsWith("video/") == true
      )
    }

    val rawTexts = buildList {
      data.text?.trim()?.takeIf { it.isNotEmpty() }?.let { add(it) }
      for (t in data.multipleTexts) {
        val trimmed = t.trim()
        if (trimmed.isNotEmpty() && !contains(trimmed)) {
          add(trimmed)
        }
      }
    }

    val urls = linkedSetOf<String>()
    val plainParts = mutableListOf<String>()
    for (entry in rawTexts) {
      if (ShareUrlClassifier.isSupportedWebOrWebcalUrl(entry)) {
        urls.add(entry)
      } else {
        plainParts.add(entry)
        urls.addAll(ShareUrlClassifier.extractUrlsFromText(entry))
      }
    }

    val plainText = plainParts.takeIf { it.isNotEmpty() }?.joinToString("\n")
    return ShareInput(
      files = files,
      urls = urls.toList(),
      plainText = plainText,
      subject = data.subject
    )
  }

  private fun resolveFileName(
    displayName: String?,
    uri: String,
    mimeType: String?,
    index: Int
  ): String {
    val fromUri = uri.substringBefore('?').substringBefore('#').substringAfterLast('/', "")
      .takeIf { it.isNotBlank() && it.contains('.') }
    var candidate = displayName?.trim()?.takeIf { it.isNotEmpty() }
      ?: fromUri
      ?: "shared-item-${index + 1}"
    if (!candidate.contains('.')) {
      val ext = guessExtensionForMimeType(mimeType)
      if (!ext.isNullOrEmpty()) {
        candidate = "$candidate.$ext"
      }
    }
    return sanitizeLeafFileName(candidate)
  }

  internal fun sanitizeLeafFileName(raw: String): String {
    val normalized = raw.replace('\\', '/')
    val leaf = normalized.substringAfterLast('/')
    val cleaned = leaf
      .replace("\u0000", "")
      .replace("\r", "")
      .replace("\n", "")
      .replace("/", "_")
      .replace("\\", "_")
      .trim()
    if (cleaned.isEmpty() || cleaned == "." || cleaned == "..") {
      return "shared-file.bin"
    }
    return cleaned.take(200)
  }
}

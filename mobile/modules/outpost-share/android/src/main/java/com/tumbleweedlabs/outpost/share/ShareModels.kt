package com.tumbleweedlabs.outpost.share

import java.net.URI
import java.util.Locale

enum class ShareHandoffKind(val wireValue: String) {
  DRIVE_UPLOAD("drive_upload"),
  SCRATCHPAD_APPEND("scratchpad_append"),
  NEW_NOTE("new_note"),
  QUICK_TASK("quick_task"),
  MAIL_COMPOSE("mail_compose"),
  OPEN_WORKSPACE_URL("open_workspace_url"),
  WEBCAL_SUBSCRIBE("webcal_subscribe"),
  IMPORT_ICS("import_ics"),
  IMPORT_VCF("import_vcf");
}

data class ShareInputFile(
  val uri: String,
  val fileName: String,
  val mimeType: String? = null,
  val byteSize: Long? = null,
  val isImage: Boolean = false,
  val isVideo: Boolean = false
) {
  val isIcsFile: Boolean
    get() {
      val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
      if (ext == "ics") return true
      val normalizedMime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.US)
      return normalizedMime == "text/calendar" || normalizedMime == "application/ics"
    }

  val isVcfFile: Boolean
    get() {
      val ext = fileName.substringAfterLast('.', "").lowercase(Locale.US)
      if (ext == "vcf" || ext == "vcard") return true
      val normalizedMime = mimeType?.substringBefore(';')?.trim()?.lowercase(Locale.US)
      return normalizedMime == "text/vcard" || normalizedMime == "text/x-vcard"
    }
}

data class ShareInput(
  val files: List<ShareInputFile> = emptyList(),
  val urls: List<String> = emptyList(),
  val plainText: String? = null,
  val subject: String? = null
) {
  val normalizedPlainText: String? = plainText?.trim()?.takeIf { it.isNotEmpty() }
  val normalizedSubject: String? = subject?.trim()?.takeIf { it.isNotEmpty() }

  val hasFiles: Boolean get() = files.isNotEmpty()
  val hasTextOrUrl: Boolean get() = normalizedPlainText != null || urls.isNotEmpty()

  val primaryWebcalUrl: String?
    get() = urls.firstOrNull { ShareUrlClassifier.isWebcalUrl(it) }

  val primaryIcsFile: ShareInputFile?
    get() = files.firstOrNull { it.isIcsFile }

  val primaryVcfFile: ShareInputFile?
    get() = files.firstOrNull { it.isVcfFile }

  /**
   * Composes default Markdown/plain text from shared URL(s) and plain text for
   * Scratchpad, New Note, Quick-add Task, and Draft in Mail.
   */
  val defaultTextBody: String
    get() {
      val text = normalizedPlainText
      return when {
        text != null && urls.isEmpty() -> text
        text == null && urls.isNotEmpty() -> urls.joinToString("\n")
        text != null && urls.isNotEmpty() -> {
          val missingUrls = urls.filter { !text.contains(it) }
          if (missingUrls.isEmpty()) text else (listOf(text) + missingUrls).joinToString("\n\n")
        }
        else -> ""
      }
    }

  val defaultTitle: String
    get() {
      if (normalizedSubject != null) return normalizedSubject
      if (normalizedPlainText != null) {
        val firstLine = normalizedPlainText.lineSequence()
          .firstOrNull()
          ?.trim()
          .orEmpty()
        if (firstLine.isNotEmpty()) {
          return firstLine.take(120)
        }
      }
      val firstUrl = urls.firstOrNull()
      if (firstUrl != null) {
        return ShareUrlClassifier.extractHost(firstUrl) ?: firstUrl
      }
      return "Shared Item"
    }
}

data class ShareDestination(
  val kind: ShareHandoffKind,
  val title: String,
  val subtitle: String? = null,
  val promoted: Boolean = false
)

data class ShareSignedOutPrompt(
  val message: String,
  val actionTitle: String,
  val openAppUri: String
)

object ShareUrlClassifier {
  private val EXCLUDED_FIRST_SEGMENTS = setOf(
    "s", "login", "setup", "oauth", "api"
  )

  private val WORKSPACE_FIRST_SEGMENTS = setOf(
    "mail", "email", "contacts", "address-books", "calendar", "tasks", "notes", "drive"
  )

  private val URL_EXTRACT_REGEX = Regex(
    """\b(?:https?|webcals?)://[^\s<>'"()]+""",
    RegexOption.IGNORE_CASE
  )

  fun normalizeOrigin(raw: String): String? {
    val trimmed = raw.trim()
    if (trimmed.isEmpty()) return null
    val uri = try {
      URI(trimmed)
    } catch (_: Exception) {
      return null
    }
    if (!uri.userInfo.isNullOrEmpty()) return null
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return null
    val host = uri.host?.lowercase(Locale.US) ?: return null
    if (host.isEmpty()) return null

    val allowedScheme = when (scheme) {
      "https" -> true
      "http" -> host == "localhost" || host.endsWith(".localhost") || host == "127.0.0.1" || host == "::1" || host == "[::1]"
      else -> false
    }
    if (!allowedScheme) return null

    val defaultPort = if (scheme == "https") 443 else 80
    val formattedHost = if (host.contains(":") && !host.startsWith("[")) "[$host]" else host
    return if (uri.port != -1 && uri.port != defaultPort) {
      "$scheme://$formattedHost:${uri.port}"
    } else {
      "$scheme://$formattedHost"
    }
  }

  fun extractHost(rawUrl: String): String? {
    return try {
      URI(rawUrl.trim()).host?.takeIf { it.isNotBlank() }
    } catch (_: Exception) {
      null
    }
  }

  fun isWebcalUrl(rawUrl: String): Boolean {
    val trimmed = rawUrl.trim()
    val scheme = try {
      URI(trimmed).scheme?.lowercase(Locale.US)
    } catch (_: Exception) {
      null
    }
    return scheme == "webcal" || scheme == "webcals"
  }

  fun isSupportedWebOrWebcalUrl(raw: String): Boolean {
    val trimmed = raw.trim()
    if (trimmed.isEmpty() || trimmed.any { it.isWhitespace() }) return false
    val uri = try {
      URI(trimmed)
    } catch (_: Exception) {
      return false
    }
    val scheme = uri.scheme?.lowercase(Locale.US) ?: return false
    val host = uri.host
    return (scheme == "https" || scheme == "http" || scheme == "webcal" || scheme == "webcals") &&
      !host.isNullOrBlank()
  }

  fun extractUrlsFromText(text: String): List<String> {
    return URL_EXTRACT_REGEX.findAll(text)
      .map { match ->
        match.value.trimEnd('.', ',', ';', '!', '?')
      }
      .filter { isSupportedWebOrWebcalUrl(it) }
      .distinct()
      .toList()
  }

  /**
   * Returns the Workspace path + query (e.g. `"/tasks/tsk_42?view=board"`) if [rawUrl]
   * shares the exact origin of [signedInInstanceUrl] and points to an authenticated
   * Workspace route (never `/s/<token>`, `/login`, `/setup`, `/oauth/...`, or `/api/...`).
   */
  fun promotedWorkspacePath(rawUrl: String, signedInInstanceUrl: String): String? {
    val expectedOrigin = normalizeOrigin(signedInInstanceUrl) ?: return null
    val urlOrigin = normalizeOrigin(rawUrl) ?: return null
    if (urlOrigin != expectedOrigin) return null

    val uri = try {
      URI(rawUrl.trim())
    } catch (_: Exception) {
      return null
    }
    val rawPath = uri.rawPath ?: ""
    val segments = rawPath.split('/').filter { it.isNotEmpty() }.map { it.lowercase(Locale.US) }

    val first = segments.firstOrNull()
    if (first != null) {
      if (EXCLUDED_FIRST_SEGMENTS.contains(first)) return null
      if (!WORKSPACE_FIRST_SEGMENTS.contains(first)) return null
    }

    val normalizedPath = rawPath.ifEmpty { "/" }
    val rawQuery = uri.rawQuery
    return if (!rawQuery.isNullOrEmpty()) "$normalizedPath?$rawQuery" else normalizedPath
  }

  fun destinations(input: ShareInput, signedInInstanceUrl: String): List<ShareDestination> {
    val result = mutableListOf<ShareDestination>()

    // 1. Promoted "Open in Outpost" at top when shared URL matches signed-in Instance Workspace route.
    val matchedUrl = input.urls.firstOrNull {
      promotedWorkspacePath(it, signedInInstanceUrl) != null
    }
    if (matchedUrl != null) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.OPEN_WORKSPACE_URL,
          title = "Open in Outpost",
          subtitle = extractHost(matchedUrl),
          promoted = true
        )
      )
    }

    // 2. Promoted "Subscribe to Calendar" for webcal:// or webcals:// URLs.
    val webcal = input.primaryWebcalUrl
    if (webcal != null) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.WEBCAL_SUBSCRIBE,
          title = "Subscribe to Calendar",
          subtitle = extractHost(webcal),
          promoted = true
        )
      )
    }

    // 3. Promoted .ics / .vcf import sheets.
    val ics = input.primaryIcsFile
    if (ics != null) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.IMPORT_ICS,
          title = "Import to Calendar",
          subtitle = ics.fileName,
          promoted = true
        )
      )
    }
    val vcf = input.primaryVcfFile
    if (vcf != null) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.IMPORT_VCF,
          title = "Import to Contacts",
          subtitle = vcf.fileName,
          promoted = true
        )
      )
    }

    // 4. File / photo / video destinations: Upload to Drive.
    if (input.hasFiles) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.DRIVE_UPLOAD,
          title = "Upload to Drive",
          subtitle = if (input.files.size == 1) input.files[0].fileName else "${input.files.size} files"
        )
      )
    }

    // 5. Text & URL inline destinations: Append to Scratchpad, New Note, Quick-add Task.
    if (input.hasTextOrUrl) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.SCRATCHPAD_APPEND,
          title = "Append to Scratchpad"
        )
      )
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.NEW_NOTE,
          title = "New Note"
        )
      )
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.QUICK_TASK,
          title = "Quick-add Task",
          subtitle = "Inbox"
        )
      )
    }

    // 6. Mail destination (Attach in Mail for files, Draft in Mail for text/URLs).
    if (input.hasFiles || input.hasTextOrUrl) {
      result.add(
        ShareDestination(
          kind = ShareHandoffKind.MAIL_COMPOSE,
          title = if (input.hasFiles) "Attach in Mail" else "Draft in Mail"
        )
      )
    }

    return result
  }
}

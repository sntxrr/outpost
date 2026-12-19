package com.tumbleweedlabs.outpost.mailhtml

import java.net.URI

enum class MailHtmlFirewallMode(val wireValue: String) {
  BLOCKED("blocked"),
  PROXY("proxy"),
  DIRECT("direct");

  companion object {
    fun fromWire(raw: String?): MailHtmlFirewallMode =
      entries.firstOrNull { it.wireValue == raw?.lowercase() } ?: BLOCKED
  }
}

data class MailHtmlLinkDecision(
  val allowed: Boolean,
  val url: String,
  val scheme: String,
)

data class MailHtmlFirewallDecision(
  val allowed: Boolean,
  val reason: String,
)

/**
 * Native Android security policy mirroring TypeScript `MailHtmlSecurityPolicy`
 * (ADR-0034 / #1083): link-scheme allowlist + out-of-document request firewall.
 */
data class MailHtmlSecurityPolicy(
  val mode: MailHtmlFirewallMode = MailHtmlFirewallMode.BLOCKED,
  val allowedLinkSchemes: List<String> = DEFAULT_ALLOWED_LINK_SCHEMES,
  val allowedProxyOrigin: String? = null,
  val allowedProxyPath: String? = null,
  val allowedProxyPrefix: String? = null,
  val allowDirectImages: Boolean = false,
) {
  private val normalizedLinkSchemes: Set<String> =
    allowedLinkSchemes.map { it.trim().lowercase() }.toSet()

  fun evaluateLink(rawUrl: String?): MailHtmlLinkDecision {
    val trimmed = rawUrl?.trim().orEmpty()
    if (trimmed.isEmpty() || trimmed.startsWith("#")) {
      return MailHtmlLinkDecision(false, trimmed, "")
    }
    val colonIdx = trimmed.indexOf(':')
    if (colonIdx <= 0) {
      return MailHtmlLinkDecision(false, trimmed, "")
    }
    val scheme = trimmed.substring(0, colonIdx).lowercase()
    if (scheme !in normalizedLinkSchemes) {
      return MailHtmlLinkDecision(false, trimmed, scheme)
    }

    if (scheme == "http" || scheme == "https") {
      val uri = try {
        URI(trimmed)
      } catch (_: Exception) {
        return MailHtmlLinkDecision(false, trimmed, scheme)
      }
      val host = uri.host
      if (host.isNullOrBlank() || !uri.rawUserInfo.isNullOrEmpty()) {
        return MailHtmlLinkDecision(false, trimmed, scheme)
      }
      return MailHtmlLinkDecision(true, uri.toString(), scheme)
    }

    if (scheme == "mailto" || scheme == "tel") {
      val remainder = trimmed.substring(colonIdx + 1).trim()
      if (remainder.isEmpty()) {
        return MailHtmlLinkDecision(false, trimmed, scheme)
      }
      return MailHtmlLinkDecision(true, "$scheme:$remainder", scheme)
    }

    return MailHtmlLinkDecision(false, trimmed, scheme)
  }

  fun evaluateNetworkRequest(
    rawUrl: String?,
    method: String?,
    headers: Map<String, String>?,
    isForMainFrame: Boolean,
    allowInitialDataDocument: Boolean = false,
  ): MailHtmlFirewallDecision {
    val url = rawUrl?.trim().orEmpty()
    if (url.isEmpty()) {
      return MailHtmlFirewallDecision(false, "empty_url")
    }
    val lower = url.lowercase()
    if (isForMainFrame && lower == "about:blank") {
      return MailHtmlFirewallDecision(true, "about_blank_main_frame")
    }
    if (isForMainFrame && allowInitialDataDocument && lower.startsWith("data:text/html")) {
      return MailHtmlFirewallDecision(true, "initial_data_html_document")
    }
    if (lower.startsWith("data:")) {
      return if (!isForMainFrame && RASTER_DATA_URL_REGEX.matches(url)) {
        MailHtmlFirewallDecision(true, "inline_raster_data_url")
      } else {
        MailHtmlFirewallDecision(false, "disallowed_data_url")
      }
    }
    if (isForMainFrame) {
      return MailHtmlFirewallDecision(false, "main_frame_navigation_blocked")
    }
    val upperMethod = (method ?: "GET").uppercase()
    if (upperMethod != "GET") {
      return MailHtmlFirewallDecision(false, "non_get_method_blocked")
    }

    val uri = try {
      URI(url)
    } catch (_: Exception) {
      return MailHtmlFirewallDecision(false, "invalid_url")
    }
    val scheme = uri.scheme?.lowercase().orEmpty()
    if (scheme != "http" && scheme != "https") {
      return MailHtmlFirewallDecision(false, "disallowed_scheme:$scheme")
    }

    if (!isImageSubresourceRequest(headers)) {
      return MailHtmlFirewallDecision(false, "non_image_subresource_blocked")
    }

    return when (mode) {
      MailHtmlFirewallMode.BLOCKED ->
        MailHtmlFirewallDecision(false, "remote_images_blocked")

      MailHtmlFirewallMode.PROXY -> {
        val expectedOrigin = allowedProxyOrigin?.trim()?.trimEnd('/')
        val expectedPath = allowedProxyPath ?: REMOTE_IMAGE_PROXY_PATH
        val actualOrigin = buildOrigin(uri)
        val hasQuery = !uri.rawQuery.isNullOrEmpty()
        if (
          !expectedOrigin.isNullOrEmpty() &&
          actualOrigin.equals(expectedOrigin, ignoreCase = true) &&
          uri.rawPath == expectedPath &&
          hasQuery
        ) {
          MailHtmlFirewallDecision(true, "proxy_image_allowed")
        } else {
          MailHtmlFirewallDecision(false, "proxy_url_mismatch")
        }
      }

      MailHtmlFirewallMode.DIRECT -> {
        if (allowDirectImages) {
          MailHtmlFirewallDecision(true, "direct_image_allowed")
        } else {
          MailHtmlFirewallDecision(false, "direct_images_disabled")
        }
      }
    }
  }

  private fun isImageSubresourceRequest(headers: Map<String, String>?): Boolean {
    if (headers.isNullOrEmpty()) {
      // Conservative default: if Chromium omits headers completely, deny unless it's clearly an image.
      return false
    }
    val normalized = HashMap<String, String>(headers.size)
    for ((k, v) in headers) {
      normalized[k.lowercase()] = v
    }

    // Modern Android WebView (Chromium 80+) sends Sec-Fetch-Dest on every subresource.
    val secFetchDest = normalized["sec-fetch-dest"]?.trim()?.lowercase()
    if (!secFetchDest.isNullOrEmpty()) {
      return secFetchDest == "image"
    }

    // Fallback for older WebViews: inspect Accept header strictly.
    val accept = normalized["accept"]?.lowercase().orEmpty()
    if (accept.contains("text/css") || accept.contains("text/html") || accept.contains("application/javascript")) {
      return false
    }
    return accept.contains("image/")
  }

  private fun buildOrigin(uri: URI): String {
    val scheme = uri.scheme?.lowercase().orEmpty()
    val host = uri.host?.lowercase().orEmpty()
    val port = uri.port
    val isDefaultPort = (scheme == "http" && port == 80) || (scheme == "https" && port == 443) || port == -1
    return if (isDefaultPort) "$scheme://$host" else "$scheme://$host:$port"
  }

  companion object {
    val DEFAULT_ALLOWED_LINK_SCHEMES = listOf("https", "http", "mailto", "tel")
    const val REMOTE_IMAGE_PROXY_PATH = "/api/v1/mail/remote-image"

    private val RASTER_DATA_URL_REGEX = Regex(
      "^data:image/(png|jpeg|jpg|gif|webp|avif|bmp)(;[a-z0-9=._-]+)*;base64,[A-Za-z0-9+/=\\s]*$",
      RegexOption.IGNORE_CASE
    )
  }
}

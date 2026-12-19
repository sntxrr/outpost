package com.tumbleweedlabs.outpost.mailhtml

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MailHtmlSecurityPolicyTest {
  @Test
  fun evaluatesLinkSchemesAgainstStrictAllowlist() {
    val policy = MailHtmlSecurityPolicy()

    assertTrue(policy.evaluateLink("https://outpost.example/path?q=1").allowed)
    assertTrue(policy.evaluateLink("http://example.com").allowed)
    assertTrue(policy.evaluateLink("mailto:alice@example.com").allowed)
    assertTrue(policy.evaluateLink("tel:+15550100").allowed)

    val disallowed = listOf(
      "",
      "#anchor",
      "javascript:alert(1)",
      "file:///etc/passwd",
      "data:text/html,<script>alert(1)</script>",
      "https://user:pass@example.com/x",
      "mailto:",
      "tel:",
      "intent://scan/#Intent;end",
    )
    for (url in disallowed) {
      assertFalse("Expected $url to be blocked", policy.evaluateLink(url).allowed)
    }
  }

  @Test
  fun enforcesBlockedProxyAndDirectNetworkFirewallRules() {
    val imgHeaders = mapOf("Sec-Fetch-Dest" to "image", "Accept" to "image/webp,image/*,*/*;q=0.8")
    val scriptHeaders = mapOf("Sec-Fetch-Dest" to "script", "Accept" to "*/*")
    val cssHeaders = mapOf("Sec-Fetch-Dest" to "style", "Accept" to "text/css,*/*;q=0.1")

    val blocked = MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED)
    assertFalse(
      blocked.evaluateNetworkRequest(
        "https://mail.outpost.test/api/v1/mail/remote-image?u=1",
        "GET",
        imgHeaders,
        false,
      ).allowed,
    )

    val proxy = MailHtmlSecurityPolicy(
      mode = MailHtmlFirewallMode.PROXY,
      allowedProxyOrigin = "https://mail.outpost.test",
      allowedProxyPath = "/api/v1/mail/remote-image",
      allowedProxyPrefix = "https://mail.outpost.test/api/v1/mail/remote-image?",
    )
    assertTrue(
      proxy.evaluateNetworkRequest(
        "https://mail.outpost.test/api/v1/mail/remote-image?u=1&sig=abc",
        "GET",
        imgHeaders,
        false,
      ).allowed,
    )
    assertFalse(
      proxy.evaluateNetworkRequest(
        "https://mail.outpost.test/api/v1/mail/remote-image?u=1&sig=abc",
        "POST",
        imgHeaders,
        false,
      ).allowed,
    )
    assertFalse(
      proxy.evaluateNetworkRequest(
        "https://mail.outpost.test/api/v1/mail/messages/msg_1",
        "GET",
        imgHeaders,
        false,
      ).allowed,
    )
    assertFalse(
      proxy.evaluateNetworkRequest(
        "https://mail.outpost.test/api/v1/mail/remote-image?u=1&sig=abc",
        "GET",
        cssHeaders,
        false,
      ).allowed,
    )

    val direct = MailHtmlSecurityPolicy(
      mode = MailHtmlFirewallMode.DIRECT,
      allowDirectImages = true,
    )
    assertTrue(
      direct.evaluateNetworkRequest("https://cdn.example.com/a.png", "GET", imgHeaders, false).allowed,
    )
    assertFalse(
      direct.evaluateNetworkRequest("https://cdn.example.com/a.js", "GET", scriptHeaders, false).allowed,
    )
    assertFalse(
      direct.evaluateNetworkRequest("https://cdn.example.com/a.css", "GET", cssHeaders, false).allowed,
    )
    assertEquals(
      "about_blank_main_frame",
      blocked.evaluateNetworkRequest("about:blank", "GET", emptyMap(), true).reason,
    )
  }
}

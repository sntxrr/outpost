package com.tumbleweedlabs.outpost.mailhtml

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class MailHtmlWebViewModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("MailHtmlWebView")

    View(MailHtmlExpoView::class) {
      Events(
        "onContentSizeChange",
        "onZoomChange",
        "onLinkPress",
        "onLoadError",
      )

      Prop("documentId") { view: MailHtmlExpoView, value: String ->
        view.setDocumentId(value)
      }

      Prop("html") { view: MailHtmlExpoView, value: String ->
        view.setHtml(value)
      }

      Prop("policyMode") { view: MailHtmlExpoView, value: String ->
        view.setPolicyMode(value)
      }

      Prop("allowedLinkSchemes") { view: MailHtmlExpoView, value: List<String> ->
        view.setAllowedLinkSchemes(value)
      }

      Prop("allowedProxyOrigin") { view: MailHtmlExpoView, value: String? ->
        view.setAllowedProxyOrigin(value)
      }

      Prop("allowedProxyPath") { view: MailHtmlExpoView, value: String? ->
        view.setAllowedProxyPath(value)
      }

      Prop("allowedProxyPrefix") { view: MailHtmlExpoView, value: String? ->
        view.setAllowedProxyPrefix(value)
      }

      Prop("allowDirectImages") { view: MailHtmlExpoView, value: Boolean ->
        view.setAllowDirectImages(value)
      }

      // Consumed on iOS by WKContentRuleList; accepted as a no-op on Android so JS props stay uniform.
      Prop("iosContentRuleListJson") { _: MailHtmlExpoView, _: String ->
      }

      Prop("scrollable") { view: MailHtmlExpoView, value: Boolean ->
        view.setScrollable(value)
      }

      Prop("resetZoomToken") { view: MailHtmlExpoView, value: Int ->
        view.setResetZoomToken(value)
      }
    }
  }
}

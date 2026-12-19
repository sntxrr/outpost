import ExpoModulesCore

public final class MailHtmlWebViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("MailHtmlWebView")

    View(MailHtmlExpoView.self) {
      Events(
        "onContentSizeChange",
        "onZoomChange",
        "onLinkPress",
        "onLoadError"
      )

      Prop("documentId") { (view: MailHtmlExpoView, value: String) in
        view.setDocumentId(value)
      }

      Prop("html") { (view: MailHtmlExpoView, value: String) in
        view.setHtml(value)
      }

      Prop("policyMode") { (view: MailHtmlExpoView, value: String) in
        view.setPolicyMode(value)
      }

      Prop("allowedLinkSchemes") { (view: MailHtmlExpoView, value: [String]) in
        view.setAllowedLinkSchemes(value)
      }

      Prop("allowedProxyOrigin") { (view: MailHtmlExpoView, value: String?) in
        view.setAllowedProxyOrigin(value)
      }

      Prop("allowedProxyPath") { (view: MailHtmlExpoView, value: String?) in
        view.setAllowedProxyPath(value)
      }

      Prop("allowedProxyPrefix") { (view: MailHtmlExpoView, value: String?) in
        view.setAllowedProxyPrefix(value)
      }

      Prop("allowDirectImages") { (view: MailHtmlExpoView, value: Bool) in
        view.setAllowDirectImages(value)
      }

      Prop("iosContentRuleListJson") { (view: MailHtmlExpoView, value: String) in
        view.setIosContentRuleListJson(value)
      }

      Prop("scrollable") { (view: MailHtmlExpoView, value: Bool) in
        view.setScrollable(value)
      }

      Prop("resetZoomToken") { (view: MailHtmlExpoView, value: Int) in
        view.setResetZoomToken(value)
      }
    }
  }
}

import ExpoModulesCore
import UIKit

public final class MailHtmlExpoView: ExpoView, MailHtmlWebViewCoreDelegate {
  public let coreView: MailHtmlWebViewCore

  public let onContentSizeChange = EventDispatcher()
  public let onZoomChange = EventDispatcher()
  public let onLinkPress = EventDispatcher()
  public let onLoadError = EventDispatcher()

  private var documentId: String = ""
  private var html: String = ""
  private var policyMode: MailHtmlFirewallMode = .blocked
  private var allowedLinkSchemes: [String] = MailHtmlSecurityPolicy.defaultAllowedLinkSchemes
  private var allowedProxyOrigin: String?
  private var allowedProxyPath: String?
  private var allowedProxyPrefix: String?
  private var allowDirectImages: Bool = false
  private var iosContentRuleListJson: String = MailHtmlSecurityPolicy.defaultBlockedRuleListJson
  private var lastResetZoomToken: Int = 0
  private var loadScheduled: Bool = false

  public required init(appContext: AppContext? = nil) {
    self.coreView = MailHtmlWebViewCore(frame: .zero)
    super.init(appContext: appContext)
    coreView.delegate = self
    coreView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    coreView.frame = bounds
    addSubview(coreView)
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    coreView.frame = bounds
  }

  public func setDocumentId(_ value: String) {
    documentId = value
    scheduleLoad()
  }

  public func setHtml(_ value: String) {
    html = value
    scheduleLoad()
  }

  public func setPolicyMode(_ rawMode: String) {
    policyMode = MailHtmlFirewallMode(rawValue: rawMode) ?? .blocked
    scheduleLoad()
  }

  public func setAllowedLinkSchemes(_ schemes: [String]) {
    allowedLinkSchemes = schemes
    scheduleLoad()
  }

  public func setAllowedProxyOrigin(_ value: String?) {
    allowedProxyOrigin = value
    scheduleLoad()
  }

  public func setAllowedProxyPath(_ value: String?) {
    allowedProxyPath = value
    scheduleLoad()
  }

  public func setAllowedProxyPrefix(_ value: String?) {
    allowedProxyPrefix = value
    scheduleLoad()
  }

  public func setAllowDirectImages(_ value: Bool) {
    allowDirectImages = value
    scheduleLoad()
  }

  public func setIosContentRuleListJson(_ value: String) {
    iosContentRuleListJson = value
    scheduleLoad()
  }

  public func setScrollable(_ scrollable: Bool) {
    coreView.setScrollableMode(scrollable)
  }

  public func setResetZoomToken(_ token: Int) {
    if token != lastResetZoomToken {
      lastResetZoomToken = token
      coreView.resetZoom()
    }
  }

  private func scheduleLoad() {
    guard !loadScheduled else { return }
    loadScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { return }
      self.loadScheduled = false
      guard !self.html.isEmpty else { return }
      let policy = MailHtmlSecurityPolicy(
        mode: self.policyMode,
        allowedLinkSchemes: self.allowedLinkSchemes,
        allowedProxyOrigin: self.allowedProxyOrigin,
        allowedProxyPath: self.allowedProxyPath,
        allowedProxyPrefix: self.allowedProxyPrefix,
        allowDirectImages: self.allowDirectImages,
        iosContentRuleListJson: self.iosContentRuleListJson
      )
      self.coreView.loadDocument(
        documentId: self.documentId,
        html: self.html,
        policy: policy
      )
    }
  }

  // MARK: - MailHtmlWebViewCoreDelegate

  public func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didMeasureContentSize measurement: MailHtmlContentSizeMeasurement
  ) {
    onContentSizeChange([
      "width": measurement.width,
      "height": measurement.height,
      "naturalWidth": measurement.naturalWidth,
      "naturalHeight": measurement.naturalHeight,
      "baseScale": measurement.baseScale,
      "isPotentiallyClipped": measurement.isPotentiallyClipped,
      "clippedReason": measurement.clippedReason as Any,
    ])
  }

  public func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didChangeZoomScale zoomScale: Double,
    isZoomed: Bool
  ) {
    onZoomChange([
      "zoomScale": zoomScale,
      "isZoomed": isZoomed,
    ])
  }

  public func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didInterceptAllowedLink url: String,
    scheme: String
  ) {
    onLinkPress([
      "url": url,
      "scheme": scheme,
    ])
  }

  public func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didFailWithError message: String
  ) {
    onLoadError([
      "message": message,
    ])
  }
}

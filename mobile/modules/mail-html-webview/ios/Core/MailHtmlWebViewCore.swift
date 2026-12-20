import Foundation
import UIKit
import WebKit

public struct MailHtmlContentSizeMeasurement: Equatable {
  public let width: Double
  public let height: Double
  public let naturalWidth: Double
  public let naturalHeight: Double
  public let baseScale: Double
  public let isPotentiallyClipped: Bool
  public let clippedReason: String?

  public init(
    width: Double,
    height: Double,
    naturalWidth: Double,
    naturalHeight: Double,
    baseScale: Double,
    isPotentiallyClipped: Bool,
    clippedReason: String? = nil
  ) {
    self.width = width
    self.height = height
    self.naturalWidth = naturalWidth
    self.naturalHeight = naturalHeight
    self.baseScale = baseScale
    self.isPotentiallyClipped = isPotentiallyClipped
    self.clippedReason = clippedReason
  }
}

public protocol MailHtmlWebViewCoreDelegate: AnyObject {
  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didMeasureContentSize measurement: MailHtmlContentSizeMeasurement
  )
  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didChangeZoomScale zoomScale: Double,
    isZoomed: Bool
  )
  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didInterceptAllowedLink url: String,
    scheme: String
  )
  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didFailWithError message: String
  )
}

private final class WeakScriptMessageProxy: NSObject, WKScriptMessageHandler {
  weak var target: MailHtmlWebViewCore?

  init(target: MailHtmlWebViewCore) {
    self.target = target
  }

  func userContentController(
    _ userContentController: WKUserContentController,
    didReceive message: WKScriptMessage
  ) {
    target?.handleClientWorldMessage(message)
  }
}

/// Core UIKit + WebKit view implementing ADR-0034 for iOS:
/// - `allowsContentJavaScript = false` (engine JS strictly disabled)
/// - `WKWebsiteDataStore.nonPersistent()` (zero persistent cookies/storage)
/// - `loadHTMLString(html, baseURL: nil)` (opaque origin, no file access)
/// - `WKContentRuleList` network firewall compiled from TypeScript policy JSON
/// - `WKContentWorld.defaultClient` measurement & scale-to-fit + `scrollView.contentSize` KVO
/// - Native in-pane pinch-to-zoom without nested vertical scrollbars
/// - `decidePolicyFor` + `createWebViewWith` link interception
public final class MailHtmlWebViewCore: UIView, WKNavigationDelegate, WKUIDelegate, UIScrollViewDelegate, UIGestureRecognizerDelegate {
  public static let minHeight: Double = 64.0
  public static let maxFrameHeight: Double = 65536.0
  public static let zoomResetThreshold: Double = 1.02

  private static let measureMessageName = "outpostMailMeasure"
  private static var compiledRuleListCache: [String: WKContentRuleList] = [:]

  public weak var delegate: MailHtmlWebViewCoreDelegate?

  public let webView: WKWebView
  public private(set) var policy: MailHtmlSecurityPolicy = MailHtmlSecurityPolicy()
  public private(set) var lastMeasurement: MailHtmlContentSizeMeasurement?
  public private(set) var currentUserZoom: Double = 1.0
  public private(set) var currentPanX: Double = 0.0
  public private(set) var isScrollableMode: Bool = false

  private var loadedDocumentKey: String?
  private var pendingHtml: String = ""
  private var hasFinishedInitialLoad: Bool = false
  private var loadGeneration: Int = 0
  private var lastMeasuredWidth: CGFloat = 0
  private var contentSizeObservation: NSKeyValueObservation?

  private var pinchGesture: UIPinchGestureRecognizer?
  private var panGesture: UIPanGestureRecognizer?
  private var pinchStartZoom: Double = 1.0
  private var pinchStartPanX: Double = 0.0
  private var panStartX: Double = 0.0
  private var naturalWidth: Double = 0
  private var naturalHeight: Double = 0
  private var baseScale: Double = 1.0

  public override init(frame: CGRect) {
    let config = WKWebViewConfiguration()
    config.websiteDataStore = WKWebsiteDataStore.nonPersistent()
    config.defaultWebpagePreferences.allowsContentJavaScript = false
    config.allowsInlineMediaPlayback = false
    config.suppressesIncrementalRendering = false

    let controller = WKUserContentController()
    config.userContentController = controller

    let createdWebView = WKWebView(frame: frame, configuration: config)
    self.webView = createdWebView
    super.init(frame: frame)

    // Fixed light email canvas in Dark mode (ADR-0034).
    overrideUserInterfaceStyle = .light
    backgroundColor = .white
    clipsToBounds = true

    let proxy = WeakScriptMessageProxy(target: self)
    controller.add(proxy, contentWorld: .defaultClient, name: Self.measureMessageName)

    webView.overrideUserInterfaceStyle = .light
    webView.backgroundColor = .white
    webView.isOpaque = true
    webView.navigationDelegate = self
    webView.uiDelegate = self
    webView.scrollView.delegate = self
    webView.scrollView.backgroundColor = .white
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    webView.scrollView.showsVerticalScrollIndicator = false
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.scrollView.bounces = false
    webView.scrollView.bouncesZoom = false
    webView.scrollView.isScrollEnabled = false
    webView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    webView.frame = bounds
    addSubview(webView)

    let pinch = UIPinchGestureRecognizer(target: self, action: #selector(handlePinch(_:)))
    pinch.delegate = self
    addGestureRecognizer(pinch)
    self.pinchGesture = pinch

    let pan = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
    pan.delegate = self
    pan.isEnabled = false
    addGestureRecognizer(pan)
    self.panGesture = pan

    contentSizeObservation = webView.scrollView.observe(\.contentSize, options: [.new, .old]) { [weak self] _, change in
      guard let self = self, self.hasFinishedInitialLoad else { return }
      guard let oldSize = change.oldValue, let newSize = change.newValue else { return }
      if abs(newSize.height - oldSize.height) > 1.0 || abs(newSize.width - oldSize.width) > 1.0 {
        self.triggerClientWorldMeasurement()
      }
    }
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) {
    fatalError("init(coder:) is not supported")
  }

  deinit {
    contentSizeObservation?.invalidate()
    webView.configuration.userContentController.removeScriptMessageHandler(
      forName: Self.measureMessageName,
      contentWorld: .defaultClient
    )
    webView.navigationDelegate = nil
    webView.uiDelegate = nil
    webView.scrollView.delegate = nil
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    webView.frame = bounds
    let currentWidth = floor(bounds.width)
    if currentWidth > 0 && abs(currentWidth - lastMeasuredWidth) > 0.5 {
      lastMeasuredWidth = currentWidth
      if hasFinishedInitialLoad {
        triggerClientWorldMeasurement()
      }
    }
  }

  public func setScrollableMode(_ scrollable: Bool) {
    guard isScrollableMode != scrollable else { return }
    isScrollableMode = scrollable
    webView.scrollView.isScrollEnabled = scrollable
    webView.scrollView.showsVerticalScrollIndicator = scrollable
    webView.scrollView.showsHorizontalScrollIndicator = scrollable
    webView.scrollView.bounces = scrollable
    pinchGesture?.isEnabled = !scrollable
    panGesture?.isEnabled = !scrollable && currentUserZoom > Self.zoomResetThreshold
    if hasFinishedInitialLoad {
      triggerClientWorldMeasurement()
    }
  }

  /// Loads prepared HTML under the provided security policy.
  /// Compiles & installs the `WKContentRuleList` firewall BEFORE calling `loadHTMLString(html, baseURL: nil)`.
  public func loadDocument(
    documentId: String,
    html: String,
    policy: MailHtmlSecurityPolicy,
    forceReload: Bool = false
  ) {
    let key = "\(documentId)|\(policy.ruleListIdentifier)|\(html.count)"
    if !forceReload && key == loadedDocumentKey {
      return
    }
    loadedDocumentKey = key
    self.policy = policy
    self.pendingHtml = Self.ensureViewportMeta(html)
    self.hasFinishedInitialLoad = false
    self.lastMeasurement = nil
    self.currentUserZoom = 1.0
    self.currentPanX = 0.0
    self.panGesture?.isEnabled = false
    self.loadGeneration += 1
    let generation = self.loadGeneration

    let ruleId = policy.ruleListIdentifier
    let ruleJson = policy.iosContentRuleListJson

    if let cached = Self.compiledRuleListCache[ruleId] {
      applyRuleListAndLoad(cached, html: self.pendingHtml, generation: generation)
      return
    }

    WKContentRuleListStore.default().compileContentRuleList(
      forIdentifier: ruleId,
      encodedContentRuleList: ruleJson
    ) { [weak self] ruleList, error in
      DispatchQueue.main.async {
        guard let self = self, self.loadGeneration == generation else { return }
        guard let ruleList = ruleList else {
          self.delegate?.mailHtmlWebView(
            self,
            didFailWithError: "Failed to compile WKContentRuleList: \(error?.localizedDescription ?? "unknown")"
          )
          return
        }
        Self.compiledRuleListCache[ruleId] = ruleList
        self.applyRuleListAndLoad(ruleList, html: self.pendingHtml, generation: generation)
      }
    }
  }

  private static func ensureViewportMeta(_ html: String) -> String {
    let lower = html.lowercased()
    if lower.contains("name=\"viewport\"") || lower.contains("name='viewport'") {
      return html
    }
    // Lock WKWebView's internal scrollView zoom to 1.0 so wide newsletter tables
    // do not get auto-shrunk by WebKit on top of our explicit CSS
    // `transform: scale(baseScale * userZoom)` fit (preventing double-scaling).
    let tag = "<meta name=\"viewport\" content=\"width=device-width, initial-scale=1.0, minimum-scale=1.0, maximum-scale=1.0, user-scalable=no\"/>"
    if let range = html.range(of: "<head>", options: .caseInsensitive) {
      var copy = html
      copy.insert(contentsOf: tag, at: range.upperBound)
      return copy
    }
    return tag + html
  }

  private func applyRuleListAndLoad(
    _ ruleList: WKContentRuleList,
    html: String,
    generation: Int
  ) {
    guard loadGeneration == generation else { return }
    let ucc = webView.configuration.userContentController
    ucc.removeAllContentRuleLists()
    ucc.add(ruleList)
    webView.configuration.defaultWebpagePreferences.allowsContentJavaScript = false
    webView.loadHTMLString(html, baseURL: nil)
  }

  public func resetZoom() {
    currentUserZoom = 1.0
    currentPanX = 0.0
    panGesture?.isEnabled = false
    if isScrollableMode {
      webView.scrollView.setZoomScale(webView.scrollView.minimumZoomScale, animated: true)
    } else if hasFinishedInitialLoad {
      applyInlineTransformAndNotify()
    }
    delegate?.mailHtmlWebView(self, didChangeZoomScale: 1.0, isZoomed: false)
  }

  // MARK: - WKNavigationDelegate

  public func webView(
    _ webView: WKWebView,
    decidePolicyFor navigationAction: WKNavigationAction,
    preferences: WKWebpagePreferences,
    decisionHandler: @escaping (WKNavigationActionPolicy, WKWebpagePreferences) -> Void
  ) {
    // Defense in depth: content JavaScript is NEVER enabled on any navigation.
    preferences.allowsContentJavaScript = false

    let url = navigationAction.request.url
    let urlString = url?.absoluteString.lowercased() ?? ""

    // Allow only the initial opaque `about:blank` document load from `loadHTMLString(html, baseURL: nil)`.
    if navigationAction.navigationType == .other &&
       navigationAction.targetFrame?.isMainFrame == true &&
       (url == nil || urlString == "about:blank") {
      decisionHandler(.allow, preferences)
      return
    }

    // Never navigate inside the WebView; intercept links against TS allowlist.
    if navigationAction.navigationType == .linkActivated || navigationAction.targetFrame?.isMainFrame == true {
      let decision = policy.evaluateLink(url)
      if decision.allowed {
        delegate?.mailHtmlWebView(
          self,
          didInterceptAllowedLink: decision.url,
          scheme: decision.scheme
        )
      }
    }
    decisionHandler(.cancel, preferences)
  }

  public func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
    hasFinishedInitialLoad = true
    installClientWorldObserversAndMeasure()
  }

  public func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
    delegate?.mailHtmlWebView(self, didFailWithError: error.localizedDescription)
  }

  public func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
    // Ignore cancelled link navigations.
    let nsError = error as NSError
    if nsError.domain == WKError.errorDomain && nsError.code == WKError.webContentProcessTerminated.rawValue {
      delegate?.mailHtmlWebView(self, didFailWithError: error.localizedDescription)
    }
  }

  // MARK: - WKUIDelegate (`target="_blank"` interception)

  public func webView(
    _ webView: WKWebView,
    createWebViewWith configuration: WKWebViewConfiguration,
    for navigationAction: WKNavigationAction,
    windowFeatures: WKWindowFeatures
  ) -> WKWebView? {
    let decision = policy.evaluateLink(navigationAction.request.url)
    if decision.allowed {
      delegate?.mailHtmlWebView(
        self,
        didInterceptAllowedLink: decision.url,
        scheme: decision.scheme
      )
    }
    return nil
  }

  // MARK: - WKContentWorld.defaultClient Measurement & Scale-to-Fit

  private func containerWidthPoints() -> Double {
    let w = Double(floor(bounds.width))
    return w > 0 ? w : 393.0
  }

  private func installClientWorldObserversAndMeasure() {
    let containerWidth = containerWidthPoints()
    let scrollableFlag = isScrollableMode ? "true" : "false"
    let js = """
    (function() {
      var docEl = document.documentElement;
      var body = document.body;
      if (!docEl || !body) {
        return { ok: false, reason: 'no-document' };
      }

      if (!window.__outpostMailMeasureInstalled) {
        window.__outpostMailMeasureInstalled = true;
        window.__outpostMailContainerWidth = \(containerWidth);
        window.__outpostMailScrollable = \(scrollableFlag);
        window.__outpostMailUserZoom = 1;
        window.__outpostMailPanX = 0;

        var pendingRaf = 0;
        window.__outpostMailSchedule = function() {
          if (pendingRaf) return;
          pendingRaf = requestAnimationFrame(function() {
            pendingRaf = 0;
            var res = window.__outpostMailMeasure(
              window.__outpostMailContainerWidth,
              window.__outpostMailScrollable,
              window.__outpostMailUserZoom,
              window.__outpostMailPanX
            );
            if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.\(Self.measureMessageName)) {
              window.webkit.messageHandlers.\(Self.measureMessageName).postMessage(res);
            }
          });
        };

        if (typeof ResizeObserver !== 'undefined') {
          var ro = new ResizeObserver(function() {
            if (!window.__outpostMailMeasuring) {
              window.__outpostMailSchedule();
            }
          });
          ro.observe(docEl);
          ro.observe(body);
        }

        document.addEventListener('load', function() { window.__outpostMailSchedule(); }, true);
        document.addEventListener('error', function() { window.__outpostMailSchedule(); }, true);
        if (document.fonts && document.fonts.ready) {
          document.fonts.ready.then(function() { window.__outpostMailSchedule(); });
        }
      }

      window.__outpostMailMeasure = function(cw, scrollable, userZoom, panX) {
        window.__outpostMailContainerWidth = cw;
        window.__outpostMailScrollable = scrollable;
        window.__outpostMailUserZoom = userZoom;
        window.__outpostMailPanX = panX;

        window.__outpostMailMeasuring = true;
        try {
          docEl.style.setProperty('color-scheme', 'light', 'important');
          if (!scrollable) {
            docEl.style.setProperty('overflow', 'hidden', 'important');
          } else {
            docEl.style.removeProperty('overflow');
          }
          docEl.style.setProperty('height', 'auto', 'important');
          docEl.style.setProperty('min-height', '0', 'important');
          body.style.setProperty('height', 'auto', 'important');
          body.style.setProperty('min-height', '0', 'important');

          // Reset transform to probe natural unscaled dimensions.
          docEl.style.setProperty('transform', 'none', 'important');
          docEl.style.setProperty('transform-origin', '0 0', 'important');
          docEl.style.setProperty('width', cw + 'px', 'important');

          var initialWidth = Math.ceil(Math.max(
            docEl.scrollWidth,
            body.scrollWidth,
            body.getBoundingClientRect().right
          ));
          var targetWidth = initialWidth > cw + 1 ? initialWidth : cw;
          if (targetWidth > cw) {
            docEl.style.setProperty('width', targetWidth + 'px', 'important');
            var widened = Math.ceil(Math.max(
              docEl.scrollWidth,
              body.scrollWidth,
              body.getBoundingClientRect().right
            ));
            if (widened > targetWidth) {
              targetWidth = widened;
              docEl.style.setProperty('width', targetWidth + 'px', 'important');
            }
          }

          var style = window.getComputedStyle(body);
          var marginBottom = parseFloat(style ? style.marginBottom : '0') || 0;
          var bodyRect = body.getBoundingClientRect();
          var maxChildBottom = bodyRect.bottom + marginBottom;
          if (body.lastElementChild) {
            maxChildBottom = Math.max(maxChildBottom, body.lastElementChild.getBoundingClientRect().bottom + marginBottom);
          }
          // Avoid `docEl.scrollHeight` which WebKit floors at `window.innerHeight`,
          // preventing shrinking when switching from a tall email to a shorter one.
          var naturalHeight = Math.ceil(Math.max(
            body.scrollHeight,
            body.offsetHeight,
            maxChildBottom
          ));

          var hasContent = ((body.textContent || '').trim().length > 0) ||
            (body.querySelector('img,table,hr,pre,blockquote,canvas,video,audio') !== null);

          var baseScale = targetWidth > cw + 1 ? (cw / targetWidth) : 1.0;
          var effectiveScale = baseScale * userZoom;
          // iOS WKWebView automatically zooms its layout viewport to `cw / window.innerWidth`
          // when wide tables expand `window.innerWidth` beyond `cw`. Divide out WebKit's
          // built-in scale so CSS `transform: scale(...)` never double-scales wide newsletters.
          var webkitScale = (window.innerWidth && window.innerWidth > cw + 1) ? (cw / window.innerWidth) : 1.0;
          var cssScale = effectiveScale / webkitScale;

          var clipped = false;
          var clippedReason = null;
          if (!Number.isFinite(naturalHeight) || (naturalHeight <= 1 && hasContent)) {
            clipped = true;
            clippedReason = 'invalid-height';
          } else if (naturalHeight > \(Self.maxFrameHeight)) {
            clipped = true;
            clippedReason = 'max-height';
          }

          var clampedNaturalHeight = Math.min(\(Self.maxFrameHeight), Math.max(\(Self.minHeight), naturalHeight || \(Self.minHeight)));
          var scaledHeight = Math.max(\(Self.minHeight), Math.ceil(clampedNaturalHeight * effectiveScale));

          if (!scrollable) {
            if (Math.abs(cssScale - 1.0) > 0.001 || userZoom > 1.001 || panX !== 0) {
              docEl.style.setProperty(
                'transform',
                'translate3d(' + panX + 'px, 0, 0) scale(' + cssScale + ')',
                'important'
              );
            } else {
              docEl.style.setProperty('transform', 'none', 'important');
            }
          }

          return {
            ok: true,
            width: cw,
            height: scaledHeight,
            naturalWidth: targetWidth,
            naturalHeight: naturalHeight,
            baseScale: baseScale,
            isPotentiallyClipped: clipped,
            clippedReason: clippedReason
          };
        } finally {
          window.__outpostMailMeasuring = false;
        }
      };

      return window.__outpostMailMeasure(\(containerWidth), \(scrollableFlag), \(currentUserZoom), \(currentPanX));
    })();
    """

    webView.evaluateJavaScript(js, in: nil, in: .defaultClient) { [weak self] result in
      guard let self = self else { return }
      switch result {
      case .success(let value):
        self.processMeasurementPayload(value)
      case .failure(let error):
        self.delegate?.mailHtmlWebView(self, didFailWithError: error.localizedDescription)
      }
    }
  }

  public func triggerClientWorldMeasurement() {
    let cw = containerWidthPoints()
    let scrollableFlag = isScrollableMode ? "true" : "false"
    let js = """
    (function() {
      if (typeof window.__outpostMailMeasure === 'function') {
        return window.__outpostMailMeasure(\(cw), \(scrollableFlag), \(currentUserZoom), \(currentPanX));
      }
      return null;
    })();
    """
    webView.evaluateJavaScript(js, in: nil, in: .defaultClient) { [weak self] result in
      guard let self = self else { return }
      if case .success(let value) = result, let dict = value as? [String: Any] {
        self.processMeasurementPayload(dict)
      }
    }
  }

  fileprivate func handleClientWorldMessage(_ message: WKScriptMessage) {
    guard message.name == Self.measureMessageName else { return }
    processMeasurementPayload(message.body)
  }

  private func processMeasurementPayload(_ raw: Any) {
    guard let dict = raw as? [String: Any] else { return }
    if let ok = dict["ok"] as? Bool, !ok {
      let reason = dict["reason"] as? String ?? "measurement-failed"
      let fallback = MailHtmlContentSizeMeasurement(
        width: containerWidthPoints(),
        height: Self.minHeight,
        naturalWidth: containerWidthPoints(),
        naturalHeight: Self.minHeight,
        baseScale: 1.0,
        isPotentiallyClipped: true,
        clippedReason: reason
      )
      lastMeasurement = fallback
      delegate?.mailHtmlWebView(self, didMeasureContentSize: fallback)
      return
    }

    let width = (dict["width"] as? NSNumber)?.doubleValue ?? containerWidthPoints()
    let height = (dict["height"] as? NSNumber)?.doubleValue ?? Self.minHeight
    let natWidth = (dict["naturalWidth"] as? NSNumber)?.doubleValue ?? width
    let natHeight = (dict["naturalHeight"] as? NSNumber)?.doubleValue ?? height
    let scale = (dict["baseScale"] as? NSNumber)?.doubleValue ?? 1.0
    let clipped = (dict["isPotentiallyClipped"] as? Bool) ?? false
    let clippedReason = dict["clippedReason"] as? String

    self.naturalWidth = natWidth
    self.naturalHeight = natHeight
    self.baseScale = scale

    let measurement = MailHtmlContentSizeMeasurement(
      width: width,
      height: height,
      naturalWidth: natWidth,
      naturalHeight: natHeight,
      baseScale: scale,
      isPotentiallyClipped: clipped,
      clippedReason: clippedReason
    )

    if lastMeasurement != measurement {
      lastMeasurement = measurement
      delegate?.mailHtmlWebView(self, didMeasureContentSize: measurement)
    }
  }

  // MARK: - In-Pane Pinch-to-Zoom (Zero Nested Vertical Scrollbars)

  private func clampPanX(_ candidate: Double, effectiveScale: Double) -> Double {
    let stageWidth = containerWidthPoints()
    let scaledWidth = naturalWidth * effectiveScale
    guard scaledWidth > stageWidth + 0.5 else { return 0 }
    let minPanX = stageWidth - scaledWidth
    return min(0, max(minPanX, candidate))
  }

  private func maxUserZoom() -> Double {
    return max(4.0, ceil(2.0 / max(0.1, baseScale)))
  }

  private func applyInlineTransformAndNotify() {
    let effectiveScale = baseScale * currentUserZoom
    currentPanX = currentUserZoom > 1.0 ? clampPanX(currentPanX, effectiveScale: effectiveScale) : 0.0
    triggerClientWorldMeasurement()
  }

  @objc private func handlePinch(_ recognizer: UIPinchGestureRecognizer) {
    guard !isScrollableMode, hasFinishedInitialLoad else { return }
    switch recognizer.state {
    case .began:
      pinchStartZoom = currentUserZoom
      pinchStartPanX = currentPanX
    case .changed:
      let rawZoom = pinchStartZoom * Double(recognizer.scale)
      let clamped = rawZoom <= Self.zoomResetThreshold ? 1.0 : min(maxUserZoom(), max(1.0, rawZoom))
      currentUserZoom = clamped
      panGesture?.isEnabled = clamped > Self.zoomResetThreshold
      applyInlineTransformAndNotify()
      delegate?.mailHtmlWebView(
        self,
        didChangeZoomScale: clamped,
        isZoomed: clamped > Self.zoomResetThreshold
      )
    case .ended, .cancelled:
      let zoomed = currentUserZoom > Self.zoomResetThreshold
      if !zoomed {
        currentUserZoom = 1.0
        currentPanX = 0.0
      }
      panGesture?.isEnabled = zoomed
      applyInlineTransformAndNotify()
      delegate?.mailHtmlWebView(self, didChangeZoomScale: currentUserZoom, isZoomed: zoomed)
    default:
      break
    }
  }

  @objc private func handlePan(_ recognizer: UIPanGestureRecognizer) {
    guard !isScrollableMode, currentUserZoom > Self.zoomResetThreshold else { return }
    let translation = recognizer.translation(in: self)
    switch recognizer.state {
    case .began:
      panStartX = currentPanX
    case .changed:
      let effectiveScale = baseScale * currentUserZoom
      currentPanX = clampPanX(panStartX + Double(translation.x), effectiveScale: effectiveScale)
      triggerClientWorldMeasurement()
    default:
      break
    }
  }

  public func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
  ) -> Bool {
    // Allow parent vertical ScrollView to scroll smoothly alongside horizontal pan or single touches.
    if gestureRecognizer === panGesture {
      return true
    }
    return false
  }

  // MARK: - UIScrollViewDelegate (scrollable modal sheet mode)

  public func scrollViewDidZoom(_ scrollView: UIScrollView) {
    guard isScrollableMode else { return }
    let minScale = max(0.01, Double(scrollView.minimumZoomScale))
    let relativeZoom = Double(scrollView.zoomScale) / minScale
    delegate?.mailHtmlWebView(
      self,
      didChangeZoomScale: relativeZoom,
      isZoomed: relativeZoom > Self.zoomResetThreshold
    )
  }
}

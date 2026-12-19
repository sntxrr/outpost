import UIKit
import WebKit
import XCTest
@testable import MailHtmlWebViewCore

private final class RecordingDelegate: MailHtmlWebViewCoreDelegate {
  var measurements: [MailHtmlContentSizeMeasurement] = []
  var zoomChanges: [(Double, Bool)] = []
  var interceptedLinks: [(String, String)] = []
  var errors: [String] = []

  var onMeasurement: ((MailHtmlContentSizeMeasurement) -> Void)?
  var onLink: ((String, String) -> Void)?

  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didMeasureContentSize measurement: MailHtmlContentSizeMeasurement
  ) {
    // Mirror React Native MailHtmlReader: grow/shrink view frame to full measured height.
    view.frame.size.height = CGFloat(measurement.height)
    measurements.append(measurement)
    onMeasurement?(measurement)
  }

  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didChangeZoomScale zoomScale: Double,
    isZoomed: Bool
  ) {
    zoomChanges.append((zoomScale, isZoomed))
  }

  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didInterceptAllowedLink url: String,
    scheme: String
  ) {
    interceptedLinks.append((url, scheme))
    onLink?(url, scheme)
  }

  func mailHtmlWebView(
    _ view: MailHtmlWebViewCore,
    didFailWithError message: String
  ) {
    errors.append(message)
  }
}

/// Real-host iOS Simulator XCTest suite exercising `MailHtmlWebViewCore` with
/// actual WebKit `WKWebView`, `WKContentRuleList`, `WKWebsiteDataStore.nonPersistent()`,
/// `WKContentWorld.defaultClient`, and all 5 newsletter gate corpus cases.
@MainActor
final class MailHtmlWebViewSimulatorTests: XCTestCase {
  private var window: UIWindow!
  private var hostScrollView: UIScrollView!
  private var mailView: MailHtmlWebViewCore!
  private var delegate: RecordingDelegate!
  private var server: LocalHttpTestServer!

  private let phoneWidth: CGFloat = 393.0
  private let phoneHeight: CGFloat = 852.0

  override func setUp() async throws {
    try await super.setUp()
    server = LocalHttpTestServer()
    try server.start()

    window = UIWindow(frame: CGRect(x: 0, y: 0, width: phoneWidth, height: phoneHeight))
    let rootVC = UIViewController()
    window.rootViewController = rootVC
    window.makeKeyAndVisible()

    hostScrollView = UIScrollView(frame: window.bounds)
    rootVC.view.addSubview(hostScrollView)

    mailView = MailHtmlWebViewCore(frame: CGRect(x: 0, y: 0, width: phoneWidth, height: 64))
    delegate = RecordingDelegate()
    mailView.delegate = delegate
    hostScrollView.addSubview(mailView)
  }

  override func tearDown() async throws {
    mailView?.removeFromSuperview()
    hostScrollView?.removeFromSuperview()
    window?.isHidden = true
    window = nil
    server?.stop()
    server = nil
    try await super.tearDown()
  }

  private func waitForMeasurement(
    timeout: TimeInterval = 10.0,
    matching predicate: @escaping (MailHtmlContentSizeMeasurement) -> Bool
  ) async -> MailHtmlContentSizeMeasurement? {
    if let existing = delegate.measurements.last, predicate(existing) {
      return existing
    }
    let exp = expectation(description: "measurement matching predicate")
    var matched: MailHtmlContentSizeMeasurement?
    delegate.onMeasurement = { measurement in
      if matched == nil && predicate(measurement) {
        matched = measurement
        exp.fulfill()
      }
    }
    await fulfillment(of: [exp], timeout: timeout)
    delegate.onMeasurement = nil
    return matched
  }

  private func waitBrieflyForNetworkCheck(ms: UInt64 = 450) async {
    try? await Task.sleep(nanoseconds: ms * 1_000_000)
  }

  private func evaluateClientWorldJS(_ script: String) async throws -> Any {
    try await withCheckedThrowingContinuation { continuation in
      mailView.webView.evaluateJavaScript(script, in: nil, in: .defaultClient) { result in
        continuation.resume(with: result)
      }
    }
  }

  // MARK: - 1. Engine JS Disabled & Non-Persistent Storage

  func testJavaScriptDisabledAndNonPersistentStorage() async throws {
    XCTAssertFalse(
      mailView.webView.configuration.defaultWebpagePreferences.allowsContentJavaScript,
      "allowsContentJavaScript must be false"
    )
    XCTAssertFalse(
      mailView.webView.configuration.websiteDataStore.isPersistent,
      "websiteDataStore must be nonPersistent"
    )
    XCTAssertFalse(
      mailView.webView.scrollView.isScrollEnabled,
      "inline MailHtmlWebView must disable nested vertical scrolling"
    )

    let html = """
    <!DOCTYPE html>
    <html>
      <head>
        <meta charset="utf-8"/>
        <title>SAFE_TITLE</title>
        <script>
          document.title = 'JS_EXECUTED';
          window.__pwned = true;
          document.body && (document.body.innerHTML = '<p>MUTATED_BY_JS</p>');
        </script>
      </head>
      <body onload="document.title='ONLOAD_EXECUTED'">
        <p id="msg">Untrusted mail body</p>
        <img src="x" onerror="document.title='ONERROR_EXECUTED'"/>
        <script>
          document.getElementById('msg').textContent = 'SCRIPT_RAN';
        </script>
      </body>
    </html>
    """

    mailView.loadDocument(
      documentId: "js-off-proof",
      html: html,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )

    let measurement = await waitForMeasurement { $0.height >= 64 }
    XCTAssertNotNil(measurement)

    // Inspect DOM from WKContentWorld.defaultClient (allowed while page JS is off).
    let rawInspect = try await evaluateClientWorldJS(
      "(function() { return JSON.stringify({ title: document.title, msg: document.getElementById('msg').textContent, pwned: Boolean(window.__pwned) }); })()"
    )
    let inspectJson = try XCTUnwrap(rawInspect as? String, "Expected JSON string, got \(rawInspect)")
    let inspectData = try XCTUnwrap(inspectJson.data(using: .utf8))
    let inspectResult = try JSONSerialization.jsonObject(with: inspectData) as? [String: Any]

    XCTAssertEqual(inspectResult?["title"] as? String, "SAFE_TITLE")
    XCTAssertEqual(inspectResult?["msg"] as? String, "Untrusted mail body")
    XCTAssertEqual(inspectResult?["pwned"] as? Bool, false)
  }

  // MARK: - 2. Native WKContentRuleList Firewall (Blocked, Proxy-ON, Proxy-OFF Direct)

  func testNativeFirewallBlocksAndAllowsExactPolicies() async throws {
    let origin = "http://127.0.0.1:\(server.port)"
    let escapedOrigin = NSRegularExpression.escapedPattern(for: origin)

    // 2a. Blocked mode: ZERO HTTP requests allowed.
    server.resetRequests()
    let blockedHtml = """
    <!DOCTYPE html><html><head>
      <link rel="stylesheet" href="\(origin)/evil.css"/>
      <script src="\(origin)/evil.js"></script>
    </head><body>
      <p>Blocked remote test</p>
      <img src="\(origin)/api/v1/mail/remote-image?u=1&amp;sig=abc"/>
      <img src="\(origin)/tracker.png"/>
      <iframe src="\(origin)/frame.html"></iframe>
    </body></html>
    """
    mailView.loadDocument(
      documentId: "fw-blocked",
      html: blockedHtml,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let m1 = await waitForMeasurement { $0.height >= 64 }
    XCTAssertNotNil(m1)
    await waitBrieflyForNetworkCheck()
    XCTAssertEqual(
      server.requests.map(\.target),
      [],
      "Blocked mode must allow ZERO network requests"
    )

    // 2b. Proxy mode: ONLY GET /api/v1/mail/remote-image?* image subresources allowed.
    server.resetRequests()
    let proxyRulesObj: [[String: Any]] = [
      ["trigger": ["url-filter": "^https?://.*"], "action": ["type": "block"]],
      ["trigger": ["url-filter": "^wss?://.*"], "action": ["type": "block"]],
      ["trigger": ["url-filter": "^ftp://.*"], "action": ["type": "block"]],
      ["trigger": ["url-filter": "^file://.*"], "action": ["type": "block"]],
      ["trigger": ["url-filter": "^blob:.*"], "action": ["type": "block"]],
      [
        "trigger": [
          "url-filter": "^\(escapedOrigin)/api/v1/mail/remote-image\\?.*",
          "resource-type": ["image"],
        ],
        "action": ["type": "ignore-previous-rules"],
      ],
    ]
    let proxyRulesJson = String(
      data: try JSONSerialization.data(withJSONObject: proxyRulesObj),
      encoding: .utf8
    )!
    let proxyPolicy = MailHtmlSecurityPolicy(
      mode: .proxy,
      allowedProxyOrigin: origin,
      allowedProxyPath: "/api/v1/mail/remote-image",
      allowedProxyPrefix: "\(origin)/api/v1/mail/remote-image?",
      allowDirectImages: false,
      iosContentRuleListJson: proxyRulesJson
    )
    let proxyHtml = """
    <!DOCTYPE html><html><head>
      <link rel="stylesheet" href="\(origin)/api/v1/mail/remote-image?u=css"/>
    </head><body>
      <p>Proxy mode test</p>
      <img src="\(origin)/api/v1/mail/remote-image?u=allowed&amp;sig=1"/>
      <img src="\(origin)/api/v1/mail/messages/msg_1"/>
      <img src="\(origin)/other.png"/>
      <iframe src="\(origin)/api/v1/mail/remote-image?u=frame"></iframe>
    </body></html>
    """
    delegate.measurements.removeAll()
    mailView.loadDocument(documentId: "fw-proxy", html: proxyHtml, policy: proxyPolicy)
    let m2 = await waitForMeasurement { $0.height >= 64 }
    XCTAssertEqual(delegate.errors, [], "No rule-list compile errors expected in proxy mode")
    XCTAssertNotNil(m2)
    await waitBrieflyForNetworkCheck()
    let proxyTargets = server.requests.map(\.target)
    XCTAssertEqual(
      proxyTargets,
      ["/api/v1/mail/remote-image?u=allowed&sig=1"],
      "Proxy mode must allow ONLY /api/v1/mail/remote-image?* image subresources"
    )

    // 2c. Direct mode: http(s) image subresources allowed; stylesheet/script/iframe blocked.
    server.resetRequests()
    let directRulesJson = """
    [
      {"trigger":{"url-filter":"^https?://.*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^wss?://.*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^ftp://.*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^file://.*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^blob:.*"},"action":{"type":"block"}},
      {"trigger":{"url-filter":"^https?://.*","resource-type":["image"]},"action":{"type":"ignore-previous-rules"}}
    ]
    """
    let directPolicy = MailHtmlSecurityPolicy(
      mode: .direct,
      allowDirectImages: true,
      iosContentRuleListJson: directRulesJson
    )
    let directHtml = """
    <!DOCTYPE html><html><head>
      <link rel="stylesheet" href="\(origin)/direct-blocked.css"/>
      <script src="\(origin)/direct-blocked.js"></script>
    </head><body>
      <p>Direct mode test</p>
      <img src="\(origin)/direct-hero.png"/>
      <iframe src="\(origin)/direct-blocked-frame.html"></iframe>
    </body></html>
    """
    delegate.measurements.removeAll()
    mailView.loadDocument(documentId: "fw-direct", html: directHtml, policy: directPolicy)
    let m3 = await waitForMeasurement { $0.height >= 64 }
    XCTAssertNotNil(m3)
    await waitBrieflyForNetworkCheck()
    let directTargets = server.requests.map(\.target)
    XCTAssertEqual(
      directTargets,
      ["/direct-hero.png"],
      "Direct mode must allow ONLY image subresources and block stylesheets/scripts/iframes"
    )
  }

  // MARK: - 3. Link Interception (Never Navigates Inside WebView)

  func testLinkInterceptionNeverNavigatesInsideWebView() async throws {
    let html = """
    <!DOCTYPE html><html><body>
      <a id="https-link" href="https://outpost.example/article">Web</a>
      <a id="mailto-link" href="mailto:alice@example.com">Email</a>
      <a id="tel-link" href="tel:+15550199">Call</a>
      <a id="blank-link" href="https://outpost.example/newtab" target="_blank">Blank</a>
      <a id="js-link" href="javascript:alert(1)">JS</a>
      <a id="file-link" href="file:///etc/passwd">File</a>
      <a id="data-link" href="data:text/html,hi">Data</a>
    </body></html>
    """
    mailView.loadDocument(
      documentId: "link-intercept",
      html: html,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let m = await waitForMeasurement { $0.height >= 64 }
    XCTAssertNotNil(m)

    // Programmatically click links from defaultClient world (simulating user clicks).
    for linkId in ["https-link", "mailto-link", "tel-link", "blank-link", "js-link", "file-link", "data-link"] {
      _ = try? await mailView.webView.evaluateJavaScript(
        "document.getElementById('\(linkId)').click(); true;",
        in: nil,
        in: .defaultClient
      )
    }
    await waitBrieflyForNetworkCheck(ms: 300)

    // WebView must STILL be on about:blank (never navigated).
    XCTAssertEqual(mailView.webView.url?.absoluteString, "about:blank")

    // Verify policy evaluation + intercepted links never include unsafe schemes.
    let policy = mailView.policy
    XCTAssertTrue(policy.evaluateLink(URL(string: "https://outpost.example/article")).allowed)
    XCTAssertTrue(policy.evaluateLink(URL(string: "mailto:alice@example.com")).allowed)
    XCTAssertTrue(policy.evaluateLink(URL(string: "tel:+15550199")).allowed)
    XCTAssertFalse(policy.evaluateLink(URL(string: "javascript:alert(1)")).allowed)
    XCTAssertFalse(policy.evaluateLink(URL(string: "file:///etc/passwd")).allowed)
    XCTAssertFalse(policy.evaluateLink(URL(string: "data:text/html,hi")).allowed)

    for (url, scheme) in delegate.interceptedLinks {
      XCTAssertTrue(
        ["https", "http", "mailto", "tel"].contains(scheme),
        "Disallowed scheme leaked to delegate: \(url)"
      )
    }
    XCTAssertTrue(
      delegate.interceptedLinks.contains(where: { $0.0 == "https://outpost.example/article" && $0.1 == "https" }),
      "Expected https link to be intercepted; got \(delegate.interceptedLinks)"
    )
    XCTAssertTrue(
      delegate.interceptedLinks.contains(where: { $0.0 == "https://outpost.example/newtab" && $0.1 == "https" }),
      "Expected target=_blank link to be intercepted via createWebViewWith; got \(delegate.interceptedLinks)"
    )
  }

  // MARK: - 4. Five-Case Real-Newsletter Gate Corpus (iOS Simulator Proof)

  func testFiveCaseNewsletterGateCorpusOnSimulator() async throws {
    let origin = "http://127.0.0.1:\(server.port)"
    let escapedOrigin = NSRegularExpression.escapedPattern(for: origin)

    // Case (a): Short 2-line email
    delegate.measurements.removeAll()
    let shortHtml = """
    <!DOCTYPE html><html><head><meta charset="utf-8"/>
    <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:system-ui,sans-serif;font-size:16px;line-height:1.4}</style>
    </head><body>
      <p>Hi team, quick check-in for tomorrow's launch.</p>
      <p>Thanks, Alex</p>
    </body></html>
    """
    mailView.loadDocument(
      documentId: "corpus-a-short",
      html: shortHtml,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let mA = await waitForMeasurement { $0.height >= 64 }
    let caseA = try XCTUnwrap(mA)
    XCTAssertGreaterThanOrEqual(caseA.height, 64)
    XCTAssertLessThan(caseA.height, 260, "Short 2-line email should hug its content height")
    XCTAssertEqual(caseA.baseScale, 1.0, accuracy: 0.01)
    XCTAssertFalse(caseA.isPotentiallyClipped)
    XCTAssertFalse(mailView.webView.scrollView.isScrollEnabled)
    print("GATE1_IOS_CASE_A: width=\(caseA.width) height=\(caseA.height) naturalWidth=\(caseA.naturalWidth) naturalHeight=\(caseA.naturalHeight) baseScale=\(caseA.baseScale) clipped=\(caseA.isPotentiallyClipped) nestedScroll=\(mailView.webView.scrollView.isScrollEnabled)")

    // Case (b): Wide multi-column newsletter table (900px fixed width)
    delegate.measurements.removeAll()
    let wideHtml = """
    <!DOCTYPE html><html><head><meta charset="utf-8"/>
    <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:0;font-family:system-ui,sans-serif}</style>
    </head><body>
      <table width="900" cellspacing="0" cellpadding="16" style="width:900px;border-collapse:collapse;table-layout:fixed">
        <tr>
          <td width="300" style="width:300px;background:#eef">Left column 300px with digest links</td>
          <td width="300" style="width:300px;background:#efe">Center column 300px with main feature story</td>
          <td width="300" style="width:300px;background:#fee">Right column 300px with sidebar callouts</td>
        </tr>
        <tr>
          <td colspan="3" style="height:420px;background:#fafafa">Full-width 900px newsletter hero block</td>
        </tr>
      </table>
    </body></html>
    """
    mailView.loadDocument(
      documentId: "corpus-b-wide",
      html: wideHtml,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let mB = await waitForMeasurement { $0.naturalWidth >= 880 }
    let caseB = try XCTUnwrap(mB)
    XCTAssertGreaterThanOrEqual(caseB.naturalWidth, 880)
    XCTAssertLessThan(caseB.baseScale, 0.5, "900px table must scale down to fit 393pt viewport")
    XCTAssertGreaterThan(caseB.baseScale, 0.35)
    XCTAssertFalse(caseB.isPotentiallyClipped)
    XCTAssertFalse(mailView.webView.scrollView.isScrollEnabled)
    print("GATE1_IOS_CASE_B: width=\(caseB.width) height=\(caseB.height) naturalWidth=\(caseB.naturalWidth) naturalHeight=\(caseB.naturalHeight) baseScale=\(caseB.baseScale) clipped=\(caseB.isPotentiallyClipped) nestedScroll=\(mailView.webView.scrollView.isScrollEnabled)")

    // Case (c): Newsletter with slow/lazy images (served with 350ms delay via proxy policy)
    // Generate a tall valid 360x480 PNG via CoreGraphics so image decode genuinely expands layout height!
    let renderer = UIGraphicsImageRenderer(size: CGSize(width: 360, height: 480))
    let tallPngData = renderer.pngData { ctx in
      UIColor.systemBlue.setFill()
      ctx.fill(CGRect(x: 0, y: 0, width: 360, height: 480))
    }
    server.resetRequests()
    server.handler = { _, target in
      if target.contains("slow-hero") {
        return (200, "image/png", tallPngData, 350)
      }
      return (200, "image/png", LocalHttpTestServer.samplePngData, 0)
    }

    let proxyRulesObj: [[String: Any]] = [
      ["trigger": ["url-filter": "^https?://.*"], "action": ["type": "block"]],
      [
        "trigger": [
          "url-filter": "^\(escapedOrigin)/api/v1/mail/remote-image\\?.*",
          "resource-type": ["image"],
        ],
        "action": ["type": "ignore-previous-rules"],
      ],
    ]
    let proxyRulesJson = String(
      data: try JSONSerialization.data(withJSONObject: proxyRulesObj),
      encoding: .utf8
    )!
    let proxyPolicy = MailHtmlSecurityPolicy(
      mode: .proxy,
      allowedProxyOrigin: origin,
      allowedProxyPath: "/api/v1/mail/remote-image",
      allowedProxyPrefix: "\(origin)/api/v1/mail/remote-image?",
      iosContentRuleListJson: proxyRulesJson
    )
    let slowHtml = """
    <!DOCTYPE html><html><head><meta charset="utf-8"/>
    <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:system-ui,sans-serif}img{display:block;max-width:100%;height:auto}</style>
    </head><body>
      <h1>Slow Image Digest</h1>
      <p>Before slow image</p>
      <img src="\(origin)/api/v1/mail/remote-image?u=slow-hero-1&amp;sig=1" alt="Slow hero 1"/>
      <img src="\(origin)/api/v1/mail/remote-image?u=slow-hero-2&amp;sig=2" loading="lazy" alt="Slow hero 2"/>
      <p>Footer after slow images</p>
    </body></html>
    """
    delegate.measurements.removeAll()
    mailView.loadDocument(documentId: "corpus-c-slow", html: slowHtml, policy: proxyPolicy)
    // Wait until both 480px tall images decode and expand total height > 900pt!
    let mC = await waitForMeasurement(timeout: 10.0) { $0.height >= 900 }
    let caseC = try XCTUnwrap(mC)
    XCTAssertGreaterThanOrEqual(caseC.height, 900, "Slow/lazy images must expand measured height")
    XCTAssertFalse(caseC.isPotentiallyClipped)
    XCTAssertFalse(mailView.webView.scrollView.isScrollEnabled)
    print("GATE1_IOS_CASE_C: width=\(caseC.width) height=\(caseC.height) naturalWidth=\(caseC.naturalWidth) naturalHeight=\(caseC.naturalHeight) baseScale=\(caseC.baseScale) clipped=\(caseC.isPotentiallyClipped) nestedScroll=\(mailView.webView.scrollView.isScrollEnabled)")

    // Case (d): Very tall newsletter (70 sections, >6000pt tall)
    delegate.measurements.removeAll()
    var sections = ""
    for i in 1...70 {
      sections += "<section style=\"padding:16px 0;border-bottom:1px solid #ddd\"><h3>Story #\(i)</h3><p>Long-form newsletter summary paragraph for section \(i) ensuring realistic vertical cadence.</p></section>"
    }
    let tallHtml = """
    <!DOCTYPE html><html><head><meta charset="utf-8"/>
    <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:system-ui,sans-serif}</style>
    </head><body>\(sections)<p id="final-line">END_OF_TALL_NEWSLETTER</p></body></html>
    """
    mailView.loadDocument(
      documentId: "corpus-d-tall",
      html: tallHtml,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let mD = await waitForMeasurement(timeout: 10.0) { $0.height >= 5000 }
    let caseD = try XCTUnwrap(mD)
    XCTAssertGreaterThanOrEqual(caseD.height, 5000)
    XCTAssertFalse(caseD.isPotentiallyClipped)
    XCTAssertFalse(mailView.webView.scrollView.isScrollEnabled)
    print("GATE1_IOS_CASE_D: width=\(caseD.width) height=\(caseD.height) naturalWidth=\(caseD.naturalWidth) naturalHeight=\(caseD.naturalHeight) baseScale=\(caseD.baseScale) clipped=\(caseD.isPotentiallyClipped) nestedScroll=\(mailView.webView.scrollView.isScrollEnabled)")

    // Case (e): Near-48 MiB inline-image message (~46 MiB raw binary -> ~61.3 MiB base64 data: payload!)
    // Build a valid 46 MiB BMP (uncompressed RGB pixel buffer so every single byte is valid image data).
    delegate.measurements.removeAll()
    let bmpWidth = 4096
    let bmpHeight = 3900 // 4096 * 3900 * 3 = 47,923,200 bytes (~45.7 MiB raw -> ~63.9 MiB base64 data: URL!)
    let pixelDataSize = bmpWidth * bmpHeight * 3
    var bmp = Data(count: 54 + pixelDataSize)
    bmp[0] = 0x42; bmp[1] = 0x4D // "BM"
    let fileSize = UInt32(bmp.count)
    bmp.replaceSubrange(2..<6, with: withUnsafeBytes(of: fileSize.littleEndian) { Data($0) })
    let pixelOffset: UInt32 = 54
    bmp.replaceSubrange(10..<14, with: withUnsafeBytes(of: pixelOffset.littleEndian) { Data($0) })
    let dibSize: UInt32 = 40
    bmp.replaceSubrange(14..<18, with: withUnsafeBytes(of: dibSize.littleEndian) { Data($0) })
    let w32 = Int32(bmpWidth)
    bmp.replaceSubrange(18..<22, with: withUnsafeBytes(of: w32.littleEndian) { Data($0) })
    let h32 = Int32(bmpHeight)
    bmp.replaceSubrange(22..<26, with: withUnsafeBytes(of: h32.littleEndian) { Data($0) })
    let planes: UInt16 = 1
    bmp.replaceSubrange(26..<28, with: withUnsafeBytes(of: planes.littleEndian) { Data($0) })
    let bpp: UInt16 = 24
    bmp.replaceSubrange(28..<30, with: withUnsafeBytes(of: bpp.littleEndian) { Data($0) })
    let rawSize = UInt32(pixelDataSize)
    bmp.replaceSubrange(34..<38, with: withUnsafeBytes(of: rawSize.littleEndian) { Data($0) })

    let base64Str = bmp.base64EncodedString()
    let hugeHtml = """
    <!DOCTYPE html><html><head><meta charset="utf-8"/>
    <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:system-ui,sans-serif}img{display:block;max-width:100%;height:auto}</style>
    </head><body>
      <h2>Near-48 MiB Inline Image Boundary Test</h2>
      <img id="huge-img" src="data:image/bmp;base64,\(base64Str)" alt="46 MiB inline BMP"/>
      <p>After huge inline image</p>
    </body></html>
    """
    let payloadMiB = Double(hugeHtml.utf8.count) / (1024.0 * 1024.0)
    XCTAssertGreaterThan(payloadMiB, 60.0, "Case (e) payload must exercise ~64 MiB data: boundary")

    mailView.loadDocument(
      documentId: "corpus-e-48mib",
      html: hugeHtml,
      policy: MailHtmlSecurityPolicy(mode: .blocked)
    )
    let mE = await waitForMeasurement(timeout: 20.0) { $0.height >= 350 && $0.height < 1200 }
    let caseE = try XCTUnwrap(mE)
    XCTAssertGreaterThanOrEqual(caseE.height, 350, "Near-48 MiB inline image should render and size cleanly")
    XCTAssertLessThan(caseE.height, 1200, "Near-48 MiB inline image should shrink cleanly from prior 10,000pt tall email")
    XCTAssertFalse(caseE.isPotentiallyClipped)
    XCTAssertFalse(mailView.webView.scrollView.isScrollEnabled)
    XCTAssertEqual(delegate.errors, [], "No WebKit process termination or load errors on ~64 MiB HTML")
    let imgCheckRaw = try await evaluateClientWorldJS(
      "(function(){ var i = document.getElementById('huge-img'); return JSON.stringify({ complete: Boolean(i && i.complete), naturalWidth: i ? i.naturalWidth : 0, naturalHeight: i ? i.naturalHeight : 0 }); })()"
    ) as? String
    let imgCheckData = try XCTUnwrap(imgCheckRaw?.data(using: .utf8))
    let imgCheck = try JSONSerialization.jsonObject(with: imgCheckData) as? [String: Any]
    XCTAssertEqual(imgCheck?["complete"] as? Bool, true)
    XCTAssertEqual(imgCheck?["naturalWidth"] as? Int, bmpWidth)
    XCTAssertEqual(imgCheck?["naturalHeight"] as? Int, bmpHeight)
    print(String(format: "GATE1_IOS_CASE_E: payloadMiB=%.2f decoded=%dx%d width=%.1f height=%.1f naturalWidth=%.1f naturalHeight=%.1f baseScale=%.4f clipped=%@ nestedScroll=%@", payloadMiB, bmpWidth, bmpHeight, caseE.width, caseE.height, caseE.naturalWidth, caseE.naturalHeight, caseE.baseScale, String(caseE.isPotentiallyClipped), String(mailView.webView.scrollView.isScrollEnabled)))
  }
}

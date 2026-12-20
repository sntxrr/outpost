package com.tumbleweedlabs.outpost.mailhtml

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Canvas
import android.graphics.Color
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.Message
import android.view.MotionEvent
import android.view.View
import android.webkit.CookieManager
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import java.io.ByteArrayInputStream
import java.io.InputStream
import java.nio.ByteBuffer
import java.nio.CharBuffer
import java.nio.charset.CodingErrorAction
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.abs
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

data class MailHtmlContentSizeMeasurement(
  val width: Double,
  val height: Double,
  val naturalWidth: Double,
  val naturalHeight: Double,
  val baseScale: Double,
  val isPotentiallyClipped: Boolean,
  val clippedReason: String? = null,
)

interface MailHtmlCoreWebViewListener {
  fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement)
  fun onZoomChanged(zoomScale: Double, isZoomed: Boolean)
  fun onLinkIntercepted(url: String, scheme: String)
  fun onLoadError(message: String)
}

/**
 * Locked-down `android.webkit.WebView` implementing ADR-0034:
 * - `javaScriptEnabled = false`
 * - `loadDataWithBaseURL("about:blank", html, "text/html", "utf-8", null)`
 * - No file access, no content access, no DOM storage, no cookies
 * - `shouldInterceptRequest` native network firewall
 * - `setSupportMultipleWindows(true)` + `shouldOverrideUrlLoading` + `onCreateWindow` link interception
 * - `setUseWideViewPort(true)` + `setLoadWithOverviewMode(true)` + native height observation
 *   (`getContentHeight()` + `computeVerticalScrollRange()`) across load & image layout passes
 * - Native 2-finger pinch-to-zoom claiming touch events from parent `ScrollView`
 */
@SuppressLint("SetJavaScriptEnabled")
class MailHtmlCoreWebView(context: Context) : WebView(context) {
  companion object {
    const val MIN_HEIGHT_DP = 64.0
    const val MAX_FRAME_HEIGHT_DP = 65536.0
    const val ZOOM_RESET_THRESHOLD = 1.02
    // Android Chromium `loadDataWithBaseURL` allocates ~3.5x payload size on the ART heap
    // (`getBytes` + `Base64.encode` + `String`), causing OOM on ~64 MiB inline-image messages.
    // Above 4 MiB we stream UTF-8 directly via `shouldInterceptRequest` with `CSP: sandbox`
    // (opaque null origin, zero disk files, ~16 KiB peak heap overhead).
    private const val STREAMING_HTML_THRESHOLD_CHARS = 4 * 1024 * 1024
    private const val SANDBOX_DOC_HOST = "mail-sandbox.outpost.invalid"
    private const val OVERFLOW_TOLERANCE_PX = 8
    private const val VISUAL_STATE_REQUEST_ID = 1083L
    private const val TRAP_CLEANUP_TIMEOUT_MS = 5000L
  }

  var listener: MailHtmlCoreWebViewListener? = null
  @Volatile
  var policy: MailHtmlSecurityPolicy = MailHtmlSecurityPolicy()
    private set
  var isScrollableMode: Boolean = false
    private set
  var lastMeasurement: MailHtmlContentSizeMeasurement? = null
    private set

  private val mainHandler = Handler(Looper.getMainLooper())
  private val density: Float
    get() = max(1f, resources.displayMetrics.density)

  private var loadedDocumentKey: String? = null
  private var hasNonEmptyHtml: Boolean = false
  @Volatile
  private var expectingInitialDocumentLoad: Boolean = false
  @Volatile
  private var expectedSandboxDocUrl: String? = null
  private val pendingStreamHtml = AtomicReference<String?>(null)
  private val activeTrapWebViews = LinkedHashMap<WebView, Runnable>()
  private var pageFinished: Boolean = false
  private var currentScalePxPerCss: Float = density
  private var baseScalePxPerCss: Float? = null
  private var lastObservedContentHeightCss: Int = 0
  private var lastObservedScrollRangePx: Int = 0
  private var lastEmittedZoom: Double = 1.0
  private var measurePosted: Boolean = false
  private var loadGeneration: Int = 0

  private val measureRunnable = Runnable {
    measurePosted = false
    measureAndEmit()
  }

  init {
    configureSandboxSettings()
    configureClients()
  }

  private fun configureSandboxSettings() {
    // Fixed light #FFFFFF email canvas in Dark mode (ADR-0034).
    setBackgroundColor(Color.WHITE)
    isVerticalScrollBarEnabled = false
    isHorizontalScrollBarEnabled = false
    overScrollMode = View.OVER_SCROLL_NEVER

    val s = settings
    // Engine JavaScript is strictly OFF (ADR-0034).
    s.javaScriptEnabled = false
    s.javaScriptCanOpenWindowsAutomatically = false
    s.domStorageEnabled = false
    @Suppress("DEPRECATION")
    s.databaseEnabled = false
    s.allowFileAccess = false
    s.allowContentAccess = false
    @Suppress("DEPRECATION")
    s.allowFileAccessFromFileURLs = false
    @Suppress("DEPRECATION")
    s.allowUniversalAccessFromFileURLs = false
    s.cacheMode = WebSettings.LOAD_NO_CACHE
    s.mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
    s.setGeolocationEnabled(false)
    s.mediaPlaybackRequiresUserGesture = true
    s.setSupportMultipleWindows(true)

    // Wide viewport + overview mode for native scale-to-fit without JavaScript.
    s.useWideViewPort = true
    s.loadWithOverviewMode = true
    s.setSupportZoom(true)
    s.builtInZoomControls = true
    s.displayZoomControls = false

    // Prevent Android system dark mode from inverting email colors.
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
      s.isAlgorithmicDarkeningAllowed = false
    } else if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
      @Suppress("DEPRECATION")
      s.forceDark = WebSettings.FORCE_DARK_OFF
    }

    // Non-persistent, cookie-free WebView.
    try {
      val cm = CookieManager.getInstance()
      cm.setAcceptCookie(false)
      cm.setAcceptThirdPartyCookies(this, false)
    } catch (_: Throwable) {
      // Ignore environments where CookieManager is unavailable.
    }
  }

  private fun configureClients() {
    webViewClient = object : WebViewClient() {
      override fun shouldInterceptRequest(
        view: WebView,
        request: WebResourceRequest,
      ): WebResourceResponse? {
        val rawUrl = request.url?.toString()
        if (request.isForMainFrame && rawUrl != null && rawUrl == expectedSandboxDocUrl) {
          val streamedHtml = pendingStreamHtml.getAndSet(null)
          if (streamedHtml != null) {
            return WebResourceResponse(
              "text/html",
              "utf-8",
              200,
              "OK",
              mapOf(
                "Cache-Control" to "no-store",
                // Enforce opaque null origin identical to about:blank with zero script/form privileges,
                // while allowing target="_blank" popups so onCreateWindow intercepts links cleanly.
                "Content-Security-Policy" to "sandbox allow-popups",
                "Referrer-Policy" to "no-referrer",
              ),
              Utf8CharSequenceInputStream(streamedHtml),
            )
          }
        }
        val decision = policy.evaluateNetworkRequest(
          rawUrl = rawUrl,
          method = request.method,
          headers = request.requestHeaders,
          isForMainFrame = request.isForMainFrame,
          allowInitialDataDocument = expectingInitialDocumentLoad,
        )
        if (decision.allowed) {
          // Return null to let Android WebView fetch the allowed image subresource.
          // Schedule a post-fetch measurement pass on the main thread in case an image triggers relayout.
          mainHandler.post { scheduleMeasure(120L) }
          return null
        }
        return WebResourceResponse(
          "text/plain",
          "utf-8",
          403,
          "Blocked by MailHtmlWebView firewall (${decision.reason})",
          mapOf("Cache-Control" to "no-store"),
          ByteArrayInputStream(ByteArray(0)),
        )
      }

      override fun shouldOverrideUrlLoading(
        view: WebView,
        request: WebResourceRequest,
      ): Boolean {
        val url = request.url?.toString()
        if (request.isForMainFrame && (url.equals("about:blank", ignoreCase = true) || url == expectedSandboxDocUrl)) {
          return false
        }
        interceptLinkUrl(url)
        return true
      }

      override fun onScaleChanged(view: WebView, oldScale: Float, newScale: Float) {
        super.onScaleChanged(view, oldScale, newScale)
        if (newScale > 0f) {
          currentScalePxPerCss = newScale
          if (baseScalePxPerCss == null) {
            baseScalePxPerCss = newScale
          }
          val base = max(0.01f, baseScalePxPerCss ?: density)
          val userZoom = (newScale / base).toDouble()
          val isZoomed = userZoom > ZOOM_RESET_THRESHOLD
          if (abs(userZoom - lastEmittedZoom) > 0.01 || (!isZoomed && lastEmittedZoom > ZOOM_RESET_THRESHOLD)) {
            lastEmittedZoom = if (isZoomed) userZoom else 1.0
            listener?.onZoomChanged(lastEmittedZoom, isZoomed)
          }
          scheduleMeasure(16L)
        }
      }

      override fun onPageCommitVisible(view: WebView, url: String?) {
        super.onPageCommitVisible(view, url)
        expectingInitialDocumentLoad = false
        scheduleMeasure(32L)
      }

      override fun onPageFinished(view: WebView, url: String?) {
        super.onPageFinished(view, url)
        expectingInitialDocumentLoad = false
        pageFinished = true
        val gen = loadGeneration
        postVisualStateCallback(VISUAL_STATE_REQUEST_ID + gen, object : VisualStateCallback() {
          override fun onComplete(requestId: Long) {
            if (loadGeneration == gen) {
              captureBaseScaleIfNeeded()
              measureAndEmit()
              // Catch late image decodes that complete shortly after first paint.
              scheduleMeasure(250L)
            }
          }
        })
        scheduleMeasure(32L)
      }
    }

    webChromeClient = object : WebChromeClient() {
      override fun onCreateWindow(
        view: WebView,
        isDialog: Boolean,
        isUserGesture: Boolean,
        resultMsg: Message?,
      ): Boolean {
        val hitExtra = view.hitTestResult.extra
        if (!hitExtra.isNullOrBlank()) {
          interceptLinkUrl(hitExtra)
          return false
        }
        val transport = resultMsg?.obj as? WebViewTransport ?: return false
        // Locked-down throwaway WebView captures the target URL without JS or network access.
        lateinit var trap: WebView
        val cleanupTrap = Runnable {
          destroyTrapWebView(trap)
        }
        trap = WebView(view.context).apply {
          settings.javaScriptEnabled = false
          settings.allowFileAccess = false
          settings.allowContentAccess = false
          settings.domStorageEnabled = false
          webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(
              w: WebView,
              request: WebResourceRequest,
            ): WebResourceResponse =
              WebResourceResponse("text/plain", "utf-8", 403, "Blocked", null, ByteArrayInputStream(ByteArray(0)))

            override fun shouldOverrideUrlLoading(
              w: WebView,
              request: WebResourceRequest,
            ): Boolean {
              interceptLinkUrl(request.url?.toString())
              destroyTrapWebView(w)
              return true
            }
          }
        }
        activeTrapWebViews[trap] = cleanupTrap
        mainHandler.postDelayed(cleanupTrap, TRAP_CLEANUP_TIMEOUT_MS)
        transport.webView = trap
        resultMsg.sendToTarget()
        return true
      }
    }
  }

  private fun interceptLinkUrl(rawUrl: String?) {
    val decision = policy.evaluateLink(rawUrl)
    if (decision.allowed) {
      listener?.onLinkIntercepted(decision.url, decision.scheme)
    }
  }

  fun setScrollableMode(scrollable: Boolean) {
    if (isScrollableMode == scrollable) return
    isScrollableMode = scrollable
    isVerticalScrollBarEnabled = scrollable
    isHorizontalScrollBarEnabled = scrollable
    if (pageFinished) {
      scheduleMeasure(16L)
    }
  }

  fun loadDocument(
    documentId: String,
    html: String,
    policy: MailHtmlSecurityPolicy,
    forceReload: Boolean = false,
  ) {
    val key = "$documentId|${policy.mode.wireValue}|${policy.allowedProxyPrefix}|${html.length}"
    if (!forceReload && key == loadedDocumentKey) {
      return
    }
    mainHandler.removeCallbacks(measureRunnable)
    measurePosted = false
    loadedDocumentKey = key
    this.policy = policy
    this.hasNonEmptyHtml = html.isNotBlank()
    this.expectingInitialDocumentLoad = true
    this.pageFinished = false
    this.baseScalePxPerCss = null
    this.currentScalePxPerCss = density
    this.lastObservedContentHeightCss = 0
    this.lastObservedScrollRangePx = 0
    this.lastEmittedZoom = 1.0
    this.lastMeasurement = null
    this.loadGeneration += 1

    clearHistory()
    clearFormData()

    val preparedHtml = ensureResponsiveViewportMeta(html)
    if (preparedHtml.length > STREAMING_HTML_THRESHOLD_CHARS) {
      val sandboxUrl = "https://$SANDBOX_DOC_HOST/doc/$loadGeneration"
      expectedSandboxDocUrl = sandboxUrl
      pendingStreamHtml.set(preparedHtml)
      loadUrl(sandboxUrl)
    } else {
      expectedSandboxDocUrl = null
      pendingStreamHtml.set(null)
      loadDataWithBaseURL("about:blank", preparedHtml, "text/html", "utf-8", null)
    }
  }

  /**
   * Injects `<meta name="viewport" content="width=device-width, initial-scale=1.0">`
   * when absent so short text emails render at 1x native scale rather than Android's
   * legacy 980px desktop fallback, while wide fixed-width tables still trigger Chromium's
   * `useWideViewPort` + `loadWithOverviewMode` automatic shrink-to-fit.
   */
  private fun ensureResponsiveViewportMeta(html: String): String {
    if (html.contains("name=\"viewport\"", ignoreCase = true) ||
      html.contains("name='viewport'", ignoreCase = true)
    ) {
      return html
    }
    // `width=device-width` WITHOUT `initial-scale=1.0` keeps fluid/short emails at 1x
    // while allowing Chromium's `useWideViewPort` + `loadWithOverviewMode` to shrink
    // wide fixed-width newsletter tables to fit the viewport width with zero horizontal overflow.
    val viewportTag = "<meta name=\"viewport\" content=\"width=device-width\"/>"
    val headIdx = html.indexOf("<head>", ignoreCase = true)
    if (headIdx >= 0) {
      val insertAt = headIdx + "<head>".length
      return html.substring(0, insertAt) + viewportTag + html.substring(insertAt)
    }
    return viewportTag + html
  }

  fun resetZoom() {
    val targetBase = baseScalePxPerCss ?: density
    if (currentScalePxPerCss > 0f && abs(currentScalePxPerCss - targetBase) > 0.01f) {
      zoomBy(targetBase / currentScalePxPerCss)
    } else {
      while (zoomOut()) {
        // Step back to minimum overview scale.
      }
    }
    lastEmittedZoom = 1.0
    listener?.onZoomChanged(1.0, false)
    scheduleMeasure(32L)
  }

  fun readVerticalScrollRangePx(): Int = computeVerticalScrollRange()

  fun readHorizontalScrollRangePx(): Int = computeHorizontalScrollRange()

  fun isCurrentlyZoomed(): Boolean = lastEmittedZoom > ZOOM_RESET_THRESHOLD

  override fun onTouchEvent(event: MotionEvent): Boolean {
    if (!isScrollableMode) {
      // Claim 2-finger pinch gestures and zoomed horizontal drags from the parent ScrollView
      // while letting single-finger vertical scrolling flow natively to the parent ScrollView.
      when (event.actionMasked) {
        MotionEvent.ACTION_POINTER_DOWN -> {
          if (event.pointerCount >= 2) {
            parent?.requestDisallowInterceptTouchEvent(true)
          }
        }
        MotionEvent.ACTION_MOVE -> {
          if (event.pointerCount >= 2 || isCurrentlyZoomed()) {
            parent?.requestDisallowInterceptTouchEvent(true)
          } else {
            parent?.requestDisallowInterceptTouchEvent(false)
          }
        }
        MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
          parent?.requestDisallowInterceptTouchEvent(false)
        }
      }
    }
    return super.onTouchEvent(event)
  }

  override fun onSizeChanged(w: Int, h: Int, ow: Int, oh: Int) {
    super.onSizeChanged(w, h, ow, oh)
    if (w > 0 && w != ow && pageFinished) {
      scheduleMeasure(32L)
    }
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    if (pageFinished) {
      val cssH = contentHeight
      val scrollRangePx = computeVerticalScrollRange()
      if (cssH != lastObservedContentHeightCss || abs(scrollRangePx - lastObservedScrollRangePx) > 2) {
        lastObservedContentHeightCss = cssH
        lastObservedScrollRangePx = scrollRangePx
        scheduleMeasure(16L)
      }
    }
  }

  private fun destroyTrapWebView(trap: WebView) {
    val runnable = activeTrapWebViews.remove(trap)
    if (runnable != null) {
      mainHandler.removeCallbacks(runnable)
    }
    try {
      trap.stopLoading()
      trap.destroy()
    } catch (_: Throwable) {
      // Ignore double-destroy or teardown races.
    }
  }

  private fun destroyAllTrapWebViews() {
    val traps = activeTrapWebViews.keys.toList()
    for (trap in traps) {
      destroyTrapWebView(trap)
    }
  }

  override fun onDetachedFromWindow() {
    destroyAllTrapWebViews()
    super.onDetachedFromWindow()
  }

  override fun destroy() {
    mainHandler.removeCallbacks(measureRunnable)
    destroyAllTrapWebViews()
    pendingStreamHtml.set(null)
    super.destroy()
  }

  private fun scheduleMeasure(delayMs: Long) {
    if (measurePosted) {
      mainHandler.removeCallbacks(measureRunnable)
    }
    measurePosted = true
    mainHandler.postDelayed(measureRunnable, delayMs)
  }

  private fun captureBaseScaleIfNeeded() {
    if (baseScalePxPerCss == null) {
      @Suppress("DEPRECATION")
      val liveScale = scale
      currentScalePxPerCss = if (liveScale > 0f) liveScale else density
      baseScalePxPerCss = currentScalePxPerCss
    }
  }

  fun measureAndEmit() {
    val d = density.toDouble()
    val viewWidthDp = if (width > 0) width.toDouble() / d else 393.0
    @Suppress("DEPRECATION")
    val liveScale = scale
    if (liveScale > 0f) {
      currentScalePxPerCss = liveScale
      if (baseScalePxPerCss == null) {
        baseScalePxPerCss = liveScale
      }
    }

    val cssHeight = contentHeight
    val effectiveScaleRatio = (currentScalePxPerCss.toDouble() / d).coerceIn(0.05, 10.0)
    val baseScaleRatio = ((baseScalePxPerCss ?: currentScalePxPerCss).toDouble() / d).coerceIn(0.05, 10.0)
    val scrollRangePx = computeVerticalScrollRange()
    val hScrollRangePx = computeHorizontalScrollRange()

    val scaledFromCssDp = if (cssHeight > 0) ceil(cssHeight * effectiveScaleRatio) else 0.0
    val scrollRangeDp = if (scrollRangePx > 0) ceil(scrollRangePx.toDouble() / d) else 0.0

    // Prefer `contentHeight * scale` so shrinking from a tall message to a short message
    // never latches onto stale `view.height`; when `scrollRangePx` strictly exceeds the
    // current rendered view height (e.g. an image expanded layout), grow to match it.
    val rawHeightDp = when {
      scaledFromCssDp > 0.0 && scrollRangePx > height + OVERFLOW_TOLERANCE_PX ->
        max(scaledFromCssDp, scrollRangeDp)
      scaledFromCssDp > 0.0 -> scaledFromCssDp
      else -> scrollRangeDp
    }

    val naturalWidthDp = if (baseScaleRatio < 0.999) {
      ceil(viewWidthDp / baseScaleRatio)
    } else if (hScrollRangePx > width + 2) {
      ceil(hScrollRangePx.toDouble() / d)
    } else {
      viewWidthDp
    }

    val nonEmpty = hasNonEmptyHtml
    var clipped = false
    var clippedReason: String? = null
    if (pageFinished && nonEmpty && rawHeightDp <= 1.0) {
      clipped = true
      clippedReason = "invalid-height"
    } else if (rawHeightDp > MAX_FRAME_HEIGHT_DP) {
      clipped = true
      clippedReason = "max-height"
    }

    val clampedHeightDp = min(MAX_FRAME_HEIGHT_DP, max(MIN_HEIGHT_DP, rawHeightDp))

    val measurement = MailHtmlContentSizeMeasurement(
      width = viewWidthDp,
      height = clampedHeightDp,
      naturalWidth = naturalWidthDp,
      naturalHeight = if (cssHeight > 0) cssHeight.toDouble() else clampedHeightDp,
      baseScale = baseScaleRatio,
      isPotentiallyClipped = clipped,
      clippedReason = clippedReason,
    )

    if (lastMeasurement != measurement) {
      lastMeasurement = measurement
      listener?.onContentSizeMeasured(measurement)
    }
  }
}

/**
 * Streams a large `CharSequence` (e.g. ~64 MiB inline-image HTML) as UTF-8 bytes
 * in fixed 16 KiB chunks without allocating a full `ByteArray` or Base64 copy on the ART heap.
 */
internal class Utf8CharSequenceInputStream(source: CharSequence) : InputStream() {
  private var src: CharSequence? = source
  private var charOffset: Int = 0
  private val encoder = Charsets.UTF_8.newEncoder()
    .onMalformedInput(CodingErrorAction.REPLACE)
    .onUnmappableCharacter(CodingErrorAction.REPLACE)
  private val charBuf = CharBuffer.allocate(4096)
  private val byteBuf = ByteBuffer.allocate(16384).apply { limit(0) }
  private var finished = false

  override fun read(): Int {
    val one = ByteArray(1)
    val n = read(one, 0, 1)
    return if (n <= 0) -1 else one[0].toInt() and 0xFF
  }

  override fun read(b: ByteArray, off: Int, len: Int): Int {
    if (len == 0) return 0
    while (!byteBuf.hasRemaining()) {
      if (finished) {
        src = null
        return -1
      }
      fillByteBuffer()
    }
    val toCopy = min(len, byteBuf.remaining())
    byteBuf.get(b, off, toCopy)
    return toCopy
  }

  private fun fillByteBuffer() {
    byteBuf.clear()
    val s = src
    if (s == null) {
      byteBuf.flip()
      finished = true
      return
    }
    charBuf.clear()
    val remainingChars = s.length - charOffset
    val chunk = min(charBuf.capacity(), remainingChars)
    if (chunk > 0) {
      for (i in 0 until chunk) {
        charBuf.put(s[charOffset + i])
      }
      charOffset += chunk
    }
    charBuf.flip()
    val endOfInput = charOffset >= s.length
    val res = encoder.encode(charBuf, byteBuf, endOfInput)
    if (charBuf.hasRemaining()) {
      charOffset -= charBuf.remaining()
    }
    if (endOfInput && !res.isOverflow) {
      encoder.flush(byteBuf)
      finished = true
      src = null
    }
    byteBuf.flip()
  }

  override fun close() {
    finished = true
    src = null
  }
}

package com.tumbleweedlabs.outpost.mailhtml

import android.content.Context
import android.graphics.Color
import android.os.Handler
import android.os.Looper
import android.widget.LinearLayout
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class MailHtmlExpoView(
  context: Context,
  appContext: AppContext,
) : ExpoView(context, appContext), MailHtmlCoreWebViewListener {

  override val shouldUseAndroidLayout: Boolean = true

  val coreWebView: MailHtmlCoreWebView = MailHtmlCoreWebView(context)

  val onContentSizeChange by EventDispatcher()
  val onZoomChange by EventDispatcher()
  val onLinkPress by EventDispatcher()
  val onLoadError by EventDispatcher()

  private val mainHandler = Handler(Looper.getMainLooper())
  private var documentId: String = ""
  private var html: String = ""
  private var policyMode: MailHtmlFirewallMode = MailHtmlFirewallMode.BLOCKED
  private var allowedLinkSchemes: List<String> = MailHtmlSecurityPolicy.DEFAULT_ALLOWED_LINK_SCHEMES
  private var allowedProxyOrigin: String? = null
  private var allowedProxyPath: String? = null
  private var allowedProxyPrefix: String? = null
  private var allowDirectImages: Boolean = false
  private var lastResetZoomToken: Int = 0
  private var loadScheduled: Boolean = false

  private val loadRunnable = Runnable {
    loadScheduled = false
    if (html.isEmpty()) return@Runnable
    val policy = MailHtmlSecurityPolicy(
      mode = policyMode,
      allowedLinkSchemes = allowedLinkSchemes,
      allowedProxyOrigin = allowedProxyOrigin,
      allowedProxyPath = allowedProxyPath,
      allowedProxyPrefix = allowedProxyPrefix,
      allowDirectImages = allowDirectImages,
    )
    coreWebView.loadDocument(
      documentId = documentId,
      html = html,
      policy = policy,
    )
  }

  init {
    setBackgroundColor(Color.WHITE)
    coreWebView.listener = this
    addView(
      coreWebView,
      LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        LinearLayout.LayoutParams.MATCH_PARENT,
      ),
    )
  }

  fun setDocumentId(value: String) {
    documentId = value
    scheduleLoad()
  }

  fun setHtml(value: String) {
    html = value
    scheduleLoad()
  }

  fun setPolicyMode(rawMode: String) {
    policyMode = MailHtmlFirewallMode.fromWire(rawMode)
    scheduleLoad()
  }

  fun setAllowedLinkSchemes(schemes: List<String>) {
    allowedLinkSchemes = schemes
    scheduleLoad()
  }

  fun setAllowedProxyOrigin(value: String?) {
    allowedProxyOrigin = value
    scheduleLoad()
  }

  fun setAllowedProxyPath(value: String?) {
    allowedProxyPath = value
    scheduleLoad()
  }

  fun setAllowedProxyPrefix(value: String?) {
    allowedProxyPrefix = value
    scheduleLoad()
  }

  fun setAllowDirectImages(value: Boolean) {
    allowDirectImages = value
    scheduleLoad()
  }

  fun setScrollable(scrollable: Boolean) {
    coreWebView.setScrollableMode(scrollable)
  }

  fun setResetZoomToken(token: Int) {
    if (token != lastResetZoomToken) {
      lastResetZoomToken = token
      coreWebView.resetZoom()
    }
  }

  private fun scheduleLoad() {
    if (loadScheduled) return
    loadScheduled = true
    mainHandler.post(loadRunnable)
  }

  override fun onDetachedFromWindow() {
    mainHandler.removeCallbacks(loadRunnable)
    super.onDetachedFromWindow()
  }

  override fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement) {
    val payload = buildMap<String, Any> {
      put("width", measurement.width)
      put("height", measurement.height)
      put("naturalWidth", measurement.naturalWidth)
      put("naturalHeight", measurement.naturalHeight)
      put("baseScale", measurement.baseScale)
      put("isPotentiallyClipped", measurement.isPotentiallyClipped)
      measurement.clippedReason?.let { put("clippedReason", it) }
    }
    onContentSizeChange(payload)
  }

  override fun onZoomChanged(zoomScale: Double, isZoomed: Boolean) {
    onZoomChange(
      mapOf(
        "zoomScale" to zoomScale,
        "isZoomed" to isZoomed,
      ),
    )
  }

  override fun onLinkIntercepted(url: String, scheme: String) {
    onLinkPress(
      mapOf(
        "url" to url,
        "scheme" to scheme,
      ),
    )
  }

  override fun onLoadError(message: String) {
    onLoadError(
      mapOf(
        "message" to message,
      ),
    )
  }
}

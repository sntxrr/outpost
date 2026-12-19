package com.tumbleweedlabs.outpost.mailhtml

import android.app.Activity
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.os.SystemClock
import android.util.Base64
import android.util.Log
import android.view.MotionEvent
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.WebResourceRequest
import android.widget.LinearLayout
import android.widget.ScrollView
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.io.BufferedReader
import java.io.ByteArrayOutputStream
import java.io.InputStreamReader
import java.net.InetAddress
import java.net.ServerSocket
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread
import kotlin.math.roundToInt

/**
 * Minimal real Activity host embedding `MailHtmlCoreWebView` inside a parent
 * `ScrollView` for real Android emulator instrumentation verification (ADR-0034).
 */
class MailHtmlTestHostActivity : Activity() {
  lateinit var scrollView: ScrollView
  lateinit var webView: MailHtmlCoreWebView

  override fun onCreate(savedInstanceState: Bundle?) {
    super.onCreate(savedInstanceState)
    scrollView = ScrollView(this).apply {
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.MATCH_PARENT,
      )
    }
    val container = LinearLayout(this).apply {
      orientation = LinearLayout.VERTICAL
      layoutParams = ViewGroup.LayoutParams(
        ViewGroup.LayoutParams.MATCH_PARENT,
        ViewGroup.LayoutParams.WRAP_CONTENT,
      )
    }
    webView = MailHtmlCoreWebView(this).apply {
      val minPx = (64 * resources.displayMetrics.density).roundToInt()
      layoutParams = LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT,
        minPx,
      )
    }
    container.addView(webView)
    scrollView.addView(container)
    setContentView(scrollView)
  }

  fun applyMeasuredHeightDp(heightDp: Double) {
    val px = (heightDp * resources.displayMetrics.density).roundToInt()
    val lp = webView.layoutParams
    if (lp.height != px) {
      lp.height = px
      webView.layoutParams = lp
    }
  }
}

private class LoopbackHttpTestServer {
  private val socket = ServerSocket(0, 32, InetAddress.getByName("127.0.0.1"))
  private val running = AtomicBoolean(true)
  val port: Int = socket.localPort
  val requests = CopyOnWriteArrayList<Pair<String, String>>()

  @Volatile
  var handler: ((String, String) -> Triple<Int, String, Pair<ByteArray, Long>>)? = null

  private val serverThread = thread(start = true, name = "mail-html-test-http") {
    while (running.get()) {
      val client = try {
        socket.accept()
      } catch (_: Exception) {
        break
      }
      thread(start = true) {
        client.use { s ->
          val reader = BufferedReader(InputStreamReader(s.getInputStream()))
          val line = reader.readLine() ?: return@use
          val parts = line.split(" ")
          val method = parts.getOrNull(0) ?: "GET"
          val target = parts.getOrNull(1) ?: "/"
          requests.add(method to target)

          val (status, contentType, bodyAndDelay) = handler?.invoke(method, target)
            ?: Triple(200, "image/png", SAMPLE_PNG to 0L)
          val (body, delayMs) = bodyAndDelay
          if (delayMs > 0) {
            Thread.sleep(delayMs)
          }

          val header =
            "HTTP/1.1 $status OK\r\n" +
              "Content-Type: $contentType\r\n" +
              "Content-Length: ${body.size}\r\n" +
              "Cache-Control: no-store\r\n" +
              "Connection: close\r\n\r\n"
          val out = s.getOutputStream()
          out.write(header.toByteArray(Charsets.UTF_8))
          out.write(body)
          out.flush()
        }
      }
    }
  }

  fun reset() {
    requests.clear()
  }

  fun stop() {
    running.set(false)
    try {
      socket.close()
    } catch (_: Exception) {
    }
    serverThread.join(1000)
  }

  companion object {
    val SAMPLE_PNG: ByteArray = Base64.decode(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      Base64.DEFAULT,
    )
  }
}

/**
 * Real Android Emulator Instrumentation Test proving:
 * 1. Engine JS is disabled (`javaScriptEnabled == false`, `<script>` cannot mutate DOM).
 * 2. Storage/file/cookie access are disabled.
 * 3. `shouldInterceptRequest` native firewall enforces blocked, proxy-ON, and proxy-OFF direct modes.
 * 4. `shouldOverrideUrlLoading` + `onCreateWindow` intercept allowed schemes and never navigate WebView.
 * 5. All 5 real-newsletter gate corpus cases auto-size without nested scrollbars (including near-48 MiB inline image).
 */
@RunWith(AndroidJUnit4::class)
class MailHtmlWebViewInstrumentedTest {
  companion object {
    private const val TAG = "GATE1_ANDROID"
  }

  private lateinit var server: LoopbackHttpTestServer

  @Before
  fun setUp() {
    server = LoopbackHttpTestServer()
  }

  @After
  fun tearDown() {
    server.stop()
  }

  private fun waitForMeasurement(
    measurements: CopyOnWriteArrayList<MailHtmlContentSizeMeasurement>,
    timeoutMs: Long = 10_000L,
    predicate: (MailHtmlContentSizeMeasurement) -> Boolean,
  ): MailHtmlContentSizeMeasurement? {
    val deadline = SystemClock.uptimeMillis() + timeoutMs
    while (SystemClock.uptimeMillis() < deadline) {
      val match = measurements.lastOrNull(predicate)
      if (match != null) return match
      Thread.sleep(50)
    }
    return measurements.lastOrNull(predicate)
  }

  @Test
  fun provesJavaScriptDisabledAndNonPersistentSandboxSettings() {
    val measurements = CopyOnWriteArrayList<MailHtmlContentSizeMeasurement>()
    val scenario = ActivityScenario.launch(MailHtmlTestHostActivity::class.java)
    try {
      val titleRef = AtomicReference<String?>()
      scenario.onActivity { activity ->
        val wv = activity.webView
        assertFalse("javaScriptEnabled must be false", wv.settings.javaScriptEnabled)
        assertFalse("domStorageEnabled must be false", wv.settings.domStorageEnabled)
        assertFalse("allowFileAccess must be false", wv.settings.allowFileAccess)
        assertFalse("allowContentAccess must be false", wv.settings.allowContentAccess)
        @Suppress("DEPRECATION")
        assertFalse("allowFileAccessFromFileURLs must be false", wv.settings.allowFileAccessFromFileURLs)
        @Suppress("DEPRECATION")
        assertFalse("allowUniversalAccessFromFileURLs must be false", wv.settings.allowUniversalAccessFromFileURLs)
        assertFalse("cookies must be disabled", CookieManager.getInstance().acceptCookie())
        assertTrue("supportMultipleWindows must be true for target=_blank interception", wv.settings.supportMultipleWindows())
        assertFalse("vertical scrollbar must be disabled inline", wv.isVerticalScrollBarEnabled)

        wv.listener = object : MailHtmlCoreWebViewListener {
          override fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement) {
            activity.applyMeasuredHeightDp(measurement.height)
            measurements.add(measurement)
          }
          override fun onZoomChanged(zoomScale: Double, isZoomed: Boolean) {}
          override fun onLinkIntercepted(url: String, scheme: String) {}
          override fun onLoadError(message: String) {}
        }

        val html = """
          <!DOCTYPE html>
          <html>
            <head>
              <meta charset="utf-8"/>
              <title>SAFE_ANDROID_TITLE</title>
              <script>document.title = 'JS_RAN';</script>
            </head>
            <body onload="document.title='ONLOAD_RAN'">
              <p>Untrusted email body</p>
              <script>document.body.innerHTML = 'PWNED';</script>
            </body>
          </html>
        """.trimIndent()
        wv.loadDocument("android-js-off", html, MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED))
      }

      val measured = waitForMeasurement(measurements) { it.height >= 64.0 }
      assertNotNull("Expected initial measurement", measured)
      Thread.sleep(300)

      scenario.onActivity { activity ->
        titleRef.set(activity.webView.title)
        assertEquals("about:blank", activity.webView.url)
      }
      assertEquals("SAFE_ANDROID_TITLE", titleRef.get())
    } finally {
      scenario.close()
    }
  }

  @Test
  fun provesNativeFirewallBlocksAndAllowsExactPolicies() {
    val origin = "http://127.0.0.1:${server.port}"
    val measurements = CopyOnWriteArrayList<MailHtmlContentSizeMeasurement>()
    val scenario = ActivityScenario.launch(MailHtmlTestHostActivity::class.java)
    try {
      scenario.onActivity { activity ->
        activity.webView.listener = object : MailHtmlCoreWebViewListener {
          override fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement) {
            activity.applyMeasuredHeightDp(measurement.height)
            measurements.add(measurement)
          }
          override fun onZoomChanged(zoomScale: Double, isZoomed: Boolean) {}
          override fun onLinkIntercepted(url: String, scheme: String) {}
          override fun onLoadError(message: String) {}
        }
      }

      // 1. Blocked mode: ZERO HTTP requests reach server.
      server.reset()
      measurements.clear()
      scenario.onActivity { activity ->
        val html = """
          <!DOCTYPE html><html><head>
            <link rel="stylesheet" href="$origin/blocked.css"/>
            <script src="$origin/blocked.js"></script>
          </head><body>
            <p>Blocked mode</p>
            <img src="$origin/api/v1/mail/remote-image?u=1&amp;sig=abc"/>
            <img src="$origin/tracker.png"/>
            <iframe src="$origin/frame.html"></iframe>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument(
          "android-fw-blocked",
          html,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      assertNotNull(waitForMeasurement(measurements) { it.height >= 64.0 })
      Thread.sleep(500)
      assertEquals("Blocked mode must allow 0 network requests", emptyList<String>(), server.requests.map { it.second })

      // 2. Proxy mode: ONLY GET /api/v1/mail/remote-image?* image subresources allowed.
      server.reset()
      measurements.clear()
      scenario.onActivity { activity ->
        val policy = MailHtmlSecurityPolicy(
          mode = MailHtmlFirewallMode.PROXY,
          allowedProxyOrigin = origin,
          allowedProxyPath = "/api/v1/mail/remote-image",
          allowedProxyPrefix = "$origin/api/v1/mail/remote-image?",
        )
        val html = """
          <!DOCTYPE html><html><head>
            <link rel="stylesheet" href="$origin/api/v1/mail/remote-image?u=css"/>
          </head><body>
            <p>Proxy mode</p>
            <img src="$origin/api/v1/mail/remote-image?u=allowed&amp;sig=1"/>
            <img src="$origin/api/v1/mail/messages/msg_1"/>
            <img src="$origin/other.png"/>
            <iframe src="$origin/api/v1/mail/remote-image?u=frame"></iframe>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument("android-fw-proxy", html, policy)
      }
      assertNotNull(waitForMeasurement(measurements) { it.height >= 64.0 })
      Thread.sleep(600)
      assertEquals(
        "Proxy mode must allow ONLY /api/v1/mail/remote-image?* image subresources",
        listOf("/api/v1/mail/remote-image?u=allowed&sig=1"),
        server.requests.map { it.second },
      )

      // 3. Direct mode: ONLY http(s) image subresources allowed; CSS/JS/iframe blocked.
      server.reset()
      measurements.clear()
      scenario.onActivity { activity ->
        val policy = MailHtmlSecurityPolicy(
          mode = MailHtmlFirewallMode.DIRECT,
          allowDirectImages = true,
        )
        val html = """
          <!DOCTYPE html><html><head>
            <link rel="stylesheet" href="$origin/direct-blocked.css"/>
            <script src="$origin/direct-blocked.js"></script>
          </head><body>
            <p>Direct mode</p>
            <img src="$origin/direct-hero.png"/>
            <iframe src="$origin/direct-frame.html"></iframe>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument("android-fw-direct", html, policy)
      }
      assertNotNull(waitForMeasurement(measurements) { it.height >= 64.0 })
      Thread.sleep(600)
      assertEquals(
        "Direct mode must allow ONLY image subresources",
        listOf("/direct-hero.png"),
        server.requests.map { it.second },
      )
    } finally {
      scenario.close()
    }
  }

  @Test
  fun provesLinkInterceptionNeverNavigatesInsideWebView() {
    val intercepted = CopyOnWriteArrayList<Pair<String, String>>()
    val measurements = CopyOnWriteArrayList<MailHtmlContentSizeMeasurement>()
    val scenario = ActivityScenario.launch(MailHtmlTestHostActivity::class.java)
    try {
      scenario.onActivity { activity ->
        activity.webView.listener = object : MailHtmlCoreWebViewListener {
          override fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement) {
            activity.applyMeasuredHeightDp(measurement.height)
            measurements.add(measurement)
          }
          override fun onZoomChanged(zoomScale: Double, isZoomed: Boolean) {}
          override fun onLinkIntercepted(url: String, scheme: String) {
            intercepted.add(url to scheme)
          }
          override fun onLoadError(message: String) {}
        }
        val html = """
          <!DOCTYPE html><html><body>
            <a href="https://outpost.example/article">Article</a>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument(
          "android-links",
          html,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      assertNotNull(waitForMeasurement(measurements) { it.height >= 64.0 })

      scenario.onActivity { activity ->
        val client = activity.webView.webViewClient
        fun fakeRequest(url: String): WebResourceRequest = object : WebResourceRequest {
          override fun getUrl(): Uri = Uri.parse(url)
          override fun isForMainFrame(): Boolean = true
          override fun isRedirect(): Boolean = false
          override fun hasGesture(): Boolean = true
          override fun getMethod(): String = "GET"
          override fun getRequestHeaders(): MutableMap<String, String> = mutableMapOf()
        }

        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("https://outpost.example/article")))
        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("mailto:alice@example.com")))
        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("tel:+15550199")))
        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("javascript:alert(1)")))
        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("file:///etc/passwd")))
        assertTrue(client.shouldOverrideUrlLoading(activity.webView, fakeRequest("data:text/html,hi")))

        // WebView stays strictly at about:blank.
        assertEquals("about:blank", activity.webView.url)
      }

      assertEquals(
        listOf(
          "https://outpost.example/article" to "https",
          "mailto:alice@example.com" to "mailto",
          "tel:+15550199" to "tel",
        ),
        intercepted.toList(),
      )
    } finally {
      scenario.close()
    }
  }

  @Test
  fun provesFiveCaseRealNewsletterGateCorpusOnAndroidEmulator() {
    val origin = "http://127.0.0.1:${server.port}"
    val measurements = CopyOnWriteArrayList<MailHtmlContentSizeMeasurement>()
    val scenario = ActivityScenario.launch(MailHtmlTestHostActivity::class.java)

    try {
      scenario.onActivity { activity ->
        activity.webView.listener = object : MailHtmlCoreWebViewListener {
          override fun onContentSizeMeasured(measurement: MailHtmlContentSizeMeasurement) {
            activity.applyMeasuredHeightDp(measurement.height)
            measurements.add(measurement)
          }
          override fun onZoomChanged(zoomScale: Double, isZoomed: Boolean) {}
          override fun onLinkIntercepted(url: String, scheme: String) {}
          override fun onLoadError(message: String) {}
        }
      }

      // Case (a): Short 2-line email
      measurements.clear()
      scenario.onActivity { activity ->
        val shortHtml = """
          <!DOCTYPE html><html><head><meta charset="utf-8"/>
          <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:sans-serif;font-size:16px;line-height:1.4}</style>
          </head><body>
            <p>Hi team, quick check-in for tomorrow's launch.</p>
            <p>Thanks, Alex</p>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument(
          "android-corpus-a",
          shortHtml,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      val caseA = waitForMeasurement(measurements) { it.height >= 64.0 }
      assertNotNull("Case A measurement missing", caseA)
      Thread.sleep(400)
      val finalA = measurements.last()
      assertTrue("Short 2-line email should hug height (<300dp), got ${finalA.height}", finalA.height in 64.0..300.0)
      assertFalse(finalA.isPotentiallyClipped)
      scenario.onActivity { activity ->
        assertFalse(activity.webView.isVerticalScrollBarEnabled)
        Log.i(TAG, "GATE1_ANDROID_CASE_A: width=${finalA.width} height=${finalA.height} naturalWidth=${finalA.naturalWidth} naturalHeight=${finalA.naturalHeight} baseScale=${finalA.baseScale} clipped=${finalA.isPotentiallyClipped} nestedScroll=${activity.webView.isVerticalScrollBarEnabled}")
      }

      // Case (b): Wide multi-column newsletter table (900px fixed width)
      measurements.clear()
      scenario.onActivity { activity ->
        val wideHtml = """
          <!DOCTYPE html><html><head><meta charset="utf-8"/>
          <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:0;font-family:sans-serif}</style>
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
        """.trimIndent()
        activity.webView.loadDocument(
          "android-corpus-b",
          wideHtml,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      assertNotNull(waitForMeasurement(measurements) { it.height >= 100.0 })
      Thread.sleep(600)
      val finalB = measurements.last()
      scenario.onActivity { activity ->
        val hRange = activity.webView.readHorizontalScrollRangePx()
        val vRange = activity.webView.readVerticalScrollRangePx()
        Log.i(TAG, "GATE1_ANDROID_CASE_B: width=${finalB.width} height=${finalB.height} naturalWidth=${finalB.naturalWidth} naturalHeight=${finalB.naturalHeight} baseScale=${finalB.baseScale} hScrollRangePx=$hRange viewWidthPx=${activity.webView.width} vScrollRangePx=$vRange viewHeightPx=${activity.webView.height} clipped=${finalB.isPotentiallyClipped} reason=${finalB.clippedReason} nestedScroll=${activity.webView.isVerticalScrollBarEnabled}")
      }
      assertFalse("Case B unexpectedly clipped: $finalB; all=$measurements", finalB.isPotentiallyClipped)

      // Case (c): Newsletter with slow/lazy images (served with 350ms delay via proxy policy)
      val tallBmp = Bitmap.createBitmap(360, 480, Bitmap.Config.ARGB_8888)
      Canvas(tallBmp).drawColor(Color.rgb(32, 120, 220))
      val pngOut = ByteArrayOutputStream()
      tallBmp.compress(Bitmap.CompressFormat.PNG, 100, pngOut)
      val tallPngBytes = pngOut.toByteArray()

      server.reset()
      server.handler = { _, target ->
        if (target.contains("slow-hero")) {
          Triple(200, "image/png", tallPngBytes to 350L)
        } else {
          Triple(200, "image/png", LoopbackHttpTestServer.SAMPLE_PNG to 0L)
        }
      }

      measurements.clear()
      scenario.onActivity { activity ->
        val policy = MailHtmlSecurityPolicy(
          mode = MailHtmlFirewallMode.PROXY,
          allowedProxyOrigin = origin,
          allowedProxyPath = "/api/v1/mail/remote-image",
          allowedProxyPrefix = "$origin/api/v1/mail/remote-image?",
        )
        val slowHtml = """
          <!DOCTYPE html><html><head><meta charset="utf-8"/>
          <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:sans-serif}img{display:block;max-width:100%;height:auto}</style>
          </head><body>
            <h1>Slow Image Digest</h1>
            <p>Before slow image</p>
            <img src="$origin/api/v1/mail/remote-image?u=slow-hero-1&amp;sig=1" alt="Slow hero 1"/>
            <img src="$origin/api/v1/mail/remote-image?u=slow-hero-2&amp;sig=2" loading="lazy" alt="Slow hero 2"/>
            <p>Footer after slow images</p>
          </body></html>
        """.trimIndent()
        activity.webView.loadDocument("android-corpus-c", slowHtml, policy)
      }
      val caseC = waitForMeasurement(measurements, timeoutMs = 10_000L) { it.height >= 900.0 }
      assertNotNull("Slow/lazy images must expand Android WebView height >= 900dp; measurements=$measurements", caseC)
      val finalC = measurements.last()
      assertFalse(finalC.isPotentiallyClipped)
      scenario.onActivity { activity ->
        Log.i(TAG, "GATE1_ANDROID_CASE_C: width=${finalC.width} height=${finalC.height} naturalWidth=${finalC.naturalWidth} naturalHeight=${finalC.naturalHeight} baseScale=${finalC.baseScale} clipped=${finalC.isPotentiallyClipped} nestedScroll=${activity.webView.isVerticalScrollBarEnabled}")
      }

      // Case (d): Very tall newsletter (70 sections, >5000dp)
      measurements.clear()
      val sections = buildString {
        for (i in 1..70) {
          append("<section style=\"padding:16px 0;border-bottom:1px solid #ddd\"><h3>Story #$i</h3><p>Long-form newsletter summary paragraph for section $i ensuring realistic vertical cadence.</p></section>")
        }
      }
      scenario.onActivity { activity ->
        val tallHtml = """
          <!DOCTYPE html><html><head><meta charset="utf-8"/>
          <style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:sans-serif}</style>
          </head><body>$sections<p id="final-line">END_OF_TALL_NEWSLETTER</p></body></html>
        """.trimIndent()
        activity.webView.loadDocument(
          "android-corpus-d",
          tallHtml,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      val caseD = waitForMeasurement(measurements, timeoutMs = 10_000L) { it.height >= 5000.0 }
      assertNotNull("Very tall newsletter must measure >= 5000dp; measurements=$measurements", caseD)
      val finalD = measurements.last()
      assertFalse(finalD.isPotentiallyClipped)
      scenario.onActivity { activity ->
        Log.i(TAG, "GATE1_ANDROID_CASE_D: width=${finalD.width} height=${finalD.height} naturalWidth=${finalD.naturalWidth} naturalHeight=${finalD.naturalHeight} baseScale=${finalD.baseScale} clipped=${finalD.isPotentiallyClipped} nestedScroll=${activity.webView.isVerticalScrollBarEnabled}")
      }

      // Case (e): Near-48 MiB inline-image message (~45.7 MiB raw BMPs -> ~61 MiB base64 data: HTML!)
      // Build in an isolated helper scope so the StringBuilder is GC-eligible before loadDocument.
      measurements.clear()
      val tileCount = 16 // 16 * 2.86 MiB = 45.7 MiB raw -> 61.0 MiB base64 HTML!
      var hugeHtml: String? = buildNear48MiBInlineHtml(tileCount)
      val payloadMiB = hugeHtml!!.length.toDouble() / (1024.0 * 1024.0)
      assertTrue("Case (e) payload must exceed 60 MiB, got $payloadMiB", payloadMiB > 60.0)
      System.gc()

      scenario.onActivity { activity ->
        // Mirror MailHtmlReader resetting height to MIN_MAIL_HTML_HEIGHT (64dp) on document change.
        activity.applyMeasuredHeightDp(MailHtmlCoreWebView.MIN_HEIGHT_DP)
        activity.webView.loadDocument(
          "android-corpus-e",
          hugeHtml!!,
          MailHtmlSecurityPolicy(mode = MailHtmlFirewallMode.BLOCKED),
        )
      }
      hugeHtml = null
      val caseE = waitForMeasurement(measurements, timeoutMs = 25_000L) { it.height >= 5000.0 && it.height < 8000.0 }
      assertNotNull("Near-48 MiB inline image message must render and size cleanly (~6000dp); measurements=$measurements", caseE)
      val finalE = measurements.last()
      assertFalse(finalE.isPotentiallyClipped)
      scenario.onActivity { activity ->
        Log.i(TAG, "GATE1_ANDROID_CASE_E: payloadMiB=${"%.2f".format(payloadMiB)} tiles=$tileCount width=${finalE.width} height=${finalE.height} naturalWidth=${finalE.naturalWidth} naturalHeight=${finalE.naturalHeight} baseScale=${finalE.baseScale} clipped=${finalE.isPotentiallyClipped} nestedScroll=${activity.webView.isVerticalScrollBarEnabled}")
      }
    } finally {
      scenario.close()
    }
  }

  private fun buildNear48MiBInlineHtml(tileCount: Int): String {
    val tileW = 1024
    val tileH = 975 // 1024 * 975 * 3 = 2,995,200 bytes (~2.86 MiB raw -> ~3.81 MiB base64 each)
    val tilePixels = tileW * tileH * 3
    val tileBmp = ByteArray(54 + tilePixels)
    tileBmp[0] = 0x42; tileBmp[1] = 0x4D
    ByteBuffer.wrap(tileBmp, 2, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(tileBmp.size)
    ByteBuffer.wrap(tileBmp, 10, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(54)
    ByteBuffer.wrap(tileBmp, 14, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(40)
    ByteBuffer.wrap(tileBmp, 18, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(tileW)
    ByteBuffer.wrap(tileBmp, 22, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(tileH)
    ByteBuffer.wrap(tileBmp, 26, 2).order(ByteOrder.LITTLE_ENDIAN).putShort(1)
    ByteBuffer.wrap(tileBmp, 28, 2).order(ByteOrder.LITTLE_ENDIAN).putShort(24)
    ByteBuffer.wrap(tileBmp, 34, 4).order(ByteOrder.LITTLE_ENDIAN).putInt(tilePixels)
    val tileBase64 = Base64.encodeToString(tileBmp, Base64.NO_WRAP)

    val sb = StringBuilder(65 * 1024 * 1024)
    sb.append("<!DOCTYPE html><html><head><meta charset=\"utf-8\"/><meta name=\"viewport\" content=\"width=device-width\"/>")
    sb.append("<style>:root{color-scheme:light}html{background:#fff;color:#000}body{margin:0;padding:16px;font-family:sans-serif}img{display:block;max-width:100%;height:auto;margin-bottom:8px}</style>")
    sb.append("</head><body><h2>Near-48 MiB Inline Image Boundary Test</h2>")
    for (i in 1..tileCount) {
      sb.append("<img src=\"data:image/bmp;base64,")
      sb.append(tileBase64)
      sb.append("\" alt=\"Inline BMP #")
      sb.append(i)
      sb.append("\"/>")
    }
    sb.append("<p>After huge inline images</p></body></html>")
    return sb.toString()
  }
}

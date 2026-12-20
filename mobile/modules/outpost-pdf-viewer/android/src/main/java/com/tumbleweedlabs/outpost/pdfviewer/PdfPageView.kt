package com.tumbleweedlabs.outpost.pdfviewer

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.RectF
import android.graphics.pdf.PdfRenderer
import android.os.Handler
import android.os.Looper
import android.os.ParcelFileDescriptor
import android.view.GestureDetector
import android.view.MotionEvent
import android.view.View
import java.io.IOException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger
import kotlin.math.abs
import kotlin.math.hypot

/**
 * Draws one PDF page at a time from `android.graphics.pdf.PdfRenderer` with
 * pinch-zoom, pan, double-tap zoom, and horizontal swipes between pages.
 *
 * Every renderer call (open, page render, close) runs on one background thread,
 * because PdfRenderer is not thread-safe and large files are slow to open.
 * Pages are re-rendered at the zoomed size so text stays sharp.
 */
@SuppressLint("ViewConstructor")
class PdfPageView(
  context: Context,
  private val onPageChanged: (page: Int, pageCount: Int) -> Unit
) : View(context) {
  private val renderThread = Executors.newSingleThreadExecutor()
  private val mainHandler = Handler(Looper.getMainLooper())
  private val viewport = PdfViewport()
  private val pagePaint = Paint(Paint.FILTER_BITMAP_FLAG)
  private val paperPaint = Paint().apply { color = Color.WHITE }
  private val pageRect = RectF()

  /** Bumped on every open/close/render request; stale background results are dropped. */
  private val generation = AtomicInteger(0)

  // Touched only on the render thread.
  private var renderer: PdfRenderer? = null
  private var descriptor: ParcelFileDescriptor? = null

  // Touched only on the main thread.
  private var bitmap: Bitmap? = null
  private var destroyed = false
  private var multiTouchGesture = false

  var pageCount = 0
    private set
  var currentPage = 0
    private set

  private val pinch = PinchTracker(minSpan = PINCH_MIN_SPAN_DP * resources.displayMetrics.density)

  private val gestureDetector = GestureDetector(context, object : GestureDetector.SimpleOnGestureListener() {
    override fun onDown(e: MotionEvent) = true

    override fun onScroll(e1: MotionEvent?, e2: MotionEvent, distanceX: Float, distanceY: Float): Boolean {
      if (viewport.isZoomed) {
        viewport.panBy(-distanceX, -distanceY)
        parent?.requestDisallowInterceptTouchEvent(true)
        invalidate()
        return true
      }
      // Keep a horizontal page swipe from being taken by a scrolling parent.
      if (abs(distanceX) > abs(distanceY)) parent?.requestDisallowInterceptTouchEvent(true)
      return false
    }

    override fun onFling(e1: MotionEvent?, e2: MotionEvent, velocityX: Float, velocityY: Float): Boolean {
      // Lifting fingers at the end of a pinch reads as a fling; never turn the page for it.
      if (multiTouchGesture || pinch.active || viewport.isZoomed) return false
      if (abs(velocityX) < abs(velocityY) || abs(velocityX) < MIN_FLING_VELOCITY) return false
      showPage(if (velocityX < 0) currentPage + 1 else currentPage - 1)
      return true
    }

    override fun onDoubleTap(e: MotionEvent): Boolean {
      if (viewport.isZoomed) viewport.reset() else viewport.zoomBy(DOUBLE_TAP_ZOOM, e.x, e.y)
      invalidate()
      renderCurrentPage()
      return true
    }
  })

  /**
   * Opens the PDF from [openDescriptor] on the render thread. Calls [onOpened] with the
   * page count (before the first page-change callback) or [onFailed] on the main thread.
   */
  fun open(
    openDescriptor: () -> ParcelFileDescriptor,
    initialPage: Int,
    onOpened: (pageCount: Int) -> Unit,
    onFailed: (code: String, message: String) -> Unit
  ) {
    if (destroyed) return
    val token = generation.incrementAndGet()
    clearBitmap()
    renderThread.execute {
      closeRendererOnRenderThread()
      var fd: ParcelFileDescriptor? = null
      val outcome: Result<Int> = try {
        fd = openDescriptor()
        val opened = PdfRenderer(fd)
        renderer = opened
        descriptor = fd
        Result.success(opened.pageCount)
      } catch (e: SecurityException) {
        runCatching { fd?.close() }
        Result.failure(PdfOpenException("password_protected", e.message ?: "This PDF is password protected."))
      } catch (e: IOException) {
        runCatching { fd?.close() }
        Result.failure(PdfOpenException("unreadable", e.message ?: "This PDF could not be opened."))
      } catch (e: RuntimeException) {
        runCatching { fd?.close() }
        Result.failure(PdfOpenException("unreadable", e.message ?: "This PDF could not be opened."))
      }
      mainHandler.post {
        if (token != generation.get() || destroyed) return@post
        outcome.fold(
          onSuccess = { count ->
            pageCount = count
            onOpened(count)
            showPage(initialPage, force = true)
          },
          onFailure = { error ->
            val failure = error as PdfOpenException
            onFailed(failure.code, failure.message ?: failure.code)
          }
        )
      }
    }
  }

  fun showPage(page: Int, force: Boolean = false) {
    val target = PdfViewport.clampPage(page, pageCount)
    if (!force && target == currentPage) return
    currentPage = target
    viewport.reset()
    renderCurrentPage()
    if (pageCount > 0) onPageChanged(currentPage, pageCount)
  }

  private fun renderCurrentPage() {
    if (destroyed || pageCount <= 0 || width <= 0 || height <= 0) return
    val page = currentPage
    val token = generation.incrementAndGet()
    val targetWidth = width.toFloat()
    val targetHeight = height.toFloat()
    val zoom = viewport.scale
    renderThread.execute {
      if (token != generation.get()) return@execute
      val activeRenderer = renderer ?: return@execute
      var pageWidth = 0f
      var pageHeight = 0f
      val rendered: Bitmap? = try {
        activeRenderer.openPage(page).use { pdfPage ->
          pageWidth = pdfPage.width.toFloat()
          pageHeight = pdfPage.height.toFloat()
          if (pageWidth <= 0f || pageHeight <= 0f) return@use null
          val aspect = pageHeight / pageWidth
          val fitWidth = minOf(targetWidth, targetHeight / aspect)
          renderBitmap(pdfPage, PdfViewport.renderWidth(fitWidth * zoom, aspect), aspect)
        }
      } catch (_: IllegalStateException) {
        null // Renderer closed while this page was queued.
      }
      mainHandler.post {
        if (token != generation.get() || destroyed || rendered == null) {
          rendered?.recycle()
          return@post
        }
        // Viewport state is only touched on the main thread.
        viewport.setSizes(width.toFloat(), height.toFloat(), pageWidth, pageHeight)
        bitmap?.recycle()
        bitmap = rendered
        invalidate()
      }
    }
  }

  /** Renders at [width], halving on memory pressure rather than crashing the render thread. */
  private fun renderBitmap(pdfPage: PdfRenderer.Page, width: Int, aspect: Float): Bitmap? {
    var w = width
    while (w >= MIN_RENDER_WIDTH) {
      try {
        val h = (w * aspect).toInt().coerceAtLeast(1)
        return Bitmap.createBitmap(w, h, Bitmap.Config.ARGB_8888).also { bmp ->
          bmp.eraseColor(Color.WHITE)
          pdfPage.render(bmp, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY)
        }
      } catch (_: OutOfMemoryError) {
        w /= 2
      }
    }
    return null
  }

  override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
    super.onSizeChanged(w, h, oldw, oldh)
    viewport.setSizes(w.toFloat(), h.toFloat(), 0f, 0f)
    renderCurrentPage()
  }

  override fun onDraw(canvas: Canvas) {
    super.onDraw(canvas)
    val bmp = bitmap ?: return
    pageRect.set(
      viewport.translateX,
      viewport.translateY,
      viewport.translateX + viewport.contentWidth(),
      viewport.translateY + viewport.contentHeight()
    )
    canvas.drawRect(pageRect, paperPaint)
    canvas.drawBitmap(bmp, null, pageRect, pagePaint)
  }

  @SuppressLint("ClickableViewAccessibility")
  override fun onTouchEvent(event: MotionEvent): Boolean {
    when (event.actionMasked) {
      MotionEvent.ACTION_DOWN -> {
        multiTouchGesture = false
        // Zoomed in, every drag pans the page, so a scrolling parent must not take it.
        if (viewport.isZoomed) parent?.requestDisallowInterceptTouchEvent(true)
      }
      MotionEvent.ACTION_POINTER_DOWN -> {
        multiTouchGesture = true
        // Claim a pinch as soon as the second finger lands, before a scrolling parent
        // takes the first move.
        parent?.requestDisallowInterceptTouchEvent(true)
        pinch.begin(fingerSpan(event, skipIndex = -1))
      }
      MotionEvent.ACTION_POINTER_UP -> {
        if (event.pointerCount > 2) {
          pinch.begin(fingerSpan(event, skipIndex = event.actionIndex))
        } else {
          finishPinch()
        }
      }
      MotionEvent.ACTION_MOVE -> if (event.pointerCount > 1) {
        pinch.move(fingerSpan(event, skipIndex = -1))?.let { factor ->
          val (focusX, focusY) = fingerFocus(event)
          viewport.zoomBy(factor, focusX, focusY)
          invalidate()
        }
      }
      MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> finishPinch()
    }
    val gestured = gestureDetector.onTouchEvent(event)
    return gestured || pinch.active || super.onTouchEvent(event)
  }

  private fun finishPinch() {
    if (!pinch.active) return
    pinch.end()
    // Re-render at the new zoom so text stays sharp.
    renderCurrentPage()
  }

  /** Distance between the first two fingers still down, skipping one that is lifting. */
  private fun fingerSpan(event: MotionEvent, skipIndex: Int): Float {
    val indices = (0 until event.pointerCount).filter { it != skipIndex }
    if (indices.size < 2) return 0f
    val dx = event.getX(indices[0]) - event.getX(indices[1])
    val dy = event.getY(indices[0]) - event.getY(indices[1])
    return hypot(dx, dy)
  }

  private fun fingerFocus(event: MotionEvent): Pair<Float, Float> {
    var x = 0f
    var y = 0f
    for (i in 0 until event.pointerCount) {
      x += event.getX(i)
      y += event.getY(i)
    }
    return x / event.pointerCount to y / event.pointerCount
  }

  /** Drops the open document (for example when the `uri` prop is cleared). */
  fun close() {
    generation.incrementAndGet()
    pageCount = 0
    currentPage = 0
    clearBitmap()
    if (!destroyed) renderThread.execute { closeRendererOnRenderThread() }
  }

  /** Releases the document, file descriptor and render thread for good. */
  fun destroy() {
    if (destroyed) return
    close()
    destroyed = true
    renderThread.execute { closeRendererOnRenderThread() }
    renderThread.shutdown()
  }

  private fun clearBitmap() {
    bitmap?.recycle()
    bitmap = null
    invalidate()
  }

  private fun closeRendererOnRenderThread() {
    runCatching { renderer?.close() }
    runCatching { descriptor?.close() }
    renderer = null
    descriptor = null
  }

  private class PdfOpenException(val code: String, message: String) : Exception(message)

  private companion object {
    const val MIN_FLING_VELOCITY = 600f
    const val DOUBLE_TAP_ZOOM = 2.5f
    const val PINCH_MIN_SPAN_DP = 8f
    const val MIN_RENDER_WIDTH = 64
  }
}

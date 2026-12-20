package com.tumbleweedlabs.outpost.pdfviewer

import kotlin.math.max
import kotlin.math.min

/**
 * Pure zoom/pan math for one PDF page shown fit-to-width inside a view.
 * Scale 1 means the page fills the view's width; translation is in view pixels.
 */
class PdfViewport(
  val minScale: Float = 1f,
  val maxScale: Float = 5f
) {
  var scale = 1f
    private set
  var translateX = 0f
    private set
  var translateY = 0f
    private set

  private var viewWidth = 0f
  private var viewHeight = 0f
  private var pageAspect = 1.4142f // height / width (A4 until a page loads)

  fun setSizes(viewWidth: Float, viewHeight: Float, pageWidth: Float, pageHeight: Float) {
    this.viewWidth = viewWidth
    this.viewHeight = viewHeight
    if (pageWidth > 0f && pageHeight > 0f) pageAspect = pageHeight / pageWidth
    clamp()
  }

  /** Page size on screen at scale 1 (fit to width; fit to height if the page is taller than the view). */
  fun baseContentWidth(): Float {
    if (viewWidth <= 0f || viewHeight <= 0f) return 0f
    return min(viewWidth, viewHeight / pageAspect)
  }

  fun contentWidth() = baseContentWidth() * scale

  fun contentHeight() = baseContentWidth() * pageAspect * scale

  val isZoomed: Boolean get() = scale > minScale + 0.01f

  /** Zooms by [factor] keeping the point under ([focusX], [focusY]) fixed. */
  fun zoomBy(factor: Float, focusX: Float, focusY: Float) {
    val next = (scale * factor).coerceIn(minScale, maxScale)
    val applied = next / scale
    translateX = focusX - (focusX - translateX) * applied
    translateY = focusY - (focusY - translateY) * applied
    scale = next
    clamp()
  }

  fun panBy(dx: Float, dy: Float) {
    translateX += dx
    translateY += dy
    clamp()
  }

  fun reset() {
    scale = minScale
    translateX = 0f
    translateY = 0f
    clamp()
  }

  /** Keeps the page centered when smaller than the view and its edges inside the view otherwise. */
  private fun clamp() {
    val cw = contentWidth()
    val ch = contentHeight()
    translateX = if (cw <= viewWidth) (viewWidth - cw) / 2f else translateX.coerceIn(viewWidth - cw, 0f)
    translateY = if (ch <= viewHeight) (viewHeight - ch) / 2f else translateY.coerceIn(viewHeight - ch, 0f)
  }

  companion object {
    /** Bitmap width to render so zoomed text stays sharp without exceeding [maxPixels]. */
    fun renderWidth(contentWidth: Float, pageAspect: Float, maxPixels: Long = 8L * 1024 * 1024): Int {
      if (contentWidth <= 0f) return 1
      val byArea = kotlin.math.sqrt(maxPixels / max(pageAspect, 0.01f).toDouble()).toFloat()
      return max(1, min(contentWidth, byArea).toInt())
    }

    fun clampPage(page: Int, pageCount: Int): Int = if (pageCount <= 0) 0 else page.coerceIn(0, pageCount - 1)
  }
}

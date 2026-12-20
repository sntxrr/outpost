package com.tumbleweedlabs.outpost.pdfviewer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class PdfViewportTest {
  private fun portrait(): PdfViewport = PdfViewport().apply {
    // 1000x2000 view, US Letter page (612x792 pt).
    setSizes(1000f, 2000f, 612f, 792f)
  }

  @Test
  fun fitsThePageToTheViewWidthAndCentersItVertically() {
    val vp = portrait()
    assertEquals(1000f, vp.contentWidth(), 0.5f)
    assertEquals(1000f * 792f / 612f, vp.contentHeight(), 0.5f)
    assertEquals(0f, vp.translateX, 0.01f)
    assertEquals((2000f - vp.contentHeight()) / 2f, vp.translateY, 0.5f)
    assertFalse(vp.isZoomed)
  }

  @Test
  fun fitsAWidePageInsideAShortView() {
    val vp = PdfViewport().apply { setSizes(1000f, 400f, 612f, 792f) }
    assertEquals(400f, vp.contentHeight(), 0.5f)
  }

  @Test
  fun zoomKeepsTheFocusPointUnderTheFingersAndClampsScale() {
    val vp = portrait()
    val focusX = 300f
    val focusY = 900f
    val pageXBefore = (focusX - vp.translateX) / vp.scale
    vp.zoomBy(2f, focusX, focusY)
    assertEquals(2f, vp.scale, 0.001f)
    assertEquals(pageXBefore, (focusX - vp.translateX) / vp.scale, 0.5f)
    assertTrue(vp.isZoomed)

    vp.zoomBy(100f, focusX, focusY)
    assertEquals(5f, vp.scale, 0.001f)
    vp.zoomBy(0.0001f, focusX, focusY)
    assertEquals(1f, vp.scale, 0.001f)
  }

  @Test
  fun panningNeverShowsPastThePageEdges() {
    val vp = portrait()
    vp.zoomBy(3f, 500f, 1000f)
    vp.panBy(10_000f, 10_000f)
    assertEquals(0f, vp.translateX, 0.01f)
    assertEquals(0f, vp.translateY, 0.01f)
    vp.panBy(-100_000f, -100_000f)
    assertEquals(1000f - vp.contentWidth(), vp.translateX, 0.5f)
    assertEquals(2000f - vp.contentHeight(), vp.translateY, 0.5f)
  }

  @Test
  fun renderWidthIsCappedByMemoryBudgetAndPagesAreClamped() {
    assertEquals(1000, PdfViewport.renderWidth(1000f, 1.29f))
    val capped = PdfViewport.renderWidth(50_000f, 1.29f)
    assertTrue(capped.toLong() * (capped * 1.29f).toLong() <= 8L * 1024 * 1024)
    assertEquals(0, PdfViewport.clampPage(-3, 10))
    assertEquals(9, PdfViewport.clampPage(42, 10))
    assertEquals(0, PdfViewport.clampPage(4, 0))
  }
}

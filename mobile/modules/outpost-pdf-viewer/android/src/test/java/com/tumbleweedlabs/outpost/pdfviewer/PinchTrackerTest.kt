package com.tumbleweedlabs.outpost.pdfviewer

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Test

class PinchTrackerTest {
  @Test
  fun zoomsFromTheFirstMovementEvenWhenTheFingersStartClose() {
    val pinch = PinchTracker(minSpan = 20f)
    pinch.begin(40f)
    assertEquals(1.5f, pinch.move(60f)!!, 0.0001f)
    assertEquals(2f, pinch.move(120f)!!, 0.0001f)
    assertEquals(0.5f, pinch.move(60f)!!, 0.0001f)
  }

  @Test
  fun ignoresSpansTooSmallToMeasureAndRestartsWhenFingersChange() {
    val pinch = PinchTracker(minSpan = 20f)
    pinch.begin(5f)
    assertNull("fingers nearly touching", pinch.move(10f))
    assertNull("first measurable span only sets the baseline", pinch.move(30f))
    assertEquals(2f, pinch.move(60f)!!, 0.0001f)

    // A third finger lands or one lifts: measure from the new span, no jump.
    pinch.begin(200f)
    assertEquals(1.1f, pinch.move(220f)!!, 0.0001f)
    assertNull("no change", pinch.move(220f))

    pinch.end()
    assertFalse(pinch.active)
    assertNull("a move after the pinch ended only starts a new baseline", pinch.move(300f))
  }
}

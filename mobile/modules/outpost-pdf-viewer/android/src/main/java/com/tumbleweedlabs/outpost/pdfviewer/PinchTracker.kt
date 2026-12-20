package com.tumbleweedlabs.outpost.pdfviewer

import kotlin.math.abs

/**
 * Turns the distance between two fingers into zoom steps.
 *
 * Android's `ScaleGestureDetector` ignores a pinch until the fingers are
 * `config_minScalingSpan` apart (27 mm on stock Android), so a pinch that starts with
 * the fingers close together does nothing for most of its travel. This scales from the
 * first measurable movement instead.
 */
class PinchTracker(private val minSpan: Float) {
  var active = false
    private set
  private var lastSpan = 0f

  /** Starts (or restarts, when a finger is added or lifted) measuring from [span]. */
  fun begin(span: Float) {
    active = true
    lastSpan = span
  }

  fun end() {
    active = false
    lastSpan = 0f
  }

  /** The zoom factor since the last step, or null when there is nothing to apply. */
  fun move(span: Float): Float? {
    if (!active) {
      begin(span)
      return null
    }
    val previous = lastSpan
    lastSpan = span
    // Fingers this close give a span too noisy to divide by.
    if (span < minSpan || previous < minSpan) return null
    val factor = span / previous
    return if (abs(factor - 1f) < MIN_STEP) null else factor
  }

  private companion object {
    const val MIN_STEP = 0.001f
  }
}

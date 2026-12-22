package com.tumbleweedlabs.outpost.authstore

/**
 * Narrow window flag target so [ScreenPrivacyFlagController] can be verified on the JVM
 * without requiring an Android emulator or Robolectric.
 */
interface WindowFlagTarget {
  fun addFlags(flags: Int)
  fun clearFlags(flags: Int)
}

/**
 * Manages Android's `WindowManager.LayoutParams.FLAG_SECURE` for optional App Lock privacy
 * protection (#1239): hides the app preview in Android Recents and blocks screenshots while
 * App Lock is enabled, re-applying across Activity attachment/recreation and clearing on
 * disable or sign-out wipe.
 */
class ScreenPrivacyFlagController(
  private val secureFlag: Int = FLAG_SECURE
) {
  companion object {
    /** Matches `android.view.WindowManager.LayoutParams.FLAG_SECURE`. */
    const val FLAG_SECURE: Int = 0x00002000
  }

  private var enabled: Boolean = false

  @Synchronized
  fun isEnabled(): Boolean = enabled

  @Synchronized
  fun setEnabled(enabled: Boolean, target: WindowFlagTarget?): Boolean {
    this.enabled = enabled
    if (target == null) {
      return false
    }
    applyLocked(target)
    return true
  }

  @Synchronized
  fun applyToWindow(target: WindowFlagTarget?) {
    if (target == null) {
      return
    }
    applyLocked(target)
  }

  @Synchronized
  fun reset(target: WindowFlagTarget?) {
    this.enabled = false
    if (target != null) {
      target.clearFlags(secureFlag)
    }
  }

  private fun applyLocked(target: WindowFlagTarget) {
    if (enabled) {
      target.addFlags(secureFlag)
    } else {
      target.clearFlags(secureFlag)
    }
  }
}

package com.tumbleweedlabs.outpost.authstore

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakeWindowFlagTarget : WindowFlagTarget {
  var flags: Int = 0
    private set
  val calls = mutableListOf<String>()

  override fun addFlags(flags: Int) {
    this.flags = this.flags or flags
    calls.add("add:$flags")
  }

  override fun clearFlags(flags: Int) {
    this.flags = this.flags and flags.inv()
    calls.add("clear:$flags")
  }

  fun hasSecureFlag(): Boolean = (flags and ScreenPrivacyFlagController.FLAG_SECURE) != 0
}

class ScreenPrivacyFlagControllerTest {
  @Test
  fun setEnabledAddsAndClearsFlagSecureOnAttachedWindow() {
    val controller = ScreenPrivacyFlagController()
    val window = FakeWindowFlagTarget()

    assertFalse(controller.isEnabled())
    assertFalse(window.hasSecureFlag())

    assertTrue(controller.setEnabled(true, window))
    assertTrue(controller.isEnabled())
    assertTrue(window.hasSecureFlag())
    assertEquals(listOf("add:${ScreenPrivacyFlagController.FLAG_SECURE}"), window.calls)

    assertTrue(controller.setEnabled(false, window))
    assertFalse(controller.isEnabled())
    assertFalse(window.hasSecureFlag())
    assertEquals(
      listOf(
        "add:${ScreenPrivacyFlagController.FLAG_SECURE}",
        "clear:${ScreenPrivacyFlagController.FLAG_SECURE}"
      ),
      window.calls
    )
  }

  @Test
  fun setEnabledBeforeActivityAttachesReappliesFlagSecureOnForegroundResume() {
    val controller = ScreenPrivacyFlagController()

    assertFalse(controller.setEnabled(true, null))
    assertTrue(controller.isEnabled())

    val firstWindow = FakeWindowFlagTarget()
    controller.applyToWindow(firstWindow)
    assertTrue(firstWindow.hasSecureFlag())

    // Simulated Activity recreation: new Window does not yet carry FLAG_SECURE.
    val recreatedWindow = FakeWindowFlagTarget()
    assertFalse(recreatedWindow.hasSecureFlag())
    controller.applyToWindow(recreatedWindow)
    assertTrue(recreatedWindow.hasSecureFlag())
  }

  @Test
  fun resetDisablesPrivacyStateAndClearsFlagSecure() {
    val controller = ScreenPrivacyFlagController()
    val window = FakeWindowFlagTarget()

    controller.setEnabled(true, window)
    assertTrue(window.hasSecureFlag())

    controller.reset(window)
    assertFalse(controller.isEnabled())
    assertFalse(window.hasSecureFlag())

    // Subsequent Activity foreground resume keeps FLAG_SECURE cleared.
    val nextWindow = FakeWindowFlagTarget()
    nextWindow.addFlags(ScreenPrivacyFlagController.FLAG_SECURE)
    controller.applyToWindow(nextWindow)
    assertFalse(nextWindow.hasSecureFlag())
  }
}

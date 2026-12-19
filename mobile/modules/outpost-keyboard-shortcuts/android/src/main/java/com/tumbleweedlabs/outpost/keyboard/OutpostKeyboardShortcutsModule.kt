package com.tumbleweedlabs.outpost.keyboard

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.ActionMode
import android.view.KeyEvent
import android.view.Menu
import android.view.MenuItem
import android.view.MotionEvent
import android.view.SearchEvent
import android.view.View
import android.view.Window
import android.view.WindowManager
import android.view.accessibility.AccessibilityEvent
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.lang.ref.WeakReference

private class ShortcutWindowCallback(
  val delegate: Window.Callback,
  private val onKeyEvent: (KeyEvent) -> Boolean,
) : Window.Callback {
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (onKeyEvent(event)) {
      return true
    }
    return delegate.dispatchKeyEvent(event)
  }

  override fun dispatchKeyShortcutEvent(event: KeyEvent): Boolean {
    if (onKeyEvent(event)) {
      return true
    }
    return delegate.dispatchKeyShortcutEvent(event)
  }

  override fun dispatchTouchEvent(event: MotionEvent): Boolean = delegate.dispatchTouchEvent(event)
  override fun dispatchTrackballEvent(event: MotionEvent): Boolean = delegate.dispatchTrackballEvent(event)
  override fun dispatchGenericMotionEvent(event: MotionEvent): Boolean = delegate.dispatchGenericMotionEvent(event)
  override fun dispatchPopulateAccessibilityEvent(event: AccessibilityEvent): Boolean =
    delegate.dispatchPopulateAccessibilityEvent(event)
  override fun onCreatePanelView(featureId: Int): View? = delegate.onCreatePanelView(featureId)
  override fun onCreatePanelMenu(featureId: Int, menu: Menu): Boolean = delegate.onCreatePanelMenu(featureId, menu)
  override fun onPreparePanel(featureId: Int, view: View?, menu: Menu): Boolean =
    delegate.onPreparePanel(featureId, view, menu)
  override fun onMenuOpened(featureId: Int, menu: Menu): Boolean = delegate.onMenuOpened(featureId, menu)
  override fun onMenuItemSelected(featureId: Int, item: MenuItem): Boolean =
    delegate.onMenuItemSelected(featureId, item)
  override fun onWindowAttributesChanged(attrs: WindowManager.LayoutParams) = delegate.onWindowAttributesChanged(attrs)
  override fun onContentChanged() = delegate.onContentChanged()
  override fun onWindowFocusChanged(hasFocus: Boolean) = delegate.onWindowFocusChanged(hasFocus)
  override fun onAttachedToWindow() = delegate.onAttachedToWindow()
  override fun onDetachedFromWindow() = delegate.onDetachedFromWindow()
  override fun onPanelClosed(featureId: Int, menu: Menu) = delegate.onPanelClosed(featureId, menu)
  override fun onSearchRequested(): Boolean = delegate.onSearchRequested()
  override fun onSearchRequested(searchEvent: SearchEvent): Boolean = delegate.onSearchRequested(searchEvent)
  override fun onWindowStartingActionMode(callback: ActionMode.Callback): ActionMode? =
    delegate.onWindowStartingActionMode(callback)
  override fun onWindowStartingActionMode(callback: ActionMode.Callback, type: Int): ActionMode? =
    delegate.onWindowStartingActionMode(callback, type)
  override fun onActionModeStarted(mode: ActionMode) = delegate.onActionModeStarted(mode)
  override fun onActionModeFinished(mode: ActionMode) = delegate.onActionModeFinished(mode)
}

class OutpostKeyboardShortcutsModule : Module() {
  private val mainHandler = Handler(Looper.getMainLooper())
  private var attachedActivity: WeakReference<Activity>? = null
  private var installedCallback: ShortcutWindowCallback? = null

  override fun definition() = ModuleDefinition {
    Name("OutpostKeyboardShortcuts")

    Events("onHardwareKeyShortcut")

    OnStartObserving {
      mainHandler.post { attachWindowCallback() }
    }

    OnStopObserving {
      mainHandler.post { detachWindowCallback() }
    }

    OnActivityEntersForeground {
      if (installedCallback != null) {
        mainHandler.post { attachWindowCallback() }
      }
    }

    OnDestroy {
      mainHandler.post { detachWindowCallback() }
    }
  }

  private fun attachWindowCallback() {
    val activity = appContext.currentActivity ?: return
    if (attachedActivity?.get() === activity && installedCallback != null) {
      return
    }
    detachWindowCallback()
    val window = activity.window ?: return
    val currentCallback = window.callback ?: return
    val wrapped = ShortcutWindowCallback(currentCallback) { event -> handleKeyEvent(event) }
    window.callback = wrapped
    attachedActivity = WeakReference(activity)
    installedCallback = wrapped
  }

  private fun detachWindowCallback() {
    val activity = attachedActivity?.get()
    val installed = installedCallback
    if (activity != null && installed != null && activity.window?.callback === installed) {
      activity.window.callback = installed.delegate
    }
    attachedActivity = null
    installedCallback = null
  }

  private fun handleKeyEvent(event: KeyEvent): Boolean {
    if (event.action != KeyEvent.ACTION_DOWN || event.repeatCount > 0) {
      return false
    }
    val hasModifier = event.isCtrlPressed || event.isMetaPressed
    if (!hasModifier || event.isAltPressed || event.isShiftPressed) {
      return false
    }
    if (event.keyCode != KeyEvent.KEYCODE_K) {
      return false
    }
    sendEvent(
      "onHardwareKeyShortcut",
      mapOf(
        "key" to "k",
        "metaKey" to event.isMetaPressed,
        "ctrlKey" to event.isCtrlPressed,
        "altKey" to false,
        "shiftKey" to false,
        "repeat" to false,
      ),
    )
    return true
  }
}

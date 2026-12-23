package com.tumbleweedlabs.outpost.backgroundrefresh

import java.util.concurrent.CopyOnWriteArraySet

object OutpostBackgroundRefreshEventBus {
  private val expirationListeners = CopyOnWriteArraySet<(String) -> Unit>()

  fun addExpirationListener(listener: (String) -> Unit) {
    expirationListeners.add(listener)
  }

  fun removeExpirationListener(listener: (String) -> Unit) {
    expirationListeners.remove(listener)
  }

  fun emitExpired(trigger: String) {
    for (listener in expirationListeners) {
      runCatching { listener(trigger) }
    }
  }
}

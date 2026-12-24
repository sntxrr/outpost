package com.tumbleweedlabs.outpost.push

import android.content.Context

/**
 * Process-wide singleton holder mirroring `OutpostAuthStoreProvider` so
 * `OutpostPushModule`, `OutpostFirebaseMessagingService`, and
 * `OutpostPushHydrationWorker` share one state storage lock, one ECDSA P-256
 * crypto lock, and one `OutpostPushAuthBridge` (with its Kotlin `Mutex`
 * refresh lock) per process.
 */
object OutpostPushProvider {
  @Volatile
  private var stateStorage: FilePushStateStorage? = null

  @Volatile
  private var crypto: OutpostPushCrypto? = null

  @Volatile
  private var authBridge: OutpostPushAuthBridge? = null

  val challengeBuffer: OutpostPushChallengeBuffer = OutpostPushChallengeBuffer()

  fun stateStorage(context: Context): FilePushStateStorage {
    stateStorage?.let { return it }
    synchronized(this) {
      stateStorage?.let { return it }
      return FilePushStateStorage.forContext(context).also { stateStorage = it }
    }
  }

  fun crypto(context: Context): OutpostPushCrypto {
    crypto?.let { return it }
    synchronized(this) {
      crypto?.let { return it }
      return OutpostPushCrypto(
        keyProvider = AndroidKeyStoreDevicePushKeyProvider(),
        stateStorage = stateStorage(context)
      ).also { crypto = it }
    }
  }

  fun authBridge(context: Context): OutpostPushAuthBridge {
    authBridge?.let { return it }
    synchronized(this) {
      authBridge?.let { return it }
      return OutpostPushAuthBridge.forContext(context).also { authBridge = it }
    }
  }
}

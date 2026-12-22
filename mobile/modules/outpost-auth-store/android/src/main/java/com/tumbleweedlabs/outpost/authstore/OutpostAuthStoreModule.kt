package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

class OutpostAuthStoreModule : Module() {
  private val threadIndex = AtomicInteger(1)
  // OutpostAuthStoreCore serializes credential reads/writes/refreshes behind one lock;
  // bounding the pool prevents burst bridge traffic from spawning unbounded OS threads.
  private val executor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
    Thread(runnable, "outpost-auth-store-${threadIndex.getAndIncrement()}").apply {
      isDaemon = true
    }
  }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun getOrCreateStore(): OutpostAuthStoreCore = OutpostAuthStoreProvider.get(context)

  override fun definition() = ModuleDefinition {
    Name("OutpostAuthStore")

    OnDestroy {
      executor.shutdown()
    }

    AsyncFunction("readCredentials") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().readCredentials().toMap())
        } catch (t: Throwable) {
          promise.reject("READ_CREDENTIALS_FAILED", t.message ?: "Failed to read credentials", t)
        }
      }
    }

    AsyncFunction("saveCredentials") { rawRecord: Map<String, Any?>, promise: Promise ->
      executor.execute {
        val record = AuthCredentialRecord.fromMap(rawRecord)
        if (record == null) {
          promise.reject("INVALID_CREDENTIAL_RECORD", "Credential record is missing required fields", null)
          return@execute
        }
        try {
          getOrCreateStore().saveCredentials(record)
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("SAVE_CREDENTIALS_FAILED", t.message ?: "Failed to save credentials", t)
        }
      }
    }

    AsyncFunction("clearCredentials") { promise: Promise ->
      executor.execute {
        try {
          getOrCreateStore().clearCredentials()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("CLEAR_CREDENTIALS_FAILED", t.message ?: "Failed to clear credentials", t)
        }
      }
    }

    AsyncFunction("refresh") { rawOptions: Map<String, Any?>?, promise: Promise ->
      executor.execute {
        try {
          val options = RefreshOptions.fromMap(rawOptions)
          promise.resolve(getOrCreateStore().refresh(options).toMap())
        } catch (t: Throwable) {
          promise.reject("REFRESH_FAILED", t.message ?: "Token refresh failed", t)
        }
      }
    }

    AsyncFunction("getSignInMarker") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().getSignInMarker().toMap())
        } catch (t: Throwable) {
          promise.reject("GET_SIGN_IN_MARKER_FAILED", t.message ?: "Failed to read sign-in marker", t)
        }
      }
    }

    AsyncFunction("hasInstallMarker") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().hasInstallMarker())
        } catch (t: Throwable) {
          promise.reject("HAS_INSTALL_MARKER_FAILED", t.message ?: "Failed to check install marker", t)
        }
      }
    }

    AsyncFunction("writeInstallMarker") { promise: Promise ->
      executor.execute {
        try {
          getOrCreateStore().writeInstallMarker()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("WRITE_INSTALL_MARKER_FAILED", t.message ?: "Failed to write install marker", t)
        }
      }
    }
  }
}

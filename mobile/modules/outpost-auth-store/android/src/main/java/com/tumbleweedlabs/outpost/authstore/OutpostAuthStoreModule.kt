package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors

class OutpostAuthStoreModule : Module() {
  private val executor: ExecutorService = Executors.newCachedThreadPool()

  @Volatile
  private var storeInstance: OutpostAuthStoreCore? = null

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun getOrCreateStore(): OutpostAuthStoreCore {
    storeInstance?.let { return it }
    synchronized(this) {
      storeInstance?.let { return it }
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      val storageDir = File(baseDir, "outpost-auth")
      val created = OutpostAuthStoreCore(
        credentialStorage = EncryptedCredentialStorage(
          storageDir = storageDir,
          cipher = AndroidKeyStoreAuthCipher()
        ),
        signInMarkerStorage = FileSignInMarkerStorage(storageDir),
        installMarkerStorage = FileInstallMarkerStorage(storageDir)
      )
      storeInstance = created
      return created
    }
  }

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

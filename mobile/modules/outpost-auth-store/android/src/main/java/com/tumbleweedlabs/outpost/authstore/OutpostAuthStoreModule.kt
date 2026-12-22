package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import android.view.Window
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.net.URI
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

private class AndroidWindowFlagTarget(
  private val window: Window
) : WindowFlagTarget {
  override fun addFlags(flags: Int) {
    window.addFlags(flags)
  }

  override fun clearFlags(flags: Int) {
    window.clearFlags(flags)
  }
}

class OutpostAuthStoreModule : Module() {
  private val screenPrivacy = ScreenPrivacyFlagController(WindowManager.LayoutParams.FLAG_SECURE)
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

  private fun getIntakeCopier(): DurableIntakeCopier = DurableIntakeCopier(
    intakeRootDir = DurableIntakeCopier.defaultIntakeDir(context),
    source = AndroidContentResolverIntakeSource(context)
  )

  private fun runOnActivityWindow(
    onWindow: (WindowFlagTarget?) -> Unit,
    onDone: (() -> Unit)? = null,
    onError: ((Throwable) -> Unit)? = null
  ) {
    val activity = appContext.currentActivity
    if (activity == null) {
      try {
        onWindow(null)
        onDone?.invoke()
      } catch (t: Throwable) {
        onError?.invoke(t)
      }
      return
    }
    activity.runOnUiThread {
      try {
        val window = activity.window
        onWindow(window?.let { AndroidWindowFlagTarget(it) })
        onDone?.invoke()
      } catch (t: Throwable) {
        onError?.invoke(t)
      }
    }
  }

  override fun definition() = ModuleDefinition {
    Name("OutpostAuthStore")

    OnActivityEntersForeground {
      runOnActivityWindow(
        onWindow = { target -> screenPrivacy.applyToWindow(target) }
      )
    }

    OnDestroy {
      executor.shutdown()
    }

    AsyncFunction("setScreenPrivacyEnabled") { enabled: Boolean, promise: Promise ->
      runOnActivityWindow(
        onWindow = { target -> screenPrivacy.setEnabled(enabled, target) },
        onDone = { promise.resolve(null) },
        onError = { t ->
          promise.reject("SET_SCREEN_PRIVACY_FAILED", t.message ?: "Failed to update FLAG_SECURE", t)
        }
      )
    }

    AsyncFunction("copyContentUriToDurableIntake") { uri: String, promise: Promise ->
      executor.execute {
        try {
          val copied = getIntakeCopier().copyToDurableIntake(uri)
          promise.resolve(copied.toMap())
        } catch (t: Throwable) {
          promise.reject(
            "COPY_CONTENT_URI_FAILED",
            t.message ?: "Failed to copy import file into durable intake storage",
            t
          )
        }
      }
    }

    AsyncFunction("clearDurableIntake") { promise: Promise ->
      executor.execute {
        try {
          getIntakeCopier().clearIntakeDir()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject(
            "CLEAR_DURABLE_INTAKE_FAILED",
            t.message ?: "Failed to clear durable intake storage",
            t
          )
        }
      }
    }

    AsyncFunction("ensureNoBackupDirectory") { rawPath: String, promise: Promise ->
      executor.execute {
        try {
          val baseDir = (context.noBackupFilesDir ?: context.filesDir).canonicalFile
          val resolvedPath = if (rawPath.startsWith("file://")) {
            File(URI.create(rawPath)).canonicalFile
          } else {
            File(rawPath).canonicalFile
          }
          val basePrefix = baseDir.path.trimEnd(File.separatorChar)
          val targetPath = resolvedPath.path
          val insideBase = targetPath == basePrefix || targetPath.startsWith("$basePrefix${File.separator}")
          if (!insideBase) {
            promise.reject(
              "INVALID_NO_BACKUP_PATH",
              "Directory path must reside inside the app's noBackupFilesDir",
              null
            )
            return@execute
          }
          if (!resolvedPath.exists() && !resolvedPath.mkdirs()) {
            promise.reject(
              "ENSURE_NO_BACKUP_DIR_FAILED",
              "Failed to create directory: $targetPath",
              null
            )
            return@execute
          }
          promise.resolve(true)
        } catch (t: Throwable) {
          promise.reject(
            "ENSURE_NO_BACKUP_DIR_FAILED",
            t.message ?: "Failed to create no_backup directory",
            t
          )
        }
      }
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

    AsyncFunction("updateSignInMarkerUserId") { userId: String?, promise: Promise ->
      executor.execute {
        try {
          getOrCreateStore().updateSignInMarkerUserId(userId)
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("UPDATE_SIGN_IN_MARKER_FAILED", t.message ?: "Failed to update sign-in marker userId", t)
        }
      }
    }

    AsyncFunction("getSharedCapabilities") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().getSharedCapabilities()?.toMap())
        } catch (t: Throwable) {
          promise.reject("READ_SHARED_METADATA_FAILED", t.message ?: "Failed to read shared capabilities", t)
        }
      }
    }

    AsyncFunction("setSharedCapabilities") { raw: Map<String, Any?>, promise: Promise ->
      executor.execute {
        val metadata = SharedCapabilitiesMetadata.fromMap(raw)
        if (metadata == null) {
          promise.reject("INVALID_SHARED_METADATA", "Shared capabilities payload is missing required fields", null)
          return@execute
        }
        try {
          getOrCreateStore().setSharedCapabilities(metadata)
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("WRITE_SHARED_METADATA_FAILED", t.message ?: "Failed to write shared capabilities", t)
        }
      }
    }

    AsyncFunction("getSharedAppLock") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().getSharedAppLock().toMap())
        } catch (t: Throwable) {
          promise.reject("READ_SHARED_METADATA_FAILED", t.message ?: "Failed to read shared app lock", t)
        }
      }
    }

    AsyncFunction("setSharedAppLock") { raw: Map<String, Any?>, promise: Promise ->
      executor.execute {
        val metadata = SharedAppLockMetadata.fromMap(raw)
        if (metadata == null) {
          promise.reject("INVALID_SHARED_METADATA", "Shared app lock payload is missing appLockEnabled", null)
          return@execute
        }
        try {
          getOrCreateStore().setSharedAppLock(metadata)
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("WRITE_SHARED_METADATA_FAILED", t.message ?: "Failed to write shared app lock", t)
        }
      }
    }

    AsyncFunction("getSharedDriveFolders") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(getOrCreateStore().getSharedDriveFolderSnapshot()?.toMap())
        } catch (t: Throwable) {
          promise.reject("READ_SHARED_METADATA_FAILED", t.message ?: "Failed to read shared Drive folders", t)
        }
      }
    }

    AsyncFunction("setSharedDriveFolders") { raw: Map<String, Any?>, promise: Promise ->
      executor.execute {
        val snapshot = SharedDriveFolderSnapshot.fromMap(raw)
        if (snapshot == null) {
          promise.reject("INVALID_SHARED_METADATA", "Shared Drive folders payload is missing required fields", null)
          return@execute
        }
        try {
          getOrCreateStore().setSharedDriveFolderSnapshot(snapshot)
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("WRITE_SHARED_METADATA_FAILED", t.message ?: "Failed to write shared Drive folders", t)
        }
      }
    }

    AsyncFunction("clearSharedMetadata") { promise: Promise ->
      executor.execute {
        try {
          getOrCreateStore().clearSharedMetadata()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("CLEAR_SHARED_METADATA_FAILED", t.message ?: "Failed to clear shared metadata", t)
        }
      }
    }

    AsyncFunction("clearShareHandoff") { promise: Promise ->
      executor.execute {
        try {
          getOrCreateStore().clearShareHandoff()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("CLEAR_SHARE_HANDOFF_FAILED", t.message ?: "Failed to clear share hand-off directory", t)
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

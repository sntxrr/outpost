package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import android.view.Window
import android.view.WindowManager
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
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
  private val fileThreadIndex = AtomicInteger(1)
  // OutpostAuthStoreCore serializes credential reads/writes/refreshes behind one lock;
  // bounding the pool prevents burst bridge traffic from spawning unbounded OS threads.
  private val executor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
    Thread(runnable, "outpost-auth-store-${threadIndex.getAndIncrement()}").apply {
      isDaemon = true
    }
  }
  // Dedicated executor for local no_backup filesystem operations so a slow network
  // token refresh holding the credential lock can never stall startup storage or file I/O.
  private val fileExecutor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
    Thread(runnable, "outpost-nobackup-fs-${fileThreadIndex.getAndIncrement()}").apply {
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

  private fun getNoBackupFileStore(): NoBackupFileStore = NoBackupFileStore(
    baseDir = context.noBackupFilesDir ?: context.filesDir,
    allowedTransferPeerDirs = listOfNotNull(context.filesDir, context.cacheDir)
  )

  private fun rejectNoBackupError(
    promise: Promise,
    fallbackCode: String,
    fallbackMessage: String,
    error: Throwable
  ) {
    if (error is NoBackupPathException) {
      promise.reject("INVALID_NO_BACKUP_PATH", error.message ?: "Path must reside inside noBackupFilesDir", error)
    } else {
      promise.reject(fallbackCode, error.message ?: fallbackMessage, error)
    }
  }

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
      fileExecutor.shutdown()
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
      fileExecutor.execute {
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
      fileExecutor.execute {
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

    AsyncFunction("getNoBackupBaseDir") { promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().getBaseDirUri())
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "GET_NO_BACKUP_BASE_DIR_FAILED", "Failed to resolve no_backup base directory", t)
        }
      }
    }

    AsyncFunction("ensureNoBackupDirectory") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().ensureDir(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "ENSURE_NO_BACKUP_DIR_FAILED", "Failed to create no_backup directory", t)
        }
      }
    }

    AsyncFunction("readNoBackupText") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().readText(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "READ_NO_BACKUP_TEXT_FAILED", "Failed to read no_backup text file", t)
        }
      }
    }

    AsyncFunction("writeNoBackupText") { rawPath: String, content: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().writeText(rawPath, content)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "WRITE_NO_BACKUP_TEXT_FAILED", "Failed to write no_backup text file", t)
        }
      }
    }

    AsyncFunction("readNoBackupBytes") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().readBytesBase64(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "READ_NO_BACKUP_BYTES_FAILED", "Failed to read no_backup binary file", t)
        }
      }
    }

    AsyncFunction("writeNoBackupBytes") { rawPath: String, base64Content: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().writeBytesBase64(rawPath, base64Content)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "WRITE_NO_BACKUP_BYTES_FAILED", "Failed to write no_backup binary file", t)
        }
      }
    }

    AsyncFunction("noBackupExists") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().exists(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "NO_BACKUP_EXISTS_FAILED", "Failed to check no_backup path existence", t)
        }
      }
    }

    AsyncFunction("removeNoBackupPath") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().remove(rawPath)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "REMOVE_NO_BACKUP_PATH_FAILED", "Failed to remove no_backup path", t)
        }
      }
    }

    AsyncFunction("removeNoBackupIfEmptyDir") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().removeIfEmptyDir(rawPath)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "REMOVE_NO_BACKUP_EMPTY_DIR_FAILED", "Failed to remove empty no_backup directory", t)
        }
      }
    }

    AsyncFunction("clearNoBackupDirContents") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().clearDirContents(rawPath)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "CLEAR_NO_BACKUP_DIR_FAILED", "Failed to clear no_backup directory contents", t)
        }
      }
    }

    AsyncFunction("getNoBackupSizeBytes") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().sizeBytes(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "NO_BACKUP_SIZE_BYTES_FAILED", "Failed to compute no_backup size", t)
        }
      }
    }

    AsyncFunction("listNoBackupFiles") { rawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          promise.resolve(getNoBackupFileStore().listFiles(rawPath))
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "LIST_NO_BACKUP_FILES_FAILED", "Failed to list no_backup files", t)
        }
      }
    }

    AsyncFunction("copyNoBackupFile") { srcRawPath: String, destRawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().copyFile(srcRawPath, destRawPath)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "COPY_NO_BACKUP_FILE_FAILED", "Failed to copy no_backup file", t)
        }
      }
    }

    AsyncFunction("moveNoBackupFile") { srcRawPath: String, destRawPath: String, promise: Promise ->
      fileExecutor.execute {
        try {
          getNoBackupFileStore().moveFile(srcRawPath, destRawPath)
          promise.resolve(null)
        } catch (t: Throwable) {
          rejectNoBackupError(promise, "MOVE_NO_BACKUP_FILE_FAILED", "Failed to move no_backup file", t)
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

package com.tumbleweedlabs.outpost.authstore

import android.content.Context
import java.io.File

/**
 * One [OutpostAuthStoreCore] per process. Its in-process lock is what serializes
 * refresh-token rotation on Android, so every caller (the JS module and native
 * background transfers in `outpost-tus`) must share this instance.
 */
object OutpostAuthStoreProvider {
  @Volatile
  private var instance: OutpostAuthStoreCore? = null

  fun get(context: Context): OutpostAuthStoreCore {
    instance?.let { return it }
    synchronized(this) {
      instance?.let { return it }
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      val storageDir = File(baseDir, "outpost-auth")
      val sharedMetadataDir = File(baseDir, FileSharedMetadataStorage.DIRECTORY_NAME)
      val shareHandoffDir = File(baseDir, FileSharedMetadataStorage.SHARE_HANDOFF_DIRECTORY_NAME)
      val created = OutpostAuthStoreCore(
        credentialStorage = EncryptedCredentialStorage(
          storageDir = storageDir,
          cipher = AndroidKeyStoreAuthCipher()
        ),
        signInMarkerStorage = FileSignInMarkerStorage(storageDir),
        installMarkerStorage = FileInstallMarkerStorage(storageDir),
        sharedMetadataStorage = FileSharedMetadataStorage(
          storageDir = sharedMetadataDir,
          shareHandoffDir = shareHandoffDir
        )
      )
      instance = created
      return created
    }
  }
}

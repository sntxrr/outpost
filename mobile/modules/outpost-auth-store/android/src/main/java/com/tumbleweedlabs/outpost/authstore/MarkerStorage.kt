package com.tumbleweedlabs.outpost.authstore

import org.json.JSONObject
import java.io.File

interface SignInMarkerStorage {
  fun read(): SignInMarker
  fun write(marker: SignInMarker)
  fun clear()
}

interface InstallMarkerStorage {
  fun exists(): Boolean
  fun write()
}

/**
 * Persists the non-secret shared sign-in marker (ADR-0036) in backup-excluded
 * app-private storage so native Android components (e.g. DocumentsProvider and
 * background workers) can check sign-in status without opening SQLite or decrypting credentials.
 */
class FileSignInMarkerStorage(
  private val storageDir: File,
  private val filename: String = DEFAULT_FILENAME
) : SignInMarkerStorage {

  private val markerFile: File
    get() = File(storageDir, filename)

  private val tempFile: File
    get() = File(storageDir, "$filename.tmp")

  override fun read(): SignInMarker {
    val file = markerFile
    if (!file.exists()) {
      return SignInMarker.SIGNED_OUT
    }
    return try {
      val json = JSONObject(file.readText(Charsets.UTF_8))
      SignInMarker.fromJson(json)
    } catch (_: Exception) {
      SignInMarker.SIGNED_OUT
    }
  }

  override fun write(marker: SignInMarker) {
    val bytes = marker.toJson().toString().toByteArray(Charsets.UTF_8)
    writeFileAtomically(markerFile, bytes)
  }

  override fun clear() {
    deleteFileStrict(markerFile)
    deleteFileStrict(tempFile)
  }

  companion object {
    const val DEFAULT_FILENAME = "signed-in-marker.json"
  }
}

/**
 * Persists the fresh-install marker in backup-excluded app-private storage
 * (`noBackupFilesDir`) which Android wipes on uninstall.
 */
class FileInstallMarkerStorage(
  private val storageDir: File,
  private val filename: String = DEFAULT_FILENAME
) : InstallMarkerStorage {

  private val markerFile: File
    get() = File(storageDir, filename)

  override fun exists(): Boolean = markerFile.exists()

  override fun write() {
    writeFileAtomically(markerFile, "installed\n".toByteArray(Charsets.UTF_8))
  }

  companion object {
    const val DEFAULT_FILENAME = "install-marker"
  }
}

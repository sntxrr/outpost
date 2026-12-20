package com.tumbleweedlabs.outpost.tus

import java.io.File

/**
 * Durable app-private folders for background transfers. Staged upload bytes,
 * partial downloads, and finished offline copies all live under the app's
 * no-backup files folder, never under `cacheDir`.
 */
class TransferPaths(baseDir: File) {
  val transfersRoot = File(baseDir, "outpost-transfers")
  val offlineRoot = File(baseDir, "outpost-offline")
  val recordsFile = File(transfersRoot, "records.json")
  val stagingDir = File(transfersRoot, "staging")
  val partialDir = File(transfersRoot, "partial")

  fun stagedUpload(transferId: String) = File(stagingDir, "$transferId.upload")

  fun partialDownload(transferId: String) = File(partialDir, "$transferId.part")

  /** Resolves [relativePath] inside [offlineRoot]; null if it would escape. */
  fun offlineDestination(relativePath: String): File? {
    if (!isSafeRelativePath(relativePath)) return null
    val root = offlineRoot.canonicalFile
    val candidate = File(root, relativePath).canonicalFile
    return if (candidate.path.startsWith(root.path + File.separator)) candidate else null
  }

  companion object {
    fun isSafeRelativePath(path: String): Boolean {
      if (path.isEmpty() || path.length > 1024 || path.startsWith("/") || path.contains('\\') || path.contains('\u0000')) {
        return false
      }
      return path.split('/').all { it.isNotEmpty() && it != "." && it != ".." }
    }
  }
}

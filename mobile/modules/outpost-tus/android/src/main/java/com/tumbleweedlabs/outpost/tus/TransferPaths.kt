package com.tumbleweedlabs.outpost.tus

import java.io.File

/**
 * Durable app-private folders for background transfers. Staged upload bytes,
 * partial downloads, hand-off captures, and finished offline copies all live
 * under the app's no-backup files folder (`noBackupFilesDir`), never under `cacheDir`.
 * Extension-initiated uploads (`share-extension`, `file-provider`) partition their
 * record stores and staging folders by [TransferProcess] (ADR-0036).
 */
class TransferPaths(
  val baseDir: File,
  val process: TransferProcess = TransferProcess.APP
) {
  val appTransfersRoot = File(baseDir, TRANSFERS_DIR_NAME)
  val transfersRoot: File = processRoot(process)
  val offlineRoot = File(baseDir, OFFLINE_DIR_NAME)
  val handoffDir = File(baseDir, HANDOFF_DIR_NAME)
  val recordsFile: File = recordsFile(process)
  val stagingDir = File(transfersRoot, "staging")
  val partialDir = File(appTransfersRoot, "partial")
  val signOutEpochFile = File(appTransfersRoot, SIGNOUT_EPOCH_FILENAME)

  fun processRoot(targetProcess: TransferProcess): File = when (targetProcess) {
    TransferProcess.APP -> appTransfersRoot
    TransferProcess.SHARE_EXTENSION, TransferProcess.FILE_PROVIDER ->
      File(File(appTransfersRoot, PROCESSES_DIR_NAME), targetProcess.wire)
  }

  fun recordsFile(targetProcess: TransferProcess): File =
    File(processRoot(targetProcess), "records.json")

  fun stagingDir(targetProcess: TransferProcess): File =
    File(processRoot(targetProcess), "staging")

  fun stagedUpload(transferId: String, targetProcess: TransferProcess = process): File =
    File(stagingDir(targetProcess), "$transferId.upload")

  fun partialDownload(transferId: String) = File(partialDir, "$transferId.part")

  fun allPartitionRecordsFiles(): List<Pair<TransferProcess, File>> =
    TransferProcess.entries.map { it to recordsFile(it) }

  /** Resolves [relativePath] inside [offlineRoot]; null if it would escape. */
  fun offlineDestination(relativePath: String): File? {
    if (!isSafeRelativePath(relativePath)) return null
    val root = offlineRoot.canonicalFile
    val candidate = File(root, relativePath).canonicalFile
    return if (candidate.path.startsWith(root.path + File.separator)) candidate else null
  }

  companion object {
    const val TRANSFERS_DIR_NAME = "outpost-transfers"
    const val OFFLINE_DIR_NAME = "outpost-offline"
    const val HANDOFF_DIR_NAME = "outpost-handoff"
    const val PROCESSES_DIR_NAME = "processes"
    const val SIGNOUT_EPOCH_FILENAME = "signout-epoch.json"

    fun isSafeRelativePath(path: String): Boolean {
      if (path.isEmpty() || path.length > 1024 || path.startsWith("/") || path.contains('\\') || path.contains('\u0000')) {
        return false
      }
      return path.split('/').all { it.isNotEmpty() && it != "." && it != ".." }
    }
  }
}

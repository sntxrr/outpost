package com.tumbleweedlabs.outpost.authstore

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.nio.charset.StandardCharsets
import java.util.UUID

class NoBackupPathException(message: String) : IllegalArgumentException(message)

/**
 * Pure-JVM filesystem helper strictly confined to Android's backup-excluded
 * `context.noBackupFilesDir` (`<dataDir>/no_backup`).
 *
 * `expo-file-system`'s `FilePermissionService` only permits `filesDir` and
 * `cacheDir`, rejecting reads/writes under `no_backup` with
 * `InvalidPermissionException`. Every JS `no_backup` storage operation routes
 * through this store via `OutpostAuthStoreModule` (#1308).
 *
 * For streaming cross-boundary `copyFile`/`moveFile` (e.g. moving completed
 * offline downloads from `no_backup/outpost-offline` to `filesDir` or copying
 * Mail share attachments from `no_backup/outpost-handoff` to `pending-uploads`
 * without buffering large files into JS memory), at least one endpoint MUST
 * reside strictly inside `noBackupFilesDir`, and the peer endpoint may reside
 * only inside `noBackupFilesDir` or an explicitly permitted app-private peer
 * root (`filesDir` / `cacheDir`).
 */
class NoBackupFileStore(
  private val baseDir: File,
  private val allowedTransferPeerDirs: List<File> = emptyList()
) {
  private val canonicalBaseDir: File by lazy { baseDir.canonicalFile }
  private val canonicalPeerDirs: List<File> by lazy {
    allowedTransferPeerDirs.map { it.canonicalFile }
  }

  companion object {
    private const val COPY_BUFFER_BYTES = 16 * 1024
    private val SCHEME_RE = Regex("^[A-Za-z][A-Za-z0-9+.-]*://")
  }

  fun getBaseDirUri(): String {
    val normalized = canonicalBaseDir.path.let { if (it.startsWith("/")) it else "/$it" }
    return "file://$normalized"
  }

  private fun isInsideDir(candidate: File, root: File, allowRoot: Boolean): Boolean {
    val rootPrefix = root.path.trimEnd(File.separatorChar)
    val targetPath = candidate.path
    val isRoot = targetPath == rootPrefix
    val inside = isRoot || targetPath.startsWith("$rootPrefix${File.separator}")
    return inside && (!isRoot || allowRoot)
  }

  fun resolveConfined(rawPath: String, allowRoot: Boolean = true): File {
    val base = canonicalBaseDir
    val candidate = toFile(rawPath).canonicalFile
    val basePrefix = base.path.trimEnd(File.separatorChar)
    val targetPath = candidate.path
    val isRoot = targetPath == basePrefix
    val insideBase = isRoot || targetPath.startsWith("$basePrefix${File.separator}")
    if (!insideBase) {
      throw NoBackupPathException("Path must reside inside the app's noBackupFilesDir")
    }
    if (isRoot && !allowRoot) {
      throw NoBackupPathException("Operation cannot target the noBackupFilesDir root directly")
    }
    return candidate
  }

  private fun resolveTransferEndpoint(rawPath: String): Pair<File, Boolean> {
    val candidate = toFile(rawPath).canonicalFile
    if (isInsideDir(candidate, canonicalBaseDir, allowRoot = false)) {
      return candidate to true
    }
    for (peerRoot in canonicalPeerDirs) {
      if (isInsideDir(candidate, peerRoot, allowRoot = false)) {
        return candidate to false
      }
    }
    throw NoBackupPathException(
      "Transfer path must reside inside the app's noBackupFilesDir or an allowed app-private peer directory"
    )
  }

  private fun resolveTransferPair(srcRawPath: String, destRawPath: String): Pair<File, File> {
    val (src, srcInNoBackup) = resolveTransferEndpoint(srcRawPath)
    val (dest, destInNoBackup) = resolveTransferEndpoint(destRawPath)
    if (!srcInNoBackup && !destInNoBackup) {
      throw NoBackupPathException("At least one transfer endpoint must reside inside noBackupFilesDir")
    }
    return src to dest
  }

  fun ensureDir(rawPath: String): Boolean {
    val target = resolveConfined(rawPath, allowRoot = true)
    if (target.exists()) {
      if (!target.isDirectory) {
        throw IOException("Path exists and is not a directory: ${target.path}")
      }
      return true
    }
    if (!target.mkdirs() && !target.isDirectory) {
      throw IOException("Failed to create directory: ${target.path}")
    }
    return true
  }

  fun exists(rawPath: String): Boolean {
    val target = resolveConfined(rawPath, allowRoot = true)
    return target.exists()
  }

  fun readText(rawPath: String): String? {
    val bytes = readBytes(rawPath) ?: return null
    return String(bytes, StandardCharsets.UTF_8)
  }

  fun writeText(rawPath: String, content: String) {
    writeBytes(rawPath, content.toByteArray(StandardCharsets.UTF_8))
  }

  fun readBytes(rawPath: String): ByteArray? {
    val target = resolveConfined(rawPath, allowRoot = false)
    if (!target.exists()) {
      return null
    }
    if (target.isDirectory) {
      throw IOException("Cannot read file contents from directory: ${target.path}")
    }
    return target.readBytes()
  }

  fun readBytesBase64(rawPath: String): String? {
    return readBytes(rawPath)?.let { Base64Codec.encode(it) }
  }

  fun writeBytes(rawPath: String, bytes: ByteArray) {
    val target = resolveConfined(rawPath, allowRoot = false)
    if (target.exists() && target.isDirectory) {
      throw IOException("Cannot overwrite directory with file: ${target.path}")
    }
    val parent = target.parentFile ?: throw IOException("Target file has no parent directory: ${target.path}")
    if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
      throw IOException("Failed to create parent directory: ${parent.path}")
    }
    val tempFile = File(parent, ".${target.name}.${UUID.randomUUID()}.tmp")
    try {
      FileOutputStream(tempFile).use { fos ->
        fos.write(bytes)
        fos.fd.sync()
      }
      replaceFile(tempFile, target)
    } catch (t: Throwable) {
      tempFile.delete()
      throw t
    }
  }

  fun writeBytesBase64(rawPath: String, base64Content: String) {
    writeBytes(rawPath, Base64Codec.decode(base64Content))
  }

  fun remove(rawPath: String) {
    // Confirm the resolved path is strictly confined inside noBackupFilesDir (rejecting outbound symlinks).
    val target = resolveConfined(rawPath, allowRoot = false)
    // If rawPath itself is an inbound symlink inside noBackupFilesDir, unlink only the symlink
    // rather than deleting the target it points to.
    val rawFile = toFile(rawPath).absoluteFile
    val parentCanonical = rawFile.parentFile?.canonicalFile
    if (parentCanonical != null && isInsideDir(parentCanonical, canonicalBaseDir, allowRoot = true)) {
      val unfollowed = File(parentCanonical, rawFile.name)
      if (isSymlink(unfollowed)) {
        if (!unfollowed.delete() && unfollowed.exists()) {
          throw IOException("Failed to delete symlink: ${unfollowed.path}")
        }
        return
      }
    }
    if (!target.exists()) {
      return
    }
    deleteRecursivelySafe(target)
  }

  fun removeIfEmptyDir(rawPath: String) {
    val target = resolveConfined(rawPath, allowRoot = false)
    val rawFile = toFile(rawPath).absoluteFile
    val parentCanonical = rawFile.parentFile?.canonicalFile
    if (parentCanonical != null && isInsideDir(parentCanonical, canonicalBaseDir, allowRoot = true)) {
      val unfollowed = File(parentCanonical, rawFile.name)
      if (isSymlink(unfollowed)) {
        return
      }
    }
    if (!target.exists() || !target.isDirectory || isSymlink(target)) {
      return
    }
    val entries = target.list() ?: return
    if (entries.isEmpty()) {
      target.delete()
    }
  }

  fun clearDirContents(rawPath: String) {
    val target = resolveConfined(rawPath, allowRoot = false)
    if (!target.exists()) {
      if (!target.mkdirs() && !target.isDirectory) {
        throw IOException("Failed to create directory: ${target.path}")
      }
      return
    }
    if (!target.isDirectory) {
      throw IOException("Cannot clear contents of non-directory: ${target.path}")
    }
    for (child in target.listFiles().orEmpty()) {
      deleteRecursivelySafe(child)
    }
  }

  fun sizeBytes(rawPath: String): Long {
    val target = resolveConfined(rawPath, allowRoot = true)
    if (!target.exists()) {
      return 0L
    }
    return recursiveSizeBytes(target)
  }

  fun listFiles(rawPath: String): List<String> {
    val target = resolveConfined(rawPath, allowRoot = true)
    if (!target.exists() || !target.isDirectory) {
      return emptyList()
    }
    val out = mutableListOf<String>()
    collectFiles(target, "", out)
    out.sort()
    return out
  }

  fun copyFile(srcRawPath: String, destRawPath: String) {
    val (src, dest) = resolveTransferPair(srcRawPath, destRawPath)
    streamCopyFile(src, dest)
  }

  fun moveFile(srcRawPath: String, destRawPath: String) {
    val (src, dest) = resolveTransferPair(srcRawPath, destRawPath)
    if (!src.exists() || !src.isFile) {
      throw IOException("Source file does not exist: ${src.path}")
    }
    if (src == dest) {
      return
    }
    if (dest.exists() && dest.isDirectory) {
      throw IOException("Cannot move file onto directory: ${dest.path}")
    }
    val parent = dest.parentFile ?: throw IOException("Destination has no parent directory: ${dest.path}")
    if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
      throw IOException("Failed to create parent directory: ${parent.path}")
    }
    if (src.renameTo(dest)) {
      return
    }
    streamCopyFile(src, dest)
    if (!src.delete() && src.exists()) {
      throw IOException("Failed to remove source file after copy: ${src.path}")
    }
  }

  private fun streamCopyFile(src: File, dest: File) {
    if (!src.exists() || !src.isFile) {
      throw IOException("Source file does not exist: ${src.path}")
    }
    if (src == dest) {
      return
    }
    if (dest.exists() && dest.isDirectory) {
      throw IOException("Cannot copy file onto directory: ${dest.path}")
    }
    val parent = dest.parentFile ?: throw IOException("Destination has no parent directory: ${dest.path}")
    if (!parent.exists() && !parent.mkdirs() && !parent.isDirectory) {
      throw IOException("Failed to create parent directory: ${parent.path}")
    }
    val tempFile = File(parent, ".${dest.name}.${UUID.randomUUID()}.tmp")
    try {
      FileInputStream(src).use { input ->
        FileOutputStream(tempFile).use { output ->
          val buffer = ByteArray(COPY_BUFFER_BYTES)
          while (true) {
            val n = input.read(buffer)
            if (n <= 0) break
            output.write(buffer, 0, n)
          }
          output.fd.sync()
        }
      }
      replaceFile(tempFile, dest)
    } catch (t: Throwable) {
      tempFile.delete()
      throw t
    }
  }

  /**
   * Parses a raw absolute path or `file://` path without percent-decoding, so
   * literal `%` characters in shared filenames (e.g. `Report%20Q3.pdf`) resolve
   * to the exact filename on disk instead of being rewritten to spaces.
   */
  private fun toFile(rawPath: String): File {
    val trimmed = rawPath.trim()
    if (trimmed.isEmpty()) {
      throw NoBackupPathException("Path must not be empty")
    }
    if (trimmed.contains('\u0000')) {
      throw NoBackupPathException("Path must not contain null bytes")
    }
    if (trimmed.startsWith("file://")) {
      return File(trimmed.removePrefix("file://"))
    }
    if (SCHEME_RE.containsMatchIn(trimmed)) {
      throw NoBackupPathException("Only file:// URIs or absolute paths are supported")
    }
    return File(trimmed)
  }

  private fun replaceFile(tempFile: File, target: File) {
    if (tempFile.renameTo(target)) {
      return
    }
    if (target.exists() && !target.delete()) {
      throw IOException("Failed to replace existing file: ${target.path}")
    }
    if (!tempFile.renameTo(target)) {
      tempFile.copyTo(target, overwrite = true)
      tempFile.delete()
    }
  }

  private fun isSymlink(file: File): Boolean {
    val parentCanonical = file.absoluteFile.parentFile?.canonicalFile ?: return false
    val fileInCanonicalParent = File(parentCanonical, file.name)
    return fileInCanonicalParent.canonicalFile != fileInCanonicalParent.absoluteFile
  }

  private fun deleteRecursivelySafe(target: File) {
    if (isSymlink(target)) {
      if (!target.delete() && target.exists()) {
        throw IOException("Failed to delete symlink: ${target.path}")
      }
      return
    }
    if (target.isDirectory) {
      for (child in target.listFiles().orEmpty()) {
        deleteRecursivelySafe(child)
      }
    }
    if (!target.delete() && target.exists()) {
      throw IOException("Failed to delete path: ${target.path}")
    }
  }

  private fun recursiveSizeBytes(target: File): Long {
    if (isSymlink(target)) {
      return 0L
    }
    if (target.isFile) {
      return target.length()
    }
    if (!target.isDirectory) {
      return 0L
    }
    var total = 0L
    for (child in target.listFiles().orEmpty()) {
      total += recursiveSizeBytes(child)
    }
    return total
  }

  private fun collectFiles(dir: File, prefix: String, out: MutableList<String>) {
    for (entry in dir.listFiles().orEmpty()) {
      if (isSymlink(entry)) {
        continue
      }
      val rel = if (prefix.isEmpty()) entry.name else "$prefix/${entry.name}"
      if (entry.isDirectory) {
        collectFiles(entry, rel, out)
      } else if (entry.isFile) {
        out.add(rel)
      }
    }
  }
}

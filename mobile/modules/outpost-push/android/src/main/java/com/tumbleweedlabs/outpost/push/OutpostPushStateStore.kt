package com.tumbleweedlabs.outpost.push

import android.content.Context
import org.json.JSONObject
import java.io.File
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

interface PushStateStorage {
  fun nextKeyCounter(): Long
  fun currentKeyCounter(): Long
  fun resetKeyCounter()

  fun readPendingChallengeContext(): PendingChallengeContext?
  fun writePendingChallengeContext(context: PendingChallengeContext?)

  fun readCachedFcmToken(): String?
  fun writeCachedFcmToken(token: String?)

  fun readLastConsumedTapKey(): String?
  fun writeLastConsumedTapKey(key: String?)
}

/**
 * Atomic file-backed persistence under `noBackupFilesDir/outpost-push` (matching
 * `OutpostAuthStoreProvider`'s backup-excluded directory layout).
 */
class FilePushStateStorage(private val storageDir: File) : PushStateStorage {
  private val lock = ReentrantLock()
  private val counterFile = File(storageDir, "key_counter.json")
  private val pendingChallengeFile = File(storageDir, "pending_challenge.json")
  private val fcmTokenFile = File(storageDir, "fcm_token.json")
  private val consumedTapFile = File(storageDir, "consumed_tap.json")

  override fun nextKeyCounter(): Long = lock.withLock {
    val next = readCounterLocked() + 1L
    writeAtomic(counterFile, JSONObject().put("counter", next).toString())
    next
  }

  override fun currentKeyCounter(): Long = lock.withLock {
    readCounterLocked()
  }

  override fun resetKeyCounter() = lock.withLock {
    if (counterFile.exists()) {
      counterFile.delete()
    }
  }

  override fun readPendingChallengeContext(): PendingChallengeContext? = lock.withLock {
    if (!pendingChallengeFile.exists()) return null
    val raw = runCatching { pendingChallengeFile.readText(Charsets.UTF_8) }.getOrNull() ?: return null
    val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
    PendingChallengeContext.fromJson(json)
  }

  override fun writePendingChallengeContext(context: PendingChallengeContext?) = lock.withLock {
    if (context == null) {
      if (pendingChallengeFile.exists()) {
        pendingChallengeFile.delete()
      }
      return
    }
    writeAtomic(pendingChallengeFile, context.toJson().toString())
  }

  override fun readCachedFcmToken(): String? = lock.withLock {
    if (!fcmTokenFile.exists()) return null
    val raw = runCatching { fcmTokenFile.readText(Charsets.UTF_8) }.getOrNull() ?: return null
    val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
    json.optString("token", "").trim().takeIf { it.isNotEmpty() }
  }

  override fun writeCachedFcmToken(token: String?) = lock.withLock {
    val trimmed = token?.trim()?.takeIf { it.isNotEmpty() }
    if (trimmed == null) {
      if (fcmTokenFile.exists()) {
        fcmTokenFile.delete()
      }
      return
    }
    writeAtomic(fcmTokenFile, JSONObject().put("token", trimmed).toString())
  }

  override fun readLastConsumedTapKey(): String? = lock.withLock {
    if (!consumedTapFile.exists()) return null
    val raw = runCatching { consumedTapFile.readText(Charsets.UTF_8) }.getOrNull() ?: return null
    val json = runCatching { JSONObject(raw) }.getOrNull() ?: return null
    json.optString("key", "").trim().takeIf { it.isNotEmpty() }
  }

  override fun writeLastConsumedTapKey(key: String?) = lock.withLock {
    val trimmed = key?.trim()?.takeIf { it.isNotEmpty() }
    if (trimmed == null) {
      if (consumedTapFile.exists()) {
        consumedTapFile.delete()
      }
      return
    }
    writeAtomic(consumedTapFile, JSONObject().put("key", trimmed).toString())
  }

  private fun readCounterLocked(): Long {
    if (!counterFile.exists()) return 0L
    val raw = runCatching { counterFile.readText(Charsets.UTF_8) }.getOrNull() ?: return 0L
    val json = runCatching { JSONObject(raw) }.getOrNull() ?: return 0L
    return json.optLong("counter", 0L).coerceAtLeast(0L)
  }

  private fun writeAtomic(target: File, content: String) {
    if (!storageDir.exists()) {
      storageDir.mkdirs()
    }
    val tmp = File(storageDir, "${target.name}.${System.nanoTime()}.tmp")
    tmp.writeText(content, Charsets.UTF_8)
    if (!tmp.renameTo(target)) {
      target.writeText(content, Charsets.UTF_8)
      tmp.delete()
    }
  }

  companion object {
    fun forContext(context: Context): FilePushStateStorage {
      val appContext = context.applicationContext
      val baseDir = appContext.noBackupFilesDir ?: appContext.filesDir
      return FilePushStateStorage(File(baseDir, "outpost-push"))
    }
  }
}

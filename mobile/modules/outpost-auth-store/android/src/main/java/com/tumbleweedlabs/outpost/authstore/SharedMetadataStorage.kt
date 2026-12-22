package com.tumbleweedlabs.outpost.authstore

import org.json.JSONArray
import org.json.JSONObject
import java.io.File

/**
 * Non-auth server capability snapshot shared with native Android components
 * (Share Activity, DocumentsProvider) in backup-excluded app-private storage.
 * Never determines sign-in state.
 */
data class SharedCapabilitiesMetadata(
  val instanceUrl: String,
  val capabilities: List<String>,
  val serverVersion: String? = null,
  val updatedAt: String
) {
  val normalizedCapabilities: List<String> = capabilities.toSet().sorted()

  fun hasCapability(capability: String): Boolean = normalizedCapabilities.contains(capability)

  fun toJson(): JSONObject = JSONObject().apply {
    put("instanceUrl", instanceUrl)
    put("capabilities", JSONArray(normalizedCapabilities))
    if (!serverVersion.isNullOrBlank()) put("serverVersion", serverVersion.trim())
    put("updatedAt", updatedAt)
  }

  fun toMap(): Map<String, Any?> = buildMap {
    put("instanceUrl", instanceUrl)
    put("capabilities", normalizedCapabilities)
    if (!serverVersion.isNullOrBlank()) put("serverVersion", serverVersion.trim())
    put("updatedAt", updatedAt)
  }

  companion object {
    fun fromJson(json: JSONObject): SharedCapabilitiesMetadata? {
      val instanceUrl = json.optString("instanceUrl", "").trim()
      if (instanceUrl.isEmpty()) return null
      val capsArray = json.optJSONArray("capabilities")
      val caps = buildList {
        if (capsArray != null) {
          for (i in 0 until capsArray.length()) {
            val value = capsArray.optString(i, "").trim()
            if (value.isNotEmpty()) add(value)
          }
        }
      }.toSet().sorted()
      val serverVersion = json.optString("serverVersion", "").trim().takeIf { it.isNotEmpty() }
      val updatedAt = json.optString("updatedAt", "").trim().ifEmpty {
        OutpostAuthStoreCore.formatIso8601Utc(System.currentTimeMillis())
      }
      return SharedCapabilitiesMetadata(
        instanceUrl = instanceUrl,
        capabilities = caps,
        serverVersion = serverVersion,
        updatedAt = updatedAt
      )
    }

    fun fromMap(map: Map<String, Any?>): SharedCapabilitiesMetadata? {
      val instanceUrl = (map["instanceUrl"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
      val rawCaps = map["capabilities"] as? List<*> ?: emptyList<Any>()
      val caps = rawCaps.mapNotNull { (it as? String)?.trim()?.takeIf { s -> s.isNotEmpty() } }.toSet().sorted()
      val serverVersion = (map["serverVersion"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      val updatedAt = (map["updatedAt"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        ?: OutpostAuthStoreCore.formatIso8601Utc(System.currentTimeMillis())
      return SharedCapabilitiesMetadata(
        instanceUrl = instanceUrl,
        capabilities = caps,
        serverVersion = serverVersion,
        updatedAt = updatedAt
      )
    }
  }
}

/**
 * Non-auth App Lock state mirrored to native Android Share Activity so Drive folder
 * names stay hidden behind biometric unlock when App Lock is enabled.
 * Never determines sign-in state.
 */
data class SharedAppLockMetadata(
  val appLockEnabled: Boolean,
  val updatedAt: String? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("appLockEnabled", appLockEnabled)
    if (!updatedAt.isNullOrBlank()) put("updatedAt", updatedAt.trim())
  }

  fun toMap(): Map<String, Any?> = buildMap {
    put("appLockEnabled", appLockEnabled)
    if (!updatedAt.isNullOrBlank()) put("updatedAt", updatedAt.trim())
  }

  companion object {
    val DISABLED = SharedAppLockMetadata(appLockEnabled = false)

    fun fromJson(json: JSONObject): SharedAppLockMetadata {
      val enabled = json.optBoolean("appLockEnabled", false)
      val updatedAt = json.optString("updatedAt", "").trim().takeIf { it.isNotEmpty() }
      return SharedAppLockMetadata(appLockEnabled = enabled, updatedAt = updatedAt)
    }

    fun fromMap(map: Map<String, Any?>): SharedAppLockMetadata? {
      val enabled = map["appLockEnabled"] as? Boolean ?: return null
      val updatedAt = (map["updatedAt"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      return SharedAppLockMetadata(appLockEnabled = enabled, updatedAt = updatedAt)
    }
  }
}

data class SharedDriveFolderEntry(
  val id: String,
  val name: String,
  val parentId: String? = null,
  val path: String? = null
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("id", id)
    put("name", name)
    if (!parentId.isNullOrBlank()) put("parentId", parentId)
    if (!path.isNullOrBlank()) put("path", path)
  }

  fun toMap(): Map<String, Any?> = buildMap {
    put("id", id)
    put("name", name)
    if (!parentId.isNullOrBlank()) put("parentId", parentId)
    if (!path.isNullOrBlank()) put("path", path)
  }

  companion object {
    fun fromJson(json: JSONObject): SharedDriveFolderEntry? {
      val id = json.optString("id", "").takeIf { it.isNotEmpty() } ?: return null
      val name = json.optString("name", "").takeIf { it.isNotEmpty() } ?: return null
      val parentId = json.optString("parentId", "").takeIf { it.isNotEmpty() }
      val path = json.optString("path", "").takeIf { it.isNotEmpty() }
      return SharedDriveFolderEntry(id = id, name = name, parentId = parentId, path = path)
    }

    fun fromMap(map: Map<String, Any?>): SharedDriveFolderEntry? {
      val id = (map["id"] as? String)?.takeIf { it.isNotEmpty() } ?: return null
      val name = (map["name"] as? String)?.takeIf { it.isNotEmpty() } ?: return null
      val parentId = (map["parentId"] as? String)?.takeIf { it.isNotEmpty() }
      val path = (map["path"] as? String)?.takeIf { it.isNotEmpty() }
      return SharedDriveFolderEntry(id = id, name = name, parentId = parentId, path = path)
    }
  }
}

/**
 * Non-auth Drive folder tree snapshot maintained by the main app for Share Sheet folder
 * picking without native components ever opening app-private SQLite databases (ADR-0036).
 */
data class SharedDriveFolderSnapshot(
  val instanceUrl: String,
  val userId: String? = null,
  val folders: List<SharedDriveFolderEntry>,
  val lastUsedFolderId: String? = null,
  val updatedAt: String
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("instanceUrl", instanceUrl)
    if (!userId.isNullOrBlank()) put("userId", userId.trim())
    val array = JSONArray()
    folders.forEach { array.put(it.toJson()) }
    put("folders", array)
    if (!lastUsedFolderId.isNullOrBlank()) put("lastUsedFolderId", lastUsedFolderId.trim())
    put("updatedAt", updatedAt)
  }

  fun toMap(): Map<String, Any?> = buildMap {
    put("instanceUrl", instanceUrl)
    if (!userId.isNullOrBlank()) put("userId", userId.trim())
    put("folders", folders.map { it.toMap() })
    if (!lastUsedFolderId.isNullOrBlank()) put("lastUsedFolderId", lastUsedFolderId.trim())
    put("updatedAt", updatedAt)
  }

  companion object {
    fun fromJson(json: JSONObject): SharedDriveFolderSnapshot? {
      val instanceUrl = json.optString("instanceUrl", "").trim()
      if (instanceUrl.isEmpty()) return null
      val userId = json.optString("userId", "").trim().takeIf { it.isNotEmpty() }
        ?: json.optString("user_id", "").trim().takeIf { it.isNotEmpty() }
      val array = json.optJSONArray("folders")
      val folders = buildList {
        if (array != null) {
          for (i in 0 until array.length()) {
            array.optJSONObject(i)?.let { obj ->
              SharedDriveFolderEntry.fromJson(obj)?.let { add(it) }
            }
          }
        }
      }
      val lastUsedFolderId = json.optString("lastUsedFolderId", "").trim().takeIf { it.isNotEmpty() }
      val updatedAt = json.optString("updatedAt", "").trim().ifEmpty {
        OutpostAuthStoreCore.formatIso8601Utc(System.currentTimeMillis())
      }
      return SharedDriveFolderSnapshot(
        instanceUrl = instanceUrl,
        userId = userId,
        folders = folders,
        lastUsedFolderId = lastUsedFolderId,
        updatedAt = updatedAt
      )
    }

    @Suppress("UNCHECKED_CAST")
    fun fromMap(map: Map<String, Any?>): SharedDriveFolderSnapshot? {
      val instanceUrl = (map["instanceUrl"] as? String)?.trim()?.takeIf { it.isNotEmpty() } ?: return null
      val userId = ((map["userId"] as? String) ?: (map["user_id"] as? String))?.trim()?.takeIf { it.isNotEmpty() }
      val rawFolders = map["folders"] as? List<*> ?: emptyList<Any>()
      val folders = rawFolders.mapNotNull { entry ->
        (entry as? Map<String, Any?>)?.let(SharedDriveFolderEntry::fromMap)
      }
      val lastUsedFolderId = (map["lastUsedFolderId"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
      val updatedAt = (map["updatedAt"] as? String)?.trim()?.takeIf { it.isNotEmpty() }
        ?: OutpostAuthStoreCore.formatIso8601Utc(System.currentTimeMillis())
      return SharedDriveFolderSnapshot(
        instanceUrl = instanceUrl,
        userId = userId,
        folders = folders,
        lastUsedFolderId = lastUsedFolderId,
        updatedAt = updatedAt
      )
    }
  }
}

interface SharedMetadataStorage {
  fun readCapabilities(): SharedCapabilitiesMetadata?
  fun writeCapabilities(metadata: SharedCapabilitiesMetadata)
  fun readAppLock(): SharedAppLockMetadata
  fun writeAppLock(metadata: SharedAppLockMetadata)
  fun readDriveFolderSnapshot(): SharedDriveFolderSnapshot?
  fun writeDriveFolderSnapshot(snapshot: SharedDriveFolderSnapshot)
  fun clearShareHandoff()
  fun clearAll()
}

class NoOpSharedMetadataStorage : SharedMetadataStorage {
  override fun readCapabilities(): SharedCapabilitiesMetadata? = null
  override fun writeCapabilities(metadata: SharedCapabilitiesMetadata) {}
  override fun readAppLock(): SharedAppLockMetadata = SharedAppLockMetadata.DISABLED
  override fun writeAppLock(metadata: SharedAppLockMetadata) {}
  override fun readDriveFolderSnapshot(): SharedDriveFolderSnapshot? = null
  override fun writeDriveFolderSnapshot(snapshot: SharedDriveFolderSnapshot) {}
  override fun clearShareHandoff() {}
  override fun clearAll() {}
}

/**
 * Persists non-auth shared metadata in dedicated backup-excluded JSON files under
 * `noBackupFilesDir/outpost-shared-meta/`. Completely separate from `signed-in-marker.json`;
 * never determines sign-in state and wiped on every sign-out/revocation.
 */
class FileSharedMetadataStorage(
  val storageDir: File,
  val shareHandoffDir: File? = null
) : SharedMetadataStorage {
  private val lock = Any()

  val capabilitiesFile: File get() = File(storageDir, CAPABILITIES_FILENAME)
  val appLockFile: File get() = File(storageDir, APP_LOCK_FILENAME)
  val driveFoldersFile: File get() = File(storageDir, DRIVE_FOLDERS_FILENAME)

  override fun readCapabilities(): SharedCapabilitiesMetadata? = synchronized(lock) {
    readJson(capabilitiesFile)?.let(SharedCapabilitiesMetadata::fromJson)
  }

  override fun writeCapabilities(metadata: SharedCapabilitiesMetadata) = synchronized(lock) {
    writeFileAtomically(capabilitiesFile, metadata.toJson().toString().toByteArray(Charsets.UTF_8))
  }

  override fun readAppLock(): SharedAppLockMetadata = synchronized(lock) {
    readJson(appLockFile)?.let(SharedAppLockMetadata::fromJson) ?: SharedAppLockMetadata.DISABLED
  }

  override fun writeAppLock(metadata: SharedAppLockMetadata) = synchronized(lock) {
    writeFileAtomically(appLockFile, metadata.toJson().toString().toByteArray(Charsets.UTF_8))
  }

  override fun readDriveFolderSnapshot(): SharedDriveFolderSnapshot? = synchronized(lock) {
    readJson(driveFoldersFile)?.let(SharedDriveFolderSnapshot::fromJson)
  }

  override fun writeDriveFolderSnapshot(snapshot: SharedDriveFolderSnapshot) = synchronized(lock) {
    writeFileAtomically(driveFoldersFile, snapshot.toJson().toString().toByteArray(Charsets.UTF_8))
  }

  override fun clearShareHandoff() = synchronized(lock) {
    deleteShareHandoffLocked()
  }

  override fun clearAll() = synchronized(lock) {
    var firstError: Throwable? = null
    for (file in listOf(
      capabilitiesFile,
      File(storageDir, "$CAPABILITIES_FILENAME.tmp"),
      appLockFile,
      File(storageDir, "$APP_LOCK_FILENAME.tmp"),
      driveFoldersFile,
      File(storageDir, "$DRIVE_FOLDERS_FILENAME.tmp")
    )) {
      try {
        deleteFileStrict(file)
      } catch (t: Throwable) {
        if (firstError == null) firstError = t
      }
    }
    try {
      deleteShareHandoffLocked()
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    if (firstError != null) throw firstError
  }

  private fun deleteShareHandoffLocked() {
    val dir = shareHandoffDir ?: return
    if (!dir.exists()) return
    if (!dir.deleteRecursively() && dir.exists()) {
      throw java.io.IOException("Failed to delete share hand-off directory: ${dir.absolutePath}")
    }
  }

  private fun readJson(file: File): JSONObject? {
    if (!file.exists()) return null
    return try {
      JSONObject(file.readText(Charsets.UTF_8))
    } catch (_: Exception) {
      null
    }
  }

  companion object {
    const val DIRECTORY_NAME = "outpost-shared-meta"
    const val SHARE_HANDOFF_DIRECTORY_NAME = "outpost-handoff"
    const val CAPABILITIES_FILENAME = "capabilities.json"
    const val APP_LOCK_FILENAME = "app-lock.json"
    const val DRIVE_FOLDERS_FILENAME = "drive-folders.json"
  }
}

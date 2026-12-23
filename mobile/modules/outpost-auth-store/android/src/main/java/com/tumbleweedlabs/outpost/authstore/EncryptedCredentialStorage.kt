package com.tumbleweedlabs.outpost.authstore

import android.security.keystore.KeyPermanentlyInvalidatedException
import org.json.JSONException
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.ProviderException
import javax.crypto.AEADBadTagException

interface CredentialStorage {
  fun read(): CredentialReadResult
  fun save(record: AuthCredentialRecord)
  fun clear()
}

internal fun writeFileAtomically(target: File, bytes: ByteArray) {
  val parent = target.parentFile
  if (parent != null && !parent.exists() && !parent.mkdirs()) {
    throw IOException("Failed to create directory: ${parent.absolutePath}")
  }
  val tmp = File(parent, "${target.name}.tmp")
  FileOutputStream(tmp).use { fos ->
    fos.write(bytes)
    fos.flush()
    fos.fd.sync()
  }
  // On Linux/Android POSIX filesystems, rename(2) atomically replaces `target`.
  // Never delete `target` first — doing so would create a non-atomic crash window.
  if (!tmp.renameTo(target)) {
    tmp.delete()
    throw IOException("Failed to atomically move temp file into place: ${target.absolutePath}")
  }
}

internal fun deleteFileStrict(file: File) {
  if (file.exists() && !file.delete() && file.exists()) {
    throw IOException("Failed to delete file: ${file.absolutePath}")
  }
}

/**
 * Persists AES-256-GCM AEAD encrypted credentials inside backup-excluded app-private
 * storage (`context.noBackupFilesDir`) using atomic temp-file + fsync + rename.
 */
class EncryptedCredentialStorage(
  private val storageDir: File,
  private val cipher: AuthCipher,
  private val filename: String = DEFAULT_FILENAME
) : CredentialStorage {

  private val credentialsFile: File
    get() = File(storageDir, filename)

  private val tempFile: File
    get() = File(storageDir, "$filename.tmp")

  override fun read(): CredentialReadResult {
    val file = credentialsFile
    if (!file.exists()) {
      return CredentialReadResult.Empty
    }

    val rawText = try {
      file.readText(Charsets.UTF_8)
    } catch (e: IOException) {
      return CredentialReadResult.TemporarilyUnavailable(
        "io_read_failed",
        e.message ?: "Unable to read encrypted credential file"
      )
    }

    val envelope = try {
      EncryptedEnvelope.fromJson(JSONObject(rawText))
    } catch (e: AuthCipherException) {
      return CredentialReadResult.Unreadable(e.code, e.message ?: "Malformed encrypted credential envelope")
    } catch (e: JSONException) {
      return CredentialReadResult.Unreadable("corrupted_envelope_json", e.message ?: "Corrupted encrypted envelope JSON")
    }

    val plaintext = try {
      cipher.decrypt(envelope)
    } catch (e: Exception) {
      return classifyDecryptFailure(e)
    }

    val record = try {
      val json = JSONObject(String(plaintext, Charsets.UTF_8))
      AuthCredentialRecord.fromJson(json)
    } catch (e: JSONException) {
      return CredentialReadResult.Unreadable("corrupted_record_json", e.message ?: "Stored credential JSON could not be parsed")
    }

    return if (record != null) {
      CredentialReadResult.Ok(record)
    } else {
      CredentialReadResult.Unreadable("malformed_record", "Stored credential record is missing required fields")
    }
  }

  private fun classifyDecryptFailure(error: Exception): CredentialReadResult {
    // Permanent key invalidation or AEAD authentication failure (direct or wrapped)
    // is genuinely unrecoverable and warrants terminal unreadable-credential recovery.
    if (error.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
      val code = if (error is AuthCipherException) error.code else "key_permanently_invalidated"
      return CredentialReadResult.Unreadable(
        code,
        error.message ?: "Android Keystore key was permanently invalidated"
      )
    }
    if (error.hasCauseOfType<AEADBadTagException>()) {
      val code = if (error is AuthCipherException) error.code else "aead_auth_failed"
      return CredentialReadResult.Unreadable(
        code,
        error.message ?: "Stored credential authentication tag failed"
      )
    }

    if (error is AuthCipherException) {
      if (error.isTransient) {
        return CredentialReadResult.TemporarilyUnavailable(
          error.code,
          error.message ?: "Android Keystore temporarily unavailable"
        )
      }
      if (error.hasCauseOfType<ProviderException>() || error.hasCauseOfType<GeneralSecurityException>()) {
        return CredentialReadResult.TemporarilyUnavailable(
          error.code,
          error.message ?: "Android Keystore temporarily unavailable"
        )
      }
      return CredentialReadResult.Unreadable(
        error.code,
        error.message ?: "Unable to decrypt stored credentials"
      )
    }

    if (error is ProviderException || error.hasCauseOfType<ProviderException>()) {
      return CredentialReadResult.TemporarilyUnavailable(
        "keystore_provider_unavailable",
        error.message ?: "Android Keystore provider temporarily unavailable"
      )
    }
    if (error is GeneralSecurityException || error.hasCauseOfType<GeneralSecurityException>()) {
      return CredentialReadResult.TemporarilyUnavailable(
        "keystore_unavailable",
        error.message ?: "Android Keystore temporarily unavailable"
      )
    }
    if (error is IOException) {
      return CredentialReadResult.TemporarilyUnavailable(
        "io_decrypt_failed",
        error.message ?: "Unable to access Android Keystore"
      )
    }

    return CredentialReadResult.Unreadable(
      "decrypt_failed",
      error.message ?: "Unable to decrypt stored credentials"
    )
  }

  override fun save(record: AuthCredentialRecord) {
    require(record.isValid()) { "AuthCredentialRecord is missing required fields" }
    val plaintext = record.toJson().toString().toByteArray(Charsets.UTF_8)
    val envelope = cipher.encrypt(plaintext)
    val payload = envelope.toJson().toString().toByteArray(Charsets.UTF_8)
    writeFileAtomically(credentialsFile, payload)
  }

  override fun clear() {
    deleteFileStrict(credentialsFile)
    deleteFileStrict(tempFile)
  }

  companion object {
    const val DEFAULT_FILENAME = "credentials.enc"
  }
}

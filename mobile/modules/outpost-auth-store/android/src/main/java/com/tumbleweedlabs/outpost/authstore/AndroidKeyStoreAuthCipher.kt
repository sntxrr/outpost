package com.tumbleweedlabs.outpost.authstore

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.IOException
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.ProviderException
import java.security.UnrecoverableKeyException
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android Keystore AES-256-GCM AEAD cipher binding credential ciphertext to
 * `EncryptedEnvelope.ASSOCIATED_DATA` with Keystore-enforced randomized 12-byte IVs.
 *
 * Caches the loaded [SecretKey] handle in memory to avoid redundant KeyStore HAL IPC
 * on sequential reads/writes, and clears the cached handle if KeyStore reports an error.
 */
class AndroidKeyStoreAuthCipher internal constructor(
  private val keyAlias: String,
  private val keyLoader: (String) -> SecretKey?,
  private val keyGenerator: (String) -> SecretKey,
  private val keyDeleter: (String) -> Unit,
  private val cipherEncrypt: (SecretKey, ByteArray) -> Pair<ByteArray, ByteArray>,
  private val cipherDecrypt: (SecretKey, ByteArray, ByteArray) -> ByteArray
) : AuthCipher {

  constructor(keyAlias: String = DEFAULT_KEY_ALIAS) : this(
    keyAlias = keyAlias,
    keyLoader = ::loadAndroidKeyStoreKey,
    keyGenerator = ::generateAndroidKeyStoreKey,
    keyDeleter = ::deleteAndroidKeyStoreKey,
    cipherEncrypt = ::encryptWithAndroidKeyStoreCipher,
    cipherDecrypt = ::decryptWithAndroidKeyStoreCipher
  )

  private val keyLock = Any()

  @Volatile
  private var cachedSecretKey: SecretKey? = null

  override fun encrypt(plaintext: ByteArray): EncryptedEnvelope {
    val firstAttemptKey = try {
      getOrCreateSecretKey()
    } catch (e: AuthCipherException) {
      if (e.code == "key_permanently_invalidated") {
        regenerateSecretKey()
      } else {
        throw e
      }
    }
    return try {
      encryptWithKey(firstAttemptKey, plaintext)
    } catch (e: KeyPermanentlyInvalidatedException) {
      encryptWithKeyCatching(regenerateSecretKey(), plaintext)
    } catch (e: UnrecoverableKeyException) {
      encryptWithKeyCatching(regenerateSecretKey(), plaintext)
    } catch (e: AuthCipherException) {
      throw e
    } catch (e: GeneralSecurityException) {
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        return encryptWithKeyCatching(regenerateSecretKey(), plaintext)
      }
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_encrypt_failed",
        "Failed to encrypt credentials with Android Keystore",
        e,
        isTransient = true
      )
    } catch (e: ProviderException) {
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        return encryptWithKeyCatching(regenerateSecretKey(), plaintext)
      }
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_provider_unavailable",
        "Android Keystore provider temporarily unavailable during encrypt",
        e,
        isTransient = true
      )
    }
  }

  private fun encryptWithKeyCatching(key: SecretKey, plaintext: ByteArray): EncryptedEnvelope {
    return try {
      encryptWithKey(key, plaintext)
    } catch (e: AuthCipherException) {
      throw e
    } catch (e: GeneralSecurityException) {
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_encrypt_failed",
        "Failed to encrypt credentials with Android Keystore",
        e,
        isTransient = true
      )
    } catch (e: ProviderException) {
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_provider_unavailable",
        "Android Keystore provider temporarily unavailable during encrypt",
        e,
        isTransient = true
      )
    }
  }

  private fun encryptWithKey(key: SecretKey, plaintext: ByteArray): EncryptedEnvelope {
    val (iv, ciphertext) = cipherEncrypt(key, plaintext)
    return EncryptedEnvelope(
      version = EncryptedEnvelope.CURRENT_VERSION,
      algorithm = EncryptedEnvelope.ALGORITHM_AES_256_GCM,
      ivBase64 = Base64Codec.encode(iv),
      ciphertextBase64 = Base64Codec.encode(ciphertext)
    )
  }

  override fun decrypt(envelope: EncryptedEnvelope): ByteArray {
    // On Android 11, KeyStore.contains()/engineGetKey() can transiently return null
    // when the KeyStore daemon fails to connect. Re-check once on a fresh KeyStore
    // instance before classifying the key as permanently absent.
    val key = getExistingSecretKey()
      ?: reloadExistingSecretKey()
      ?: throw AuthCipherException(
        "missing_keystore_key",
        "Android Keystore key is absent for stored credentials",
        isTransient = false
      )

    val iv = try {
      Base64Codec.decode(envelope.ivBase64)
    } catch (e: IllegalArgumentException) {
      throw AuthCipherException("invalid_iv", "Stored credential IV is not valid Base64", e)
    }
    if (iv.size != EXPECTED_GCM_IV_BYTES) {
      throw AuthCipherException("invalid_iv_length", "Stored credential IV length is invalid")
    }

    val ciphertext = try {
      Base64Codec.decode(envelope.ciphertextBase64)
    } catch (e: IllegalArgumentException) {
      throw AuthCipherException("invalid_ciphertext", "Stored credential ciphertext is not valid Base64", e)
    }

    return try {
      cipherDecrypt(key, iv, ciphertext)
    } catch (e: KeyPermanentlyInvalidatedException) {
      clearCachedSecretKey()
      throw AuthCipherException(
        "key_permanently_invalidated",
        "Android Keystore key was invalidated",
        e,
        isTransient = false
      )
    } catch (e: AEADBadTagException) {
      throw AuthCipherException(
        "aead_auth_failed",
        "Stored credential authentication tag verification failed",
        e,
        isTransient = false
      )
    } catch (e: GeneralSecurityException) {
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        clearCachedSecretKey()
        throw AuthCipherException(
          "key_permanently_invalidated",
          "Android Keystore key was invalidated",
          e,
          isTransient = false
        )
      }
      if (e.hasCauseOfType<AEADBadTagException>()) {
        throw AuthCipherException(
          "aead_auth_failed",
          "Stored credential authentication tag verification failed",
          e,
          isTransient = false
        )
      }
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_decrypt_unavailable",
        "Android Keystore temporarily unavailable while decrypting credentials",
        e,
        isTransient = true
      )
    } catch (e: ProviderException) {
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        clearCachedSecretKey()
        throw AuthCipherException(
          "key_permanently_invalidated",
          "Android Keystore key was invalidated",
          e,
          isTransient = false
        )
      }
      if (e.hasCauseOfType<AEADBadTagException>()) {
        throw AuthCipherException(
          "aead_auth_failed",
          "Stored credential authentication tag verification failed",
          e,
          isTransient = false
        )
      }
      clearCachedSecretKey()
      throw AuthCipherException(
        "keystore_provider_unavailable",
        "Android Keystore provider temporarily unavailable while decrypting credentials",
        e,
        isTransient = true
      )
    }
  }

  private fun clearCachedSecretKey() {
    synchronized(keyLock) {
      cachedSecretKey = null
    }
  }

  private fun getExistingSecretKey(): SecretKey? {
    cachedSecretKey?.let { return it }
    return synchronized(keyLock) {
      cachedSecretKey?.let { return@synchronized it }
      loadExistingSecretKeyLocked()
    }
  }

  private fun reloadExistingSecretKey(): SecretKey? {
    return synchronized(keyLock) {
      cachedSecretKey = null
      loadExistingSecretKeyLocked()
    }
  }

  private fun loadExistingSecretKeyLocked(): SecretKey? {
    return try {
      val loaded = keyLoader(keyAlias)
      if (loaded != null) {
        cachedSecretKey = loaded
      }
      loaded
    } catch (e: KeyPermanentlyInvalidatedException) {
      cachedSecretKey = null
      throw AuthCipherException(
        "key_permanently_invalidated",
        "Android Keystore key was invalidated",
        e,
        isTransient = false
      )
    } catch (e: GeneralSecurityException) {
      cachedSecretKey = null
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        throw AuthCipherException(
          "key_permanently_invalidated",
          "Android Keystore key was invalidated",
          e,
          isTransient = false
        )
      }
      throw AuthCipherException(
        "keystore_load_failed",
        "Unable to load Android Keystore key",
        e,
        isTransient = true
      )
    } catch (e: ProviderException) {
      cachedSecretKey = null
      if (e.hasCauseOfType<KeyPermanentlyInvalidatedException>()) {
        throw AuthCipherException(
          "key_permanently_invalidated",
          "Android Keystore key was invalidated",
          e,
          isTransient = false
        )
      }
      throw AuthCipherException(
        "keystore_provider_unavailable",
        "Android Keystore provider temporarily unavailable",
        e,
        isTransient = true
      )
    } catch (e: IOException) {
      cachedSecretKey = null
      throw AuthCipherException(
        "keystore_load_failed",
        "Unable to load Android Keystore",
        e,
        isTransient = true
      )
    }
  }

  private fun getOrCreateSecretKey(): SecretKey {
    cachedSecretKey?.let { return it }
    return synchronized(keyLock) {
      cachedSecretKey?.let { return@synchronized it }
      loadExistingSecretKeyLocked() ?: generateSecretKeyLocked()
    }
  }

  private fun regenerateSecretKey(): SecretKey = synchronized(keyLock) {
    cachedSecretKey = null
    try {
      keyDeleter(keyAlias)
    } catch (_: GeneralSecurityException) {
      // Proceed to attempt fresh generation.
    } catch (_: ProviderException) {
      // Proceed to attempt fresh generation.
    } catch (_: IOException) {
      // Proceed to attempt fresh generation.
    }
    generateSecretKeyLocked()
  }

  private fun generateSecretKeyLocked(): SecretKey {
    return try {
      val generated = keyGenerator(keyAlias)
      cachedSecretKey = generated
      generated
    } catch (e: GeneralSecurityException) {
      cachedSecretKey = null
      throw AuthCipherException(
        "keystore_generate_failed",
        "Failed to generate Android Keystore key",
        e,
        isTransient = true
      )
    } catch (e: ProviderException) {
      cachedSecretKey = null
      throw AuthCipherException(
        "keystore_provider_unavailable",
        "Android Keystore provider temporarily unavailable",
        e,
        isTransient = true
      )
    }
  }

  companion object {
    const val DEFAULT_KEY_ALIAS = "outpost_auth_store_master_key_v1"
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val EXPECTED_GCM_IV_BYTES = 12

    private fun loadKeyStore(): KeyStore {
      return KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    }

    private fun loadAndroidKeyStoreKey(alias: String): SecretKey? {
      val ks = loadKeyStore()
      return ks.getKey(alias, null) as? SecretKey
    }

    private fun deleteAndroidKeyStoreKey(alias: String) {
      val ks = loadKeyStore()
      if (ks.containsAlias(alias)) {
        ks.deleteEntry(alias)
      }
    }

    private fun generateAndroidKeyStoreKey(alias: String): SecretKey {
      val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
      val spec = KeyGenParameterSpec.Builder(
        alias,
        KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT
      )
        .setKeySize(256)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setRandomizedEncryptionRequired(true)
        .setUserAuthenticationRequired(false)
        .build()
      keyGenerator.init(spec)
      return keyGenerator.generateKey()
    }

    private fun encryptWithAndroidKeyStoreCipher(key: SecretKey, plaintext: ByteArray): Pair<ByteArray, ByteArray> {
      val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
      cipher.init(Cipher.ENCRYPT_MODE, key)
      cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
      val iv = cipher.iv ?: throw AuthCipherException("missing_iv", "Android Keystore did not generate a GCM IV")
      val ciphertext = cipher.doFinal(plaintext)
      return iv to ciphertext
    }

    private fun decryptWithAndroidKeyStoreCipher(key: SecretKey, iv: ByteArray, ciphertext: ByteArray): ByteArray {
      val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
      val spec = GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv)
      cipher.init(Cipher.DECRYPT_MODE, key, spec)
      cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
      return cipher.doFinal(ciphertext)
    }
  }
}

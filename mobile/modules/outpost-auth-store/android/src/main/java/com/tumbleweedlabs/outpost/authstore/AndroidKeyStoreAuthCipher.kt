package com.tumbleweedlabs.outpost.authstore

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.security.GeneralSecurityException
import java.security.KeyStore
import java.security.UnrecoverableKeyException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Android Keystore AES-256-GCM AEAD cipher binding credential ciphertext to
 * `EncryptedEnvelope.ASSOCIATED_DATA` with Keystore-enforced randomized 12-byte IVs.
 */
class AndroidKeyStoreAuthCipher(
  private val keyAlias: String = DEFAULT_KEY_ALIAS
) : AuthCipher {

  override fun encrypt(plaintext: ByteArray): EncryptedEnvelope {
    return try {
      encryptWithKey(getOrCreateSecretKey(), plaintext)
    } catch (e: KeyPermanentlyInvalidatedException) {
      regenerateSecretKey()
      encryptWithKey(getOrCreateSecretKey(), plaintext)
    } catch (e: UnrecoverableKeyException) {
      regenerateSecretKey()
      encryptWithKey(getOrCreateSecretKey(), plaintext)
    } catch (e: GeneralSecurityException) {
      throw AuthCipherException("keystore_encrypt_failed", "Failed to encrypt credentials with Android Keystore", e)
    }
  }

  private fun encryptWithKey(key: SecretKey, plaintext: ByteArray): EncryptedEnvelope {
    val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
    cipher.init(Cipher.ENCRYPT_MODE, key)
    cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
    val iv = cipher.iv ?: throw AuthCipherException("missing_iv", "Android Keystore did not generate a GCM IV")
    val ciphertext = cipher.doFinal(plaintext)
    return EncryptedEnvelope(
      version = EncryptedEnvelope.CURRENT_VERSION,
      algorithm = EncryptedEnvelope.ALGORITHM_AES_256_GCM,
      ivBase64 = Base64Codec.encode(iv),
      ciphertextBase64 = Base64Codec.encode(ciphertext)
    )
  }

  override fun decrypt(envelope: EncryptedEnvelope): ByteArray {
    val key = getExistingSecretKey()
      ?: throw AuthCipherException("missing_keystore_key", "Android Keystore key is absent for stored credentials")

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
      val cipher = Cipher.getInstance(CIPHER_TRANSFORMATION)
      val spec = GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv)
      cipher.init(Cipher.DECRYPT_MODE, key, spec)
      cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
      cipher.doFinal(ciphertext)
    } catch (e: KeyPermanentlyInvalidatedException) {
      throw AuthCipherException("key_permanently_invalidated", "Android Keystore key was invalidated", e)
    } catch (e: GeneralSecurityException) {
      throw AuthCipherException("keystore_decrypt_failed", "Failed to decrypt stored credentials", e)
    }
  }

  private fun loadKeyStore(): KeyStore {
    return KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
  }

  private fun getExistingSecretKey(): SecretKey? {
    return try {
      val ks = loadKeyStore()
      val entry = ks.getEntry(keyAlias, null) as? KeyStore.SecretKeyEntry
      entry?.secretKey
    } catch (e: GeneralSecurityException) {
      throw AuthCipherException("keystore_load_failed", "Unable to load Android Keystore key", e)
    }
  }

  private fun getOrCreateSecretKey(): SecretKey {
    val existing = getExistingSecretKey()
    if (existing != null) {
      return existing
    }
    return generateSecretKey()
  }

  private fun regenerateSecretKey(): SecretKey {
    try {
      val ks = loadKeyStore()
      if (ks.containsAlias(keyAlias)) {
        ks.deleteEntry(keyAlias)
      }
    } catch (_: GeneralSecurityException) {
      // Proceed to attempt fresh generation.
    }
    return generateSecretKey()
  }

  private fun generateSecretKey(): SecretKey {
    val keyGenerator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(
      keyAlias,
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

  companion object {
    const val DEFAULT_KEY_ALIAS = "outpost_auth_store_master_key_v1"
    private const val ANDROID_KEYSTORE = "AndroidKeyStore"
    private const val CIPHER_TRANSFORMATION = "AES/GCM/NoPadding"
    private const val EXPECTED_GCM_IV_BYTES = 12
  }
}

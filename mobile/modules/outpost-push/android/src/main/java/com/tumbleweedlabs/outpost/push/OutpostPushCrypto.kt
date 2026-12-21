package com.tumbleweedlabs.outpost.push

import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import java.math.BigInteger
import java.security.KeyPair
import java.security.KeyPairGenerator
import java.security.KeyStore
import java.security.PrivateKey
import java.security.PublicKey
import java.security.Signature
import java.security.interfaces.ECPublicKey
import java.security.spec.ECGenParameterSpec
import java.util.Locale

data class DeviceKeyMaterial(
  val publicKey: PublicKey,
  val privateKey: PrivateKey
)

/**
 * Abstraction over Android Keystore ECDSA P-256 key generation/lookup/deletion
 * so Gradle JVM unit tests exercise real JCA ECDSA P-256 signatures without
 * needing the Android Keystore daemon.
 */
interface DevicePushKeyProvider {
  fun getOrCreateKeyMaterial(): DeviceKeyMaterial
  fun deleteKey()
}

/**
 * Hardware-backed Android Keystore ECDSA P-256 (`secp256r1`) key provider
 * compatible with Android API 23+ (including Android 11 / Galaxy S10+ API 30).
 *
 * Intentionally does NOT require user authentication (`setUserAuthenticationRequired(false)`)
 * because silent background `op: "challenge"` pushes must sign while locked.
 */
class AndroidKeyStoreDevicePushKeyProvider(
  private val alias: String = DEFAULT_KEY_ALIAS
) : DevicePushKeyProvider {
  override fun getOrCreateKeyMaterial(): DeviceKeyMaterial {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    val existing = ks.getEntry(alias, null) as? KeyStore.PrivateKeyEntry
    if (existing != null) {
      val pub = existing.certificate?.publicKey
      if (pub != null) {
        return DeviceKeyMaterial(publicKey = pub, privateKey = existing.privateKey)
      }
    }

    val kpg = KeyPairGenerator.getInstance(KeyProperties.KEY_ALGORITHM_EC, ANDROID_KEYSTORE)
    val spec = KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_SIGN)
      .setAlgorithmParameterSpec(ECGenParameterSpec("secp256r1"))
      .setDigests(KeyProperties.DIGEST_SHA256)
      .build()
    kpg.initialize(spec)
    val kp: KeyPair = kpg.generateKeyPair()
    return DeviceKeyMaterial(publicKey = kp.public, privateKey = kp.private)
  }

  override fun deleteKey() {
    val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
    if (ks.containsAlias(alias)) {
      ks.deleteEntry(alias)
    }
  }

  companion object {
    const val ANDROID_KEYSTORE = "AndroidKeyStore"
    const val DEFAULT_KEY_ALIAS = "com.tumbleweedlabs.outpost.push.device_es256_v1"
  }
}

data class SignRegistrationResult(
  val devicePublicKeyAlg: String,
  val devicePublicKey: String,
  val keyCounter: Long,
  val deviceSignature: String
) {
  fun toMap(): Map<String, Any> = mapOf(
    "devicePublicKeyAlg" to devicePublicKeyAlg,
    "devicePublicKey" to devicePublicKey,
    "keyCounter" to keyCounter,
    "deviceSignature" to deviceSignature
  )
}

data class SignChallengeResult(
  val devicePublicKeyAlg: String,
  val devicePublicKey: String,
  val deviceSignature: String
) {
  fun toMap(): Map<String, Any> = mapOf(
    "devicePublicKeyAlg" to devicePublicKeyAlg,
    "devicePublicKey" to devicePublicKey,
    "deviceSignature" to deviceSignature
  )
}

/**
 * ECDSA P-256 (`ES256`) registration & challenge signer matching the exact
 * canonical payload and public-key wire format in `internal/pushrelay/wire/signing.go`.
 */
class OutpostPushCrypto(
  private val keyProvider: DevicePushKeyProvider,
  private val stateStorage: PushStateStorage
) {
  private val lock = Any()

  fun signRegistration(platform: String, deviceToken: String, appId: String): SignRegistrationResult = synchronized(lock) {
    val cleanPlatform = platform.trim()
    val cleanToken = deviceToken.trim()
    val cleanAppId = appId.trim()
    require(cleanPlatform == "android" || cleanPlatform == "ios") { "Unsupported platform: $cleanPlatform" }
    require(cleanToken.isNotEmpty()) { "deviceToken must be non-empty" }
    require(cleanAppId.isNotEmpty()) { "appId must be non-empty" }

    val keyMaterial = keyProvider.getOrCreateKeyMaterial()
    val counter = stateStorage.nextKeyCounter()
    val tokenHashHex = Base64UrlCodec.sha256Hex(cleanToken)
    val payload = registerSigningPayload(cleanPlatform, tokenHashHex, cleanAppId, counter)
    val signature = signEcdsaSha256DerBase64Url(keyMaterial.privateKey, payload)
    val encodedPublicKey = encodeP256PublicKeyUncompressedBase64Url(keyMaterial.publicKey)

    SignRegistrationResult(
      devicePublicKeyAlg = ALG_ES256,
      devicePublicKey = encodedPublicKey,
      keyCounter = counter,
      deviceSignature = signature
    )
  }

  fun signChallenge(challengeNonce: String, deviceToken: String, instanceIdHash: String): SignChallengeResult = synchronized(lock) {
    val cleanNonce = challengeNonce.trim()
    val cleanToken = deviceToken.trim()
    val cleanInstanceHash = instanceIdHash.trim().lowercase(Locale.US)
    require(cleanNonce.isNotEmpty()) { "challengeNonce must be non-empty" }
    require(cleanToken.isNotEmpty()) { "deviceToken must be non-empty" }
    require(cleanInstanceHash.isNotEmpty()) { "instanceIdHash must be non-empty" }

    val keyMaterial = keyProvider.getOrCreateKeyMaterial()
    val tokenHashHex = Base64UrlCodec.sha256Hex(cleanToken)
    val payload = challengeSigningPayload(cleanNonce, tokenHashHex, cleanInstanceHash)
    val signature = signEcdsaSha256DerBase64Url(keyMaterial.privateKey, payload)
    val encodedPublicKey = encodeP256PublicKeyUncompressedBase64Url(keyMaterial.publicKey)

    SignChallengeResult(
      devicePublicKeyAlg = ALG_ES256,
      devicePublicKey = encodedPublicKey,
      deviceSignature = signature
    )
  }

  fun wipeDevicePushKey() = synchronized(lock) {
    var firstError: Throwable? = null
    try {
      keyProvider.deleteKey()
    } catch (t: Throwable) {
      firstError = t
    }
    try {
      stateStorage.resetKeyCounter()
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    try {
      stateStorage.writePendingChallengeContext(null)
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    try {
      stateStorage.writeCachedFcmToken(null)
    } catch (t: Throwable) {
      if (firstError == null) firstError = t
    }
    if (firstError != null) {
      throw firstError
    }
  }

  companion object {
    const val ALG_ES256 = "ES256"
    const val REGISTER_SIGNING_DOMAIN = "outpost-push-register-v1"
    const val CHALLENGE_SIGNING_DOMAIN = "outpost-push-challenge-v1"

    /**
     * Exact canonical payload expected by `wire.DeviceRegisterSigningPayload`:
     * `"outpost-push-register-v1\n" + platform + "\n" + tokenHashHex + "\n" + appId + "\n" + keyCounter`
     */
    fun registerSigningPayload(
      platform: String,
      tokenHashHex: String,
      appId: String,
      keyCounter: Long
    ): ByteArray {
      return "$REGISTER_SIGNING_DOMAIN\n$platform\n$tokenHashHex\n$appId\n$keyCounter"
        .toByteArray(Charsets.UTF_8)
    }

    /**
     * Exact canonical payload expected by `wire.DeviceChallengeSigningPayload`:
     * `"outpost-push-challenge-v1\n" + challengeNonce + "\n" + tokenHashHex + "\n" + instanceIdHashHex`
     */
    fun challengeSigningPayload(
      challengeNonce: String,
      tokenHashHex: String,
      instanceIdHashHex: String
    ): ByteArray {
      return "$CHALLENGE_SIGNING_DOMAIN\n$challengeNonce\n$tokenHashHex\n$instanceIdHashHex"
        .toByteArray(Charsets.UTF_8)
    }

    /**
     * Encodes an ECDSA P-256 public key in canonical 65-byte uncompressed SEC1
     * format (`0x04 || X(32) || Y(32)`) as unpadded base64url, matching
     * `wire.EncodeES256PublicKey` and `wire.ParseES256PublicKey`.
     */
    fun encodeP256PublicKeyUncompressedBase64Url(publicKey: PublicKey): String {
      val ecPub = publicKey as? ECPublicKey
        ?: return Base64UrlCodec.encode(publicKey.encoded)
      val x = toFixedLengthUnsignedBytes(ecPub.w.affineX, 32)
      val y = toFixedLengthUnsignedBytes(ecPub.w.affineY, 32)
      val uncompressed = ByteArray(65)
      uncompressed[0] = 0x04
      System.arraycopy(x, 0, uncompressed, 1, 32)
      System.arraycopy(y, 0, uncompressed, 33, 32)
      return Base64UrlCodec.encode(uncompressed)
    }

    fun toFixedLengthUnsignedBytes(value: BigInteger, length: Int): ByteArray {
      require(value.signum() >= 0) { "EC coordinate must be non-negative" }
      val raw = value.toByteArray()
      return when {
        raw.size == length -> raw
        raw.size > length -> {
          val offset = raw.size - length
          for (i in 0 until offset) {
            require(raw[i] == 0.toByte()) { "EC coordinate exceeds $length bytes" }
          }
          raw.copyOfRange(offset, raw.size)
        }
        else -> {
          val padded = ByteArray(length)
          System.arraycopy(raw, 0, padded, length - raw.size, raw.size)
          padded
        }
      }
    }

    fun signEcdsaSha256DerBase64Url(privateKey: PrivateKey, payload: ByteArray): String {
      val sig = Signature.getInstance("SHA256withECDSA")
      sig.initSign(privateKey)
      sig.update(payload)
      return Base64UrlCodec.encode(sig.sign())
    }

    fun verifyEcdsaSha256DerBase64Url(publicKey: PublicKey, payload: ByteArray, signatureBase64Url: String): Boolean {
      val sigBytes = runCatching { Base64UrlCodec.decode(signatureBase64Url) }.getOrNull() ?: return false
      val sig = Signature.getInstance("SHA256withECDSA")
      sig.initVerify(publicKey)
      sig.update(payload)
      return runCatching { sig.verify(sigBytes) }.getOrDefault(false)
    }
  }
}

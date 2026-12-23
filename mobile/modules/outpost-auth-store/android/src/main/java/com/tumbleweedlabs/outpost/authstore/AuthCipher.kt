package com.tumbleweedlabs.outpost.authstore

import org.json.JSONObject

class AuthCipherException(
  val code: String,
  message: String,
  cause: Throwable? = null,
  val isTransient: Boolean = false
) : Exception(message, cause)

internal inline fun <reified T : Throwable> Throwable.hasCauseOfType(): Boolean {
  var current: Throwable? = this
  var depth = 0
  while (current != null && depth < 32) {
    if (current is T) return true
    val next = current.cause
    if (next === current) break
    current = next
    depth++
  }
  return false
}

data class EncryptedEnvelope(
  val version: Int = CURRENT_VERSION,
  val algorithm: String = ALGORITHM_AES_256_GCM,
  val ivBase64: String,
  val ciphertextBase64: String
) {
  fun toJson(): JSONObject = JSONObject().apply {
    put("v", version)
    put("alg", algorithm)
    put("iv", ivBase64)
    put("ct", ciphertextBase64)
  }

  companion object {
    const val CURRENT_VERSION = 1
    const val ALGORITHM_AES_256_GCM = "AES-256-GCM"
    const val GCM_TAG_BITS = 128
    val ASSOCIATED_DATA: ByteArray =
      "outpost-auth-store:v1:primary-credentials".toByteArray(Charsets.UTF_8)

    fun fromJson(json: JSONObject): EncryptedEnvelope {
      val version = json.optInt("v", -1)
      val algorithm = json.optString("alg", "")
      val iv = json.optString("iv", "")
      val ct = json.optString("ct", "")
      if (version != CURRENT_VERSION || algorithm != ALGORITHM_AES_256_GCM || iv.isEmpty() || ct.isEmpty()) {
        throw AuthCipherException("invalid_envelope", "Encrypted credential envelope is malformed or unsupported")
      }
      return EncryptedEnvelope(
        version = version,
        algorithm = algorithm,
        ivBase64 = iv,
        ciphertextBase64 = ct
      )
    }
  }
}

interface AuthCipher {
  fun encrypt(plaintext: ByteArray): EncryptedEnvelope
  fun decrypt(envelope: EncryptedEnvelope): ByteArray
}

/**
 * Pure Kotlin RFC 4648 Base64 codec compatible with Android API 24+ and JVM tests
 * without depending on API-26 `java.util.Base64` or `android.util.Base64` stubs.
 */
object Base64Codec {
  private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
  private val DECODE_TABLE = IntArray(128) { -1 }.apply {
    for (i in ALPHABET.indices) {
      this[ALPHABET[i].code] = i
    }
  }

  fun encode(input: ByteArray): String {
    if (input.isEmpty()) return ""
    val out = StringBuilder(((input.size + 2) / 3) * 4)
    var i = 0
    while (i < input.size) {
      val b0 = input[i].toInt() and 0xFF
      val hasB1 = i + 1 < input.size
      val hasB2 = i + 2 < input.size
      val b1 = if (hasB1) input[i + 1].toInt() and 0xFF else 0
      val b2 = if (hasB2) input[i + 2].toInt() and 0xFF else 0

      out.append(ALPHABET[b0 ushr 2])
      out.append(ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
      out.append(if (hasB1) ALPHABET[((b1 and 0x0F) shl 2) or (b2 ushr 6)] else '=')
      out.append(if (hasB2) ALPHABET[b2 and 0x3F] else '=')
      i += 3
    }
    return out.toString()
  }

  fun decode(input: String): ByteArray {
    val clean = input.trim()
    if (clean.isEmpty()) return ByteArray(0)
    if (clean.length % 4 != 0) {
      throw IllegalArgumentException("Invalid Base64 length")
    }
    var padding = 0
    if (clean.endsWith("==")) padding = 2 else if (clean.endsWith("=")) padding = 1
    val out = ByteArray((clean.length / 4) * 3 - padding)
    var outIdx = 0
    var i = 0
    while (i < clean.length) {
      val c0 = decodeChar(clean[i])
      val c1 = decodeChar(clean[i + 1])
      val ch2 = clean[i + 2]
      val ch3 = clean[i + 3]
      val isLastBlock = i + 4 == clean.length
      if ((ch2 == '=' || ch3 == '=') && !isLastBlock) {
        throw IllegalArgumentException("Unexpected Base64 padding")
      }
      if (ch2 == '=' && ch3 != '=') {
        throw IllegalArgumentException("Malformed Base64 padding")
      }
      val c2 = if (ch2 == '=') 0 else decodeChar(ch2)
      val c3 = if (ch3 == '=') 0 else decodeChar(ch3)

      val triple = (c0 shl 18) or (c1 shl 12) or (c2 shl 6) or c3
      out[outIdx++] = ((triple ushr 16) and 0xFF).toByte()
      if (ch2 != '=') {
        out[outIdx++] = ((triple ushr 8) and 0xFF).toByte()
      }
      if (ch3 != '=') {
        out[outIdx++] = (triple and 0xFF).toByte()
      }
      i += 4
    }
    return out
  }

  private fun decodeChar(ch: Char): Int {
    val code = ch.code
    if (code >= 128 || DECODE_TABLE[code] == -1) {
      throw IllegalArgumentException("Invalid Base64 character: $ch")
    }
    return DECODE_TABLE[code]
  }
}

package com.tumbleweedlabs.outpost.push

import java.security.MessageDigest

/**
 * Pure-JVM RFC 4648 Section 5 unpadded base64url encoder/decoder and lowercase
 * SHA-256 hex digest helper. Avoids `android.util.Base64` so crypto code runs
 * identically in Gradle JVM unit tests and on Android API 23+.
 */
object Base64UrlCodec {
  private const val ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"
  private val DECODE_TABLE = IntArray(128) { -1 }.apply {
    for (i in ALPHABET.indices) {
      this[ALPHABET[i].code] = i
    }
  }
  private val HEX_CHARS = "0123456789abcdef".toCharArray()

  fun encode(input: ByteArray): String {
    if (input.isEmpty()) return ""
    val out = StringBuilder(((input.size + 2) / 3) * 4)
    var i = 0
    while (i < input.size) {
      val b0 = input[i++].toInt() and 0xff
      val hasB1 = i < input.size
      val b1 = if (hasB1) input[i++].toInt() and 0xff else 0
      val hasB2 = i < input.size
      val b2 = if (hasB2) input[i++].toInt() and 0xff else 0

      out.append(ALPHABET[b0 ushr 2])
      out.append(ALPHABET[((b0 and 0x03) shl 4) or (b1 ushr 4)])
      if (hasB1) {
        out.append(ALPHABET[((b1 and 0x0f) shl 2) or (b2 ushr 6)])
      }
      if (hasB2) {
        out.append(ALPHABET[b2 and 0x3f])
      }
    }
    return out.toString()
  }

  fun decode(input: String): ByteArray {
    val trimmed = input.trim()
    if (trimmed.isEmpty()) return ByteArray(0)
    if (trimmed.length % 4 == 1) {
      throw IllegalArgumentException("Invalid base64url length: ${trimmed.length}")
    }
    val outLen = (trimmed.length * 3) / 4
    val out = ByteArray(outLen)
    var outIdx = 0
    var i = 0
    while (i < trimmed.length) {
      val c0 = decodeChar(trimmed[i++])
      val c1 = decodeChar(trimmed[i++])
      val hasC2 = i < trimmed.length
      val c2 = if (hasC2) decodeChar(trimmed[i++]) else 0
      val hasC3 = i < trimmed.length
      val c3 = if (hasC3) decodeChar(trimmed[i++]) else 0

      out[outIdx++] = ((c0 shl 2) or (c1 ushr 4)).toByte()
      if (hasC2 && outIdx < outLen) {
        out[outIdx++] = (((c1 and 0x0f) shl 4) or (c2 ushr 2)).toByte()
      }
      if (hasC3 && outIdx < outLen) {
        out[outIdx++] = (((c2 and 0x03) shl 6) or c3).toByte()
      }
    }
    return out
  }

  private fun decodeChar(ch: Char): Int {
    val code = ch.code
    val value = if (code in 0..127) DECODE_TABLE[code] else -1
    if (value < 0) {
      throw IllegalArgumentException("Invalid base64url character: '$ch'")
    }
    return value
  }

  fun sha256Hex(value: String): String {
    val digest = MessageDigest.getInstance("SHA-256").digest(value.toByteArray(Charsets.UTF_8))
    val chars = CharArray(digest.size * 2)
    for (i in digest.indices) {
      val v = digest[i].toInt() and 0xff
      chars[i * 2] = HEX_CHARS[v ushr 4]
      chars[i * 2 + 1] = HEX_CHARS[v and 0x0f]
    }
    return String(chars)
  }
}

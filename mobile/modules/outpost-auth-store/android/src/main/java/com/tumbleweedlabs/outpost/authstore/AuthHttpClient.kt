package com.tumbleweedlabs.outpost.authstore

import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL
import java.net.URLEncoder

data class AuthHttpResponse(
  val statusCode: Int,
  val body: String
)

interface AuthHttpClient {
  @Throws(IOException::class)
  fun postForm(
    url: String,
    headers: Map<String, String>,
    formFields: List<Pair<String, String>>
  ): AuthHttpResponse
}

object FormUrlEncoder {
  fun encode(fields: List<Pair<String, String>>): String {
    return fields.joinToString("&") { (key, value) ->
      "${encodeComponent(key)}=${encodeComponent(value)}"
    }
  }

  private fun encodeComponent(value: String): String {
    return URLEncoder.encode(value, "UTF-8")
      .replace("+", "%20")
      .replace("*", "%2A")
      .replace("%7E", "~")
  }
}

/**
 * HttpURLConnection-based client that automatically respects Android's
 * `network_security_config.xml` (trusting system + user-installed CAs per ADR-0035).
 */
class HttpUrlConnectionAuthHttpClient(
  private val connectTimeoutMs: Int = 15_000,
  private val readTimeoutMs: Int = 30_000
) : AuthHttpClient {

  override fun postForm(
    url: String,
    headers: Map<String, String>,
    formFields: List<Pair<String, String>>
  ): AuthHttpResponse {
    val connection = (URL(url).openConnection() as HttpURLConnection).apply {
      requestMethod = "POST"
      doOutput = true
      useCaches = false
      instanceFollowRedirects = false
      connectTimeout = connectTimeoutMs
      readTimeout = readTimeoutMs
      setRequestProperty("Content-Type", "application/x-www-form-urlencoded")
      setRequestProperty("Accept", "application/json")
      for ((name, value) in headers) {
        setRequestProperty(name, value)
      }
    }

    try {
      val payload = FormUrlEncoder.encode(formFields).toByteArray(Charsets.UTF_8)
      connection.setFixedLengthStreamingMode(payload.size)
      connection.outputStream.use { out ->
        out.write(payload)
        out.flush()
      }

      val statusCode = connection.responseCode
      val stream = if (statusCode in 200..299) connection.inputStream else connection.errorStream
      val body = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
      return AuthHttpResponse(statusCode = statusCode, body = body)
    } finally {
      connection.disconnect()
    }
  }
}

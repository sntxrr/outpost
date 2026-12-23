package com.tumbleweedlabs.outpost.authstore

import android.security.keystore.KeyPermanentlyInvalidatedException
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.security.GeneralSecurityException
import java.security.KeyStoreException
import java.security.ProviderException
import java.security.SecureRandom
import java.security.UnrecoverableKeyException
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong
import java.util.concurrent.atomic.AtomicReference
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Pure JVM AES-256-GCM AEAD cipher mirroring `AndroidKeyStoreAuthCipher`'s exact
 * envelope format, 12-byte random IV, 128-bit GCM tag, and AAD binding.
 */
private class JvmAesGcmAuthCipher(
  private var key: SecretKey? = generateKey()
) : AuthCipher {
  private val random = SecureRandom()

  fun dropKey() {
    key = null
  }

  fun rotateKey() {
    key = generateKey()
  }

  override fun encrypt(plaintext: ByteArray): EncryptedEnvelope {
    val activeKey = key ?: generateKey().also { key = it }
    val iv = ByteArray(12).also { random.nextBytes(it) }
    val cipher = Cipher.getInstance("AES/GCM/NoPadding")
    cipher.init(Cipher.ENCRYPT_MODE, activeKey, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
    cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
    val ciphertext = cipher.doFinal(plaintext)
    return EncryptedEnvelope(
      version = EncryptedEnvelope.CURRENT_VERSION,
      algorithm = EncryptedEnvelope.ALGORITHM_AES_256_GCM,
      ivBase64 = Base64Codec.encode(iv),
      ciphertextBase64 = Base64Codec.encode(ciphertext)
    )
  }

  override fun decrypt(envelope: EncryptedEnvelope): ByteArray {
    val activeKey = key ?: throw AuthCipherException("missing_keystore_key", "Keystore key missing")
    val iv = Base64Codec.decode(envelope.ivBase64)
    val ciphertext = Base64Codec.decode(envelope.ciphertextBase64)
    return try {
      val cipher = Cipher.getInstance("AES/GCM/NoPadding")
      cipher.init(Cipher.DECRYPT_MODE, activeKey, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
      cipher.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
      cipher.doFinal(ciphertext)
    } catch (e: GeneralSecurityException) {
      throw AuthCipherException("keystore_decrypt_failed", "AEAD decryption failed", e)
    }
  }

  companion object {
    fun generateKey(): SecretKey {
      return KeyGenerator.getInstance("AES").apply { init(256) }.generateKey()
    }
  }
}

private data class RecordedHttpRequest(
  val url: String,
  val headers: Map<String, String>,
  val formFields: List<Pair<String, String>>
)

private class StubAuthHttpClient(
  @Volatile var handler: (RecordedHttpRequest) -> AuthHttpResponse
) : AuthHttpClient {
  val requests = mutableListOf<RecordedHttpRequest>()

  @Synchronized
  private fun record(req: RecordedHttpRequest) {
    requests.add(req)
  }

  @Synchronized
  fun snapshotRequests(): List<RecordedHttpRequest> = requests.toList()

  override fun postForm(
    url: String,
    headers: Map<String, String>,
    formFields: List<Pair<String, String>>
  ): AuthHttpResponse {
    val req = RecordedHttpRequest(url, headers, formFields)
    record(req)
    return handler(req)
  }
}

class OutpostAuthStoreCoreTest {
  private lateinit var tempDir: File
  private val baseTimeMs = 1_800_000_000_000L

  @Before
  fun setUp() {
    tempDir = File(System.getProperty("java.io.tmpdir"), "outpost-auth-store-kt-${System.nanoTime()}")
    tempDir.mkdirs()
  }

  @After
  fun tearDown() {
    tempDir.deleteRecursively()
  }

  private fun makeRecord(
    expiresAtMs: Long = baseTimeMs + 900_000L,
    pendingAttemptId: String? = null
  ): AuthCredentialRecord {
    return AuthCredentialRecord(
      instanceUrl = "https://outpost.example.com",
      clientId = "outpost-mobile",
      familyId = "oaf_01ANDROID",
      refreshToken = "rt_android_initial+slash/eq=",
      accessToken = "at_android_initial",
      accessExpiresAt = OutpostAuthStoreCore.formatIso8601Utc(expiresAtMs),
      pendingAttemptId = pendingAttemptId
    )
  }

  @Test
  fun base64CodecAndIso8601ParsingHandleEdgeCases() {
    for (sample in listOf("", "a", "ab", "abc", "hello world!", "\u0000\u00ff\u007f")) {
      val bytes = sample.toByteArray(Charsets.UTF_8)
      val encoded = Base64Codec.encode(bytes)
      assertEquals(sample, String(Base64Codec.decode(encoded), Charsets.UTF_8))
    }

    val whole = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-19T12:00:00Z")
    val nanos = OutpostAuthStoreCore.parseIso8601UtcMillis("2026-12-19T12:00:00.500123456Z")
    assertEquals(whole!! + 500L, nanos)
  }

  @Test
  fun encryptedStorageRoundTripsWithAeadAndFallsBackToUnreadableOnTamperOrKeyLoss() {
    val cipher = JvmAesGcmAuthCipher()
    val storage = EncryptedCredentialStorage(tempDir, cipher)

    assertEquals(CredentialReadResult.Empty, storage.read())

    val record = makeRecord()
    storage.save(record)

    // File on disk must NOT contain plaintext refresh token.
    val rawOnDisk = File(tempDir, EncryptedCredentialStorage.DEFAULT_FILENAME).readText()
    assertFalse(rawOnDisk.contains(record.refreshToken))
    assertTrue(rawOnDisk.contains("\"alg\":\"AES-256-GCM\""))

    assertEquals(CredentialReadResult.Ok(record), storage.read())

    // Tamper with ciphertext -> AEAD tag failure -> Unreadable without crashing.
    val file = File(tempDir, EncryptedCredentialStorage.DEFAULT_FILENAME)
    val tampered = rawOnDisk.replace("\"ct\":\"", "\"ct\":\"AAAA")
    file.writeText(tampered)
    val tamperedRead = storage.read()
    assertTrue("Expected Unreadable after tamper, got $tamperedRead", tamperedRead is CredentialReadResult.Unreadable)

    // Restore valid encrypted record, then simulate Android Keystore key loss/invalidation.
    storage.save(record)
    assertEquals(CredentialReadResult.Ok(record), storage.read())

    cipher.dropKey()
    val missingKeyRead = storage.read()
    assertTrue(missingKeyRead is CredentialReadResult.Unreadable)
    assertEquals("missing_keystore_key", (missingKeyRead as CredentialReadResult.Unreadable).code)

    // Saving fresh credentials after key loss succeeds cleanly once cleared/re-keyed.
    storage.clear()
    assertEquals(CredentialReadResult.Empty, storage.read())
    storage.save(record)
    assertEquals(CredentialReadResult.Ok(record), storage.read())
  }

  @Test
  fun refreshWithLockTimeoutSkipsWhileAnotherRefreshHoldsTheLock() {
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L) // expired
    val storage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher())
    val firstHttpStarted = CountDownLatch(1)
    val releaseFirstHttp = CountDownLatch(1)
    val httpCalls = AtomicInteger(0)
    val httpClient = StubAuthHttpClient {
      val n = httpCalls.incrementAndGet()
      firstHttpStarted.countDown()
      assertTrue(releaseFirstHttp.await(5, TimeUnit.SECONDS))
      AuthHttpResponse(
        statusCode = 200,
        body = """{"token_type":"Bearer","access_token":"at_rot_$n","refresh_token":"rt_rot_$n","expires_in":900,"family_id":"oaf_01ANDROID"}"""
      )
    }
    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = FileSignInMarkerStorage(tempDir),
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "android-lock-timeout-1" }
    )
    store.saveCredentials(makeRecord())

    val executor = Executors.newSingleThreadExecutor()
    try {
      val foreground = executor.submit<RefreshResult> {
        store.refresh(RefreshOptions(force = true, staleAccessToken = "at_android_initial"))
      }
      assertTrue(firstHttpStarted.await(5, TimeUnit.SECONDS))

      val options = RefreshOptions.fromMap(mapOf("force" to true, "lockTimeoutMs" to 150))
      assertEquals(150L, options.lockTimeoutMs)
      val background = store.refresh(options)
      assertEquals(
        RefreshResult.TransientError(
          message = "Another refresh is in progress; skipped this refresh.",
          errorCode = "lock_timeout"
        ),
        background
      )

      releaseFirstHttp.countDown()
      assertTrue(foreground.get(5, TimeUnit.SECONDS) is RefreshResult.Ok)
      assertEquals(1, httpCalls.get())
      assertNull(RefreshOptions.fromMap(mapOf("force" to true)).lockTimeoutMs)
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun concurrentRefreshesSerializeViaReentrantLockAndRotateOnce() {
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L) // expired
    val cipher = JvmAesGcmAuthCipher()
    val storage = EncryptedCredentialStorage(tempDir, cipher)
    val markerStorage = FileSignInMarkerStorage(tempDir)
    val installStorage = FileInstallMarkerStorage(tempDir)

    val firstHttpStarted = CountDownLatch(1)
    val releaseFirstHttp = CountDownLatch(1)
    val httpCalls = AtomicInteger(0)

    val httpClient = StubAuthHttpClient {
      val n = httpCalls.incrementAndGet()
      firstHttpStarted.countDown()
      assertTrue(releaseFirstHttp.await(5, TimeUnit.SECONDS))
      AuthHttpResponse(
        statusCode = 200,
        body = """{"token_type":"Bearer","access_token":"at_rot_$n","refresh_token":"rt_rot_$n","expires_in":900,"family_id":"oaf_01ANDROID"}"""
      )
    }

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = markerStorage,
      installMarkerStorage = installStorage,
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "android-concurrent-1" }
    )
    store.saveCredentials(makeRecord())

    val executor = Executors.newFixedThreadPool(2)
    try {
      val futureA = executor.submit<RefreshResult> {
        store.refresh(RefreshOptions(force = true, staleAccessToken = "at_android_initial"))
      }
      assertTrue(firstHttpStarted.await(5, TimeUnit.SECONDS))

      val futureB = executor.submit<RefreshResult> {
        store.refresh(RefreshOptions(force = true, staleAccessToken = "at_android_initial"))
      }

      releaseFirstHttp.countDown()

      val resA = futureA.get(5, TimeUnit.SECONDS)
      val resB = futureB.get(5, TimeUnit.SECONDS)

      assertEquals(1, httpCalls.get())
      val expected = RefreshResult.Ok(
        accessToken = "at_rot_1",
        accessExpiresAt = OutpostAuthStoreCore.formatIso8601Utc(clockMs.get() + 900_000L),
        familyId = "oaf_01ANDROID"
      )
      assertEquals(expected, resA)
      assertEquals(expected, resB)
      val stored = (storage.read() as CredentialReadResult.Ok).record
      assertNull(stored.pendingAttemptId)
      assertTrue(markerStorage.read().signedIn)
    } finally {
      executor.shutdownNow()
    }
  }

  @Test
  fun pendingAttemptIdPersistedBeforeSendPreservedAcrossTransientErrorAndReusedOnRetry() {
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L)
    val storage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher())
    val markerStorage = FileSignInMarkerStorage(tempDir)
    val installStorage = FileInstallMarkerStorage(tempDir)
    val attemptCounter = AtomicInteger(0)
    val persistedBeforeSend = AtomicReference<String?>(null)

    val httpClient = StubAuthHttpClient {
      AuthHttpResponse(statusCode = 503, body = """{"error":"server_error"}""")
    }

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = markerStorage,
      installMarkerStorage = installStorage,
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "android-attempt-${attemptCounter.incrementAndGet()}" },
      onBeforeRefreshRequest = { rec -> persistedBeforeSend.set(rec.pendingAttemptId) }
    )
    store.saveCredentials(makeRecord())

    val first = store.refresh()
    assertTrue(first is RefreshResult.TransientError)
    assertEquals(503, (first as RefreshResult.TransientError).httpStatus)
    assertEquals("android-attempt-1", persistedBeforeSend.get())
    assertEquals("android-attempt-1", (storage.read() as CredentialReadResult.Ok).record.pendingAttemptId)

    // Retry 2 hours later -> must reuse identical pending_attempt_id.
    clockMs.addAndGet(7_200_000L)
    httpClient.handler = {
      AuthHttpResponse(
        statusCode = 200,
        body = """{"token_type":"Bearer","access_token":"at_recovered","refresh_token":"rt_recovered","expires_in":900,"family_id":"oaf_01ANDROID"}"""
      )
    }

    val second = store.refresh()
    assertEquals(
      RefreshResult.Ok(
        accessToken = "at_recovered",
        accessExpiresAt = OutpostAuthStoreCore.formatIso8601Utc(clockMs.get() + 900_000L),
        familyId = "oaf_01ANDROID"
      ),
      second
    )
    val reqs = httpClient.snapshotRequests()
    assertEquals(2, reqs.size)
    assertEquals("1", reqs[0].headers["X-Outpost-Mobile-Protocol"])
    assertEquals("android-attempt-1", reqs[0].formFields.first { it.first == "attempt_id" }.second)
    assertEquals("android-attempt-1", reqs[1].formFields.first { it.first == "attempt_id" }.second)
    assertEquals(1, attemptCounter.get())
    assertNull((storage.read() as CredentialReadResult.Ok).record.pendingAttemptId)
  }

  @Test
  fun appTooOldPreservesCredentialsPendingAttemptIdAndSignInMarker() {
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L)
    val storage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher())
    val markerStorage = FileSignInMarkerStorage(tempDir)
    val httpClient = StubAuthHttpClient {
      AuthHttpResponse(
        statusCode = 426,
        body = """{"error":"app_too_old","min_mobile_protocol_revision":3}"""
      )
    }

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = markerStorage,
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "attempt-kept-426" }
    )
    store.saveCredentials(makeRecord())

    val result = store.refresh()
    assertEquals(RefreshResult.AppTooOld(minMobileProtocolRevision = 3, serverVersion = null), result)
    val stored = (storage.read() as CredentialReadResult.Ok).record
    assertEquals("rt_android_initial+slash/eq=", stored.refreshToken)
    assertEquals("attempt-kept-426", stored.pendingAttemptId)
    assertTrue(markerStorage.read().signedIn)
  }

  @Test
  fun definitiveInvalidGrantClearsCredentialsAndSignInMarker() {
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L)
    val storage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher())
    val markerStorage = FileSignInMarkerStorage(tempDir)
    val httpClient = StubAuthHttpClient {
      AuthHttpResponse(statusCode = 400, body = """{"error":"invalid_grant"}""")
    }

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = markerStorage,
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = httpClient,
      clock = { clockMs.get() }
    )
    store.saveCredentials(makeRecord())

    val result = store.refresh()
    assertTrue(result is RefreshResult.TerminalRejected)
    assertEquals(TerminalRejectionReason.REFRESH_REJECTED, (result as RefreshResult.TerminalRejected).reason)
    assertEquals("invalid_grant", result.errorCode)
    assertEquals(CredentialReadResult.Empty, storage.read())
    assertFalse(markerStorage.read().signedIn)
  }

  @Test
  fun resolveTokenEndpointUrlAndFormEncoderEnforceHttpsAndSafeEncoding() {
    assertNull(OutpostAuthStoreCore.resolveTokenEndpointUrl("http://remote.example.com"))
    assertEquals(
      "https://outpost.example.com/api/v1/oauth/token",
      OutpostAuthStoreCore.resolveTokenEndpointUrl("https://outpost.example.com/")
    )
    assertEquals(
      "http://127.0.0.1:8080/api/v1/oauth/token",
      OutpostAuthStoreCore.resolveTokenEndpointUrl("http://127.0.0.1:8080")
    )
    assertEquals("token=a%2Bb%2Fc%3Dd%26e", FormUrlEncoder.encode(listOf("token" to "a+b/c=d&e")))
  }

  @Test
  fun installMarkerAndSignInMarkerPersistAndClearCleanly() {
    val store = OutpostAuthStoreCore(
      credentialStorage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher()),
      signInMarkerStorage = FileSignInMarkerStorage(tempDir),
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = StubAuthHttpClient { error("unexpected network call") }
    )

    assertFalse(store.hasInstallMarker())
    store.writeInstallMarker()
    assertTrue(store.hasInstallMarker())

    assertFalse(store.getSignInMarker().signedIn)
    store.saveCredentials(makeRecord())
    val marker = store.getSignInMarker()
    assertTrue(marker.signedIn)
    assertEquals("oaf_01ANDROID", marker.familyId)

    store.clearCredentials()
    assertFalse(store.getSignInMarker().signedIn)
    assertNotEquals(CredentialReadResult.Empty, CredentialReadResult.Unreadable("x", "y"))
  }

  @Test
  fun temporarilyUnavailableStorageReturnsTransientErrorWithoutWiping() {
    val storage = object : CredentialStorage {
      override fun read(): CredentialReadResult =
        CredentialReadResult.TemporarilyUnavailable("io_read_failed", "Temporary I/O lock")
      override fun save(record: AuthCredentialRecord) {}
      override fun clear() {
        error("Must not clear on temporary unavailability")
      }
    }

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = FileSignInMarkerStorage(tempDir),
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = StubAuthHttpClient { error("unexpected network call") }
    )

    val result = store.refresh()
    assertTrue(result is RefreshResult.TransientError)
    assertEquals("io_read_failed", (result as RefreshResult.TransientError).errorCode)
  }

  @Test(expected = java.io.IOException::class)
  fun clearThrowsWhenTargetFileCannotBeDeleted() {
    // A non-empty directory at the target path causes File.delete() to return false.
    val blockerDir = File(tempDir, EncryptedCredentialStorage.DEFAULT_FILENAME)
    blockerDir.mkdirs()
    File(blockerDir, "child").writeText("keep")

    val storage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher())
    storage.clear()
  }

  @Test
  fun signInMarkerPersistsOptionalUserIdAcrossRefreshesAndClearsOnSignOut() {
    val clockMs = AtomicLong(baseTimeMs)
    val markerStorage = FileSignInMarkerStorage(tempDir)
    val httpClient = StubAuthHttpClient {
      AuthHttpResponse(
        statusCode = 200,
        body = """{"token_type":"Bearer","access_token":"at_refreshed","refresh_token":"rt_refreshed","expires_in":900,"family_id":"oaf_01ANDROID"}"""
      )
    }
    val store = OutpostAuthStoreCore(
      credentialStorage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher()),
      signInMarkerStorage = markerStorage,
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "attempt-uid-android-1" }
    )

    // Updating user_id while signed out is a safe no-op.
    store.updateSignInMarkerUserId("usr_before_signin")
    assertEquals(SignInMarker.SIGNED_OUT, store.getSignInMarker())

    store.saveCredentials(makeRecord(expiresAtMs = baseTimeMs + 300_000L))
    assertTrue(store.getSignInMarker().signedIn)
    assertNull(store.getSignInMarker().userId)

    store.updateSignInMarkerUserId("usr_alice")
    val marker = store.getSignInMarker()
    assertTrue(marker.signedIn)
    assertEquals("usr_alice", marker.userId)
    assertEquals("usr_alice", marker.toMap()["userId"])

    val rawJson = File(tempDir, FileSignInMarkerStorage.DEFAULT_FILENAME).readText(Charsets.UTF_8)
    assertTrue("Expected canonical user_id in JSON: $rawJson", rawJson.contains("\"user_id\":\"usr_alice\""))

    // Routine refresh preserves user_id for same (instanceUrl, familyId).
    clockMs.set(baseTimeMs + 600_000L)
    val refreshResult = store.refresh()
    assertTrue(refreshResult is RefreshResult.Ok)
    assertEquals("usr_alice", store.getSignInMarker().userId)

    // Sign-out clears marker completely.
    store.clearCredentials()
    assertEquals(SignInMarker.SIGNED_OUT, store.getSignInMarker())
    store.updateSignInMarkerUserId("usr_after_signout")
    assertEquals(SignInMarker.SIGNED_OUT, store.getSignInMarker())
  }

  @Test
  fun sharedMetadataStoresCapabilitiesAppLockAndDriveFoldersSeparatelyWithoutAffectingSignInState() {
    val clockMs = AtomicLong(baseTimeMs)
    val metaDir = File(tempDir, FileSharedMetadataStorage.DIRECTORY_NAME)
    val sharedMeta = FileSharedMetadataStorage(metaDir)
    val httpMode = AtomicReference("app_too_old")
    val httpClient = StubAuthHttpClient {
      if (httpMode.get() == "app_too_old") {
        AuthHttpResponse(
          statusCode = 426,
          body = """{"error":"app_too_old","min_mobile_protocol_revision":2}"""
        )
      } else {
        AuthHttpResponse(
          statusCode = 400,
          body = """{"error":"invalid_grant","error_description":"revoked"}"""
        )
      }
    }
    val store = OutpostAuthStoreCore(
      credentialStorage = EncryptedCredentialStorage(tempDir, JvmAesGcmAuthCipher()),
      signInMarkerStorage = FileSignInMarkerStorage(tempDir),
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      sharedMetadataStorage = sharedMeta,
      httpClient = httpClient,
      clock = { clockMs.get() },
      generateAttemptId = { "attempt-meta-android-1" }
    )

    assertNull(store.getSharedCapabilities())
    assertEquals(SharedAppLockMetadata(appLockEnabled = false), store.getSharedAppLock())
    assertNull(store.getSharedDriveFolderSnapshot())

    val caps = SharedCapabilitiesMetadata(
      instanceUrl = "https://outpost.example.com",
      capabilities = listOf("scratchpad_append", "drive_write_etag"),
      serverVersion = "1.0.5",
      updatedAt = "2026-12-22T00:00:00.000Z"
    )
    val lockMeta = SharedAppLockMetadata(appLockEnabled = true, updatedAt = "2026-12-22T00:00:00.000Z")
    val folders = SharedDriveFolderSnapshot(
      instanceUrl = "https://outpost.example.com",
      userId = "usr_alice",
      folders = listOf(
        SharedDriveFolderEntry(id = "fld_1", name = "Projects", parentId = null, path = "/Projects"),
        SharedDriveFolderEntry(id = "fld_2", name = "Taxes", parentId = "fld_1", path = "/Projects/Taxes")
      ),
      lastUsedFolderId = "fld_2",
      updatedAt = "2026-12-22T00:00:00.000Z"
    )

    // Writing shared metadata while signed out NEVER determines sign-in state.
    store.setSharedCapabilities(caps)
    store.setSharedAppLock(lockMeta)
    store.setSharedDriveFolderSnapshot(folders)
    assertEquals(SignInMarker.SIGNED_OUT, store.getSignInMarker())
    assertEquals(caps.copy(capabilities = listOf("drive_write_etag", "scratchpad_append")), store.getSharedCapabilities())
    assertTrue(store.getSharedCapabilities()!!.hasCapability("drive_write_etag"))
    assertEquals(lockMeta, store.getSharedAppLock())
    assertEquals(folders, store.getSharedDriveFolderSnapshot())

    // app_too_old preserves shared metadata.
    store.saveCredentials(makeRecord(expiresAtMs = baseTimeMs - 60_000L))
    assertTrue(store.refresh() is RefreshResult.AppTooOld)
    assertTrue(store.getSharedAppLock().appLockEnabled)
    assertEquals(folders, store.getSharedDriveFolderSnapshot())

    // Definitive invalid_grant clears credentials, marker, and all shared metadata.
    httpMode.set("invalid_grant")
    assertTrue(store.refresh() is RefreshResult.TerminalRejected)
    assertNull(store.getSharedCapabilities())
    assertFalse(store.getSharedAppLock().appLockEnabled)
    assertNull(store.getSharedDriveFolderSnapshot())

    // Explicit clearCredentials() also wipes all shared metadata.
    store.saveCredentials(makeRecord(expiresAtMs = baseTimeMs + 900_000L))
    store.setSharedCapabilities(caps)
    store.setSharedAppLock(lockMeta)
    store.setSharedDriveFolderSnapshot(folders)
    store.clearCredentials()
    assertNull(store.getSharedCapabilities())
    assertFalse(store.getSharedAppLock().appLockEnabled)
    assertNull(store.getSharedDriveFolderSnapshot())
  }

  @Test
  fun clearCredentialsAndClearShareHandoffWipeCapturesAndDriveFoldersSnapshot() {
    val dir = File(tempDir, "share-handoff-wipe-android").apply { mkdirs() }
    val metaDir = File(dir, FileSharedMetadataStorage.DIRECTORY_NAME)
    val handoffDir = File(dir, FileSharedMetadataStorage.SHARE_HANDOFF_DIRECTORY_NAME)
    val capturesDir = File(handoffDir, "captures").apply { mkdirs() }
    val filesDir = File(handoffDir, "files/cap_android_1").apply { mkdirs() }
    val captureFile = File(capturesDir, "cap_android_1.json").apply {
      writeText("""{"schemaVersion":1,"captureId":"cap_android_1"}""")
    }
    val stagedFile = File(filesDir, "photo.jpg").apply { writeText("img-bytes") }

    val sharedMeta = FileSharedMetadataStorage(
      storageDir = metaDir,
      shareHandoffDir = handoffDir
    )
    val store = OutpostAuthStoreCore(
      credentialStorage = EncryptedCredentialStorage(dir, JvmAesGcmAuthCipher()),
      signInMarkerStorage = FileSignInMarkerStorage(dir),
      installMarkerStorage = FileInstallMarkerStorage(dir),
      sharedMetadataStorage = sharedMeta
    )

    store.saveCredentials(makeRecord(expiresAtMs = baseTimeMs + 900_000L))
    store.setSharedDriveFolderSnapshot(
      SharedDriveFolderSnapshot(
        instanceUrl = "https://outpost.example.com",
        userId = "usr_alice",
        folders = listOf(SharedDriveFolderEntry(id = "fld_1", name = "Receipts", parentId = null, path = "/Receipts")),
        lastUsedFolderId = "fld_1",
        updatedAt = "2026-12-22T09:00:00.000Z"
      )
    )

    store.clearCredentials()

    assertNull(store.getSharedDriveFolderSnapshot())
    assertFalse(captureFile.exists())
    assertFalse(stagedFile.exists())
    assertFalse(handoffDir.exists())

    // Direct clearShareHandoff() also wipes captures independently.
    capturesDir.mkdirs()
    captureFile.writeText("""{"schemaVersion":1,"captureId":"cap_android_2"}""")
    store.clearShareHandoff()
    assertFalse(handoffDir.exists())
  }

  @Test
  fun noBackupFileStoreRoundTripsTextBinaryDirectoryAndFileOperations() {
    val noBackupDir = File(tempDir, "no_backup").apply { mkdirs() }
    val store = NoBackupFileStore(noBackupDir)

    val baseUri = store.getBaseDirUri()
    assertTrue("Expected file:// URI, got $baseUri", baseUri.startsWith("file://"))
    assertEquals(noBackupDir.canonicalFile.path, File(baseUri.removePrefix("file://")).canonicalFile.path)

    // ensureDir + exists across raw path and file:// path
    val intakeDir = File(noBackupDir, "outpost-intake")
    val intakeDirUri = "file://${intakeDir.canonicalFile.path}"
    assertFalse(store.exists(intakeDirUri))
    assertTrue(store.ensureDir(intakeDirUri))
    assertTrue(store.exists(intakeDirUri))
    assertTrue(store.exists(intakeDir.absolutePath))

    // Text write/read (UTF-8 + literal %20 filename + auto parent dir creation + overwrite + missing)
    val metaPath = "${intakeDirUri}/nested/Report%20Q3.intake.json"
    assertNull(store.readText(metaPath))
    val payload1 = """{"id":"intake_1","title":"Café — 🗓️"}"""
    store.writeText(metaPath, payload1)
    assertTrue(store.exists(metaPath))
    assertEquals(payload1, store.readText(metaPath))
    assertTrue(
      "Literal %20 filename must be preserved on disk",
      File(intakeDir, "nested/Report%20Q3.intake.json").exists()
    )
    val payload2 = """{"id":"intake_1","title":"Updated"}"""
    store.writeText(metaPath, payload2)
    assertEquals(payload2, store.readText(metaPath))

    // Binary write/read (raw + Base64 + empty + missing)
    val binPath = "${intakeDirUri}/blobs/sample.bin"
    assertNull(store.readBytes(binPath))
    assertNull(store.readBytesBase64(binPath))
    val rawBytes = byteArrayOf(0x00, 0x01, 0x7f, 0x80.toByte(), 0xff.toByte(), 0x42)
    store.writeBytes(binPath, rawBytes)
    assertTrue(rawBytes.contentEquals(store.readBytes(binPath)))
    val b64 = store.readBytesBase64(binPath)
    assertEquals(Base64Codec.encode(rawBytes), b64)

    val emptyBinPath = "${intakeDirUri}/blobs/empty.bin"
    store.writeBytesBase64(emptyBinPath, "")
    assertTrue(store.exists(emptyBinPath))
    assertTrue(ByteArray(0).contentEquals(store.readBytes(emptyBinPath)))
    assertEquals("", store.readBytesBase64(emptyBinPath))

    // listFiles returns sorted relative POSIX paths of regular files recursively
    assertEquals(
      listOf("blobs/empty.bin", "blobs/sample.bin", "nested/Report%20Q3.intake.json"),
      store.listFiles(intakeDirUri)
    )
    assertEquals(emptyList<String>(), store.listFiles("${baseUri}/does-not-exist"))

    // sizeBytes returns file size or recursive directory total (0 if missing)
    assertEquals(rawBytes.size.toLong(), store.sizeBytes(binPath))
    val expectedDirSize = payload2.toByteArray(Charsets.UTF_8).size.toLong() + rawBytes.size.toLong()
    assertEquals(expectedDirSize, store.sizeBytes(intakeDirUri))
    assertEquals(0L, store.sizeBytes("${baseUri}/missing-path"))

    // copyFile creates parent dirs, overwrites destination, preserves source
    val copyDest = "${baseUri}/outpost-handoff/files/cap_1/copied.bin"
    store.copyFile(binPath, copyDest)
    assertTrue(store.exists(binPath))
    assertTrue(rawBytes.contentEquals(store.readBytes(copyDest)))
    val replacementBytes = byteArrayOf(9, 8, 7)
    store.writeBytes(binPath, replacementBytes)
    store.copyFile(binPath, copyDest)
    assertTrue(replacementBytes.contentEquals(store.readBytes(copyDest)))

    // moveFile creates parent dirs, overwrites destination, removes source, and no-ops on same path
    val moveDest = "${baseUri}/outpost-handoff/files/cap_2/moved.bin"
    store.writeBytes(moveDest, byteArrayOf(1))
    store.moveFile(copyDest, moveDest)
    assertFalse(store.exists(copyDest))
    assertTrue(replacementBytes.contentEquals(store.readBytes(moveDest)))
    store.moveFile(moveDest, moveDest)
    assertTrue(replacementBytes.contentEquals(store.readBytes(moveDest)))

    // removeIfEmptyDir removes only empty directories
    val emptyDir = "${baseUri}/outpost-handoff/files/cap_1"
    assertTrue(store.exists(emptyDir))
    store.removeIfEmptyDir(intakeDirUri) // non-empty -> kept
    assertTrue(store.exists(intakeDirUri))
    store.removeIfEmptyDir(moveDest) // regular file -> kept
    assertTrue(store.exists(moveDest))
    store.removeIfEmptyDir(emptyDir) // empty -> removed
    assertFalse(store.exists(emptyDir))
    store.removeIfEmptyDir("${baseUri}/never-existed") // missing -> no-op

    // clearDirContents empties directory while keeping the directory itself (and creates if missing)
    store.clearDirContents(intakeDirUri)
    assertTrue(store.exists(intakeDirUri))
    assertEquals(emptyList<String>(), store.listFiles(intakeDirUri))
    assertEquals(0L, store.sizeBytes(intakeDirUri))
    val freshClearedDir = "${baseUri}/outpost-transfers/fresh"
    store.clearDirContents(freshClearedDir)
    assertTrue(store.exists(freshClearedDir))

    // remove deletes files and directories recursively and no-ops on missing paths
    store.remove("${baseUri}/outpost-handoff")
    assertFalse(store.exists("${baseUri}/outpost-handoff"))
    store.remove("${baseUri}/outpost-handoff") // idempotent no-op
  }

  @Test
  fun noBackupFileStoreEnforcesStrictPathConfinementAndRejectsSymlinkEscapes() {
    val noBackupDir = File(tempDir, "no_backup").apply { mkdirs() }
    val siblingFilesDir = File(tempDir, "files").apply { mkdirs() }
    val externalSecret = File(siblingFilesDir, "secret.txt").apply { writeText("keep-me") }
    val store = NoBackupFileStore(noBackupDir)
    val baseUri = store.getBaseDirUri()

    fun assertRejected(label: String, block: () -> Unit) {
      var threw = false
      try {
        block()
      } catch (_: NoBackupPathException) {
        threw = true
      }
      assertTrue("Expected NoBackupPathException for $label", threw)
    }

    val escapedSibling = "file://${externalSecret.canonicalFile.path}"
    val escapedTraversal = "${baseUri}/../files/secret.txt"
    val escapedPrefixCollision = File(tempDir, "no_backup_other/evil.txt").absolutePath

    assertRejected("ensureDir outside") { store.ensureDir(siblingFilesDir.absolutePath) }
    assertRejected("exists outside") { store.exists(escapedSibling) }
    assertRejected("exists traversal") { store.exists(escapedTraversal) }
    assertRejected("exists prefix collision") { store.exists(escapedPrefixCollision) }
    assertRejected("readText outside") { store.readText(escapedSibling) }
    assertRejected("writeText traversal") { store.writeText(escapedTraversal, "pwn") }
    assertRejected("readBytes outside") { store.readBytes(escapedSibling) }
    assertRejected("writeBytes outside") { store.writeBytes(escapedSibling, byteArrayOf(1)) }
    assertRejected("remove outside") { store.remove(escapedSibling) }
    assertRejected("removeIfEmptyDir outside") { store.removeIfEmptyDir(siblingFilesDir.absolutePath) }
    assertRejected("clearDirContents outside") { store.clearDirContents(siblingFilesDir.absolutePath) }
    assertRejected("sizeBytes outside") { store.sizeBytes(escapedSibling) }
    assertRejected("listFiles outside") { store.listFiles(siblingFilesDir.absolutePath) }
    assertRejected("content:// URI") { store.readText("content://example/item") }
    assertRejected("empty path") { store.exists("   ") }

    val insideFile = "${baseUri}/outpost-intake/a.txt"
    store.writeText(insideFile, "ok")
    assertRejected("copyFile src outside") { store.copyFile(escapedSibling, "${baseUri}/outpost-intake/b.txt") }
    assertRejected("copyFile dest outside") { store.copyFile(insideFile, escapedSibling) }
    assertRejected("moveFile src outside") { store.moveFile(escapedSibling, "${baseUri}/outpost-intake/b.txt") }
    assertRejected("moveFile dest outside") { store.moveFile(insideFile, escapedSibling) }

    // Destructive and file-targeted operations MUST NOT target the noBackupFilesDir root itself.
    assertRejected("remove root") { store.remove(baseUri) }
    assertRejected("removeIfEmptyDir root") { store.removeIfEmptyDir(baseUri) }
    assertRejected("clearDirContents root") { store.clearDirContents(baseUri) }
    assertRejected("writeText root") { store.writeText(baseUri, "nope") }
    assertRejected("readText root") { store.readText(baseUri) }

    // Symlink pointing outside noBackupFilesDir must never expose or delete the external target.
    val linkParent = File(noBackupDir, "outpost-intake/sub").apply { mkdirs() }
    val symlink = File(linkParent, "escape-link")
    java.nio.file.Files.createSymbolicLink(symlink.toPath(), siblingFilesDir.toPath())
    assertRejected("readText via symlink escape") {
      store.readText("${baseUri}/outpost-intake/sub/escape-link/secret.txt")
    }
    assertRejected("remove symlink target outside") {
      store.remove("${baseUri}/outpost-intake/sub/escape-link")
    }

    // Removing the parent directory inside no_backup unlinks the symlink without touching externalSecret.
    store.remove("${baseUri}/outpost-intake/sub")
    assertFalse(symlink.exists())
    assertTrue("External target must remain untouched", externalSecret.exists())
    assertEquals("keep-me", externalSecret.readText())

    // Removing an inbound symlink inside no_backup deletes only the symlink, preserving its target.
    val realTarget = File(noBackupDir, "outpost-intake/real.txt").apply {
      parentFile?.mkdirs()
      writeText("preserve-target")
    }
    val inboundLink = File(noBackupDir, "outpost-intake/inbound-link.txt")
    java.nio.file.Files.createSymbolicLink(inboundLink.toPath(), realTarget.toPath())
    store.remove("${baseUri}/outpost-intake/inbound-link.txt")
    assertFalse(inboundLink.exists())
    assertTrue(realTarget.exists())
    assertEquals("preserve-target", realTarget.readText())
  }

  @Test
  fun noBackupFileStoreStreamsCrossBoundaryCopiesAndMovesOnlyBetweenNoBackupAndAllowedPeers() {
    val noBackupDir = File(tempDir, "no_backup").apply { mkdirs() }
    val filesDir = File(tempDir, "files").apply { mkdirs() }
    val cacheDir = File(tempDir, "cache").apply { mkdirs() }
    val outsideDir = File(tempDir, "outside").apply { mkdirs() }

    val store = NoBackupFileStore(
      baseDir = noBackupDir,
      allowedTransferPeerDirs = listOf(filesDir, cacheDir)
    )
    val nbBase = store.getBaseDirUri()
    val filesBase = "file://${filesDir.canonicalFile.path}"
    val cacheBase = "file://${cacheDir.canonicalFile.path}"
    val outsideBase = "file://${outsideDir.canonicalFile.path}"

    // no_backup -> filesDir copy (e.g. Mail share attachment staging)
    val handoffSrc = "${nbBase}/outpost-handoff/files/cap_1/Report%20Q3.pdf"
    val pendingDest = "${filesBase}/outpost-storage/pending-uploads/Report%20Q3.pdf"
    store.writeBytes(handoffSrc, byteArrayOf(10, 20, 30, 40))
    store.copyFile(handoffSrc, pendingDest)
    assertTrue(store.exists(handoffSrc))
    assertTrue(
      byteArrayOf(10, 20, 30, 40).contentEquals(
        File(filesDir, "outpost-storage/pending-uploads/Report%20Q3.pdf").readBytes()
      )
    )

    // no_backup -> filesDir move (e.g. Available Offline relocation)
    val offlineSrc = "${nbBase}/outpost-offline/video.mp4"
    val availableDest = "${filesBase}/outpost-storage/available-offline/video.mp4"
    store.writeBytes(offlineSrc, byteArrayOf(1, 2, 3, 4, 5))
    store.moveFile(offlineSrc, availableDest)
    assertFalse(store.exists(offlineSrc))
    assertTrue(
      byteArrayOf(1, 2, 3, 4, 5).contentEquals(
        File(filesDir, "outpost-storage/available-offline/video.mp4").readBytes()
      )
    )

    // cacheDir -> no_backup copy
    val cacheFile = File(cacheDir, "tmp.bin").apply { writeBytes(byteArrayOf(7, 7)) }
    val nbDest = "${nbBase}/outpost-transfers/staged.bin"
    store.copyFile("${cacheBase}/tmp.bin", nbDest)
    assertTrue(cacheFile.exists())
    assertTrue(byteArrayOf(7, 7).contentEquals(store.readBytes(nbDest)))

    // Reject peer-to-peer transfers where neither end is in no_backup, and reject outside paths.
    fun assertRejected(label: String, block: () -> Unit) {
      var threw = false
      try {
        block()
      } catch (_: NoBackupPathException) {
        threw = true
      }
      assertTrue("Expected NoBackupPathException for $label", threw)
    }

    assertRejected("filesDir -> filesDir copy") {
      store.copyFile(pendingDest, "${filesBase}/outpost-storage/dup.pdf")
    }
    assertRejected("filesDir -> cacheDir move") {
      store.moveFile(pendingDest, "${cacheBase}/moved.pdf")
    }
    assertRejected("no_backup -> outside copy") {
      store.copyFile(handoffSrc, "${outsideBase}/leak.pdf")
    }
    assertRejected("outside -> no_backup copy") {
      File(outsideDir, "ext.bin").writeBytes(byteArrayOf(9))
      store.copyFile("${outsideBase}/ext.bin", "${nbBase}/outpost-transfers/ext.bin")
    }
  }

  @Test
  fun encryptedCredentialStorageClassifiesTransientKeyStoreErrorsAsTemporarilyUnavailableAndPermanentErrorsAsUnreadable() {
    val realCipher = JvmAesGcmAuthCipher()
    var nextDecryptFailure: Throwable? = null
    val faultCipher = object : AuthCipher {
      override fun encrypt(plaintext: ByteArray): EncryptedEnvelope = realCipher.encrypt(plaintext)
      override fun decrypt(envelope: EncryptedEnvelope): ByteArray {
        nextDecryptFailure?.let { throw it }
        return realCipher.decrypt(envelope)
      }
    }

    val storage = EncryptedCredentialStorage(tempDir, faultCipher)
    val record = makeRecord()
    storage.save(record)

    val store = OutpostAuthStoreCore(
      credentialStorage = storage,
      signInMarkerStorage = FileSignInMarkerStorage(tempDir),
      installMarkerStorage = FileInstallMarkerStorage(tempDir),
      httpClient = StubAuthHttpClient { error("unexpected network call") },
      clock = { baseTimeMs }
    )

    // 1. Transient KeyStore/Keymaster errors -> TemporarilyUnavailable (never terminal wipe).
    for (transientError in listOf(
      KeyStoreException("AndroidKeyStore HAL temporarily busy"),
      UnrecoverableKeyException("Failed to obtain information about key"),
      ProviderException("Keystore operation failed", RuntimeException("Keymaster error -1000")),
      GeneralSecurityException("Transient Keymaster IPC failure")
    )) {
      nextDecryptFailure = transientError
      val read = storage.read()
      assertTrue(
        "Expected TemporarilyUnavailable for ${transientError.javaClass.simpleName}, got $read",
        read is CredentialReadResult.TemporarilyUnavailable
      )
      val refresh = store.refresh()
      assertTrue(
        "Expected TransientError from refresh for ${transientError.javaClass.simpleName}, got $refresh",
        refresh is RefreshResult.TransientError
      )
    }

    // Credentials remain intact on disk and decrypt cleanly once the transient error clears.
    nextDecryptFailure = null
    assertEquals(CredentialReadResult.Ok(record), storage.read())

    // 2. Permanent key invalidation or AEAD tag failures (direct or wrapped) -> Unreadable.
    for (permanentError in listOf(
      KeyPermanentlyInvalidatedException("Key invalidated"),
      ProviderException("Keystore op failed", KeyPermanentlyInvalidatedException("Key invalidated")),
      GeneralSecurityException("Keystore op failed", KeyPermanentlyInvalidatedException("Key invalidated")),
      AEADBadTagException("GCM tag mismatch"),
      ProviderException("Keystore decrypt failed", AEADBadTagException("GCM tag mismatch")),
      GeneralSecurityException("Decrypt failed", AEADBadTagException("GCM tag mismatch"))
    )) {
      nextDecryptFailure = permanentError
      val read = storage.read()
      assertTrue(
        "Expected Unreadable for ${permanentError.javaClass.simpleName}, got $read",
        read is CredentialReadResult.Unreadable
      )
      val refresh = store.refresh()
      assertTrue(
        "Expected TerminalRejected from refresh for ${permanentError.javaClass.simpleName}, got $refresh",
        refresh is RefreshResult.TerminalRejected &&
          refresh.reason == TerminalRejectionReason.UNREADABLE_CREDENTIALS
      )
    }
  }

  @Test
  fun androidKeyStoreAuthCipherCachesSecretKeyHandleAndRecoversFromTransientKeyStoreErrors() {
    val random = SecureRandom()
    var backingKey: SecretKey? = JvmAesGcmAuthCipher.generateKey()
    val keyLoadCalls = AtomicInteger(0)
    val keyGenCalls = AtomicInteger(0)
    var nextLoadFailure: Throwable? = null
    var nextDecryptFailure: Throwable? = null

    fun createCipher(): AndroidKeyStoreAuthCipher = AndroidKeyStoreAuthCipher(
      keyAlias = "test_alias",
      keyLoader = {
        keyLoadCalls.incrementAndGet()
        nextLoadFailure?.let { throw it }
        backingKey
      },
      keyGenerator = {
        keyGenCalls.incrementAndGet()
        JvmAesGcmAuthCipher.generateKey().also { backingKey = it }
      },
      keyDeleter = { backingKey = null },
      cipherEncrypt = { key, plaintext ->
        val iv = ByteArray(12).also { random.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        iv to c.doFinal(plaintext)
      },
      cipherDecrypt = { key, iv, ciphertext ->
        nextDecryptFailure?.let { throw it }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        c.doFinal(ciphertext)
      }
    )

    val cipher = createCipher()
    val storage = EncryptedCredentialStorage(tempDir, cipher)
    val record = makeRecord()
    storage.save(record)
    assertEquals(1, keyLoadCalls.get())
    assertEquals(0, keyGenCalls.get())

    // Sequential reads reuse the cached SecretKey handle without redundant KeyStore HAL loads.
    repeat(5) {
      assertEquals(CredentialReadResult.Ok(record), storage.read())
    }
    assertEquals(1, keyLoadCalls.get())

    // Fresh cipher instance reading an existing encrypted file loads the key once and caches it.
    keyLoadCalls.set(0)
    val coldCipher = createCipher()
    val coldStorage = EncryptedCredentialStorage(tempDir, coldCipher)
    repeat(5) {
      assertEquals(CredentialReadResult.Ok(record), coldStorage.read())
    }
    assertEquals(1, keyLoadCalls.get())

    // Transient ProviderException during decrypt returns TemporarilyUnavailable and clears
    // the cached SecretKey handle so the next read reloads cleanly and succeeds.
    nextDecryptFailure = ProviderException("Keymaster HAL binder died")
    val transientRead = coldStorage.read()
    assertTrue("Expected TemporarilyUnavailable, got $transientRead", transientRead is CredentialReadResult.TemporarilyUnavailable)
    assertEquals("keystore_provider_unavailable", (transientRead as CredentialReadResult.TemporarilyUnavailable).code)

    nextDecryptFailure = null
    assertEquals(CredentialReadResult.Ok(record), coldStorage.read())
    assertEquals(2, keyLoadCalls.get())

    // Subsequent reads reuse the reloaded cached handle again.
    assertEquals(CredentialReadResult.Ok(record), coldStorage.read())
    assertEquals(2, keyLoadCalls.get())

    // Transient GeneralSecurityException during key load returns TemporarilyUnavailable.
    val failingLoadCipher = createCipher()
    val failingLoadStorage = EncryptedCredentialStorage(tempDir, failingLoadCipher)
    nextLoadFailure = KeyStoreException("Keystore service temporarily unavailable")
    val loadErr = failingLoadStorage.read()
    assertTrue("Expected TemporarilyUnavailable on key load failure, got $loadErr", loadErr is CredentialReadResult.TemporarilyUnavailable)
    nextLoadFailure = null
    assertEquals(CredentialReadResult.Ok(record), failingLoadStorage.read())

    // Permanent KeyPermanentlyInvalidatedException during decrypt clears cached handle and returns Unreadable.
    nextDecryptFailure = KeyPermanentlyInvalidatedException("Key invalidated")
    val invalidatedRead = coldStorage.read()
    assertTrue("Expected Unreadable on KeyPermanentlyInvalidatedException, got $invalidatedRead", invalidatedRead is CredentialReadResult.Unreadable)
    assertEquals("key_permanently_invalidated", (invalidatedRead as CredentialReadResult.Unreadable).code)
    nextDecryptFailure = null

    // Real AES-GCM ciphertext tampering triggers AEADBadTagException -> Unreadable.
    val credFile = File(tempDir, EncryptedCredentialStorage.DEFAULT_FILENAME)
    val tampered = credFile.readText().replace("\"ct\":\"", "\"ct\":\"AAAA")
    credFile.writeText(tampered)
    val tamperedRead = coldStorage.read()
    assertTrue("Expected Unreadable on AEAD tag failure, got $tamperedRead", tamperedRead is CredentialReadResult.Unreadable)
    assertEquals("aead_auth_failed", (tamperedRead as CredentialReadResult.Unreadable).code)

    // Android 11 transient null from KeyStore.getKey(): retrying once on a fresh KeyStore
    // recovers cleanly without wiping, while a genuinely missing key still reports Unreadable.
    storage.save(record)
    var returnNullOnce = true
    val retryLoadCalls = AtomicInteger(0)
    val flakyNullCipher = AndroidKeyStoreAuthCipher(
      keyAlias = "test_alias",
      keyLoader = {
        retryLoadCalls.incrementAndGet()
        if (returnNullOnce) {
          returnNullOnce = false
          null
        } else {
          backingKey
        }
      },
      keyGenerator = { JvmAesGcmAuthCipher.generateKey().also { backingKey = it } },
      keyDeleter = { backingKey = null },
      cipherEncrypt = { key, plaintext ->
        val iv = ByteArray(12).also { random.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        iv to c.doFinal(plaintext)
      },
      cipherDecrypt = { key, iv, ciphertext ->
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        c.doFinal(ciphertext)
      }
    )
    val flakyNullStorage = EncryptedCredentialStorage(tempDir, flakyNullCipher)
    assertEquals(CredentialReadResult.Ok(record), flakyNullStorage.read())
    assertEquals(2, retryLoadCalls.get())
    // Reloaded key is cached for subsequent reads.
    assertEquals(CredentialReadResult.Ok(record), flakyNullStorage.read())
    assertEquals(2, retryLoadCalls.get())

    // Wrapped KeyPermanentlyInvalidatedException during encrypt regenerates key and succeeds.
    var throwWrappedInvalidatedOnce = true
    val regenCalls = AtomicInteger(0)
    val wrappedEncryptCipher = AndroidKeyStoreAuthCipher(
      keyAlias = "test_alias",
      keyLoader = { backingKey },
      keyGenerator = {
        regenCalls.incrementAndGet()
        JvmAesGcmAuthCipher.generateKey().also { backingKey = it }
      },
      keyDeleter = { backingKey = null },
      cipherEncrypt = { key, plaintext ->
        if (throwWrappedInvalidatedOnce) {
          throwWrappedInvalidatedOnce = false
          throw ProviderException("Keystore op failed", KeyPermanentlyInvalidatedException("Key invalidated"))
        }
        val iv = ByteArray(12).also { random.nextBytes(it) }
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.ENCRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        iv to c.doFinal(plaintext)
      },
      cipherDecrypt = { key, iv, ciphertext ->
        val c = Cipher.getInstance("AES/GCM/NoPadding")
        c.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(EncryptedEnvelope.GCM_TAG_BITS, iv))
        c.updateAAD(EncryptedEnvelope.ASSOCIATED_DATA)
        c.doFinal(ciphertext)
      }
    )
    val wrappedEncryptStorage = EncryptedCredentialStorage(tempDir, wrappedEncryptCipher)
    wrappedEncryptStorage.save(record)
    assertEquals(1, regenCalls.get())
    assertEquals(CredentialReadResult.Ok(record), wrappedEncryptStorage.read())
  }
}

package com.tumbleweedlabs.outpost.push

import com.tumbleweedlabs.outpost.authstore.AuthCredentialRecord
import com.tumbleweedlabs.outpost.authstore.AuthHttpClient
import com.tumbleweedlabs.outpost.authstore.AuthHttpResponse
import com.tumbleweedlabs.outpost.authstore.CredentialReadResult
import com.tumbleweedlabs.outpost.authstore.CredentialStorage
import com.tumbleweedlabs.outpost.authstore.InstallMarkerStorage
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreCore
import com.tumbleweedlabs.outpost.authstore.SignInMarker
import com.tumbleweedlabs.outpost.authstore.SignInMarkerStorage
import com.tumbleweedlabs.outpost.backgroundrefresh.BackgroundTaskRunOutcome
import com.tumbleweedlabs.outpost.backgroundrefresh.WorkerExecutionOutcome
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.async
import kotlinx.coroutines.awaitAll
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.runTest
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import java.io.File
import java.security.KeyPairGenerator
import java.security.spec.ECGenParameterSpec
import java.util.concurrent.CountDownLatch
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicLong

private class JvmDevicePushKeyProvider : DevicePushKeyProvider {
  private var material: DeviceKeyMaterial? = null
  var generateCount = 0
  var deleteCount = 0

  override fun getOrCreateKeyMaterial(): DeviceKeyMaterial {
    material?.let { return it }
    val kpg = KeyPairGenerator.getInstance("EC")
    kpg.initialize(ECGenParameterSpec("secp256r1"))
    val kp = kpg.generateKeyPair()
    generateCount += 1
    return DeviceKeyMaterial(publicKey = kp.public, privateKey = kp.private).also { material = it }
  }

  override fun deleteKey() {
    deleteCount += 1
    material = null
  }
}

private class InMemoryCredentialStorage(
  initial: AuthCredentialRecord? = null
) : CredentialStorage {
  private var record: AuthCredentialRecord? = initial

  override fun read(): CredentialReadResult =
    record?.let { CredentialReadResult.Ok(it) } ?: CredentialReadResult.Empty

  override fun save(record: AuthCredentialRecord) {
    this.record = record
  }

  override fun clear() {
    this.record = null
  }
}

private class InMemorySignInMarkerStorage : SignInMarkerStorage {
  private var marker: SignInMarker = SignInMarker.SIGNED_OUT
  override fun read(): SignInMarker = marker
  override fun write(marker: SignInMarker) { this.marker = marker }
  override fun clear() { this.marker = SignInMarker.SIGNED_OUT }
}

private class InMemoryInstallMarkerStorage : InstallMarkerStorage {
  private var exists = false
  override fun exists(): Boolean = exists
  override fun write() { exists = true }
}

private data class RecordedPushHttpRequest(
  val method: String,
  val url: String,
  val headers: Map<String, String>,
  val body: String?,
  val timeoutMs: Int
)

private class FakePushHttpClient(
  var handler: suspend (RecordedPushHttpRequest) -> PushHttpResponse
) : PushHttpClient {
  val requests = mutableListOf<RecordedPushHttpRequest>()

  override suspend fun get(
    url: String,
    headers: Map<String, String>,
    timeoutMs: Int
  ): PushHttpResponse {
    val req = RecordedPushHttpRequest("GET", url, headers, null, timeoutMs)
    requests.add(req)
    return handler(req)
  }

  override suspend fun postJson(
    url: String,
    headers: Map<String, String>,
    jsonBody: String,
    timeoutMs: Int
  ): PushHttpResponse {
    val req = RecordedPushHttpRequest("POST", url, headers, jsonBody, timeoutMs)
    requests.add(req)
    return handler(req)
  }
}

private data class PostedNotification(
  val collapseId: String,
  val payload: PushNotificationPayload,
  val onlyAlertOnce: Boolean,
  val id: Int = OutpostPushExtras.FIXED_NOTIFICATION_ID
)

private class FakeNotificationPresenter : PushNotificationPresenter {
  var channelsEnsuredCount = 0
  val posted = mutableListOf<PostedNotification>()
  val cancelled = mutableListOf<Pair<String, Int>>()
  var cancelAllCount = 0
  val active = mutableListOf<ActiveDeliveredNotification>()

  override fun ensureChannels() {
    channelsEnsuredCount += 1
  }

  override fun postNotification(
    collapseId: String,
    payload: PushNotificationPayload,
    onlyAlertOnce: Boolean
  ) {
    posted.add(PostedNotification(collapseId, payload, onlyAlertOnce))
    active.removeAll { it.tag == collapseId && it.id == OutpostPushExtras.FIXED_NOTIFICATION_ID }
    active.add(
      ActiveDeliveredNotification(
        tag = collapseId,
        id = OutpostPushExtras.FIXED_NOTIFICATION_ID,
        reference = payload.reference,
        collapseId = payload.collapseId ?: collapseId,
        extras = payload.toExtrasMap()
      )
    )
  }

  override fun cancelNotification(collapseId: String, id: Int) {
    cancelled.add(collapseId to id)
    active.removeAll { (it.tag == collapseId || it.collapseId == collapseId) && it.id == id }
  }

  override fun cancelAllNotifications() {
    cancelAllCount += 1
    active.clear()
  }

  override fun listActiveNotifications(): List<ActiveDeliveredNotification> = active.toList()
}

private class FakeHydrationScheduler : PushHydrationScheduler {
  val enqueued = mutableListOf<HydrationWorkRequest>()
  val cancelledCollapseIds = mutableListOf<String>()
  var cancelAllCount = 0

  override fun enqueueExpedited(request: HydrationWorkRequest) {
    enqueued.add(request)
  }

  override fun cancel(collapseId: String) {
    cancelledCollapseIds.add(collapseId)
  }

  override fun cancelAll() {
    cancelAllCount += 1
  }
}

private class FakeMailSyncWakeScheduler : PushMailSyncWakeScheduler {
  val enqueued = mutableListOf<PushMailSyncWakeRequest>()
  var cancelAllCount = 0

  override fun enqueueNewMailWake(request: PushMailSyncWakeRequest) {
    enqueued.add(request)
  }

  override fun cancelAll() {
    cancelAllCount += 1
  }
}

@OptIn(ExperimentalCoroutinesApi::class)
class OutpostPushCoreTest {
  private lateinit var tempDir: File
  private val baseTimeMs = 1_800_000_000_000L

  @Before
  fun setUp() {
    tempDir = File(System.getProperty("java.io.tmpdir"), "outpost-push-kt-${System.nanoTime()}")
    tempDir.mkdirs()
  }

  @After
  fun tearDown() {
    tempDir.deleteRecursively()
  }

  private fun makeAuthRecord(
    accessToken: String = "at_valid_1",
    expiresAtMs: Long = baseTimeMs + 900_000L,
    pendingAttemptId: String? = null
  ): AuthCredentialRecord = AuthCredentialRecord(
    instanceUrl = "https://outpost.example.com",
    clientId = "outpost-mobile",
    familyId = "oaf_01PUSH",
    refreshToken = "rt_push_1",
    accessToken = accessToken,
    accessExpiresAt = OutpostAuthStoreCore.formatIso8601Utc(expiresAtMs),
    pendingAttemptId = pendingAttemptId
  )

  private fun makeAuthStore(
    record: AuthCredentialRecord? = makeAuthRecord(),
    clockMs: AtomicLong = AtomicLong(baseTimeMs),
    authHttpHandler: (String, Map<String, String>, List<Pair<String, String>>) -> AuthHttpResponse = { _, _, _ ->
      AuthHttpResponse(
        statusCode = 200,
        body = """{"access_token":"at_refreshed_2","refresh_token":"rt_refreshed_2","expires_in":900,"family_id":"oaf_01PUSH"}"""
      )
    }
  ): OutpostAuthStoreCore {
    val http = object : AuthHttpClient {
      override fun postForm(
        url: String,
        headers: Map<String, String>,
        formFields: List<Pair<String, String>>
      ): AuthHttpResponse = authHttpHandler(url, headers, formFields)
    }
    return OutpostAuthStoreCore(
      credentialStorage = InMemoryCredentialStorage(record),
      signInMarkerStorage = InMemorySignInMarkerStorage(),
      installMarkerStorage = InMemoryInstallMarkerStorage(),
      httpClient = http,
      clock = { clockMs.get() },
      generateAttemptId = { "attempt-push-1" }
    )
  }

  @Test
  fun createsFourNotificationChannelsWithoutTouchingWaitingToSendChannel() {
    val existing = mutableSetOf("outpost-waiting-mail-send", "outpost-transfers")
    val created = mutableListOf<PushChannelSpec>()

    OutpostPushChannels.ensureChannels(existing) { spec ->
      created.add(spec)
      existing.add(spec.id)
    }

    assertEquals(
      listOf("Mail", "Follow-up Reminders", "Calendar", "Tasks"),
      created.map { it.name }
    )
    assertEquals(
      listOf(
        OutpostPushChannels.CHANNEL_MAIL,
        OutpostPushChannels.CHANNEL_MAIL_FOLLOWUP,
        OutpostPushChannels.CHANNEL_CALENDAR,
        OutpostPushChannels.CHANNEL_TASKS
      ),
      created.map { it.id }
    )
    assertTrue(existing.contains("outpost-waiting-mail-send"))
    assertTrue(existing.contains("outpost-transfers"))

    // Second invocation is an idempotent no-op.
    val secondCreated = OutpostPushChannels.ensureChannels(existing) { error("should not recreate") }
    assertTrue(secondCreated.isEmpty())

    // Event type -> channel mapping.
    assertEquals(OutpostPushChannels.CHANNEL_MAIL, OutpostPushChannels.channelIdForEventType("mail"))
    assertEquals(OutpostPushChannels.CHANNEL_MAIL_FOLLOWUP, OutpostPushChannels.channelIdForEventType("mail_followup"))
    assertEquals(OutpostPushChannels.CHANNEL_CALENDAR, OutpostPushChannels.channelIdForEventType("calendar_reminder"))
    assertEquals(OutpostPushChannels.CHANNEL_TASKS, OutpostPushChannels.channelIdForEventType("task_reminder"))
    assertEquals(OutpostPushChannels.CHANNEL_MAIL, OutpostPushChannels.channelIdForEventType("unknown"))
  }

  @Test
  fun ecdsaP256SigningMatchesGoWireContractAndPersistsMonotonicCounter() {
    val keyProvider = JvmDevicePushKeyProvider()
    val state = FilePushStateStorage(tempDir)
    val crypto = OutpostPushCrypto(keyProvider, state)

    val token = "fcm-token-android-123"
    val appId = "com.tumbleweedlabs.outpost"
    val tokenHash = Base64UrlCodec.sha256Hex(token)
    assertEquals(64, tokenHash.length)

    // Cross-check exact canonical Go wire payloads from internal/pushrelay/wire/signing.go.
    val expectedRegisterPayload =
      "outpost-push-register-v1\nandroid\n$tokenHash\n$appId\n1"
    assertEquals(
      expectedRegisterPayload,
      String(OutpostPushCrypto.registerSigningPayload("android", tokenHash, appId, 1L), Charsets.UTF_8)
    )

    val instanceHash = Base64UrlCodec.sha256Hex("rli_aaaaaaaaaaaaaaaaaaaaaaaa")
    val expectedChallengePayload =
      "outpost-push-challenge-v1\nnonce-xyz-1234567890\n$tokenHash\n$instanceHash"
    assertEquals(
      expectedChallengePayload,
      String(OutpostPushCrypto.challengeSigningPayload("nonce-xyz-1234567890", tokenHash, instanceHash), Charsets.UTF_8)
    )

    val reg1 = crypto.signRegistration("android", token, appId)
    val reg2 = crypto.signRegistration("android", token, appId)

    assertEquals("ES256", reg1.devicePublicKeyAlg)
    assertEquals(1L, reg1.keyCounter)
    assertEquals(2L, reg2.keyCounter)
    assertEquals(reg1.devicePublicKey, reg2.devicePublicKey)
    assertFalse(reg1.devicePublicKey.contains('='))
    assertFalse(reg1.deviceSignature.contains('='))

    // Uncompressed SEC1 P-256 point is exactly 65 bytes starting with 0x04.
    val decodedPub = Base64UrlCodec.decode(reg1.devicePublicKey)
    assertEquals(65, decodedPub.size)
    assertEquals(0x04.toByte(), decodedPub[0])

    // Signatures verify with the real ECDSA P-256 public key against canonical payloads.
    val pubKey = keyProvider.getOrCreateKeyMaterial().publicKey
    assertTrue(
      OutpostPushCrypto.verifyEcdsaSha256DerBase64Url(
        pubKey,
        expectedRegisterPayload.toByteArray(Charsets.UTF_8),
        reg1.deviceSignature
      )
    )
    // Domain separation: registration signature must NOT verify against challenge payload.
    assertFalse(
      OutpostPushCrypto.verifyEcdsaSha256DerBase64Url(
        pubKey,
        expectedChallengePayload.toByteArray(Charsets.UTF_8),
        reg1.deviceSignature
      )
    )

    val chal = crypto.signChallenge("nonce-xyz-1234567890", token, instanceHash)
    assertEquals("ES256", chal.devicePublicKeyAlg)
    assertEquals(reg1.devicePublicKey, chal.devicePublicKey)
    assertTrue(
      OutpostPushCrypto.verifyEcdsaSha256DerBase64Url(
        pubKey,
        expectedChallengePayload.toByteArray(Charsets.UTF_8),
        chal.deviceSignature
      )
    )

    // Counter persists across new FilePushStateStorage instance (process restart).
    val restartedCrypto = OutpostPushCrypto(keyProvider, FilePushStateStorage(tempDir))
    val reg3 = restartedCrypto.signRegistration("android", token, appId)
    assertEquals(3L, reg3.keyCounter)

    // wipeDevicePushKey deletes keypair, resets counter, and clears pending challenge & cached token.
    state.writePendingChallengeContext(PendingChallengeContext("mpd_1", instanceHash, token))
    state.writeCachedFcmToken(token)
    restartedCrypto.wipeDevicePushKey()

    assertNull(state.readPendingChallengeContext())
    assertNull(state.readCachedFcmToken())
    assertEquals(0L, state.currentKeyCounter())
    assertEquals(1, keyProvider.deleteCount)

    val afterWipe = restartedCrypto.signRegistration("android", token, appId)
    assertEquals(1L, afterWipe.keyCounter)
    assertNotEquals(reg1.devicePublicKey, afterWipe.devicePublicKey)
  }

  @Test
  fun notifyFastPathHydratesDirectlyWithAllEightExtrasWhenCachedTokenValid() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authStore = makeAuthStore(makeAuthRecord(), clockMs)
    val authBridge = OutpostPushAuthBridge(authStore, { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state)

    val httpClient = FakePushHttpClient { req ->
      assertEquals("GET", req.method)
      assertEquals(
        "https://outpost.example.com/api/v1/push/notifications/prf_aaaaaaaaaaaaaaaaaaaaaaaa?type=calendar_reminder",
        req.url
      )
      assertEquals("Bearer at_valid_1", req.headers["Authorization"])
      assertEquals("1", req.headers["X-Outpost-Mobile-Protocol"])
      PushHttpResponse(
        statusCode = 200,
        body = """
          {
            "type": "calendar_reminder",
            "id": "evt_123",
            "reference": "prf_aaaaaaaaaaaaaaaaaaaaaaaa",
            "collapse_id": "op_bbbbbbbbbbbbbbbbbbbbbbbb",
            "target_kind": "calendar_event",
            "target_id": "evt_123",
            "occurrence": "2026-12-21T15:00:00Z",
            "title": "Design review",
            "body": "Calendar reminder",
            "url": "/calendar?view=agenda&event=evt_123&occurrence=2026-12-21T15%3A00%3A00Z",
            "tag": "outpost-calendar-evt_123-2026-12-21T15:00:00Z",
            "resolved": false
          }
        """.trimIndent()
      )
    }

    val sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler)
    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = sweeper,
      crypto = crypto,
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus,
      clock = { clockMs.get() }
    )

    val outcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "calendar_reminder",
        "reference" to "prf_aaaaaaaaaaaaaaaaaaaaaaaa",
        "collapse_id" to "op_bbbbbbbbbbbbbbbbbbbbbbbb"
      )
    )

    assertEquals(MessageHandlingOutcome.FAST_PATH_POSTED, outcome)
    assertTrue(scheduler.enqueued.isEmpty())
    assertEquals(1, presenter.posted.size)

    val posted = presenter.posted.single()
    assertEquals("op_bbbbbbbbbbbbbbbbbbbbbbbb", posted.collapseId)
    assertFalse(posted.onlyAlertOnce)
    assertEquals("Design review", posted.payload.title)
    assertEquals("Calendar reminder", posted.payload.body)
    assertFalse(posted.payload.isFallback)

    // All 8 canonical extras are stored in the extras map (written to Builder.addExtras & PendingIntent).
    val extras = posted.payload.toExtrasMap()
    assertEquals("prf_aaaaaaaaaaaaaaaaaaaaaaaa", extras[OutpostPushExtras.REFERENCE])
    assertEquals("op_bbbbbbbbbbbbbbbbbbbbbbbb", extras[OutpostPushExtras.COLLAPSE_ID])
    assertEquals("outpost-calendar-evt_123-2026-12-21T15:00:00Z", extras[OutpostPushExtras.OUTPOST_TAG])
    assertEquals("/calendar?view=agenda&event=evt_123&occurrence=2026-12-21T15%3A00%3A00Z", extras[OutpostPushExtras.URL])
    assertEquals("calendar_reminder", extras[OutpostPushExtras.EVENT_TYPE])
    assertEquals("calendar", extras[OutpostPushExtras.TARGET_KIND])
    assertEquals("evt_123", extras[OutpostPushExtras.TARGET_ID])
    assertEquals("2026-12-21T15:00:00Z", extras[OutpostPushExtras.OCCURRENCE])
  }

  @Test
  fun notifyFastPathSkipsPostingWhenAlreadyResolved() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val httpClient = FakePushHttpClient {
      PushHttpResponse(
        statusCode = 200,
        body = """{"type":"mail","id":"msg_1","target_kind":"mail_thread","target_id":"thr_1","title":"Maya","body":"Hello","url":"/mail?message=thr_1","tag":"outpost-mail-msg_1","resolved":true}"""
      )
    }
    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )

    val outcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail",
        "reference" to "prf_resolved1234567890123456",
        "collapse_id" to "op_resolved123456789012345"
      )
    )

    assertEquals(MessageHandlingOutcome.FAST_PATH_SKIPPED_RESOLVED, outcome)
    assertTrue(presenter.posted.isEmpty())
    assertTrue(scheduler.enqueued.isEmpty())
    assertEquals(
      listOf("op_resolved123456789012345" to OutpostPushExtras.FIXED_NOTIFICATION_ID),
      presenter.cancelled
    )
  }

  @Test
  fun notifyFastPathExceedingThreeSecondsPostsCoarseFallbackAndEnqueuesExpeditedWork() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)

    // Simulates a 5s server response using coroutine virtual time (0ms real time, zero Thread.sleep!).
    val httpClient = FakePushHttpClient {
      delay(5_000L)
      PushHttpResponse(statusCode = 200, body = """{"title":"Too late"}""")
    }

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus,
      fastPathTimeoutMs = OutpostPushExtras.FAST_PATH_TIMEOUT_MS
    )

    val outcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail_followup",
        "reference" to "prf_slow12345678901234567890",
        "collapse_id" to "op_slow12345678901234567890"
      )
    )

    assertEquals(MessageHandlingOutcome.FALLBACK_AND_ENQUEUED, outcome)
    assertEquals(1, presenter.posted.size)
    val fallback = presenter.posted.single()
    assertEquals("op_slow12345678901234567890", fallback.collapseId)
    assertEquals("Follow-up reminder", fallback.payload.title)
    assertEquals("Open Outpost to view.", fallback.payload.body)
    assertTrue(fallback.payload.isFallback)
    assertFalse(fallback.onlyAlertOnce)

    assertEquals(1, scheduler.enqueued.size)
    assertEquals("prf_slow12345678901234567890", scheduler.enqueued.single().reference)
    assertEquals("op_slow12345678901234567890", scheduler.enqueued.single().collapseId)
    assertEquals("mail_followup", scheduler.enqueued.single().eventType)
  }

  @Test
  fun notifyWhenTokenExpiredImmediatelyPostsFallbackAndWorkerRefreshesAndReplacesInPlace() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs + 1_200_000L) // token expired
    val refreshCalls = AtomicInteger(0)
    val authStore = makeAuthStore(makeAuthRecord(expiresAtMs = baseTimeMs + 900_000L), clockMs) { _, _, _ ->
      refreshCalls.incrementAndGet()
      AuthHttpResponse(
        statusCode = 200,
        body = """{"access_token":"at_fresh_after_worker","refresh_token":"rt_new_2","expires_in":900,"family_id":"oaf_01PUSH"}"""
      )
    }
    val authBridge = OutpostPushAuthBridge(authStore, { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val httpClient = FakePushHttpClient { req ->
      assertEquals("Bearer at_fresh_after_worker", req.headers["Authorization"])
      PushHttpResponse(
        statusCode = 200,
        body = """
          {
            "type": "mail",
            "id": "msg_99",
            "reference": "prf_exp123456789012345678901",
            "collapse_id": "op_exp123456789012345678901",
            "target_kind": "mail_thread",
            "target_id": "thr_99",
            "title": "Maya Lin",
            "body": "Updated itinerary",
            "url": "/mail?message=thr_99",
            "tag": "outpost-mail-msg_99",
            "resolved": false
          }
        """.trimIndent()
      )
    }

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )

    // Step 1: onMessageReceived sees expired token -> immediate coarse fallback + expedited WorkManager enqueue (0 refresh calls inline).
    val outcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail",
        "reference" to "prf_exp123456789012345678901",
        "collapse_id" to "op_exp123456789012345678901"
      )
    )
    assertEquals(MessageHandlingOutcome.FALLBACK_AND_ENQUEUED, outcome)
    assertEquals(0, refreshCalls.get())
    assertEquals(0, httpClient.requests.size)
    assertEquals("New mail", presenter.posted.single().payload.title)
    assertEquals("Open Outpost to view.", presenter.posted.single().payload.body)
    assertFalse(presenter.posted.single().onlyAlertOnce)
    assertEquals(1, scheduler.enqueued.size)

    // Step 2: WorkManager hydration job refreshes token and replaces banner in place with setOnlyAlertOnce(true).
    val workerCore = OutpostPushHydrationCore(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      foregroundState = eventBus,
      eventSink = eventBus
    )
    val workerOutcome = workerCore.execute(scheduler.enqueued.single(), runAttemptCount = 0)
    assertEquals(HydrationWorkerOutcome.SUCCESS, workerOutcome)
    assertEquals(1, refreshCalls.get())
    assertEquals(2, presenter.posted.size)

    val replacement = presenter.posted.last()
    assertEquals("op_exp123456789012345678901", replacement.collapseId)
    assertTrue("Worker replacement must setOnlyAlertOnce(true)", replacement.onlyAlertOnce)
    assertEquals("Maya Lin", replacement.payload.title)
    assertEquals("Updated itinerary", replacement.payload.body)
    assertEquals("mail", replacement.payload.targetKind)
    assertEquals("thr_99", replacement.payload.targetId)
    assertEquals("outpost-mail-msg_99", replacement.payload.outpostTag)
    assertFalse(replacement.payload.isFallback)
  }

  @Test
  fun hydrationWorkerCancelsOnResolvedAndShowsSignInOn401AndKeepsOpenOutpostOn404() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val eventBus = OutpostPushEventBus { clockMs.get() }

    // 1. resolved: true -> cancels fallback notification.
    val resolvedHttp = FakePushHttpClient {
      PushHttpResponse(statusCode = 200, body = """{"type":"task_reminder","title":"Pay rent","body":"Task reminder","url":"/tasks/T-1","tag":"outpost-task-1","resolved":true}""")
    }
    val req1 = HydrationWorkRequest("prf_1", "op_1", "task_reminder")
    presenter.postNotification("op_1", PushNotificationPayload.fallback("prf_1", "op_1", "task_reminder"), false)
    val res1 = OutpostPushHydrationCore(authBridge, resolvedHttp, presenter, eventBus, eventBus).execute(req1, 0)
    assertEquals(HydrationWorkerOutcome.SUCCESS, res1)
    assertEquals(listOf("op_1" to OutpostPushExtras.FIXED_NOTIFICATION_ID), presenter.cancelled)
    assertTrue(presenter.active.isEmpty())

    // 2. 401 even after forced refresh -> updates in place to "Sign in to view." with setOnlyAlertOnce(true).
    val unauthHttp = FakePushHttpClient { PushHttpResponse(statusCode = 401, body = """{"error":"unauthorized"}""") }
    val req2 = HydrationWorkRequest("prf_2", "op_2", "mail")
    presenter.postNotification("op_2", PushNotificationPayload.fallback("prf_2", "op_2", "mail"), false)
    val res2 = OutpostPushHydrationCore(authBridge, unauthHttp, presenter, eventBus, eventBus).execute(req2, 0)
    assertEquals(HydrationWorkerOutcome.SUCCESS, res2)
    assertEquals(2, unauthHttp.requests.size) // initial + 1 retry after forced refresh
    val updated = presenter.posted.last()
    assertEquals("op_2", updated.collapseId)
    assertTrue(updated.onlyAlertOnce)
    assertEquals("New mail", updated.payload.title)
    assertEquals("Sign in to view.", updated.payload.body)

    // 3. 404 -> leaves "Open Outpost to view." untouched (never falsely claims "Sign in to view.").
    val notFoundHttp = FakePushHttpClient { PushHttpResponse(statusCode = 404, body = """{"error":"not_found"}""") }
    val req3 = HydrationWorkRequest("prf_3", "op_3", "calendar_reminder")
    presenter.postNotification("op_3", PushNotificationPayload.fallback("prf_3", "op_3", "calendar_reminder"), false)
    val countBefore404 = presenter.posted.size
    val res3 = OutpostPushHydrationCore(authBridge, notFoundHttp, presenter, eventBus, eventBus).execute(req3, 0)
    assertEquals(HydrationWorkerOutcome.SUCCESS, res3)
    assertEquals(countBefore404, presenter.posted.size)
    assertEquals("Open Outpost to view.", presenter.posted.last().payload.body)
  }

  @Test
  fun foregroundSuppressionEmitsInAppAlertInsteadOfOsBanner() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val emitted = mutableListOf<Pair<String, Map<String, Any?>>>()
    eventBus.attachEventEmitter { name, body -> emitted.add(name to body) }
    eventBus.setAppForegrounded(true)

    val state = FilePushStateStorage(tempDir)
    val httpClient = FakePushHttpClient {
      PushHttpResponse(
        statusCode = 200,
        body = """{"type":"mail","id":"msg_fg","target_kind":"mail_message","target_id":"msg_fg","title":"Alex","body":"Lunch?","url":"/mail?message=msg_fg","tag":"outpost-mail-msg_fg","resolved":false}"""
      )
    }

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus,
      clock = { clockMs.get() }
    )

    val outcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail",
        "reference" to "prf_fg1234567890123456789012",
        "collapse_id" to "op_fg1234567890123456789012"
      )
    )

    assertEquals(MessageHandlingOutcome.FOREGROUND_EMITTED, outcome)
    assertTrue("No OS banner may be posted while foregrounded", presenter.posted.isEmpty())
    assertTrue(scheduler.enqueued.isEmpty())
    assertEquals(1, emitted.size)
    assertEquals(OutpostPushEventBus.EVENT_FOREGROUND_PUSH_ALERT, emitted.single().first)
    assertEquals("Alex", emitted.single().second["title"])
    assertEquals("Lunch?", emitted.single().second["body"])
    assertEquals("/mail?message=msg_fg", emitted.single().second["url"])
    assertEquals("mail", emitted.single().second["targetKind"])
  }

  @Test
  fun dismissCancelsNotificationAndPendingHydrationWork() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val httpClient = FakePushHttpClient { error("dismiss must not make HTTP calls") }

    presenter.postNotification(
      "op_dismiss1234567890123456",
      PushNotificationPayload.fallback("prf_d1", "op_dismiss1234567890123456", "mail"),
      false
    )

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )

    val outcome = processor.handleMessage(
      mapOf(
        "op" to "dismiss",
        "collapse_id" to "op_dismiss1234567890123456"
      )
    )

    assertEquals(MessageHandlingOutcome.DISMISSED, outcome)
    assertEquals(
      listOf("op_dismiss1234567890123456" to OutpostPushExtras.FIXED_NOTIFICATION_ID),
      presenter.cancelled
    )
    assertEquals(listOf("op_dismiss1234567890123456"), scheduler.cancelledCollapseIds)
    assertTrue(presenter.active.isEmpty())
  }

  @Test
  fun sweepAndOnDeletedMessagesReadActiveExtrasBatchStatusAndCancelResolvedOnly() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)

    // Active notifications: 2 Outpost push notifications + 1 unrelated Wave 1 "Waiting to send" (no reference).
    presenter.active.add(
      ActiveDeliveredNotification(
        tag = "op_resolved_col",
        id = OutpostPushExtras.FIXED_NOTIFICATION_ID,
        reference = "prf_resolved_ref",
        collapseId = "op_resolved_col"
      )
    )
    presenter.active.add(
      ActiveDeliveredNotification(
        tag = "op_unread_col",
        id = OutpostPushExtras.FIXED_NOTIFICATION_ID,
        reference = "prf_unread_ref",
        collapseId = "op_unread_col"
      )
    )
    presenter.active.add(
      ActiveDeliveredNotification(
        tag = "outpost-waiting-mail-send:1",
        id = 77,
        reference = null,
        collapseId = null
      )
    )

    val sentBatches = mutableListOf<List<String>>()
    val httpClient = FakePushHttpClient { req ->
      assertEquals("POST", req.method)
      assertEquals("https://outpost.example.com/api/v1/push/notifications/status", req.url)
      val body = JSONObject(req.body!!)
      val refs = body.getJSONArray("references")
      sentBatches.add((0 until refs.length()).map { refs.getString(it) })
      PushHttpResponse(
        statusCode = 200,
        body = """
          {
            "statuses": {
              "prf_resolved_ref": { "resolved": true },
              "prf_unread_ref": { "resolved": false }
            },
            "badge": 1
          }
        """.trimIndent()
      )
    }

    val sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler)
    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = sweeper,
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )

    // Test op: "sweep"
    assertEquals(MessageHandlingOutcome.SWEPT, processor.handleMessage(mapOf("op" to "sweep")))
    assertEquals(listOf("prf_resolved_ref", "prf_unread_ref"), sentBatches[0])
    assertEquals(listOf("op_resolved_col" to OutpostPushExtras.FIXED_NOTIFICATION_ID), presenter.cancelled)
    assertEquals(listOf("op_resolved_col"), scheduler.cancelledCollapseIds)
    assertEquals(2, presenter.active.size) // unread + waiting-to-send remain untouched

    // Test onDeletedMessages() calling sweepDelivered() directly.
    val result = processor.handleDeletedMessages()
    assertEquals(listOf("prf_unread_ref"), sentBatches[1])
    assertEquals("ok", result.status)
    assertEquals(1, result.checkedCount)
    assertEquals(0, result.removedCount)
    assertEquals(1, result.badge)
  }

  @Test
  fun sweepBatchesOver200ActiveNotificationsIntoChunksOf200() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()

    for (i in 1..205) {
      presenter.active.add(
        ActiveDeliveredNotification(
          tag = "op_col_$i",
          id = OutpostPushExtras.FIXED_NOTIFICATION_ID,
          reference = "prf_ref_$i",
          collapseId = "op_col_$i"
        )
      )
    }

    val batchSizes = mutableListOf<Int>()
    val httpClient = FakePushHttpClient { req ->
      val refs = JSONObject(req.body!!).getJSONArray("references")
      batchSizes.add(refs.length())
      val statuses = JSONObject()
      for (i in 0 until refs.length()) {
        statuses.put(refs.getString(i), JSONObject().put("resolved", true))
      }
      PushHttpResponse(statusCode = 200, body = JSONObject().put("statuses", statuses).toString())
    }

    val result = OutpostPushSweeper(authBridge, httpClient, presenter).sweepDelivered()
    assertEquals(listOf(200, 5), batchSizes)
    assertEquals("ok", result.status)
    assertEquals(205, result.checkedCount)
    assertEquals(205, result.removedCount)
    assertTrue(presenter.active.isEmpty())
  }

  @Test
  fun challengeVerifiesMatchingInstanceIdHashSignsAndPostsVerifyAndRejectsMismatch() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val keyProvider = JvmDevicePushKeyProvider()
    val crypto = OutpostPushCrypto(keyProvider, state)

    val expectedInstanceHash = Base64UrlCodec.sha256Hex("rli_expected_instance")
    val attackerInstanceHash = Base64UrlCodec.sha256Hex("rli_attacker_instance")
    val deviceToken = "fcm-device-token-999"
    state.writePendingChallengeContext(
      PendingChallengeContext(
        deviceId = "mpd_01ANDROID",
        instanceIdHash = expectedInstanceHash,
        deviceToken = deviceToken
      )
    )

    val httpClient = FakePushHttpClient { req ->
      assertEquals("POST", req.method)
      assertEquals("https://outpost.example.com/api/v1/push/mobile/devices/mpd_01ANDROID/verify", req.url)
      assertEquals("Bearer at_valid_1", req.headers["Authorization"])
      val body = JSONObject(req.body!!)
      assertEquals("nonce-challenge-1234567890", body.getString("challenge_nonce"))
      assertEquals("ES256", body.getString("device_public_key_alg"))

      val canonical = OutpostPushCrypto.challengeSigningPayload(
        challengeNonce = "nonce-challenge-1234567890",
        tokenHashHex = Base64UrlCodec.sha256Hex(deviceToken),
        instanceIdHashHex = expectedInstanceHash
      )
      assertTrue(
        OutpostPushCrypto.verifyEcdsaSha256DerBase64Url(
          keyProvider.getOrCreateKeyMaterial().publicKey,
          canonical,
          body.getString("device_signature")
        )
      )
      PushHttpResponse(statusCode = 200, body = """{"status":"active"}""")
    }

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = crypto,
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )

    // 1. Mismatched instance_id_hash -> rejected with zero HTTP calls and pending context preserved.
    val mismatch = processor.handleMessage(
      mapOf(
        "op" to "challenge",
        "challenge_nonce" to "nonce-attacker-1234567890",
        "instance_id_hash" to attackerInstanceHash
      )
    )
    assertEquals(MessageHandlingOutcome.CHALLENGE_REJECTED_MISMATCH, mismatch)
    assertTrue(httpClient.requests.isEmpty())
    assertNotNull(state.readPendingChallengeContext())

    // 2. Matching instance_id_hash -> signs and posts verify, then clears pending context.
    val verified = processor.handleMessage(
      mapOf(
        "op" to "challenge",
        "challenge_nonce" to "nonce-challenge-1234567890",
        "instance_id_hash" to expectedInstanceHash
      )
    )
    assertEquals(MessageHandlingOutcome.CHALLENGE_VERIFIED, verified)
    assertEquals(1, httpClient.requests.size)
    assertNull(state.readPendingChallengeContext())
  }

  @Test
  fun concurrentAuthBridgeRefreshesSerializeUnderKotlinMutexAndRotateOnce() {
    val pool = Executors.newFixedThreadPool(4)
    val dispatcher = pool.asCoroutineDispatcher()
    try {
      val clockMs = AtomicLong(baseTimeMs + 1_200_000L) // expired
      val httpCalls = AtomicInteger(0)
      val activeInsideRefresh = AtomicInteger(0)
      val maxConcurrentInsideRefresh = AtomicInteger(0)
      val firstEnteredRefresh = CountDownLatch(1)
      val releaseRefresh = CountDownLatch(1)
      val mutexObservedLocked = AtomicBoolean(false)
      val mutex = Mutex()

      val authStore = makeAuthStore(makeAuthRecord(expiresAtMs = baseTimeMs + 900_000L), clockMs) { _, _, _ ->
        val concurrent = activeInsideRefresh.incrementAndGet()
        maxConcurrentInsideRefresh.accumulateAndGet(concurrent, Math::max)
        mutexObservedLocked.set(mutex.isLocked)
        firstEnteredRefresh.countDown()
        releaseRefresh.await()
        try {
          val n = httpCalls.incrementAndGet()
          AuthHttpResponse(
            statusCode = 200,
            body = """{"access_token":"at_mutex_$n","refresh_token":"rt_mutex_$n","expires_in":900,"family_id":"oaf_01PUSH"}"""
          )
        } finally {
          activeInsideRefresh.decrementAndGet()
        }
      }
      val authBridge = OutpostPushAuthBridge(authStore, { clockMs.get() }, mutex, dispatcher)

      val results = runBlocking(dispatcher) {
        val jobs = (1..4).map {
          async(dispatcher) { authBridge.acquireAccessToken(force = true, staleAccessToken = "at_valid_1") }
        }
        firstEnteredRefresh.await()
        // While refresh holds the Kotlin Mutex, fast-path inspectCachedToken must immediately report NeedsRefresh.
        assertTrue(authBridge.inspectCachedToken() is CachedTokenCheck.NeedsRefresh)
        releaseRefresh.countDown()
        jobs.awaitAll()
      }

      assertTrue("Kotlin Mutex must be locked while refresh executes", mutexObservedLocked.get())
      assertEquals(1, maxConcurrentInsideRefresh.get())
      assertEquals(1, httpCalls.get())
      for (res in results) {
        assertEquals(PushAuthTokenResult.Ok("https://outpost.example.com", "at_mutex_1"), res)
      }
    } finally {
      dispatcher.close()
      pool.shutdownNow()
    }
  }

  @Test
  fun eventBusHandlesColdLaunchSingleConsumptionWarmTapAndFirebaseAbsentNoOp() {
    val eventBus = OutpostPushEventBus { baseTimeMs }
    val coldPayload = PushNotificationPayload(
      reference = "prf_cold",
      collapseId = "op_cold",
      outpostTag = "outpost-mail-msg_1",
      url = "/mail?message=msg_1",
      eventType = "mail",
      targetKind = "mail",
      targetId = "msg_1"
    )
    eventBus.recordColdLaunchTap(coldPayload)

    val firstRead = eventBus.consumeInitialTap()
    assertNotNull(firstRead)
    assertEquals("cold_launch", firstRead?.launchMode)
    assertEquals("prf_cold", firstRead?.payload?.reference)
    assertNull(eventBus.consumeInitialTap())

    val warmEvents = mutableListOf<Pair<String, Map<String, Any?>>>()
    eventBus.attachEventEmitter { name, body -> warmEvents.add(name to body) }
    eventBus.emitNotificationTap(
      NotificationTapEvent(
        payload = coldPayload.copy(reference = "prf_warm"),
        notificationId = "op_warm",
        launchMode = OutpostPushEventBus.LAUNCH_MODE_WARM,
        tappedAt = OutpostPushExtras.formatIso8601Utc(baseTimeMs)
      )
    )
    assertEquals(1, warmEvents.size)
    assertEquals(OutpostPushEventBus.EVENT_NOTIFICATION_TAP, warmEvents.single().first)
    assertEquals("warm_tap", warmEvents.single().second["launchMode"])
    assertEquals("prf_warm", warmEvents.single().second["reference"])

    // Clean no-op when google-services.json is absent (FirebaseApp uninitialized).
    val state = FilePushStateStorage(tempDir)
    var fetcherCalled = false
    val absentProvider = OutpostFirebaseTokenProvider(
      context = android.content.ContextWrapper(null),
      stateStorage = state,
      firebaseReadyCheck = { false },
      liveTokenFetcher = {
        fetcherCalled = true
        "should-never-return"
      }
    )
    assertNull(absentProvider.getFcmToken())
    assertFalse(fetcherCalled)

    // When Firebase is initialized, returns live token and caches it cleanly.
    val presentProvider = OutpostFirebaseTokenProvider(
      context = android.content.ContextWrapper(null),
      stateStorage = state,
      firebaseReadyCheck = { true },
      liveTokenFetcher = { "fcm_live_token_abc" }
    )
    assertEquals("fcm_live_token_abc", presentProvider.getFcmToken())
    assertEquals("fcm_live_token_abc", state.readCachedFcmToken())
  }

  @Test
  fun notifyFastPathHandles401404AndSignedOutAndWorkerHandlesForegroundTransitionAndRetryCap() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)

    // 1. Fast-path 401 -> posts "Open Outpost to view." and enqueues WorkManager with SHA-256 hash (never raw token).
    val http401 = FakePushHttpClient { PushHttpResponse(statusCode = 401, body = "") }
    val proc401 = OutpostPushMessageProcessor(
      authBridge, http401, presenter, scheduler,
      OutpostPushSweeper(authBridge, http401, presenter, scheduler),
      OutpostPushCrypto(JvmDevicePushKeyProvider(), state), state, eventBus, eventBus
    )
    assertEquals(
      MessageHandlingOutcome.FALLBACK_AND_ENQUEUED,
      proc401.handleMessage(mapOf("op" to "notify", "event_type" to "mail", "reference" to "prf_401", "collapse_id" to "op_401"))
    )
    assertEquals("Open Outpost to view.", presenter.posted.last().payload.body)
    assertEquals(Base64UrlCodec.sha256Hex("at_valid_1"), scheduler.enqueued.last().staleTokenSha256)
    assertNotEquals("at_valid_1", scheduler.enqueued.last().staleTokenSha256)

    // 2. Fast-path 404 -> posts "Open Outpost to view." without enqueueing WorkManager.
    val http404 = FakePushHttpClient { PushHttpResponse(statusCode = 404, body = "") }
    val proc404 = OutpostPushMessageProcessor(
      authBridge, http404, presenter, scheduler,
      OutpostPushSweeper(authBridge, http404, presenter, scheduler),
      OutpostPushCrypto(JvmDevicePushKeyProvider(), state), state, eventBus, eventBus
    )
    val enqueuedBefore404 = scheduler.enqueued.size
    assertEquals(
      MessageHandlingOutcome.FALLBACK_ONLY,
      proc404.handleMessage(mapOf("op" to "notify", "event_type" to "task_reminder", "reference" to "prf_404", "collapse_id" to "op_404"))
    )
    assertEquals(enqueuedBefore404, scheduler.enqueued.size)
    assertEquals("Task reminder", presenter.posted.last().payload.title)
    assertEquals("Open Outpost to view.", presenter.posted.last().payload.body)

    // 3. Signed out -> posts "Sign in to view." directly without enqueueing WorkManager.
    val signedOutBridge = OutpostPushAuthBridge(makeAuthStore(record = null, clockMs = clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val procSignedOut = OutpostPushMessageProcessor(
      signedOutBridge, http404, presenter, scheduler,
      OutpostPushSweeper(signedOutBridge, http404, presenter, scheduler),
      OutpostPushCrypto(JvmDevicePushKeyProvider(), state), state, eventBus, eventBus
    )
    assertEquals(
      MessageHandlingOutcome.FALLBACK_ONLY,
      procSignedOut.handleMessage(mapOf("op" to "notify", "event_type" to "mail", "reference" to "prf_so", "collapse_id" to "op_so"))
    )
    assertEquals("Sign in to view.", presenter.posted.last().payload.body)
    assertEquals(enqueuedBefore404, scheduler.enqueued.size)

    // 4. Worker retries on 503 up to MAX_TRANSIENT_RETRIES, then succeeds keeping fallback.
    val http503 = FakePushHttpClient { PushHttpResponse(statusCode = 503, body = "") }
    val worker503 = OutpostPushHydrationCore(authBridge, http503, presenter, eventBus, eventBus)
    val req = HydrationWorkRequest("prf_503", "op_503", "mail")
    presenter.postNotification("op_503", PushNotificationPayload.fallback("prf_503", "op_503", "mail"), false)
    assertEquals(HydrationWorkerOutcome.RETRY, worker503.execute(req, runAttemptCount = 0))
    assertEquals(HydrationWorkerOutcome.RETRY, worker503.execute(req, runAttemptCount = 1))
    assertEquals(HydrationWorkerOutcome.SUCCESS, worker503.execute(req, runAttemptCount = 2))

    // 5. Worker cancels fallback & emits foreground alert if app became foregrounded before hydration completed.
    val emitted = mutableListOf<Pair<String, Map<String, Any?>>>()
    eventBus.attachEventEmitter { name, body -> emitted.add(name to body) }
    eventBus.setAppForegrounded(true)
    val httpOk = FakePushHttpClient {
      PushHttpResponse(
        statusCode = 200,
        body = """{"type":"mail","id":"msg_late","target_kind":"mail_message","target_id":"msg_late","title":"Sam","body":"Hi","url":"/mail?message=msg_late","tag":"outpost-mail-msg_late","resolved":false}"""
      )
    }
    presenter.postNotification("op_late", PushNotificationPayload.fallback("prf_late", "op_late", "mail"), false)
    val workerFg = OutpostPushHydrationCore(authBridge, httpOk, presenter, eventBus, eventBus)
    assertEquals(HydrationWorkerOutcome.SUCCESS, workerFg.execute(HydrationWorkRequest("prf_late", "op_late", "mail"), 0))
    assertTrue(presenter.cancelled.contains("op_late" to OutpostPushExtras.FIXED_NOTIFICATION_ID))
    assertEquals(1, emitted.size)
    assertEquals("Sam", emitted.single().second["title"])
  }

  @Test
  fun sweepHandlesEmptyActiveList401RetryAndSignedOut() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()

    // 1. No active notifications with a reference -> 0 HTTP calls.
    presenter.active.add(ActiveDeliveredNotification(tag = "waiting", id = 1, reference = null, collapseId = null))
    val neverHttp = FakePushHttpClient { error("must not call HTTP when no push references active") }
    val emptyRes = OutpostPushSweeper(authBridge, neverHttp, presenter).sweepDelivered()
    assertEquals("ok", emptyRes.status)
    assertEquals(0, emptyRes.checkedCount)
    assertEquals(0, emptyRes.removedCount)

    // 2. 401 triggers single forced refresh and succeeds on retry.
    presenter.active.add(ActiveDeliveredNotification(tag = "op_r1", id = OutpostPushExtras.FIXED_NOTIFICATION_ID, reference = "prf_r1", collapseId = "op_r1"))
    var attempt = 0
    val retryHttp = FakePushHttpClient { req ->
      attempt += 1
      if (attempt == 1) {
        assertEquals("Bearer at_valid_1", req.headers["Authorization"])
        PushHttpResponse(statusCode = 401, body = "")
      } else {
        assertEquals("Bearer at_refreshed_2", req.headers["Authorization"])
        PushHttpResponse(statusCode = 200, body = """{"statuses":{"prf_r1":{"resolved":true}},"badge":0}""")
      }
    }
    val retryRes = OutpostPushSweeper(authBridge, retryHttp, presenter).sweepDelivered()
    assertEquals("ok", retryRes.status)
    assertEquals(1, retryRes.removedCount)
    assertEquals(0, retryRes.badge)

    // 3. Signed out -> unauthenticated without HTTP calls.
    presenter.active.add(ActiveDeliveredNotification(tag = "op_r2", id = OutpostPushExtras.FIXED_NOTIFICATION_ID, reference = "prf_r2", collapseId = "op_r2"))
    val signedOutBridge = OutpostPushAuthBridge(makeAuthStore(record = null, clockMs = clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val unauthRes = OutpostPushSweeper(signedOutBridge, neverHttp, presenter).sweepDelivered()
    assertEquals("unauthenticated", unauthRes.status)
    assertEquals(1, unauthRes.checkedCount)
    assertEquals(0, unauthRes.removedCount)
  }

  @Test
  fun challengeRetriesOn401AndPreservesContextOnTransientFailure() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state)
    val instHash = Base64UrlCodec.sha256Hex("rli_retry_instance")
    state.writePendingChallengeContext(PendingChallengeContext("mpd_retry", instHash, "fcm-tok-retry"))

    // 1. 503 leaves PendingChallengeContext intact for retry.
    val http503 = FakePushHttpClient { PushHttpResponse(statusCode = 503, body = "") }
    val proc503 = OutpostPushMessageProcessor(
      authBridge, http503, presenter, scheduler,
      OutpostPushSweeper(authBridge, http503, presenter, scheduler),
      crypto, state, eventBus, eventBus
    )
    assertEquals(
      MessageHandlingOutcome.CHALLENGE_FAILED,
      proc503.handleMessage(mapOf("op" to "challenge", "challenge_nonce" to "nonce-1234567890abcd", "instance_id_hash" to instHash))
    )
    assertNotNull(state.readPendingChallengeContext())

    // 2. 401 -> refreshes token once and succeeds on retry, clearing PendingChallengeContext.
    var calls = 0
    val http401Then200 = FakePushHttpClient { req ->
      calls += 1
      if (calls == 1) {
        assertEquals("Bearer at_valid_1", req.headers["Authorization"])
        PushHttpResponse(statusCode = 401, body = "")
      } else {
        assertEquals("Bearer at_refreshed_2", req.headers["Authorization"])
        PushHttpResponse(statusCode = 200, body = """{"status":"active"}""")
      }
    }
    val procRetry = OutpostPushMessageProcessor(
      authBridge, http401Then200, presenter, scheduler,
      OutpostPushSweeper(authBridge, http401Then200, presenter, scheduler),
      crypto, state, eventBus, eventBus
    )
    assertEquals(
      MessageHandlingOutcome.CHALLENGE_VERIFIED,
      procRetry.handleMessage(mapOf("op" to "challenge", "challenge_nonce" to "nonce-1234567890abcd", "instance_id_hash" to instHash))
    )
    assertEquals(2, calls)
    assertNull(state.readPendingChallengeContext())
  }

  @Test
  fun cancelledOrSwipedFallbackIsNeverResurrectedByHydrationWorker() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val eventBus = OutpostPushEventBus { clockMs.get() }

    // 1. User swipes away (or dismiss cancels) fallback while hydration HTTP is in flight -> worker must NOT repost.
    presenter.postNotification("op_swiped", PushNotificationPayload.fallback("prf_swiped", "op_swiped", "mail"), false)
    val swipedHttp = FakePushHttpClient {
      presenter.cancelNotification("op_swiped", OutpostPushExtras.FIXED_NOTIFICATION_ID)
      PushHttpResponse(
        statusCode = 200,
        body = """{"type":"mail","id":"msg_s","target_kind":"mail_message","target_id":"msg_s","title":"Maya","body":"Swiped","url":"/mail?message=msg_s","tag":"outpost-mail-msg_s","resolved":false}"""
      )
    }
    val postedBeforeSwipe = presenter.posted.size
    val res1 = OutpostPushHydrationCore(authBridge, swipedHttp, presenter, eventBus, eventBus)
      .execute(HydrationWorkRequest("prf_swiped", "op_swiped", "mail"), runAttemptCount = 0)
    assertEquals(HydrationWorkerOutcome.SUCCESS, res1)
    assertEquals("Swiped fallback must not be resurrected", postedBeforeSwipe, presenter.posted.size)
    assertTrue(presenter.active.isEmpty())

    // 2. Worker cancelled mid-flight (e.g. sign-out) -> must NOT post "Sign in to view." or hydrated banner.
    presenter.postNotification("op_signout", PushNotificationPayload.fallback("prf_so", "op_signout", "mail"), false)
    var cancelled = false
    val unauthMidFlight = FakePushHttpClient {
      cancelled = true
      PushHttpResponse(statusCode = 401, body = "")
    }
    val postedBeforeCancel = presenter.posted.size
    val res2 = OutpostPushHydrationCore(authBridge, unauthMidFlight, presenter, eventBus, eventBus)
      .execute(HydrationWorkRequest("prf_so", "op_signout", "mail"), runAttemptCount = 0, isCancelled = { cancelled })
    assertEquals(HydrationWorkerOutcome.SUCCESS, res2)
    assertEquals("Cancelled worker must not post after sign-out", postedBeforeCancel, presenter.posted.size)
  }

  @Test
  fun blockedTokenInspectionSilentOpTimeoutsForegroundWithoutListenerTapDedupAndUrlEncoding() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val state = FilePushStateStorage(tempDir)
    val crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state)

    // 1. Slow/blocked cached-token inspection times out within budget and falls back + enqueues WorkManager.
    val slowAuthBridge = object : PushAuthBridge {
      override suspend fun inspectCachedToken(leewaySeconds: Long): CachedTokenCheck {
        delay(5_000L)
        return CachedTokenCheck.Valid("https://outpost.example.com", "at_late")
      }
      override suspend fun acquireAccessToken(
        force: Boolean,
        staleAccessToken: String?,
        staleTokenSha256: String?,
        lockTimeoutMs: Long?
      ): PushAuthTokenResult {
        delay(20_000L)
        return PushAuthTokenResult.Ok("https://outpost.example.com", "at_late")
      }
    }
    val neverHttp = FakePushHttpClient { error("should not run when token inspection times out") }
    val processor = OutpostPushMessageProcessor(
      authBridge = slowAuthBridge,
      httpClient = neverHttp,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(slowAuthBridge, neverHttp, presenter, scheduler),
      crypto = crypto,
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus
    )
    assertEquals(
      MessageHandlingOutcome.FALLBACK_AND_ENQUEUED,
      processor.handleMessage(mapOf("op" to "notify", "event_type" to "mail", "reference" to "prf_blk", "collapse_id" to "op_blk"))
    )
    assertEquals(1, scheduler.enqueued.size)

    // 2. Bounded service timeout caps slow challenge and onDeletedMessages sweep cleanly.
    val instHash = Base64UrlCodec.sha256Hex("rli_slow_timeout")
    state.writePendingChallengeContext(PendingChallengeContext("mpd_t", instHash, "fcm-tok"))
    assertEquals(
      MessageHandlingOutcome.CHALLENGE_FAILED,
      processor.handleMessage(mapOf("op" to "challenge", "challenge_nonce" to "nonce-1234567890abcd", "instance_id_hash" to instHash))
    )
    presenter.active.add(ActiveDeliveredNotification("op_sw", OutpostPushExtras.FIXED_NOTIFICATION_ID, "prf_sw", "op_sw"))
    val timedOutSweep = processor.handleDeletedMessages()
    assertEquals("error", timedOutSweep.status)

    // 3. Foregrounded Activity WITHOUT an attached JS listener must NOT drop the alert (posts OS banner instead).
    val fastAuthBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val okHttp = FakePushHttpClient {
      PushHttpResponse(
        statusCode = 200,
        body = """{"type":"mail","id":"msg_nolistener","target_kind":"mail_message","target_id":"msg_nolistener","title":"Pat","body":"Reloading","url":"/mail?message=msg_nolistener","tag":"outpost-mail-msg_nolistener","resolved":false}"""
      )
    }
    eventBus.setAppForegrounded(true)
    eventBus.attachEventEmitter(null)
    assertFalse("Without JS listener, must not suppress OS banner", eventBus.isAppForegrounded())
    val procNoListener = OutpostPushMessageProcessor(
      fastAuthBridge, okHttp, presenter, scheduler,
      OutpostPushSweeper(fastAuthBridge, okHttp, presenter, scheduler),
      crypto, state, eventBus, eventBus
    )
    assertEquals(
      MessageHandlingOutcome.FAST_PATH_POSTED,
      procNoListener.handleMessage(mapOf("op" to "notify", "event_type" to "mail", "reference" to "prf_nl", "collapse_id" to "op_nl"))
    )

    // 4. Persisted consumed-tap dedup survives Activity recreation (new EventBus instance).
    val bus1 = OutpostPushEventBus { baseTimeMs }.apply { attachStateStorage(state) }
    val tapExtras = PushNotificationPayload(
      reference = "prf_tap1",
      collapseId = "op_tap1",
      outpostTag = "outpost-mail-1",
      url = "/mail?message=msg_1",
      eventType = "mail",
      targetKind = "mail",
      targetId = "msg_1",
      postedAtMs = 1000L
    ).toExtrasMap()
    assertNotNull(bus1.captureLaunchExtrasMap(tapExtras))
    assertNotNull(bus1.consumeInitialTap())

    // Simulate process death + Activity recreation with the same launch Intent extras.
    val bus2 = OutpostPushEventBus { baseTimeMs + 5000L }.apply { attachStateStorage(state) }
    assertNull("Recreated Activity must not replay already-consumed launch tap", bus2.captureLaunchExtrasMap(tapExtras))
    // A subsequent notification for the same collapseId has a newer postedAtMs and IS delivered.
    val newerTapExtras = tapExtras.toMutableMap().apply { put(OutpostPushExtras.POSTED_AT_MS, 2000L) }
    assertNotNull(bus2.captureLaunchExtrasMap(newerTapExtras))

    // 5. URL builder encodes reserved characters once (never double-encodes '%' to '%25').
    val encodedDetail = PushInstanceUrls.detailUrl("https://outpost.example.com/sub/", "prf_a/b+c", "mail")
    assertEquals("https://outpost.example.com/sub/api/v1/push/notifications/prf_a%2Fb%2Bc?type=mail", encodedDetail)

    // 6. staleTokenSha256 avoids redundant refresh when another caller already rotated the token.
    val rotatedRefreshes = AtomicInteger(0)
    val rotatedStore = makeAuthStore(makeAuthRecord(accessToken = "at_already_rotated"), clockMs) { _, _, _ ->
      rotatedRefreshes.incrementAndGet()
      AuthHttpResponse(statusCode = 200, body = """{"access_token":"at_should_not_run","refresh_token":"rt_x","expires_in":900}""")
    }
    val rotatedBridge = OutpostPushAuthBridge(rotatedStore, { clockMs.get() }, Mutex(), dispatcher)
    val rotatedResult = rotatedBridge.acquireAccessToken(
      force = true,
      staleTokenSha256 = Base64UrlCodec.sha256Hex("at_old_rejected")
    )
    assertEquals(0, rotatedRefreshes.get())
    assertEquals(PushAuthTokenResult.Ok("https://outpost.example.com", "at_already_rotated"), rotatedResult)
  }

  @Test
  fun challengeVerificationEmitsOnChallengeVerifiedAndBuffersEarlyChallengesMatchingIos() = runTest {
    val dispatcher = StandardTestDispatcher(testScheduler)
    val clockMs = AtomicLong(baseTimeMs)
    val authBridge = OutpostPushAuthBridge(makeAuthStore(makeAuthRecord(), clockMs), { clockMs.get() }, Mutex(), dispatcher)
    val presenter = FakeNotificationPresenter()
    val scheduler = FakeHydrationScheduler()
    val state = FilePushStateStorage(tempDir)
    val crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state)
    val eventBus = OutpostPushEventBus { clockMs.get() }
    val challengeBuffer = OutpostPushChallengeBuffer()
    val emittedEvents = mutableListOf<Pair<String, Map<String, Any?>>>()
    eventBus.attachEventEmitter { name, body -> emittedEvents.add(name to body) }

    val httpClient = FakePushHttpClient {
      PushHttpResponse(statusCode = 200, body = """{"status":"active"}""")
    }

    val expectedHash = Base64UrlCodec.sha256Hex("rli_android_early_1")
    val attackerHash = Base64UrlCodec.sha256Hex("rli_android_attacker")

    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = scheduler,
      sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, scheduler),
      crypto = crypto,
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus,
      clock = { clockMs.get() },
      challengeBuffer = challengeBuffer
    )

    // 1. Early challenge arrives before PendingChallengeContext is stored -> buffered, zero HTTP calls.
    val earlyOutcome = processor.handleMessage(
      mapOf(
        "op" to "challenge",
        "challenge_nonce" to "nonce-early-android-001",
        "instance_id_hash" to expectedHash
      )
    )
    assertEquals(MessageHandlingOutcome.CHALLENGE_BUFFERED_AWAITING_CONTEXT, earlyOutcome)
    assertTrue(httpClient.requests.isEmpty())
    assertTrue(emittedEvents.isEmpty())

    // 2. Mismatched PendingChallengeContext rejects replay without HTTP calls.
    state.writePendingChallengeContext(PendingChallengeContext("mpd_wrong", attackerHash, "fcm-tok"))
    assertEquals(MessageHandlingOutcome.CHALLENGE_REJECTED_MISMATCH, processor.replayBufferedChallengeIfMatched())
    assertTrue(httpClient.requests.isEmpty())
    assertTrue(emittedEvents.isEmpty())

    // 3. Matching PendingChallengeContext replays buffered challenge, clears context & buffer, and emits onChallengeVerified.
    state.writePendingChallengeContext(PendingChallengeContext("mpd_and_early", expectedHash, "fcm-tok"))
    assertEquals(MessageHandlingOutcome.CHALLENGE_VERIFIED, processor.replayBufferedChallengeIfMatched())
    assertEquals(1, httpClient.requests.size)
    assertNull(state.readPendingChallengeContext())
    assertEquals(1, emittedEvents.size)
    assertEquals(OutpostPushEventBus.EVENT_CHALLENGE_VERIFIED, emittedEvents[0].first)
    assertEquals("mpd_and_early", emittedEvents[0].second["deviceId"])
    assertEquals(OutpostPushExtras.formatIso8601Utc(baseTimeMs), emittedEvents[0].second["verifiedAt"])
    // Subsequent replay is a no-op because buffer was cleared.
    assertNull(processor.replayBufferedChallengeIfMatched())

    // 4. Expired early challenge (>5 min TTL) is dropped without HTTP calls.
    assertEquals(
      MessageHandlingOutcome.CHALLENGE_BUFFERED_AWAITING_CONTEXT,
      processor.handleMessage(
        mapOf(
          "op" to "challenge",
          "challenge_nonce" to "nonce-expired-002",
          "instance_id_hash" to expectedHash
        )
      )
    )
    clockMs.addAndGet(OutpostPushExtras.BUFFERED_CHALLENGE_TTL_MS + 1_000L)
    state.writePendingChallengeContext(PendingChallengeContext("mpd_and_expired", expectedHash, "fcm-tok"))
    assertNull(processor.replayBufferedChallengeIfMatched())
    assertEquals(1, httpClient.requests.size)

    // 5. Direct challenge verification emits onChallengeVerified.
    assertEquals(
      MessageHandlingOutcome.CHALLENGE_VERIFIED,
      processor.handleMessage(
        mapOf(
          "op" to "challenge",
          "challenge_nonce" to "nonce-direct-003",
          "instance_id_hash" to expectedHash
        )
      )
    )
    assertEquals(2, httpClient.requests.size)
    assertEquals(2, emittedEvents.size)
    assertEquals("mpd_and_expired", emittedEvents[1].second["deviceId"])
  }

  @Test
  fun firebaseTokenProviderDistinguishesFirebaseNotConfiguredVsTokenFetchFailedAndEventBusEmitsOnPushToken() {
    val state = FilePushStateStorage(tempDir)
    val eventBus = OutpostPushEventBus { baseTimeMs }
    val emitted = mutableListOf<Pair<String, Map<String, Any?>>>()
    eventBus.attachEventEmitter { name, body -> emitted.add(name to body) }

    // 1. Missing google-services.json / uninitialized FirebaseApp -> permanent firebase_not_configured.
    val unconfigured = OutpostFirebaseTokenProvider(
      context = android.content.ContextWrapper(null),
      stateStorage = state,
      firebaseReadyCheck = { false },
      liveTokenFetcher = { error("must not fetch when Firebase is not configured") }
    )
    val unconfiguredStatus = unconfigured.getFcmTokenStatus()
    assertTrue(unconfiguredStatus is PushTokenFetchResult.Unavailable)
    val unconfiguredErr = unconfiguredStatus as PushTokenFetchResult.Unavailable
    assertEquals(OutpostPushExtras.REASON_FIREBASE_NOT_CONFIGURED, unconfiguredErr.reason)
    assertTrue(unconfiguredErr.permanent)
    assertEquals("unavailable", unconfiguredStatus.toMap()["status"])

    // 2. Firebase initialized, Play Services fetch throws & no cached token -> transient token_fetch_failed with real message.
    val transientFail = OutpostFirebaseTokenProvider(
      context = android.content.ContextWrapper(null),
      stateStorage = state,
      firebaseReadyCheck = { true },
      liveTokenFetcher = { throw java.io.IOException("SERVICE_NOT_AVAILABLE") }
    )
    val failedStatus = transientFail.getFcmTokenStatus(forceRefresh = true)
    assertTrue(failedStatus is PushTokenFetchResult.Unavailable)
    val failedErr = failedStatus as PushTokenFetchResult.Unavailable
    assertEquals(OutpostPushExtras.REASON_TOKEN_FETCH_FAILED, failedErr.reason)
    assertFalse(failedErr.permanent)
    assertEquals("SERVICE_NOT_AVAILABLE", failedErr.message)

    // 3. Live token fetch succeeds -> Ok + caches token; subsequent transient failure falls back to cached token when not force-refreshing, and surfaces real error on forceRefresh = true.
    val okProvider = OutpostFirebaseTokenProvider(
      context = android.content.ContextWrapper(null),
      stateStorage = state,
      firebaseReadyCheck = { true },
      liveTokenFetcher = { "fcm_token_live_99" }
    )
    assertEquals(PushTokenFetchResult.Ok("fcm_token_live_99"), okProvider.getFcmTokenStatus())
    assertEquals(PushTokenFetchResult.Ok("fcm_token_live_99"), transientFail.getFcmTokenStatus(forceRefresh = false))
    val forcedFail = transientFail.getFcmTokenStatus(forceRefresh = true)
    assertTrue(forcedFail is PushTokenFetchResult.Unavailable)
    assertEquals(OutpostPushExtras.REASON_TOKEN_FETCH_FAILED, (forcedFail as PushTokenFetchResult.Unavailable).reason)
    assertEquals("SERVICE_NOT_AVAILABLE", forcedFail.message)

    // 4. OutpostPushEventBus emits onPushToken with platform/token/apnsEnvironment.
    eventBus.emitPushToken(PushTokenEvent(platform = "android", token = "fcm_rotated_100", apnsEnvironment = null))
    assertEquals(1, emitted.size)
    assertEquals(OutpostPushEventBus.EVENT_PUSH_TOKEN, emitted[0].first)
    assertEquals("android", emitted[0].second["platform"])
    assertEquals("fcm_rotated_100", emitted[0].second["token"])
    assertNull(emitted[0].second["apnsEnvironment"])
  }

  @Test
  fun newMailNotifyEnqueuesLightweightMailSyncWakeAndSkipsNonMailForegroundResolvedAndSignedOut() = runTest {
    val state = FilePushStateStorage(tempDir)
    val presenter = FakeNotificationPresenter()
    val hydrationScheduler = FakeHydrationScheduler()
    val wakeScheduler = FakeMailSyncWakeScheduler()
    val eventBus = OutpostPushEventBus { baseTimeMs }
    var httpStatus = 200
    var resolved = false
    val httpClient = FakePushHttpClient {
      PushHttpResponse(
        statusCode = httpStatus,
        body = """{"type":"mail","event_type":"mail","id":"msg_900","target_kind":"mail_message","target_id":"msg_900","title":"Alice","body":"Lunch?","url":"/mail?message=msg_900","tag":"outpost-mail-msg_900","resolved":$resolved}"""
      )
    }

    var cachedToken: CachedTokenCheck = CachedTokenCheck.Valid("https://outpost.example.com", "at_valid")
    val authBridge = object : PushAuthBridge {
      override suspend fun inspectCachedToken(leewaySeconds: Long): CachedTokenCheck = cachedToken
      override suspend fun acquireAccessToken(
        force: Boolean,
        staleAccessToken: String?,
        staleTokenSha256: String?,
        lockTimeoutMs: Long?
      ): PushAuthTokenResult = PushAuthTokenResult.Ok("https://outpost.example.com", "at_valid")
    }

    val sweeper = OutpostPushSweeper(authBridge, httpClient, presenter, hydrationScheduler)
    val processor = OutpostPushMessageProcessor(
      authBridge = authBridge,
      httpClient = httpClient,
      presenter = presenter,
      hydrationScheduler = hydrationScheduler,
      sweeper = sweeper,
      crypto = OutpostPushCrypto(JvmDevicePushKeyProvider(), state),
      stateStorage = state,
      foregroundState = eventBus,
      eventSink = eventBus,
      clock = { baseTimeMs },
      mailSyncWakeScheduler = wakeScheduler
    )

    // 1. Backgrounded fast-path hydrated new-mail notify -> enqueues lightweight mail sync wake.
    val fastOutcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail",
        "reference" to "prf_mail_fast_1",
        "collapse_id" to "op_mail_fast_1"
      )
    )
    assertEquals(MessageHandlingOutcome.FAST_PATH_POSTED, fastOutcome)
    assertEquals(1, wakeScheduler.enqueued.size)
    assertEquals(
      PushMailSyncWakeRequest("prf_mail_fast_1", "op_mail_fast_1", OutpostPushExtras.EVENT_MAIL),
      wakeScheduler.enqueued[0]
    )

    // 2. Backgrounded NeedsRefresh fallback new-mail notify -> ALSO enqueues mail sync wake.
    cachedToken = CachedTokenCheck.NeedsRefresh("https://outpost.example.com")
    val refreshOutcome = processor.handleMessage(
      mapOf(
        "op" to "notify",
        "event_type" to "mail",
        "reference" to "prf_mail_refresh_2",
        "collapse_id" to "op_mail_refresh_2"
      )
    )
    assertEquals(MessageHandlingOutcome.FALLBACK_AND_ENQUEUED, refreshOutcome)
    assertEquals(2, wakeScheduler.enqueued.size)
    assertEquals("prf_mail_refresh_2", wakeScheduler.enqueued[1].reference)

    // 3. Non-mail event types must NEVER enqueue mail sync wake.
    cachedToken = CachedTokenCheck.Valid("https://outpost.example.com", "at_valid")
    for (eventType in listOf("mail_followup", "calendar_reminder", "task_reminder")) {
      processor.handleMessage(
        mapOf(
          "op" to "notify",
          "event_type" to eventType,
          "reference" to "prf_$eventType",
          "collapse_id" to "op_$eventType"
        )
      )
    }
    assertEquals(2, wakeScheduler.enqueued.size)

    // 4. Resolved mail push (already read elsewhere) must NOT enqueue mail sync wake.
    resolved = true
    assertEquals(
      MessageHandlingOutcome.FAST_PATH_SKIPPED_RESOLVED,
      processor.handleMessage(
        mapOf(
          "op" to "notify",
          "event_type" to "mail",
          "reference" to "prf_mail_resolved_3",
          "collapse_id" to "op_mail_resolved_3"
        )
      )
    )
    assertEquals(2, wakeScheduler.enqueued.size)

    // 5. Signed-out device must NOT enqueue mail sync wake.
    resolved = false
    cachedToken = CachedTokenCheck.SignedOut
    assertEquals(
      MessageHandlingOutcome.FALLBACK_ONLY,
      processor.handleMessage(
        mapOf(
          "op" to "notify",
          "event_type" to "mail",
          "reference" to "prf_mail_signedout_4",
          "collapse_id" to "op_mail_signedout_4"
        )
      )
    )
    assertEquals(2, wakeScheduler.enqueued.size)

    // 6. Foregrounded app emits in-app alert and does NOT enqueue background WorkManager wake.
    cachedToken = CachedTokenCheck.Valid("https://outpost.example.com", "at_valid")
    eventBus.setAppForegrounded(true)
    eventBus.attachEventEmitter { _, _ -> }
    assertEquals(
      MessageHandlingOutcome.FOREGROUND_EMITTED,
      processor.handleMessage(
        mapOf(
          "op" to "notify",
          "event_type" to "mail",
          "reference" to "prf_mail_fg_5",
          "collapse_id" to "op_mail_fg_5"
        )
      )
    )
    assertEquals(2, wakeScheduler.enqueued.size)
  }

  @Test
  fun mailSyncWakeCoreBuildsCanonicalPayloadAndRetriesTransientFailuresBoundedly() = runTest {
    val core = OutpostPushMailSyncWakeCore()
    val req = PushMailSyncWakeRequest(
      reference = "prf_wake_abc123",
      collapseId = "op_wake_xyz789",
      eventType = OutpostPushExtras.EVENT_MAIL
    )

    val payload = OutpostPushMailSyncWakeCore.buildTaskPayloadMap(req)
    assertEquals(OutpostPushExtras.TRIGGER_PUSH_NEW_MAIL, payload["trigger"])
    assertEquals("android", payload["platform"])
    assertEquals("prf_wake_abc123", payload["reference"])
    assertEquals("op_wake_xyz789", payload["collapseId"])
    assertEquals("mail", payload["eventType"])

    val seen = mutableListOf<Pair<String, PushMailSyncWakeRequest>>()
    val okRunner = object : PushMailSyncWakeRunner {
      override suspend fun executeNewMailWake(
        appScopeKey: String,
        request: PushMailSyncWakeRequest
      ): BackgroundTaskRunOutcome {
        seen.add(appScopeKey to request)
        return BackgroundTaskRunOutcome.CompletedSuccess
      }
    }

    assertEquals(
      WorkerExecutionOutcome.SUCCESS,
      core.runWake("com.tumbleweedlabs.outpost", req, runAttemptCount = 0, runner = okRunner)
    )
    assertEquals(1, seen.size)
    assertEquals("com.tumbleweedlabs.outpost" to req, seen[0])

    // Non-mail event types or blank references are ignored without invoking JS.
    assertEquals(
      WorkerExecutionOutcome.SUCCESS,
      core.runWake(
        "com.tumbleweedlabs.outpost",
        PushMailSyncWakeRequest("prf_cal_1", "op_cal_1", OutpostPushExtras.EVENT_CALENDAR_REMINDER),
        runAttemptCount = 0,
        runner = okRunner
      )
    )
    assertEquals(1, seen.size)

    // Transient failures retry up to MAX_TRANSIENT_RETRIES, then settle cleanly as SUCCESS.
    val failingRunner = object : PushMailSyncWakeRunner {
      override suspend fun executeNewMailWake(
        appScopeKey: String,
        request: PushMailSyncWakeRequest
      ): BackgroundTaskRunOutcome = BackgroundTaskRunOutcome.CompletedFailed("transient")
    }
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWake("com.tumbleweedlabs.outpost", req, runAttemptCount = 0, runner = failingRunner)
    )
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWake("com.tumbleweedlabs.outpost", req, runAttemptCount = 1, runner = failingRunner)
    )
    assertEquals(
      WorkerExecutionOutcome.SUCCESS,
      core.runWake(
        "com.tumbleweedlabs.outpost",
        req,
        runAttemptCount = OutpostPushMailSyncWakeCore.MAX_TRANSIENT_RETRIES,
        runner = failingRunner
      )
    )
  }
}

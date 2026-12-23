package com.tumbleweedlabs.outpost.backgroundrefresh

import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.test.runTest
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

private class FakePeriodicWorkBackend : PeriodicWorkBackend {
  val enqueuedSpecs = mutableListOf<PeriodicWorkSpec>()
  val cancelledWorkNames = mutableListOf<String>()

  override fun enqueueUniquePeriodicWork(spec: PeriodicWorkSpec) {
    enqueuedSpecs.add(spec)
  }

  override fun cancelUniqueWork(uniqueWorkName: String) {
    cancelledWorkNames.add(uniqueWorkName)
  }
}

class OutpostBackgroundRefreshSchedulerCoreTest {
  @Test
  fun schedulesNetworkConstrainedPeriodicWorkWithKeepPolicyAndCancelsLegacyOneShotWorker() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    core.onTaskRegistered(
      appScopeKey = "com.tumbleweedlabs.outpost",
      taskName = "outpost-background-mail-send",
      intervalMinutes = 5L, // below Android's 15-minute minimum
    )

    assertEquals(1, backend.enqueuedSpecs.size)
    assertEquals(
      PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
        repeatIntervalMinutes = 15L,
        requiresConnectedNetwork = true,
        appScopeKey = "com.tumbleweedlabs.outpost",
        policy = PeriodicWorkPolicyChoice.KEEP,
      ),
      backend.enqueuedSpecs[0],
    )
    assertEquals(
      listOf(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME),
      backend.cancelledWorkNames,
    )
  }

  @Test
  fun usesKeepOnColdRestoreWithSameIntervalAndUpdateOnlyWhenIntervalChanges() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L)
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L)
    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 30L)

    assertEquals(3, backend.enqueuedSpecs.size)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[0].policy)
    assertEquals(PeriodicWorkPolicyChoice.KEEP, backend.enqueuedSpecs[1].policy)
    assertEquals(PeriodicWorkPolicyChoice.UPDATE, backend.enqueuedSpecs[2].policy)
    assertEquals(30L, backend.enqueuedSpecs[2].repeatIntervalMinutes)
  }

  @Test
  fun cancelsPeriodicWorkWhenLastTaskUnregisters() {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)

    core.onTaskRegistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send", 15L)
    assertTrue(core.hasRegisteredTasks())

    core.onTaskUnregistered("com.tumbleweedlabs.outpost", "outpost-background-mail-send")
    assertFalse(core.hasRegisteredTasks())
    assertTrue(
      backend.cancelledWorkNames.contains(
        OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
      ),
    )
  }

  @Test
  fun coldWakeExecutesRegisteredTasksEvenWhenInMemoryRegistryIsEmpty() = runTest {
    val backend = FakePeriodicWorkBackend()
    val coldProcessCore = OutpostBackgroundRefreshSchedulerCore(backend)
    assertFalse(coldProcessCore.hasRegisteredTasks())

    var invokedWith: Pair<String, String>? = null
    val runner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        invokedWith = appScopeKey to trigger
        return BackgroundTaskRunOutcome.CompletedSuccess
      }
    }

    val outcome = coldProcessCore.runWorker(
      appScopeKey = "com.tumbleweedlabs.outpost",
      runAttemptCount = 0,
      runner = runner,
    )

    assertEquals(WorkerExecutionOutcome.SUCCESS, outcome)
    assertEquals("com.tumbleweedlabs.outpost" to "periodic", invokedWith)
  }

  @Test
  fun survivesExceptionsWithBoundedRetryAndNeverKillsPeriodicSchedule() = runTest {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)
    val throwingRunner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        throw IllegalStateException("Headless bridge transient boot error")
      }
    }

    // Attempts 0 and 1 retry with exponential backoff.
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 0, runner = throwingRunner),
    )
    assertEquals(
      WorkerExecutionOutcome.RETRY,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 1, runner = throwingRunner),
    )
    // Once retry cap is reached, returns SUCCESS so WorkManager advances cleanly to next period.
    assertEquals(
      WorkerExecutionOutcome.SUCCESS,
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 2, runner = throwingRunner),
    )
  }

  @Test
  fun rethrowsCoroutineCancellationWithoutSwallowing() = runTest {
    val backend = FakePeriodicWorkBackend()
    val core = OutpostBackgroundRefreshSchedulerCore(backend)
    val cancellingRunner = object : BackgroundTaskRunner {
      override suspend fun executeRegisteredTasks(
        appScopeKey: String,
        trigger: String,
      ): BackgroundTaskRunOutcome {
        throw CancellationException("WorkManager stopped worker")
      }
    }

    var caughtCancellation = false
    try {
      core.runWorker("com.tumbleweedlabs.outpost", runAttemptCount = 0, runner = cancellingRunner)
    } catch (_: CancellationException) {
      caughtCancellation = true
    }
    assertTrue(caughtCancellation)
  }

  @Test
  fun classifiesTaskManagerResponseMapAccurately() {
    assertEquals(
      BackgroundTaskRunOutcome.CompletedSuccess,
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(mapOf("result" to 1, "error" to null)),
    )
    assertTrue(
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(mapOf("result" to 2, "error" to null))
        is BackgroundTaskRunOutcome.CompletedFailed,
    )
    assertTrue(
      OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(
        mapOf("result" to null, "error" to mapOf("code" to "ERR_TASK_NOT_DELIVERED", "message" to "timeout")),
      ) is BackgroundTaskRunOutcome.CompletedFailed,
    )
  }
}

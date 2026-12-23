package com.tumbleweedlabs.outpost.backgroundrefresh

import kotlinx.coroutines.CancellationException

object OutpostBackgroundRefreshConstants {
  const val UNIQUE_PERIODIC_WORK_NAME = "outpost_background_refresh_periodic"
  const val LEGACY_EXPO_BACKGROUND_WORK_NAME = "EXPO_BACKGROUND_WORKER"
  const val WORK_TAG = "outpost_background_refresh"
  const val MIN_INTERVAL_MINUTES = 15L
  const val DEFAULT_INTERVAL_MINUTES = 15L
  const val MAX_TRANSIENT_RETRY_ATTEMPTS = 2

  const val KEY_APP_SCOPE_KEY = "appScopeKey"
  const val KEY_TRIGGER = "trigger"
  const val TRIGGER_PERIODIC = "periodic"

  const val TASK_TYPE = "outpost-background-refresh"
  const val RESULT_SUCCESS = 1
  const val RESULT_FAILED = 2
}

enum class PeriodicWorkPolicyChoice {
  KEEP,
  UPDATE,
}

data class PeriodicWorkSpec(
  val uniqueWorkName: String,
  val repeatIntervalMinutes: Long,
  val requiresConnectedNetwork: Boolean,
  val appScopeKey: String,
  val policy: PeriodicWorkPolicyChoice,
)

interface PeriodicWorkBackend {
  fun enqueueUniquePeriodicWork(spec: PeriodicWorkSpec)
  fun cancelUniqueWork(uniqueWorkName: String)
}

sealed class BackgroundTaskRunOutcome {
  data object NoRegisteredTasks : BackgroundTaskRunOutcome()
  data object CompletedSuccess : BackgroundTaskRunOutcome()
  data class CompletedFailed(val reason: String? = null) : BackgroundTaskRunOutcome()
  data class Error(val message: String) : BackgroundTaskRunOutcome()
}

interface BackgroundTaskRunner {
  suspend fun executeRegisteredTasks(appScopeKey: String, trigger: String): BackgroundTaskRunOutcome
}

enum class WorkerExecutionOutcome {
  SUCCESS,
  RETRY,
}

/**
 * Pure-JVM resilient periodic background refresh scheduler replacing
 * `expo-background-task`'s fragile API 26+ chained `OneTimeWorkRequest`
 * (`ExistingWorkPolicy.APPEND`) scheduling.
 *
 * Key invariants:
 * - Always schedules a WorkManager `PeriodicWorkRequest` (`>= 15 min`,
 *   `NetworkType.CONNECTED`) so WorkManager owns the recurring schedule across
 *   exceptions, process death, and cold wakes.
 * - Uses `KEEP` on normal/restore registration (preventing cancel/reschedule
 *   loops on cold wake) and `UPDATE` only when the effective interval changes.
 * - `runWorker` never checks an in-memory registration counter, so cold wakes
 *   always restore persisted TaskManager consumers and route execution through
 *   the headless JS runner (never opening `cache.db` in Kotlin per ADR-0036).
 * - Never returns `Result.failure()` on transient errors: retries with backoff
 *   up to `MAX_TRANSIENT_RETRY_ATTEMPTS`, then returns `SUCCESS` so the
 *   periodic schedule continues cleanly without stalling or spinning.
 */
class OutpostBackgroundRefreshSchedulerCore(
  private val backend: PeriodicWorkBackend,
) {
  private val lock = Any()
  private val registeredTasks = LinkedHashMap<String, Long>()
  private var lastScheduledIntervalMinutes: Long? = null
  private var legacyWorkCancelled = false

  fun clampIntervalMinutes(intervalMinutes: Long?): Long {
    val raw = intervalMinutes ?: OutpostBackgroundRefreshConstants.DEFAULT_INTERVAL_MINUTES
    return raw.coerceAtLeast(OutpostBackgroundRefreshConstants.MIN_INTERVAL_MINUTES)
  }

  fun onTaskRegistered(appScopeKey: String, taskName: String, intervalMinutes: Long?) {
    val spec: PeriodicWorkSpec
    val shouldCancelLegacy: Boolean
    synchronized(lock) {
      val clamped = clampIntervalMinutes(intervalMinutes)
      registeredTasks[taskName] = clamped
      val effectiveInterval = registeredTasks.values.minOrNull()
        ?: OutpostBackgroundRefreshConstants.DEFAULT_INTERVAL_MINUTES
      val policy = if (lastScheduledIntervalMinutes != null && lastScheduledIntervalMinutes != effectiveInterval) {
        PeriodicWorkPolicyChoice.UPDATE
      } else {
        PeriodicWorkPolicyChoice.KEEP
      }
      lastScheduledIntervalMinutes = effectiveInterval
      shouldCancelLegacy = !legacyWorkCancelled
      legacyWorkCancelled = true
      spec = PeriodicWorkSpec(
        uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
        repeatIntervalMinutes = effectiveInterval,
        requiresConnectedNetwork = true,
        appScopeKey = appScopeKey,
        policy = policy,
      )
    }

    if (shouldCancelLegacy) {
      runCatching {
        backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME)
      }
    }
    backend.enqueueUniquePeriodicWork(spec)
  }

  fun onTaskUnregistered(appScopeKey: String, taskName: String) {
    var cancelAll = false
    var updatedSpec: PeriodicWorkSpec? = null

    synchronized(lock) {
      registeredTasks.remove(taskName)
      if (registeredTasks.isEmpty()) {
        lastScheduledIntervalMinutes = null
        cancelAll = true
      } else {
        val nextInterval = registeredTasks.values.minOrNull()
          ?: OutpostBackgroundRefreshConstants.DEFAULT_INTERVAL_MINUTES
        if (lastScheduledIntervalMinutes != nextInterval) {
          lastScheduledIntervalMinutes = nextInterval
          updatedSpec = PeriodicWorkSpec(
            uniqueWorkName = OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME,
            repeatIntervalMinutes = nextInterval,
            requiresConnectedNetwork = true,
            appScopeKey = appScopeKey,
            policy = PeriodicWorkPolicyChoice.UPDATE,
          )
        }
      }
    }

    if (cancelAll) {
      backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.UNIQUE_PERIODIC_WORK_NAME)
      runCatching {
        backend.cancelUniqueWork(OutpostBackgroundRefreshConstants.LEGACY_EXPO_BACKGROUND_WORK_NAME)
      }
    } else {
      updatedSpec?.let { backend.enqueueUniquePeriodicWork(it) }
    }
  }

  fun hasRegisteredTasks(): Boolean = synchronized(lock) { registeredTasks.isNotEmpty() }

  suspend fun runWorker(
    appScopeKey: String?,
    runAttemptCount: Int,
    runner: BackgroundTaskRunner,
  ): WorkerExecutionOutcome {
    if (appScopeKey.isNullOrBlank()) {
      return WorkerExecutionOutcome.SUCCESS
    }

    val outcome = try {
      runner.executeRegisteredTasks(
        appScopeKey = appScopeKey,
        trigger = OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
      )
    } catch (e: CancellationException) {
      throw e
    } catch (e: Throwable) {
      BackgroundTaskRunOutcome.Error(e.message ?: e::class.java.simpleName)
    }

    return when (outcome) {
      BackgroundTaskRunOutcome.NoRegisteredTasks,
      BackgroundTaskRunOutcome.CompletedSuccess -> WorkerExecutionOutcome.SUCCESS

      is BackgroundTaskRunOutcome.CompletedFailed,
      is BackgroundTaskRunOutcome.Error -> {
        if (runAttemptCount < OutpostBackgroundRefreshConstants.MAX_TRANSIENT_RETRY_ATTEMPTS) {
          WorkerExecutionOutcome.RETRY
        } else {
          WorkerExecutionOutcome.SUCCESS
        }
      }
    }
  }

  companion object {
    /**
     * Evaluates a TaskManager execution response map `{ "result": Int?, "error": Map? }`.
     */
    fun classifyTaskResponse(response: Map<String, Any?>?): BackgroundTaskRunOutcome {
      if (response == null) {
        return BackgroundTaskRunOutcome.CompletedSuccess
      }
      val error = response["error"]
      if (error != null) {
        val message = (error as? Map<*, *>)?.get("message")?.toString() ?: error.toString()
        return BackgroundTaskRunOutcome.CompletedFailed(message)
      }
      val resultCode = (response["result"] as? Number)?.toInt()
      return if (resultCode == OutpostBackgroundRefreshConstants.RESULT_FAILED) {
        BackgroundTaskRunOutcome.CompletedFailed("task_returned_failed")
      } else {
        BackgroundTaskRunOutcome.CompletedSuccess
      }
    }
  }
}

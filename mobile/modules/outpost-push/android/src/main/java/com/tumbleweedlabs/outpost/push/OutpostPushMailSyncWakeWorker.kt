package com.tumbleweedlabs.outpost.push

import android.content.Context
import android.os.Bundle
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.tumbleweedlabs.outpost.backgroundrefresh.BackgroundTaskRunOutcome
import com.tumbleweedlabs.outpost.backgroundrefresh.OutpostBackgroundRefreshConsumer
import com.tumbleweedlabs.outpost.backgroundrefresh.OutpostBackgroundRefreshEventBus
import com.tumbleweedlabs.outpost.backgroundrefresh.OutpostBackgroundRefreshSchedulerCore
import com.tumbleweedlabs.outpost.backgroundrefresh.WorkerExecutionOutcome
import expo.modules.interfaces.taskManager.TaskServiceProviderHelper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

data class PushMailSyncWakeRequest(
  val reference: String,
  val collapseId: String? = null,
  val eventType: String = OutpostPushExtras.EVENT_MAIL
)

interface PushMailSyncWakeScheduler {
  fun enqueueNewMailWake(request: PushMailSyncWakeRequest)
  fun cancelAll()
}

interface PushMailSyncWakeRunner {
  suspend fun executeNewMailWake(
    appScopeKey: String,
    request: PushMailSyncWakeRequest
  ): BackgroundTaskRunOutcome
}

/**
 * Pure-JVM execution core for `OutpostPushMailSyncWakeWorker`.
 * Routes lightweight one-time new-mail wakes through `expo-task-manager` to
 * Outpost's single headless JS runner (`background-mail-send.ts`) and never
 * opens `cache.db` or `durable.db` in Kotlin (`ADR-0036`).
 */
class OutpostPushMailSyncWakeCore {
  suspend fun runWake(
    appScopeKey: String?,
    request: PushMailSyncWakeRequest?,
    runAttemptCount: Int,
    runner: PushMailSyncWakeRunner
  ): WorkerExecutionOutcome {
    if (appScopeKey.isNullOrBlank() || request == null) {
      return WorkerExecutionOutcome.SUCCESS
    }
    if (request.reference.isBlank() || request.eventType != OutpostPushExtras.EVENT_MAIL) {
      return WorkerExecutionOutcome.SUCCESS
    }

    val outcome = try {
      runner.executeNewMailWake(appScopeKey = appScopeKey, request = request)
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
        if (runAttemptCount < MAX_TRANSIENT_RETRIES) {
          WorkerExecutionOutcome.RETRY
        } else {
          WorkerExecutionOutcome.SUCCESS
        }
      }
    }
  }

  companion object {
    const val MAX_TRANSIENT_RETRIES = 2

    fun buildTaskPayloadMap(request: PushMailSyncWakeRequest): Map<String, String> = buildMap {
      put("trigger", OutpostPushExtras.TRIGGER_PUSH_NEW_MAIL)
      put("platform", "android")
      put("reference", request.reference)
      put("eventType", request.eventType)
      request.collapseId?.trim()?.takeIf { it.isNotEmpty() }?.let { put("collapseId", it) }
    }
  }
}

private class TaskServicePushMailSyncWakeRunner(
  private val context: Context
) : PushMailSyncWakeRunner {

  override suspend fun executeNewMailWake(
    appScopeKey: String,
    request: PushMailSyncWakeRequest
  ): BackgroundTaskRunOutcome {
    val taskService = TaskServiceProviderHelper.getTaskServiceImpl(context)
      ?: return BackgroundTaskRunOutcome.Error("expo-task-manager TaskService unavailable")

    val consumers = taskService.getTaskConsumers(appScopeKey)
      .filterIsInstance<OutpostBackgroundRefreshConsumer>()

    if (consumers.isEmpty()) {
      return BackgroundTaskRunOutcome.NoRegisteredTasks
    }

    val payloadMap = OutpostPushMailSyncWakeCore.buildTaskPayloadMap(request)
    var firstFailure: BackgroundTaskRunOutcome.CompletedFailed? = null
    for (consumer in consumers) {
      val data = Bundle().apply {
        for ((k, v) in payloadMap) {
          putString(k, v)
        }
      }
      val outcome = executeConsumer(consumer, data)
      if (outcome is BackgroundTaskRunOutcome.CompletedFailed && firstFailure == null) {
        firstFailure = outcome
      }
    }

    return firstFailure ?: BackgroundTaskRunOutcome.CompletedSuccess
  }

  private suspend fun executeConsumer(
    consumer: OutpostBackgroundRefreshConsumer,
    data: Bundle
  ): BackgroundTaskRunOutcome = suspendCancellableCoroutine { continuation ->
    val completed = AtomicBoolean(false)
    continuation.invokeOnCancellation {
      completed.set(true)
    }
    try {
      consumer.executeTask(data) { response ->
        if (completed.compareAndSet(false, true) && continuation.isActive) {
          continuation.resume(OutpostBackgroundRefreshSchedulerCore.classifyTaskResponse(response))
        }
      }
    } catch (e: Throwable) {
      if (completed.compareAndSet(false, true) && continuation.isActive) {
        continuation.resume(
          BackgroundTaskRunOutcome.CompletedFailed(e.message ?: e::class.java.simpleName)
        )
      }
    }
  }
}

/**
 * Lightweight one-time WorkManager `CoroutineWorker` enqueued by
 * `OutpostFirebaseMessagingService` on visible new-mail `op: "notify"` pushes.
 * Invokes Outpost's single headless JS background sync handler via
 * `expo-task-manager` so Inbox + the notified message's JSON & safe HTML are
 * prefetched into `cache.db` before the user taps (never touching SQLite in Kotlin).
 */
class OutpostPushMailSyncWakeWorker(
  context: Context,
  params: WorkerParameters
) : CoroutineWorker(context, params) {

  override suspend fun doWork(): Result {
    val appScopeKey = inputData.getString(KEY_APP_SCOPE_KEY)?.trim()?.takeIf { it.isNotEmpty() }
      ?: applicationContext.packageName
    val reference = inputData.getString(KEY_REFERENCE)?.trim()?.takeIf { it.isNotEmpty() }
      ?: return Result.success()
    val collapseId = inputData.getString(KEY_COLLAPSE_ID)?.trim()?.takeIf { it.isNotEmpty() }
    val eventType = OutpostPushExtras.normalizeEventType(inputData.getString(KEY_EVENT_TYPE))
      ?: return Result.success()

    val request = PushMailSyncWakeRequest(
      reference = reference,
      collapseId = collapseId,
      eventType = eventType
    )
    val core = OutpostPushMailSyncWakeCore()
    val runner = TaskServicePushMailSyncWakeRunner(applicationContext)

    return try {
      when (core.runWake(appScopeKey, request, runAttemptCount, runner)) {
        WorkerExecutionOutcome.RETRY -> Result.retry()
        WorkerExecutionOutcome.SUCCESS -> Result.success()
      }
    } catch (e: CancellationException) {
      OutpostBackgroundRefreshEventBus.emitExpired(OutpostPushExtras.TRIGGER_PUSH_NEW_MAIL)
      throw e
    }
  }

  companion object {
    const val WORK_TAG = "outpost_push_mail_sync_wake"
    const val KEY_APP_SCOPE_KEY = "appScopeKey"
    const val KEY_REFERENCE = "reference"
    const val KEY_COLLAPSE_ID = "collapse_id"
    const val KEY_EVENT_TYPE = "event_type"

    fun uniqueWorkName(reference: String): String = "outpost-push-mail-sync-wake-$reference"
  }
}

class WorkManagerMailSyncWakeScheduler(context: Context) : PushMailSyncWakeScheduler {
  private val appContext = context.applicationContext

  override fun enqueueNewMailWake(request: PushMailSyncWakeRequest) {
    val trimmedRef = request.reference.trim()
    if (trimmedRef.isEmpty() || request.eventType != OutpostPushExtras.EVENT_MAIL) {
      return
    }
    val input = Data.Builder()
      .putString(OutpostPushMailSyncWakeWorker.KEY_APP_SCOPE_KEY, appContext.packageName)
      .putString(OutpostPushMailSyncWakeWorker.KEY_REFERENCE, trimmedRef)
      .putString(OutpostPushMailSyncWakeWorker.KEY_EVENT_TYPE, request.eventType)
      .apply {
        request.collapseId?.trim()?.takeIf { it.isNotEmpty() }?.let {
          putString(OutpostPushMailSyncWakeWorker.KEY_COLLAPSE_ID, it)
        }
      }
      .build()

    val constraints = Constraints.Builder()
      .setRequiredNetworkType(NetworkType.CONNECTED)
      .build()

    val work = OneTimeWorkRequestBuilder<OutpostPushMailSyncWakeWorker>()
      .setConstraints(constraints)
      .setInputData(input)
      .addTag(OutpostPushMailSyncWakeWorker.WORK_TAG)
      .build()

    // Per-reference unique work (KEEP) deduplicates duplicate pushes for the
    // same reference without head-of-line blocking newer emails behind a
    // retrying wake; JS serializes SQLite access cleanly per ADR-0036.
    WorkManager.getInstance(appContext).enqueueUniqueWork(
      OutpostPushMailSyncWakeWorker.uniqueWorkName(trimmedRef),
      ExistingWorkPolicy.KEEP,
      work
    )
  }

  override fun cancelAll() {
    runCatching {
      WorkManager.getInstance(appContext)
        .cancelAllWorkByTag(OutpostPushMailSyncWakeWorker.WORK_TAG)
    }
  }
}

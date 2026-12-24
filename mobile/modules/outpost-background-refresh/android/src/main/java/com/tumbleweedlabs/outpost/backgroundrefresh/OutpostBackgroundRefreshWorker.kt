package com.tumbleweedlabs.outpost.backgroundrefresh

import android.content.Context
import android.os.Bundle
import androidx.work.CoroutineWorker
import androidx.work.WorkerParameters
import expo.modules.interfaces.taskManager.TaskServiceProviderHelper
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.suspendCancellableCoroutine
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.coroutines.resume

private class TaskServiceBackgroundTaskRunner(
  private val context: Context,
) : BackgroundTaskRunner {

  override suspend fun executeRegisteredTasks(
    appScopeKey: String,
    trigger: String,
  ): BackgroundTaskRunOutcome {
    val taskService = TaskServiceProviderHelper.getTaskServiceImpl(context)
      ?: return BackgroundTaskRunOutcome.Error("expo-task-manager TaskService unavailable")

    val consumers = taskService.getTaskConsumers(appScopeKey)
      .filterIsInstance<OutpostBackgroundRefreshConsumer>()

    if (consumers.isEmpty()) {
      return BackgroundTaskRunOutcome.NoRegisteredTasks
    }

    var firstFailure: BackgroundTaskRunOutcome.CompletedFailed? = null
    for (consumer in consumers) {
      val data = Bundle().apply {
        putString("trigger", trigger)
        putString("platform", "android")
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
    data: Bundle,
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
          BackgroundTaskRunOutcome.CompletedFailed(e.message ?: e::class.java.simpleName),
        )
      }
    }
  }
}

/**
 * Resilient periodic WorkManager `CoroutineWorker` for Outpost background refresh.
 * Always routes execution through `expo-task-manager` to the headless JS runner
 * (`background-mail-send.ts`) and never opens `cache.db` or `durable.db` in Kotlin.
 */
class OutpostBackgroundRefreshWorker(
  context: Context,
  params: WorkerParameters,
) : CoroutineWorker(context, params) {

  override suspend fun doWork(): Result {
    val appScopeKey = inputData.getString(OutpostBackgroundRefreshConstants.KEY_APP_SCOPE_KEY)
      ?: applicationContext.packageName
    val trigger = inputData.getString(OutpostBackgroundRefreshConstants.KEY_TRIGGER)
      ?: OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC

    val scheduler = OutpostBackgroundRefreshRuntime.scheduler(applicationContext)
    val runner = TaskServiceBackgroundTaskRunner(applicationContext)

    return try {
      when (scheduler.runWorker(appScopeKey, runAttemptCount, runner)) {
        WorkerExecutionOutcome.RETRY -> Result.retry()
        WorkerExecutionOutcome.SUCCESS -> Result.success()
      }
    } catch (e: CancellationException) {
      OutpostBackgroundRefreshEventBus.emitExpired(trigger)
      throw e
    }
  }
}

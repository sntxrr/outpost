package com.tumbleweedlabs.outpost.backgroundrefresh

import android.content.Context
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.Data
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkRequest
import java.util.concurrent.TimeUnit

internal class WorkManagerPeriodicBackend(context: Context) : PeriodicWorkBackend {
  private val appContext = context.applicationContext

  override fun enqueueUniquePeriodicWork(spec: PeriodicWorkSpec) {
    val input = Data.Builder()
      .putString(OutpostBackgroundRefreshConstants.KEY_APP_SCOPE_KEY, spec.appScopeKey)
      .putString(
        OutpostBackgroundRefreshConstants.KEY_TRIGGER,
        OutpostBackgroundRefreshConstants.TRIGGER_PERIODIC,
      )
      .build()

    val constraints = Constraints.Builder()
      .apply {
        if (spec.requiresConnectedNetwork) {
          setRequiredNetworkType(NetworkType.CONNECTED)
        }
      }
      .build()

    val request = PeriodicWorkRequestBuilder<OutpostBackgroundRefreshWorker>(
      spec.repeatIntervalMinutes,
      TimeUnit.MINUTES,
    )
      .setConstraints(constraints)
      .setBackoffCriteria(
        BackoffPolicy.EXPONENTIAL,
        WorkRequest.DEFAULT_BACKOFF_DELAY_MILLIS,
        TimeUnit.MILLISECONDS,
      )
      .setInputData(input)
      .addTag(OutpostBackgroundRefreshConstants.WORK_TAG)
      .build()

    val existingPolicy = when (spec.policy) {
      PeriodicWorkPolicyChoice.KEEP -> ExistingPeriodicWorkPolicy.KEEP
      PeriodicWorkPolicyChoice.UPDATE -> ExistingPeriodicWorkPolicy.UPDATE
    }

    WorkManager.getInstance(appContext).enqueueUniquePeriodicWork(
      spec.uniqueWorkName,
      existingPolicy,
      request,
    )
  }

  override fun cancelUniqueWork(uniqueWorkName: String) {
    WorkManager.getInstance(appContext).cancelUniqueWork(uniqueWorkName)
  }
}

internal object OutpostBackgroundRefreshRuntime {
  @Volatile
  private var cachedScheduler: OutpostBackgroundRefreshSchedulerCore? = null

  fun scheduler(context: Context): OutpostBackgroundRefreshSchedulerCore {
    return cachedScheduler ?: synchronized(this) {
      cachedScheduler ?: OutpostBackgroundRefreshSchedulerCore(
        backend = WorkManagerPeriodicBackend(context.applicationContext),
      ).also { cachedScheduler = it }
    }
  }
}

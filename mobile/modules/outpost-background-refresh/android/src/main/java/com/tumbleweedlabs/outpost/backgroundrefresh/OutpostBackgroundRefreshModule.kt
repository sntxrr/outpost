package com.tumbleweedlabs.outpost.backgroundrefresh

import expo.modules.interfaces.taskManager.TaskManagerInterface
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

private const val ON_TASKS_EXPIRED_EVENT = "onTasksExpired"
private const val BACKGROUND_REFRESH_STATUS_AVAILABLE = 2

private class TaskManagerUnavailableException :
  CodedException("ERR_TASK_MANAGER_UNAVAILABLE", "Expo TaskManager native module is unavailable.", null)

class OutpostBackgroundRefreshModule : Module() {
  private val taskManager: TaskManagerInterface
    get() = appContext.legacyModule<TaskManagerInterface>()
      ?: throw TaskManagerUnavailableException()

  private var expirationListener: ((String) -> Unit)? = null

  override fun definition() = ModuleDefinition {
    Name("OutpostBackgroundRefresh")

    Events(ON_TASKS_EXPIRED_EVENT)

    OnStartObserving(ON_TASKS_EXPIRED_EVENT) {
      val listener: (String) -> Unit = { trigger ->
        sendEvent(ON_TASKS_EXPIRED_EVENT, mapOf("trigger" to trigger))
      }
      expirationListener?.let { OutpostBackgroundRefreshEventBus.removeExpirationListener(it) }
      expirationListener = listener
      OutpostBackgroundRefreshEventBus.addExpirationListener(listener)
    }

    OnStopObserving(ON_TASKS_EXPIRED_EVENT) {
      expirationListener?.let { OutpostBackgroundRefreshEventBus.removeExpirationListener(it) }
      expirationListener = null
    }

    OnDestroy {
      expirationListener?.let { OutpostBackgroundRefreshEventBus.removeExpirationListener(it) }
      expirationListener = null
    }

    AsyncFunction("getStatusAsync") {
      return@AsyncFunction BACKGROUND_REFRESH_STATUS_AVAILABLE
    }

    AsyncFunction("registerTaskAsync") { taskName: String, options: Map<String, Any?> ->
      taskManager.registerTask(taskName, OutpostBackgroundRefreshConsumer::class.java, options)
    }

    AsyncFunction("unregisterTaskAsync") { taskName: String ->
      taskManager.unregisterTask(taskName, OutpostBackgroundRefreshConsumer::class.java)
    }
  }
}

package com.tumbleweedlabs.outpost.backgroundrefresh

import android.content.Context
import android.os.Bundle
import expo.modules.interfaces.taskManager.TaskConsumer
import expo.modules.interfaces.taskManager.TaskConsumerInterface
import expo.modules.interfaces.taskManager.TaskExecutionCallback
import expo.modules.interfaces.taskManager.TaskInterface
import expo.modules.interfaces.taskManager.TaskManagerUtilsInterface

/**
 * `expo-task-manager` consumer wiring `OutpostBackgroundRefreshWorker` into
 * Outpost's single headless JS runner without opening SQLite in Kotlin (ADR-0036).
 */
class OutpostBackgroundRefreshConsumer(
  context: Context?,
  taskManagerUtils: TaskManagerUtilsInterface?,
) : TaskConsumer(context, taskManagerUtils), TaskConsumerInterface {

  companion object {
    const val VERSION = 1
  }

  private var task: TaskInterface? = null

  override fun taskType(): String = OutpostBackgroundRefreshConstants.TASK_TYPE

  fun executeTask(data: Bundle, callback: TaskExecutionCallback) {
    val activeTask = task
    if (activeTask == null) {
      callback.onFinished(null)
      return
    }
    taskManagerUtils.executeTask(activeTask, data, callback)
  }

  override fun didRegister(task: TaskInterface) {
    this.task = task
    val ctx = context ?: return
    val intervalMinutes = extractIntervalMinutes(task.options)
    OutpostBackgroundRefreshRuntime.scheduler(ctx).onTaskRegistered(
      appScopeKey = task.appScopeKey,
      taskName = task.name,
      intervalMinutes = intervalMinutes,
    )
  }

  override fun setOptions(options: Map<String, Any>?) {
    super.setOptions(options)
    val activeTask = task ?: return
    val ctx = context ?: return
    OutpostBackgroundRefreshRuntime.scheduler(ctx).onTaskRegistered(
      appScopeKey = activeTask.appScopeKey,
      taskName = activeTask.name,
      intervalMinutes = extractIntervalMinutes(options),
    )
  }

  override fun didUnregister() {
    val previousTask = task
    task = null
    val ctx = context ?: return
    if (previousTask != null) {
      OutpostBackgroundRefreshRuntime.scheduler(ctx).onTaskUnregistered(
        appScopeKey = previousTask.appScopeKey,
        taskName = previousTask.name,
      )
    }
  }

  private fun extractIntervalMinutes(options: Map<String, Any?>?): Long? {
    return (options?.get("minimumInterval") as? Number)?.toLong()
  }
}

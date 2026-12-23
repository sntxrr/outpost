package com.tumbleweedlabs.outpost.documents

import android.content.Context
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.ExecutorService
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicInteger

/**
 * Expo native module bridge for Android's [OutpostDocumentsProvider] (#1245 / #1246).
 */
class OutpostDocumentsProviderModule : Module() {
  private val threadIndex = AtomicInteger(1)
  private val executor: ExecutorService = Executors.newFixedThreadPool(2) { runnable ->
    Thread(runnable, "outpost-docs-bridge-${threadIndex.getAndIncrement()}").apply {
      isDaemon = true
    }
  }

  private val context: Context
    get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()

  private fun service(): DocumentsProviderService =
    OutpostDocumentsProviderRuntime.get(context)

  override fun definition() = ModuleDefinition {
    Name("OutpostDocumentsProvider")

    OnDestroy {
      executor.shutdown()
    }

    AsyncFunction("setEnabled") { enabled: Boolean, promise: Promise ->
      executor.execute {
        try {
          promise.resolve(service().setEnabled(enabled))
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_SET_ENABLED_FAILED", t.message ?: "Failed to update DocumentsProvider enabled state", t)
        }
      }
    }

    AsyncFunction("isEnabled") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(service().isEnabled())
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_IS_ENABLED_FAILED", t.message ?: "Failed to read DocumentsProvider enabled state", t)
        }
      }
    }

    AsyncFunction("notifyRootsChanged") { promise: Promise ->
      executor.execute {
        try {
          service().notifyRootsChanged()
          promise.resolve(true)
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_NOTIFY_ROOTS_FAILED", t.message ?: "Failed to notify roots changed", t)
        }
      }
    }

    AsyncFunction("notifyDocumentsChanged") { parentDocumentId: String?, promise: Promise ->
      executor.execute {
        try {
          service().notifyDocumentsChanged(parentDocumentId)
          promise.resolve(true)
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_NOTIFY_DOCS_FAILED", t.message ?: "Failed to notify documents changed", t)
        }
      }
    }

    AsyncFunction("clearState") { promise: Promise ->
      executor.execute {
        try {
          service().clearState()
          promise.resolve(null)
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_CLEAR_STATE_FAILED", t.message ?: "Failed to clear DocumentsProvider state", t)
        }
      }
    }

    AsyncFunction("listHeldTrashShareHolds") { promise: Promise ->
      executor.execute {
        try {
          promise.resolve(service().listHeldTrashShareHolds().map { it.toMap() })
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_LIST_TRASH_HOLDS_FAILED", t.message ?: "Failed to list held Trash items", t)
        }
      }
    }

    AsyncFunction("confirmPendingTrashShareHold") { mutationId: String, promise: Promise ->
      executor.execute {
        try {
          promise.resolve(service().confirmPendingTrashShareHold(mutationId))
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_CONFIRM_TRASH_HOLD_FAILED", t.message ?: "Failed to confirm held Trash item", t)
        }
      }
    }

    AsyncFunction("cancelPendingTrashShareHold") { mutationId: String, promise: Promise ->
      executor.execute {
        try {
          promise.resolve(service().cancelPendingTrashShareHold(mutationId))
        } catch (t: Throwable) {
          promise.reject("DOCUMENTS_CANCEL_TRASH_HOLD_FAILED", t.message ?: "Failed to cancel held Trash item", t)
        }
      }
    }
  }
}

package com.tumbleweedlabs.outpost.documents

import android.content.Context
import com.tumbleweedlabs.outpost.authstore.OutpostAuthStoreProvider

/**
 * Process-wide singleton providing [DocumentsProviderService] to [OutpostDocumentsProvider],
 * [OutpostDocumentsUploadWorker], and [OutpostDocumentsProviderModule].
 *
 * Strictly self-contained (`ADR-0036`): works even when the Outpost React Native app has
 * never been started in this process.
 */
object OutpostDocumentsProviderRuntime {
  @Volatile
  private var instance: DocumentsProviderService? = null

  fun get(context: Context): DocumentsProviderService {
    instance?.let { return it }
    synchronized(this) {
      instance?.let { return it }
      val appContext = context.applicationContext
      val created = DocumentsProviderService(
        authStore = OutpostAuthStoreProvider.get(appContext),
        httpClient = HttpUrlConnectionDocumentsHttpClient(),
        stateStore = DocumentsProviderStateStore(DocumentsProviderStateStore.defaultRootDir(appContext)),
        changeNotifier = AndroidDocumentsChangeNotifier(appContext),
        writeScheduler = WorkManagerDocumentsWriteScheduler(appContext),
        tusUploader = OutpostTusDocumentsUploader(appContext),
        conflictHandoffStore = DocumentsConflictHandoffStore(DocumentsConflictHandoffStore.defaultRootDir(appContext))
      )
      instance = created
      return created
    }
  }
}

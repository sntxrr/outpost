package com.tumbleweedlabs.outpost.documents

import android.app.AuthenticationRequiredException
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.res.AssetFileDescriptor
import android.database.Cursor
import android.database.MatrixCursor
import android.graphics.Point
import android.os.Build
import android.os.Bundle
import android.os.CancellationSignal
import android.os.Handler
import android.os.HandlerThread
import android.os.ParcelFileDescriptor
import android.provider.DocumentsContract
import android.provider.DocumentsContract.Document
import android.provider.DocumentsContract.Root
import android.provider.DocumentsProvider
import java.io.FileNotFoundException
import java.io.FileOutputStream

/**
 * Pure-Kotlin Storage Access Framework `DocumentsProvider` exposing Outpost Drive
 * natively inside Android's Files app and system Open/Create document pickers
 * (`${applicationId}.documents`, zero storage permissions).
 */
class OutpostDocumentsProvider : DocumentsProvider() {
  private val closeHandler: Handler by lazy {
    val thread = HandlerThread("outpost-documents-pfd-close").apply {
      isDaemon = true
      start()
    }
    Handler(thread.looper)
  }

  private fun requireAppContext(): Context =
    context?.applicationContext ?: throw IllegalStateException("OutpostDocumentsProvider has no Context.")

  private fun authority(): String = "${requireAppContext().packageName}.documents"

  private fun service(): DocumentsProviderService =
    OutpostDocumentsProviderRuntime.get(requireAppContext())

  override fun onCreate(): Boolean = true

  override fun queryRoots(projection: Array<out String>?): Cursor {
    val ctx = requireAppContext()
    val result = service().queryRoots()
    val columns = projection ?: DEFAULT_ROOT_PROJECTION
    val cursor = MatrixCursor(columns)
    val iconRes = ctx.applicationInfo.icon

    for (root in result.roots) {
      val row = cursor.newRow()
      for (column in columns) {
        when (column) {
          Root.COLUMN_ROOT_ID -> row.add(root.rootId)
          Root.COLUMN_DOCUMENT_ID -> row.add(root.documentId)
          Root.COLUMN_TITLE -> row.add(root.title)
          Root.COLUMN_SUMMARY -> row.add(root.summary)
          Root.COLUMN_FLAGS -> row.add(root.flags)
          Root.COLUMN_MIME_TYPES -> row.add(root.mimeTypes)
          Root.COLUMN_ICON -> row.add(iconRes)
          else -> row.add(null)
        }
      }
    }

    cursor.setNotificationUri(ctx.contentResolver, DocumentsContract.buildRootsUri(authority()))
    return cursor
  }

  override fun queryDocument(documentId: String, projection: Array<out String>?): Cursor {
    return wrapProviderExceptions {
      val ctx = requireAppContext()
      val rowData = service().queryDocument(documentId)
      val columns = projection ?: DEFAULT_DOCUMENT_PROJECTION
      val cursor = MatrixCursor(columns)
      addDocumentRow(cursor, columns, rowData)
      cursor.setNotificationUri(
        ctx.contentResolver,
        DocumentsContract.buildDocumentUri(authority(), documentId)
      )
      cursor
    }
  }

  override fun queryChildDocuments(
    parentDocumentId: String,
    projection: Array<out String>?,
    sortOrder: String?
  ): Cursor {
    return wrapProviderExceptions {
      val ctx = requireAppContext()
      val result = service().queryChildDocuments(parentDocumentId)
      val columns = projection ?: DEFAULT_DOCUMENT_PROJECTION
      val cursor = MatrixCursor(columns)
      for (doc in result.documents) {
        addDocumentRow(cursor, columns, doc)
      }
      if (result.isLoading) {
        cursor.extras = Bundle().apply {
          putBoolean(DocumentsContract.EXTRA_LOADING, true)
        }
      }
      cursor.setNotificationUri(
        ctx.contentResolver,
        DocumentsContract.buildChildDocumentsUri(authority(), parentDocumentId)
      )
      cursor
    }
  }

  override fun openDocument(
    documentId: String,
    mode: String,
    signal: CancellationSignal?
  ): ParcelFileDescriptor {
    return wrapProviderExceptions {
      val svc = service()
      val isWrite = mode.contains('w')
      if (!isWrite) {
        val tempFile = svc.prepareReadFile(documentId)
        ParcelFileDescriptor.open(
          tempFile,
          ParcelFileDescriptor.MODE_READ_ONLY,
          closeHandler
        ) {
          tempFile.delete()
        }
      } else {
        val truncate = mode.contains('t') || mode == "w"
        val session = svc.prepareWriteSession(documentId, truncate = truncate)
        val accessMode = ParcelFileDescriptor.parseMode(mode)
        ParcelFileDescriptor.open(
          session.stagedFile,
          accessMode,
          closeHandler
        ) { closeError ->
          if (closeError == null) {
            svc.commitWriteSession(session)
          } else {
            svc.discardWriteSession(session)
          }
        }
      }
    }
  }

  override fun createDocument(
    parentDocumentId: String,
    mimeType: String,
    displayName: String
  ): String {
    return wrapProviderExceptions {
      service().createDocument(parentDocumentId, mimeType, displayName)
    }
  }

  override fun renameDocument(documentId: String, displayName: String): String {
    return wrapProviderExceptions {
      service().renameDocument(documentId, displayName).documentId
    }
  }

  override fun moveDocument(
    sourceDocumentId: String,
    sourceParentDocumentId: String,
    targetParentDocumentId: String
  ): String {
    return wrapProviderExceptions {
      service().moveDocument(
        sourceDocumentId = sourceDocumentId,
        sourceParentDocumentId = sourceParentDocumentId,
        targetParentDocumentId = targetParentDocumentId
      ).documentId
    }
  }

  override fun deleteDocument(documentId: String) {
    wrapProviderExceptions {
      service().deleteDocument(documentId)
    }
  }

  override fun removeDocument(documentId: String, parentDocumentId: String) {
    deleteDocument(documentId)
  }

  override fun openDocumentThumbnail(
    documentId: String,
    sizeHint: Point?,
    signal: CancellationSignal?
  ): AssetFileDescriptor {
    val svc = service()
    val bytes = svc.fetchThumbnail(documentId)
      ?: throw FileNotFoundException("Thumbnail unavailable for $documentId")
    val thumbFile = svc.stateStore.allocateDownloadTempFile("thumb-${System.nanoTime()}")
    FileOutputStream(thumbFile).use { out ->
      out.write(bytes)
      out.flush()
    }
    val pfd = ParcelFileDescriptor.open(
      thumbFile,
      ParcelFileDescriptor.MODE_READ_ONLY,
      closeHandler
    ) {
      thumbFile.delete()
    }
    return AssetFileDescriptor(pfd, 0, AssetFileDescriptor.UNKNOWN_LENGTH)
  }

  private fun addDocumentRow(
    cursor: MatrixCursor,
    columns: Array<out String>,
    doc: DocumentRow
  ) {
    val row = cursor.newRow()
    for (column in columns) {
      when (column) {
        Document.COLUMN_DOCUMENT_ID -> row.add(doc.documentId)
        Document.COLUMN_DISPLAY_NAME -> row.add(doc.displayName)
        Document.COLUMN_MIME_TYPE -> row.add(doc.mimeType)
        Document.COLUMN_SIZE -> row.add(doc.sizeBytes)
        Document.COLUMN_LAST_MODIFIED -> row.add(doc.lastModifiedMs)
        Document.COLUMN_FLAGS -> row.add(doc.flags)
        else -> row.add(null)
      }
    }
  }

  private inline fun <T> wrapProviderExceptions(block: () -> T): T {
    try {
      return block()
    } catch (e: DocumentsProviderException.AuthenticationRequired) {
      throw createAuthenticationRequiredThrowable(requireAppContext(), e)
    } catch (e: DocumentsProviderException.NotFound) {
      throw FileNotFoundException(e.message)
    } catch (e: DocumentsProviderException.ReadOnlyServer) {
      throw UnsupportedOperationException(e.message, e)
    } catch (e: DocumentsProviderException.OfflineMutationNotSupported) {
      throw IllegalStateException(e.message, e)
    } catch (e: DocumentsProviderException.ActiveShareLinksHold) {
      throw IllegalStateException(e.message, e)
    } catch (e: DocumentsProviderException.InvalidName) {
      throw IllegalArgumentException(e.message, e)
    } catch (e: DocumentsProviderException.FilenameCollision) {
      throw IllegalStateException(e.message, e)
    } catch (e: DocumentsProviderException.InvalidOperation) {
      throw UnsupportedOperationException(e.message, e)
    } catch (e: DocumentsProviderException) {
      throw IllegalStateException(e.message, e)
    }
  }

  companion object {
    val DEFAULT_ROOT_PROJECTION = arrayOf(
      Root.COLUMN_ROOT_ID,
      Root.COLUMN_DOCUMENT_ID,
      Root.COLUMN_TITLE,
      Root.COLUMN_SUMMARY,
      Root.COLUMN_FLAGS,
      Root.COLUMN_MIME_TYPES,
      Root.COLUMN_ICON
    )

    val DEFAULT_DOCUMENT_PROJECTION = arrayOf(
      Document.COLUMN_DOCUMENT_ID,
      Document.COLUMN_DISPLAY_NAME,
      Document.COLUMN_MIME_TYPE,
      Document.COLUMN_SIZE,
      Document.COLUMN_LAST_MODIFIED,
      Document.COLUMN_FLAGS
    )

    /**
     * Builds Android's `AuthenticationRequiredException` (API 26+) carrying a sign-in
     * `PendingIntent` targeting Outpost's launcher activity so stale persisted SAF
     * `content://` URIs prompt the user cleanly to sign back into Outpost.
     */
    fun createAuthenticationRequiredThrowable(
      context: Context,
      cause: Throwable
    ): RuntimeException {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        val launchIntent = context.packageManager.getLaunchIntentForPackage(context.packageName)
          ?: Intent(Intent.ACTION_MAIN).apply {
            setPackage(context.packageName)
            addCategory(Intent.CATEGORY_LAUNCHER)
          }
        launchIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val pendingIntent = PendingIntent.getActivity(context, 0, launchIntent, flags)
        return AuthenticationRequiredException(cause, pendingIntent)
      }
      return SecurityException(cause.message ?: "Authentication required.", cause)
    }
  }
}

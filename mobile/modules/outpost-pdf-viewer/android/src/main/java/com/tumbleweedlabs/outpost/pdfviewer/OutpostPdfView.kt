package com.tumbleweedlabs.outpost.pdfviewer

import android.content.Context
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.view.ViewGroup
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView
import java.io.File
import java.io.FileNotFoundException

/** Expo host view for [PdfPageView]: opens local `file://` / `content://` PDFs (works fully offline). */
class OutpostPdfView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onLoad by EventDispatcher()
  private val onPageChange by EventDispatcher()
  private val onError by EventDispatcher()

  private var uri: String? = null
  private var requestedPage = 0

  private val pageView = PdfPageView(context) { page, pageCount ->
    onPageChange(mapOf("page" to page, "pageCount" to pageCount))
  }

  init {
    addView(pageView, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
  }

  fun setUri(next: String?) {
    if (next == uri) return
    uri = next
    if (next == null) {
      pageView.close()
      return
    }
    val parsed = Uri.parse(next)
    val opener: () -> ParcelFileDescriptor = when (parsed.scheme) {
      "file" -> {
        { ParcelFileDescriptor.open(File(parsed.path ?: throw FileNotFoundException(next)), ParcelFileDescriptor.MODE_READ_ONLY) }
      }
      "content" -> {
        { context.contentResolver.openFileDescriptor(parsed, "r") ?: throw FileNotFoundException(next) }
      }
      else -> {
        pageView.close()
        onError(mapOf("code" to "unsupported_uri", "message" to "Only PDFs saved on this device can be shown."))
        return
      }
    }
    pageView.open(
      opener,
      requestedPage,
      onOpened = { pageCount -> onLoad(mapOf("pageCount" to pageCount)) },
      onFailed = { code, message -> onError(mapOf("code" to code, "message" to message)) }
    )
  }

  fun setRequestedPage(page: Int) {
    requestedPage = page
    if (pageView.pageCount > 0) pageView.showPage(page)
  }

  /** Called once React unmounts the view; detaching alone (e.g. inside a list) keeps it open. */
  fun destroy() {
    pageView.destroy()
  }
}

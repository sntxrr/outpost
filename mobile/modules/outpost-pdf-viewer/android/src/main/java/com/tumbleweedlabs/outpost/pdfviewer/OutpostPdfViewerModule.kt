package com.tumbleweedlabs.outpost.pdfviewer

import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

class OutpostPdfViewerModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("OutpostPdfViewer")

    View(OutpostPdfView::class) {
      Events("onLoad", "onPageChange", "onError")

      Prop("uri") { view: OutpostPdfView, uri: String? ->
        view.setUri(uri)
      }

      Prop("page") { view: OutpostPdfView, page: Int ->
        view.setRequestedPage(page)
      }

      OnViewDestroys { view: OutpostPdfView ->
        view.destroy()
      }
    }
  }
}

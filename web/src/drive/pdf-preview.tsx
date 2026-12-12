/// <reference types="vite/client" />

import { useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask } from 'pdfjs-dist';
import './preview.css';

declare const __PDF_RESOURCE_BASE__: string;

const maxCanvasPixels = 4_000_000;
const maxCanvasSide = 4_096;

export function PDFPreview({ href, etag, fallback }: { href: string; etag: string; fallback: ReactNode }) {
  const [document, setDocument] = useState<PDFDocumentProxy>();
  const [error, setError] = useState(false);
  const [page, setPage] = useState(1);

  useEffect(() => {
    let cancelled = false;
    let loading: PDFDocumentLoadingTask | undefined;

    async function open() {
      const [pdfjs, worker] = await Promise.all([
        import('pdfjs-dist'),
        import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
      ]);
      if (cancelled) return;
      pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
      const base = new URL(__PDF_RESOURCE_BASE__, window.location.origin);
      loading = pdfjs.getDocument({
        url: href,
        httpHeaders: { 'If-Match': etag },
        disableStream: true,
        disableAutoFetch: true,
        cMapUrl: new URL('cmaps/', base).href,
        standardFontDataUrl: new URL('standard_fonts/', base).href,
        iccUrl: new URL('iccs/', base).href,
        wasmUrl: new URL('wasm/', base).href,
        useSystemFonts: true,
        enableXfa: false,
        // pdfjs-dist v6 removed eval()/isEvalSupported and compiles PostScript
        // functions via WebAssembly (covered by 'wasm-unsafe-eval' in CSP).
        maxImageSize: 24_000_000,
        canvasMaxAreaInBytes: 32 << 20,
      });
      const result = await loading.promise;
      if (!cancelled) setDocument(result);
    }

    void open().catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {
      cancelled = true;
      void loading?.destroy().catch(() => {});
    };
  }, [href, etag]);

  if (error) return fallback;
  if (!document) return <p className="drive-lightbox-status" role="status">Loading PDF…</p>;

  return (
    <div className="drive-pdf-preview">
      <div className="drive-pdf-controls" role="group" aria-label="PDF pages">
        <button type="button" className="secondary-button" aria-disabled={page <= 1}
          onClick={() => setPage((current) => Math.max(1, current - 1))}>Previous page</button>
        <span aria-live="polite">Page {page} of {document.numPages}</span>
        <button type="button" className="secondary-button" aria-disabled={page >= document.numPages}
          onClick={() => setPage((current) => Math.min(document.numPages, current + 1))}>Next page</button>
      </div>
      <PDFPage key={page} document={document} number={page} fallback={fallback} />
    </div>
  );
}

function PDFPage({ document, number, fallback }: {
  document: PDFDocumentProxy;
  number: number;
  fallback: ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');

  useEffect(() => {
    let cancelled = false;
    let render: RenderTask | undefined;

    async function draw() {
      const page = await document.getPage(number);
      const canvas = canvasRef.current;
      if (cancelled || !canvas) return;
      const unit = page.getViewport({ scale: 1 });
      if (!(unit.width > 0 && unit.height > 0 && Number.isFinite(unit.width * unit.height))) {
        throw new Error('Invalid PDF page dimensions');
      }
      const scale = Math.min(
        2 * window.devicePixelRatio,
        maxCanvasSide / Math.max(unit.width, unit.height),
        Math.sqrt(maxCanvasPixels / (unit.width * unit.height)),
      );
      const viewport = page.getViewport({ scale });
      canvas.width = Math.max(1, Math.floor(viewport.width));
      canvas.height = Math.max(1, Math.floor(viewport.height));
      canvas.style.inlineSize = `${unit.width * (4 / 3)}px`;
      // Render the page in a canvas without an interactive annotation or
      // scripting layer. Outpost never executes actions from a PDF.
      render = page.render({ canvas, viewport, annotationMode: 0 });
      await render.promise;
      if (!cancelled) setState('ready');
    }

    void draw().catch(() => {
      if (!cancelled) setState('error');
    });
    return () => {
      cancelled = true;
      render?.cancel();
    };
  }, [document, number]);

  return (
    <div className="drive-pdf-page">
      {state === 'loading' && <p className="drive-lightbox-status" role="status">Rendering page…</p>}
      {state === 'error' && fallback}
      <canvas ref={canvasRef} hidden={state !== 'ready'} role="img" aria-label={`PDF page ${number}`} />
    </div>
  );
}

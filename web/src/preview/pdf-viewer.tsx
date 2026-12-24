/// <reference types="vite/client" />

import { ChevronDown, ChevronUp, Search, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { PDFDocumentLoadingTask, PDFDocumentProxy, RenderTask, TextLayer } from 'pdfjs-dist';
import type { TextContent } from 'pdfjs-dist/types/src/display/api';
import {
  buildPageTextIndex,
  computeCurrentScrollPage,
  computeSpanHighlightSegments,
  searchPdfPages,
  stepMatchIndex,
  type PageTextIndex,
  type PdfSearchMatch,
} from './pdf-search';
import { computePdfFitScale, type ZoomState } from './zoom';
import './file-previewer.css';

declare const __PDF_RESOURCE_BASE__: string;

type PdfjsModule = typeof import('pdfjs-dist');

// Allow crisp high-zoom rendering up to ~12 MP while staying well within
// Chromium's 32 MiB canvasMaxAreaInBytes cap and 4096px side limit.
const MAX_CANVAS_PIXELS = 12_000_000;
const MAX_CANVAS_SIDE = 4_096;
const PAGE_GAP_PX = 16;
const ZOOM_REDRAW_DEBOUNCE_MS = 120;

interface PageDimension {
  width: number;
  height: number;
}

interface CachedPageText {
  textContent: TextContent;
  index: PageTextIndex;
}

export interface ZoomAnchor {
  clientX: number;
  clientY: number;
}

export interface PDFViewerProps {
  href: string;
  etag: string;
  zoom: ZoomState;
  zoomAnchor?: ZoomAnchor | null;
  findOpen: boolean;
  findFocusToken: number;
  onCloseFind: () => void;
  onPageStateChange: (state: { currentPage: number; numPages: number } | null) => void;
  fallback: ReactNode;
}

export function PDFViewer({
  href,
  etag,
  zoom,
  zoomAnchor,
  findOpen,
  findFocusToken,
  onCloseFind,
  onPageStateChange,
  fallback,
}: PDFViewerProps) {
  const [pdfjsMod, setPdfjsMod] = useState<PdfjsModule>();
  const [doc, setDoc] = useState<PDFDocumentProxy>();
  const [defaultDim, setDefaultDim] = useState<PageDimension>();
  const [pageDims, setPageDims] = useState<Record<number, PageDimension>>({});
  const [error, setError] = useState(false);

  const scrollerRef = useRef<HTMLDivElement>(null);
  const pageNodesRef = useRef<Map<number, HTMLDivElement>>(new Map());
  const textCacheRef = useRef<Map<number, Promise<CachedPageText>>>(new Map());

  const [containerWidth, setContainerWidth] = useState(960);
  const [visiblePages, setVisiblePages] = useState<Set<number>>(() => new Set([1, 2]));
  const [currentPage, setCurrentPage] = useState(1);

  // All-page PDF search state.
  const [searchQuery, setSearchQuery] = useState('');
  const [searching, setSearching] = useState(false);
  const [matches, setMatches] = useState<PdfSearchMatch[]>([]);
  const [activeMatchIndex, setActiveMatchIndex] = useState(-1);
  const [scrollMatchNonce, setScrollMatchNonce] = useState(0);
  const lastScrolledNonceRef = useRef(0);
  const findInputRef = useRef<HTMLInputElement>(null);

  // Strictly lazy-load pdfjs-dist and open the PDF over HTTP Range streaming.
  useEffect(() => {
    let cancelled = false;
    let loading: PDFDocumentLoadingTask | undefined;
    textCacheRef.current.clear();
    setDoc(undefined);
    setDefaultDim(undefined);
    setPageDims({});
    setError(false);
    setCurrentPage(1);
    setMatches([]);
    setActiveMatchIndex(-1);
    setScrollMatchNonce(0);
    lastScrolledNonceRef.current = 0;
    setVisiblePages(new Set([1, 2]));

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
        // pdfjs-dist v6 compiles PostScript functions via WebAssembly
        // (covered by 'wasm-unsafe-eval' in CSP) with zero JS eval().
        maxImageSize: 24_000_000,
        canvasMaxAreaInBytes: 32 << 20,
      });
      const result = await loading.promise;
      if (cancelled) return;
      const firstPage = await result.getPage(1);
      if (cancelled) return;
      const unit = firstPage.getViewport({ scale: 1 });
      if (!(unit.width > 0 && unit.height > 0 && Number.isFinite(unit.width * unit.height))) {
        throw new Error('Invalid PDF page dimensions');
      }
      setPdfjsMod(pdfjs);
      setDefaultDim({ width: unit.width, height: unit.height });
      setPageDims({ 1: { width: unit.width, height: unit.height } });
      setDoc(result);
    }

    void open().catch(() => {
      if (!cancelled) setError(true);
    });
    return () => {
      cancelled = true;
      onPageStateChange(null);
      void loading?.destroy().catch(() => {});
    };
  }, [href, etag, onPageStateChange]);

  // Report passive `Page X of N` to the top bar.
  useEffect(() => {
    if (!doc) {
      onPageStateChange(null);
      return;
    }
    onPageStateChange({ currentPage, numPages: doc.numPages });
  }, [doc, currentPage, onPageStateChange]);

  // Track scroller width for responsive Fit zoom.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller) return;
    const updateWidth = () => {
      const style = getComputedStyle(scroller);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const available = scroller.clientWidth - padX;
      if (available > 0) setContainerWidth(available);
    };
    updateWidth();
    const observer = new ResizeObserver(updateWidth);
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [doc]);

  // Fit uses the widest known page so wider later pages do not overflow horizontally.
  const fitPageWidthPt = useMemo(() => {
    if (!defaultDim) return 0;
    let maxW = defaultDim.width;
    for (const dim of Object.values(pageDims)) {
      if (dim.width > maxW) maxW = dim.width;
    }
    return maxW;
  }, [defaultDim, pageDims]);

  const baseFitScale = useMemo(() => {
    if (!(fitPageWidthPt > 0)) return 1;
    return computePdfFitScale(fitPageWidthPt, containerWidth);
  }, [fitPageWidthPt, containerWidth]);

  const effectiveScale = zoom.mode === 'fit' ? baseFitScale : baseFitScale * zoom.scale;

  // Debounce canvas redraws during rapid zoom gestures while CSS scales existing canvases immediately.
  const [settledScale, setSettledScale] = useState(effectiveScale);
  const hasMountedScaleRef = useRef(false);
  useEffect(() => {
    if (!hasMountedScaleRef.current) {
      hasMountedScaleRef.current = true;
      setSettledScale(effectiveScale);
      return;
    }
    const timer = window.setTimeout(() => {
      setSettledScale(effectiveScale);
    }, ZOOM_REDRAW_DEBOUNCE_MS);
    return () => window.clearTimeout(timer);
  }, [effectiveScale]);

  // Reset initial settled scale immediately when switching documents so first paint has zero debounce.
  useEffect(() => {
    hasMountedScaleRef.current = false;
    setSettledScale(effectiveScale);
  }, [doc]);

  // Update passive `Page X of N` smoothly while scrolling.
  const updateCurrentPageFromScroll = useCallback(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !doc) return;
    const scrollerRect = scroller.getBoundingClientRect();
    const metrics: Array<{ pageNumber: number; top: number; height: number }> = [];
    for (let pageNumber = 1; pageNumber <= doc.numPages; pageNumber += 1) {
      const node = pageNodesRef.current.get(pageNumber);
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      metrics.push({
        pageNumber,
        top: rect.top - scrollerRect.top + scroller.scrollTop,
        height: rect.height,
      });
    }
    const next = computeCurrentScrollPage(metrics, scroller.scrollTop, scroller.clientHeight);
    setCurrentPage((prev) => (prev === next ? prev : next));
  }, [doc]);

  // Preserve the exact reading position across zoom changes, anchored at the
  // cursor for wheel zoom and at the viewport center for buttons/keyboard.
  const prevScaleRef = useRef<number | null>(null);
  const pageDimsRef = useRef(pageDims);
  pageDimsRef.current = pageDims;
  const defaultDimRef = useRef(defaultDim);
  defaultDimRef.current = defaultDim;
  const zoomAnchorRef = useRef(zoomAnchor);
  zoomAnchorRef.current = zoomAnchor;

  useEffect(() => {
    prevScaleRef.current = null;
  }, [doc]);

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    const prevScale = prevScaleRef.current;
    prevScaleRef.current = effectiveScale;

    if (!scroller || !doc || !defaultDimRef.current || prevScale === null) return;
    if (Math.abs(effectiveScale - prevScale) < 0.0001) return;

    const scrollerRect = scroller.getBoundingClientRect();
    const style = getComputedStyle(scroller);
    const padTop = parseFloat(style.paddingTop) || 0;

    const anchor = zoomAnchorRef.current;
    const anchorY =
      anchor &&
      anchor.clientY >= scrollerRect.top &&
      anchor.clientY <= scrollerRect.bottom
        ? anchor.clientY - scrollerRect.top
        : scroller.clientHeight / 2;
    const anchorX =
      anchor &&
      anchor.clientX >= scrollerRect.left &&
      anchor.clientX <= scrollerRect.right
        ? anchor.clientX - scrollerRect.left
        : scroller.clientWidth / 2;

    const oldDocY = scroller.scrollTop + anchorY;
    let oldCursor = padTop;
    let newCursor = padTop;
    let newDocY = oldDocY * (effectiveScale / prevScale);

    const dims = pageDimsRef.current;
    const fallbackDim = defaultDimRef.current;
    for (let p = 1; p <= doc.numPages; p += 1) {
      const dim = dims[p] ?? fallbackDim;
      const oldH = Math.max(1, Math.floor(dim.height * prevScale));
      const newH = Math.max(1, Math.floor(dim.height * effectiveScale));
      const oldEnd = oldCursor + oldH;

      if (oldDocY <= oldEnd || p === doc.numPages) {
        const offsetInPage = oldDocY - oldCursor;
        const frac = offsetInPage / oldH;
        newDocY = newCursor + frac * newH;
        break;
      }
      if (oldDocY < oldEnd + PAGE_GAP_PX) {
        newDocY = newCursor + newH + (oldDocY - oldEnd);
        break;
      }
      oldCursor = oldEnd + PAGE_GAP_PX;
      newCursor += newH + PAGE_GAP_PX;
    }

    const ratio = effectiveScale / prevScale;
    scroller.scrollTop = Math.max(0, newDocY - anchorY);
    scroller.scrollLeft = Math.max(0, (scroller.scrollLeft + anchorX) * ratio - anchorX);
    updateCurrentPageFromScroll();
  }, [effectiveScale, doc, updateCurrentPageFromScroll]);

  // Cached per-page text extraction shared by both TextLayer and all-page search.
  const getPageText = useCallback(
    (pageNumber: number): Promise<CachedPageText> => {
      if (!doc) return Promise.reject(new Error('Document not loaded'));
      const existing = textCacheRef.current.get(pageNumber);
      if (existing) return existing;
      const promise = doc.getPage(pageNumber).then(async (page) => {
        const textContent = await page.getTextContent();
        const index = buildPageTextIndex(pageNumber, textContent.items);
        return { textContent, index };
      });
      textCacheRef.current.set(pageNumber, promise);
      promise.catch(() => {
        if (textCacheRef.current.get(pageNumber) === promise) {
          textCacheRef.current.delete(pageNumber);
        }
      });
      return promise;
    },
    [doc],
  );

  // Observe pages lazily inside the vertical scroll container.
  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !doc) return;

    const observer = new IntersectionObserver(
      (entries) => {
        setVisiblePages((prev) => {
          let changed = false;
          const next = new Set(prev);
          for (const entry of entries) {
            const pageAttr = (entry.target as HTMLElement).dataset.pageNumber;
            const pageNum = pageAttr ? Number(pageAttr) : NaN;
            if (!Number.isInteger(pageNum)) continue;
            if (entry.isIntersecting) {
              if (!next.has(pageNum)) {
                next.add(pageNum);
                changed = true;
              }
            } else if (doc.numPages > 12) {
              if (next.delete(pageNum)) {
                changed = true;
              }
            }
          }
          return changed ? next : prev;
        });
      },
      {
        root: scroller,
        rootMargin: '500px 0px',
      },
    );

    for (const node of pageNodesRef.current.values()) {
      observer.observe(node);
    }
    return () => observer.disconnect();
  }, [doc]);

  useEffect(() => {
    const scroller = scrollerRef.current;
    if (!scroller || !doc) return;
    let rafId = 0;
    const onScroll = () => {
      if (rafId) return;
      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        updateCurrentPageFromScroll();
      });
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    updateCurrentPageFromScroll();
    return () => {
      scroller.removeEventListener('scroll', onScroll);
      if (rafId) window.cancelAnimationFrame(rafId);
    };
  }, [doc, effectiveScale, updateCurrentPageFromScroll]);

  // Focus & select the Find input whenever Find opens, Ctrl/Cmd+F repeats, or doc finishes loading.
  useEffect(() => {
    if (!findOpen || !doc) return;
    const input = findInputRef.current;
    if (input) {
      input.focus();
      input.select();
    }
  }, [findOpen, findFocusToken, doc]);

  // Clear highlights when Find closes and restore focus to the PDF scroller so keyboard nav keeps working.
  const prevFindOpenRef = useRef(findOpen);
  useEffect(() => {
    const wasOpen = prevFindOpenRef.current;
    prevFindOpenRef.current = findOpen;
    if (!findOpen) {
      setMatches([]);
      setActiveMatchIndex(-1);
      setSearching(false);
      if (wasOpen) {
        scrollerRef.current?.focus({ preventScroll: true });
      }
    }
  }, [findOpen]);

  // All-page PDF.js text search across every page (not limited to mounted canvases).
  useEffect(() => {
    if (!doc || !findOpen) return;
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setMatches([]);
      setActiveMatchIndex(-1);
      setSearching(false);
      return;
    }

    let cancelled = false;
    setMatches([]);
    setActiveMatchIndex(-1);
    setSearching(true);

    async function runSearch() {
      const allIndexes: PageTextIndex[] = [];
      for (let pageNumber = 1; pageNumber <= doc!.numPages; pageNumber += 1) {
        if (cancelled) return;
        try {
          const { index } = await getPageText(pageNumber);
          allIndexes.push(index);
        } catch {
          // Skip an unreadable page rather than aborting search across the rest of the PDF.
        }
      }
      if (cancelled) return;
      const found = searchPdfPages(allIndexes, trimmed);
      setMatches(found);
      setActiveMatchIndex(found.length > 0 ? 0 : -1);
      if (found.length > 0) {
        setScrollMatchNonce((n) => n + 1);
      }
      setSearching(false);
    }

    void runSearch();
    return () => {
      cancelled = true;
    };
  }, [doc, findOpen, searchQuery, getPageText]);

  const activeMatch = activeMatchIndex >= 0 ? matches[activeMatchIndex] : undefined;

  // Scroll target page (and active <mark> when rendered) ONLY when scrollMatchNonce advances.
  useEffect(() => {
    if (!activeMatch || scrollMatchNonce === 0 || scrollMatchNonce === lastScrolledNonceRef.current) {
      return;
    }
    lastScrolledNonceRef.current = scrollMatchNonce;
    const pageNode = pageNodesRef.current.get(activeMatch.pageNumber);
    if (!pageNode) return;
    const mark = pageNode.querySelector<HTMLElement>('mark.preview-pdf-match[data-active="true"]');
    if (mark) {
      mark.scrollIntoView({ block: 'center', inline: 'nearest' });
    } else {
      pageNode.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
    setCurrentPage(activeMatch.pageNumber);
  }, [activeMatch, scrollMatchNonce]);

  const stepMatch = useCallback(
    (delta: 1 | -1) => {
      if (searching || matches.length === 0) return;
      const next = stepMatchIndex(activeMatchIndex, delta, matches.length);
      if (next >= 0) {
        setActiveMatchIndex(next);
        setScrollMatchNonce((n) => n + 1);
      }
    },
    [searching, matches.length, activeMatchIndex],
  );

  const matchesByPage = useMemo(() => {
    const map = new Map<number, PdfSearchMatch[]>();
    for (const match of matches) {
      let list = map.get(match.pageNumber);
      if (!list) {
        list = [];
        map.set(match.pageNumber, list);
      }
      list.push(match);
    }
    return map;
  }, [matches]);

  const registerPageNode = useCallback((pageNumber: number, node: HTMLDivElement | null) => {
    if (node) pageNodesRef.current.set(pageNumber, node);
    else pageNodesRef.current.delete(pageNumber);
  }, []);

  const recordPageDim = useCallback((pageNumber: number, dim: PageDimension) => {
    setPageDims((prev) => {
      const current = prev[pageNumber];
      if (current && current.width === dim.width && current.height === dim.height) return prev;
      return { ...prev, [pageNumber]: dim };
    });
  }, []);

  if (error) return fallback;
  if (!doc || !defaultDim || !pdfjsMod) {
    return <p className="drive-lightbox-status" role="status">Loading PDF…</p>;
  }

  const pageNumbers = Array.from({ length: doc.numPages }, (_, index) => index + 1);
  const queryActive = searchQuery.trim().length > 0;
  const matchCountLabel = !queryActive
    ? ''
    : searching
      ? 'Searching…'
      : matches.length === 0
        ? 'No matches'
        : `${activeMatchIndex + 1} of ${matches.length}`;
  const canStepMatch = !searching && matches.length > 0;

  return (
    <div className="preview-pdf-root">
      {findOpen && (
        <div
          className="preview-pdf-find"
          role="search"
          aria-label="Find in PDF"
          data-testid="preview-pdf-find-bar"
        >
          <Search size={14} className="preview-pdf-find-icon" aria-hidden="true" />
          <input
            ref={findInputRef}
            type="search"
            className="preview-pdf-find-input"
            aria-label="Find in PDF"
            placeholder="Find in PDF…"
            value={searchQuery}
            onChange={(event) => setSearchQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Enter') {
                event.preventDefault();
                if (canStepMatch) stepMatch(event.shiftKey ? -1 : 1);
              } else if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                onCloseFind();
              }
            }}
          />
          <span
            className="preview-pdf-find-count"
            data-testid="preview-pdf-find-count"
            aria-live="polite"
          >
            {matchCountLabel}
          </span>
          <button
            type="button"
            className="icon-button preview-pdf-find-btn"
            aria-label="Previous match"
            aria-disabled={!canStepMatch}
            onClick={() => stepMatch(-1)}
          >
            <ChevronUp size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button preview-pdf-find-btn"
            aria-label="Next match"
            aria-disabled={!canStepMatch}
            onClick={() => stepMatch(1)}
          >
            <ChevronDown size={15} aria-hidden="true" />
          </button>
          <button
            type="button"
            className="icon-button preview-pdf-find-btn"
            aria-label="Close find"
            onClick={onCloseFind}
          >
            <X size={15} aria-hidden="true" />
          </button>
        </div>
      )}

      <div
        ref={scrollerRef}
        className="preview-pdf-scroller"
        data-testid="preview-pdf-scroller"
        role="region"
        aria-label="PDF pages"
        tabIndex={0}
      >
        <div className="preview-pdf-pages" style={{ gap: `${PAGE_GAP_PX}px` }}>
          {pageNumbers.map((pageNumber) => {
            const dim = pageDims[pageNumber] ?? defaultDim;
            const displayWidth = Math.max(1, Math.floor(dim.width * effectiveScale));
            const displayHeight = Math.max(1, Math.floor(dim.height * effectiveScale));
            const shouldRender =
              visiblePages.has(pageNumber) || activeMatch?.pageNumber === pageNumber;
            const pageMatches = matchesByPage.get(pageNumber) ?? EMPTY_MATCHES;
            const activeMatchIndexOnPage =
              activeMatch?.pageNumber === pageNumber ? activeMatch.matchIndexOnPage : -1;

            return (
              <div
                key={pageNumber}
                ref={(node) => registerPageNode(pageNumber, node)}
                className="preview-pdf-page-slot"
                data-page-number={pageNumber}
                style={{
                  inlineSize: `${displayWidth}px`,
                  blockSize: `${displayHeight}px`,
                  ['--total-scale-factor' as string]: String(effectiveScale),
                  ['--scale-round-x' as string]: '1px',
                  ['--scale-round-y' as string]: '1px',
                }}
              >
                {shouldRender ? (
                  <PDFPageCanvas
                    pdfjs={pdfjsMod}
                    document={doc}
                    pageNumber={pageNumber}
                    renderScale={settledScale}
                    getPageText={getPageText}
                    onDimensions={recordPageDim}
                    pageMatches={pageMatches}
                    activeMatchIndexOnPage={activeMatchIndexOnPage}
                    scrollMatchNonce={activeMatch?.pageNumber === pageNumber ? scrollMatchNonce : 0}
                    fallback={fallback}
                  />
                ) : (
                  <div className="preview-pdf-placeholder" aria-label={`PDF page ${pageNumber} loading`} />
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

const EMPTY_MATCHES: readonly PdfSearchMatch[] = [];

function PDFPageCanvas({
  pdfjs,
  document: doc,
  pageNumber,
  renderScale,
  getPageText,
  onDimensions,
  pageMatches,
  activeMatchIndexOnPage,
  scrollMatchNonce,
  fallback,
}: {
  pdfjs: PdfjsModule;
  document: PDFDocumentProxy;
  pageNumber: number;
  renderScale: number;
  getPageText: (pageNumber: number) => Promise<CachedPageText>;
  onDimensions: (pageNumber: number, dim: PageDimension) => void;
  pageMatches: readonly PdfSearchMatch[];
  activeMatchIndexOnPage: number;
  scrollMatchNonce: number;
  fallback: ReactNode;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const textLayerRef = useRef<HTMLDivElement>(null);
  const renderedTextRef = useRef<{
    divs: HTMLElement[];
    originals: string[];
    index: PageTextIndex;
  } | null>(null);
  const lastScrolledNonceRef = useRef(0);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [textLayerVersion, setTextLayerVersion] = useState(0);

  useEffect(() => {
    let cancelled = false;
    let renderTask: RenderTask | undefined;
    let textLayer: TextLayer | undefined;

    async function draw() {
      const page = await doc.getPage(pageNumber);
      const canvas = canvasRef.current;
      const textContainer = textLayerRef.current;
      if (cancelled || !canvas || !textContainer) return;

      const unit = page.getViewport({ scale: 1 });
      if (!(unit.width > 0 && unit.height > 0 && Number.isFinite(unit.width * unit.height))) {
        throw new Error('Invalid PDF page dimensions');
      }
      onDimensions(pageNumber, { width: unit.width, height: unit.height });

      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const pixelScale = Math.min(
        renderScale * dpr,
        MAX_CANVAS_SIDE / Math.max(unit.width, unit.height),
        Math.sqrt(MAX_CANVAS_PIXELS / (unit.width * unit.height)),
      );
      const renderViewport = page.getViewport({ scale: pixelScale });
      const targetWidth = Math.max(1, Math.floor(renderViewport.width));
      const targetHeight = Math.max(1, Math.floor(renderViewport.height));

      // Render into an offscreen buffer first so zooming never flashes a blank page.
      const buffer = window.document.createElement('canvas');
      buffer.width = targetWidth;
      buffer.height = targetHeight;

      // Render the page canvas without interactive annotations or PDF scripting.
      renderTask = page.render({ canvas: buffer, viewport: renderViewport, annotationMode: 0 });
      await renderTask.promise;
      if (cancelled) return;

      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext('2d');
      ctx?.drawImage(buffer, 0, 0);
      setState('ready');

      // Render PDF.js v6 TextLayer independently so a text-layer failure never discards the rendered canvas.
      try {
        const { textContent, index } = await getPageText(pageNumber);
        if (cancelled) return;
        textContainer.replaceChildren();
        const cssViewport = page.getViewport({ scale: renderScale });
        textLayer = new pdfjs.TextLayer({
          textContentSource: textContent,
          container: textContainer,
          viewport: cssViewport,
        });
        await textLayer.render();
        if (cancelled) return;

        renderedTextRef.current = {
          divs: textLayer.textDivs,
          originals: textLayer.textDivs.map((div) => div.textContent ?? ''),
          index,
        };
        setTextLayerVersion((v) => v + 1);
      } catch {
        if (!cancelled) {
          renderedTextRef.current = null;
          textContainer.replaceChildren();
        }
      }
    }

    void draw().catch((err: unknown) => {
      if (cancelled) return;
      if (err instanceof Error && err.name === 'RenderingCancelledException') return;
      setState('error');
    });

    return () => {
      cancelled = true;
      renderTask?.cancel();
      textLayer?.cancel();
    };
  }, [pdfjs, doc, pageNumber, renderScale, getPageText, onDimensions]);

  // Apply or clear <mark> search highlights inside TextLayer spans.
  // Only scroll to the active match when scrollMatchNonce has advanced (never on zoom re-renders).
  useEffect(() => {
    const rendered = renderedTextRef.current;
    if (!rendered) return;
    const { divs, originals, index } = rendered;

    let activeMark: HTMLElement | null = null;
    for (let i = 0; i < divs.length; i += 1) {
      const div = divs[i]!;
      const original = originals[i] ?? '';
      const spanRange = index.spans[i];
      if (!spanRange || pageMatches.length === 0) {
        if (div.childElementCount > 0 || div.textContent !== original) {
          div.textContent = original;
        }
        continue;
      }

      const segments = computeSpanHighlightSegments(
        original,
        spanRange.start,
        spanRange.end,
        pageMatches,
        activeMatchIndexOnPage,
      );
      if (!segments) {
        if (div.childElementCount > 0 || div.textContent !== original) {
          div.textContent = original;
        }
        continue;
      }

      const frag = window.document.createDocumentFragment();
      for (const seg of segments) {
        if (!seg.matched) {
          frag.append(window.document.createTextNode(seg.text));
        } else {
          const mark = window.document.createElement('mark');
          mark.className = 'preview-pdf-match';
          if (seg.active) {
            mark.dataset.active = 'true';
            if (!activeMark) activeMark = mark;
          }
          mark.textContent = seg.text;
          frag.append(mark);
        }
      }
      div.replaceChildren(frag);
    }

    if (activeMark && scrollMatchNonce > 0 && scrollMatchNonce !== lastScrolledNonceRef.current) {
      lastScrolledNonceRef.current = scrollMatchNonce;
      activeMark.scrollIntoView({ block: 'center', inline: 'nearest' });
    }
  }, [pageMatches, activeMatchIndexOnPage, scrollMatchNonce, textLayerVersion]);

  if (state === 'error') {
    return <div className="preview-pdf-page-error">{fallback}</div>;
  }

  return (
    <div className="preview-pdf-page" data-ready={state === 'ready' ? 'true' : undefined}>
      {state === 'loading' && (
        <span className="sr-only" role="status">Rendering page {pageNumber}…</span>
      )}
      <canvas
        ref={canvasRef}
        className="preview-pdf-canvas"
        hidden={state !== 'ready'}
        role="img"
        aria-label={`PDF page ${pageNumber}`}
      />
      <div
        ref={textLayerRef}
        className="textLayer preview-pdf-text-layer"
        data-testid={`pdf-text-layer-${pageNumber}`}
      />
    </div>
  );
}

import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft,
  ChevronRight,
  Code2,
  File,
  FileArchive,
  FileSpreadsheet,
  Info,
  Minus,
  Plus,
  Search,
  Table2,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { APIError } from '../api/result';
import type { components } from '../api/schema';
import { fileKind, fileKindLabel } from '../lib/file-kind';
import { formatSize } from '../lib/format-size';
import { useOverlayHistory } from '../lib/overlay-history';
import { MediaViewer } from './media-viewer';
import { PDFViewer, type ZoomAnchor } from './pdf-viewer';
import {
  PreviewDownloadButton,
  PreviewModifiedTime,
  useDerivedPreviewImage,
} from './preview-helpers';
import { MAX_TABLE_ROWS, parseDelimitedTable, tokenizeSource } from './preview-parsers';
import { fetchBoundedText } from './preview-text';
import {
  ZOOM_MAX,
  ZOOM_MIN,
  computeImageFitDimensions,
  formatZoomPercent,
  stepZoomIn,
  stepZoomOut,
  wheelZoom,
  type ZoomState,
} from './zoom';
import './file-previewer.css';

export type PreviewMetadata = components['schemas']['PreviewDetails'] & { path?: string };

/** The fields of a file the previewer shows before its metadata loads. */
export interface PreviewItem {
  id: string;
  name: string;
  size_bytes: number;
  path?: string;
  modified_at?: string;
  hidden?: boolean;
}

export type PreviewQueryKind =
  | 'preview-metadata'
  | 'preview-content'
  | 'preview'
  | 'thumbnail'
  | 'preview-version-check';

/**
 * Where the shared File Previewer reads a file's preview metadata and bytes.
 * Drive, Mail attachments, and Public Share Links each supply their own source
 * without coupling this module to Workspace, Drive, Mail, or Tasks.
 */
export interface PreviewSource {
  queryKey(kind: PreviewQueryKind): readonly unknown[];
  metadata(item: PreviewItem, signal: AbortSignal): Promise<PreviewMetadata>;
  contentURL(item: PreviewItem): string;
  /** URL a media element plays, pinned to the inspected version. */
  mediaURL(item: PreviewItem, etag: string): string;
  /** Download URL; answers ?check=true with 204 when downloadMode is 'check'. */
  downloadURL(item: PreviewItem): string;
  /** Generated thumbnail or display preview, when the source makes them. */
  derivedImageURL?(item: PreviewItem, variant: 'thumbnail' | 'preview', etag: string): string;
  /** Optional React Query cache overrides (e.g. gcTime: 0 for public shares). */
  queryOptions?: {
    gcTime?: number;
    refetchOnWindowFocus?: boolean;
    refetchOnReconnect?: boolean;
  };
  /** 'check' runs ?check=true preflight before download; 'anchor' uses a direct download link. */
  downloadMode?: 'check' | 'anchor';
}

export interface PreviewSlotContext {
  item: PreviewItem;
  meta: PreviewMetadata | undefined;
  containerEl: HTMLElement | null;
  dismiss: () => void;
}

export interface FilePreviewerProps {
  /** 'modal' opens a full-screen top-layer <dialog>; 'embedded' fills 100vw × 100dvh directly without close ×. */
  mode?: 'modal' | 'embedded';
  items: PreviewItem[];
  active: PreviewItem;
  source: PreviewSource;
  onSelect?: (id: string) => void;
  close?: () => void;
  testID?: string;
  /** Enables the optional Details (i) toggle & side panel (used by Drive). */
  enableDetails?: boolean;
  /** Formats an item's path for the Details panel and fallback card. */
  formatLocation?: (path: string) => string;
  /** Optional leading content in the top bar (e.g. Share Link breadcrumbs). */
  renderHeaderLeading?: (ctx: PreviewSlotContext) => ReactNode;
  /** Optional caller-specific actions in the top bar (e.g. Add to Tasks for Drive, Save to Drive for Mail). */
  renderHeaderActions?: (ctx: PreviewSlotContext) => ReactNode;
  /** Optional notice banner below the top bar (e.g. task undo toast or Save to Drive status). */
  renderNoticeBanner?: (ctx: PreviewSlotContext) => ReactNode;
  /** Optional footer inside the Details side panel (e.g. LinkedTasksList for Drive). */
  renderDetailsFooter?: (ctx: PreviewSlotContext) => ReactNode;
  /** Optional trailing metadata in the compact status footer (e.g. Share Link attribution/expiry). */
  renderFooterTrailing?: (ctx: PreviewSlotContext) => ReactNode;
  /** Optional custom Markdown renderer (used by Public Share Links for sanitized SharedMarkdown). */
  renderMarkdown?: (ctx: { text: string; item: PreviewItem; meta: PreviewMetadata }) => ReactNode;
}

export function withPreviewQuery(url: string, name: string, value: string) {
  return url + (url.includes('?') ? '&' : '?') + name + '=' + encodeURIComponent(value);
}

function isEditableElement(target: EventTarget | null): boolean {
  return (
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      !!target.closest('input, textarea, select, [role="textbox"], [role="combobox"]'))
  );
}

function isHorizontalScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const scroller = target.closest(
    '.drive-preview-table-wrap, .drive-preview-code-scroll, .preview-pdf-scroller, .drive-lightbox-media',
  );
  return scroller instanceof HTMLElement && scroller.scrollWidth > scroller.clientWidth + 1;
}

function fallbackCopy(
  meta: PreviewMetadata,
): { heading: string; detail: string; icon: 'office' | 'archive' | 'file' } {
  if (meta.handler === 'pdf') {
    return {
      heading: 'Could not open this PDF',
      detail: 'Download the original to open it in a PDF reader.',
      icon: 'file',
    };
  }
  if (meta.handler === 'audio' || meta.handler === 'video') {
    return {
      heading: 'Cannot play this file in the browser',
      detail: 'Download the original to open it in a media player.',
      icon: 'file',
    };
  }
  switch (meta.fallback_reason) {
    case 'office':
      return {
        heading: 'Office document preview unavailable',
        detail: 'Office documents are not rendered in the browser. Download the original file to open it.',
        icon: 'office',
      };
    case 'archive':
      return {
        heading: 'Archive preview unavailable',
        detail: 'Archive contents are not browsable in the browser. Download the original file to extract it.',
        icon: 'archive',
      };
    default:
      return {
        heading: 'Preview unavailable for this file',
        detail: 'This file format cannot be previewed in the browser. Download the original file to open it.',
        icon: 'file',
      };
  }
}

export function FilePreviewer({
  mode = 'modal',
  items,
  active,
  source,
  onSelect,
  close,
  testID = 'drive-lightbox',
  enableDetails = false,
  formatLocation,
  renderHeaderLeading,
  renderHeaderActions,
  renderNoticeBanner,
  renderDetailsFooter,
  renderFooterTrailing,
  renderMarkdown,
}: FilePreviewerProps) {
  const isModal = mode === 'modal';
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [containerEl, setContainerEl] = useState<HTMLElement | null>(null);
  const setDialogNode = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setContainerEl(node);
  }, []);
  const setEmbeddedNode = useCallback((node: HTMLElement | null) => {
    setContainerEl(node);
  }, []);

  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const stageRef = useRef<HTMLDivElement>(null);
  const mediaContainerRef = useRef<HTMLDivElement>(null);

  const titleID = useId();
  const metadataID = useId();
  const tableCaptionID = useId();
  const queryClient = useQueryClient();

  const [metadataOpen, setMetadataOpen] = useState(false);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const [tableModeByItem, setTableModeByItem] = useState<{ id: string; mode: 'table' | 'raw' }>({
    id: active.id,
    mode: 'table',
  });
  const [downloadNotice, setDownloadNotice] = useState('');
  const [imageErrorFor, setImageErrorFor] = useState<string>();
  const [naturalSize, setNaturalSize] = useState<{ id: string; width: number; height: number }>();
  const [mediaStageSize, setMediaStageSize] = useState<{ width: number; height: number }>({
    width: 0,
    height: 0,
  });

  // Document zoom state (shared across PDFs and images, reset on file change).
  const [zoom, setZoom] = useState<ZoomState>({ mode: 'fit' });
  const [zoomAnchor, setZoomAnchor] = useState<ZoomAnchor | null>(null);
  const zoomScale = zoom.mode === 'fit' ? 1 : zoom.scale;

  // PDF passive page indicator + Find bar state.
  const [pdfPageState, setPdfPageState] = useState<{ currentPage: number; numPages: number } | null>(null);
  const [pdfFindOpen, setPdfFindOpen] = useState(false);
  const [pdfFindFocusToken, setPdfFindFocusToken] = useState(0);
  const pdfFindOpenRef = useRef(pdfFindOpen);
  pdfFindOpenRef.current = pdfFindOpen;

  const tableMode = tableModeByItem.id === active.id ? tableModeByItem.mode : 'table';
  const index = items.findIndex((candidate) => candidate.id === active.id);
  const prevItem = index > 0 ? items[index - 1] : undefined;
  const nextItem = index >= 0 && index < items.length - 1 ? items[index + 1] : undefined;

  useEffect(() => {
    setDownloadNotice('');
    setZoom({ mode: 'fit' });
    setZoomAnchor(null);
    setPdfPageState(null);
    setPdfFindOpen(false);
    // Keep keyboard navigation active when switching files unmounts the previously focused viewer.
    if (containerEl && (!document.activeElement || !containerEl.contains(document.activeElement))) {
      containerEl.focus({ preventScroll: true });
    }
  }, [active.id, containerEl]);

  // Open the native <dialog> modally in the top layer for modal mode.
  useEffect(() => {
    if (!isModal) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }
    closeButtonRef.current?.focus();

    const onClose = () => closeRef.current?.();
    const onCancel = (event: Event) => {
      // Pressing Esc while PDF Find is open closes only the Find bar first.
      if (pdfFindOpenRef.current) {
        event.preventDefault();
        setPdfFindOpen(false);
      }
    };
    dialog.addEventListener('close', onClose);
    dialog.addEventListener('cancel', onCancel);

    return () => {
      dialog.removeEventListener('close', onClose);
      dialog.removeEventListener('cancel', onCancel);
      if (dialog.open) dialog.close();
    };
  }, [isModal]);

  const metadataKey = [...source.queryKey('preview-metadata'), active.id, active.hidden];
  const metaQuery = useQuery<PreviewMetadata>({
    queryKey: metadataKey,
    retry: 0,
    gcTime: source.queryOptions?.gcTime,
    refetchOnWindowFocus: source.queryOptions?.refetchOnWindowFocus,
    refetchOnReconnect: source.queryOptions?.refetchOnReconnect,
    refetchInterval: ({ state }) => (state.error ? false : state.data?.video_metadata_pending ? 1000 : false),
    queryFn: ({ signal }) => source.metadata(active, signal),
  });

  const meta = metaQuery.data;
  const display = useDerivedPreviewImage(
    [...source.queryKey('preview'), active.id, meta?.etag],
    meta?.display_preview_supported && !meta.preserve_animation
      ? source.derivedImageURL?.(active, 'preview', meta.etag)
      : undefined,
    source.queryOptions,
  );
  const poster = useDerivedPreviewImage(
    [...source.queryKey('thumbnail'), active.id, meta?.etag],
    meta?.handler === 'video' && meta.thumbnail_supported
      ? source.derivedImageURL?.(active, 'thumbnail', meta.etag)
      : undefined,
    source.queryOptions,
  );

  const isImageView =
    !display.pending &&
    !!meta &&
    (!!display.url || meta.handler === 'image' || meta.handler === 'svg');
  const isPdfView = meta?.handler === 'pdf';
  const canZoom = isPdfView || isImageView;

  const needsTextFetch = !!meta && (meta.handler === 'text' || meta.handler === 'table');
  const textQuery = useQuery({
    queryKey: [...source.queryKey('preview-content'), active.id, meta?.etag, active.hidden],
    enabled: needsTextFetch,
    gcTime: source.queryOptions?.gcTime,
    refetchOnWindowFocus: source.queryOptions?.refetchOnWindowFocus,
    refetchOnReconnect: source.queryOptions?.refetchOnReconnect,
    retry: (failureCount, error) => {
      if (error instanceof APIError && error.status === 412) {
        void queryClient.invalidateQueries({ queryKey: metadataKey });
        return false;
      }
      return failureCount < 1;
    },
    queryFn: ({ signal }) => fetchBoundedText(source.contentURL(active), meta!, signal),
  });

  const parsedTable = useMemo(() => {
    if (!meta || meta.handler !== 'table' || !textQuery.data) return undefined;
    const delimiter = meta.delimiter === 'tab' ? '\t' : ',';
    return parseDelimitedTable(
      textQuery.data.text,
      delimiter,
      meta.max_preview_rows ?? MAX_TABLE_ROWS,
      textQuery.data.byteTruncated,
    );
  }, [meta, textQuery.data]);

  const tokenizedLines = useMemo(() => {
    if (!meta || !textQuery.data) return undefined;
    if (meta.handler === 'text') {
      if (meta.language === 'markdown' && renderMarkdown) return undefined;
      return tokenizeSource(textQuery.data.text, meta.language);
    }
    if (meta.handler === 'table' && tableMode === 'raw') {
      return tokenizeSource(textQuery.data.text);
    }
    return undefined;
  }, [meta, textQuery.data, tableMode, renderMarkdown]);

  // Measure the image viewport so Fit vs custom zoom computes accurate pixel sizes.
  useEffect(() => {
    if (!isImageView) return;
    const node = mediaContainerRef.current;
    if (!node) return;
    const update = () => {
      const style = getComputedStyle(node);
      const padX = (parseFloat(style.paddingLeft) || 0) + (parseFloat(style.paddingRight) || 0);
      const padY = (parseFloat(style.paddingTop) || 0) + (parseFloat(style.paddingBottom) || 0);
      setMediaStageSize({
        width: Math.max(1, node.clientWidth - padX),
        height: Math.max(1, node.clientHeight - padY),
      });
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(node);
    return () => observer.disconnect();
  }, [isImageView, active.id, metadataOpen]);

  const dismiss = useCallback(() => {
    if (!isModal) return;
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else closeRef.current?.();
  }, [isModal]);

  useOverlayHistory({
    open: isModal,
    onClose: dismiss,
    nativeDialog: true,
  });

  const zoomIn = useCallback(() => {
    if (zoomScale >= ZOOM_MAX) return;
    setZoomAnchor(null);
    setZoom((current) => ({
      mode: 'custom',
      scale: stepZoomIn(current.mode === 'fit' ? 1 : current.scale),
    }));
  }, [zoomScale]);

  const zoomOut = useCallback(() => {
    if (zoomScale <= ZOOM_MIN) return;
    setZoomAnchor(null);
    setZoom((current) => ({
      mode: 'custom',
      scale: stepZoomOut(current.mode === 'fit' ? 1 : current.scale),
    }));
  }, [zoomScale]);

  const resetZoom = useCallback(() => {
    setZoomAnchor(null);
    setZoom({ mode: 'fit' });
  }, []);

  const openPdfFind = useCallback(() => {
    setPdfFindOpen(true);
    setPdfFindFocusToken((token) => token + 1);
  }, []);

  // Intercept Ctrl/Cmd + '+' / '-' / '0' (zoom) and Ctrl/Cmd + 'F' (PDF find) while open.
  useEffect(() => {
    const isTopMostOverlay = (event: KeyboardEvent) => {
      if (!isModal) return true;
      const dialog = dialogRef.current;
      if (!dialog?.open) return false;
      const targetDialog = event.target instanceof Element ? event.target.closest('dialog[open]') : null;
      if (targetDialog && targetDialog !== dialog) return false;
      const activeDialog = document.activeElement instanceof Element ? document.activeElement.closest('dialog[open]') : null;
      if (activeDialog && activeDialog !== dialog) return false;
      return true;
    };

    const onWindowKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey) return;
      if (!isTopMostOverlay(event)) return;

      const key = event.key;
      if (isPdfView && !event.shiftKey && key.toLowerCase() === 'f') {
        event.preventDefault();
        openPdfFind();
        return;
      }

      if (!canZoom) return;

      if (key === '+' || key === '=') {
        event.preventDefault();
        zoomIn();
      } else if (key === '-' || key === '_') {
        event.preventDefault();
        zoomOut();
      } else if (key === '0') {
        event.preventDefault();
        resetZoom();
      }
    };

    window.addEventListener('keydown', onWindowKeyDown, { capture: true });
    return () => window.removeEventListener('keydown', onWindowKeyDown, { capture: true });
  }, [isModal, isPdfView, canZoom, openPdfFind, zoomIn, zoomOut, resetZoom]);

  // Intercept Ctrl/Cmd + scroll wheel anywhere on the open previewer to zoom PDFs and images.
  useEffect(() => {
    const target = containerEl ?? stageRef.current;
    if (!target || !canZoom) return;

    const onWheel = (event: WheelEvent) => {
      if (!(event.ctrlKey || event.metaKey)) return;
      event.preventDefault();
      setZoomAnchor({ clientX: event.clientX, clientY: event.clientY });
      setZoom((current) => ({
        mode: 'custom',
        scale: wheelZoom(current.mode === 'fit' ? 1 : current.scale, event.deltaY),
      }));
    };

    target.addEventListener('wheel', onWheel, { passive: false });
    return () => target.removeEventListener('wheel', onWheel);
  }, [containerEl, canZoom]);

  function step(target?: PreviewItem) {
    if (target && onSelect) onSelect(target.id);
  }

  function onContainerKeyDown(event: React.KeyboardEvent<HTMLElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof HTMLMediaElement) return;
    if (isEditableElement(event.target)) return;
    if (event.key === 'ArrowLeft' && !event.shiftKey && !isHorizontalScrollTarget(event.target)) {
      if (prevItem && onSelect) {
        event.preventDefault();
        step(prevItem);
      }
    } else if (event.key === 'ArrowRight' && !event.shiftKey && !isHorizontalScrollTarget(event.target)) {
      if (nextItem && onSelect) {
        event.preventDefault();
        step(nextItem);
      }
    } else if (!isModal && event.key === 'Escape' && pdfFindOpenRef.current) {
      event.preventDefault();
      setPdfFindOpen(false);
    } else if (enableDetails && event.key.toLowerCase() === 'i' && !event.shiftKey) {
      event.preventDefault();
      setMetadataOpen((open) => !open);
    }
  }

  const downloadHref = source.downloadURL(active);
  const contentHref = meta
    ? withPreviewQuery(source.contentURL(active), 'v', meta.etag)
    : source.contentURL(active);
  const mediaHref = meta ? source.mediaURL(active, meta.etag) : contentHref;
  const previewKey = active.id + ':' + meta?.etag;
  const canReloadPreview =
    meta?.handler === 'pdf' ||
    meta?.handler === 'audio' ||
    meta?.handler === 'video' ||
    meta?.display_preview_supported;
  const downloadMode = source.downloadMode ?? 'check';

  const fallback = meta && (
    <PreviewFallback
      meta={meta}
      source={source}
      href={downloadHref}
      downloadMode={downloadMode}
      formatLocation={formatLocation}
      setNotice={setDownloadNotice}
      versionCheckURL={canReloadPreview ? contentHref : undefined}
      reload={() => void metaQuery.refetch()}
    />
  );

  const numbered = meta?.category === 'code';
  const typeLabel = meta ? previewTypeLabel(active.name, meta) : '';
  const displayWidth =
    meta?.width ??
    meta?.video?.width ??
    (naturalSize?.id === active.id ? naturalSize.width : undefined);
  const displayHeight =
    meta?.height ??
    meta?.video?.height ??
    (naturalSize?.id === active.id ? naturalSize.height : undefined);

  const imageFitDims = useMemo(() => {
    const natW = naturalSize?.id === active.id ? naturalSize.width : meta?.width;
    const natH = naturalSize?.id === active.id ? naturalSize.height : meta?.height;
    if (!natW || !natH) return undefined;
    // Leave a tiny cushion when an SVG caption is shown below the image.
    const captionAllowance = meta?.handler === 'svg' ? 28 : 0;
    return computeImageFitDimensions(
      natW,
      natH,
      mediaStageSize.width,
      Math.max(1, mediaStageSize.height - captionAllowance),
    );
  }, [naturalSize, active.id, meta?.width, meta?.height, meta?.handler, mediaStageSize]);

  const zoomedImageStyle = useMemo(() => {
    if (zoom.mode === 'fit') return undefined;
    if (imageFitDims && imageFitDims.width > 0 && imageFitDims.height > 0) {
      return {
        inlineSize: `${Math.max(1, Math.round(imageFitDims.width * zoom.scale))}px`,
        blockSize: `${Math.max(1, Math.round(imageFitDims.height * zoom.scale))}px`,
        maxInlineSize: 'none',
        maxBlockSize: 'none',
      };
    }
    return {
      transform: `scale(${zoom.scale})`,
      transformOrigin: 'center center',
    };
  }, [zoom, imageFitDims]);

  const slotCtx: PreviewSlotContext = {
    item: active,
    meta,
    containerEl,
    dismiss,
  };

  const content = (
    <>
      <header className="drive-lightbox-header">
        <div className="drive-lightbox-title">
          {renderHeaderLeading?.(slotCtx)}
          <h1 id={titleID}><bdi>{active.name}</bdi></h1>
          {items.length > 1 && index >= 0 && (
            <span className="drive-lightbox-position" aria-live="polite">
              {index + 1} of {items.length}
            </span>
          )}
          {meta?.language === 'html' && (
            <span className="drive-lightbox-badge">HTML source</span>
          )}
          {isPdfView && pdfPageState && (
            <span
              className="preview-pdf-page-indicator"
              data-testid="preview-pdf-page-indicator"
            >
              Page {pdfPageState.currentPage} of {pdfPageState.numPages}
            </span>
          )}
        </div>
        <div className="drive-lightbox-controls">
          {items.length > 1 && onSelect && (
            <div className="drive-lightbox-nav" role="group" aria-label="Navigate files">
              <button
                type="button"
                className="icon-button"
                aria-label="Previous file"
                aria-disabled={!prevItem}
                onClick={() => step(prevItem)}
              >
                <ChevronLeft size={18} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="icon-button"
                aria-label="Next file"
                aria-disabled={!nextItem}
                onClick={() => step(nextItem)}
              >
                <ChevronRight size={18} aria-hidden="true" />
              </button>
            </div>
          )}

          {isPdfView && (
            <button
              type="button"
              className="icon-button"
              aria-label="Find in PDF"
              aria-pressed={pdfFindOpen}
              title="Find in PDF (Ctrl/Cmd+F)"
              onClick={() => {
                if (pdfFindOpen) setPdfFindOpen(false);
                else openPdfFind();
              }}
            >
              <Search size={16} aria-hidden="true" />
            </button>
          )}

          {canZoom && (
            <div className="preview-zoom-controls" role="group" aria-label="Zoom">
              <button
                type="button"
                className="icon-button"
                aria-label="Zoom out"
                aria-disabled={zoomScale <= ZOOM_MIN}
                onClick={zoomOut}
              >
                <Minus size={15} aria-hidden="true" />
              </button>
              <span
                className="preview-zoom-readout"
                data-testid="preview-zoom-level"
                aria-live="polite"
              >
                {formatZoomPercent(zoomScale)}
              </span>
              <button
                type="button"
                className="icon-button"
                aria-label="Zoom in"
                aria-disabled={zoomScale >= ZOOM_MAX}
                onClick={zoomIn}
              >
                <Plus size={15} aria-hidden="true" />
              </button>
              <button
                type="button"
                className="secondary-button preview-zoom-fit"
                aria-pressed={zoom.mode === 'fit'}
                onClick={resetZoom}
              >
                Fit
              </button>
            </div>
          )}

          {meta?.handler === 'table' && (
            <div className="drive-lightbox-mode" role="group" aria-label="Tabular view mode">
              <button
                type="button"
                className="secondary-button"
                aria-pressed={tableMode === 'table'}
                onClick={() => setTableModeByItem({ id: active.id, mode: 'table' })}
              >
                <Table2 size={15} aria-hidden="true" />Table
              </button>
              <button
                type="button"
                className="secondary-button"
                aria-pressed={tableMode === 'raw'}
                onClick={() => setTableModeByItem({ id: active.id, mode: 'raw' })}
              >
                <Code2 size={15} aria-hidden="true" />Raw
              </button>
            </div>
          )}

          {renderHeaderActions?.(slotCtx)}

          {enableDetails && (
            <button
              type="button"
              className="secondary-button"
              ref={detailsButtonRef}
              aria-expanded={metadataOpen}
              aria-controls={metadataOpen ? metadataID : undefined}
              onClick={() => setMetadataOpen((open) => !open)}
            >
              <Info size={16} aria-hidden="true" />Details
            </button>
          )}

          <PreviewDownloadButton
            href={downloadHref}
            label="Download"
            filename={active.name}
            mode={downloadMode}
            setNotice={setDownloadNotice}
          />

          {isModal && (
            <button
              ref={closeButtonRef}
              type="button"
              className="icon-button"
              aria-label="Close preview"
              onClick={dismiss}
            >
              <X size={18} aria-hidden="true" />
            </button>
          )}
        </div>
      </header>

      <div className="preview-notices">
        {downloadNotice && (
          <p className="drive-lightbox-banner drive-error" role="alert">{downloadNotice}</p>
        )}
        {renderNoticeBanner?.(slotCtx)}
      </div>

      <div className="drive-lightbox-body" data-metadata={(enableDetails && metadataOpen) || undefined}>
        <div ref={stageRef} className="drive-lightbox-stage">
          {metaQuery.isPending && <p className="drive-lightbox-status">Loading preview…</p>}
          {metaQuery.isError && (
            <div className="drive-lightbox-fallback">
              <p role="alert">
                {metaQuery.error instanceof APIError ? metaQuery.error.message : 'Could not inspect this file.'}
              </p>
              <div className="drive-lightbox-fallback-actions">
                <button type="button" className="secondary-button" onClick={() => void metaQuery.refetch()}>
                  Try again
                </button>
                <PreviewDownloadButton
                  href={downloadHref}
                  label="Download"
                  filename={active.name}
                  mode={downloadMode}
                  setNotice={setDownloadNotice}
                />
              </div>
            </div>
          )}

          {display.pending && (
            <p className="drive-lightbox-status" role="status">Preparing image preview…</p>
          )}

          {isImageView && meta && (
            <div
              ref={mediaContainerRef}
              className="drive-lightbox-media"
              data-zoomed={zoom.mode === 'custom' ? 'true' : undefined}
            >
              {imageErrorFor === active.id + meta.etag ? (
                <div className="drive-lightbox-fallback">
                  <p role="alert">Could not display this image in the browser.</p>
                  <PreviewDownloadButton
                    href={downloadHref}
                    label="Download"
                    filename={active.name}
                    mode={downloadMode}
                    setNotice={setDownloadNotice}
                  />
                </div>
              ) : (
                <figure className="drive-lightbox-figure">
                  {/* Rendering SVG as an image disables scripts and external subresources. */}
                  <img
                    key={active.id + meta.etag}
                    src={display.url ?? mediaHref}
                    alt={active.name}
                    width={meta.width}
                    height={meta.height}
                    style={zoomedImageStyle}
                    className={
                      meta.handler === 'svg'
                        ? 'drive-lightbox-image drive-lightbox-svg'
                        : 'drive-lightbox-image'
                    }
                    onLoad={(event) => {
                      const img = event.currentTarget;
                      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                        setNaturalSize({
                          id: active.id,
                          width: img.naturalWidth,
                          height: img.naturalHeight,
                        });
                      }
                    }}
                    onError={() => setImageErrorFor(active.id + meta.etag)}
                  />
                  {meta.handler === 'svg' && (
                    <figcaption className="drive-lightbox-caption">
                      Rendered safely as a static image with scripts disabled.
                    </figcaption>
                  )}
                </figure>
              )}
            </div>
          )}

          {meta && meta.handler === 'text' && (
            <div className="drive-lightbox-text-view">
              {textQuery.isPending && <p className="drive-lightbox-status">Loading content…</p>}
              {textQuery.isError && (
                <div className="drive-lightbox-fallback">
                  <p role="alert">
                    {textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load file contents.'}
                  </p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>
                      Try again
                    </button>
                    <PreviewDownloadButton
                      href={downloadHref}
                      label="Download"
                      filename={active.name}
                      mode={downloadMode}
                      setNotice={setDownloadNotice}
                    />
                  </div>
                </div>
              )}
              {textQuery.data && (
                <>
                  {textQuery.data.byteTruncated && (
                    <div className="drive-lightbox-truncation" role="status">
                      <span>
                        Truncated preview: showing first {formatSize(textQuery.data.loadedBytes)} of{' '}
                        {formatSize(textQuery.data.totalBytes)}. Download the original file to view the full contents.
                      </span>
                      <PreviewDownloadButton
                        href={downloadHref}
                        label="Download"
                        filename={active.name}
                        mode={downloadMode}
                        setNotice={setDownloadNotice}
                      />
                    </div>
                  )}
                  {textQuery.data.text.length === 0 ? (
                    <p className="drive-lightbox-status">This file is empty.</p>
                  ) : meta.language === 'markdown' && renderMarkdown ? (
                    <div className="preview-markdown-scroll" role="region" aria-label={active.name} tabIndex={0}>
                      {renderMarkdown({ text: textQuery.data.text, item: active, meta })}
                    </div>
                  ) : (
                    <div
                      className="drive-preview-code-scroll"
                      role="region"
                      aria-label={active.name + ' source'}
                      tabIndex={0}
                    >
                      <pre
                        className="drive-preview-code"
                        data-language={meta.language || 'plain'}
                        data-prose={!numbered || undefined}
                      >
                        <code>
                          {tokenizedLines
                            ? tokenizedLines.map((tokens, lineIndex) => (
                                <span key={lineIndex} className="drive-code-line">
                                  {numbered && (
                                    <span className="drive-code-gutter" aria-hidden="true">
                                      {lineIndex + 1}
                                    </span>
                                  )}
                                  <span className="drive-code-text">
                                    {tokens.map((token, tokenIndex) =>
                                      token.kind === 'plain' ? (
                                        token.text
                                      ) : (
                                        <span key={tokenIndex} data-token={token.kind}>
                                          {token.text}
                                        </span>
                                      ),
                                    )}
                                  </span>
                                </span>
                              ))
                            : textQuery.data.text}
                        </code>
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {meta && meta.handler === 'table' && (
            <div className="drive-lightbox-text-view">
              {textQuery.isPending && <p className="drive-lightbox-status">Loading table…</p>}
              {textQuery.isError && (
                <div className="drive-lightbox-fallback">
                  <p role="alert">
                    {textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load tabular data.'}
                  </p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>
                      Try again
                    </button>
                    <PreviewDownloadButton
                      href={downloadHref}
                      label="Download"
                      filename={active.name}
                      mode={downloadMode}
                      setNotice={setDownloadNotice}
                    />
                  </div>
                </div>
              )}
              {textQuery.data && parsedTable && (
                <>
                  {(parsedTable.rowTruncated || parsedTable.byteTruncated) && (
                    <div className="drive-lightbox-truncation" role="status">
                      <span>
                        {parsedTable.rowTruncated && parsedTable.byteTruncated
                          ? `Truncated preview: showing first ${parsedTable.shownRows.toLocaleString()} rows within ${formatSize(textQuery.data.loadedBytes)} of ${formatSize(textQuery.data.totalBytes)}. Download the original file for all rows.`
                          : parsedTable.rowTruncated
                            ? `Truncated preview: showing first ${parsedTable.shownRows.toLocaleString()} rows. Download the original file for all rows.`
                            : `Truncated preview: showing first ${formatSize(textQuery.data.loadedBytes)} of ${formatSize(textQuery.data.totalBytes)}. Download the original file for all rows.`}
                      </span>
                      <PreviewDownloadButton
                        href={downloadHref}
                        label="Download"
                        filename={active.name}
                        mode={downloadMode}
                        setNotice={setDownloadNotice}
                      />
                    </div>
                  )}
                  {textQuery.data.text.length === 0 ? (
                    <p className="drive-lightbox-status">This table file is empty.</p>
                  ) : tableMode === 'table' ? (
                    <div
                      className="drive-preview-table-wrap"
                      role="region"
                      aria-labelledby={tableCaptionID}
                      tabIndex={0}
                    >
                      <table className="drive-preview-table">
                        <caption id={tableCaptionID} className="sr-only">
                          {active.name} ({meta.delimiter === 'tab' ? 'TSV' : 'CSV'} table)
                        </caption>
                        <thead>
                          <tr>
                            <th scope="col" className="drive-preview-row-col">#</th>
                            {parsedTable.headers.map((header, colIndex) => (
                              <th key={colIndex} scope="col">{header}</th>
                            ))}
                          </tr>
                        </thead>
                        <tbody>
                          {parsedTable.rows.map((row, rowIndex) => (
                            <tr key={rowIndex}>
                              <th scope="row" className="drive-preview-row-col">{rowIndex + 1}</th>
                              {row.map((cell, colIndex) => (
                                <td key={colIndex} data-label={parsedTable.headers[colIndex]}>
                                  {cell}
                                </td>
                              ))}
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  ) : (
                    <div
                      className="drive-preview-code-scroll"
                      role="region"
                      aria-label={active.name + ' raw text'}
                      tabIndex={0}
                    >
                      <pre className="drive-preview-code" data-language="plain">
                        <code>
                          {tokenizedLines
                            ? tokenizedLines.map((tokens, lineIndex) => (
                                <span key={lineIndex} className="drive-code-line">
                                  <span className="drive-code-gutter" aria-hidden="true">
                                    {lineIndex + 1}
                                  </span>
                                  <span className="drive-code-text">
                                    {tokens.map((token) => token.text).join('')}
                                  </span>
                                </span>
                              ))
                            : textQuery.data.text}
                        </code>
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {isPdfView && meta && (
            <PDFViewer
              key={previewKey}
              href={contentHref}
              etag={meta.etag}
              zoom={zoom}
              zoomAnchor={zoomAnchor}
              findOpen={pdfFindOpen}
              findFocusToken={pdfFindFocusToken}
              onCloseFind={() => setPdfFindOpen(false)}
              onPageStateChange={setPdfPageState}
              fallback={fallback}
            />
          )}

          {(meta?.handler === 'audio' || meta?.handler === 'video') && (
            <MediaViewer
              key={previewKey}
              href={mediaHref}
              metadata={meta}
              poster={poster.url}
              fallback={fallback}
            />
          )}

          {meta?.handler === 'fallback' && !display.pending && !display.url && fallback}
        </div>

        {enableDetails && metadataOpen && (
          <aside id={metadataID} className="drive-lightbox-meta" aria-label="File details">
            <header>
              <h2>Details</h2>
              <button
                type="button"
                className="icon-button"
                aria-label="Close details"
                onClick={() => {
                  setMetadataOpen(false);
                  detailsButtonRef.current?.focus();
                }}
              >
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <dl>
              <div><dt>Name</dt><dd><bdi>{meta?.name ?? active.name}</bdi></dd></div>
              {(meta?.path ?? active.path) !== undefined && (
                <div>
                  <dt>Location</dt>
                  <dd>
                    <bdi>
                      {formatLocation
                        ? formatLocation((meta?.path ?? active.path)!)
                        : (meta?.path ?? active.path)!}
                    </bdi>
                  </dd>
                </div>
              )}
              <div><dt>Kind</dt><dd>{fileKindLabel(fileKind({ kind: 'file', name: active.name }))}</dd></div>
              {meta && fileKind({ kind: 'file', name: active.name }) === 'other' && (
                <div><dt>Format</dt><dd>{meta.media_type}</dd></div>
              )}
              <div><dt>Size</dt><dd>{formatSize(meta?.size_bytes ?? active.size_bytes)}</dd></div>
              {(meta?.modified_at ?? active.modified_at) && (
                <div>
                  <dt>Modified</dt>
                  <dd><PreviewModifiedTime value={(meta?.modified_at ?? active.modified_at)!} /></dd>
                </div>
              )}
              {displayWidth !== undefined && displayHeight !== undefined && (
                <div><dt>Dimensions</dt><dd>{displayWidth} × {displayHeight} px</dd></div>
              )}
              {meta?.language && <div><dt>Language</dt><dd>{meta.language}</dd></div>}
              {meta?.delimiter && (
                <div><dt>Delimiter</dt><dd>{meta.delimiter === 'tab' ? 'Tab (TSV)' : 'Comma (CSV)'}</dd></div>
              )}
              {parsedTable && <div><dt>Rows shown</dt><dd>{parsedTable.shownRows.toLocaleString()}</dd></div>}
              <AudioTagRows audio={meta?.audio} />
              <VideoMetadataRows video={meta?.video} />
              {meta?.handler === 'svg' && (
                <div><dt>Sandbox</dt><dd>Static image rendering; scripts disabled</dd></div>
              )}
            </dl>
            {renderDetailsFooter?.(slotCtx)}
          </aside>
        )}
      </div>

      <footer className="drive-lightbox-footer">
        <span>{meta ? typeLabel : 'Inspecting…'}</span>
        <span>{formatSize(meta?.size_bytes ?? active.size_bytes)}</span>
        {displayWidth !== undefined && displayHeight !== undefined && (
          <span>{displayWidth} × {displayHeight}</span>
        )}
        {meta?.modified_at && (
          <span>Modified <PreviewModifiedTime value={meta.modified_at} /></span>
        )}
        {renderFooterTrailing?.(slotCtx)}
      </footer>
    </>
  );

  if (isModal) {
    return (
      <dialog
        ref={setDialogNode}
        className="drive-lightbox file-previewer"
        data-testid={testID}
        data-mode="modal"
        aria-labelledby={titleID}
        tabIndex={-1}
        onKeyDown={onContainerKeyDown}
        {...({ closedby: 'closerequest' } as Record<string, string>)}
      >
        {content}
      </dialog>
    );
  }

  return (
    <section
      ref={setEmbeddedNode}
      className="drive-lightbox file-previewer file-previewer-embedded"
      data-testid={testID}
      data-mode="embedded"
      aria-labelledby={titleID}
      tabIndex={-1}
      onKeyDown={onContainerKeyDown}
    >
      {content}
    </section>
  );
}

function AudioTagRows({ audio }: { audio: PreviewMetadata['audio'] }) {
  return (
    <>
      {audio?.title && <div><dt>Title</dt><dd><bdi>{audio.title}</bdi></dd></div>}
      {audio?.artist && <div><dt>Artist</dt><dd><bdi>{audio.artist}</bdi></dd></div>}
      {audio?.album && <div><dt>Album</dt><dd><bdi>{audio.album}</bdi></dd></div>}
    </>
  );
}

function VideoMetadataRows({ video }: { video: PreviewMetadata['video'] }) {
  return (
    <>
      {video?.duration_seconds ? (
        <div>
          <dt>Duration</dt>
          <dd>{video.duration_seconds.toLocaleString(undefined, { maximumFractionDigits: 1 })} s</dd>
        </div>
      ) : null}
      {video?.video_codec && <div><dt>Video codec</dt><dd>{video.video_codec}</dd></div>}
      {video?.audio_codec && <div><dt>Audio codec</dt><dd>{video.audio_codec}</dd></div>}
    </>
  );
}

function PreviewFallback({
  meta,
  source,
  href,
  downloadMode,
  formatLocation,
  setNotice,
  versionCheckURL,
  reload,
}: {
  meta: PreviewMetadata;
  source: PreviewSource;
  href: string;
  downloadMode: 'check' | 'anchor';
  formatLocation?: (path: string) => string;
  setNotice: (notice: string) => void;
  versionCheckURL?: string;
  reload: () => void;
}) {
  const copy = fallbackCopy(meta);
  const versionCheck = useQuery({
    queryKey: [...source.queryKey('preview-version-check'), versionCheckURL, meta.etag],
    enabled: !!versionCheckURL,
    retry: false,
    gcTime: source.queryOptions?.gcTime,
    refetchOnWindowFocus: source.queryOptions?.refetchOnWindowFocus,
    refetchOnReconnect: source.queryOptions?.refetchOnReconnect,
    queryFn: async ({ signal }) => {
      const response = await fetch(versionCheckURL!, {
        method: 'HEAD',
        headers: { 'If-Match': meta.etag },
        signal,
      });
      return response.status === 412;
    },
  });
  const changed = versionCheck.data === true;
  return (
    <div className="drive-lightbox-fallback" data-fallback={meta.fallback_reason ?? 'unsupported'}>
      <div className="drive-lightbox-fallback-icon" aria-hidden="true">
        {copy.icon === 'archive' ? (
          <FileArchive size={36} />
        ) : copy.icon === 'office' ? (
          <FileSpreadsheet size={36} />
        ) : (
          <File size={36} />
        )}
      </div>
      <h2 aria-live={versionCheckURL ? 'polite' : undefined}>
        {changed ? 'This file changed' : copy.heading}
      </h2>
      <p>{changed ? 'Reload the preview to open the latest version.' : copy.detail}</p>
      <dl className="drive-lightbox-fallback-meta">
        <div><dt>File</dt><dd><bdi>{meta.name}</bdi></dd></div>
        {meta.path !== undefined && (
          <div>
            <dt>Location</dt>
            <dd><bdi>{formatLocation ? formatLocation(meta.path) : meta.path}</bdi></dd>
          </div>
        )}
        <div><dt>Kind</dt><dd>{fileKindLabel(fileKind({ kind: 'file', name: meta.name }))}</dd></div>
        <div><dt>Format</dt><dd>{meta.media_type}</dd></div>
        <div><dt>Size</dt><dd>{formatSize(meta.size_bytes)}</dd></div>
        <div><dt>Modified</dt><dd><PreviewModifiedTime value={meta.modified_at} /></dd></div>
        <AudioTagRows audio={meta.audio} />
        {meta.video?.width && meta.video.height ? (
          <div><dt>Dimensions</dt><dd>{meta.video.width} × {meta.video.height} px</dd></div>
        ) : null}
        <VideoMetadataRows video={meta.video} />
      </dl>
      <div className="drive-lightbox-fallback-actions">
        {changed && (
          <button type="button" className="secondary-button" onClick={reload}>
            Reload preview
          </button>
        )}
        <PreviewDownloadButton
          href={href}
          label="Download"
          filename={meta.name}
          mode={downloadMode}
          setNotice={setNotice}
        />
      </div>
    </div>
  );
}

/** A file's type in words ("Plain text", "Code"), with the media type only when the name says nothing. */
function previewTypeLabel(name: string, meta: PreviewMetadata) {
  const kind = fileKind({ kind: 'file', name });
  return kind === 'other' ? meta.media_type : fileKindLabel(kind);
}

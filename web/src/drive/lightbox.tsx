import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  ChevronLeft, ChevronRight, Code2, File, FileArchive, FileSpreadsheet, Info, Table2, X,
} from 'lucide-react';
import { useCallback, useEffect, useId, useMemo, useRef, useState } from 'react';
import { apiClient } from '../api/client';
import { APIError, requireData } from '../api/result';
import type { components } from '../api/schema';
import { contentItemURL, downloadItemURL, DriveDownloadButton } from './download';
import { useOverlayHistory } from '../lib/overlay-history';
import type { Item } from './listing';
import { MediaPreview } from './media-preview';
import { PDFPreview } from './pdf-preview';
import {
  MAX_TABLE_ROWS, parseDelimitedTable, tokenizeSource,
} from './preview-parsers';
import { fetchBoundedText } from './preview-text';
import { derivedImageURL, useDerivedImage } from './thumbnails';
import { fileKind, fileKindLabel } from './file-kind';
import { folderPath, formatSize, modifiedTime } from './views';
import { AddToTasksMenu, type TaskSurfaceNotice } from '../tasks/add-to-tasks';
import { LinkedTasksList } from '../tasks/linked-tasks';
import './preview.css';

type PreviewMetadata = components['schemas']['PreviewDetails'] & { path?: string };

/** The fields of a file the lightbox shows before its metadata loads. */
export type LightboxItem = Pick<Item, 'id' | 'name' | 'size_bytes'> & {
  path?: string;
  modified_at?: string;
  hidden?: boolean;
};

/**
 * Where the lightbox reads a file's preview metadata and bytes. Drive is the
 * default; another pillar passes its own source to preview its files with the
 * same viewers. contentURL must answer Range and If-Match, and serve only
 * the safe inline types PreviewDetails.handler names.
 */
export interface LightboxSource {
  /** Query key prefix for one kind of cached preview data from this source. */
  queryKey(kind: 'preview-metadata' | 'preview-content' | 'preview' | 'thumbnail'): readonly unknown[];
  metadata(item: LightboxItem, signal: AbortSignal): Promise<PreviewMetadata>;
  contentURL(item: LightboxItem): string;
  /** URL a media element plays, pinned to the inspected version. */
  mediaURL(item: LightboxItem, etag: string): string;
  /** Download URL; it answers ?check=true with 204 before the transfer. */
  downloadURL(item: LightboxItem): string;
  /** Generated thumbnail or display preview, when the source makes them. */
  derivedImageURL?(item: LightboxItem, variant: 'thumbnail' | 'preview', etag: string): string;
}

function withQuery(url: string, name: string, value: string) {
  return url + (url.includes('?') ? '&' : '?') + name + '=' + encodeURIComponent(value);
}

export function driveLightboxSource(userID: string): LightboxSource {
  return {
    queryKey: (kind) => ['drive', kind, userID],
    metadata: async (item, signal) => requireData(await apiClient.GET('/api/v1/drive/items/{id}/metadata', {
      signal,
      params: { path: { id: item.id }, query: item.hidden ? { show_hidden: true } : undefined },
    })),
    contentURL: (item) => contentItemURL(item.id, item.hidden),
    mediaURL: (item, etag) => withQuery(contentItemURL(item.id, item.hidden), 'version', etag),
    downloadURL: (item) => downloadItemURL(item.id, item.hidden),
    derivedImageURL: (item, variant, etag) => derivedImageURL(item.id, !!item.hidden, variant, etag),
  };
}

function isEditableElement(target: EventTarget | null): boolean {
  return target instanceof HTMLElement && (
    target.isContentEditable ||
    !!target.closest('input, textarea, select, [role="textbox"], [role="combobox"]')
  );
}

function isHorizontalScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const scroller = target.closest('.drive-preview-table-wrap, .drive-preview-code-scroll');
  return scroller instanceof HTMLElement && scroller.scrollWidth > scroller.clientWidth;
}

function fallbackCopy(meta: PreviewMetadata): { heading: string; detail: string; icon: 'office' | 'archive' | 'file' } {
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

export function DriveLightbox({ userID, items, active, onSelect, close, source: givenSource }: {
  userID: string;
  items: LightboxItem[];
  active: LightboxItem;
  onSelect: (id: string) => void;
  close: () => void;
  source?: LightboxSource;
}) {
  const source = useMemo(() => givenSource ?? driveLightboxSource(userID), [givenSource, userID]);
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const setDialogNode = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const closeRef = useRef(close);
  closeRef.current = close;
  const titleID = useId();
  const metadataID = useId();
  const tableCaptionID = useId();
  const queryClient = useQueryClient();

  const [metadataOpen, setMetadataOpen] = useState(false);
  const detailsButtonRef = useRef<HTMLButtonElement>(null);
  const [tableModeByItem, setTableModeByItem] = useState<{ id: string; mode: 'table' | 'raw' }>({ id: active.id, mode: 'table' });
  const [downloadNotice, setDownloadNotice] = useState('');
  const [taskNotice, setTaskNotice] = useState<TaskSurfaceNotice | null>(null);
  const taskNoticeTimerRef = useRef<number | undefined>(undefined);
  const [imageErrorFor, setImageErrorFor] = useState<string>();
  const [naturalSize, setNaturalSize] = useState<{ id: string; width: number; height: number }>();

  const showTaskNotice = useCallback((notice: TaskSurfaceNotice) => {
    setTaskNotice(notice);
    if (taskNoticeTimerRef.current !== undefined) {
      window.clearTimeout(taskNoticeTimerRef.current);
    }
    taskNoticeTimerRef.current = window.setTimeout(() => {
      setTaskNotice(null);
      taskNoticeTimerRef.current = undefined;
    }, 8000);
  }, []);

  const dismissTaskNotice = useCallback(() => {
    setTaskNotice(null);
    if (taskNoticeTimerRef.current !== undefined) {
      window.clearTimeout(taskNoticeTimerRef.current);
      taskNoticeTimerRef.current = undefined;
    }
  }, []);

  useEffect(() => () => {
    if (taskNoticeTimerRef.current !== undefined) {
      window.clearTimeout(taskNoticeTimerRef.current);
    }
  }, []);

  const tableMode = tableModeByItem.id === active.id ? tableModeByItem.mode : 'table';
  const index = items.findIndex((candidate) => candidate.id === active.id);
  const prevItem = index > 0 ? items[index - 1] : undefined;
  const nextItem = index >= 0 && index < items.length - 1 ? items[index + 1] : undefined;

  // Open the native <dialog> modally in the top layer and register the
  // lightweight light-dismiss fallback only where closedby is unsupported.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (!dialog.open) {
      dialog.showModal();
    }
    closeButtonRef.current?.focus();

    const onClose = () => closeRef.current();
    dialog.addEventListener('close', onClose);

    let cleanupFallback: (() => void) | undefined;
    if (!('closedBy' in HTMLDialogElement.prototype)) {
      const outside = (event: PointerEvent) => {
        const rect = dialog.getBoundingClientRect();
        return event.clientX < rect.left || event.clientX > rect.right ||
          event.clientY < rect.top || event.clientY > rect.bottom;
      };
      let pressedOutside = false;
      const onPointerDown = (event: PointerEvent) => { pressedOutside = outside(event); };
      const onPointerUp = (event: PointerEvent) => {
        if (pressedOutside && outside(event)) dialog.close();
        pressedOutside = false;
      };
      dialog.addEventListener('pointerdown', onPointerDown);
      dialog.addEventListener('pointerup', onPointerUp);
      cleanupFallback = () => {
        dialog.removeEventListener('pointerdown', onPointerDown);
        dialog.removeEventListener('pointerup', onPointerUp);
      };
    }

    return () => {
      dialog.removeEventListener('close', onClose);
      cleanupFallback?.();
      if (dialog.open) dialog.close();
    };
  }, []);

  useEffect(() => {
    setDownloadNotice('');
  }, [active.id]);

  const metadataKey = [...source.queryKey('preview-metadata'), active.id, active.hidden];
  const metaQuery = useQuery<PreviewMetadata>({
    queryKey: metadataKey,
    retry: 0,
    refetchInterval: ({ state }) => state.data?.video_metadata_pending ? 1000 : false,
    queryFn: ({ signal }) => source.metadata(active, signal),
  });

  const meta = metaQuery.data;
  const display = useDerivedImage(
    [...source.queryKey('preview'), active.id, meta?.etag],
    meta?.display_preview_supported && !meta.preserve_animation ? source.derivedImageURL?.(active, 'preview', meta.etag) : undefined,
  );
  const poster = useDerivedImage(
    [...source.queryKey('thumbnail'), active.id, meta?.etag],
    meta?.handler === 'video' && meta.thumbnail_supported ? source.derivedImageURL?.(active, 'thumbnail', meta.etag) : undefined,
  );
  const needsTextFetch = !!meta && (meta.handler === 'text' || meta.handler === 'table');

  const textQuery = useQuery({
    queryKey: [...source.queryKey('preview-content'), active.id, meta?.etag, active.hidden],
    enabled: needsTextFetch,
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
      return tokenizeSource(textQuery.data.text, meta.language);
    }
    if (meta.handler === 'table' && tableMode === 'raw') {
      return tokenizeSource(textQuery.data.text);
    }
    return undefined;
  }, [meta, textQuery.data, tableMode]);

  const dismiss = useCallback(() => {
    const dialog = dialogRef.current;
    if (dialog?.open) dialog.close();
    else closeRef.current();
  }, []);

  useOverlayHistory({
    open: true,
    onClose: dismiss,
    nativeDialog: true,
  });

  function step(target?: LightboxItem) {
    if (target) onSelect(target.id);
  }

  function onDialogKeyDown(event: React.KeyboardEvent<HTMLDialogElement>) {
    if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.target instanceof HTMLMediaElement) return;
    if (isEditableElement(event.target)) return;
    if (event.key === 'ArrowLeft' && !isHorizontalScrollTarget(event.target)) {
      if (prevItem) {
        event.preventDefault();
        step(prevItem);
      }
    } else if (event.key === 'ArrowRight' && !isHorizontalScrollTarget(event.target)) {
      if (nextItem) {
        event.preventDefault();
        step(nextItem);
      }
    } else if (event.key.toLowerCase() === 'i' && !event.shiftKey) {
      event.preventDefault();
      setMetadataOpen((open) => !open);
    }
  }

  const downloadHref = source.downloadURL(active);
  const contentHref = meta ? withQuery(source.contentURL(active), 'v', meta.etag) : source.contentURL(active);
  const mediaHref = meta ? source.mediaURL(active, meta.etag) : contentHref;
  const previewKey = active.id + ':' + meta?.etag;
  const canReloadPreview = meta?.handler === 'pdf' || meta?.handler === 'audio' || meta?.handler === 'video' || meta?.display_preview_supported;
  const fallback = meta && (
    <PreviewFallback
      meta={meta}
      href={downloadHref}
      setNotice={setDownloadNotice}
      versionCheckURL={canReloadPreview ? contentHref : undefined}
      reload={() => void metaQuery.refetch()}
    />
  );
  // Plain prose reads as a document; only code gets line numbers.
  const numbered = meta?.category === 'code';
  const typeLabel = meta ? previewTypeLabel(active.name, meta) : '';
  const displayWidth = meta?.width ?? meta?.video?.width ?? (naturalSize?.id === active.id ? naturalSize.width : undefined);
  const displayHeight = meta?.height ?? meta?.video?.height ?? (naturalSize?.id === active.id ? naturalSize.height : undefined);

  return (
    <dialog
      ref={setDialogNode}
      className="drive-lightbox"
      data-testid="drive-lightbox"
      aria-labelledby={titleID}
      onKeyDown={onDialogKeyDown}
      {...({ closedby: 'any' } as Record<string, string>)}
    >
      <header className="drive-lightbox-header">
        <div className="drive-lightbox-title">
          <h1 id={titleID}><bdi>{active.name}</bdi></h1>
          {items.length > 1 && index >= 0 && (
            <span className="drive-lightbox-position" aria-live="polite">
              {index + 1} of {items.length}
            </span>
          )}
          {meta?.language === 'html' && (
            <span className="drive-lightbox-badge">HTML source</span>
          )}
        </div>
        <div className="drive-lightbox-controls">
          {items.length > 1 && (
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
          {!givenSource && !active.hidden && (
            <AddToTasksMenu
              userID={userID}
              target={{ kind: 'file', id: active.id, title: active.name }}
              variant="button"
              testID="drive-lightbox-add-to-tasks"
              portalContainer={dialogEl}
              onBeforeNewTask={dismiss}
              onNotice={showTaskNotice}
            />
          )}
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
          <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
          <button
            ref={closeButtonRef}
            type="button"
            className="icon-button"
            aria-label="Close preview"
            onClick={dismiss}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      </header>

      {downloadNotice && <p className="drive-lightbox-banner drive-error" role="alert">{downloadNotice}</p>}
      {taskNotice && (
        <div className="drive-lightbox-task-notice" role="status" data-testid="drive-lightbox-task-notice">
          <div className="drive-lightbox-task-notice-text">
            <strong>{taskNotice.message}</strong>
            {taskNotice.detail && (
              <span className="drive-lightbox-task-notice-detail">{taskNotice.detail}</span>
            )}
          </div>
          <div className="drive-lightbox-task-notice-actions">
            {taskNotice.undo && (
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  const run = taskNotice.undo;
                  dismissTaskNotice();
                  run?.();
                }}
              >
                Undo
              </button>
            )}
            <button
              type="button"
              className="icon-button"
              aria-label="Dismiss notice"
              onClick={dismissTaskNotice}
            >
              <X size={14} aria-hidden="true" />
            </button>
          </div>
        </div>
      )}

      <div className="drive-lightbox-body" data-metadata={metadataOpen || undefined}>
        <div className="drive-lightbox-stage">
          {metaQuery.isPending && <p className="drive-lightbox-status">Loading preview…</p>}
          {metaQuery.isError && (
            <div className="drive-lightbox-fallback">
              <p role="alert">{metaQuery.error instanceof APIError ? metaQuery.error.message : 'Could not inspect this file.'}</p>
              <div className="drive-lightbox-fallback-actions">
                <button type="button" className="secondary-button" onClick={() => void metaQuery.refetch()}>Try again</button>
                <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
              </div>
            </div>
          )}

          {display.pending && <p className="drive-lightbox-status" role="status">Preparing image preview…</p>}
          {!display.pending && meta && (display.url || meta.handler === 'image' || meta.handler === 'svg') && (
            <div className="drive-lightbox-media">
              {imageErrorFor === active.id + meta.etag ? (
                <div className="drive-lightbox-fallback">
                  <p role="alert">Could not display this image in the browser.</p>
                  <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
                </div>
              ) : (
                <figure className="drive-lightbox-figure">
                  {/* Rendering SVG as an image disables scripts and external subresources. */}
                  <img
                    key={active.id + meta.etag}
                    src={display.url ?? contentHref}
                    alt={active.name}
                    width={meta.width}
                    height={meta.height}
                    className={meta.handler === 'svg' ? 'drive-lightbox-image drive-lightbox-svg' : 'drive-lightbox-image'}
                    onLoad={(event) => {
                      const img = event.currentTarget;
                      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
                        setNaturalSize({ id: active.id, width: img.naturalWidth, height: img.naturalHeight });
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
                  <p role="alert">{textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load file contents.'}</p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>Try again</button>
                    <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
                  </div>
                </div>
              )}
              {textQuery.data && (
                <>
                  {textQuery.data.byteTruncated && (
                    <div className="drive-lightbox-truncation" role="status">
                      <span>
                        Truncated preview: showing first {formatSize(textQuery.data.loadedBytes)} of {formatSize(textQuery.data.totalBytes)}.
                        Download the original file to view the full contents.
                      </span>
                      <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
                    </div>
                  )}
                  {textQuery.data.text.length === 0 ? (
                    <p className="drive-lightbox-status">This file is empty.</p>
                  ) : (
                    <div
                      className="drive-preview-code-scroll"
                      role="region"
                      aria-label={active.name + ' source'}
                      tabIndex={0}
                    >
                      <pre className="drive-preview-code" data-language={meta.language || 'plain'} data-prose={!numbered || undefined}>
                        <code>
                          {tokenizedLines ? tokenizedLines.map((tokens, lineIndex) => (
                            <span key={lineIndex} className="drive-code-line">
                              {numbered && <span className="drive-code-gutter" aria-hidden="true">{lineIndex + 1}</span>}
                              <span className="drive-code-text">
                                {tokens.map((token, tokenIndex) =>
                                  token.kind === 'plain'
                                    ? token.text
                                    : <span key={tokenIndex} data-token={token.kind}>{token.text}</span>,
                                )}
                              </span>
                            </span>
                          )) : textQuery.data.text}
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
                  <p role="alert">{textQuery.error instanceof APIError ? textQuery.error.message : 'Could not load tabular data.'}</p>
                  <div className="drive-lightbox-fallback-actions">
                    <button type="button" className="secondary-button" onClick={() => void textQuery.refetch()}>Try again</button>
                    <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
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
                      <DriveDownloadButton href={downloadHref} label="Download" setNotice={setDownloadNotice} />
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
                                <td key={colIndex} data-label={parsedTable.headers[colIndex]}>{cell}</td>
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
                          {tokenizedLines ? tokenizedLines.map((tokens, lineIndex) => (
                            <span key={lineIndex} className="drive-code-line">
                              <span className="drive-code-gutter" aria-hidden="true">{lineIndex + 1}</span>
                              <span className="drive-code-text">
                                {tokens.map((token) => token.text).join('')}
                              </span>
                            </span>
                          )) : textQuery.data.text}
                        </code>
                      </pre>
                    </div>
                  )}
                </>
              )}
            </div>
          )}

          {meta?.handler === 'pdf' && <PDFPreview key={previewKey} href={contentHref} etag={meta.etag} fallback={fallback} />}
          {(meta?.handler === 'audio' || meta?.handler === 'video') && (
            <MediaPreview key={previewKey} href={mediaHref} metadata={meta} poster={poster.url} fallback={fallback} />
          )}
          {meta?.handler === 'fallback' && !display.pending && !display.url && fallback}
        </div>

        {metadataOpen && (
          <aside id={metadataID} className="drive-lightbox-meta" aria-label="File details">
            <header>
              <h2>Details</h2>
              <button type="button" className="icon-button" aria-label="Close details" onClick={() => {
                setMetadataOpen(false);
                // The panel's button leaves with it; keep focus in the preview so its keys still work.
                detailsButtonRef.current?.focus();
              }}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <dl>
              <div><dt>Name</dt><dd><bdi>{meta?.name ?? active.name}</bdi></dd></div>
              {(meta?.path ?? active.path) !== undefined && <div><dt>Location</dt><dd><bdi>{folderPath((meta?.path ?? active.path)!)}</bdi></dd></div>}
              <div><dt>Kind</dt><dd>{fileKindLabel(fileKind({ kind: 'file', name: active.name }))}</dd></div>
              {meta && fileKind({ kind: 'file', name: active.name }) === 'other' && <div><dt>Format</dt><dd>{meta.media_type}</dd></div>}
              <div><dt>Size</dt><dd>{formatSize(meta?.size_bytes ?? active.size_bytes)}</dd></div>
              {(meta?.modified_at ?? active.modified_at) && <div><dt>Modified</dt><dd>{modifiedTime(meta?.modified_at ?? active.modified_at)}</dd></div>}
              {displayWidth !== undefined && displayHeight !== undefined && (
                <div><dt>Dimensions</dt><dd>{displayWidth} × {displayHeight} px</dd></div>
              )}
              {meta?.language && <div><dt>Language</dt><dd>{meta.language}</dd></div>}
              {meta?.delimiter && <div><dt>Delimiter</dt><dd>{meta.delimiter === 'tab' ? 'Tab (TSV)' : 'Comma (CSV)'}</dd></div>}
              {parsedTable && <div><dt>Rows shown</dt><dd>{parsedTable.shownRows.toLocaleString()}</dd></div>}
              <AudioTagRows audio={meta?.audio} />
              <VideoMetadataRows video={meta?.video} />
              {meta?.handler === 'svg' && <div><dt>Sandbox</dt><dd>Static image rendering; scripts disabled</dd></div>}
            </dl>
            {!givenSource && !active.hidden && (
              <LinkedTasksList
                userID={userID}
                kind="file"
                targetID={active.id}
                hideWhenEmpty={false}
                emptyText="No linked tasks."
                compact
                testID="drive-lightbox-linked-tasks"
                onNotice={showTaskNotice}
                headerAction={
                  <AddToTasksMenu
                    userID={userID}
                    target={{ kind: 'file', id: active.id, title: active.name }}
                    variant="compact"
                    testID="drive-lightbox-details-add-to-tasks"
                    portalContainer={dialogEl}
                    onBeforeNewTask={dismiss}
                    onNotice={showTaskNotice}
                  />
                }
              />
            )}
          </aside>
        )}
      </div>

      <footer className="drive-lightbox-footer">
        <span>{meta ? typeLabel : 'Inspecting…'}</span>
        <span>{formatSize(meta?.size_bytes ?? active.size_bytes)}</span>
        {displayWidth !== undefined && displayHeight !== undefined && (
          <span>{displayWidth} × {displayHeight}</span>
        )}
        {meta?.modified_at && <span>Modified {modifiedTime(meta.modified_at)}</span>}
      </footer>
    </dialog>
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
      {video?.duration_seconds ? <div><dt>Duration</dt><dd>{video.duration_seconds.toLocaleString(undefined, { maximumFractionDigits: 1 })} s</dd></div> : null}
      {video?.video_codec && <div><dt>Video codec</dt><dd>{video.video_codec}</dd></div>}
      {video?.audio_codec && <div><dt>Audio codec</dt><dd>{video.audio_codec}</dd></div>}
    </>
  );
}

function PreviewFallback({ meta, href, setNotice, versionCheckURL, reload }: {
  meta: PreviewMetadata;
  href: string;
  setNotice: (notice: string) => void;
  versionCheckURL?: string;
  reload: () => void;
}) {
  const copy = fallbackCopy(meta);
  const versionCheck = useQuery({
    queryKey: ['drive', 'preview-version-check', versionCheckURL, meta.etag],
    enabled: !!versionCheckURL,
    retry: false,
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
        {copy.icon === 'archive' ? <FileArchive size={36} /> : copy.icon === 'office' ? <FileSpreadsheet size={36} /> : <File size={36} />}
      </div>
      <h2 aria-live={versionCheckURL ? 'polite' : undefined}>{changed ? 'This file changed' : copy.heading}</h2>
      <p>{changed ? 'Reload the preview to open the latest version.' : copy.detail}</p>
      <dl className="drive-lightbox-fallback-meta">
        <div><dt>File</dt><dd><bdi>{meta.name}</bdi></dd></div>
        {meta.path !== undefined && <div><dt>Location</dt><dd><bdi>{folderPath(meta.path)}</bdi></dd></div>}
        <div><dt>Kind</dt><dd>{fileKindLabel(fileKind({ kind: 'file', name: meta.name }))}</dd></div>
        <div><dt>Format</dt><dd>{meta.media_type}</dd></div>
        <div><dt>Size</dt><dd>{formatSize(meta.size_bytes)}</dd></div>
        <div><dt>Modified</dt><dd>{modifiedTime(meta.modified_at)}</dd></div>
        <AudioTagRows audio={meta.audio} />
        {meta.video?.width && meta.video.height ? <div><dt>Dimensions</dt><dd>{meta.video.width} × {meta.video.height} px</dd></div> : null}
        <VideoMetadataRows video={meta.video} />
      </dl>
      <div className="drive-lightbox-fallback-actions">
        {changed && <button type="button" className="secondary-button" onClick={reload}>Reload preview</button>}
        <DriveDownloadButton href={href} label="Download" setNotice={setNotice} />
      </div>
    </div>
  );
}

/** A file's type in words ("Plain text", "Code"), with the media type only when the name says nothing. */
function previewTypeLabel(name: string, meta: PreviewMetadata) {
  const kind = fileKind({ kind: 'file', name });
  return kind === 'other' ? meta.media_type : fileKindLabel(kind);
}

import { File, FileMode } from 'expo-file-system';

import { MOBILE_PROTOCOL_HEADER, normalizeInstanceUrl } from '@/core/http';
import { joinStoragePath, type AutomaticFileCache, type AvailableOfflineFile } from '@/storage';
import {
  buildScopedCacheKey,
  downloadScopedCacheFile,
  safeDeleteExpoFile,
} from '@/storage/scoped-cache-file';

import type { DriveItem } from '../drive-logic';

/**
 * Where a Drive preview gets its bytes, in order:
 * 1. the `Available Offline` copy on this device (no network at all),
 * 2. the shared `2 GiB` LRU automatic cache (revalidated by ETag when online),
 * 3. the server (`/thumbnail`, `/preview` or `/content`), stored back into the cache.
 *
 * Audio and video are streamed instead (HTTP `Range` with a Bearer header) unless a
 * local copy exists. No React here, so every rule is unit-tested with fakes.
 */

export interface DrivePreviewFileOps {
  exists(uri: string): boolean;
  /** Reads at most `maxBytes` from the start of a local file. */
  readPrefix(uri: string, maxBytes: number): Promise<Uint8Array>;
  /** Local file size in bytes, or `null` when unknown. */
  size(uri: string): number | null;
}

export interface DrivePreviewEnv {
  readonly instanceUrl: string | null;
  readonly getAccessToken: () => Promise<string | null>;
  readonly automaticFileCache: AutomaticFileCache | null;
  readonly automaticCacheDir: string | null;
  /** `<durableFilesDir>/available-offline`; `localRelPath`s resolve against it. */
  readonly availableOfflineDir: string | null;
  readonly offlineFiles: { listFilesForItem(itemId: string): Promise<readonly AvailableOfflineFile[]> } | null;
  readonly fetchImpl: typeof fetch;
  readonly fileOps: DrivePreviewFileOps;
  /** Streams `/content` to disk (defaults to `downloadScopedCacheFile`). Injectable for tests. */
  readonly downloadToCache?: typeof downloadScopedCacheFile;
}

export class DrivePreviewNeedsConnectionError extends Error {
  constructor(message = 'This file isn’t saved on this device. Connect to the internet to open it.') {
    super(message);
    this.name = 'DrivePreviewNeedsConnectionError';
  }
}

export class DriveShareCancelledError extends Error {
  constructor(message = 'Download cancelled.') {
    super(message);
    this.name = 'DriveShareCancelledError';
  }
}

export interface DriveFileDownloadProgress {
  readonly bytesWritten: number;
  readonly totalBytes: number;
}

export function isAbortLikeError(error: unknown): boolean {
  if (error instanceof DriveShareCancelledError) {
    return true;
  }
  if (error && typeof error === 'object' && 'name' in error) {
    return (error as { name?: unknown }).name === 'AbortError';
  }
  return false;
}

export type DriveFileVariant = 'content' | 'preview' | 'thumbnail';

export function toFileUri(path: string): string {
  return path.startsWith('/') ? `file://${path}` : path;
}

/**
 * `show_hidden=true` for hidden items (dotfiles, files in hidden folders): without it
 * every Drive file endpoint answers `404` for them.
 */
export function driveFileUrl(
  instanceUrl: string,
  item: Pick<DriveItem, 'id' | 'hidden'>,
  variant: DriveFileVariant,
): string {
  const origin = new URL(normalizeInstanceUrl(instanceUrl)).origin;
  const query = item.hidden ? '?show_hidden=true' : '';
  return `${origin}/api/v1/drive/items/${encodeURIComponent(item.id)}/${variant}${query}`;
}

export async function driveAuthHeaders(env: Pick<DrivePreviewEnv, 'getAccessToken'>): Promise<Record<string, string>> {
  const headers: Record<string, string> = { [MOBILE_PROTOCOL_HEADER]: '1' };
  const token = (await env.getAccessToken().catch(() => null))?.trim();
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

export interface ResolvedAvailableOfflineFile {
  readonly uri: string;
  readonly contentEtag: string | null;
}

/** The `Available Offline` copy of a file plus the ETag stored alongside its bytes. */
export async function resolveAvailableOfflineFile(
  env: Pick<DrivePreviewEnv, 'availableOfflineDir' | 'offlineFiles' | 'fileOps'>,
  itemId: string,
): Promise<ResolvedAvailableOfflineFile | null> {
  if (!env.offlineFiles || !env.availableOfflineDir) return null;
  let files: readonly AvailableOfflineFile[];
  try {
    files = await env.offlineFiles.listFilesForItem(itemId);
  } catch {
    return null;
  }
  // `stale` still has the previous version's bytes on disk: better than nothing offline,
  // and the background refresh (T22) replaces it.
  const ranked = [...files]
    .filter((file) => file.syncStatus === 'synced' || file.syncStatus === 'stale')
    .sort((a, b) => (a.syncStatus === b.syncStatus ? 0 : a.syncStatus === 'synced' ? -1 : 1));
  for (const file of ranked) {
    // Paths are relative to `available-offline/`; tolerate one that repeats the folder name.
    const rel = file.localRelPath.replace(/^\/*available-offline\//u, '');
    const uri = toFileUri(joinStoragePath(env.availableOfflineDir, rel));
    if (env.fileOps.exists(uri)) {
      const cleanEtag = file.contentEtag?.trim() || null;
      return { uri, contentEtag: cleanEtag };
    }
  }
  return null;
}

/** The `Available Offline` copy of a file, when one is fully on disk. */
export async function resolveAvailableOfflineUri(
  env: Pick<DrivePreviewEnv, 'availableOfflineDir' | 'offlineFiles' | 'fileOps'>,
  itemId: string,
): Promise<string | null> {
  const resolved = await resolveAvailableOfflineFile(env, itemId);
  return resolved?.uri ?? null;
}

function sanitizeFileName(name: string): string {
  const cleaned = name.replace(/[/\\:*?"<>|\u0000-\u001f]+/gu, '_').trim();
  return (cleaned || 'file').slice(0, 160);
}

function sanitizeSegment(value: string): string {
  return value.replace(/[^A-Za-z0-9_-]+/gu, '_') || 'item';
}

/**
 * Cache location for an opened file: one folder per item keeps the real file name, so
 * Quick Look, `ACTION_VIEW` and the share sheet all see `Report.docx`, not a hash.
 */
export function driveFileCacheLocation(item: Pick<DriveItem, 'id' | 'name'>): { subDir: string; filename: string } {
  return { subDir: `drive-files/${sanitizeSegment(item.id)}`, filename: sanitizeFileName(item.name) };
}

export interface LocalDriveFile {
  readonly uri: string;
  readonly source: 'offline' | 'cache' | 'download';
  /**
   * Optional cleanup callback for temporary downloads outside the `2 GiB` LRU cache.
   * Available Offline and LRU-cached files omit `cleanup` so they are never deleted.
   */
  readonly cleanup?: () => void;
}

/** `true` when the file already has a usable local copy (Available Offline or LRU cache). */
export async function hasLocalDriveFile(
  env: Pick<DrivePreviewEnv, 'availableOfflineDir' | 'offlineFiles' | 'fileOps' | 'automaticFileCache'>,
  item: Pick<DriveItem, 'id' | 'name'>,
  options: { readonly etag?: string | null } = {},
): Promise<boolean> {
  const offlineUri = await resolveAvailableOfflineUri(env, item.id);
  if (offlineUri) {
    return true;
  }
  if (!env.automaticFileCache) {
    return false;
  }
  const { subDir, filename } = driveFileCacheLocation(item);
  const cached = await env.automaticFileCache
    .get(buildScopedCacheKey(subDir, filename), {
      expectedContentEtag: options.etag ?? null,
      touch: false,
    })
    .catch(() => null);
  return cached !== null;
}

/**
 * A local copy of the whole file, for PDF, Office/OS previews, Share/Export and offline
 * text. `etag` comes from `/metadata`; when online it keeps the cache honest.
 */
export async function ensureLocalDriveFile(
  env: DrivePreviewEnv,
  item: Pick<DriveItem, 'id' | 'name' | 'size_bytes' | 'hidden'>,
  options: {
    readonly etag?: string | null;
    readonly isOffline: boolean;
    readonly mimeType?: string | null;
    readonly signal?: AbortSignal;
    readonly onProgress?: (progress: DriveFileDownloadProgress) => void;
  },
): Promise<LocalDriveFile> {
  if (options.signal?.aborted) {
    throw new DriveShareCancelledError();
  }
  const offlineUri = await resolveAvailableOfflineUri(env, item.id);
  if (offlineUri) {
    return { uri: offlineUri, source: 'offline' };
  }
  const { subDir, filename } = driveFileCacheLocation(item);
  if (options.isOffline || !env.instanceUrl) {
    const cached = env.automaticFileCache
      ? await env.automaticFileCache.get(buildScopedCacheKey(subDir, filename)).catch(() => null)
      : null;
    if (cached) {
      return { uri: toFileUri(cached.absolutePath), source: 'cache' };
    }
    throw new DrivePreviewNeedsConnectionError();
  }
  const download = env.downloadToCache ?? downloadScopedCacheFile;
  let result: Awaited<ReturnType<typeof downloadScopedCacheFile>>;
  try {
    result = await download({
      automaticCache: env.automaticFileCache,
      automaticCacheDir: env.automaticCacheDir,
      subDir,
      filename,
      url: driveFileUrl(env.instanceUrl, item, 'content'),
      headers: await driveAuthHeaders(env),
      expectedContentEtag: options.etag ?? null,
      streamToDisk: true,
      fallbackSizeBytes: item.size_bytes,
      mimeType: options.mimeType ?? null,
      signal: options.signal,
      onProgress: options.onProgress,
    });
  } catch (error) {
    if (options.signal?.aborted || isAbortLikeError(error)) {
      throw new DriveShareCancelledError();
    }
    throw error;
  }
  if (options.signal?.aborted) {
    if (result.status === 'downloaded' && !env.automaticFileCache) {
      safeDeleteExpoFile(result.file);
    }
    throw new DriveShareCancelledError();
  }
  const cleanup =
    result.status === 'downloaded' && !env.automaticFileCache
      ? () => safeDeleteExpoFile(result.file)
      : undefined;
  return {
    uri: toFileUri(result.uri),
    source: result.status === 'downloaded' ? 'download' : 'cache',
    ...(cleanup ? { cleanup } : {}),
  };
}

export const DEFAULT_PREVIEW_RETRY_MS = 2_000;
const MIN_PREVIEW_RETRY_MS = 1_000;
const MAX_PREVIEW_RETRY_MS = 30_000;

/** `Retry-After` (seconds or an HTTP date) as a polling delay, clamped to 1–30 s. */
export function parseRetryAfterMs(header: string | null | undefined, nowMs: number = Date.now()): number {
  const raw = header?.trim();
  if (!raw) return DEFAULT_PREVIEW_RETRY_MS;
  let ms: number;
  if (/^\d+(\.\d+)?$/u.test(raw)) {
    ms = Number(raw) * 1000;
  } else {
    const at = Date.parse(raw);
    ms = Number.isFinite(at) ? at - nowMs : DEFAULT_PREVIEW_RETRY_MS;
  }
  return Math.min(MAX_PREVIEW_RETRY_MS, Math.max(MIN_PREVIEW_RETRY_MS, Math.round(ms)));
}

export type DriveImageResult =
  | { readonly status: 'ready'; readonly uri: string; readonly source: 'offline' | 'cache' | 'download' }
  /** `202`: the server is still making the image. Poll after `retryAfterMs` or on `preview.ready`. */
  | { readonly status: 'pending'; readonly retryAfterMs: number }
  /** Offline with nothing saved on this device. */
  | { readonly status: 'unavailable' }
  | { readonly status: 'error'; readonly httpStatus: number };

function extensionFor(name: string): string | undefined {
  const dot = name.lastIndexOf('.');
  return dot > 0 ? name.slice(dot) : undefined;
}

function extensionForImageType(mimeType: string | null): string | undefined {
  switch (mimeType) {
    case 'image/webp':
      return '.webp';
    case 'image/jpeg':
      return '.jpg';
    case 'image/png':
      return '.png';
    case 'image/gif':
      return '.gif';
    case 'image/avif':
      return '.avif';
    default:
      return undefined;
  }
}

export function drivePreviewCacheKey(itemId: string, variant: DriveFileVariant): string {
  return `drive-preview:${variant}:${itemId}`;
}

/**
 * Loads an image for the pager. `content` streams the original through
 * `ensureLocalDriveFile`; `preview`/`thumbnail` handle `202` + `Retry-After`, and a
 * `415`/`413` display preview falls back to the original.
 */
export async function loadDriveImage(
  env: DrivePreviewEnv,
  item: Pick<DriveItem, 'id' | 'name' | 'size_bytes' | 'hidden'>,
  options: { readonly variant: DriveFileVariant; readonly etag?: string | null; readonly isOffline: boolean },
): Promise<DriveImageResult> {
  // The local original beats any thumbnail: no network at all for Available Offline files.
  const offlineUri = await resolveAvailableOfflineUri(env, item.id);
  if (offlineUri) return { status: 'ready', uri: offlineUri, source: 'offline' };

  if (options.variant === 'content') {
    try {
      const local = await ensureLocalDriveFile(env, item, { etag: options.etag, isOffline: options.isOffline });
      return { status: 'ready', uri: local.uri, source: local.source };
    } catch (error) {
      if (error instanceof DrivePreviewNeedsConnectionError) return { status: 'unavailable' };
      throw error;
    }
  }

  const cache = env.automaticFileCache;
  const cacheKey = drivePreviewCacheKey(item.id, options.variant);
  const existing = cache ? await cache.get(cacheKey, { touch: false }).catch(() => null) : null;

  if (options.isOffline || !env.instanceUrl) {
    if (existing) return { status: 'ready', uri: toFileUri(existing.absolutePath), source: 'cache' };
    // The display preview was never fetched, but the original might be cached.
    if (options.variant === 'preview') {
      return loadDriveImage(env, item, { ...options, variant: 'content' });
    }
    return { status: 'unavailable' };
  }

  const headers = await driveAuthHeaders(env);
  if (existing?.contentEtag) {
    headers['If-None-Match'] = existing.contentEtag;
  }
  const response = await env.fetchImpl(driveFileUrl(env.instanceUrl, item, options.variant), {
    method: 'GET',
    headers,
  });

  if (response.status === 304 && existing && cache) {
    const touched = (await cache.get(cacheKey).catch(() => null)) ?? existing;
    return { status: 'ready', uri: toFileUri(touched.absolutePath), source: 'cache' };
  }
  if (response.status === 202) {
    return { status: 'pending', retryAfterMs: parseRetryAfterMs(response.headers.get('retry-after')) };
  }
  if ((response.status === 415 || response.status === 413) && options.variant === 'preview') {
    return loadDriveImage(env, item, { ...options, variant: 'content' });
  }
  if (!response.ok) {
    if (existing) return { status: 'ready', uri: toFileUri(existing.absolutePath), source: 'cache' };
    return { status: 'error', httpStatus: response.status };
  }

  const bytes = new Uint8Array(await response.arrayBuffer());
  if (!cache) {
    return { status: 'error', httpStatus: 0 };
  }
  const mimeType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() || null;
  const stored = await cache.put({
    cacheKey,
    bytes,
    contentEtag: response.headers.get('etag'),
    category: 'drive-previews',
    // Generated previews are WebP/JPEG whatever the original was: name them for their bytes.
    extension: extensionForImageType(mimeType) ?? extensionFor(item.name),
    mimeType,
  });
  return { status: 'ready', uri: toFileUri(stored.entry.absolutePath), source: 'download' };
}

/** Largest text we draw when the server gave no cap (local files, offline). */
export const DEFAULT_TEXT_PREVIEW_BYTES = 1024 * 1024;

export interface DriveTextResult {
  readonly text: string;
  /** `true` when only the start of the file is shown. */
  readonly truncated: boolean;
  readonly shownBytes: number;
  /** Strong ETag recorded alongside these exact cached/offline bytes, or `null` if unknown. */
  readonly contentEtag?: string | null;
}

export function decodeUtf8Prefix(bytes: Uint8Array): string {
  // Drop a multi-byte character cut in half at the end of a bounded prefix.
  let end = bytes.length;
  let back = 0;
  while (end - back - 1 >= 0 && back < 3 && (bytes[end - back - 1]! & 0xc0) === 0x80) back += 1;
  const lead = bytes[end - back - 1];
  if (lead !== undefined && lead >= 0xc0) {
    const needed = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : 2;
    if (back + 1 < needed) end = end - back - 1;
  }
  return new TextDecoder('utf-8').decode(bytes.subarray(0, end));
}

/**
 * Text, code and CSV bytes, honoring the server's `truncated` / `max_preview_bytes`
 * (only that many bytes are requested, with HTTP `Range`).
 */
export async function loadDriveText(
  env: DrivePreviewEnv,
  item: Pick<DriveItem, 'id' | 'name' | 'size_bytes' | 'hidden'>,
  options: {
    readonly isOffline: boolean;
    readonly etag?: string | null;
    readonly truncated?: boolean;
    readonly maxPreviewBytes?: number | null;
  },
): Promise<DriveTextResult> {
  const cap = Math.max(1, options.maxPreviewBytes ?? DEFAULT_TEXT_PREVIEW_BYTES);

  // A cached prefix is smaller than the file, so the file's own size decides truncation.
  const readLocal = async (
    uri: string,
    wholeFile: boolean,
    contentEtag: string | null,
  ): Promise<DriveTextResult> => {
    const onDisk = env.fileOps.size(uri) ?? 0;
    const size = wholeFile ? onDisk || (item.size_bytes ?? 0) : Math.max(onDisk, item.size_bytes ?? 0);
    const bytes = await env.fileOps.readPrefix(uri, cap);
    const cleanEtag = contentEtag?.trim() || null;
    return {
      text: decodeUtf8Prefix(bytes),
      truncated: size > bytes.length,
      shownBytes: bytes.length,
      ...(cleanEtag ? { contentEtag: cleanEtag } : {}),
    };
  };

  const offlineFile = await resolveAvailableOfflineFile(env, item.id);
  if (offlineFile) return readLocal(offlineFile.uri, true, offlineFile.contentEtag);

  const cache = env.automaticFileCache;
  const truncated = options.truncated === true || (item.size_bytes ?? 0) > cap;
  // A bounded prefix is cached apart from whole files, keyed by its size.
  const cacheKey = truncated ? `drive-text:${item.id}:prefix:${cap}` : `drive-text:${item.id}`;
  if (options.isOffline || !env.instanceUrl) {
    const cached = cache ? await cache.get(cacheKey).catch(() => null) : null;
    if (cached) return readLocal(toFileUri(cached.absolutePath), !truncated, cached.contentEtag || null);
    // A whole copy kept from an earlier open or Share also works.
    const { subDir, filename } = driveFileCacheLocation(item);
    const whole = cache ? await cache.get(buildScopedCacheKey(subDir, filename)).catch(() => null) : null;
    if (whole) return readLocal(toFileUri(whole.absolutePath), true, whole.contentEtag || null);
    throw new DrivePreviewNeedsConnectionError();
  }

  const headers = await driveAuthHeaders(env);
  if (truncated) {
    headers.Range = `bytes=0-${cap - 1}`;
  }
  const url = driveFileUrl(env.instanceUrl, item, 'content');
  if (cache) {
    const result = await cache.fetchOrRevalidate({
      cacheKey,
      url,
      headers,
      category: 'drive-text',
      extension: '.txt',
      fetchImpl: env.fetchImpl,
      expectedContentEtag: truncated ? null : options.etag ?? null,
    });
    if (!('entry' in result)) {
      throw new Error(`Couldn’t load this file (HTTP ${result.httpStatus}).`);
    }
    const bytes = await env.fileOps.readPrefix(toFileUri(result.entry.absolutePath), cap);
    return { text: decodeUtf8Prefix(bytes), truncated, shownBytes: bytes.length };
  }
  const response = await env.fetchImpl(url, { method: 'GET', headers });
  if (!response.ok) {
    throw new Error(`Couldn’t load this file (HTTP ${response.status}).`);
  }
  const bytes = new Uint8Array(await response.arrayBuffer()).subarray(0, cap);
  return { text: decodeUtf8Prefix(bytes), truncated, shownBytes: bytes.length };
}

export type DriveMediaSource =
  | { readonly uri: string; readonly local: true }
  | { readonly uri: string; readonly local: false; readonly headers: Record<string, string> };

/**
 * Audio/video source: the `Available Offline` copy when present, otherwise `/content`
 * streamed with HTTP `Range` and a Bearer header (the players send `Range` themselves).
 */
export async function resolveDriveMediaSource(
  env: DrivePreviewEnv,
  item: Pick<DriveItem, 'id' | 'hidden'>,
  options: { readonly isOffline: boolean },
): Promise<DriveMediaSource> {
  const offlineUri = await resolveAvailableOfflineUri(env, item.id);
  if (offlineUri) return { uri: offlineUri, local: true };
  if (options.isOffline || !env.instanceUrl) {
    throw new DrivePreviewNeedsConnectionError();
  }
  return {
    uri: driveFileUrl(env.instanceUrl, item, 'content'),
    local: false,
    headers: await driveAuthHeaders(env),
  };
}

/** One row per line, honoring quoted fields (`"a, b"`, `""` escapes, quoted newlines). */
export function parseDelimitedRows(
  text: string,
  delimiter: 'comma' | 'tab' = 'comma',
  maxRows: number = Number.POSITIVE_INFINITY,
): string[][] {
  const sep = delimiter === 'tab' ? '\t' : ',';
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let i = 0;
  const pushRow = () => {
    row.push(field);
    field = '';
    if (!(row.length === 1 && row[0] === '')) rows.push(row);
    row = [];
  };
  while (i < text.length && rows.length < maxRows) {
    const ch = text[i]!;
    if (quoted) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
      } else {
        field += ch;
      }
      i += 1;
      continue;
    }
    if (ch === '"' && field === '') {
      quoted = true;
    } else if (ch === sep) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i += 1;
      pushRow();
    } else {
      field += ch;
    }
    i += 1;
  }
  if (rows.length < maxRows && (field !== '' || row.length > 0)) pushRow();
  return rows;
}

/** Default file operations over `expo-file-system`. */
export const expoPreviewFileOps: DrivePreviewFileOps = {
  exists(uri) {
    try {
      return new File(uri).exists;
    } catch {
      return false;
    }
  },
  size(uri) {
    try {
      const size = new File(uri).size;
      return typeof size === 'number' ? size : null;
    } catch {
      return null;
    }
  },
  async readPrefix(uri, maxBytes) {
    const file = new File(uri);
    const handle = file.open(FileMode.ReadOnly);
    try {
      const size = typeof handle.size === 'number' ? handle.size : maxBytes;
      return await handle.readBytes(Math.max(0, Math.min(maxBytes, size)));
    } finally {
      handle.close();
    }
  },
};

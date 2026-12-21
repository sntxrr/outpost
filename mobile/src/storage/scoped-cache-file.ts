import { Directory, File, Paths } from 'expo-file-system';

import {
  normalizeAutomaticCacheRelativePath,
  type AutomaticFileCache,
  type PutAutomaticCacheFileResult,
} from './automatic-file-cache';
import { STORAGE_ROOT_NAMESPACE } from './paths';

function normalizeDirUri(dir: string | { readonly uri: string }): string {
  const raw = typeof dir === 'string' ? dir : dir.uri;
  return raw.replace(/\/+$/u, '');
}

function normalizeScopedSegment(value: string, label: string): string {
  const clean = value.replace(/^\/+|\/+$/gu, '');
  if (!clean) {
    throw new Error(`Scoped cache ${label} must not be empty`);
  }
  return clean;
}

export function buildScopedCacheRelativePath(subDir: string, filename: string): string {
  const cleanSubDir = normalizeScopedSegment(subDir, 'subDir');
  const cleanFilename = normalizeScopedSegment(filename, 'filename');
  return normalizeAutomaticCacheRelativePath(`${cleanSubDir}/${cleanFilename}`);
}

export function buildScopedCacheKey(subDir: string, filename: string): string {
  return `scoped:${buildScopedCacheRelativePath(subDir, filename)}`;
}

/**
 * Resolves a cache file target strictly inside Outpost's wipe-scoped automatic
 * cache directory (`<automaticCacheDir>/<subDir>`), falling back to
 * `<Paths.cache>/outpost-storage/tmp/<subDir>` (which `wipeAllMobileStorage`
 * also deletes) when the live storage runtime is not yet mounted.
 */
export function resolveScopedCacheTargetFile(
  automaticCacheDir: string | null | undefined,
  subDir: string,
  filename: string,
): File {
  const cleanSubDir = subDir.replace(/^\/+|\/+$/gu, '');
  const baseDir = automaticCacheDir
    ? `${normalizeDirUri(automaticCacheDir)}/${cleanSubDir}`
    : `${normalizeDirUri(Paths.cache)}/${STORAGE_ROOT_NAMESPACE}/tmp/${cleanSubDir}`;

  if (typeof Directory === 'function') {
    try {
      const dir = new Directory(baseDir);
      if (!dir.exists) {
        dir.create({ intermediates: true, idempotent: true });
      }
      return new File(dir, filename);
    } catch {
      // Fall back to string-path File constructor in minimal test environments.
    }
  }

  return new File(baseDir, filename);
}

export interface WriteScopedCacheFileOptions {
  readonly automaticCache?: AutomaticFileCache | null;
  readonly automaticCacheDir?: string | null;
  readonly subDir: string;
  readonly filename: string;
  /** Optional explicit cache key (defaults to `buildScopedCacheKey(subDir, filename)`). */
  readonly cacheKey?: string;
  readonly bytes: Uint8Array;
  readonly contentEtag?: string | null;
  readonly mimeType?: string | null;
}

export interface WriteScopedCacheFileResult {
  readonly uri: string;
  readonly file: File | null;
  readonly evictedKeys: readonly string[];
}

/**
 * Writes bytes into the shared `2 GiB` LRU automatic file cache when
 * `automaticCache` is available, falling back to `resolveScopedCacheTargetFile`
 * before live storage mounts.
 */
export async function writeScopedCacheFile(
  options: WriteScopedCacheFileOptions,
): Promise<WriteScopedCacheFileResult> {
  const relativePath = buildScopedCacheRelativePath(options.subDir, options.filename);
  if (options.automaticCache) {
    const cacheKey = options.cacheKey ?? buildScopedCacheKey(options.subDir, options.filename);
    const stored = await options.automaticCache.put({
      cacheKey,
      bytes: options.bytes,
      contentEtag: options.contentEtag,
      category: options.subDir,
      relativePath,
      mimeType: options.mimeType,
    });
    const uri = stored.entry.absolutePath;
    let file: File | null = null;
    if (typeof File === 'function') {
      try {
        file = new File(uri);
      } catch {
        file = null;
      }
    }
    return {
      uri,
      file,
      evictedKeys: stored.evictedKeys,
    };
  }

  const file = resolveScopedCacheTargetFile(
    options.automaticCacheDir,
    options.subDir,
    options.filename,
  );
  file.write(options.bytes);
  return {
    uri: file.uri,
    file,
    evictedKeys: [],
  };
}

export interface DownloadScopedCacheFileOptions {
  readonly automaticCache?: AutomaticFileCache | null;
  readonly automaticCacheDir?: string | null;
  readonly subDir: string;
  readonly filename: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly expectedContentEtag?: string | null;
  readonly fetchImpl?: typeof fetch;
  readonly signal?: AbortSignal;
  /** Optional download progress callback forwarded to `File.downloadFileAsync`. */
  readonly onProgress?: (data: { readonly bytesWritten: number; readonly totalBytes: number }) => void;
  /**
   * When true and no custom `fetchImpl` is passed, streams directly to disk via
   * `File.downloadFileAsync` on cache miss (avoiding JS heap buffering for large
   * attachments) and registers the resulting file in `automaticCache`.
   */
  readonly streamToDisk?: boolean;
  /** Fallback byte size if `File.size` is unavailable in a test double. */
  readonly fallbackSizeBytes?: number;
  readonly mimeType?: string | null;
}

export interface DownloadScopedCacheFileResult {
  readonly status: 'hit' | 'revalidated' | 'downloaded';
  readonly uri: string;
  readonly file: File;
  readonly evictedKeys: readonly string[];
}

let downloadStagingCounter = 0;

function nextStagingFileName(filename: string): string {
  downloadStagingCounter += 1;
  return `.${filename}.part-${Date.now()}-${downloadStagingCounter}`;
}

function makeAbortError(): Error {
  const abortErr = new Error('Download cancelled.');
  abortErr.name = 'AbortError';
  return abortErr;
}

/**
 * Downloads (or revalidates via `If-None-Match` `304`) a remote resource into
 * the shared `2 GiB` LRU automatic file cache when `automaticCache` is wired,
 * or falls back to `File.downloadFileAsync` into the scoped cache directory.
 *
 * Streams into a unique staging file when `File.move` is available so cancelling
 * or failing one download never deletes or corrupts the live cache file being
 * read or downloaded concurrently by another surface (e.g. a Preview).
 */
export async function downloadScopedCacheFile(
  options: DownloadScopedCacheFileOptions,
): Promise<DownloadScopedCacheFileResult> {
  const relativePath = buildScopedCacheRelativePath(options.subDir, options.filename);
  const cacheKey = buildScopedCacheKey(options.subDir, options.filename);

  if (
    options.streamToDisk &&
    !options.fetchImpl &&
    typeof File === 'function' &&
    typeof File.downloadFileAsync === 'function'
  ) {
    if (options.automaticCache) {
      const cached = await options.automaticCache.get(cacheKey, {
        expectedContentEtag: options.expectedContentEtag,
        touch: true,
      });
      if (cached) {
        const file = new File(cached.absolutePath);
        return {
          status: 'hit',
          uri: cached.absolutePath,
          file,
          evictedKeys: [],
        };
      }
    }

    const effectiveDir = options.automaticCache?.automaticCacheDir ?? options.automaticCacheDir;
    const targetFile = resolveScopedCacheTargetFile(effectiveDir, options.subDir, options.filename);
    const stagedCandidate = resolveScopedCacheTargetFile(
      effectiveDir,
      options.subDir,
      nextStagingFileName(options.filename),
    );
    const useStaging = typeof stagedCandidate.move === 'function';
    const downloadDest = useStaging ? stagedCandidate : targetFile;

    if (options.signal?.aborted) {
      throw makeAbortError();
    }
    let downloaded: File;
    try {
      downloaded = await File.downloadFileAsync(options.url, downloadDest, {
        headers: options.headers ? { ...options.headers } : undefined,
        idempotent: true,
        ...(options.onProgress ? { onProgress: options.onProgress } : {}),
        ...(options.signal ? { signal: options.signal } : {}),
      });
    } catch (error) {
      safeDeleteExpoFile(downloadDest);
      throw error;
    }
    if (options.signal?.aborted) {
      safeDeleteExpoFile(downloaded);
      safeDeleteExpoFile(downloadDest);
      throw makeAbortError();
    }

    let finalFile = downloaded;
    if (useStaging) {
      try {
        await downloaded.move(targetFile, { overwrite: true });
        finalFile = targetFile;
      } catch (error) {
        safeDeleteExpoFile(downloaded);
        throw error;
      }
    }

    const sizeBytes =
      typeof finalFile.size === 'number' && finalFile.size > 0
        ? finalFile.size
        : Math.max(0, Math.floor(options.fallbackSizeBytes ?? 0));
    const registered = await registerScopedCacheFile({
      automaticCache: options.automaticCache,
      subDir: options.subDir,
      filename: options.filename,
      sizeBytes,
      contentEtag: options.expectedContentEtag,
      mimeType: options.mimeType,
    });
    return {
      status: 'downloaded',
      uri: finalFile.uri,
      file: finalFile,
      evictedKeys: registered?.evictedKeys ?? [],
    };
  }

  if (options.automaticCache) {
    const result = await options.automaticCache.fetchOrRevalidate({
      cacheKey,
      url: options.url,
      category: options.subDir,
      relativePath,
      headers: options.headers,
      expectedContentEtag: options.expectedContentEtag,
      fetchImpl: options.fetchImpl,
      signal: options.signal,
    });
    if (!('entry' in result)) {
      throw new Error(`Cache download failed with HTTP ${result.httpStatus}`);
    }
    const uri = result.entry.absolutePath;
    const file =
      typeof File === 'function'
        ? new File(uri)
        : ({ uri } as unknown as File);
    return {
      status: result.status,
      uri,
      file,
      evictedKeys: result.evictedKeys,
    };
  }

  const isolatedSubDir = `${options.subDir}/tmp-${Date.now()}-${++downloadStagingCounter}`;
  const targetFile = resolveScopedCacheTargetFile(
    options.automaticCacheDir,
    isolatedSubDir,
    options.filename,
  );
  if (options.signal?.aborted) {
    throw makeAbortError();
  }
  let downloaded: File;
  try {
    downloaded = await File.downloadFileAsync(options.url, targetFile, {
      headers: options.headers ? { ...options.headers } : undefined,
      idempotent: true,
      ...(options.onProgress ? { onProgress: options.onProgress } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  } catch (error) {
    safeDeleteExpoFile(targetFile);
    throw error;
  }
  if (options.signal?.aborted) {
    safeDeleteExpoFile(downloaded);
    safeDeleteExpoFile(targetFile);
    throw makeAbortError();
  }
  return {
    status: 'downloaded',
    uri: downloaded.uri,
    file: downloaded,
    evictedKeys: [],
  };
}

export interface RegisterScopedCacheFileOptions {
  readonly automaticCache?: AutomaticFileCache | null;
  readonly subDir: string;
  readonly filename: string;
  readonly sizeBytes: number;
  readonly contentEtag?: string | null;
  readonly mimeType?: string | null;
}

/**
 * Registers an already-written file inside `<automaticCacheDir>/<subDir>/<filename>`
 * into `automatic_cache_entries` and enforces the shared `2 GiB` LRU budget.
 */
export async function registerScopedCacheFile(
  options: RegisterScopedCacheFileOptions,
): Promise<PutAutomaticCacheFileResult | null> {
  if (!options.automaticCache) {
    return null;
  }
  const relativePath = buildScopedCacheRelativePath(options.subDir, options.filename);
  const cacheKey = buildScopedCacheKey(options.subDir, options.filename);
  return options.automaticCache.registerExistingFile({
    cacheKey,
    relativePath,
    sizeBytes: options.sizeBytes,
    contentEtag: options.contentEtag,
    category: options.subDir,
    mimeType: options.mimeType,
  });
}

export interface RemoveScopedCacheFileOptions {
  readonly automaticCache?: AutomaticFileCache | null;
  readonly subDir: string;
  readonly filename: string;
  readonly file?: File | null;
}

/**
 * Removes a scoped cache file from both the LRU index and disk.
 */
export async function removeScopedCacheFile(
  options: RemoveScopedCacheFileOptions,
): Promise<void> {
  if (options.automaticCache) {
    const cacheKey = buildScopedCacheKey(options.subDir, options.filename);
    await options.automaticCache.remove(cacheKey);
  }
  safeDeleteExpoFile(options.file);
}

/**
 * Best-effort deletion of a temporary scoped file (e.g. exported `.vcf` after
 * the OS share sheet closes).
 */
export function safeDeleteExpoFile(file: File | null | undefined): void {
  if (!file || typeof file.delete !== 'function') {
    return;
  }
  try {
    file.delete();
  } catch {
    // Ignore already-deleted or test-mock files.
  }
}

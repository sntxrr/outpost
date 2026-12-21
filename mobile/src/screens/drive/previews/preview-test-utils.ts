import type {
  AutomaticCacheEntry,
  AutomaticFileCache,
  AvailableOfflineFile,
  FetchOrRevalidateCacheFileInput,
} from '@/storage';

import type { DriveItem } from '../drive-logic';
import type { DrivePreviewEnv } from './drive-file-source';

/** Test doubles shared by the Drive preview suites. */

export function driveFile(id: string, name: string, extra: Partial<DriveItem> = {}): DriveItem {
  return {
    id,
    name,
    kind: 'file',
    path: name,
    size_bytes: 1024,
    modified_at: '2026-12-01T10:00:00Z',
    starred: false,
    hidden: false,
    ...extra,
  } as DriveItem;
}

export interface FakeResponseInit {
  readonly status: number;
  readonly headers?: Record<string, string>;
  readonly body?: Uint8Array | string;
}

export function fakeResponse({ status, headers = {}, body }: FakeResponseInit): Response {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body ?? new Uint8Array();
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name: string) => lower[name.toLowerCase()] ?? null },
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
  } as unknown as Response;
}

/** In-memory `AutomaticFileCache` with the bits the previews use, backed by `disk`. */
export function createFakeCache(disk: Map<string, Uint8Array>) {
  const entries = new Map<string, AutomaticCacheEntry>();
  const dir = 'file:///cache/auto';
  const toEntry = (cacheKey: string, relativePath: string, etag: string, size: number, mime: string | null) => {
    const entry: AutomaticCacheEntry = {
      cacheKey,
      contentEtag: etag,
      category: 'test',
      relativePath,
      absolutePath: `${dir}/${relativePath}`,
      mimeType: mime,
      sizeBytes: size,
      lastAccessedMs: 0,
      accessSeq: 0,
      createdAt: '',
      updatedAt: '',
    };
    entries.set(cacheKey, entry);
    return entry;
  };
  const cache = {
    automaticCacheDir: dir,
    maxBytes: 2 * 1024 * 1024 * 1024,
    get: jest.fn(async (key: string, options?: { expectedContentEtag?: string | null }) => {
      const entry = entries.get(key);
      if (!entry || !disk.has(entry.absolutePath)) return null;
      if (options?.expectedContentEtag && options.expectedContentEtag !== entry.contentEtag) return null;
      return entry;
    }),
    put: jest.fn(async (input: { cacheKey: string; bytes: Uint8Array; contentEtag?: string | null; extension?: string; mimeType?: string | null }) => {
      const rel = `previews/${input.cacheKey.replace(/[^a-z0-9]+/giu, '_')}${input.extension ?? ''}`;
      disk.set(`${dir}/${rel}`, input.bytes);
      return { entry: toEntry(input.cacheKey, rel, input.contentEtag ?? '', input.bytes.length, input.mimeType ?? null), evictedKeys: [] };
    }),
    fetchOrRevalidate: jest.fn(async (input: FetchOrRevalidateCacheFileInput) => {
      const existing = entries.get(input.cacheKey);
      if (existing && input.expectedContentEtag && existing.contentEtag === input.expectedContentEtag) {
        return { status: 'hit' as const, entry: existing, evictedKeys: [] };
      }
      const response = await (input.fetchImpl ?? fetch)(input.url, { method: 'GET', headers: { ...input.headers } });
      if (!response.ok) return { status: 'error' as const, httpStatus: response.status };
      const bytes = new Uint8Array(await response.arrayBuffer());
      const rel = `text/${input.cacheKey.replace(/[^a-z0-9]+/giu, '_')}.txt`;
      disk.set(`${dir}/${rel}`, bytes);
      return {
        status: 'downloaded' as const,
        entry: toEntry(input.cacheKey, rel, response.headers.get('etag') ?? '', bytes.length, null),
        evictedKeys: [],
      };
    }),
    seed(cacheKey: string, relativePath: string, bytes: Uint8Array, etag = '') {
      disk.set(`${dir}/${relativePath}`, bytes);
      return toEntry(cacheKey, relativePath, etag, bytes.length, null);
    },
  };
  return cache;
}

export type FakeCache = ReturnType<typeof createFakeCache>;

export interface FakeEnvOptions {
  readonly offlineFiles?: readonly AvailableOfflineFile[];
  readonly fetchImpl?: jest.Mock;
  readonly instanceUrl?: string | null;
  readonly disk?: Map<string, Uint8Array>;
  readonly downloadToCache?: jest.Mock;
}

export function createFakeEnv(options: FakeEnvOptions = {}) {
  const disk = options.disk ?? new Map<string, Uint8Array>();
  const cache = createFakeCache(disk);
  const fetchImpl = options.fetchImpl ?? jest.fn(async () => fakeResponse({ status: 404 }));
  const downloadToCache =
    options.downloadToCache ??
    jest.fn(async (input: { subDir: string; filename: string; url: string }) => {
      const uri = `${cache.automaticCacheDir}/${input.subDir}/${input.filename}`;
      disk.set(uri, new Uint8Array([1, 2, 3]));
      return { status: 'downloaded' as const, uri, file: { uri }, evictedKeys: [] };
    });
  const env: DrivePreviewEnv = {
    instanceUrl: options.instanceUrl === undefined ? 'https://outpost.example.test' : options.instanceUrl,
    getAccessToken: async () => 'token-123',
    automaticFileCache: cache as unknown as AutomaticFileCache,
    automaticCacheDir: cache.automaticCacheDir,
    availableOfflineDir: 'file:///durable/available-offline',
    offlineFiles: { listFilesForItem: async (itemId: string) => (options.offlineFiles ?? []).filter((f) => f.itemId === itemId) },
    fetchImpl: fetchImpl as unknown as typeof fetch,
    fileOps: {
      exists: (uri: string) => disk.has(uri),
      size: (uri: string) => disk.get(uri)?.length ?? null,
      readPrefix: async (uri: string, max: number) => (disk.get(uri) ?? new Uint8Array()).subarray(0, max),
    },
    downloadToCache: downloadToCache as unknown as DrivePreviewEnv['downloadToCache'],
  };
  return { env, disk, cache, fetchImpl, downloadToCache };
}

export function offlineFile(itemId: string, localRelPath: string, syncStatus: AvailableOfflineFile['syncStatus'] = 'synced'): AvailableOfflineFile {
  return {
    markItemId: itemId,
    itemId,
    localRelPath,
    contentEtag: 'etag-offline',
    byteSize: 3,
    syncStatus,
    updatedAt: '2026-12-01T10:00:00Z',
  };
}

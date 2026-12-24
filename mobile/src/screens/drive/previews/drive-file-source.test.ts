import { File } from 'expo-file-system';

import {
  decodeUtf8Prefix,
  DrivePreviewNeedsConnectionError,
  DriveShareCancelledError,
  driveFileCacheLocation,
  ensureLocalDriveFile,
  hasLocalDriveFile,
  loadDriveImage,
  loadDriveText,
  parseDelimitedRows,
  parseRetryAfterMs,
  resolveDriveMediaSource,
} from './drive-file-source';
import { buildScopedCacheKey, downloadScopedCacheFile } from '@/storage/scoped-cache-file';

import { createFakeEnv, driveFile, fakeResponse, offlineFile } from './preview-test-utils';

jest.mock('expo-file-system', () => {
  const FileMock = jest.fn().mockImplementation((...parts: unknown[]) => {
    const uri = parts
      .map((part) => (typeof part === 'string' ? part : (part as { uri?: string })?.uri ?? ''))
      .join('/');
    return {
      uri,
      size: 12,
      delete: jest.fn(),
      move: jest.fn(async () => undefined),
    };
  });
  Object.assign(FileMock, {
    downloadFileAsync: jest.fn(),
  });
  return { File: FileMock, Directory: jest.fn(), Paths: { cache: 'file:///cache' } };
});

const photo = driveFile('itm_photo', 'Beach.jpg', { size_bytes: 4_000_000 });

describe('Drive preview file source', () => {
  it('serves an Available Offline copy without touching the network', async () => {
    const disk = new Map([['file:///durable/available-offline/photos/Beach.jpg', new Uint8Array([9])]]);
    const { env, fetchImpl, downloadToCache } = createFakeEnv({
      disk,
      offlineFiles: [offlineFile('itm_photo', 'photos/Beach.jpg')],
    });

    await expect(loadDriveImage(env, photo, { variant: 'preview', isOffline: false })).resolves.toEqual({
      status: 'ready',
      uri: 'file:///durable/available-offline/photos/Beach.jpg',
      source: 'offline',
    });
    await expect(ensureLocalDriveFile(env, photo, { isOffline: true })).resolves.toEqual({
      uri: 'file:///durable/available-offline/photos/Beach.jpg',
      source: 'offline',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
    expect(downloadToCache).not.toHaveBeenCalled();
  });

  it('uses the Available Offline copy even for thumbnails, whatever form its stored path takes', async () => {
    const disk = new Map([['file:///durable/available-offline/photos/Beach.jpg', new Uint8Array([9])]]);
    const fetchImpl = jest.fn();
    const { env } = createFakeEnv({
      disk,
      fetchImpl,
      offlineFiles: [offlineFile('itm_photo', 'available-offline/photos/Beach.jpg')],
    });

    await expect(loadDriveImage(env, photo, { variant: 'thumbnail', isOffline: false })).resolves.toEqual({
      status: 'ready',
      uri: 'file:///durable/available-offline/photos/Beach.jpg',
      source: 'offline',
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('asks for hidden items with show_hidden, so dot-files open like any other', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValue(fakeResponse({ status: 200, headers: { 'Content-Type': 'image/png' }, body: new Uint8Array([1]) }));
    const { env } = createFakeEnv({ fetchImpl });
    const hidden = driveFile('itm_dot', '.cover.png', { hidden: true });

    await loadDriveImage(env, hidden, { variant: 'thumbnail', isOffline: false });
    expect(String(fetchImpl.mock.calls[0][0])).toMatch(/\/api\/v1\/drive\/items\/itm_dot\/thumbnail\?show_hidden=true$/u);

    await loadDriveImage(env, photo, { variant: 'thumbnail', isOffline: false });
    expect(String(fetchImpl.mock.calls[1][0])).not.toContain('show_hidden');
  });

  it('skips Available Offline rows whose bytes are not on disk yet', async () => {
    const { env } = createFakeEnv({ offlineFiles: [offlineFile('itm_photo', 'photos/Beach.jpg', 'downloading')] });
    await expect(ensureLocalDriveFile(env, photo, { isOffline: true })).rejects.toBeInstanceOf(
      DrivePreviewNeedsConnectionError,
    );
  });

  it('reports a pending display preview from 202 + Retry-After, then stores it once ready', async () => {
    const fetchImpl = jest
      .fn()
      .mockResolvedValueOnce(fakeResponse({ status: 202, headers: { 'Retry-After': '3' } }))
      .mockResolvedValueOnce(
        fakeResponse({ status: 200, headers: { ETag: '"p1"', 'Content-Type': 'image/jpeg' }, body: new Uint8Array([7, 7]) }),
      );
    const { env, cache, disk } = createFakeEnv({ fetchImpl });

    await expect(loadDriveImage(env, photo, { variant: 'preview', isOffline: false })).resolves.toEqual({
      status: 'pending',
      retryAfterMs: 3000,
    });
    const ready = await loadDriveImage(env, photo, { variant: 'preview', isOffline: false });
    expect(ready).toMatchObject({ status: 'ready', source: 'download' });
    expect(fetchImpl).toHaveBeenLastCalledWith(
      'https://outpost.example.test/api/v1/drive/items/itm_photo/preview',
      expect.objectContaining({ headers: expect.objectContaining({ Authorization: 'Bearer token-123' }) }),
    );
    expect(cache.put).toHaveBeenCalledWith(expect.objectContaining({ cacheKey: 'drive-preview:preview:itm_photo', contentEtag: '"p1"' }));
    expect(disk.get((ready as { uri: string }).uri)).toEqual(new Uint8Array([7, 7]));
  });

  it('revalidates a cached display preview with If-None-Match and reuses it on 304', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fakeResponse({ status: 304 }));
    const { env, cache } = createFakeEnv({ fetchImpl });
    const seeded = cache.seed('drive-preview:preview:itm_photo', 'previews/p.jpg', new Uint8Array([1]), '"p1"');

    await expect(loadDriveImage(env, photo, { variant: 'preview', isOffline: false })).resolves.toEqual({
      status: 'ready',
      uri: seeded.absolutePath,
      source: 'cache',
    });
    expect(fetchImpl.mock.calls[0][1].headers['If-None-Match']).toBe('"p1"');
  });

  it('falls back to the original when the server has no display preview (415)', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fakeResponse({ status: 415 }));
    const { env, downloadToCache } = createFakeEnv({ fetchImpl });

    const result = await loadDriveImage(env, photo, { variant: 'preview', isOffline: false, etag: '"c1"' });
    expect(result).toMatchObject({ status: 'ready', source: 'download' });
    expect(downloadToCache).toHaveBeenCalledWith(
      expect.objectContaining({
        url: 'https://outpost.example.test/api/v1/drive/items/itm_photo/content',
        expectedContentEtag: '"c1"',
        streamToDisk: true,
        ...driveFileCacheLocation(photo),
      }),
    );
  });

  it('offline: uses whatever image is cached and says unavailable otherwise', async () => {
    const fetchImpl = jest.fn();
    const { env, cache } = createFakeEnv({ fetchImpl });
    await expect(loadDriveImage(env, photo, { variant: 'thumbnail', isOffline: true })).resolves.toEqual({ status: 'unavailable' });

    const seeded = cache.seed('drive-preview:thumbnail:itm_photo', 'previews/t.jpg', new Uint8Array([1]));
    await expect(loadDriveImage(env, photo, { variant: 'thumbnail', isOffline: true })).resolves.toMatchObject({
      status: 'ready',
      uri: seeded.absolutePath,
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('keeps the real file name in the cache path so Quick Look and Share see it', () => {
    expect(driveFileCacheLocation(driveFile('itm/1', 'Q4: plan.docx'))).toEqual({
      subDir: 'drive-files/itm_1',
      filename: 'Q4_ plan.docx',
    });
  });

  it('parses Retry-After seconds and dates, clamped to 1–30 s', () => {
    expect(parseRetryAfterMs('0')).toBe(1000);
    expect(parseRetryAfterMs('5')).toBe(5000);
    expect(parseRetryAfterMs('600')).toBe(30_000);
    expect(parseRetryAfterMs(new Date(10_000).toUTCString(), 4_000)).toBe(6000);
    expect(parseRetryAfterMs(null)).toBe(2000);
  });

  it('requests only the bounded prefix of a truncated text file with Range', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fakeResponse({ status: 206, body: 'hello wor' }));
    const { env } = createFakeEnv({ fetchImpl });
    const log = driveFile('itm_log', 'server.log', { size_bytes: 50_000_000 });

    const result = await loadDriveText(env, log, { isOffline: false, truncated: true, maxPreviewBytes: 9 });
    expect(result).toEqual({ text: 'hello wor', truncated: true, shownBytes: 9 });
    expect(fetchImpl.mock.calls[0][1].headers.Range).toBe('bytes=0-8');
  });

  it('reads offline text from the device and flags a long file as truncated', async () => {
    const disk = new Map([['file:///durable/available-offline/a.txt', new TextEncoder().encode('abcdef')]]);
    const { env, fetchImpl } = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_txt', 'a.txt')] });
    const result = await loadDriveText(env, driveFile('itm_txt', 'a.txt'), { isOffline: true, maxPreviewBytes: 4 });
    expect(result).toEqual({ text: 'abcd', truncated: true, shownBytes: 4, contentEtag: 'etag-offline' });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('offline: keeps the truncation notice for a cached prefix of a long file', async () => {
    const fetchImpl = jest.fn().mockResolvedValue(fakeResponse({ status: 206, body: 'hello wor' }));
    const { env } = createFakeEnv({ fetchImpl });
    const log = driveFile('itm_log', 'server.log', { size_bytes: 50_000_000 });

    await loadDriveText(env, log, { isOffline: false, truncated: true, maxPreviewBytes: 9 });
    await expect(loadDriveText(env, log, { isOffline: true, truncated: true, maxPreviewBytes: 9 })).resolves.toEqual({
      text: 'hello wor',
      truncated: true,
      shownBytes: 9,
    });
    // A different cap never reuses that prefix as if it were the whole file.
    await expect(loadDriveText(env, log, { isOffline: true, truncated: true, maxPreviewBytes: 20 })).rejects.toBeInstanceOf(
      DrivePreviewNeedsConnectionError,
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('offline: falls back to a whole copy kept from an earlier open or Share', async () => {
    const { env, cache } = createFakeEnv();
    const notes = driveFile('itm_md', 'notes.txt', { size_bytes: 5 });
    const { subDir, filename } = driveFileCacheLocation(notes);
    cache.seed(buildScopedCacheKey(subDir, filename), `${subDir}/${filename}`, new TextEncoder().encode('hello'));

    await expect(loadDriveText(env, notes, { isOffline: true })).resolves.toEqual({
      text: 'hello',
      truncated: false,
      shownBytes: 5,
    });
  });

  it('never shows half of a multi-byte character at the cut', () => {
    const bytes = new TextEncoder().encode('añb€');
    expect(decodeUtf8Prefix(bytes.subarray(0, 2))).toBe('a');
    expect(decodeUtf8Prefix(bytes.subarray(0, 6))).toBe('añb');
    expect(decodeUtf8Prefix(bytes)).toBe('añb€');
  });

  it('streams media from /content with a Bearer header, or plays the local copy', async () => {
    const { env } = createFakeEnv();
    const song = driveFile('itm_song', 'Song.mp3');
    await expect(resolveDriveMediaSource(env, song, { isOffline: false })).resolves.toEqual({
      uri: 'https://outpost.example.test/api/v1/drive/items/itm_song/content',
      local: false,
      headers: expect.objectContaining({ Authorization: 'Bearer token-123' }),
    });
    await expect(resolveDriveMediaSource(env, song, { isOffline: true })).rejects.toBeInstanceOf(
      DrivePreviewNeedsConnectionError,
    );

    const disk = new Map([['file:///durable/available-offline/Song.mp3', new Uint8Array([1])]]);
    const offline = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_song', 'Song.mp3')] });
    await expect(resolveDriveMediaSource(offline.env, song, { isOffline: true })).resolves.toEqual({
      uri: 'file:///durable/available-offline/Song.mp3',
      local: true,
    });
  });

  it('parses CSV and TSV with quoted fields and a row cap', () => {
    expect(parseDelimitedRows('name,notes\n"Lin, Maya","said ""hi""\nthen left"\r\nBo,ok\n')).toEqual([
      ['name', 'notes'],
      ['Lin, Maya', 'said "hi"\nthen left'],
      ['Bo', 'ok'],
    ]);
    expect(parseDelimitedRows('a\tb\nc\td\ne\tf', 'tab', 2)).toEqual([
      ['a', 'b'],
      ['c', 'd'],
    ]);
  });

  it('reports local availability, forwards progress/signal, cleans up temp files on non-LRU download, and throws DriveShareCancelledError on abort', async () => {
    const fileItem = driveFile('itm_vid', 'Demo.mp4', { size_bytes: 1000 });
    const progressEvents: { bytesWritten: number; totalBytes: number }[] = [];
    const deleteSpy = jest.fn();
    const downloadToCache = jest.fn(async (input: {
      subDir: string;
      filename: string;
      onProgress?: (p: { bytesWritten: number; totalBytes: number }) => void;
      signal?: AbortSignal;
    }) => {
      input.onProgress?.({ bytesWritten: 500, totalBytes: 1000 });
      if (input.signal?.aborted) {
        const err = new Error('Aborted');
        err.name = 'AbortError';
        throw err;
      }
      input.onProgress?.({ bytesWritten: 1000, totalBytes: 1000 });
      return {
        status: 'downloaded' as const,
        uri: `file:///tmp/${input.subDir}/${input.filename}`,
        file: { uri: `file:///tmp/${input.subDir}/${input.filename}`, delete: deleteSpy },
        evictedKeys: [],
      };
    });

    const { env } = createFakeEnv({ downloadToCache });
    expect(await hasLocalDriveFile(env, fileItem)).toBe(false);

    // Without automaticFileCache, cleanup deletes the temporary downloaded file.
    const noCacheEnv = { ...env, automaticFileCache: null };
    const result = await ensureLocalDriveFile(noCacheEnv, fileItem, {
      isOffline: false,
      onProgress: (p) => progressEvents.push(p),
    });
    expect(progressEvents).toEqual([
      { bytesWritten: 500, totalBytes: 1000 },
      { bytesWritten: 1000, totalBytes: 1000 },
    ]);
    expect(typeof result.cleanup).toBe('function');
    result.cleanup?.();
    expect(deleteSpy).toHaveBeenCalledTimes(1);

    // Aborted download throws DriveShareCancelledError.
    const controller = new AbortController();
    controller.abort();
    await expect(
      ensureLocalDriveFile(env, fileItem, { isOffline: false, signal: controller.signal }),
    ).rejects.toBeInstanceOf(DriveShareCancelledError);

    // Available Offline copy reports locally available and never has temp cleanup.
    const disk = new Map([['file:///durable/available-offline/Demo.mp4', new Uint8Array([1, 2])]]);
    const offline = createFakeEnv({ disk, offlineFiles: [offlineFile('itm_vid', 'Demo.mp4')] });
    expect(await hasLocalDriveFile(offline.env, fileItem)).toBe(true);
    const localOffline = await ensureLocalDriveFile(offline.env, fileItem, { isOffline: true });
    expect(localOffline.cleanup).toBeUndefined();
  });

  it('stages streamToDisk downloads into a unique .part file so cancelling never deletes or evicts the live target cache file', async () => {
    const removeSpy = jest.fn(async () => undefined);
    const fakeCache = {
      automaticCacheDir: 'file:///cache/auto',
      get: jest.fn(async () => null),
      remove: removeSpy,
      registerExistingFile: jest.fn(async () => ({ evictedKeys: [] })),
    };
    const downloadMock = (File as unknown as { downloadFileAsync: jest.Mock }).downloadFileAsync;
    let downloadedDest: { uri: string; delete: jest.Mock } | undefined;
    downloadMock.mockImplementationOnce(async (_url: string, dest: { uri: string; delete: jest.Mock }) => {
      downloadedDest = dest;
      const err = new Error('Cancelled');
      err.name = 'AbortError';
      throw err;
    });

    const controller = new AbortController();
    await expect(
      downloadScopedCacheFile({
        automaticCache: fakeCache as unknown as Parameters<typeof downloadScopedCacheFile>[0]['automaticCache'],
        automaticCacheDir: 'file:///cache/auto',
        subDir: 'drive-files/itm_1',
        filename: 'Report.pdf',
        url: 'https://outpost.example.test/api/v1/drive/items/itm_1/content',
        streamToDisk: true,
        signal: controller.signal,
      }),
    ).rejects.toThrow('Cancelled');

    // Download targeted a unique .part staging file and only that staging file was deleted.
    expect(downloadedDest?.uri).toContain('.Report.pdf.part-');
    expect(downloadedDest?.delete).toHaveBeenCalledTimes(1);
    // Live cache entry for Report.pdf was NOT evicted.
    expect(removeSpy).not.toHaveBeenCalled();
  });
});

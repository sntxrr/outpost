import { describe, expect, it } from 'vitest';
import { parentFolder, shareAPIURL, sharePageURL, withShareVersion } from './paths';
import { createFolderShareSource, createSingleFileShareSource } from './preview-source';

describe('Public Share Link paths and PreviewSource', () => {
  it('appends version query parameters cleanly to root and path-scoped share URLs', () => {
    expect(withShareVersion('/api/v1/public/shares/tok/content', '"abc+1"')).toBe(
      '/api/v1/public/shares/tok/content?version=%22abc%2B1%22',
    );
    expect(withShareVersion(shareAPIURL('tok', 'preview', 'Notes/Large & bright.png'), '"etag-1"')).toBe(
      '/api/v1/public/shares/tok/preview?path=Notes%2FLarge+%26+bright.png&version=%22etag-1%22',
    );
    expect(sharePageURL('tok', 'Field trip/Journal.md', 'file')).toBe(
      '/s/tok?file=Field+trip%2FJournal.md',
    );
    expect(parentFolder('Field trip/Journal.md')).toBe('Field trip');
    expect(parentFolder('Plan.md')).toBe('');
  });

  it('builds a single-file PreviewSource with anchor download, no cache retention, and versioned media/derived URLs', () => {
    const source = createSingleFileShareSource(
      'tok-1',
      '/api/v1/public/shares/tok-1/download',
      async () => {},
    );
    const item = { id: 'tok-1', name: 'Report.pdf', size_bytes: 1234 };

    expect(source.downloadMode).toBe('anchor');
    expect(source.queryOptions).toEqual({
      gcTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    });
    expect(source.contentURL(item)).toBe('/api/v1/public/shares/tok-1/content');
    expect(source.mediaURL(item, '"v1"')).toBe('/api/v1/public/shares/tok-1/content?version=%22v1%22');
    expect(source.downloadURL(item)).toBe('/api/v1/public/shares/tok-1/download');
    expect(source.derivedImageURL?.(item, 'preview', '"v1"')).toBe(
      '/api/v1/public/shares/tok-1/preview?version=%22v1%22',
    );
    expect(source.derivedImageURL?.(item, 'thumbnail', '"v1"')).toBe(
      '/api/v1/public/shares/tok-1/thumbnail?version=%22v1%22',
    );
  });

  it('builds a folder PreviewSource that scopes content, media, download, and derived preview URLs by relative path', () => {
    const source = createFolderShareSource('tok-2', async () => {});
    const item = {
      id: 'Field trip/Large & bright.png',
      name: 'Large & bright.png',
      size_bytes: 9999,
      path: 'Field trip/Large & bright.png',
    };

    expect(source.downloadMode).toBe('anchor');
    expect(source.queryOptions).toEqual({
      gcTime: 0,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
    });
    expect(source.contentURL(item)).toBe('/api/v1/public/shares/tok-2/content?path=Field+trip%2FLarge+%26+bright.png');
    expect(source.mediaURL(item, '"v2"')).toBe(
      '/api/v1/public/shares/tok-2/content?path=Field+trip%2FLarge+%26+bright.png&version=%22v2%22',
    );
    expect(source.downloadURL(item)).toBe('/api/v1/public/shares/tok-2/download?path=Field+trip%2FLarge+%26+bright.png');
    expect(source.derivedImageURL?.(item, 'preview', '"v2"')).toBe(
      '/api/v1/public/shares/tok-2/preview?path=Field+trip%2FLarge+%26+bright.png&version=%22v2%22',
    );
  });
});

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import { createAutomaticFileCache, openMobileStorage } from '../storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from '../storage/node-sqlite-adapter';
import {
  AuthorizedImage,
  clearAuthorizedImageCache,
  evictAuthorizedImageCache,
  resolveAuthorizedImageTarget,
  sanitizeSvgXml,
} from './AuthorizedImage';

describe('AuthorizedImage (Spec #13 & #1111)', () => {
  beforeEach(() => {
    clearAuthorizedImageCache();
  });

  it('resolves relative API paths against instanceUrl and marks Bearer auth required', () => {
    expect(
      resolveAuthorizedImageTarget('/api/v1/contacts/cnt_1/photo', 'https://mail.outpost.test/app'),
    ).toEqual({
      url: 'https://mail.outpost.test/api/v1/contacts/cnt_1/photo',
      requiresAuth: true,
    });
    expect(
      resolveAuthorizedImageTarget('data:image/png;base64,AAAA', 'https://mail.outpost.test'),
    ).toEqual({
      url: 'data:image/png;base64,AAAA',
      requiresAuth: false,
    });
  });

  it('fetches Bearer-protected relative API images with Authorization header and caches data URI', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const fetchMock = jest.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => ({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null),
      },
      arrayBuffer: async () => pngBytes.buffer,
    })) as unknown as typeof fetch;

    await render(
      <AuthorizedImage
        testID="auth-contact-photo"
        uri="/api/v1/contacts/cnt_42/photo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'secret-bearer-token'}
        fetchImpl={fetchMock}
        fallback={<Text testID="auth-fallback">AL</Text>}
      />,
    );

    await waitFor(() => {
      const img = screen.getByTestId('auth-contact-photo');
      expect(img.props.source).toEqual({ uri: 'data:image/png;base64,iVBORw==' });
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [calledUrl, calledInit] = (fetchMock as jest.Mock).mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe('https://outpost.example.test/api/v1/contacts/cnt_42/photo');
    expect((calledInit.headers as Record<string, string>).Authorization).toBe(
      'Bearer secret-bearer-token',
    );
  });

  it('detects image/svg+xml BIMI logo responses and renders natively via SvgXml instead of Image', async () => {
    const svgSource =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">' +
      '<circle cx="32" cy="32" r="28" fill="#1d4ed8"/>' +
      '</svg>';
    const svgBytes = new TextEncoder().encode(svgSource);
    const fetchMock = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? 'image/svg+xml; charset=utf-8' : null,
      },
      arrayBuffer: async () => svgBytes.buffer,
    })) as unknown as typeof fetch;

    const view = await render(
      <AuthorizedImage
        testID="bimi-svg-logo"
        uri="/api/v1/mail/messages/msg_bimi_1/bimi-logo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'tok-bimi'}
        fetchImpl={fetchMock}
        style={{ width: 36, height: 36 }}
        accessibilityLabel="Verified BIMI logo for Acme"
        fallback={<Text testID="bimi-fallback">AC</Text>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('bimi-svg-logo')).toBeTruthy();
    });

    // Must render via react-native-svg (RNSVGSvgView), never React Native <Image>.
    const serialized = JSON.stringify(view.toJSON());
    expect(serialized).not.toContain('"type":"Image"');
    const svgNode = screen.getByTestId('bimi-svg-logo');
    expect(svgNode.type).toBe('RNSVGSvgView');
    expect(screen.queryByTestId('bimi-fallback')).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('sanitizes dangerous SVG markup and falls back cleanly on malformed or non-SVG payloads', async () => {
    expect(sanitizeSvgXml('not svg at all')).toBeNull();
    expect(sanitizeSvgXml('<html><body>hi</body></html>')).toBeNull();
    expect(sanitizeSvgXml('<svg><circle cx="1" cy="1"')).toBeNull();
    const cleaned = sanitizeSvgXml(
      '<svg width="48" height="48" onload="alert(1)"><script>alert(1)</script><rect width="48" height="48" fill="#000"/></svg>',
    );
    expect(cleaned).not.toBeNull();
    expect(cleaned).not.toContain('<script');
    expect(cleaned).not.toContain('onload');
    expect(cleaned).toContain('viewBox="0 0 48 48"');

    const badBytes = new TextEncoder().encode('<svg><unclosed></svg>');
    const fetchMock = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/svg+xml' : null),
      },
      arrayBuffer: async () => badBytes.buffer,
    })) as unknown as typeof fetch;

    await render(
      <AuthorizedImage
        testID="malformed-bimi-logo"
        uri="/api/v1/mail/messages/msg_bad_svg/bimi-logo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'tok-bimi'}
        fetchImpl={fetchMock}
        fallback={<Text testID="malformed-fallback">FB</Text>}
      />,
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('malformed-fallback')).toBeTruthy();
    });
    expect(screen.queryByTestId('malformed-bimi-logo')).toBeNull();
  });

  it('evicts cached Contact photo URLs and triggers mounted AuthorizedImage instances to re-fetch', async () => {
    const firstBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const updatedBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    let callCount = 0;

    const fetchMock = jest.fn(async () => {
      callCount += 1;
      const bytes = callCount === 1 ? firstBytes : updatedBytes;
      const mime = callCount === 1 ? 'image/png' : 'image/jpeg';
      return {
        ok: true,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'content-type' ? mime : null),
        },
        arrayBuffer: async () => bytes.buffer,
      };
    }) as unknown as typeof fetch;

    await render(
      <AuthorizedImage
        testID="evictable-photo"
        uri="/api/v1/contacts/cnt_99/photo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'tok-1'}
        fetchImpl={fetchMock}
        fallback={<Text testID="evict-fallback">ML</Text>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('evictable-photo').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Evict by relative path (without requiring instanceUrl) and verify mounted image re-fetches.
    await act(async () => {
      evictAuthorizedImageCache('/api/v1/contacts/cnt_99/photo');
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('evictable-photo').props.source).toEqual({
        uri: 'data:image/jpeg;base64,/9j/4A==',
      });
    });
  });

  it('scopes cache eviction per key so evicting Contact A does not re-fetch an unrelated failed avatar', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const callsByUrl: Record<string, number> = {};

    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      const key = String(url);
      callsByUrl[key] = (callsByUrl[key] ?? 0) + 1;
      if (key.includes('cnt_b')) {
        return {
          ok: false,
          status: 404,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: true,
        headers: {
          get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null),
        },
        arrayBuffer: async () => pngBytes.buffer,
      };
    }) as unknown as typeof fetch;

    await render(
      <>
        <AuthorizedImage
          testID="photo-a"
          uri="/api/v1/contacts/cnt_a/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={fetchMock}
          fallback={<Text testID="fallback-a">AA</Text>}
        />
        <AuthorizedImage
          testID="photo-b"
          uri="/api/v1/contacts/cnt_b/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={fetchMock}
          fallback={<Text testID="fallback-b">BB</Text>}
        />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('photo-a')).toBeTruthy();
      expect(screen.getByTestId('fallback-b')).toBeTruthy();
    });
    expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_a/photo']).toBe(1);
    expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_b/photo']).toBe(1);

    await act(async () => {
      evictAuthorizedImageCache('/api/v1/contacts/cnt_a/photo');
    });

    await waitFor(() => {
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_a/photo']).toBe(2);
    });
    // Contact B was not evicted, so its failed state must not re-fetch.
    expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_b/photo']).toBe(1);
  });

  it('renders realistic BIMI SVG Tiny PS with iso-8859-1 XML encoding, defs/linearGradient, title, and xmlns:xlink', async () => {
    // Include raw ISO-8859-1 copyright byte 0xA9 inside <title> (invalid UTF-8, valid Latin-1).
    const prefix =
      '<?xml version="1.0" encoding="iso-8859-1"?>\n' +
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" ' +
      'version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100">' +
      '<title>Apple ';
    const suffix =
      ' Brand Mark</title>' +
      '<defs><linearGradient id="g1" x1="0" y1="0" x2="1" y2="1">' +
      '<stop offset="0%" stop-color="#111827"/><stop offset="100%" stop-color="#4b5563"/>' +
      '</linearGradient></defs>' +
      '<rect width="100" height="100" rx="20" fill="url(#g1)"/>' +
      '<path d="M30 65 L50 28 L70 65 Z" fill="#ffffff"/>' +
      '</svg>';

    const latin1Bytes = new Uint8Array(prefix.length + 1 + suffix.length);
    for (let i = 0; i < prefix.length; i += 1) {
      latin1Bytes[i] = prefix.charCodeAt(i);
    }
    latin1Bytes[prefix.length] = 0xa9; // © in ISO-8859-1
    for (let i = 0; i < suffix.length; i += 1) {
      latin1Bytes[prefix.length + 1 + i] = suffix.charCodeAt(i);
    }

    const fetchMock = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) =>
          name.toLowerCase() === 'content-type' ? 'image/svg+xml; charset=iso-8859-1' : null,
      },
      arrayBuffer: async () => latin1Bytes.buffer,
    })) as unknown as typeof fetch;

    const view = await render(
      <AuthorizedImage
        testID="bimi-tiny-ps-logo"
        uri="/api/v1/mail/messages/msg_apple_bimi/bimi-logo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'tok-bimi'}
        fetchImpl={fetchMock}
        style={{ width: 36, height: 36 }}
        fallback={<Text testID="bimi-tiny-ps-fallback">AP</Text>}
      />,
    );

    await waitFor(() => {
      const svgNode = screen.getByTestId('bimi-tiny-ps-logo');
      expect(svgNode.type).toBe('RNSVGSvgView');
    });
    expect(screen.queryByTestId('bimi-tiny-ps-fallback')).toBeNull();
    expect(JSON.stringify(view.toJSON())).not.toContain('"type":"Image"');
  });

  it('stores large raster images in AutomaticFileCache and revalidates with If-None-Match 304 after memory cache clears', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-auth-img-lru-'));
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_img' },
      driver: createNodeSqliteDriver(),
      filesystem,
    });

    try {
      const lru = createAutomaticFileCache({
        cacheStore: storage.cache,
        automaticCacheDir: storage.layout.automaticCacheDir,
        filesystem,
        binaryFiles,
        maxBytes: 1024 * 1024,
      });

      // Exceed INLINE_DATA_URI_MAX_BYTES (256 KiB) so AuthorizedImage persists to the LRU disk cache.
      const largePng = new Uint8Array(260 * 1024).fill(0x42);
      const receivedIfNoneMatch: (string | null)[] = [];
      const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        const inm = headers.get('if-none-match');
        receivedIfNoneMatch.push(inm);
        if (inm === '"photo-v1"') {
          return {
            ok: false,
            status: 304,
            headers: { get: (n: string) => (n.toLowerCase() === 'etag' ? '"photo-v1"' : null) },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get: (n: string) => {
              const lower = n.toLowerCase();
              if (lower === 'content-type') return 'image/jpeg';
              if (lower === 'etag') return '"photo-v1"';
              return null;
            },
          },
          arrayBuffer: async () => largePng.buffer,
        };
      }) as unknown as typeof fetch;

      const first = await render(
        <AuthorizedImage
          testID="large-lru-photo"
          uri="/api/v1/contacts/cnt_large/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-lru'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="large-fallback">LG</Text>}
        />,
      );

      let firstUri = '';
      await waitFor(() => {
        const src = screen.getByTestId('large-lru-photo').props.source as { uri: string };
        expect(src.uri).toContain('auth-images/');
        firstUri = src.uri;
      });
      expect(receivedIfNoneMatch).toEqual([null]);
      await first.unmount();

      // Simulate cold restart by clearing the in-memory URL cache while keeping the LRU disk cache.
      clearAuthorizedImageCache();

      const second = await render(
        <AuthorizedImage
          testID="large-lru-photo-2"
          uri="/api/v1/contacts/cnt_large/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-lru'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="large-fallback-2">LG</Text>}
        />,
      );

      await waitFor(() => {
        const src = screen.getByTestId('large-lru-photo-2').props.source as { uri: string };
        expect(src.uri).toBe(firstUri);
      });
      expect(receivedIfNoneMatch).toEqual([null, '"photo-v1"']);
      await second.unmount();
    } finally {
      await storage.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

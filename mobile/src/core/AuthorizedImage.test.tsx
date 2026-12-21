import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';
import type { XmlProps } from 'react-native-svg';

import { DEFAULT_MOBILE_PROTOCOL_REVISION } from '../../modules/outpost-auth-store/src/types';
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
  notifyAuthorizedImageAuthRefreshed,
  resolveAuthorizedImageTarget,
  sanitizeSvgXml,
} from './AuthorizedImage';
import {
  getEvictionOnlyVersionForUrl,
  getRetryVersionForUrl,
} from './authorized-image-cache';
import { MOBILE_PROTOCOL_HEADER, createHostHttpScheduler, createPrioritizedHostFetch } from './http';
import { MobileRuntimeProvider, type MobileRuntimeContextValue } from './mobile-runtime-context';
import { RootProviders, createRuntimeApiFetch } from './root-providers';
import { createInstanceReachabilityTracker } from '../sync';
import type { AuthSignOutController } from '../auth';

let mockSvgXmlOverride: ((props: XmlProps) => React.ReactNode) | null = null;

jest.mock('react-native-svg', () => {
  const actual = jest.requireActual('react-native-svg');
  return {
    __esModule: true,
    ...actual,
    SvgXml: (props: XmlProps) =>
      mockSvgXmlOverride ? mockSvgXmlOverride(props) : actual.SvgXml(props),
  };
});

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

  it('invokes fallback and onError when SvgXml reports an error or throws during render, and rejects empty SVGs', async () => {
    expect(sanitizeSvgXml('<svg xmlns="http://www.w3.org/2000/svg"></svg>')).toBeNull();
    expect(
      sanitizeSvgXml('<svg xmlns="http://www.w3.org/2000/svg"><title>Only title</title></svg>'),
    ).toBeNull();
    expect(
      sanitizeSvgXml('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'),
    ).toBeNull();
    expect(
      sanitizeSvgXml(
        '<svg xmlns="http://www.w3.org/2000/svg"><linearGradient id="g"><stop offset="0%"/></linearGradient><clipPath id="c"/></svg>',
      ),
    ).toBeNull();

    const validSvgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#2f4a3c"/></svg>',
    );
    const fetchMock = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/svg+xml' : null),
      },
      arrayBuffer: async () => validSvgBytes.buffer,
    })) as unknown as typeof fetch;

    // 1. SvgXml calls its onError prop during parse/render -> fallback renders AND parent onError fires.
    const onErrorFromCallback = jest.fn();
    mockSvgXmlOverride = (props) => {
      props.onError?.(new Error('Invalid SVG path syntax'));
      return null;
    };

    try {
      const view1 = await render(
        <AuthorizedImage
          testID="broken-svg-callback"
          uri="/api/v1/mail/messages/msg_svg_cb_err/bimi-logo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          fetchImpl={fetchMock}
          onError={onErrorFromCallback}
          fallback={<Text testID="broken-svg-callback-fallback">CR</Text>}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('broken-svg-callback-fallback')).toBeTruthy();
        expect(onErrorFromCallback).toHaveBeenCalledTimes(1);
      });
      expect(screen.queryByTestId('broken-svg-callback')).toBeNull();
      await view1.unmount();

      // 2. SvgXml throws synchronously during render -> error boundary catches it, renders fallback, fires onError.
      clearAuthorizedImageCache();
      const consoleErrorSpy = jest.spyOn(console, 'error').mockImplementation(() => undefined);
      const onErrorFromThrow = jest.fn();
      mockSvgXmlOverride = () => {
        throw new Error('Native SVG gradient crash');
      };

      try {
        const view2 = await render(
          <AuthorizedImage
            testID="broken-svg-throw"
            uri="/api/v1/mail/messages/msg_svg_throw_err/bimi-logo"
            instanceUrl="https://outpost.example.test"
            getAccessToken={async () => 'tok-bimi'}
            fetchImpl={fetchMock}
            onError={onErrorFromThrow}
            fallback={<Text testID="broken-svg-throw-fallback">CR</Text>}
          />,
        );
        await waitFor(() => {
          expect(screen.getByTestId('broken-svg-throw-fallback')).toBeTruthy();
          expect(onErrorFromThrow).toHaveBeenCalledTimes(1);
        });
        expect(screen.queryByTestId('broken-svg-throw')).toBeNull();
        await view2.unmount();
      } finally {
        consoleErrorSpy.mockRestore();
      }
    } finally {
      mockSvgXmlOverride = null;
    }
  });

  it('persists verified BIMI SVGs in the 2 GiB LRU AutomaticFileCache and serves them on 304 revalidation and offline restarts', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-auth-bimi-lru-'));
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_bimi' },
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

      const prefix =
        '<?xml version="1.0" encoding="iso-8859-1"?>' +
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120"><title>Cedar ';
      const suffix =
        ' Roasters</title><script>alert(1)</script><rect width="120" height="120" fill="#2f4a3c"/></svg>';
      const latin1Svg = new Uint8Array(prefix.length + 1 + suffix.length);
      for (let i = 0; i < prefix.length; i += 1) latin1Svg[i] = prefix.charCodeAt(i);
      latin1Svg[prefix.length] = 0xa9;
      for (let i = 0; i < suffix.length; i += 1) latin1Svg[prefix.length + 1 + i] = suffix.charCodeAt(i);

      let mode: 'online' | 'revalidate304' | 'offline' | 'server503' = 'online';
      const receivedIfNoneMatch: (string | null)[] = [];
      const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        receivedIfNoneMatch.push(headers.get('if-none-match'));
        if (mode === 'offline') {
          throw new Error('Network request failed');
        }
        if (mode === 'server503') {
          return {
            ok: false,
            status: 503,
            headers: { get: () => null },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        if (mode === 'revalidate304') {
          return {
            ok: false,
            status: 304,
            headers: { get: (n: string) => (n.toLowerCase() === 'etag' ? '"bimi-cedar-v1"' : null) },
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        return {
          ok: true,
          status: 200,
          headers: {
            get: (n: string) => {
              const lower = n.toLowerCase();
              if (lower === 'content-type') return 'image/svg+xml; charset=iso-8859-1';
              if (lower === 'etag') return '"bimi-cedar-v1"';
              return null;
            },
          },
          arrayBuffer: async () => latin1Svg.buffer,
        };
      }) as unknown as typeof fetch;

      const bimiUri = '/api/v1/mail/messages/msg_cedar_lru/bimi-logo?v=cedar1';

      // 1. Initial online fetch persists sanitized UTF-8 SVG in LRU cache.
      const first = await render(
        <AuthorizedImage
          testID="bimi-lru-1"
          uri={bimiUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="bimi-lru-fallback-1">CR</Text>}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('bimi-lru-1').type).toBe('RNSVGSvgView');
      });
      const usage = await lru.getUsage();
      expect(usage.entryCount).toBe(1);
      expect(usage.totalBytes).toBeGreaterThan(0);

      // Stored disk bytes must be sanitized UTF-8 (no <script>, valid © UTF-8).
      const files = await filesystem.listFiles?.(storage.layout.automaticCacheDir);
      expect(files?.length).toBe(1);
      const diskBytes = await binaryFiles.readBytes(path.join(storage.layout.automaticCacheDir, files![0]!));
      const diskText = new TextDecoder('utf-8').decode(diskBytes!);
      expect(diskText).not.toContain('<script');
      expect(diskText).toContain('Cedar © Roasters');
      await first.unmount();

      // 2. Cold restart + 304 revalidation serves cached BIMI SVG from LRU disk cache.
      clearAuthorizedImageCache();
      mode = 'revalidate304';
      const second = await render(
        <AuthorizedImage
          testID="bimi-lru-2"
          uri={bimiUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="bimi-lru-fallback-2">CR</Text>}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('bimi-lru-2').type).toBe('RNSVGSvgView');
      });
      expect(receivedIfNoneMatch).toEqual([null, '"bimi-cedar-v1"']);
      await second.unmount();

      // 3. Cold restart while offline serves cached BIMI SVG from LRU disk cache without fallback.
      clearAuthorizedImageCache();
      mode = 'offline';
      const third = await render(
        <AuthorizedImage
          testID="bimi-lru-3"
          uri={bimiUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="bimi-lru-fallback-3">CR</Text>}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('bimi-lru-3').type).toBe('RNSVGSvgView');
      });
      expect(screen.queryByTestId('bimi-lru-fallback-3')).toBeNull();
      await third.unmount();

      // 4. Cold restart hitting a transient 503 serves the verified LRU disk copy instead of blanking.
      clearAuthorizedImageCache();
      mode = 'server503';
      const fourth = await render(
        <AuthorizedImage
          testID="bimi-lru-4"
          uri={bimiUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="bimi-lru-fallback-4">CR</Text>}
        />,
      );
      await waitFor(() => {
        expect(screen.getByTestId('bimi-lru-4').type).toBe('RNSVGSvgView');
      });
      expect(screen.queryByTestId('bimi-lru-fallback-4')).toBeNull();
      await fourth.unmount();
    } finally {
      await storage.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('retries once on 401 via refreshSession, cancels the 401 body to free HostHttpScheduler slots, and does not loop on repeated 401', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1, reservedCriticalSlotsPerHost: 0 });
    const receivedAuthHeaders: (string | null)[] = [];
    let bodyCancelledCount = 0;

    const rawFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers = new Headers(
        typeof input !== 'string' && !(input instanceof URL) ? input.headers : init?.headers,
      );
      const auth = headers.get('authorization');
      receivedAuthHeaders.push(auth);
      if (auth === 'Bearer expired-token') {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"title":"Unauthorized"}'));
          },
          cancel() {
            bodyCancelledCount += 1;
          },
        });
        return new Response(body, {
          status: 401,
          headers: { 'Content-Type': 'application/json' },
        });
      }
      return new Response(pngBytes, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const prioritizedFetch = createPrioritizedHostFetch({
      scheduler,
      baseFetch: rawFetch,
      unreadBodyReleaseMs: 30_000,
    });

    const refreshSession = jest.fn(async () => ({
      status: 'ok' as const,
      accessToken: 'fresh-token',
      accessExpiresAt: '2026-12-22T00:00:00Z',
    }));

    const view = await render(
      <AuthorizedImage
        testID="retry-401-photo"
        uri="/api/v1/contacts/cnt_401/photo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'expired-token'}
        refreshSession={refreshSession}
        fetchImpl={prioritizedFetch}
        fallback={<Text testID="retry-401-fallback">AL</Text>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('retry-401-photo').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });

    expect(refreshSession).toHaveBeenCalledTimes(1);
    expect(receivedAuthHeaders).toEqual(['Bearer expired-token', 'Bearer fresh-token']);
    expect(bodyCancelledCount).toBe(1);
    expect(scheduler.getHostStats('outpost.example.test')).toEqual({
      active: 0,
      activeBackground: 0,
      queued: 0,
    });
    await view.unmount();

    // Repeated 401 after refresh stops after one retry and frees the scheduler slot immediately.
    clearAuthorizedImageCache();
    let double401Cancels = 0;
    const always401Raw = jest.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('{"title":"Still unauthorized"}'));
        },
        cancel() {
          double401Cancels += 1;
        },
      });
      return new Response(body, { status: 401 });
    }) as unknown as typeof fetch;
    const always401Prioritized = createPrioritizedHostFetch({
      scheduler,
      baseFetch: always401Raw,
      unreadBodyReleaseMs: 30_000,
    });
    const refreshOnce = jest.fn(async () => ({
      status: 'ok' as const,
      accessToken: 'still-bad-token',
      accessExpiresAt: '2026-12-22T00:00:00Z',
    }));

    const view2 = await render(
      <AuthorizedImage
        testID="double-401-photo"
        uri="/api/v1/contacts/cnt_401_twice/photo"
        instanceUrl="https://outpost.example.test"
        getAccessToken={async () => 'expired-token'}
        refreshSession={refreshOnce}
        fetchImpl={always401Prioritized}
        fallback={<Text testID="double-401-fallback">FB</Text>}
      />,
    );

    await waitFor(() => {
      expect(screen.getByTestId('double-401-fallback')).toBeTruthy();
      expect(always401Raw).toHaveBeenCalledTimes(2);
    });
    expect(refreshOnce).toHaveBeenCalledTimes(1);
    expect(double401Cancels).toBe(2);
    expect(scheduler.getHostStats('outpost.example.test')).toEqual({
      active: 0,
      activeBackground: 0,
      queued: 0,
    });
    await view2.unmount();
  });

  it('uses mobileRuntime.apiFetch (createRuntimeApiFetch + HostHttpScheduler) for 401 refresh and immediately releases slots on 404 errors', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const scheduler = createHostHttpScheduler({ maxConcurrentPerHost: 1, reservedCriticalSlotsPerHost: 0 });
    const reachability = createInstanceReachabilityTracker();
    let cancelled404 = 0;

    const rawFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const req = input instanceof Request ? input : new Request(input, init);
      const url = req.url;
      if (url.includes('cnt_404_slot')) {
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"title":"Not found"}'));
          },
          cancel() {
            cancelled404 += 1;
          },
        });
        return new Response(body, { status: 404, headers: { 'Content-Type': 'application/json' } });
      }
      if (req.headers.get('authorization') === 'Bearer stale-tok') {
        return new Response('{"title":"Unauthorized"}', { status: 401 });
      }
      return new Response(pngBytes, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as unknown as typeof fetch;

    const signOutController = {
      handleApiAuthFailure: jest.fn(async () => ({
        action: 'retry_with_token' as const,
        accessToken: 'refreshed-tok',
        wiped: false,
      })),
    } as unknown as AuthSignOutController;

    const apiFetch = createRuntimeApiFetch({
      baseFetch: rawFetch,
      protocolRevision: 3,
      reachability,
      signOutController,
      scheduler,
    });

    const runtimeValue: MobileRuntimeContextValue = {
      ready: true,
      credentialsTemporarilyUnavailable: false,
      authStore: null,
      signOutController,
      apiFetch,
      httpScheduler: scheduler,
      storage: null,
      syncEngine: null,
      queueEngine: null,
      queueRegistry: null,
      appearanceCache: null,
      userProfile: null,
      refreshUserProfile: async () => true,
      retryCredentialUnlock: async () => undefined,
    };

    const view = await render(
      <RootProviders
        authSession={{
          state: {
            status: 'signed_in',
            instanceUrl: 'https://outpost.example.test',
            familyId: 'fam_1',
            protocolStatus: 'compatible',
            capabilities: [],
          },
          getAccessToken: async () => 'stale-tok',
          refreshSession: async () => ({ status: 'transient_error', error: new Error('unused') }),
          signOut: async () => undefined,
        }}
      >
        <MobileRuntimeProvider value={runtimeValue}>
          <AuthorizedImage
            testID="runtime-404-photo"
            uri="/api/v1/contacts/cnt_404_slot/photo"
            fallback={<Text testID="runtime-404-fallback">NF</Text>}
          />
          <AuthorizedImage
            testID="runtime-401-photo"
            uri="/api/v1/contacts/cnt_runtime_401/photo"
            fallback={<Text testID="runtime-401-fallback">RT</Text>}
          />
        </MobileRuntimeProvider>
      </RootProviders>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('runtime-404-fallback')).toBeTruthy();
      expect(screen.getByTestId('runtime-401-photo').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });

    expect(signOutController.handleApiAuthFailure).toHaveBeenCalledTimes(1);
    expect(cancelled404).toBe(1);
    expect(scheduler.getHostStats('outpost.example.test')).toEqual({
      active: 0,
      activeBackground: 0,
      queued: 0,
    });
    await view.unmount();
  });

  it('clears failed state on notifyAuthorizedImageAuthRefreshed without re-fetching already-cached healthy images', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let failContactB = true;
    const callsByUrl: Record<string, number> = {};

    const fetchMock = jest.fn(async (url: RequestInfo | URL) => {
      const key = String(url);
      callsByUrl[key] = (callsByUrl[key] ?? 0) + 1;
      if (key.includes('cnt_auth_b') && failContactB) {
        return {
          ok: false,
          status: 401,
          headers: { get: () => null },
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      return {
        ok: true,
        status: 200,
        headers: {
          get: (n: string) => (n.toLowerCase() === 'content-type' ? 'image/png' : null),
        },
        arrayBuffer: async () => pngBytes.buffer,
      };
    }) as unknown as typeof fetch;

    const view = await render(
      <>
        <AuthorizedImage
          testID="auth-refresh-a"
          uri="/api/v1/contacts/cnt_auth_a/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={fetchMock}
          fallback={<Text testID="auth-refresh-fb-a">AA</Text>}
        />
        <AuthorizedImage
          testID="auth-refresh-b"
          uri="/api/v1/contacts/cnt_auth_b/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={fetchMock}
          fallback={<Text testID="auth-refresh-fb-b">BB</Text>}
        />
      </>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('auth-refresh-a')).toBeTruthy();
      expect(screen.getByTestId('auth-refresh-fb-b')).toBeTruthy();
    });

    failContactB = false;
    await act(async () => {
      notifyAuthorizedImageAuthRefreshed();
    });

    await waitFor(() => {
      expect(screen.getByTestId('auth-refresh-b').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });
    // Contact A stayed cached and was NOT re-fetched; Contact B cleared its failure latch and succeeded.
    expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_auth_a/photo']).toBe(1);
    expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_auth_b/photo']).toBe(2);
    await view.unmount();
  });

  it('does not ping-pong token refreshes when two concurrent AuthorizedImage instances persistently return 401', async () => {
    const callsByUrl: Record<string, number> = {};
    let allowSuccess = false;
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      callsByUrl[url] = (callsByUrl[url] ?? 0) + 1;
      if (!allowSuccess) {
        return new Response('{"title":"Unauthorized"}', { status: 401 });
      }
      return new Response(pngBytes, {
        status: 200,
        headers: { 'Content-Type': 'image/png' },
      });
    }) as unknown as typeof fetch;

    const refreshSession = jest.fn(async () => ({
      status: 'ok' as const,
      accessToken: 'refreshed-still-401',
      accessExpiresAt: '2026-12-22T00:00:00Z',
    }));

    const view = await render(
      <>
        <AuthorizedImage
          testID="pingpong-a"
          uri="/api/v1/contacts/cnt_pingpong_a/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'initial-tok'}
          refreshSession={refreshSession}
          fetchImpl={fetchMock}
          fallback={<Text testID="pingpong-fb-a">AA</Text>}
        />
        <AuthorizedImage
          testID="pingpong-b"
          uri="/api/v1/contacts/cnt_pingpong_b/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'initial-tok'}
          refreshSession={refreshSession}
          fetchImpl={fetchMock}
          fallback={<Text testID="pingpong-fb-b">BB</Text>}
        />
      </>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('pingpong-fb-a')).toBeTruthy();
        expect(screen.getByTestId('pingpong-fb-b')).toBeTruthy();
        expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_a/photo']).toBe(2);
        expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_b/photo']).toBe(2);
      });

      // Flush microtasks/effects and confirm zero extra ping-pong refreshes or fetches happen.
      await act(async () => {
        await Promise.resolve();
      });
      expect(refreshSession).toHaveBeenCalledTimes(2);
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_a/photo']).toBe(2);
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_b/photo']).toBe(2);

      // An unrelated auth refresh does NOT wake suppressed post-refresh-401 URLs.
      await act(async () => {
        notifyAuthorizedImageAuthRefreshed();
      });
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_a/photo']).toBe(2);
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_pingpong_b/photo']).toBe(2);

      // Explicit cache eviction (e.g. Contacts SSE) DOES lift suppression and allow recovery.
      allowSuccess = true;
      await act(async () => {
        evictAuthorizedImageCache('/api/v1/contacts/cnt_pingpong_a/photo');
      });
      await waitFor(() => {
        expect(screen.getByTestId('pingpong-a').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
      });
    } finally {
      await view.unmount();
    }
  });

  it('keeps cache eviction and auth-refresh epochs strictly monotonic across clearAuthorizedImageCache', () => {
    const url = 'https://outpost.example.test/api/v1/contacts/cnt_mono/photo';
    const v0 = getRetryVersionForUrl(url);
    evictAuthorizedImageCache('/api/v1/contacts/cnt_mono/photo');
    const v1 = getEvictionOnlyVersionForUrl(url);
    expect(v1).toBeGreaterThan(v0);

    notifyAuthorizedImageAuthRefreshed();
    const v2 = getRetryVersionForUrl(url);
    expect(v2).toBeGreaterThan(v1);

    clearAuthorizedImageCache();
    const v3Evict = getEvictionOnlyVersionForUrl(url);
    const v3Retry = getRetryVersionForUrl(url);
    expect(v3Evict).toBeGreaterThan(v2);
    expect(v3Retry).toBeGreaterThan(v2);

    evictAuthorizedImageCache('/api/v1/contacts/cnt_mono/photo');
    const v4 = getEvictionOnlyVersionForUrl(url);
    expect(v4).toBeGreaterThan(v3Evict);
  });

  it('sends DEFAULT_MOBILE_PROTOCOL_REVISION and falls back to LRU disk cache on 426 and post-refresh 401', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-auth-img-426-'));
    const filesystem = createNodeStorageFilesystem();
    const binaryFiles = createNodeBinaryFileStore();
    const storage = await openMobileStorage({
      roots: {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'caches'),
        handoffBaseDir: path.join(tempDir, 'handoff'),
      },
      scope: { instanceUrl: 'https://outpost.example.test', userId: 'usr_compat' },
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

      const largePng = new Uint8Array(260 * 1024).fill(0x55);
      let mode: 'ok' | '426' | '401' = 'ok';
      const seenProtocolHeaders: (string | null)[] = [];

      const fetchMock = jest.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenProtocolHeaders.push(headers.get(MOBILE_PROTOCOL_HEADER));
        if (mode === '426') {
          return new Response('{"code":"app_too_old"}', { status: 426 });
        }
        if (mode === '401') {
          return new Response('{"title":"Unauthorized"}', { status: 401 });
        }
        return new Response(largePng, {
          status: 200,
          headers: { 'Content-Type': 'image/png', ETag: '"v1"' },
        });
      }) as unknown as typeof fetch;

      const photoUri = '/api/v1/contacts/cnt_disk_fallback/photo';

      // 1. Prime disk cache while online and verify protocol revision header matches DEFAULT_MOBILE_PROTOCOL_REVISION.
      const v1 = await render(
        <AuthorizedImage
          testID="disk-fb-1"
          uri={photoUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="disk-fb-fallback-1">DF</Text>}
        />,
      );
      let cachedUri = '';
      await waitFor(() => {
        const src = screen.getByTestId('disk-fb-1').props.source as { uri: string };
        expect(src.uri).toContain('auth-images/');
        cachedUri = src.uri;
      });
      expect(seenProtocolHeaders[0]).toBe(String(DEFAULT_MOBILE_PROTOCOL_REVISION));
      await v1.unmount();

      // 2. Cold restart hitting 426 app_too_old still serves the verified disk copy.
      clearAuthorizedImageCache();
      mode = '426';
      const v2 = await render(
        <AuthorizedImage
          testID="disk-fb-426"
          uri={photoUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="disk-fb-fallback-426">DF</Text>}
        />,
      );
      await waitFor(() => {
        expect((screen.getByTestId('disk-fb-426').props.source as { uri: string }).uri).toBe(cachedUri);
      });
      await v2.unmount();

      // 3. Cold restart hitting 401 when refresh fails still serves the verified disk copy.
      clearAuthorizedImageCache();
      mode = '401';
      const v3 = await render(
        <AuthorizedImage
          testID="disk-fb-401"
          uri={photoUri}
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          refreshSession={async () => ({ status: 'transient_error', error: new Error('offline') })}
          automaticFileCache={lru}
          fetchImpl={fetchMock}
          fallback={<Text testID="disk-fb-fallback-401">DF</Text>}
        />,
      );
      await waitFor(() => {
        expect((screen.getByTestId('disk-fb-401').props.source as { uri: string }).uri).toBe(cachedUri);
      });
      await v3.unmount();
    } finally {
      await storage.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

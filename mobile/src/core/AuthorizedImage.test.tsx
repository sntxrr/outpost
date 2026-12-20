import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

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
});

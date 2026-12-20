import { render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import {
  AuthorizedImage,
  clearAuthorizedImageCache,
  resolveAuthorizedImageTarget,
} from './AuthorizedImage';

describe('AuthorizedImage (Spec #13)', () => {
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
});

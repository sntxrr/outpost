import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';
import type { XmlProps } from 'react-native-svg';

import { clearAuthorizedImageCache } from '@/core';
import {
  evictAuthorizedImageCache,
  notifyAuthorizedImageAuthRefreshed,
} from '@/core/AuthorizedImage';
import { ThemeProvider } from '@/theme';

import {
  PersonAvatar,
  personAvatarInitials,
  personAvatarSwatch,
} from './PersonAvatar';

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

describe('PersonAvatar (#1111)', () => {
  beforeEach(() => {
    clearAuthorizedImageCache();
  });

  it('derives deterministic initials and theme-aware swatches for Light and Dark modes', () => {
    expect(personAvatarInitials({ name: 'Maya Lin', email: 'maya@example.com' })).toBe('ML');
    expect(personAvatarInitials({ name: 'Ada', email: 'ada@example.com' })).toBe('A');
    expect(personAvatarInitials({ email: 'grace.hopper@example.com' })).toBe('GH');
    expect(personAvatarInitials({ name: '', email: '' })).toBe('?');

    const lightA = personAvatarSwatch('maya@example.com', false);
    const lightB = personAvatarSwatch('MAYA@EXAMPLE.COM', false);
    const darkA = personAvatarSwatch('maya@example.com', true);
    expect(lightA).toEqual(lightB);
    expect(lightA.bg).not.toBe(darkA.bg);
  });

  it('renders deterministic colored initials when no photoUrl is provided', async () => {
    await render(
      <ThemeProvider initialMode="light">
        <PersonAvatar
          testID="avatar-maya"
          initialsTestID="avatar-maya-initials"
          name="Maya Lin"
          email="maya@example.com"
          size={40}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('avatar-maya')).toBeTruthy();
    expect(screen.getByTestId('avatar-maya-initials').props.children).toBe('ML');
  });

  it('renders a Contact photo via AuthorizedImage and falls back to initials when fetch fails', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const okFetch = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null),
      },
      arrayBuffer: async () => pngBytes.buffer,
    })) as unknown as typeof fetch;

    const view = await render(
      <ThemeProvider initialMode="light">
        <PersonAvatar
          testID="avatar-contact"
          imageTestID="avatar-contact-img"
          initialsTestID="avatar-contact-initials"
          name="Maya Lin"
          email="maya@example.com"
          photoUrl="/api/v1/contacts/cnt_1/photo"
          photoSource="contact"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={okFetch}
          size={36}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      const img = screen.getByTestId('avatar-contact-img');
      expect(img.props.source).toEqual({ uri: 'data:image/png;base64,iVBORw==' });
    });
    expect(screen.queryByTestId('avatar-contact-initials')).toBeNull();

    const failFetch = jest.fn(async () => ({
      ok: false,
      status: 404,
      headers: { get: () => null },
      arrayBuffer: async () => new ArrayBuffer(0),
    })) as unknown as typeof fetch;

    await view.rerender(
      <ThemeProvider initialMode="dark">
        <PersonAvatar
          testID="avatar-contact"
          imageTestID="avatar-contact-img"
          initialsTestID="avatar-contact-initials"
          name="Ada Lovelace"
          email="ada@example.com"
          photoUrl="/api/v1/contacts/cnt_missing/photo"
          photoSource="contact"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-1'}
          fetchImpl={failFetch}
          size={36}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('avatar-contact-initials').props.children).toBe('AL');
    });
    expect(screen.queryByTestId('avatar-contact-img')).toBeNull();
  });

  it('renders verified BIMI SVG logos natively via SvgXml inside PersonAvatar', async () => {
    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0ea5e9"/></svg>',
    );
    const svgFetch = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/svg+xml' : null),
      },
      arrayBuffer: async () => svgBytes.buffer,
    })) as unknown as typeof fetch;

    await render(
      <ThemeProvider initialMode="dark">
        <PersonAvatar
          testID="avatar-bimi"
          imageTestID="avatar-bimi-svg"
          initialsTestID="avatar-bimi-initials"
          name="Acme Billing"
          email="billing@acme.example"
          photoUrl="/api/v1/mail/messages/msg_bimi_2/bimi-logo"
          photoSource="bimi"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-bimi'}
          fetchImpl={svgFetch}
          size={36}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      const node = screen.getByTestId('avatar-bimi-svg');
      expect(node.type).toBe('RNSVGSvgView');
    });
    expect(screen.queryByTestId('avatar-bimi-initials')).toBeNull();
  });

  it('falls back to colored initials (never a blank white circle) when BIMI SvgXml errors', async () => {
    const svgBytes = new TextEncoder().encode(
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" fill="#0ea5e9"/></svg>',
    );
    const svgFetch = jest.fn(async () => ({
      ok: true,
      headers: {
        get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/svg+xml' : null),
      },
      arrayBuffer: async () => svgBytes.buffer,
    })) as unknown as typeof fetch;

    mockSvgXmlOverride = (props) => {
      props.onError?.(new Error('Malformed SVG element'));
      return null;
    };

    try {
      await render(
        <ThemeProvider initialMode="light">
          <PersonAvatar
            testID="avatar-bimi-broken"
            imageTestID="avatar-bimi-broken-svg"
            initialsTestID="avatar-bimi-broken-initials"
            name="Cedar Roasters"
            email="orders@cedarroasters.example"
            photoUrl="/api/v1/mail/messages/msg_bimi_broken/bimi-logo"
            photoSource="bimi"
            instanceUrl="https://outpost.example.test"
            getAccessToken={async () => 'tok-bimi'}
            fetchImpl={svgFetch}
            size={36}
          />
        </ThemeProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('avatar-bimi-broken-initials').props.children).toBe('CR');
        const containerStyle = StyleSheet.flatten(screen.getByTestId('avatar-bimi-broken').props.style);
        expect(containerStyle.backgroundColor).toBe(
          personAvatarSwatch('orders@cedarroasters.example', false).bg,
        );
        expect(containerStyle.backgroundColor).not.toBe('#FFFFFF');
      });
      expect(screen.queryByTestId('avatar-bimi-broken-svg')).toBeNull();
    } finally {
      mockSvgXmlOverride = null;
    }
  });

  it('recovers from a failed photo load when evictAuthorizedImageCache is called for that URL', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let shouldSucceed = false;
    const fetchMock = jest.fn(async () => {
      if (!shouldSucceed) {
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
      <ThemeProvider initialMode="light">
        <PersonAvatar
          testID="avatar-retry"
          imageTestID="avatar-retry-img"
          initialsTestID="avatar-retry-initials"
          name="Maya Lin"
          email="maya@example.com"
          photoUrl="/api/v1/contacts/cnt_retry/photo"
          photoSource="contact"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-retry'}
          fetchImpl={fetchMock}
          size={36}
        />
      </ThemeProvider>,
    );

    // First attempt 404s -> falls back to colored initials.
    await waitFor(() => {
      expect(screen.getByTestId('avatar-retry-initials').props.children).toBe('ML');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId('avatar-retry-img')).toBeNull();

    // Contact photo is uploaded -> evictAuthorizedImageCache clears PersonAvatar's latched failure.
    shouldSucceed = true;
    await act(async () => {
      evictAuthorizedImageCache('/api/v1/contacts/cnt_retry/photo', 'https://outpost.example.test');
    });

    await waitFor(() => {
      expect(screen.getByTestId('avatar-retry-img').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });
    expect(screen.queryByTestId('avatar-retry-initials')).toBeNull();
  });

  it('clears PersonAvatar failedKey latch when auth refreshes so transiently failed photos reload', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    let tokenReady = false;
    const fetchMock = jest.fn(async () => {
      if (!tokenReady) {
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
          get: (name: string) => (name.toLowerCase() === 'content-type' ? 'image/png' : null),
        },
        arrayBuffer: async () => pngBytes.buffer,
      };
    }) as unknown as typeof fetch;

    await render(
      <ThemeProvider initialMode="light">
        <PersonAvatar
          testID="avatar-auth-latch"
          imageTestID="avatar-auth-latch-img"
          initialsTestID="avatar-auth-latch-initials"
          name="Maya Lin"
          email="maya@example.com"
          photoUrl="/api/v1/contacts/cnt_auth_latch/photo"
          photoSource="contact"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => (tokenReady ? 'fresh-tok' : 'stale-tok')}
          fetchImpl={fetchMock}
          size={36}
        />
      </ThemeProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('avatar-auth-latch-initials').props.children).toBe('ML');
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    tokenReady = true;
    await act(async () => {
      notifyAuthorizedImageAuthRefreshed();
    });

    await waitFor(() => {
      expect(screen.getByTestId('avatar-auth-latch-img').props.source).toEqual({
        uri: 'data:image/png;base64,iVBORw==',
      });
    });
    expect(screen.queryByTestId('avatar-auth-latch-initials')).toBeNull();
  });
});

import { render } from '@testing-library/react-native';
import React from 'react';

import { isOAuthCallbackPath, redirectSystemPath } from '../../app/+native-intent';
import OAuthCallbackRedirect from '../../app/oauth/callback';

const mockReplace = jest.fn();

jest.mock('expo-router', () => ({
  router: {
    replace: (...args: unknown[]) => mockReplace(...args),
  },
}));

describe('Expo Router OAuth callback interception (+native-intent & fallback route)', () => {
  beforeEach(() => {
    mockReplace.mockClear();
  });

  it.each([
    'com.tumbleweedlabs.outpost.dev:///oauth/callback?code=abc&state=xyz',
    'com.tumbleweedlabs.outpost.dev:/oauth/callback?code=abc&state=xyz&iss=https%3A%2F%2Foutpost.example.com',
    'com.tumbleweedlabs.outpost.dev://oauth/callback?code=abc&state=xyz',
    'com.tumbleweedlabs.outpost:///oauth/callback?code=abc',
    'com.tumbleweedlabs.outpost:/oauth/callback?code=abc&state=xyz',
    'com.tumbleweedlabs.outpost://oauth/callback?error=access_denied',
    '/oauth/callback?code=abc&state=xyz',
    '/oauth/callback/',
    '/oauth/callback',
    'oauth/callback?code=abc',
  ])('redirects OAuth callback %s safely to "/"', (incomingPath) => {
    expect(isOAuthCallbackPath(incomingPath)).toBe(true);
    expect(redirectSystemPath({ path: incomingPath, initial: false })).toBe('/');
    expect(redirectSystemPath({ path: incomingPath, initial: true })).toBe('/');
  });

  it.each([
    '/',
    '/(tabs)/email',
    '/calendar?date=2026-12-21',
    'com.tumbleweedlabs.outpost.dev:///email/thr_123',
    'com.tumbleweedlabs.outpost:///tasks/tsk_456',
    'outpost-item://task/tsk_1',
    '/oauth/authorize?client_id=outpost-mobile',
    '',
  ])('passes non-OAuth-callback path %s through untouched', (incomingPath) => {
    expect(isOAuthCallbackPath(incomingPath)).toBe(false);
    expect(redirectSystemPath({ path: incomingPath, initial: false })).toBe(incomingPath);
  });

  it.each([
    'com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_1&instance=https%3A%2F%2Foutpost.example.com',
    'com.tumbleweedlabs.outpost.dev://open?path=%2Ftasks%2FT-42',
    '/open?path=%2Ftasks%2FT-42&instance=https%3A%2F%2Foutpost.example.com',
    'open?path=%2Fnotes%2Fnote_1',
    'mailto:alice@example.com?subject=Hello',
    'webcal://example.com/calendar.ics',
    'webcals://example.com/calendar.ics',
    'file:///var/mobile/Containers/Data/invite.ics',
    'content://com.android.providers.downloads.documents/document/12',
  ])(
    'suppresses warm Expo Router navigation (null) and redirects cold launch ("/") for external OS intent %s',
    (incomingPath) => {
      expect(isOAuthCallbackPath(incomingPath)).toBe(false);
      expect(redirectSystemPath({ path: incomingPath, initial: false })).toBeNull();
      expect(redirectSystemPath({ path: incomingPath, initial: true })).toBe('/');
    },
  );

  it('renders null and immediately replaces to "/" in the fallback /oauth/callback route', async () => {
    const view = await render(React.createElement(OAuthCallbackRedirect));
    expect(view.toJSON()).toBeNull();
    expect(mockReplace).toHaveBeenCalledTimes(1);
    expect(mockReplace).toHaveBeenCalledWith('/');
  });
});

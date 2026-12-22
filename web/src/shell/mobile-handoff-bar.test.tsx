import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import {
  ANDROID_PLAY_STORE_URL,
  buildAndroidIntentUrl,
  dismissAndroidHandoff,
  IOS_APP_STORE_URL,
  isAndroidHandoffDismissed,
  isAndroidMobileBrowser,
  isMobileHandoffPath,
} from '../lib/mobile-app';
import { MobileHandoffBar } from './mobile-handoff-bar';

let mockLocation = { pathname: '/mail', searchStr: '' };

vi.mock('@tanstack/react-router', () => ({
  useLocation: ({ select }: { select?: (loc: typeof mockLocation) => unknown } = {}) =>
    (select ? select(mockLocation) : mockLocation),
}));

function memoryStorage(initial: Record<string, string> = {}): Pick<Storage, 'getItem' | 'setItem'> {
  const map = new Map(Object.entries(initial));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => { map.set(key, value); },
  };
}

describe('mobile app handoff constants and helpers', () => {
  it('exposes the official App Store and Google Play URLs', () => {
    expect(IOS_APP_STORE_URL).toBe('https://apps.apple.com/app/id6850414235');
    expect(ANDROID_PLAY_STORE_URL).toBe('https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost');
  });

  it('detects Android mobile & tablet browsers and excludes iOS and desktop browsers', () => {
    expect(isAndroidMobileBrowser('Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36')).toBe(true);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe(true);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0')).toBe(true);

    expect(isAndroidMobileBrowser('Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1')).toBe(false);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/131.0.0.0 Mobile/15E148 Safari/604.1')).toBe(false);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe(false);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe(false);
    expect(isAndroidMobileBrowser('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36')).toBe(false);
    expect(isAndroidMobileBrowser('')).toBe(false);
  });

  it('excludes public share and standalone auth paths from Workspace handoff', () => {
    expect(isMobileHandoffPath('/')).toBe(true);
    expect(isMobileHandoffPath('/mail')).toBe(true);
    expect(isMobileHandoffPath('/notes/not_123')).toBe(true);
    expect(isMobileHandoffPath('/drive')).toBe(true);
    expect(isMobileHandoffPath('/settings/security')).toBe(true);

    expect(isMobileHandoffPath('/s')).toBe(false);
    expect(isMobileHandoffPath('/s/public-token')).toBe(false);
    expect(isMobileHandoffPath('/setup')).toBe(false);
    expect(isMobileHandoffPath('/setup/step-2')).toBe(false);
    expect(isMobileHandoffPath('/login')).toBe(false);
    expect(isMobileHandoffPath('/oauth/consent')).toBe(false);
    expect(isMobileHandoffPath('/forgot-password')).toBe(false);
    expect(isMobileHandoffPath('/register')).toBe(false);
    expect(isMobileHandoffPath('/invite')).toBe(false);
    expect(isMobileHandoffPath('/reset/password')).toBe(false);
  });

  it('builds a Chrome intent:// URL with encoded instance, path-and-query, and Play Store fallback', () => {
    const url = buildAndroidIntentUrl({
      origin: 'https://outpost.example.com',
      pathAndQuery: '/notes/not_42?tab=edit&q=hello world',
    });

    expect(url).toBe(
      'intent://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fnotes%2Fnot_42%3Ftab%3Dedit%26q%3Dhello%20world'
      + '#Intent;scheme=com.tumbleweedlabs.outpost;package=com.tumbleweedlabs.outpost;'
      + 'S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dcom.tumbleweedlabs.outpost;end',
    );

    const normalized = buildAndroidIntentUrl({
      origin: 'https://outpost.example.com/',
      pathAndQuery: 'mail',
    });
    expect(normalized).toContain('intent://open?instance=https%3A%2F%2Foutpost.example.com&path=%2Fmail#Intent;');
  });

  it('persists dismissal in localStorage and tolerates restricted storage errors', () => {
    const store = memoryStorage();
    expect(isAndroidHandoffDismissed(store)).toBe(false);
    dismissAndroidHandoff(store);
    expect(isAndroidHandoffDismissed(store)).toBe(true);

    const broken: Pick<Storage, 'getItem' | 'setItem'> = {
      getItem: () => { throw new Error('blocked'); },
      setItem: () => { throw new Error('blocked'); },
    };
    expect(isAndroidHandoffDismissed(broken)).toBe(false);
    expect(() => dismissAndroidHandoff(broken)).not.toThrow();
  });
});

describe('MobileHandoffBar', () => {
  const androidUA = 'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
  const iOSUA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
  const desktopUA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 14_4) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  it('renders on Android mobile browsers and tracks router navigation dynamically', () => {
    mockLocation = { pathname: '/mail', searchStr: '?view=unread' };
    const html1 = renderToStaticMarkup(
      <MobileHandoffBar userAgent={androidUA} origin="https://outpost.example.com" storage={memoryStorage()} />,
    );
    expect(html1).toContain('data-testid="android-handoff-bar"');
    expect(html1).toContain('Open in Outpost');
    expect(html1).toContain(
      'href="intent://open?instance=https%3A%2F%2Foutpost.example.com&amp;path=%2Fmail%3Fview%3Dunread#Intent;scheme=com.tumbleweedlabs.outpost;package=com.tumbleweedlabs.outpost;S.browser_fallback_url=https%3A%2F%2Fplay.google.com%2Fstore%2Fapps%2Fdetails%3Fid%3Dcom.tumbleweedlabs.outpost;end"',
    );

    mockLocation = { pathname: '/tasks/tsk_99', searchStr: '' };
    const html2 = renderToStaticMarkup(
      <MobileHandoffBar userAgent={androidUA} origin="https://outpost.example.com" storage={memoryStorage()} />,
    );
    expect(html2).toContain('path=%2Ftasks%2Ftsk_99#Intent;');
  });

  it('does not render on iOS, desktop, excluded routes, or after dismissal', () => {
    mockLocation = { pathname: '/mail', searchStr: '' };
    expect(renderToStaticMarkup(
      <MobileHandoffBar userAgent={iOSUA} origin="https://outpost.example.com" storage={memoryStorage()} />,
    )).toBe('');
    expect(renderToStaticMarkup(
      <MobileHandoffBar userAgent={desktopUA} origin="https://outpost.example.com" storage={memoryStorage()} />,
    )).toBe('');

    const dismissed = memoryStorage();
    dismissAndroidHandoff(dismissed);
    expect(renderToStaticMarkup(
      <MobileHandoffBar userAgent={androidUA} origin="https://outpost.example.com" storage={dismissed} />,
    )).toBe('');

    mockLocation = { pathname: '/s/share-token-123', searchStr: '' };
    expect(renderToStaticMarkup(
      <MobileHandoffBar userAgent={androidUA} origin="https://outpost.example.com" storage={memoryStorage()} />,
    )).toBe('');
  });
});

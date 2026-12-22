import type { components } from '../src/api/schema';
import { admin, expect, newTestContext, post, test, trackCSPViolations } from './instance';

const ANDROID_PHONE_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36';
const ANDROID_TABLET_UA =
  'Mozilla/5.0 (Linux; Android 14; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const IOS_SAFARI_UA =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1';
const PLAY_STORE_FALLBACK = 'https://play.google.com/store/apps/details?id=com.tumbleweedlabs.outpost';

function expectedIntentHref(origin: string, pathAndQuery: string): string {
  const normalizedOrigin = origin.replace(/\/+$/, '');
  return (
    `intent://open?instance=${encodeURIComponent(normalizedOrigin)}&path=${encodeURIComponent(pathAndQuery)}`
    + `#Intent;scheme=com.tumbleweedlabs.outpost;package=com.tumbleweedlabs.outpost;`
    + `S.browser_fallback_url=${encodeURIComponent(PLAY_STORE_FALLBACK)};end`
  );
}

test.describe('Web-to-app handoff', () => {
  test('Go SPAHandler injects iOS Smart App Banner only on authenticated Workspace HTML loads', async ({
    page,
    context,
    browser,
    origin,
  }) => {
    const cspViolations = trackCSPViolations(page);

    // 1. Unauthenticated requests never receive the Smart App Banner.
    for (const unauthPath of ['/setup', '/login', '/mail']) {
      const res = await context.request.get(origin + unauthPath);
      expect(res.status(), `unauthenticated ${unauthPath}`).toBe(200);
      expect(await res.text()).not.toContain('apple-itunes-app');
    }

    // 2. Sign in and create a Note + public Share Link.
    await post(context, origin, '/auth/setup', admin);
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Handoff Note.md',
      content: '# Handoff Note\n\nDeep link verification.',
    });
    const share = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: note.id,
    });
    const sharePath = new URL(share.url!).pathname;

    // 3. Authenticated Workspace HTML loads inject <meta name="apple-itunes-app"> with
    //    private, no-store, Vary: Cookie, and skip 304 caching.
    const targetPath = `/notes/${note.id}?view=handoff`;
    const htmlRes = await context.request.get(origin + targetPath, {
      headers: { 'If-Modified-Since': 'Wed, 21 Oct 2035 07:28:00 GMT' },
    });
    expect(htmlRes.status()).toBe(200);
    expect(htmlRes.headers()['cache-control']).toBe('private, no-store');
    expect(htmlRes.headers()['vary']?.toLowerCase()).toContain('cookie');

    const navResponse = await page.goto(targetPath);
    expect(navResponse?.status()).toBe(200);
    expect(navResponse?.headers()['cache-control']).toBe('private, no-store');
    expect(navResponse?.headers()['vary']?.toLowerCase()).toContain('cookie');

    const bannerMeta = page.locator('head meta[name="apple-itunes-app"]');
    await expect(bannerMeta).toHaveCount(1);
    const content = await bannerMeta.getAttribute('content');
    expect(content).toBe(
      `app-id=6850414235, app-argument=com.tumbleweedlabs.outpost://open?instance=${encodeURIComponent(origin)}&path=${encodeURIComponent(targetPath)}`,
    );

    // 4. Excluded routes omit Smart App Banner even when authenticated.
    for (const excludedPath of ['/login', '/setup', '/oauth/consent', sharePath]) {
      const excludedRes = await context.request.get(origin + excludedPath);
      expect(excludedRes.status(), `authenticated excluded ${excludedPath}`).toBe(200);
      expect(await excludedRes.text(), `excluded ${excludedPath} must omit banner`).not.toContain('apple-itunes-app');
    }

    // 5. Public Share Link page in a fresh unauthenticated context also omits the banner.
    const anonCtx = await newTestContext(browser, { baseURL: origin, userAgent: IOS_SAFARI_UA });
    try {
      const anonPage = await anonCtx.newPage();
      await anonPage.goto(sharePath);
      await expect(anonPage.locator('meta[name="apple-itunes-app"]')).toHaveCount(0);
    } finally {
      await anonCtx.close();
    }

    expect(cspViolations).toEqual([]);
  });

  test('Android mobile-web bar renders intent:// links, tracks navigation, respects surfaces, and persists dismissal', async ({
    browser,
    context,
    origin,
  }) => {
    await post(context, origin, '/auth/setup', admin);
    const note = await post<components['schemas']['NoteDocument']>(context, origin, '/notes', {
      name: 'Android Handoff.md',
      content: '# Android Handoff\n\nChecking live intent bar.',
    });
    const share = await post<components['schemas']['ShareLink']>(context, origin, '/shares', {
      item_id: note.id,
    });
    const sharePath = new URL(share.url!).pathname;

    // 1. Unauthenticated Android browser does not render the Workspace handoff bar.
    const unauthAndroid = await newTestContext(browser, {
      baseURL: origin,
      userAgent: ANDROID_PHONE_UA,
      viewport: { width: 390, height: 844 },
    });
    try {
      const loginPage = await unauthAndroid.newPage();
      await loginPage.goto('/login');
      await expect(loginPage.getByRole('heading', { name: /Sign in/i })).toBeVisible();
      await expect(loginPage.getByTestId('android-handoff-bar')).toHaveCount(0);
    } finally {
      await unauthAndroid.close();
    }

    // 2. Signed-in Android phone browser renders the bar, tracks SPA navigation, fits Phone look
    //    and all three tablet/desktop Surface styles, skips /s/*, and persists dismissal.
    const androidCtx = await newTestContext(browser, {
      baseURL: origin,
      userAgent: ANDROID_PHONE_UA,
      viewport: { width: 390, height: 844 },
    });
    try {
      await post(androidCtx, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const androidPage = await androidCtx.newPage();
      const cspViolations = trackCSPViolations(androidPage);

      await androidPage.goto('/mail');
      const bar = androidPage.getByTestId('android-handoff-bar');
      const openLink = androidPage.getByTestId('android-handoff-open');
      await expect(bar).toBeVisible();
      await expect(openLink).toHaveText('Open in Outpost');
      await expect(openLink).toHaveAttribute('href', expectedIntentHref(origin, '/mail'));

      // Live SPA navigation updates the intent:// href dynamically without full page reload.
      await androidPage.getByRole('navigation', { name: 'Workspace navigation' }).getByRole('link', { name: 'Notes' }).click();
      await expect(androidPage).toHaveURL(/\/notes/);
      await expect(openLink).toHaveAttribute('href', expectedIntentHref(origin, '/notes'));

      await androidPage.goto(`/notes/${note.id}?q=mobile`);
      await expect(openLink).toHaveAttribute('href', expectedIntentHref(origin, `/notes/${note.id}?q=mobile`));

      // Phone look (<768px): zero horizontal overflow across all 3 saved Surface styles in Light & Dark modes.
      await expect(androidPage.locator('html')).toHaveAttribute('data-surface', 'phone');
      for (const mode of ['light', 'dark'] as const) {
        for (const surface of ['inset', 'hybrid', 'flat'] as const) {
          await androidPage.evaluate(([s, m]) => {
            localStorage.setItem('outpost.appearance', JSON.stringify({ theme: 'graphite', mode: m, surface: s }));
            document.documentElement.dataset.mode = m;
            window.dispatchEvent(new StorageEvent('storage', { key: 'outpost.appearance' }));
          }, [surface, mode] as const);
          await expect(androidPage.locator('html')).toHaveAttribute('data-surface', 'phone');
          await expect(bar).toBeVisible();
          const overflow = await androidPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow, `phone/${surface}/${mode} overflow`).toBeLessThanOrEqual(0);
        }
      }

      // Public Share Link (/s/<token>) never renders the Android bar even while signed in.
      await androidPage.goto(sharePath);
      await expect(androidPage.getByTestId('android-handoff-bar')).toHaveCount(0);

      // Returning to Workspace shows the bar until dismissed; dismissal persists in localStorage across reloads.
      await androidPage.goto('/tasks');
      await expect(bar).toBeVisible();
      await expect(openLink).toHaveAttribute('href', expectedIntentHref(origin, '/tasks'));

      await androidPage.getByTestId('android-handoff-dismiss').click();
      await expect(bar).toHaveCount(0);
      expect(await androidPage.evaluate(() => localStorage.getItem('outpost.android-handoff-dismissed'))).toBe('1');

      await androidPage.reload();
      await expect(androidPage.getByTestId('workspace-shell')).toBeVisible();
      await expect(bar).toHaveCount(0);

      expect(cspViolations).toEqual([]);
    } finally {
      await androidCtx.close();
    }

    // 3. Android tablet viewport (>=768px) renders distinct inset/hybrid/flat Surface styles in Light & Dark modes.
    const tabletCtx = await newTestContext(browser, {
      baseURL: origin,
      userAgent: ANDROID_TABLET_UA,
      viewport: { width: 1024, height: 800 },
    });
    try {
      await post(tabletCtx, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const tabletPage = await tabletCtx.newPage();
      await tabletPage.goto('/mail');
      const bar = tabletPage.getByTestId('android-handoff-bar');
      await expect(bar).toBeVisible();

      const radii = new Set<string>();
      for (const surface of ['inset', 'hybrid', 'flat'] as const) {
        for (const mode of ['light', 'dark'] as const) {
          await tabletPage.evaluate(([s, m]) => {
            document.documentElement.dataset.surface = s;
            document.documentElement.dataset.mode = m;
          }, [surface, mode] as const);
          await expect(bar).toBeVisible();
          if (mode === 'light') {
            radii.add(await bar.evaluate((el) => getComputedStyle(el).borderRadius));
          }
          const overflow = await tabletPage.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
          expect(overflow, `tablet/${surface}/${mode} overflow`).toBeLessThanOrEqual(0);
        }
      }
      expect(radii.size, 'inset, hybrid, and flat Android handoff bar styles are distinct').toBe(3);
    } finally {
      await tabletCtx.close();
    }

    // 4. iOS Safari and Desktop browsers never render the Android bar.
    const iosCtx = await newTestContext(browser, {
      baseURL: origin,
      userAgent: IOS_SAFARI_UA,
      viewport: { width: 390, height: 844 },
    });
    try {
      await post(iosCtx, origin, '/auth/login', { identifier: admin.email, password: admin.password });
      const iosPage = await iosCtx.newPage();
      await iosPage.goto('/mail');
      await expect(iosPage.getByTestId('workspace-shell')).toBeVisible();
      await expect(iosPage.getByTestId('android-handoff-bar')).toHaveCount(0);
    } finally {
      await iosCtx.close();
    }

    const desktopPage = await context.newPage();
    await desktopPage.goto('/mail');
    await expect(desktopPage.getByTestId('workspace-shell')).toBeVisible();
    await expect(desktopPage.getByTestId('android-handoff-bar')).toHaveCount(0);
  });
});

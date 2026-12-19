import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, Text } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  createMemoryTextFileStore,
  createPreFirstPaintAppearanceStore,
} from '@/auth';
import { RootProviders, type AuthSessionProvider } from '@/core';
import {
  paletteIds,
  paletteNames,
  ThemeProvider,
  useTheme,
  type ModePreference,
  type PaletteId,
  type SurfaceStyle,
} from '@/theme';

import { createLiveAppearanceSyncController } from './appearance-sync';
import { AppearanceScreen } from './AppearanceScreen';
import { SettingsScreen } from './SettingsScreen';

function ThemeProbe() {
  const { paletteId, mode, colorScheme, surface, effectiveSurface, isPhone } =
    useTheme();
  return (
    <Text testID="theme-probe">
      {`${paletteId}|${mode}|${colorScheme}|${surface}|${effectiveSurface}|${isPhone ? 'phone' : 'tablet'}`}
    </Text>
  );
}

function makeServerPreferences(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    theme: 'graphite',
    mode: 'light',
    surface: 'inset',
    etag: '"prefs-v1"',
    ...overrides,
  };
}

async function renderAppearance(options: {
  width: number;
  height: number;
  initialPaletteId?: PaletteId;
  initialMode?: ModePreference;
  initialSurface?: SurfaceStyle;
  apiClient?: OutpostApiClient | null;
  appearanceCacheStore?: ReturnType<typeof createPreFirstPaintAppearanceStore>;
}) {
  const {
    width,
    height,
    initialPaletteId = 'graphite',
    initialMode = 'light',
    initialSurface = 'inset',
    apiClient,
    appearanceCacheStore,
  } = options;

  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  const initialMetrics = {
    frame: { x: 0, y: 0, width, height },
    insets: { top: 20, right: 0, bottom: 20, left: 0 },
  };

  return render(
    <SafeAreaProvider initialMetrics={initialMetrics}>
      <ThemeProvider
        initialPaletteId={initialPaletteId}
        initialMode={initialMode}
        initialSurface={initialSurface}
      >
        <ThemeProbe />
        <AppearanceScreen
          apiClient={apiClient}
          appearanceCacheStore={appearanceCacheStore}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('Settings -> AppearanceScreen & SettingsScreen', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('switches Light/Dark/System mode and all 14 palettes live on tablet without showing a Surface picker', async () => {
    await renderAppearance({
      width: 1024,
      height: 768,
      initialPaletteId: 'graphite',
      initialMode: 'light',
      initialSurface: 'inset',
    });

    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|light|light|inset|flat|tablet',
    );
    expect(screen.queryByTestId('appearance-surface-picker')).toBeNull();
    expect(screen.queryByTestId('appearance-phone-surface-notice')).toBeNull();

    await fireEvent.press(screen.getByTestId('appearance-mode-dark'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|dark|dark|inset|flat|tablet',
    );
    expect(
      screen.getByTestId('appearance-mode-dark').props.accessibilityState,
    ).toEqual({ selected: true });

    await fireEvent.press(screen.getByTestId('appearance-mode-system'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|system|light|inset|flat|tablet',
    );

    await fireEvent.press(screen.getByTestId('appearance-mode-light'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'graphite|light|light|inset|flat|tablet',
    );

    expect(paletteIds).toHaveLength(14);
    for (const id of paletteIds) {
      const swatch = screen.getByTestId(`appearance-palette-${id}`);
      expect(swatch.props.accessibilityRole).toBe('radio');
      expect(swatch.props.accessibilityLabel).toBe(`${paletteNames[id]} palette`);
      expect(screen.getByTestId(`palette-preview-${id}`)).toBeTruthy();
    }

    await fireEvent.press(screen.getByTestId('appearance-palette-tokyo-night'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'tokyo-night|light|light|inset|flat|tablet',
    );
    expect(screen.getByTestId('appearance-summary-palette').props.children).toBe(
      'Tokyo Night',
    );

    await fireEvent.press(screen.getByTestId('appearance-palette-ethereal'));
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'ethereal|light|light|inset|flat|tablet',
    );
  });

  it('syncs Appearance with If-Match, preserves desktop surface untouched (#1032), handles 412 conflict, and updates pre-first-paint cache', async () => {
    const textFiles = createMemoryTextFileStore();
    const appearanceCache = createPreFirstPaintAppearanceStore(
      { persistentBaseDir: '/mem/p', cacheBaseDir: '/mem/c' },
      textFiles,
    );

    const patchCalls: { ifMatch?: string; body: Record<string, unknown> }[] = [];
    let currentServerPrefs = makeServerPreferences({
      theme: 'cobalt',
      mode: 'light',
      surface: 'inset',
      etag: '"etag-1"',
    });
    let triggerConflictNext = false;

    const mockApiClient = {
      GET: jest.fn(async () => ({
        data: currentServerPrefs,
        response: new Response(null, {
          status: 200,
          headers: { ETag: String(currentServerPrefs.etag) },
        }),
      })),
      PATCH: jest.fn(
        async (
          _path: string,
          opts: { params?: { header?: { 'If-Match'?: string } }; body: Record<string, unknown> },
        ) => {
          patchCalls.push({
            ifMatch: opts.params?.header?.['If-Match'],
            body: opts.body,
          });

          if (triggerConflictNext) {
            triggerConflictNext = false;
            // Desktop changed surface to hybrid and palette to nordic.
            currentServerPrefs = makeServerPreferences({
              theme: 'nordic',
              mode: 'dark',
              surface: 'hybrid',
              etag: '"etag-3"',
            });
            return {
              error: { title: 'Precondition Failed' },
              response: new Response(null, { status: 412 }),
            };
          }

          currentServerPrefs = {
            ...currentServerPrefs,
            ...opts.body,
            etag: '"etag-2"',
          };
          return {
            data: currentServerPrefs,
            response: new Response(null, {
              status: 200,
              headers: { ETag: '"etag-2"' },
            }),
          };
        },
      ),
    } as unknown as OutpostApiClient;

    await renderAppearance({
      width: 390,
      height: 844,
      initialPaletteId: 'graphite',
      initialMode: 'system',
      initialSurface: 'flat',
      apiClient: mockApiClient,
      appearanceCacheStore: appearanceCache,
    });

    // Initial GET hydrates palette + mode and preserves desktop surface 'inset' while keeping phone/flat look.
    await waitFor(
      () => {
        expect(screen.getByTestId('theme-probe').props.children).toBe(
          'cobalt|light|light|inset|phone|phone',
        );
      },
      { timeout: 5000 },
    );
    expect(await appearanceCache.read()).toEqual({
      paletteId: 'cobalt',
      mode: 'light',
      desktopSurface: 'inset',
      etag: '"etag-1"',
    });

    // Change mode to dark -> PATCH sends If-Match and omits `surface`.
    await fireEvent.press(screen.getByTestId('appearance-mode-dark'));
    await waitFor(
      () => {
        expect(patchCalls).toHaveLength(1);
      },
      { timeout: 5000 },
    );
    expect(patchCalls[0]).toEqual({
      ifMatch: '"etag-1"',
      body: { mode: 'dark' },
    });
    expect('surface' in patchCalls[0]!.body).toBe(false);
    expect(await appearanceCache.read()).toEqual({
      paletteId: 'cobalt',
      mode: 'dark',
      desktopSurface: 'inset',
      etag: '"etag-2"',
    });

    // Trigger 412 conflict on next palette pick -> reloads fresh server state & shows conflict notice.
    triggerConflictNext = true;
    await fireEvent.press(screen.getByTestId('appearance-palette-evergreen'));
    await waitFor(
      () => {
        expect(screen.getByTestId('appearance-sync-notice')).toBeTruthy();
        expect(screen.getByTestId('theme-probe').props.children).toBe(
          'nordic|dark|dark|hybrid|phone|phone',
        );
      },
      { timeout: 5000 },
    );
    expect(await appearanceCache.read()).toEqual({
      paletteId: 'nordic',
      mode: 'dark',
      desktopSurface: 'hybrid',
      etag: '"etag-3"',
    });
  });

  it('retains offline Appearance picks with retry and never lets a slow initial GET overwrite a quick local pick (L4)', async () => {
    const textFiles = createMemoryTextFileStore();
    const appearanceCache = createPreFirstPaintAppearanceStore(
      { persistentBaseDir: '/mem/p2', cacheBaseDir: '/mem/c2' },
      textFiles,
    );

    let resolveSlowGet!: (value: unknown) => void;
    const slowGetPromise = new Promise((resolve) => {
      resolveSlowGet = resolve;
    });
    let patchShouldFail = true;
    let patchAttempts = 0;

    const mockApiClient = {
      GET: jest.fn(() => slowGetPromise),
      PATCH: jest.fn(async (_path: string, opts: { body: Record<string, unknown> }) => {
        patchAttempts += 1;
        if (patchShouldFail) {
          throw new TypeError('Offline');
        }
        return {
          data: makeServerPreferences({
            ...opts.body,
            surface: 'inset',
            etag: '"etag-synced"',
          }),
          response: new Response(null, { status: 200, headers: { ETag: '"etag-synced"' } }),
        };
      }),
    } as unknown as OutpostApiClient;

    await renderAppearance({
      width: 390,
      height: 844,
      initialPaletteId: 'graphite',
      initialMode: 'light',
      initialSurface: 'inset',
      apiClient: mockApiClient,
      appearanceCacheStore: appearanceCache,
    });

    // User taps a palette BEFORE initial GET resolves and while offline.
    await fireEvent.press(screen.getByTestId('appearance-palette-tokyo-night'));
    await waitFor(
      () => {
        expect(screen.getByTestId('appearance-retry-sync')).toBeTruthy();
      },
      { timeout: 5000 },
    );
    expect(patchAttempts).toBe(1);
    expect(await appearanceCache.read()).toMatchObject({
      paletteId: 'tokyo-night',
      mode: 'light',
      pendingSync: true,
    });

    // Slow initial GET finally resolves with old server theme -> MUST NOT clobber the local pick!
    resolveSlowGet({
      data: makeServerPreferences({ theme: 'cobalt', mode: 'light', etag: '"etag-old"' }),
      response: new Response(null, { status: 200, headers: { ETag: '"etag-old"' } }),
    });
    await Promise.resolve();
    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'tokyo-night|light|light|inset|phone|phone',
    );

    // Back online: Retry syncs the preserved offline pick cleanly.
    patchShouldFail = false;
    await fireEvent.press(screen.getByTestId('appearance-retry-sync'));
    await waitFor(
      () => {
        expect(patchAttempts).toBe(2);
        expect(screen.queryByTestId('appearance-sync-notice')).toBeNull();
      },
      { timeout: 5000 },
    );
    expect(await appearanceCache.read()).toEqual({
      paletteId: 'tokyo-night',
      mode: 'light',
      desktopSurface: 'inset',
      etag: '"etag-synced"',
    });
  });

  it('never displays synthetic Maya Lin user details in SettingsScreen when signed into a live Instance (L1)', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    const initialMetrics = {
      frame: { x: 0, y: 0, width: 1024, height: 768 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };
    const signedInSession: AuthSessionProvider = {
      state: {
        status: 'signed_in',
        instanceUrl: 'https://real.outpost.test',
        familyId: 'oaf_real_1',
        protocolStatus: 'compatible',
        capabilities: [],
      },
      getAccessToken: () => 'tok',
      refreshSession: async () => ({ status: 'transient_error', error: new Error('none') }),
      signOut: async () => undefined,
    };

    await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <RootProviders authSession={signedInSession}>
          <SettingsScreen devDiagnosticsEnabled={false} />
        </RootProviders>
      </SafeAreaProvider>,
    );

    expect(screen.queryByText('Maya Lin')).toBeNull();
    expect(screen.queryByText('maya@tumbleweed.example')).toBeNull();
    expect(screen.getByText('https://real.outpost.test')).toBeTruthy();
  });

  it('hosts real Appearance, Security, Storage, and conditional Dev Diagnostics in SettingsScreen', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 1024,
      height: 768,
      scale: 2,
      fontScale: 1,
    });
    const initialMetrics = {
      frame: { x: 0, y: 0, width: 1024, height: 768 },
      insets: { top: 20, right: 0, bottom: 20, left: 0 },
    };

    const view = await render(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={false} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Production builds hide Dev Diagnostics completely.
    expect(screen.getByTestId('settings-nav-appearance')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-security')).toBeTruthy();
    expect(screen.getByTestId('settings-nav-storage')).toBeTruthy();
    expect(screen.queryByTestId('settings-nav-dev-diagnostics')).toBeNull();

    await fireEvent.press(screen.getByTestId('settings-nav-security'));
    expect(screen.getByTestId('security-screen')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('settings-nav-storage'));
    expect(screen.getByTestId('storage-screen')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('settings-nav-appearance'));
    expect(screen.getByTestId('appearance-palette-grid')).toBeTruthy();

    // Dev builds expose Dev Diagnostics entry and mount DevSyncDiagnosticsScreen.
    await view.rerender(
      <SafeAreaProvider initialMetrics={initialMetrics}>
        <ThemeProvider initialPaletteId="graphite" initialMode="light" initialSurface="flat">
          <SettingsScreen devDiagnosticsEnabled={true} />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('settings-nav-dev-diagnostics')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('settings-nav-dev-diagnostics'));
    expect(screen.getByTestId('dev-sync-diagnostics-screen')).toBeTruthy();
  });

  it('lets the user opt out of syncing theme & light/dark with desktop and keeps local picks isolated', async () => {
    const getMock = jest.fn(async () => ({
      data: makeServerPreferences({ theme: 'cobalt', mode: 'light', etag: '"prefs-v1"' }),
      response: new Response(null, { status: 200, headers: { ETag: '"prefs-v1"' } }),
    }));
    const patchMock = jest.fn(async () => ({
      data: makeServerPreferences({ theme: 'crimson', mode: 'dark', etag: '"prefs-v2"' }),
      response: new Response(null, { status: 200, headers: { ETag: '"prefs-v2"' } }),
    }));
    const fakeClient = {
      GET: getMock,
      PATCH: patchMock,
    } as unknown as OutpostApiClient;

    const textFiles = createMemoryTextFileStore();
    const appearanceCacheStore = createPreFirstPaintAppearanceStore(
      { persistentBaseDir: '/persist', cacheBaseDir: '/cache' },
      textFiles,
    );

    await renderAppearance({
      width: 390,
      height: 844,
      apiClient: fakeClient,
      appearanceCacheStore,
    });

    await waitFor(() => {
      expect(screen.getByTestId('theme-probe').props.children).toBe(
        'cobalt|light|light|inset|phone|phone',
      );
    });
    expect(getMock).toHaveBeenCalledTimes(1);

    // Opt out of syncing across devices.
    await fireEvent(screen.getByTestId('appearance-sync-switch'), 'valueChange', false);
    await fireEvent.press(screen.getByTestId('appearance-mode-dark'));
    await fireEvent.press(screen.getByTestId('appearance-palette-tokyo-night'));

    expect(screen.getByTestId('theme-probe').props.children).toBe(
      'tokyo-night|dark|dark|inset|phone|phone',
    );
    expect(patchMock).not.toHaveBeenCalled();

    await waitFor(async () => {
      const saved = await appearanceCacheStore.read();
      expect(saved?.syncWithAccount).toBe(false);
      expect(saved?.paletteId).toBe('tokyo-night');
      expect(saved?.mode).toBe('dark');
      expect(saved?.pendingSync).toBeUndefined();
    });

    // Live web SSE/foreground sync must ignore server updates while opted out.
    const appliedFromServer = jest.fn();
    const liveSync = createLiveAppearanceSyncController({
      apiClient: fakeClient,
      queryClient: new QueryClient(),
      getAppearanceCacheStore: () => appearanceCacheStore,
      onApply: appliedFromServer,
    });
    await liveSync.sync();
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(appliedFromServer).not.toHaveBeenCalled();

    // Turning sync back ON pulls the latest server preferences immediately.
    await fireEvent(screen.getByTestId('appearance-sync-switch'), 'valueChange', true);
    await waitFor(() => {
      expect(getMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId('theme-probe').props.children).toBe(
        'cobalt|light|light|inset|phone|phone',
      );
    });
  });
});

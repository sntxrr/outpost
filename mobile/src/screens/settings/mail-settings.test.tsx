import type { OutpostApiClient } from '@outpost/api-client';
import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Dimensions } from 'react-native';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { createMemoryTextFileStore, MOBILE_CAPABILITIES } from '@/auth';
import type { AuthSessionProvider } from '@/core';
import {
  createMailDisplayPreferencesStore,
  flushMailPreferencesWrites,
  resetMailPreferences,
  type MailDisplayPreferencesStore,
} from '@/screens/email';
import { ThemeProvider, type ModePreference, type PaletteId, type SurfaceStyle } from '@/theme';

import {
  buildMailPreferencePatchBody,
  buildMailSwipePreferencePatchBody,
  buildWebMailSettingsUrl,
  MAIL_SWIPE_ACTION_OPTIONS,
  patchMailSwipePreferences,
} from './mail-settings-service';
import { MailSettingsScreen } from './MailSettingsScreen';
import { SettingsScreen } from './SettingsScreen';

function makeServerPreferences(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    theme: 'graphite',
    mode: 'light',
    surface: 'inset',
    mail_density: 'compact',
    mail_startup_account_id: '',
    mail_swipe_left: 'archive',
    mail_swipe_right: 'toggle_read',
    mail_conversation_grouping: true,
    mail_mark_read_delay: 'short_pause',
    mail_mark_read_on_archive: true,
    mail_mark_read_on_trash: true,
    mail_mark_read_on_move: false,
    mail_undo_send_seconds: 5,
    mail_inline_image_size: 'large',
    mail_send_checks_enabled: true,
    mail_suggest_follow_up: true,
    mail_hidden_views: [] as string[],
    etag: '"prefs-v1"',
    ...overrides,
  };
}

function makeMailAccount(overrides: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'mac_work',
    name: 'Work Mail',
    email: 'alice@work.example',
    color: '#3b82f6',
    provider: 'fastmail',
    protocol: 'imap',
    auth_kind: 'password',
    state: 'ok',
    last_synced_at: '2026-12-19T12:00:00Z',
    include_in_all_inboxes: true,
    has_smtp: true,
    has_pinned_cert: false,
    imap_host: 'imap.fastmail.com',
    imap_port: 993,
    imap_security: 'tls',
    imap_username: 'alice@work.example',
    local_copy_window: '90d',
    plain_text_default: false,
    created_at: '2026-01-01T00:00:00Z',
    etag: '"mac-1"',
    ...overrides,
  };
}

function makeSignedInSession(options: {
  instanceUrl?: string;
  capabilities?: readonly string[];
} = {}): AuthSessionProvider {
  const instanceUrl = options.instanceUrl ?? 'https://outpost.example.com';
  const capabilities = options.capabilities ?? [
    MOBILE_CAPABILITIES.MOBILE_OAUTH,
    MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES,
  ];
  return {
    state: {
      status: 'signed_in',
      instanceUrl,
      familyId: 'fam_1',
      userId: 'usr_1',
      isAdmin: false,
      protocolStatus: 'compatible',
      capabilities,
    },
    getAccessToken: async () => 'token',
    refreshSession: async () => ({
      status: 'ok',
      accessToken: 'token',
      accessExpiresAt: '2099-01-01T00:00:00Z',
    }),
    signOut: async () => undefined,
  };
}

interface MockMailApiState {
  prefs: Record<string, unknown>;
  accounts: Record<string, unknown>[];
  views: Record<string, unknown>[];
  patchCalls: { ifMatch?: string; body: Record<string, unknown> }[];
  conflictNextPatch: boolean;
  conflictServerOverrides: Partial<Record<string, unknown>>;
  nextEtagVersion: number;
}

function createMockMailApiClient(initial?: Partial<MockMailApiState>): {
  apiClient: OutpostApiClient;
  state: MockMailApiState;
} {
  const state: MockMailApiState = {
    prefs: makeServerPreferences(),
    accounts: [
      makeMailAccount({
        id: 'mac_work',
        name: 'Work',
        email: 'alice@work.example',
        color: '#3b82f6',
      }),
      makeMailAccount({
        id: 'mac_personal',
        name: 'Personal',
        email: 'alice@home.example',
        color: '#10b981',
        state: 'reauthorization_required',
        last_error: 'Token expired',
      }),
    ],
    views: [
      { id: 'vip', kind: 'builtin', name: 'VIP', hidden: false, supports_overrides: false, unread_conversations: 0, unread_messages: 0 },
      { id: 'invites', kind: 'builtin', name: 'Invites', hidden: false, supports_overrides: true, unread_conversations: 0, unread_messages: 0 },
      { id: 'notifications', kind: 'builtin', name: 'Notifications', hidden: false, supports_overrides: true, unread_conversations: 0, unread_messages: 0 },
      { id: 'newsletters', kind: 'builtin', name: 'Newsletters', hidden: false, supports_overrides: true, unread_conversations: 0, unread_messages: 0 },
      { id: 'purchases', kind: 'builtin', name: 'Purchases', hidden: false, supports_overrides: true, unread_conversations: 0, unread_messages: 0 },
    ],
    patchCalls: [],
    conflictNextPatch: false,
    conflictServerOverrides: {},
    nextEtagVersion: 2,
    ...initial,
  };

  const apiClient = {
    GET: jest.fn(async (reqPath: string) => {
      if (reqPath === '/api/v1/me/preferences') {
        return {
          data: { ...state.prefs },
          response: new Response(null, {
            status: 200,
            headers: { ETag: String(state.prefs.etag ?? '') },
          }),
        };
      }
      if (reqPath === '/api/v1/mail/accounts') {
        return {
          data: { items: state.accounts, has_more: false, next_cursor: null },
          response: new Response(null, { status: 200 }),
        };
      }
      if (reqPath === '/api/v1/mail/views') {
        return {
          data: { items: state.views },
          response: new Response(null, { status: 200 }),
        };
      }
      return {
        error: { title: 'Not Found' },
        response: new Response(null, { status: 404 }),
      };
    }),
    PATCH: jest.fn(
      async (
        _reqPath: string,
        opts: { params?: { header?: { 'If-Match'?: string } }; body: Record<string, unknown> },
      ) => {
        state.patchCalls.push({
          ifMatch: opts.params?.header?.['If-Match'],
          body: { ...opts.body },
        });
        if (state.conflictNextPatch) {
          state.conflictNextPatch = false;
          const etag = `"prefs-v${state.nextEtagVersion++}"`;
          state.prefs = {
            ...state.prefs,
            ...state.conflictServerOverrides,
            etag,
          };
          return {
            error: { title: 'Precondition Failed', detail: 'Preferences changed.' },
            response: new Response(null, { status: 412 }),
          };
        }
        const etag = `"prefs-v${state.nextEtagVersion++}"`;
        state.prefs = {
          ...state.prefs,
          ...opts.body,
          etag,
        };
        return {
          data: { ...state.prefs },
          response: new Response(null, {
            status: 200,
            headers: { ETag: etag },
          }),
        };
      },
    ),
  } as unknown as OutpostApiClient;

  return { apiClient, state };
}

async function renderMailSettings(options: {
  width?: number;
  height?: number;
  paletteId?: PaletteId;
  mode?: ModePreference;
  surface?: SurfaceStyle;
  apiClient?: OutpostApiClient | null;
  authSession?: AuthSessionProvider;
  capabilities?: readonly string[];
  localPreferencesStore?: MailDisplayPreferencesStore | null;
  openWebBrowser?: (url: string) => Promise<void>;
} = {}) {
  const width = options.width ?? 375;
  const height = options.height ?? 812;
  jest.spyOn(Dimensions, 'get').mockReturnValue({
    width,
    height,
    scale: 2,
    fontScale: 1,
  });

  return render(
    <SafeAreaProvider
      initialMetrics={{
        frame: { x: 0, y: 0, width, height },
        insets: { top: 20, right: 0, bottom: 20, left: 0 },
      }}
    >
      <ThemeProvider
        initialPaletteId={options.paletteId ?? 'graphite'}
        initialMode={options.mode ?? 'light'}
        initialSurface={options.surface ?? 'inset'}
      >
        <MailSettingsScreen
          apiClient={options.apiClient}
          authSession={options.authSession}
          capabilities={options.capabilities}
          localPreferencesStore={options.localPreferencesStore}
          openWebBrowser={options.openWebBrowser}
        />
      </ThemeProvider>
    </SafeAreaProvider>,
  );
}

describe('mail-settings-service', () => {
  it('builds strictly isolated swipe PATCH bodies and refuses unknown/non-swipe fields', () => {
    expect(buildMailSwipePreferencePatchBody({ swipeLeft: 'trash' })).toEqual({
      mail_swipe_left: 'trash',
    });
    expect(buildMailSwipePreferencePatchBody({ swipeRight: 'none' })).toEqual({
      mail_swipe_right: 'none',
    });
    expect(MAIL_SWIPE_ACTION_OPTIONS.map((opt) => opt.value)).toEqual([
      'archive',
      'trash',
      'toggle_read',
      'snooze',
      'pin',
      'star',
      'move',
      'none',
    ]);
  });

  it('never includes mail_density, swipe, or appearance fields in general Mail preference PATCH bodies', () => {
    const body = buildMailPreferencePatchBody({
      conversationGrouping: false,
      markReadDelay: 'manual',
      undoSendSeconds: 10,
      inlineImageSize: 'medium',
      hiddenViews: ['newsletters', 'purchases'],
    });
    expect(body).toEqual({
      mail_conversation_grouping: false,
      mail_mark_read_delay: 'manual',
      mail_undo_send_seconds: 10,
      mail_inline_image_size: 'medium',
      mail_hidden_views: ['newsletters', 'purchases'],
    });
    expect(Object.keys(body)).not.toContain('mail_density');
    expect(Object.keys(body)).not.toContain('mail_swipe_left');
    expect(Object.keys(body)).not.toContain('mail_swipe_right');
    expect(Object.keys(body)).not.toContain('theme');
    expect(Object.keys(body)).not.toContain('mode');
    expect(Object.keys(body)).not.toContain('surface');
  });

  it('blocks swipe PATCH when mail_swipe_preferences capability is absent', async () => {
    const { apiClient, state } = createMockMailApiClient();
    const res = await patchMailSwipePreferences(apiClient, {
      patch: { swipeLeft: 'trash' },
      ifMatch: '"prefs-v1"',
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
    });
    expect(res.status).toBe('unsupported');
    expect(state.patchCalls).toHaveLength(0);
  });

  it('retries swipe PATCH once after 412 conflict when retryOnConflict is true', async () => {
    const { apiClient, state } = createMockMailApiClient();
    state.conflictNextPatch = true;
    state.conflictServerOverrides = { mail_undo_send_seconds: 10 };

    const res = await patchMailSwipePreferences(apiClient, {
      patch: { swipeRight: 'pin' },
      ifMatch: '"prefs-v1"',
      capabilities: [MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES],
      retryOnConflict: true,
    });

    expect(res.status).toBe('ok');
    if (res.status === 'ok') {
      expect(res.mail.swipeRight).toBe('pin');
      expect(res.mail.undoSendSeconds).toBe(10);
    }
    expect(state.patchCalls).toEqual([
      { ifMatch: '"prefs-v1"', body: { mail_swipe_right: 'pin' } },
      { ifMatch: '"prefs-v2"', body: { mail_swipe_right: 'pin' } },
    ]);
  });

  it('builds canonical HTTPS web Mail settings URL and rejects insecure or malformed URLs', () => {
    expect(buildWebMailSettingsUrl('https://outpost.example.com/app/mail')).toBe(
      'https://outpost.example.com/settings/mail',
    );
    expect(buildWebMailSettingsUrl('https://outpost.example.com:8443/')).toBe(
      'https://outpost.example.com:8443/settings/mail',
    );
    expect(buildWebMailSettingsUrl('http://outpost.example.com')).toBeNull();
    expect(buildWebMailSettingsUrl('https://user:pass@outpost.example.com')).toBeNull();
    expect(buildWebMailSettingsUrl('')).toBeNull();
    expect(buildWebMailSettingsUrl(null)).toBeNull();
  });
});

describe('Settings -> MailSettingsScreen', () => {
  afterEach(() => {
    resetMailPreferences();
    jest.restoreAllMocks();
  });

  it('persists local Row density and Show sender avatars across remounts without ever sending mail_density to the server', async () => {
    const textFiles = createMemoryTextFileStore();
    const store = createMailDisplayPreferencesStore(
      {
        roots: { persistentBaseDir: '/mem/p', cacheBaseDir: '/mem/c' },
        scope: { instanceUrl: 'https://outpost.example.com', userId: 'usr_1' },
      },
      textFiles,
    );
    const { apiClient, state } = createMockMailApiClient();
    const authSession = makeSignedInSession();

    const firstMount = await renderMailSettings({
      apiClient,
      authSession,
      localPreferencesStore: store,
    });

    await waitFor(() => {
      expect(screen.getByTestId('mail-settings-avatars-switch').props.value).toBe(true);
    });
    expect(
      screen.getByTestId('mail-settings-density-comfortable').props.accessibilityState,
    ).toEqual({ selected: true });

    // Switch Row density to Compact and turn Show sender avatars OFF.
    await fireEvent.press(screen.getByTestId('mail-settings-density-compact'));
    await fireEvent.press(screen.getByTestId('mail-settings-avatars-row'));
    await flushMailPreferencesWrites();

    expect(
      screen.getByTestId('mail-settings-density-compact').props.accessibilityState,
    ).toEqual({ selected: true });
    expect(screen.getByTestId('mail-settings-avatars-switch').props.value).toBe(false);

    // Zero PATCH calls sent to server; mail_density is never sent.
    expect(state.patchCalls).toHaveLength(0);

    // Unmount and reset module memory to simulate cold remount.
    await firstMount.unmount();
    resetMailPreferences();

    const secondMount = await renderMailSettings({
      apiClient,
      authSession,
      localPreferencesStore: store,
    });

    await waitFor(() => {
      expect(
        screen.getByTestId('mail-settings-density-compact').props.accessibilityState,
      ).toEqual({ selected: true });
      expect(screen.getByTestId('mail-settings-avatars-switch').props.value).toBe(false);
    });

    expect(state.patchCalls).toHaveLength(0);
    await secondMount.unmount();
  });

  it('PATCHes mail_swipe_left and mail_swipe_right with If-Match in dedicated requests, handles 412 conflicts, and never bundles Appearance or other fields', async () => {
    const { apiClient, state } = createMockMailApiClient();
    const authSession = makeSignedInSession({
      capabilities: [MOBILE_CAPABILITIES.MAIL_SWIPE_PREFERENCES],
    });

    await renderMailSettings({ apiClient, authSession });

    await waitFor(() => {
      expect(screen.getByTestId('mail-settings-swipe-left-value').props.children).toBe('Archive');
      expect(screen.getByTestId('mail-settings-swipe-right-value').props.children).toBe(
        'Mark read / unread',
      );
    });

    // Open left swipe picker -> verify all 8 options exist -> select Trash.
    await fireEvent.press(screen.getByTestId('mail-settings-swipe-left-row'));
    for (const option of MAIL_SWIPE_ACTION_OPTIONS) {
      expect(screen.getByTestId(`mail-settings-swipe-left-option-${option.value}`)).toBeTruthy();
    }
    await fireEvent.press(screen.getByTestId('mail-settings-swipe-left-option-trash'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(1);
    });
    expect(state.patchCalls[0]).toEqual({
      ifMatch: '"prefs-v1"',
      body: { mail_swipe_left: 'trash' },
    });
    expect(Object.keys(state.patchCalls[0]!.body)).toEqual(['mail_swipe_left']);

    // Trigger 412 conflict on right swipe change.
    state.conflictNextPatch = true;
    state.conflictServerOverrides = {
      mail_swipe_left: 'pin',
      mail_swipe_right: 'star',
    };

    await fireEvent.press(screen.getByTestId('mail-settings-swipe-right-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-swipe-right-option-snooze'));

    await waitFor(() => {
      expect(screen.getByTestId('mail-settings-sync-notice')).toBeTruthy();
      expect(screen.getByTestId('mail-settings-swipe-left-value').props.children).toBe('Pin');
      expect(screen.getByTestId('mail-settings-swipe-right-value').props.children).toBe('Star');
    });
    expect(state.patchCalls[1]).toEqual({
      ifMatch: '"prefs-v2"',
      body: { mail_swipe_right: 'snooze' },
    });

    // Retry right swipe -> succeeds with refreshed ETag `"prefs-v3"`.
    await fireEvent.press(screen.getByTestId('mail-settings-swipe-right-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-swipe-right-option-snooze'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(3);
      expect(screen.getByTestId('mail-settings-swipe-right-value').props.children).toBe('Snooze');
    });
    expect(state.patchCalls[2]).toEqual({
      ifMatch: '"prefs-v3"',
      body: { mail_swipe_right: 'snooze' },
    });
    expect(screen.queryByTestId('mail-settings-sync-notice')).toBeNull();
  });

  it('replaces swipe pickers with CapabilityGateNotice ("Needs Outpost server X or later") when mail_swipe_preferences is absent', async () => {
    const { apiClient, state } = createMockMailApiClient();
    const authSession = makeSignedInSession({
      capabilities: [MOBILE_CAPABILITIES.MOBILE_OAUTH],
    });

    await renderMailSettings({ apiClient, authSession });

    await waitFor(() => {
      expect(screen.getByTestId('mail-settings-swipe-capability-notice')).toBeTruthy();
    });
    expect(
      screen.getByTestId('mail-settings-swipe-capability-notice-message').props.children,
    ).toMatch(/^Needs Outpost server .+ or later$/);
    expect(screen.queryByTestId('mail-settings-swipe-left-row')).toBeNull();
    expect(screen.queryByTestId('mail-settings-swipe-right-row')).toBeNull();
    expect(state.patchCalls).toHaveLength(0);
  });

  it('manages startup inbox, reading/triage, composing, hidden built-in views, and web handoff', async () => {
    const { apiClient, state } = createMockMailApiClient();
    const authSession = makeSignedInSession();
    const openWebBrowser = jest.fn(async () => undefined);

    await renderMailSettings({ apiClient, authSession, openWebBrowser });

    // Accounts loaded & rendered.
    await waitFor(() => {
      expect(screen.getByTestId('mail-settings-account-mac_work')).toBeTruthy();
      expect(screen.getByTestId('mail-settings-account-mac_personal')).toBeTruthy();
    });

    // Startup inbox -> pick Work account, then All Inboxes.
    await fireEvent.press(screen.getByTestId('mail-settings-startup-account-mac_work'));
    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(1);
    });
    expect(state.patchCalls[0]!.body).toEqual({ mail_startup_account_id: 'mac_work' });

    await fireEvent.press(screen.getByTestId('mail-settings-startup-account-all'));
    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(2);
    });
    expect(state.patchCalls[1]!.body).toEqual({ mail_startup_account_id: '' });

    // Reading & triage.
    await fireEvent.press(screen.getByTestId('mail-settings-conversation-grouping-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-mark-read-delay-manual'));
    await fireEvent.press(screen.getByTestId('mail-settings-mark-read-on-archive-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-mark-read-on-trash-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-mark-read-on-move-row'));

    // Composing.
    await fireEvent.press(screen.getByTestId('mail-settings-undo-send-30'));
    await fireEvent.press(screen.getByTestId('mail-settings-inline-image-size-small'));
    await fireEvent.press(screen.getByTestId('mail-settings-send-checks-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-suggest-follow-up-row'));

    // Built-in Mail Views: hide Newsletters, then show Newsletters again.
    await fireEvent.press(screen.getByTestId('mail-settings-view-newsletters-row'));
    await fireEvent.press(screen.getByTestId('mail-settings-view-newsletters-row'));

    await waitFor(() => {
      expect(state.patchCalls).toHaveLength(13);
    });

    const bodies = state.patchCalls.slice(2).map((call) => call.body);
    expect(bodies).toEqual([
      { mail_conversation_grouping: false },
      { mail_mark_read_delay: 'manual' },
      { mail_mark_read_on_archive: false },
      { mail_mark_read_on_trash: false },
      { mail_mark_read_on_move: true },
      { mail_undo_send_seconds: 30 },
      { mail_inline_image_size: 'small' },
      { mail_send_checks_enabled: false },
      { mail_suggest_follow_up: false },
      { mail_hidden_views: ['newsletters'] },
      { mail_hidden_views: [] },
    ]);

    // Every single PATCH carried the latest sequential If-Match ETag and never touched mail_density or Appearance.
    for (const call of state.patchCalls) {
      expect(call.ifMatch).toMatch(/^"prefs-v\d+"$/);
      expect(call.body).not.toHaveProperty('mail_density');
      expect(call.body).not.toHaveProperty('theme');
      expect(call.body).not.toHaveProperty('mode');
      expect(call.body).not.toHaveProperty('surface');
    }

    // Web handoff link opens Instance web Mail settings.
    const webButton = screen.getByTestId('mail-settings-open-web');
    expect(screen.getByText('Manage Mail Accounts & Mail Rules on the web')).toBeTruthy();
    await fireEvent.press(webButton);
    await waitFor(() => {
      expect(openWebBrowser).toHaveBeenCalledWith('https://outpost.example.com/settings/mail');
    });
  });

  it('renders cleanly inside SettingsScreen across Light/Dark modes and all Surface styles on phone and tablet', async () => {
    const configs: readonly {
      width: number;
      height: number;
      mode: ModePreference;
      surface: SurfaceStyle;
    }[] = [
      { width: 375, height: 812, mode: 'light', surface: 'inset' },
      { width: 375, height: 812, mode: 'dark', surface: 'flat' },
      { width: 1024, height: 768, mode: 'light', surface: 'inset' },
      { width: 1024, height: 768, mode: 'light', surface: 'hybrid' },
      { width: 1024, height: 768, mode: 'dark', surface: 'flat' },
    ];

    for (const cfg of configs) {
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: cfg.width,
        height: cfg.height,
        scale: 2,
        fontScale: 1,
      });
      const view = await render(
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: cfg.width, height: cfg.height },
            insets: { top: 20, right: 0, bottom: 20, left: 0 },
          }}
        >
          <ThemeProvider
            initialPaletteId="graphite"
            initialMode={cfg.mode}
            initialSurface={cfg.surface}
          >
            <SettingsScreen initialSection="mail" />
          </ThemeProvider>
        </SafeAreaProvider>,
      );

      expect(screen.getByTestId('mail-settings-screen')).toBeTruthy();
      expect(screen.getByTestId('mail-settings-density-control')).toBeTruthy();
      expect(screen.getByTestId('mail-settings-avatars-switch')).toBeTruthy();
      await view.unmount();
    }
  });
});

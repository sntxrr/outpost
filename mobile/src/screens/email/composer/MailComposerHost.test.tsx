import { createOutpostClient, type components, type OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet, Text, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import type { CalendarResource } from '../../../calendar-primitives';
import {
  AppShell,
  openComposer,
  resetComposerBus,
} from '../../../navigation';
import {
  MAIL_PENDING_ACTIONS,
  type PendingChangesEngine,
  type WaitingMailReminderController,
} from '../../../queue';
import type { DurableMailStagingStore } from '../../../storage/durable-staging';
import { resetToastStore, ToastHost } from '../../../surfaces';
import { ThemeProvider, type ModePreference, type SurfaceStyle } from '../../../theme';
import type { ComposerBootstrapData } from './composer-api';
import { MailComposerHost, type MailComposerHostProps } from './MailComposerHost';
import type {
  MailAccountResource,
  MailDraftResource,
  MailIdentityResource,
  MailOutboxResource,
  MailSignatureResource,
} from './types';

// Mock the Expo DOM component cleanly so RNTL verifies the real ComposerEngineEditor
// + WarmDomEditorHost lifecycle without needing a real WKWebView/Chromium process.
let mockDomMountCount = 0;
let mockDomUnmountCount = 0;

jest.mock('../../../mail/composer-engine/ComposeEditorDom', () => {
  const ReactMock = jest.requireActual('react') as typeof import('react');
  const { View: RNView } = jest.requireActual('react-native') as typeof import('react-native');

  const MockComposeEditorDom = ReactMock.forwardRef(
    (
      props: {
        readonly onDomReady?: () => void;
        readonly onHtmlChange?: (html: string, revision: number) => void;
        readonly onHtmlSnapshot?: (requestId: string, html: string) => void;
      },
      ref: React.Ref<unknown>,
    ) => {
      const latestHtmlRef = ReactMock.useRef('<p></p>');

      ReactMock.useEffect(() => {
        mockDomMountCount += 1;
        props.onDomReady?.();
        return () => {
          mockDomUnmountCount += 1;
        };
      }, []);

      ReactMock.useImperativeHandle(ref, () => ({
        loadDraft: (json: string) => {
          try {
            const parsed = JSON.parse(json) as { html?: string };
            latestHtmlRef.current = parsed.html ?? '<p></p>';
          } catch {
            // ignore
          }
        },
        execCommand: jest.fn(),
        setLink: jest.fn(),
        insertInlineImage: jest.fn(),
        updatePreviewMap: jest.fn(),
        setSelectedImageWidth: jest.fn(),
        setSelectedImageAlt: jest.fn(),
        removeSelectedImage: jest.fn(),
        clearImageSelection: jest.fn(),
        setSignatureHtml: jest.fn(),
        focusEditor: jest.fn(),
        blurEditor: jest.fn(),
        selectFirstInlineImage: jest.fn(),
        requestHtmlSnapshot: (requestId: string) => {
          props.onHtmlSnapshot?.(requestId, latestHtmlRef.current);
        },
      }));

      return ReactMock.createElement(RNView, { testID: 'mock-compose-editor-dom' });
    },
  );

  return {
    __esModule: true,
    default: MockComposeEditorDom,
  };
});

jest.mock('../../../../modules/mail-html-webview/src', () => {
  const ReactMock = jest.requireActual('react') as typeof import('react');
  const { View: RNView, Text: RNText } = jest.requireActual(
    'react-native',
  ) as typeof import('react-native');
  return {
    MailHtmlWebView: ({ html, testID }: { html: string; testID?: string }) =>
      ReactMock.createElement(
        RNView,
        { testID: testID ?? 'mail-html-webview' },
        ReactMock.createElement(RNText, { testID: 'mock-mail-html-content' }, html),
      ),
  };
});

const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, left: 0, right: 0, bottom: 34 },
};

const WORK_ACCOUNT = {
  id: 'mac_work',
  name: 'Work Mail',
  email: 'maya@work.example',
  provider: 'generic',
  color: '#2563eb',
  plain_text_default: false,
  smtp_max_message_bytes: 25 * 1024 * 1024,
  sync_status: 'ok',
  sync_window_days: 90,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_mac_work',
} as unknown as MailAccountResource;

const PERSONAL_ACCOUNT = {
  id: 'mac_personal',
  name: 'Personal',
  email: 'maya@home.example',
  provider: 'generic',
  color: '#16a34a',
  plain_text_default: true,
  smtp_max_message_bytes: 10 * 1024 * 1024,
  sync_status: 'ok',
  sync_window_days: 90,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_mac_personal',
} as unknown as MailAccountResource;

const WORK_SIG: MailSignatureResource = {
  id: 'sig_work',
  name: 'Work',
  body_html: '<p>Best,<br>Maya Lin (Work)</p>',
  body_text: 'Best,\nMaya Lin (Work)',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sig_work',
};

const PERSONAL_SIG: MailSignatureResource = {
  id: 'sig_personal',
  name: 'Personal',
  body_html: '<p>Cheers,<br>Maya</p>',
  body_text: 'Cheers,\nMaya',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sig_personal',
};

const WORK_IDENTITY: MailIdentityResource = {
  id: 'sid_work',
  account_id: WORK_ACCOUNT.id,
  display_name: 'Maya Lin',
  email: 'maya@work.example',
  is_primary: true,
  reply_to: '',
  new_signature_id: WORK_SIG.id,
  new_signature_html: WORK_SIG.body_html,
  new_signature_text: WORK_SIG.body_text,
  reply_signature_id: WORK_SIG.id,
  reply_signature_html: WORK_SIG.body_html,
  reply_signature_text: WORK_SIG.body_text,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sid_work',
};

const PERSONAL_IDENTITY: MailIdentityResource = {
  id: 'sid_personal',
  account_id: PERSONAL_ACCOUNT.id,
  display_name: 'Maya Home',
  email: 'maya@home.example',
  is_primary: true,
  reply_to: '',
  new_signature_id: PERSONAL_SIG.id,
  new_signature_html: PERSONAL_SIG.body_html,
  new_signature_text: PERSONAL_SIG.body_text,
  reply_signature_id: PERSONAL_SIG.id,
  reply_signature_html: PERSONAL_SIG.body_html,
  reply_signature_text: PERSONAL_SIG.body_text,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_sid_personal',
};

const SAMPLE_CALENDAR = {
  id: 'cal_local_1',
  name: 'Personal',
  color: '#2563eb',
  is_default: true,
  read_only: false,
  source: 'local',
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  etag: 'etag_cal_1',
} as unknown as CalendarResource;

const BOOTSTRAP: ComposerBootstrapData = {
  accounts: [WORK_ACCOUNT, PERSONAL_ACCOUNT],
  identities: [WORK_IDENTITY, PERSONAL_IDENTITY],
  signatures: [WORK_SIG, PERSONAL_SIG],
  preferences: {
    mail_inline_image_size: 'large',
    mail_send_checks_enabled: true,
    mail_suggest_follow_up: true,
    mail_undo_send_seconds: 5,
    calendar_timezone: 'America/New_York',
    mail_invite_calendar_id: SAMPLE_CALENDAR.id,
  },
};

function setWindowSize(width: number, height: number) {
  jest.spyOn(Dimensions, 'get').mockImplementation(
    () => ({ width, height, scale: 2, fontScale: 1 }),
  );
  jest.spyOn(Dimensions, 'addEventListener').mockImplementation(() => ({
    remove: jest.fn(),
  }));
}

async function renderHost(options?: {
  readonly width?: number;
  readonly height?: number;
  readonly surface?: SurfaceStyle;
  readonly mode?: ModePreference;
  readonly hostProps?: Partial<MailComposerHostProps>;
}) {
  const width = options?.width ?? 390;
  const height = options?.height ?? 844;
  setWindowSize(width, height);
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  await render(
    <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
      <QueryClientProvider client={queryClient}>
        <ThemeProvider
          initialMode={options?.mode ?? 'light'}
        >
          <AppShell activeRoute="email" onNavigate={jest.fn()}>
            <View testID="active-email-screen">
              <Text>Inbox</Text>
            </View>
            <MailComposerHost
              initialBootstrap={BOOTSTRAP}
              calendars={[SAMPLE_CALENDAR]}
              autosaveDelayMs={60_000}
              {...options?.hostProps}
            />
          </AppShell>
          <ToastHost reduceMotion />
        </ThemeProvider>
      </QueryClientProvider>
    </SafeAreaProvider>,
  );
}

describe('MailComposerHost (Wave 1 #1093)', () => {
  beforeEach(() => {
    resetComposerBus();
    resetToastStore();
    mockDomMountCount = 0;
    mockDomUnmountCount = 0;
  });

  afterEach(async () => {
    await cleanup();
    resetToastStore();
    resetComposerBus();
    jest.restoreAllMocks();
  });

  it('renders full-screen sheet on phones (<768pt) and centered modal sheet on tablets (>=768pt) across all 3 Surface styles in Light & Dark', async () => {
    // 1. Phone (<768pt)
    await renderHost({ width: 390, height: 844, surface: 'inset', mode: 'light' });
    await act(async () => {
      openComposer({ mode: 'new', source: 'email' });
    });
    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.queryByTestId('composer-tablet-sheet')).toBeNull();
    await cleanup();

    // 2. Tablet (>=768pt) across all 3 Surface styles in Light & Dark
    const surfaces: SurfaceStyle[] = ['inset', 'hybrid', 'flat'];
    const modes: ModePreference[] = ['light', 'dark'];

    for (const surface of surfaces) {
      for (const mode of modes) {
        resetComposerBus();
        await renderHost({ width: 1024, height: 768, surface, mode });
        await act(async () => {
          openComposer({ mode: 'new', source: 'contacts' });
        });
        expect(screen.getByTestId('composer-tablet-sheet')).toBeTruthy();
        expect(screen.queryByTestId('composer-phone-sheet')).toBeNull();
        expect(screen.getByTestId('composer-tablet-backdrop')).toBeTruthy();
        await cleanup();
      }
    }
  });

  it('collapses into the persistent Minimize bar via AppShell and restores without unmounting the warm Tiptap DOM host', async () => {
    await renderHost({ width: 390, height: 844 });

    await act(async () => {
      openComposer({
        mode: 'new',
        to: [{ email: 'alice@example.com', name: 'Alice' }],
        subject: 'Quarterly review',
        source: 'email',
      });
    });

    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.getByTestId('composer-subject-input').props.value).toBe('Quarterly review');

    // Minimize into AppShell's minimize-bar slot
    await fireEvent.press(screen.getByTestId('composer-minimize-button'));

    expect(screen.queryByTestId('composer-phone-sheet')).toBeNull();
    expect(screen.getByTestId('shell-minimize-bar-slot')).toBeTruthy();
    expect(screen.getByTestId('composer-minimize-bar')).toBeTruthy();
    expect(screen.getByTestId('composer-minimize-bar-title').props.children).toBe(
      'Quarterly review',
    );
    // Warm DOM host mounted at most once and never unmounted across minimize/restore
    expect(mockDomMountCount).toBeLessThanOrEqual(1);
    expect(mockDomUnmountCount).toBe(0);

    // Restore from Minimize bar
    await fireEvent.press(screen.getByTestId('composer-minimize-bar-restore'));
    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.queryByTestId('composer-minimize-bar')).toBeNull();
    expect(screen.getByTestId('composer-subject-input').props.value).toBe('Quarterly review');
    expect(mockDomUnmountCount).toBe(0);
  });

  it('supports From cross-account swap and auto-swaps an untouched signature cleanly', async () => {
    await renderHost({ width: 390, height: 844 });

    await act(async () => {
      openComposer({ mode: 'new', accountId: WORK_ACCOUNT.id, source: 'email' });
    });

    expect(screen.getByTestId('composer-from-value').props.children).toContain('maya@work.example');
    expect(screen.getByTestId('composer-signature-preview').props.children).toContain(
      'Maya Lin (Work)',
    );

    // Switch to Personal identity on mac_personal (cross-account move)
    await fireEvent.press(screen.getByTestId('composer-from-row'));
    expect(screen.getByTestId('composer-identity-picker')).toBeTruthy();
    await fireEvent.press(screen.getByTestId(`composer-identity-option-${PERSONAL_IDENTITY.id}`));

    expect(screen.getByTestId('composer-from-value').props.children).toContain('maya@home.example');
    expect(screen.getByTestId('composer-signature-preview').props.children).toContain('Cheers');
  });

  it('renders the Add invite strip on Calendar primitives and enforces ADR-0036 offline foreground-only notice + queue handoff', async () => {
    const enqueued: { action: string; payload: Record<string, unknown> }[] = [];
    const fakeQueueEngine = {
      enqueue: jest.fn(async (input: { action: string; payload: Record<string, unknown> }) => {
        enqueued.push({ action: input.action, payload: input.payload });
        return {
          id: `chg_${enqueued.length}`,
          itemKey: 'mail_draft:local_drf_test',
          action: input.action,
          payload: input.payload,
          status: 'pending',
        };
      }),
    } as unknown as PendingChangesEngine;

    const fakeStagingStore = {
      upsertDraftLink: jest.fn(async () => ({})),
      cleanupDraftStaging: jest.fn(async () => undefined),
    } as unknown as DurableMailStagingStore;

    const scheduleForQueuedEmail = jest.fn(async () => ({
      status: 'scheduled' as const,
      notificationId: 'notif_1',
      triggerAtMs: Date.now() + 7_200_000,
    }));
    const fakeWaitingReminder = {
      scheduleForQueuedEmail,
    } as unknown as WaitingMailReminderController;

    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        isOfflineOverride: true,
        queueEngine: fakeQueueEngine,
        stagingStore: fakeStagingStore,
        waitingMailReminder: fakeWaitingReminder,
      },
    });

    await act(async () => {
      openComposer({
        mode: 'new',
        to: [{ email: 'bob@example.com', name: 'Bob' }],
        subject: 'Design sync',
        source: 'email',
      });
    });

    // Toggle "Add invite" strip
    await fireEvent.press(screen.getByTestId('composer-add-invite-button'));
    expect(screen.getByTestId('composer-invite-strip')).toBeTruthy();
    // ADR-0036 offline foreground-only notice is shown
    expect(screen.getByTestId('composer-invite-offline-notice')).toBeTruthy();

    // Fill invite location and video link
    await fireEvent.changeText(screen.getByTestId('composer-invite-location-input'), 'Room 4B');
    await fireEvent.changeText(
      screen.getByTestId('composer-invite-video-input'),
      'https://meet.example/design-sync',
    );

    // Queue send while offline
    await fireEvent.press(screen.getByTestId('composer-send-button'));

    await waitFor(() => {
      expect(enqueued.length).toBe(2);
    });

    expect(enqueued[0]!.action).toBe(MAIL_PENDING_ACTIONS.DRAFT_CREATE);
    expect(enqueued[0]!.payload.draft).toMatchObject({
      subject: 'Design sync',
      calendar_invite: expect.objectContaining({
        location: 'Room 4B',
        conference_url: 'https://meet.example/design-sync',
      }),
    });

    expect(enqueued[1]!.action).toBe(MAIL_PENDING_ACTIONS.DRAFT_SEND);
    expect(enqueued[1]!.payload.hasCalendarInvite).toBe(true);
    expect(scheduleForQueuedEmail).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('composer-phone-sheet')).toBeNull();
  });

  it('shows collapsed quote_html in read-only MailHtmlReader, supports Remove quote, and surfaces Undo Send toast online', async () => {
    const savedDraft: MailDraftResource = {
      id: 'drf_online_1',
      account_id: WORK_ACCOUNT.id,
      identity_id: WORK_IDENTITY.id,
      to: [{ address: 'bob@example.com', name: 'Bob' }],
      cc: [],
      bcc: [],
      subject: 'Re: Launch plan',
      plain_text: false,
      body_html: '<p>Looks good!</p>',
      quote_html: '<p>Original message from Bob</p>',
      source_kind: 'reply',
      source_message_id: 'msg_orig_1',
      attachments: [],
      etag: 'etag_drf_1',
      created_at: '2026-05-11T14:00:00Z',
      updated_at: '2026-05-11T14:00:00Z',
    };
    const outboxRes: MailOutboxResource = {
      id: 'obx_1',
      account_id: WORK_ACCOUNT.id,
      draft_id: 'drf_online_1',
      subject: 'Re: Launch plan',
      recipients: ['bob@example.com'],
      attempts: 0,
      calendar_event_state: 'none',
      created_at: '2026-05-11T14:00:00Z',
      deliver_at: '2026-05-11T14:00:05Z',
      etag: 'etag_obx_1',
      message_id: 'msg_out_1',
      sent_copy: 'pending',
      status: 'queued',
      updated_at: '2026-05-11T14:00:00Z',
    };

    const fakeApiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/mail/drafts/{id}') {
          return { data: savedDraft };
        }
        return { data: null };
      }),
      POST: jest.fn(async (path: string) => {
        if (path === '/api/v1/mail/drafts/{id}/send') {
          return { data: outboxRes };
        }
        if (path === '/api/v1/mail/outbox/{id}/undo') {
          return { data: savedDraft };
        }
        return { data: savedDraft };
      }),
      PUT: jest.fn(async () => ({ data: savedDraft })),
      DELETE: jest.fn(async () => ({ data: null })),
    } as unknown as OutpostApiClient;

    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        apiClient: fakeApiClient,
        isOfflineOverride: false,
      },
    });

    await act(async () => {
      openComposer({ mode: 'draft', draftId: 'drf_online_1', source: 'draft' });
    });

    await waitFor(() => {
      expect(screen.getByTestId('composer-quote-section')).toBeTruthy();
    });

    // Expand collapsed quote in MailHtmlReader
    await fireEvent.press(screen.getByTestId('composer-quote-toggle'));
    expect(screen.getByTestId('composer-quote-html-reader')).toBeTruthy();

    // Remove quote
    await fireEvent.press(screen.getByTestId('composer-quote-remove-button'));
    expect(screen.queryByTestId('composer-quote-section')).toBeNull();

    // Send online -> shows global ToastHost Undo Send toast (zero legacy local UndoSendToast view)
    await fireEvent.press(screen.getByTestId('composer-send-button'));
    await waitFor(() => {
      expect(screen.getByTestId('toast-item')).toBeTruthy();
    });
    expect(screen.queryByTestId('composer-undo-send-toast')).toBeNull();
    expect(screen.getByTestId('toast-message').props.children).toMatch(/Message sent · 5s/i);

    // Tap Undo -> restores draft directly back into composer
    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => {
      expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    });
    expect(screen.getByTestId('composer-subject-input').props.value).toBe('Re: Launch plan');
  });

  it('honors account plain_text_default and surfaces local Follow-up suggestion chip + empty subject Send check', async () => {
    await renderHost({ width: 390, height: 844 });

    // Open new message on PERSONAL_ACCOUNT which has plain_text_default: true
    await act(async () => {
      openComposer({
        mode: 'new',
        accountId: PERSONAL_ACCOUNT.id,
        to: [{ email: 'sam@example.com' }],
        source: 'email',
      });
    });

    expect(screen.getByTestId('composer-plain-body-input')).toBeTruthy();

    // Type a deadline phrase -> local Follow-up suggestion chip appears
    await fireEvent.changeText(
      screen.getByTestId('composer-plain-body-input'),
      'Please send the signed invoice by Friday.',
    );
    expect(screen.getByTestId('composer-followup-suggestion-chip')).toBeTruthy();

    // Accept Follow-up suggestion chip
    await fireEvent.press(screen.getByTestId('composer-followup-suggestion-accept'));
    expect(screen.queryByTestId('composer-followup-suggestion-chip')).toBeNull();

    // Tap Send with empty subject -> local empty_subject Send check prompts before sending
    await fireEvent.press(screen.getByTestId('composer-send-button'));
    expect(screen.getByTestId('composer-send-check-empty_subject')).toBeTruthy();
    expect(screen.getByTestId('composer-send-checks-confirm')).toBeTruthy();
  });

  it('autocompletes To recipients from Contacts/recent correspondents, swaps signatures via SwipeDismissSheet picker, offers Attach from Drive, and shows inline error on oversized local attachments', async () => {
    const searchMock = jest.fn(async () => [
      {
        address: 'sarah.chen@example.com',
        name: 'Sarah Chen',
        organization: 'Outpost',
        source: 'contact' as const,
      },
    ]);
    const pickers = {
      pickPhotoFromCamera: jest.fn(async () => null),
      pickPhotoFromLibrary: jest.fn(async () => null),
      pickDocument: jest.fn(async () => ({
        uri: 'file:///tmp/huge.zip',
        filename: 'huge.zip',
        mimeType: 'application/zip',
        sizeBytes: 30 * 1024 * 1024, // exceeds 25 MB limit
      })),
      readFileBytes: jest.fn(async () => new Uint8Array([1, 2, 3])),
    };

    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        onSearchSuggestions: searchMock,
        attachmentPickers: pickers,
      },
    });

    await act(async () => {
      openComposer({ mode: 'new', accountId: WORK_ACCOUNT.id, source: 'email' });
    });

    // Autocomplete To field
    const toInput = screen.getByTestId('composer-input-to');
    await fireEvent(toInput, 'focus');
    await fireEvent.changeText(toInput, 'sarah');
    await waitFor(() => {
      expect(screen.getByTestId('composer-suggestion-to-sarah.chen@example.com')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('composer-suggestion-to-sarah.chen@example.com'));
    expect(screen.getByTestId('composer-chip-to-sarah.chen@example.com')).toBeTruthy();

    // Insert signature picker -> rendered on SwipeDismissSheet -> select No signature
    await fireEvent.press(screen.getByTestId('composer-signature-change'));
    expect(screen.getByTestId('composer-signature-picker')).toBeTruthy();
    expect(screen.getByTestId('composer-signature-picker-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-signature-option-none'));
    expect(screen.queryByTestId('composer-signature-preview')).toBeNull();

    // Attachment source sheet is rendered on SwipeDismissSheet, includes Attach from Drive, and surfaces clear inline size error
    await fireEvent.press(screen.getByTestId('composer-attach-button'));
    const attachPicker = screen.getByTestId('composer-attach-picker');
    expect(attachPicker).toBeTruthy();
    expect(screen.getByTestId('composer-attach-picker-grab-handle')).toBeTruthy();
    expect(within(attachPicker).getByTestId('composer-attach-drive')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-attach-document'));

    await waitFor(() => {
      expect(screen.getByTestId('composer-size-error')).toBeTruthy();
    });
    expect(screen.getByText(/huge\.zip/i)).toBeTruthy();
  });

  it('honors mail_startup_account_id (Spec #20), allows attaching to a blank draft (Spec #17), shows Signature slot in plain-text mode (Spec #3), and saves instead of deleting on Minimize X (Spec #34)', async () => {
    const deleteSpy = jest.fn(async () => ({ data: null }));
    const fakeApiClient = {
      POST: jest.fn(async () => ({
        data: {
          id: 'drf_blank_1',
          etag: '"etag-1"',
          account_id: PERSONAL_ACCOUNT.id,
          identity_id: PERSONAL_IDENTITY.id,
          to: [],
          cc: [],
          bcc: [],
          subject: '',
          body_html: '<p></p>',
          body_text: '',
          plain_text: false,
          quote_html: '',
          attachments: [],
        },
      })),
      PUT: jest.fn(async () => ({ data: { id: 'drf_blank_1', etag: '"etag-2"' } })),
      DELETE: deleteSpy,
    } as unknown as OutpostApiClient;

    const stageAttachment = jest.fn(async () => ({
      id: 'stg_blank_1',
      draftLocalKey: 'local_1',
      pendingChangeId: null,
      placeholderId: null,
      localRelPath: 'mail-attachments/local_1/stg_blank_1.pdf',
      absolutePath: '/tmp/stg_blank_1.pdf',
      filename: 'spec.pdf',
      contentType: 'application/pdf',
      byteSize: 4,
      isInline: false,
      width: null,
      height: null,
      serverDraftId: null,
      serverAttachmentId: null,
      serverContentUrl: null,
      status: 'staged' as const,
      createdAt: '2026-12-19T00:00:00.000Z',
      updatedAt: '2026-12-19T00:00:00.000Z',
    }));
    const deleteStagedAttachment = jest.fn(async () => true);

    const pickers = {
      pickPhotoFromCamera: jest.fn(async () => null),
      pickPhotoFromLibrary: jest.fn(async () => null),
      pickDocument: jest.fn(async () => ({
        uri: 'file:///tmp/spec.pdf',
        filename: 'spec.pdf',
        mimeType: 'application/pdf',
        sizeBytes: 4,
      })),
      readFileBytes: jest.fn(async () => new Uint8Array([0x25, 0x50, 0x44, 0x46])),
    };

    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        apiClient: fakeApiClient,
        initialBootstrap: {
          ...BOOTSTRAP,
          preferences: {
            ...BOOTSTRAP.preferences,
            mail_startup_account_id: PERSONAL_ACCOUNT.id,
          },
        },
        stagingStore: {
          stageAttachment,
          deleteStagedAttachment,
          cleanupDraftStaging: jest.fn(async () => undefined),
        } as unknown as MailComposerHostProps['stagingStore'],
        attachmentPickers: pickers,
      },
    });

    await act(async () => {
      openComposer({ mode: 'new', source: 'email' });
    });

    // Startup account preference selects Personal identity on new compose (Spec #20).
    expect(screen.getByText(/maya@home\.example/i)).toBeTruthy();

    // Attach on a completely blank draft succeeds without error (Spec #17).
    await fireEvent.press(screen.getByTestId('composer-attach-button'));
    await fireEvent.press(screen.getByTestId('composer-attach-document'));

    await waitFor(() => {
      expect(stageAttachment).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('composer-attachment-stg_blank_1')).toBeTruthy();
    });

    // Removing the staged attachment cleans up durable staging bytes (Spec #34).
    await fireEvent.press(screen.getByTestId('composer-attachment-remove-stg_blank_1'));
    expect(deleteStagedAttachment).toHaveBeenCalledWith('stg_blank_1');

    // Personal account defaults to plain-text mode -> Signature slot remains accessible (Spec #3).
    expect(screen.getByTestId('composer-plain-body-input')).toBeTruthy();
    expect(screen.getByTestId('composer-signature-slot')).toBeTruthy();
    expect(screen.getByTestId('composer-signature-change')).toBeTruthy();

    // Minimize, then press X on minimize bar -> closes cleanly WITHOUT deleting the draft (Spec #34).
    await fireEvent.press(screen.getByTestId('composer-minimize-button'));
    expect(screen.getByTestId('composer-minimize-bar')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('composer-minimize-bar-close'));
    expect(screen.queryByTestId('composer-minimize-bar')).toBeNull();
    expect(deleteSpy).not.toHaveBeenCalled();
  });

  it('attaches files from Drive via DriveFilePickerSheet, surfaces over-limit errors cleanly, and disables Attach from Drive offline', async () => {
    const driveRoot: components['schemas']['Item'][] = [
      {
        id: 'fld_docs',
        kind: 'folder',
        name: 'Docs',
        path: 'Docs',
        hidden: false,
        starred: false,
        size_bytes: 0,
      },
      {
        id: 'itm_over_server',
        kind: 'file',
        name: 'ServerRejected.pdf',
        path: 'ServerRejected.pdf',
        hidden: false,
        starred: false,
        size_bytes: 2 * 1024 * 1024,
      },
    ];
    const driveDocs: components['schemas']['Item'][] = [
      {
        id: 'itm_brief',
        kind: 'file',
        name: 'Brief.pdf',
        path: 'Docs/Brief.pdf',
        hidden: false,
        starred: false,
        size_bytes: 42_000,
      },
    ];
    const fromDriveCalls: { draftId: string; itemId: string }[] = [];
    let failTransientOnce = true;
    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(req ? req.url : String(input));
      const method = (req ? req.method : init?.method ?? 'GET').toUpperCase();
      const readJsonBody = async <T,>(): Promise<T> => {
        const raw = req ? await req.text() : init?.body ? String(init.body) : '';
        return (raw ? JSON.parse(raw) : {}) as T;
      };
      if (url.pathname === '/api/v1/drive/items') {
        const parentId = url.searchParams.get('parent_id');
        return new Response(
          JSON.stringify({
            items:
              parentId === 'fld_docs'
                ? [
                    ...driveDocs,
                    {
                      id: 'itm_notes',
                      kind: 'file',
                      name: 'Notes.txt',
                      path: 'Docs/Notes.txt',
                      hidden: false,
                      starred: false,
                      size_bytes: 1_024,
                    },
                  ]
                : driveRoot,
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/mail/drafts' && method === 'POST') {
        return new Response(
          JSON.stringify({
            id: 'drf_drive_1',
            etag: '"drf-1"',
            account_id: WORK_ACCOUNT.id,
            identity_id: WORK_IDENTITY.id,
            to: [],
            cc: [],
            bcc: [],
            subject: '',
            plain_text: false,
            body_html: '<p></p>',
            quote_html: '',
            attachments: [],
            created_at: '2026-12-20T00:00:00Z',
            updated_at: '2026-12-20T00:00:00Z',
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/mail/drafts/drf_drive_1/attachments/from-drive') {
        const body = await readJsonBody<{ item_id: string }>();
        fromDriveCalls.push({ draftId: 'drf_drive_1', itemId: body.item_id });
        if (body.item_id === 'itm_over_server') {
          return new Response(
            JSON.stringify({
              code: 'message_too_large',
              detail: 'Message would exceed the 25 MB account limit.',
              share_link_available: true,
            }),
            { status: 422, headers: { 'content-type': 'application/problem+json' } },
          );
        }
        if (body.item_id === 'itm_notes' && failTransientOnce) {
          failTransientOnce = false;
          return new Response(
            JSON.stringify({
              detail: 'Temporary storage error.',
            }),
            { status: 503, headers: { 'content-type': 'application/problem+json' } },
          );
        }
        return new Response(
          JSON.stringify({
            id: body.item_id === 'itm_notes' ? 'att_drive_2' : 'att_drive_1',
            filename: body.item_id === 'itm_notes' ? 'Notes.txt' : 'Brief.pdf',
            content_type: body.item_id === 'itm_notes' ? 'text/plain' : 'application/pdf',
            size_bytes: body.item_id === 'itm_notes' ? 1_024 : 42_000,
            inline: false,
            content_url: `/api/v1/mail/drafts/drf_drive_1/attachments/${body.item_id === 'itm_notes' ? 'att_drive_2' : 'att_drive_1'}`,
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://outpost.example.test',
      fetch: fakeFetch,
    });

    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        apiClient,
        isOfflineOverride: false,
      },
    });

    await act(async () => {
      openComposer({ mode: 'new', accountId: WORK_ACCOUNT.id, source: 'email' });
    });

    // 1. Open Attach -> Attach from Drive -> browse Docs -> select Brief.pdf + Notes.txt
    //    Notes.txt fails once transiently -> reports "Attached 1 of 2" -> retry attaches ONLY Notes.txt (no duplicate Brief.pdf)
    await fireEvent.press(screen.getByTestId('composer-attach-button'));
    await fireEvent.press(screen.getByTestId('composer-attach-drive'));
    await fireEvent.press(await screen.findByTestId('composer-drive-file-picker-item-fld_docs'));
    await fireEvent.press(await screen.findByTestId('composer-drive-file-picker-item-itm_brief'));
    await fireEvent.press(screen.getByTestId('composer-drive-file-picker-item-itm_notes'));
    await fireEvent.press(screen.getByTestId('composer-drive-file-picker-confirm'));

    await waitFor(() => {
      expect(screen.getByTestId('composer-drive-file-picker-error')).toBeTruthy();
    });
    expect(screen.getByTestId('composer-drive-file-picker-error').props.children).toMatch(
      /Attached 1 of 2 files.*Temporary storage error/i,
    );

    // Retry confirm -> skips already-attached Brief.pdf and finishes Notes.txt
    await fireEvent.press(screen.getByTestId('composer-drive-file-picker-confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('composer-attachment-att_drive_1')).toBeTruthy();
      expect(screen.getByTestId('composer-attachment-att_drive_2')).toBeTruthy();
    });
    expect(screen.getByText('Brief.pdf')).toBeTruthy();
    expect(screen.getByText('Notes.txt')).toBeTruthy();
    expect(fromDriveCalls).toEqual([
      { draftId: 'drf_drive_1', itemId: 'itm_brief' },
      { draftId: 'drf_drive_1', itemId: 'itm_notes' },
      { draftId: 'drf_drive_1', itemId: 'itm_notes' },
    ]);

    // 2. Server 422 message_too_large shows clean error inside DriveFilePickerSheet without duplicating composer-size-error
    await fireEvent.press(screen.getByTestId('composer-attach-button'));
    await fireEvent.press(screen.getByTestId('composer-attach-drive'));
    await fireEvent.press(
      await screen.findByTestId('composer-drive-file-picker-item-itm_over_server'),
    );
    await fireEvent.press(screen.getByTestId('composer-drive-file-picker-confirm'));
    await waitFor(() => {
      expect(screen.getByTestId('composer-drive-file-picker-error')).toBeTruthy();
    });
    expect(screen.getByTestId('composer-drive-file-picker-error').props.children).toBe(
      'Message would exceed the 25 MB account limit.',
    );
    expect(screen.queryByTestId('composer-size-error')).toBeNull();

    // 3. Offline disables Attach from Drive option
    await cleanup();
    resetComposerBus();
    await renderHost({
      width: 390,
      height: 844,
      hostProps: {
        apiClient,
        isOfflineOverride: true,
      },
    });
    await act(async () => {
      openComposer({ mode: 'new', accountId: WORK_ACCOUNT.id, source: 'email' });
    });
    await fireEvent.press(screen.getByTestId('composer-attach-button'));
    expect(screen.getByTestId('composer-attach-drive').props.accessibilityState?.disabled).toBe(
      true,
    );
  });

  it('minimizes MailComposerSheet via downward header pan gesture without unmounting the warm TipTap WebView, and uses SingleLineSearchInput in RecipientField', async () => {
    await renderHost({ width: 390, height: 844 });

    await act(async () => {
      openComposer({
        mode: 'new',
        to: [{ email: 'alice@example.com', name: 'Alice' }],
        subject: 'Pan to minimize',
        source: 'email',
      });
    });

    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.getByTestId('composer-header-grab-handle')).toBeTruthy();

    // RecipientField uses SingleLineSearchInput (lineHeight stripped so iOS/Android text centers cleanly)
    const toInput = screen.getByTestId('composer-input-to');
    expect(toInput.props.multiline).toBe(false);
    const toInputStyle = StyleSheet.flatten(toInput.props.style);
    expect(toInputStyle.lineHeight).toBeUndefined();

    const gh = GestureHandler as unknown as {
      readonly __getMockGestureByTestId: (id: string) =>
        | {
            readonly handlers: {
              readonly onBegin?: (e: Record<string, unknown>) => void;
              readonly onStart?: (e: Record<string, unknown>) => void;
              readonly onUpdate?: (e: Record<string, unknown>) => void;
              readonly onEnd?: (e: Record<string, unknown>, success: boolean) => void;
              readonly onFinalize?: (e: Record<string, unknown>, success: boolean) => void;
            };
          }
        | undefined;
    };
    const headerPan = gh.__getMockGestureByTestId('composer-header-pan');
    expect(headerPan).toBeDefined();

    // Small drag below threshold settles back open (does not minimize)
    await act(async () => {
      headerPan!.handlers.onBegin?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
      headerPan!.handlers.onStart?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
      headerPan!.handlers.onUpdate?.({ translationX: 0, translationY: 28, velocityX: 0, velocityY: 60 });
      headerPan!.handlers.onEnd?.({ translationX: 0, translationY: 28, velocityX: 0, velocityY: 60 }, true);
      headerPan!.handlers.onFinalize?.({ translationX: 0, translationY: 28, velocityX: 0, velocityY: 60 }, true);
    });
    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.queryByTestId('composer-minimize-bar')).toBeNull();

    // Downward drag past threshold minimizes cleanly into ComposerMinimizeBar WITHOUT unmounting TipTap WebView
    await act(async () => {
      headerPan!.handlers.onBegin?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
      headerPan!.handlers.onStart?.({ translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 });
      headerPan!.handlers.onUpdate?.({ translationX: 0, translationY: 140, velocityX: 0, velocityY: 420 });
      headerPan!.handlers.onEnd?.({ translationX: 0, translationY: 140, velocityX: 0, velocityY: 420 }, true);
      headerPan!.handlers.onFinalize?.({ translationX: 0, translationY: 140, velocityX: 0, velocityY: 420 }, true);
    });

    await waitFor(() => {
      expect(screen.getByTestId('composer-minimize-bar')).toBeTruthy();
    });
    expect(screen.queryByTestId('composer-phone-sheet')).toBeNull();
    expect(mockDomMountCount).toBe(1);
    expect(mockDomUnmountCount).toBe(0);

    // Restoring from ComposerMinimizeBar reopens cleanly with zero unmounts
    await fireEvent.press(screen.getByTestId('composer-minimize-bar-restore'));
    expect(screen.getByTestId('composer-phone-sheet')).toBeTruthy();
    expect(screen.getByTestId('composer-subject-input').props.value).toBe('Pan to minimize');
    expect(mockDomMountCount).toBe(1);
    expect(mockDomUnmountCount).toBe(0);
  });
});

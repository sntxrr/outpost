import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import * as Clipboard from 'expo-clipboard';
import * as Print from 'expo-print';
import * as Sharing from 'expo-sharing';
import React from 'react';
import { Dimensions, StyleSheet, View } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { MOBILE_CAPABILITIES } from '@/auth/capabilities';
import type { CalendarResource } from '@/calendar-primitives';
import {
  AppShell,
  computePhoneBottomBarPaddingBottom,
  openInAppLink,
  OverlayDetailHost,
  resetComposerBus,
  resetLinkRouter,
  subscribeComposerRequests,
  type ComposerLaunchRequest,
} from '@/navigation';
import { BottomChromeInsetProvider } from '@/layout';
import { resetToastStore, ToastHost } from '@/surfaces';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  MAIL_PENDING_ACTIONS,
  registerMailReplayRules,
} from '@/queue';
import { prepareMailHtmlDocument } from '@/mail';
import {
  createDurableMailStagingStore,
  openCacheDatabase,
  openDurableDatabase,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
  type CacheStore,
} from '@/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
} from '@/storage/node-sqlite-adapter';
import { createInstanceReachabilityTracker } from '@/sync';
import { ThemeProvider, type SurfaceStyle } from '@/theme';
import { createOutpostClient, type components, type OutpostApiClient } from '@outpost/api-client';
import { clearDrivePickerMemory } from '../drive/drive-picker-memory';

import { AttachmentBar, formatAttachmentSize } from './AttachmentBar';
import { EmailScreen } from './EmailScreen';
import {
  EmailThreadView,
  registerEmailOverlayDetailRenderers,
  SHORT_PAUSE_READ_DELAY_MS,
} from './EmailThreadView';
import { InviteCard } from './InviteCard';
import {
  MessageReaderCard,
  resetSessionDismissedUnsubscribes,
} from './MessageReaderCard';
import { PersonActionSheet } from './PersonActionSheet';
import {
  MAIL_QUERY_KEYS,
  type MailAttachmentMeta,
  type MailInvitation,
  type MailMessageDetail,
  type SenderPhoto,
  type SenderPhotoRecord,
} from './mail-queries';

jest.mock('expo-clipboard', () => ({
  setStringAsync: jest.fn(async () => true),
}));

jest.mock('expo-sharing', () => ({
  isAvailableAsync: jest.fn(async () => true),
  shareAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-print', () => ({
  printAsync: jest.fn(async () => undefined),
}));

jest.mock('expo-file-system', () => {
  const MockFile = jest.fn().mockImplementation((...parts: unknown[]) => ({
    uri: `file:///cache/${parts.map(String).join('/')}`,
  }));
  (MockFile as unknown as Record<string, unknown>).downloadFileAsync = jest.fn(
    async (_url: string, destination: { uri?: string }) => ({
      uri: destination?.uri ?? 'file:///cache/downloaded.pdf',
    }),
  );
  (MockFile as unknown as Record<string, unknown>).canPreview = jest.fn(async () => true);
  (MockFile as unknown as Record<string, unknown>).preview = jest.fn(async () => undefined);
  return {
    File: MockFile,
    Paths: { cache: 'file:///cache' },
  };
});

describe('PersonActionSheet', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetComposerBus();
  });

  it('launches #1085 composer bus on Email, copies via expo-clipboard, adds to writable Address Book, and toggles Mail VIP', async () => {
    const requests: ComposerLaunchRequest[] = [];
    const unsubscribe = subscribeComposerRequests((req) => requests.push(req));

    const postMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/address-books/{id}/contacts') {
        return { response: { ok: true, status: 201 }, data: { contact: { id: 'cnt_1' } } };
      }
      if (path === '/api/v1/mail/vips') {
        return {
          response: { ok: true, status: 201 },
          data: { id: 'vip_1', email_address: 'maya@example.com' },
        };
      }
      return { response: { ok: false, status: 404 } };
    });
    const getMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/address-books') {
        return {
          response: { ok: true, status: 200 },
          data: {
            items: [
              { id: 'ab_ro', name: 'Synced', writable: false },
              { id: 'ab_local', name: 'Personal', writable: true },
            ],
          },
        };
      }
      return { response: { ok: false, status: 404 } };
    });
    const deleteMock = jest.fn(async () => ({ response: { ok: true, status: 204 } }));

    const apiClient = {
      GET: getMock,
      POST: postMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    const onClose = jest.fn();
    const onVipChanged = jest.fn();

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <PersonActionSheet
            visible
            person={{ name: 'Maya Lin', address: 'maya@example.com' }}
            isVip={false}
            apiClient={apiClient}
            onClose={onClose}
            onVipChanged={onVipChanged}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('Maya Lin')).toBeTruthy();
    expect(screen.getByText('maya@example.com')).toBeTruthy();

    // Copy via expo-clipboard
    await fireEvent.press(screen.getByTestId('person-sheet-copy'));
    await waitFor(() => {
      expect(Clipboard.setStringAsync).toHaveBeenCalledWith('maya@example.com');
    });

    // Add to Contacts (selects writable address book ab_local)
    await fireEvent.press(screen.getByTestId('person-sheet-add-contact'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/address-books/{id}/contacts',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'ab_local' },
          }),
        }),
      );
    });

    // Mark as Mail VIP
    await fireEvent.press(screen.getByTestId('person-sheet-vip-toggle'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/vips',
        expect.objectContaining({
          body: { email_address: 'maya@example.com' },
        }),
      );
    });
    expect(onVipChanged).toHaveBeenCalled();

    // Email via #1085 composer bus
    await fireEvent.press(screen.getByTestId('person-sheet-email'));
    expect(requests).toHaveLength(1);
    expect(requests[0]?.seed.mode).toBe('new');
    expect(requests[0]?.seed.to).toEqual([{ email: 'maya@example.com', name: 'Maya Lin' }]);
    expect(onClose).toHaveBeenCalled();

    unsubscribe();
  });

  it('removes Mail VIP when already VIP and disables online-only actions when offline', async () => {
    const deleteMock = jest.fn(async () => ({ response: { ok: true, status: 204 } }));
    const apiClient = { DELETE: deleteMock } as unknown as OutpostApiClient;
    const onVipChanged = jest.fn();

    const { rerender } = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <PersonActionSheet
            visible
            person={{ name: 'Maya Lin', address: 'maya@example.com' }}
            isVip
            vipId="vip_99"
            apiClient={apiClient}
            onClose={jest.fn()}
            onVipChanged={onVipChanged}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('Remove from VIP')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('person-sheet-vip-toggle'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(
        '/api/v1/mail/vips/{id}',
        expect.objectContaining({ params: { path: { id: 'vip_99' } } }),
      );
    });
    expect(onVipChanged).toHaveBeenCalled();

    await rerender(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <PersonActionSheet
            visible
            person={{ name: 'Maya Lin', address: 'maya@example.com' }}
            isVip
            vipId="vip_99"
            isOffline
            apiClient={apiClient}
            onClose={jest.fn()}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('person-sheet-add-contact').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByTestId('person-sheet-vip-toggle').props.accessibilityState?.disabled).toBe(
      true,
    );
  });

  it('presents PersonActionSheet on SwipeDismissSheet and dismisses on downward swipe', async () => {
    const onClose = jest.fn();
    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <PersonActionSheet
            visible
            person={{ name: 'Maya Lin', address: 'maya@example.com' }}
            isVip={false}
            onClose={onClose}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('person-action-sheet-grab-handle')).toBeTruthy();

    const mod = GestureHandler as unknown as {
      readonly __getMockGestureByTestId: (id: string) =>
        | {
            readonly handlers: Partial<
              Record<'onBegin' | 'onStart' | 'onUpdate' | 'onEnd' | 'onFinalize', (...args: unknown[]) => void>
            >;
          }
        | undefined;
    };
    const pan = mod.__getMockGestureByTestId('person-action-sheet-pan');
    expect(pan).toBeDefined();
    await act(async () => {
      const start = { x: 100, y: 40, translationX: 0, translationY: 0, velocityX: 0, velocityY: 0 };
      const end = { x: 100, y: 260, translationX: 0, translationY: 220, velocityX: 0, velocityY: 900 };
      pan!.handlers.onBegin?.(start);
      pan!.handlers.onStart?.(start);
      pan!.handlers.onUpdate?.(end);
      pan!.handlers.onEnd?.(end, true);
      pan!.handlers.onFinalize?.(end, true);
    });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('AttachmentBar', () => {
  const sampleAttachments: MailAttachmentMeta[] = [
    {
      id: 'att_1',
      part_id: '1.2',
      filename: 'quarterly-report.pdf',
      content_type: 'application/pdf',
      size_bytes: 256_000,
      inline: false,
    },
    {
      id: 'att_inline',
      part_id: '1.3',
      filename: 'logo.png',
      content_type: 'image/png',
      size_bytes: 12_000,
      inline: true,
      content_id: 'logo@inline',
    },
  ];

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('renders only non-inline attachments with native preview, OS Share, and Save to Drive (no .zip or View raw source)', async () => {
    expect(formatAttachmentSize(256_000)).toBe('250 KB');
    expect(formatAttachmentSize(1_572_864)).toBe('1.5 MB');

    await render(
      <ThemeProvider initialMode="light">
        <AttachmentBar
          messageId="msg_1"
          attachments={sampleAttachments}
          instanceUrl="https://mail.outpost.test"
          getAccessToken={async () => 'tok_abc'}
        />
      </ThemeProvider>,
    );

    expect(screen.getByText('quarterly-report.pdf')).toBeTruthy();
    expect(screen.queryByText('logo.png')).toBeNull();
    expect(screen.getByTestId('attachment-save-to-drive-1.2')).toBeTruthy();
    expect(screen.queryByTestId('attachment-save-all-to-drive')).toBeNull();
    expect(screen.queryByText(/\.zip/i)).toBeNull();
    expect(screen.queryByText(/View raw source/i)).toBeNull();

    // Share triggers expo-sharing
    await fireEvent.press(screen.getByTestId('attachment-share-1.2'));
    await waitFor(() => {
      expect(Sharing.shareAsync).toHaveBeenCalledWith(
        expect.stringContaining('quarterly-report.pdf'),
        expect.objectContaining({ mimeType: 'application/pdf' }),
      );
    });

    // Preview invokes native File.preview
    await fireEvent.press(screen.getByTestId('attachment-preview-1.2'));
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { File } = require('expo-file-system') as {
      File: { preview: jest.Mock; downloadFileAsync: jest.Mock };
    };
    await waitFor(() => {
      expect(File.preview).toHaveBeenCalled();
    });
  });

  it('shows offline notice and disables attachment download and Save to Drive when disconnected', async () => {
    const multiAttachments: MailAttachmentMeta[] = [
      ...sampleAttachments,
      {
        id: 'att_2',
        part_id: '1.4',
        filename: 'summary.txt',
        content_type: 'text/plain',
        size_bytes: 4096,
        inline: false,
      },
    ];
    await render(
      <ThemeProvider initialMode="light">
        <AttachmentBar
          messageId="msg_1"
          attachments={multiAttachments}
          instanceUrl="https://mail.outpost.test"
          isOffline
        />
      </ThemeProvider>,
    );

    expect(screen.getByText(/Offline/i)).toBeTruthy();
    expect(screen.getByTestId('attachment-preview-1.2').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByTestId('attachment-share-1.2').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(
      screen.getByTestId('attachment-save-to-drive-1.2').props.accessibilityState?.disabled,
    ).toBe(true);
    expect(
      screen.getByTestId('attachment-save-all-to-drive').props.accessibilityState?.disabled,
    ).toBe(true);
  });

  it('saves individual attachments and all attachments to Drive via DriveFolderPickerSheet, remembers last destination folder, and handles retry with same Idempotency-Key', async () => {
    clearDrivePickerMemory();
    const dir = await mkdtemp(path.join(tmpdir(), 'outpost-att-save-'));
    const openedCache = await openCacheDatabase({
      dbPath: path.join(dir, 'cache.db'),
      driver: createNodeSqliteDriver(),
    });

    const foldersRoot: components['schemas']['Item'][] = [
      {
        id: 'fld_receipts',
        kind: 'folder',
        name: 'Receipts',
        path: 'Receipts',
        hidden: false,
        starred: false,
        size_bytes: 0,
      },
    ];

    const saveCalls: {
      path: string;
      folderId?: string;
      idempotencyKey: string | null;
    }[] = [];
    let failFirstPartSave = true;

    const fakeFetch: typeof fetch = async (input, init) => {
      const req = input instanceof Request ? input : null;
      const url = new URL(req ? req.url : String(input));
      const reqHeaders = req ? req.headers : new Headers(init?.headers);
      const readJsonBody = async <T,>(): Promise<T> => {
        const raw = req ? await req.text() : init?.body ? String(init.body) : '';
        return (raw ? JSON.parse(raw) : {}) as T;
      };
      if (url.pathname === '/api/v1/drive/items') {
        const parentId = url.searchParams.get('parent_id');
        return new Response(
          JSON.stringify({
            items: parentId ? [] : foldersRoot,
            has_more: false,
            next_cursor: null,
            breadcrumbs: [],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/mail/messages/msg_1/parts/1.2/save-to-drive') {
        const body = await readJsonBody<{ folder_id?: string }>();
        const key = reqHeaders.get('Idempotency-Key');
        saveCalls.push({ path: url.pathname, folderId: body.folder_id, idempotencyKey: key });
        if (failFirstPartSave) {
          failFirstPartSave = false;
          return new Response(
            JSON.stringify({ title: 'Temporary failure', detail: 'Storage busy, retry.' }),
            { status: 503, headers: { 'content-type': 'application/problem+json' } },
          );
        }
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'itm_saved_1',
                kind: 'file',
                name: 'quarterly-report.pdf',
                path: 'Receipts/quarterly-report.pdf',
                hidden: false,
                starred: false,
                size_bytes: 256_000,
              },
            ],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      if (url.pathname === '/api/v1/mail/messages/msg_1/attachments/save-to-drive') {
        const body = await readJsonBody<{ folder_id?: string }>();
        const key = reqHeaders.get('Idempotency-Key');
        saveCalls.push({ path: url.pathname, folderId: body.folder_id, idempotencyKey: key });
        return new Response(
          JSON.stringify({
            items: [
              {
                id: 'itm_saved_2',
                kind: 'file',
                name: 'quarterly-report (1).pdf',
                path: 'Receipts/quarterly-report (1).pdf',
                hidden: false,
                starred: false,
                size_bytes: 256_000,
              },
              {
                id: 'itm_saved_3',
                kind: 'file',
                name: 'summary.txt',
                path: 'Receipts/summary.txt',
                hidden: false,
                starred: false,
                size_bytes: 4096,
              },
            ],
          }),
          { status: 201, headers: { 'content-type': 'application/json' } },
        );
      }
      return new Response(JSON.stringify({ title: 'Not found' }), { status: 404 });
    };

    const apiClient = createOutpostClient({
      baseUrl: 'https://mail.outpost.test',
      fetch: fakeFetch,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    const twoAttachments: MailAttachmentMeta[] = [
      ...sampleAttachments,
      {
        id: 'att_2',
        part_id: '1.4',
        filename: 'summary.txt',
        content_type: 'text/plain',
        size_bytes: 4096,
        inline: false,
      },
    ];

    try {
      const view = await render(
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <QueryClientProvider client={queryClient}>
            <ThemeProvider initialMode="light">
              <AttachmentBar
                messageId="msg_1"
                attachments={twoAttachments}
                apiClient={apiClient}
                cacheStore={openedCache.store}
                instanceUrl="https://mail.outpost.test"
                getAccessToken={async () => 'tok_abc'}
              />
              <ToastHost reduceMotion />
            </ThemeProvider>
          </QueryClientProvider>
        </SafeAreaProvider>,
      );

      // 1. Save single attachment -> navigate into Receipts -> first attempt fails -> retry succeeds with same Idempotency-Key
      await fireEvent.press(screen.getByTestId('attachment-save-to-drive-1.2'));
      await fireEvent.press(await screen.findByTestId('mail-save-to-drive-picker-folder-fld_receipts'));
      await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-confirm'));

      await waitFor(() => {
        expect(screen.getByTestId('mail-save-to-drive-picker-error')).toBeTruthy();
      });
      expect(screen.getByText(/Storage busy, retry/i)).toBeTruthy();

      await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-confirm'));
      await waitFor(() => {
        expect(screen.getByTestId('toast-item')).toBeTruthy();
      });
      expect(screen.queryByTestId('attachment-save-toast')).toBeNull();
      expect(screen.getByTestId('toast-action')).toBeTruthy();
      expect(screen.getByText(/Saved quarterly-report\.pdf to Drive/i)).toBeTruthy();
      expect(saveCalls).toHaveLength(2);
      expect(saveCalls[0]!.folderId).toBe('fld_receipts');
      expect(saveCalls[0]!.idempotencyKey).toBeTruthy();
      expect(saveCalls[1]!.idempotencyKey).toBe(saveCalls[0]!.idempotencyKey);

      // 2. Simulate app restart by clearing in-memory folder cache -> Save all to Drive restores Receipts from cacheStore!
      clearDrivePickerMemory();
      await fireEvent.press(screen.getByTestId('attachment-save-all-to-drive'));
      await waitFor(() => {
        expect(screen.getByTestId('mail-save-to-drive-picker-current').props.children).toBe(
          'Receipts',
        );
      });
      await fireEvent.press(screen.getByTestId('mail-save-to-drive-picker-confirm'));
      await waitFor(() => {
        expect(screen.getByText(/Saved 2 attachments to Drive/i)).toBeTruthy();
      });
      expect(saveCalls).toHaveLength(3);
      expect(saveCalls[2]!.path).toBe('/api/v1/mail/messages/msg_1/attachments/save-to-drive');
      expect(saveCalls[2]!.folderId).toBe('fld_receipts');
      expect(saveCalls[2]!.idempotencyKey).toBeTruthy();

      await view.unmount();
    } finally {
      resetToastStore();
      clearDrivePickerMemory();
      queryClient.clear();
      await openedCache.store.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

const SAFE_AREA_METRICS = {
  frame: { x: 0, y: 0, width: 390, height: 844 },
  insets: { top: 44, right: 0, bottom: 24, left: 0 },
};

function makeCalendar(overrides: Partial<CalendarResource> = {}): CalendarResource {
  return {
    id: 'cal_personal',
    slug: 'personal',
    name: 'Personal',
    color: '#3b82f6',
    read_only: false,
    dav_exposed: false,
    hidden: false,
    order: 0,
    etag: '"cal-1"',
    ...overrides,
  };
}

function makeInvitation(overrides: Partial<MailInvitation> = {}): MailInvitation {
  return {
    uid: 'evt_uid_1',
    method: 'request',
    summary: 'Design Review',
    start: '2026-12-21T16:00:00Z',
    end: '2026-12-21T17:00:00Z',
    all_day: false,
    location: 'Room 4B',
    organizer: { name: 'Maya Lin', address: 'maya@example.com' },
    status: 'needs_action',
    state: 'new',
    trusted: true,
    occurrence: false,
    can_reply: true,
    can_apply: false,
    can_counter: true,
    can_accept_counter: false,
    can_decline_counter: false,
    counter_decision: '',
    proposed_all_day: false,
    changes: null,
    clashes: [
      {
        summary: '1:1 with Alex',
        start: '2026-12-21T16:30:00Z',
        end: '2026-12-21T17:00:00Z',
        all_day: false,
      },
    ],
    ...overrides,
  };
}

describe('InviteCard (.ics RSVP, conflict hints, offline queue, counter-proposals)', () => {
  it('renders conflict hints, writable Calendar picker, sends online RSVP with Idempotency-Key, and submits METHOD:COUNTER proposal', async () => {
    const postMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/mail/messages/{id}/invitation/response') {
        return {
          response: { ok: true, status: 200 },
          data: { invitation: makeInvitation({ status: 'accepted', state: 'current' }) },
        };
      }
      if (path === '/api/v1/mail/messages/{id}/invitation/counter') {
        return {
          response: { ok: true, status: 200 },
          data: { invitation: makeInvitation({ status: 'tentative', state: 'current' }) },
        };
      }
      return { response: { ok: false, status: 404 } };
    });
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_inv_1"
            invitation={makeInvitation()}
            calendars={[makeCalendar()]}
            apiClient={apiClient}
            capabilities={[MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY]}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('Design Review')).toBeTruthy();
    expect(screen.getByText(/Conflicts with 1:1 with Alex/i)).toBeTruthy();
    expect(screen.getByTestId('writable-calendar-picker')).toBeTruthy();

    // Accept online
    await fireEvent.press(screen.getByTestId('invite-rsvp-accepted'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/invitation/response',
        expect.objectContaining({
          params: expect.objectContaining({
            path: { id: 'msg_inv_1' },
            header: expect.objectContaining({ 'Idempotency-Key': expect.any(String) }),
          }),
          body: expect.objectContaining({
            status: 'accepted',
            calendar_id: 'cal_personal',
          }),
        }),
      );
    });

    // Open Propose new time (METHOD:COUNTER)
    await fireEvent.press(screen.getByTestId('invite-propose-time-toggle'));
    expect(screen.getByTestId('invite-counter-form')).toBeTruthy();
    await fireEvent.changeText(
      screen.getByTestId('invite-counter-comment'),
      'Can we move 1h later?',
    );
    await fireEvent.press(screen.getByTestId('invite-counter-submit'));

    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/invitation/counter',
        expect.objectContaining({
          params: { path: { id: 'msg_inv_1' } },
          body: expect.objectContaining({
            status: 'tentative',
            comment: 'Can we move 1h later?',
          }),
        }),
      );
    });
  });

  it('queues single-event RSVP offline when mail_invitation_idempotency is present, shows CapabilityGateNotice when absent, and keeps counter-proposals online-only', async () => {
    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({ driver, dbPath: ':memory:' });
    const db = await openDurableDatabase({ driver, dbPath: ':memory:' });
    const staging = createDurableMailStagingStore({
      durableStore: db,
      pendingUploadsDir: '/outpost-persistent/pending-uploads',
      durableFilesDir: '/outpost-persistent',
      automaticCacheDir: '/outpost-cache',
      binaryFiles: createNodeBinaryFileStore(),
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: db,
      stagingStore: staging,
      getCapabilities: () => [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY],
    });
    const reachability = createInstanceReachabilityTracker();
    reachability.setOsNetworkConnected(false);
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://mail.outpost.test',
      durableStore: db,
      cacheStore: cache,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://mail.outpost.test',
          familyId: 'fam_1',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY],
        },
        getAccessToken: () => 'tok_test',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_test',
          accessExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
        }),
        signOut: async () => undefined,
      },
      reachability,
    });

    const { rerender } = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_inv_offline"
            invitation={makeInvitation()}
            calendars={[makeCalendar()]}
            queueEngine={queueEngine}
            capabilities={[MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY]}
            isOffline
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Propose new time is disabled offline (online-only)
    expect(
      screen.getByTestId('invite-propose-time-toggle').props.accessibilityState?.disabled,
    ).toBe(true);

    // Single-event Accept queues into Pending Changes
    await fireEvent.press(screen.getByTestId('invite-rsvp-accepted'));
    await waitFor(() => {
      const queued = queueEngine.getSnapshot().items;
      expect(queued).toHaveLength(1);
      expect(queued[0]?.action).toBe(MAIL_PENDING_ACTIONS.INVITATION_RESPOND);
    });
    expect(screen.getByTestId('invite-queued-notice')).toBeTruthy();

    // Missing capability renders CapabilityGateNotice when offline
    await rerender(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_inv_old_server"
            invitation={makeInvitation()}
            calendars={[makeCalendar()]}
            queueEngine={queueEngine}
            capabilities={[]}
            isOffline
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(
      screen.getByTestId(`capability-gate-notice-${MOBILE_CAPABILITIES.MAIL_INVITATION_IDEMPOTENCY}`),
    ).toBeTruthy();
    expect(screen.getByText(/Needs Outpost server/i)).toBeTruthy();

    queueEngine.stop();
    await cache.close();
    await db.close();
  });

  it('supports Update/Remove (CANCEL) and organizer Accept/Decline counter-proposal (online-only)', async () => {
    const postMock = jest.fn(async () => ({
      response: { ok: true, status: 200 },
      data: { invitation: makeInvitation({ can_apply: false }) },
    }));
    const apiClient = { POST: postMock } as unknown as OutpostApiClient;

    const { rerender } = await render(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_cancel_1"
            invitation={makeInvitation({
              method: 'cancel',
              can_reply: false,
              can_counter: false,
              can_apply: true,
              saved: { calendar_id: 'cal_personal', event_id: 'evt_1', synced: false },
            })}
            apiClient={apiClient}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('Cancelled event')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('invite-apply-button'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/invitation/apply',
        expect.objectContaining({ params: { path: { id: 'msg_cancel_1' } } }),
      );
    });

    // Organizer counter-proposal card (online)
    const counterInvitation = makeInvitation({
      method: 'counter',
      can_reply: false,
      can_counter: false,
      can_accept_counter: true,
      can_decline_counter: true,
      replier: { name: 'Sam Guest', address: 'sam@example.com' },
      proposed_start: '2026-12-22T18:00:00Z',
      proposed_end: '2026-12-22T19:00:00Z',
      proposed_all_day: false,
      comment: 'Tomorrow works better',
    });

    await rerender(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_counter_1"
            invitation={counterInvitation}
            apiClient={apiClient}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByText('New time proposed')).toBeTruthy();
    expect(screen.getByText('Tomorrow works better')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('invite-accept-counter'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/invitation/counter/accept',
        expect.objectContaining({ params: { path: { id: 'msg_counter_1' } } }),
      );
    });

    // Organizer counter controls disabled offline (fresh undecided counter message)
    await rerender(
      <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
        <ThemeProvider initialMode="light">
          <InviteCard
            messageId="msg_counter_offline"
            invitation={counterInvitation}
            apiClient={apiClient}
            isOffline
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    expect(screen.getByTestId('invite-accept-counter').props.accessibilityState?.disabled).toBe(
      true,
    );
    expect(screen.getByTestId('invite-decline-counter').props.accessibilityState?.disabled).toBe(
      true,
    );
  });
});

function makeMessageDetail(overrides: Partial<MailMessageDetail> = {}): MailMessageDetail {
  return {
    id: 'msg_read_1',
    thread_id: 'thr_read_1',
    account_id: 'mac_1',
    folder_id: 'mfl_inbox_1',
    etag: '"etag-1"',
    uid: 101,
    subject: 'Weekly Engineering Digest',
    snippet: 'Here is what shipped this week.',
    from: { name: 'Digest Bot', address: 'digest@news.example' },
    from_list: [{ name: 'Digest Bot', address: 'digest@news.example' }],
    reply_to: [{ name: 'Reply Desk', address: 'replies@news.example' }],
    to: [{ name: 'Alex', address: 'alex@example.com' }],
    cc: [{ name: 'Team', address: 'team@example.com' }],
    bcc: null,
    received_at: '2026-12-19T14:00:00Z',
    sort_at: '2026-12-19T14:00:00Z',
    size_bytes: 4096,
    is_read: true,
    is_flagged: false,
    is_pinned: false,
    is_answered: false,
    is_draft: false,
    has_attachments: false,
    has_html: true,
    body_fetched: true,
    text_body: 'Plain text fallback body.',
    flags: ['\\Seen'],
    references: null,
    attachments: [],
    unsubscribe: {
      mode: 'one_click_post',
      previously_unsubscribed: false,
      display_label: 'Engineering Digest',
      list_key: 'list:digest',
    },
    ...overrides,
  };
}

function createTestQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  });
}

describe('MessageReaderCard (HTML, remote images, offline notice, details, Unsubscribe 5s Undo, Follow-up pill)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetComposerBus();
    resetSessionDismissedUnsubscribes();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('embeds MailHtmlReader with scrollable=false, renders remote-images bar (Load images / Always allow sender), offline notice, and expandable Message details', async () => {
    const queryClient = createTestQueryClient();
    let remoteLoadedCount = 0;

    const getMock = jest.fn(async (path: string, opts?: { params?: { query?: { load_remote?: boolean } } }) => {
      if (path === '/api/v1/mail/messages/{id}') {
        return { response: { ok: true, status: 200 }, data: makeMessageDetail() };
      }
      if (path === '/api/v1/mail/messages/{id}/html') {
        const loadRemote = Boolean(opts?.params?.query?.load_remote);
        if (loadRemote) {
          remoteLoadedCount += 1;
        }
        return {
          response: { ok: true, status: 200 },
          data: {
            id: 'msg_read_1',
            html: '<!DOCTYPE html><html><body><p>Hello digest</p></body></html>',
            content_security_policy: loadRemote
              ? "default-src 'none'; img-src data: 'self'; script-src 'none'"
              : "default-src 'none'; img-src data:; script-src 'none'",
            remote_content_blocked: !loadRemote,
            blocked_remote_count: loadRemote ? 0 : 2,
            inline_images: [],
            remote_images_loaded: loadRemote,
            remote_image_count: 2,
            sender_address: 'digest@news.example',
            sender_always_loads: false,
          },
        };
      }
      if (path === '/api/v1/mail/messages/{id}/invitation') {
        return { response: { ok: true, status: 200 }, data: {} };
      }
      return { response: { ok: false, status: 404 } };
    });

    const postMock = jest.fn(async () => ({
      response: { ok: true, status: 201 },
      data: { id: 'ris_1', address: 'digest@news.example' },
    }));
    const apiClient = { GET: getMock, POST: postMock } as unknown as OutpostApiClient;
    const onPressPerson = jest.fn();

    const { rerender } = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="dark">
            <MessageReaderCard
              messageId="msg_read_1"
              expanded
              accountLabel="Work (alex@example.com)"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              onPressPerson={onPressPerson}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
    });
    expect(screen.getByTestId('mail-html-webview').props.scrollable).toBe(false);

    // 1-line remote images bar
    expect(screen.getByTestId('remote-images-bar')).toBeTruthy();
    expect(screen.getByTestId('remote-images-load')).toBeTruthy();
    expect(screen.getByTestId('remote-images-always-allow')).toBeTruthy();

    // Always allow sender posts to /api/v1/mail/remote-image-senders & reloads remote images
    await fireEvent.press(screen.getByTestId('remote-images-always-allow'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/remote-image-senders',
        expect.objectContaining({ body: { address: 'digest@news.example' } }),
      );
      expect(remoteLoadedCount).toBeGreaterThan(0);
    });

    // Expandable Message details sheet shows From, Reply-To, To, Cc, Date, Mail Account
    await fireEvent.press(screen.getByTestId('message-details-toggle'));
    expect(screen.getByTestId('message-details-sheet')).toBeTruthy();
    expect(screen.getByText('replies@news.example')).toBeTruthy();
    expect(screen.getByText('team@example.com')).toBeTruthy();
    expect(screen.getByText('Work (alex@example.com)')).toBeTruthy();

    // Tapping any address opens PersonActionSheet callback
    await fireEvent.press(screen.getByTestId('message-detail-address-replies@news.example'));
    expect(onPressPerson).toHaveBeenCalledWith({
      name: 'Reply Desk',
      address: 'replies@news.example',
    });

    // Offline notice when disconnected
    await rerender(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="dark">
            <MessageReaderCard
              messageId="msg_read_1"
              expanded
              accountLabel="Work (alex@example.com)"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              isOffline
              onPressPerson={onPressPerson}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByText('Offline — remote images unavailable')).toBeTruthy();
    queryClient.clear();
  });

  it('shows transparent "Loading message…" hydration for unhydrated older mail', async () => {
    const queryClient = createTestQueryClient();
    const getMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/mail/messages/{id}') {
        return {
          response: { ok: true, status: 200 },
          data: makeMessageDetail({ body_fetched: false, has_html: false, text_body: '' }),
        };
      }
      return { response: { ok: true, status: 200 }, data: {} };
    });
    const apiClient = { GET: getMock } as unknown as OutpostApiClient;

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <MessageReaderCard
              messageId="msg_old_1"
              expanded
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByText('Loading message…')).toBeTruthy();
    });
    queryClient.clear();
  });

  it('reads the on-device HTML copy while TanStack Query is offline', async () => {
    const queryClient = createTestQueryClient();
    const cachedHtml = '<!DOCTYPE html><html><body><p>Saved for offline</p></body></html>';
    const stored = new Map<string, unknown>([
      [
        'mail:html:default:msg_read_1',
        {
          messageId: 'msg_read_1',
          html: cachedHtml,
          contentSecurityPolicy: "default-src 'none'",
          securityPolicy: { mode: 'blocked' },
          remoteContentBlocked: true,
          blockedRemoteCount: 0,
          remoteImagesLoaded: false,
          remoteImageCount: 0,
          senderAddress: 'digest@news.example',
          senderAlwaysLoads: false,
          inlineImagesEmbedded: 0,
          inlineImageBytesUsed: 0,
        },
      ],
    ]);
    const getValue = jest.fn(async (key: string) => stored.get(key) ?? null);
    const cacheStore = {
      getValue,
      setValue: jest.fn(async () => undefined),
      deleteValue: jest.fn(async () => undefined),
    } as unknown as CacheStore;
    const onPreparedHtmlChange = jest.fn();

    // The app marks TanStack Query offline whenever the Instance is unreachable; the
    // on-device copy must still load.
    await act(async () => {
      onlineManager.setOnline(false);
    });
    try {
      await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
            <ThemeProvider initialMode="light">
              <MessageReaderCard
                messageId="msg_read_1"
                expanded
                initialDetail={makeMessageDetail({ has_html: true })}
                cacheStore={cacheStore}
                isOffline
                onPreparedHtmlChange={onPreparedHtmlChange}
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(onPreparedHtmlChange).toHaveBeenLastCalledWith('msg_read_1', cachedHtml);
      });
      expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
    } finally {
      await act(async () => {
        onlineManager.setOnline(true);
      });
      queryClient.clear();
    }
  });

  it('supports Unsubscribe POST with 5s Undo, and "You unsubscribed from this list on <date>" banner with I resubscribed / session Dismiss', async () => {
    jest.useFakeTimers();
    const queryClient = createTestQueryClient();
    const postMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/mail/messages/{id}/unsubscribe') {
        return {
          response: { ok: true, status: 202 },
          data: {
            id: 'mun_1',
            status: 'pending',
            method: 'one_click_post',
            hold_until: new Date(Date.now() + 5000).toISOString(),
          },
        };
      }
      if (path === '/api/v1/mail/messages/{id}/unsubscribe/now') {
        return {
          response: { ok: true, status: 200 },
          data: {
            id: 'mun_1',
            status: 'completed',
            method: 'one_click_post',
            unsubscribed_at: '2026-12-19T15:00:00Z',
          },
        };
      }
      return { response: { ok: true, status: 200 }, data: {} };
    });
    const deleteMock = jest.fn(async () => ({ response: { ok: true, status: 204 } }));
    const apiClient = {
      GET: jest.fn(async () => ({ response: { ok: true, status: 200 }, data: {} })),
      POST: postMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    resetToastStore();
    const { rerender } = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <MessageReaderCard
              messageId="msg_unsub_1"
              initialDetail={makeMessageDetail({
                id: 'msg_unsub_1',
                has_html: false,
                text_body: 'Newsletter body',
              })}
              expanded
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // Tap Unsubscribe -> starts 5s Undo via global ToastHost
    await fireEvent.press(screen.getByTestId('message-unsubscribe-button'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/unsubscribe',
        expect.objectContaining({
          params: { path: { id: 'msg_unsub_1' } },
          body: { method: 'one_click_post' },
        }),
      );
      expect(screen.getByTestId('toast-item')).toBeTruthy();
    });
    expect(screen.queryByTestId('unsubscribe-undo-bar')).toBeNull();
    expect(screen.getByText(/Unsubscribing from/i)).toBeTruthy();

    // Tap Undo within 5s -> calls DELETE /api/v1/mail/messages/{id}/unsubscribe
    await fireEvent.press(screen.getByTestId('toast-action'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/unsubscribe',
        expect.objectContaining({ params: { path: { id: 'msg_unsub_1' } } }),
      );
    });
    expect(screen.queryByText(/Unsubscribing from/i)).toBeNull();

    // Tap Unsubscribe again and advance fake clock 5s -> finalizes unsubscribe
    await fireEvent.press(screen.getByTestId('message-unsubscribe-button'));
    await waitFor(() => {
      expect(screen.getByText(/Unsubscribing from/i)).toBeTruthy();
    });
    await act(async () => {
      jest.advanceTimersByTime(5100);
    });
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/messages/{id}/unsubscribe/now',
        expect.objectContaining({ params: { path: { id: 'msg_unsub_1' } } }),
      );
    });
    resetToastStore();

    // Previously unsubscribed banner with I resubscribed + session Dismiss
    await rerender(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <MessageReaderCard
              messageId="msg_unsub_2"
              initialDetail={makeMessageDetail({
                id: 'msg_unsub_2',
                has_html: false,
                text_body: 'Later mail from same list',
                unsubscribe: {
                  mode: 'one_click_post',
                  previously_unsubscribed: true,
                  status: 'completed',
                  unsubscribe_id: 'mun_42',
                  list_key: 'list:digest',
                  unsubscribed_at: '2026-12-10T10:00:00Z',
                },
              })}
              expanded
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    expect(screen.getByTestId('unsubscribe-banner')).toBeTruthy();
    expect(screen.getByText(/You unsubscribed from this list on/i)).toBeTruthy();

    // I resubscribed calls DELETE /api/v1/mail/unsubscribes/{id}
    await fireEvent.press(screen.getByTestId('unsubscribe-resubscribed'));
    await waitFor(() => {
      expect(deleteMock).toHaveBeenCalledWith(
        '/api/v1/mail/unsubscribes/{id}',
        expect.objectContaining({ params: { path: { id: 'mun_42' } } }),
      );
    });

    // Session Dismiss hides banner without server call
    await rerender(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <MessageReaderCard
              messageId="msg_unsub_3"
              initialDetail={makeMessageDetail({
                id: 'msg_unsub_3',
                has_html: false,
                text_body: 'Another list mail',
                unsubscribe: {
                  mode: 'one_click_post',
                  previously_unsubscribed: true,
                  status: 'completed',
                  unsubscribe_id: 'mun_99',
                  list_key: 'list:other',
                  unsubscribed_at: '2026-12-12T10:00:00Z',
                },
              })}
              expanded
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );
    expect(screen.getByTestId('unsubscribe-banner')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('unsubscribe-dismiss'));
    expect(screen.queryByTestId('unsubscribe-banner')).toBeNull();
    queryClient.clear();
  });

  it('arms, reschedules, marks done, and cancels sent-mail Follow-up Reminder pill', async () => {
    const queryClient = createTestQueryClient();
    const postMock = jest.fn(async (path: string) => {
      if (path === '/api/v1/mail/follow-ups') {
        return {
          response: { ok: true, status: 201 },
          data: {
            id: 'mfu_1',
            status: 'pending',
            remind_at: '2026-12-21T14:00:00Z',
          },
        };
      }
      if (path === '/api/v1/mail/follow-ups/{id}/done') {
        return {
          response: { ok: true, status: 200 },
          data: { id: 'mfu_1', status: 'done', remind_at: '2026-12-21T14:00:00Z' },
        };
      }
      return { response: { ok: true, status: 200 }, data: {} };
    });
    const patchMock = jest.fn(async () => ({
      response: { ok: true, status: 200 },
      data: { id: 'mfu_1', status: 'pending', remind_at: '2026-12-26T14:00:00Z' },
    }));
    const deleteMock = jest.fn(async () => ({ response: { ok: true, status: 204 } }));
    const apiClient = {
      GET: jest.fn(async () => ({ response: { ok: true, status: 200 }, data: {} })),
      POST: postMock,
      PATCH: patchMock,
      DELETE: deleteMock,
    } as unknown as OutpostApiClient;

    await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <MessageReaderCard
              messageId="msg_sent_1"
              initialDetail={makeMessageDetail({
                id: 'msg_sent_1',
                has_html: false,
                text_body: 'Checking in on the proposal.',
                unsubscribe: { mode: 'none', previously_unsubscribed: false },
              })}
              isSent
              expanded
              apiClient={apiClient}
              now={new Date('2026-12-19T14:00:00Z')}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // Arm follow-up
    await fireEvent.press(screen.getByTestId('message-followup-pill'));
    await fireEvent.press(screen.getByTestId('followup-preset-2d'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/follow-ups',
        expect.objectContaining({
          body: expect.objectContaining({ message_id: 'msg_sent_1' }),
        }),
      );
    });

    // Reschedule active follow-up
    await fireEvent.press(screen.getByTestId('message-followup-pill'));
    await fireEvent.press(screen.getByTestId('followup-preset-1w'));
    await waitFor(() => {
      expect(patchMock).toHaveBeenCalledWith(
        '/api/v1/mail/follow-ups/{id}',
        expect.objectContaining({ params: { path: { id: 'mfu_1' } } }),
      );
    });

    // Mark done
    await fireEvent.press(screen.getByTestId('message-followup-pill'));
    await fireEvent.press(screen.getByTestId('followup-mark-done'));
    await waitFor(() => {
      expect(postMock).toHaveBeenCalledWith(
        '/api/v1/mail/follow-ups/{id}/done',
        expect.objectContaining({ params: { path: { id: 'mfu_1' } } }),
      );
    });

    queryClient.clear();
  });
});

function countScrollViews(node: unknown): number {
  if (!node || typeof node !== 'object') {
    return 0;
  }
  if (Array.isArray(node)) {
    return node.reduce((sum, item) => sum + countScrollViews(item), 0);
  }
  const el = node as { type?: string; children?: unknown[] };
  const self = el.type === 'RCTScrollView' || el.type === 'ScrollView' ? 1 : 0;
  const kids = Array.isArray(el.children) ? countScrollViews(el.children) : 0;
  return self + kids;
}

function okResponse<T>(data: T, status = 200) {
  return {
    data,
    error: undefined,
    response: new Response(JSON.stringify(data), {
      status,
      headers: { 'Content-Type': 'application/json' },
    }),
  };
}

function createReaderApiClient(options: {
  readonly grouping?: boolean;
  readonly markReadDelay?: 'immediate' | 'short_pause' | 'manual';
  readonly isUnread?: boolean;
  readonly onPost?: (path: string, body: unknown) => void;
} = {}): OutpostApiClient {
  const grouping = options.grouping ?? true;
  const markReadDelay = options.markReadDelay ?? 'short_pause';
  const isUnread = options.isUnread ?? true;

  const olderMsgDetail = makeMessageDetail({
    id: 'msg_older',
    thread_id: 'thr_100',
    subject: 'Q4 Launch Sync',
    snippet: 'Initial draft notes.',
    is_read: true,
    has_html: false,
    text_body: 'Earlier message body in thread.',
    received_at: '2026-12-18T10:00:00Z',
    sort_at: '2026-12-18T10:00:00Z',
    unsubscribe: { mode: 'none', previously_unsubscribed: false },
  });

  const latestMsgDetail = makeMessageDetail({
    id: 'msg_latest',
    thread_id: 'thr_100',
    subject: 'Q4 Launch Sync',
    snippet: 'Updated agenda attached.',
    is_read: !isUnread,
    has_html: true,
    has_attachments: true,
    attachments: [
      {
        id: 'att_agenda',
        part_id: '2',
        filename: 'agenda.pdf',
        content_type: 'application/pdf',
        size_bytes: 42_000,
        inline: false,
      },
    ],
    received_at: '2026-12-19T14:00:00Z',
    sort_at: '2026-12-19T14:00:00Z',
  });

  return {
    GET: jest.fn(async (path: string, params?: { params?: { path?: { id?: string } } }) => {
      const id = params?.params?.path?.id;
      if (path === '/api/v1/me/preferences') {
        return okResponse({
          mail_conversation_grouping: grouping,
          mail_mark_read_delay: markReadDelay,
          mail_swipe_left: 'archive',
          mail_swipe_right: 'toggle_read',
        });
      }
      if (path === '/api/v1/mail/accounts') {
        return okResponse({
          items: [
            {
              id: 'mac_1',
              name: 'Work',
              email: 'alex@example.com',
              color: '#3b82f6',
              include_in_all_inboxes: true,
              status: 'ok',
            },
          ],
        });
      }
      if (path === '/api/v1/mail/folders') {
        return okResponse({
          items: [
            { id: 'mfl_inbox', account_id: 'mac_1', display_name: 'Inbox', imap_name: 'INBOX', role: 'inbox', selectable: true, unread_count: 1, total_count: 2 },
            { id: 'mfl_archive', account_id: 'mac_1', display_name: 'Archive', imap_name: 'Archive', role: 'archive', selectable: true, unread_count: 0, total_count: 10 },
            { id: 'mfl_projects', account_id: 'mac_1', display_name: 'Projects', imap_name: 'Projects', role: '', selectable: true, unread_count: 0, total_count: 5 },
            { id: 'mfl_finance', account_id: 'mac_1', display_name: 'Finance', imap_name: 'Finance', role: '', selectable: true, unread_count: 0, total_count: 3 },
          ],
        });
      }
      if (path === '/api/v1/mail/views') {
        return okResponse({
          items: [
            { id: 'vip', name: 'VIP', kind: 'builtin', hidden: false, supports_overrides: false, unread_conversations: 0, unread_messages: 0 },
            { id: 'invites', name: 'Invites', kind: 'builtin', hidden: false, supports_overrides: true, unread_conversations: 1, unread_messages: 1 },
          ],
        });
      }
      if (path === '/api/v1/mail/vips') {
        return okResponse({ items: [], resolved_emails: [] });
      }
      if (path === '/api/v1/mail/conversations') {
        return okResponse({
          items: [
            {
              id: 'thr_100',
              account_id: 'mac_1',
              latest_message_id: 'msg_latest',
              subject: 'Q4 Launch Sync',
              snippet: 'Updated agenda attached.',
              from: { name: 'Digest Bot', address: 'digest@news.example' },
              participants: [{ name: 'Digest Bot', address: 'digest@news.example' }],
              latest_at: '2026-12-19T14:00:00Z',
              sort_at: '2026-12-19T14:00:00Z',
              is_read: !isUnread,
              is_flagged: false,
              is_pinned: false,
              has_attachments: true,
              message_count: 2,
              unread_count: isUnread ? 1 : 0,
            },
          ],
          has_more: false,
          next_cursor: null,
          total_count: 1,
        });
      }
      if (path === '/api/v1/mail/messages') {
        return okResponse({
          items: [
            {
              ...latestMsgDetail,
              id: 'msg_latest',
            },
          ],
          has_more: false,
          next_cursor: null,
          total_count: 1,
        });
      }
      if (path === '/api/v1/mail/conversations/{id}') {
        return okResponse({
          id: 'thr_100',
          account_id: 'mac_1',
          subject: 'Q4 Launch Sync',
          drafts: [],
          messages: [
            { ...olderMsgDetail, copy_ids: ['msg_older'], is_sent: false },
            { ...latestMsgDetail, copy_ids: ['msg_latest'], is_sent: false },
          ],
        });
      }
      if (path === '/api/v1/mail/messages/{id}') {
        return okResponse(id === 'msg_older' ? olderMsgDetail : latestMsgDetail);
      }
      if (path === '/api/v1/mail/messages/{id}/html') {
        return okResponse({
          id: id ?? 'msg_latest',
          html: '<!DOCTYPE html><html><body><p>Launch sync details</p></body></html>',
          content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
          remote_content_blocked: true,
          blocked_remote_count: 1,
          inline_images: [],
          remote_images_loaded: false,
          remote_image_count: 1,
          sender_address: 'digest@news.example',
          sender_always_loads: false,
        });
      }
      if (path === '/api/v1/mail/messages/{id}/invitation') {
        if (id === 'msg_latest') {
          return okResponse({ invitation: makeInvitation() });
        }
        return okResponse({});
      }
      if (path === '/api/v1/tasks/linked') {
        return okResponse({
          items: [
            {
              id: 'tsk_1',
              ref: 'T-12',
              task_number: 12,
              column_id: 'col_inbox',
              position: 'a0',
              title: 'Finalize Q4 deck',
              description: '',
              priority: 'medium',
              has_recurrence: false,
              version: 1,
              etag: '"t12"',
              created_at: '2026-12-10T09:00:00Z',
              updated_at: '2026-12-10T09:00:00Z',
            },
          ],
        });
      }
      if (path === '/api/v1/tasks/columns') {
        return okResponse({
          items: [
            { id: 'col_inbox', name: 'Inbox', role: 'inbox', position: 0 },
            { id: 'col_done', name: 'Done', role: 'done', position: 1 },
          ],
        });
      }
      if (path === '/api/v1/mail/messages/{id}/calendar-suggestion') {
        return okResponse({
          inferred: true,
          start: '2026-12-22T15:00:00',
          end: '2026-12-22T16:00:00',
          all_day: false,
          timezone: 'UTC',
          location: 'Room 4B',
          url: 'https://meet.example.test/q4',
        });
      }
      if (path === '/api/v1/calendars') {
        return okResponse({ items: [makeCalendar()] });
      }
      if (path === '/api/v1/mail/follow-ups/counts') {
        return okResponse({ due_count: 0, waiting_count: 0 });
      }
      if (path === '/api/v1/mail/snoozes/counts') {
        return okResponse({ conversation_count: 0, message_count: 0 });
      }
      if (path === '/api/v1/mail/drafts/view' || path === '/api/v1/mail/scheduled') {
        return okResponse({ items: [], has_more: false, next_cursor: null, total_count: 0 });
      }
      if (path === '/api/v1/mail/outbox' || path === '/api/v1/mail/remote-image-senders') {
        return okResponse({ items: [] });
      }
      return { response: new Response(null, { status: 404 }), data: undefined, error: undefined };
    }),
    POST: jest.fn(async (path: string, init?: { body?: unknown }) => {
      options.onPost?.(path, init?.body);
      if (path === '/api/v1/mail/folders/suggestions') {
        return okResponse({
          suggested: [{ folder_id: 'mfl_projects', reason: 'same_subject' }],
          recent: ['mfl_finance'],
        });
      }
      if (path === '/api/v1/mail/messages/actions') {
        return okResponse({ message_ids: ['msg_latest'], moved: [] });
      }
      if (path === '/api/v1/mail/sender-photos') {
        return okResponse({ items: [] });
      }
      if (path === '/api/v1/tasks') {
        const body = (init?.body ?? {}) as Record<string, unknown>;
        return okResponse({
          id: 'tsk_new_mail',
          ref: 'T-99',
          task_number: 99,
          column_id: 'col_inbox',
          position: 'a1',
          title: String(body.title ?? ''),
          description: '',
          priority: 'none',
          has_recurrence: false,
          version: 1,
          etag: '"t99"',
          created_at: '2026-12-20T09:00:00Z',
          updated_at: '2026-12-20T09:00:00Z',
        });
      }
      if (path === '/api/v1/tasks/{id}/complete') {
        return okResponse({
          id: 'tsk_1',
          ref: 'T-12',
          task_number: 12,
          column_id: 'col_done',
          position: 'a0',
          title: 'Finalize Q4 deck',
          description: '',
          priority: 'medium',
          has_recurrence: false,
          completed_at: '2026-12-20T10:00:00Z',
          version: 2,
          etag: '"t12-v2"',
          created_at: '2026-12-10T09:00:00Z',
          updated_at: '2026-12-20T10:00:00Z',
        });
      }
      if (path === '/api/v1/calendar/events') {
        const body = (init?.body ?? {}) as Record<string, unknown>;
        return okResponse({
          id: 'evt_from_mail',
          calendar_id: String(body.calendar_id ?? 'cal_work'),
          uid: 'uid_from_mail',
          summary: String(body.summary ?? ''),
          start: String(body.start ?? '2026-12-22T15:00:00'),
          end: String(body.end ?? '2026-12-22T16:00:00'),
          etag: '"ev-mail-1"',
          recurring: false,
        });
      }
      return okResponse({});
    }),
    PATCH: jest.fn(async () => okResponse({})),
    DELETE: jest.fn(async () => ({ response: new Response(null, { status: 204 }), data: undefined, error: undefined })),
  } as unknown as OutpostApiClient;
}

describe('EmailThreadView & EmailScreen integration (grouped vs flat, phone 5-slot vs tablet toolbar, mark-read delay, Linked Tasks, overlay, 3 Surface styles)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    resetComposerBus();
    resetLinkRouter();
    resetSessionDismissedUnsubscribes();
  });

  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('mounts identical reader features in grouped AND flat modes with zero nested vertical ScrollViews, interactive Linked Tasks, Add to Tasks, Add to calendar, and no Wave 3 actions', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    const postSpy = jest.fn();
    const apiClient = createReaderApiClient({ grouping: true, onPost: postSpy });

    // 1) Grouped mode
    const groupedQC = createTestQueryClient();
    const groupedView = await render(
      <QueryClientProvider client={groupedQC}>
        <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 1024, height: 768 }, insets: { top: 0, right: 0, bottom: 0, left: 0 } }}>
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="grouped"
              threadId="thr_100"
              messageId="msg_latest"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              calendars={[makeCalendar()]}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
      expect(screen.getByTestId('invite-card')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-12')).toBeTruthy();
    });

    // Zero nested vertical scrollbars (exactly 1 outer ScrollView)
    expect(countScrollViews(groupedView.toJSON())).toBe(1);
    // Older read message collapsed by default, tapping expands it
    expect(screen.getByTestId('message-card-collapsed-msg_older')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('message-card-collapsed-msg_older'));
    await waitFor(() => {
      expect(screen.getByText('Earlier message body in thread.')).toBeTruthy();
    });
    // Interactive Linked Tasks + Wave 2 Add to Tasks & Add to calendar present; Wave 3 Drive actions absent
    expect(screen.getByText('Finalize Q4 deck')).toBeTruthy();
    expect(screen.getByTestId('email-reader-toolbar-add-to-tasks')).toBeTruthy();
    expect(screen.getByTestId('email-reader-toolbar-add-to-calendar')).toBeTruthy();
    expect(screen.queryByText(/View raw source/i)).toBeNull();
    expect(screen.queryByText(/\.zip/i)).toBeNull();

    // Inline checkbox completes linked Task
    await fireEvent.press(screen.getByTestId('linked-task-checkbox-T-12'));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith('/api/v1/tasks/{id}/complete', undefined);
    });

    // Add to Tasks -> New task pre-fills subject and attaches email link
    await fireEvent.press(screen.getByTestId('email-reader-toolbar-add-to-tasks'));
    await waitFor(() => {
      expect(screen.getByTestId('add-to-tasks-new-task')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('add-to-tasks-new-task'));
    await waitFor(() => {
      expect(screen.getByTestId('tasks-quick-add-input').props.value).toBe('Q4 Launch Sync');
    });
    await fireEvent.press(screen.getByTestId('tasks-quick-add-submit'));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/api/v1/tasks',
        expect.objectContaining({
          title: 'Q4 Launch Sync',
          links: [{ kind: 'email', target_id: 'msg_latest' }],
        }),
      );
    });

    // Add to calendar opens CalendarQuickCreateSheet pre-filled and privately linked back to the email
    await fireEvent.press(screen.getByTestId('email-reader-toolbar-add-to-calendar'));
    await waitFor(() => {
      expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
      expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Q4 Launch Sync');
      expect(screen.getByTestId('calendar-quick-location')).toBeTruthy();
      expect(screen.getByTestId('calendar-quick-url')).toBeTruthy();
      expect(screen.getByTestId('calendar-quick-linked-email')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('calendar-quick-create-save'));
    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/api/v1/calendar/events',
        expect.objectContaining({
          summary: 'Q4 Launch Sync',
          linked_email_id: 'msg_latest',
          start: '2026-12-22T15:00:00',
          end: '2026-12-22T16:00:00',
        }),
      );
    });

    await groupedView.unmount();
    groupedQC.clear();

    // 2) Flat mode — identical reader features (MailHtmlReader, InviteCard, AttachmentBar, Unsubscribe, Remote Images, Linked Tasks)
    const flatQC = createTestQueryClient();
    const flatView = await render(
      <QueryClientProvider client={flatQC}>
        <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 1024, height: 768 }, insets: { top: 0, right: 0, bottom: 0, left: 0 } }}>
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="flat"
              messageId="msg_latest"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              calendars={[makeCalendar()]}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
      expect(screen.getByTestId('invite-card')).toBeTruthy();
      expect(screen.getByTestId('attachment-bar')).toBeTruthy();
      expect(screen.getByTestId('remote-images-bar')).toBeTruthy();
      expect(screen.getByTestId('message-unsubscribe-button')).toBeTruthy();
      expect(screen.getByTestId('linked-task-row-T-12')).toBeTruthy();
    });
    expect(countScrollViews(flatView.toJSON())).toBe(1);
    expect(screen.getByTestId('attachment-save-to-drive-2')).toBeTruthy();
    expect(screen.queryByText(/View raw source/i)).toBeNull();
    expect(screen.queryByText(/\.zip/i)).toBeNull();

    await flatView.unmount();
    flatQC.clear();
  });

  it('replaces phone 6-tab bottom bar with 5-slot thumb bar via #1085 useShellPhoneBottomBar, exposes suggested/recent Move folders & Print (expo-print), and marks read immediately unless manual', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const postSpy = jest.fn();
    const apiClient = createReaderApiClient({
      grouping: true,
      markReadDelay: 'short_pause',
      isUnread: true,
      onPost: postSpy,
    });
    const queryClient = createTestQueryClient();

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} instanceUrl="https://mail.outpost.test" />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    // List screen shows normal 6-tab bottom bar
    await waitFor(() => {
      expect(screen.getByTestId('email-row-thr_100')).toBeTruthy();
    });
    expect(screen.getByTestId('nav-tab-email')).toBeTruthy();

    // Open unread message on phone -> immediate mark-read (not manual) + 5-slot thumb bar replaces 6-tab bar
    await fireEvent.press(screen.getByTestId('email-row-thr_100'));
    await waitFor(() => {
      expect(screen.getByTestId('email-reader-phone-bar')).toBeTruthy();
    });
    expect(screen.queryByTestId('nav-tab-email')).toBeNull();
    expect(screen.getByTestId('email-reader-slot-archive')).toBeTruthy();
    expect(screen.getByTestId('email-reader-slot-trash')).toBeTruthy();
    expect(screen.getByTestId('email-reader-slot-snooze')).toBeTruthy();
    expect(screen.getByTestId('email-reader-slot-reply')).toBeTruthy();
    expect(screen.getByTestId('email-reader-slot-more')).toBeTruthy();

    await waitFor(() => {
      expect(postSpy).toHaveBeenCalledWith(
        '/api/v1/mail/messages/actions',
        expect.objectContaining({ action: 'mark_read' }),
      );
    });

    // Open More overflow -> Move to folder shows Suggested & Recent folders, Print calls expo-print
    await fireEvent.press(screen.getByTestId('email-reader-slot-more'));
    expect(screen.getByTestId('email-reader-more-sheet')).toBeTruthy();
    expect(screen.getByTestId('email-reader-more-sheet-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-reader-more-move'));
    await waitFor(() => {
      expect(screen.getByTestId('email-reader-move-sheet-grab-handle')).toBeTruthy();
      expect(screen.getByText('Suggested')).toBeTruthy();
      expect(screen.getByText('Recent')).toBeTruthy();
      expect(screen.getByTestId('email-reader-move-suggested-mfl_projects')).toBeTruthy();
      expect(screen.getByTestId('email-reader-move-recent-mfl_finance')).toBeTruthy();
    });
    // Like TagPicker and every other Wave 3 swipe-dismiss sheet, Move to folder has no
    // redundant X button: the grab handle, swipe-down and backdrop tap close it.
    expect(screen.queryByTestId('email-reader-move-close')).toBeNull();
    await fireEvent.press(screen.getByTestId('email-reader-move-sheet-backdrop'));
    await waitFor(() => {
      expect(screen.queryByTestId('email-reader-move-suggested-mfl_projects')).toBeNull();
    });

    await fireEvent.press(screen.getByTestId('email-reader-slot-more'));
    await fireEvent.press(screen.getByTestId('email-reader-more-print'));
    await waitFor(() => {
      expect(Print.printAsync).toHaveBeenCalledWith(
        expect.objectContaining({ html: expect.stringContaining('Q4 Launch Sync') }),
      );
    });

    await view.unmount();
    queryClient.clear();

    // Phone with mark_read_delay === 'manual' does NOT auto-mark read on open
    const manualPostSpy = jest.fn();
    const manualApi = createReaderApiClient({
      grouping: true,
      markReadDelay: 'manual',
      isUnread: true,
      onPost: manualPostSpy,
    });
    const manualQC = createTestQueryClient();
    const manualView = await render(
      <QueryClientProvider client={manualQC}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={manualApi} queryClient={manualQC} instanceUrl="https://mail.outpost.test" />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('email-row-thr_100')).toBeTruthy();
    });
    await fireEvent.press(screen.getByTestId('email-row-thr_100'));
    await waitFor(() => {
      expect(screen.getByTestId('email-reader-phone-bar')).toBeTruthy();
    });
    expect(manualPostSpy).not.toHaveBeenCalledWith(
      '/api/v1/mail/messages/actions',
      expect.objectContaining({ action: 'mark_read' }),
    );
    await manualView.unmount();
    manualQC.clear();
  });

  it('enforces full tablet mail_mark_read_delay dwell (short_pause vs manual) and renders tablet top toolbar across all 3 Surface styles in Light and Dark modes', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    jest.useFakeTimers();

    const dwellSpy = jest.fn();
    const apiClient = createReaderApiClient({
      grouping: true,
      markReadDelay: 'short_pause',
      isUnread: true,
      onPost: dwellSpy,
    });
    const qc = createTestQueryClient();

    const dwellView = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 1024, height: 768 }, insets: { top: 0, right: 0, bottom: 0, left: 0 } }}>
          <ThemeProvider initialMode="light">
            <EmailScreen apiClient={apiClient} queryClient={qc} instanceUrl="https://mail.outpost.test" />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('email-reader-tablet-toolbar')).toBeTruthy();
    });

    // Not marked read immediately before short_pause dwell completes
    await act(async () => {
      jest.advanceTimersByTime(SHORT_PAUSE_READ_DELAY_MS - 200);
    });
    expect(dwellSpy).not.toHaveBeenCalledWith(
      '/api/v1/mail/messages/actions',
      expect.objectContaining({ action: 'mark_read' }),
    );

    // Marked read once dwell elapses
    await act(async () => {
      jest.advanceTimersByTime(300);
    });
    await waitFor(() => {
      expect(dwellSpy).toHaveBeenCalledWith(
        '/api/v1/mail/messages/actions',
        expect.objectContaining({ action: 'mark_read' }),
      );
    });

    await dwellView.unmount();
    qc.clear();
    jest.useRealTimers();

    // Verify all 3 Surface styles x Light & Dark modes on tablet
    const combos: readonly { readonly surface: SurfaceStyle; readonly mode: 'light' | 'dark' }[] = [
      { surface: 'inset', mode: 'light' },
      { surface: 'inset', mode: 'dark' },
      { surface: 'hybrid', mode: 'light' },
      { surface: 'hybrid', mode: 'dark' },
      { surface: 'flat', mode: 'light' },
      { surface: 'flat', mode: 'dark' },
    ];

    for (const combo of combos) {
      const surfaceQC = createTestQueryClient();
      const surfaceApi = createReaderApiClient({ grouping: true, markReadDelay: 'manual' });
      const view = await render(
        <QueryClientProvider client={surfaceQC}>
          <SafeAreaProvider initialMetrics={{ frame: { x: 0, y: 0, width: 1024, height: 768 }, insets: { top: 0, right: 0, bottom: 0, left: 0 } }}>
            <ThemeProvider initialPaletteId="graphite" initialMode={combo.mode}>
              <EmailScreen apiClient={surfaceApi} queryClient={surfaceQC} instanceUrl="https://mail.outpost.test" />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('email-reader-tablet-toolbar')).toBeTruthy();
        expect(screen.getByTestId('mail-html-canvas')).toBeTruthy();
      });
      // Fixed #FFFFFF HTML canvas in both Light & Dark modes across all 3 Surface styles
      expect(StyleSheet.flatten(screen.getByTestId('mail-html-canvas').props.style).backgroundColor).toBe('#FFFFFF');

      await view.unmount();
      surfaceQC.clear();
    }
  });

  it('registers with #1085 OverlayDetailHost for in-app email-thread and email-message links', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const apiClient = createReaderApiClient({ grouping: true });
    const qc = createTestQueryClient();
    const unregister = registerEmailOverlayDetailRenderers({
      apiClient,
      instanceUrl: 'https://mail.outpost.test',
    });

    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <View style={{ flex: 1 }}>
              <OverlayDetailHost />
            </View>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await act(async () => {
      openInAppLink('com.tumbleweedlabs.outpost://open?path=%2Fmail%2Fthreads%2Fthr_100', {
        label: 'Q4 Launch Sync',
      });
    });

    await waitFor(() => {
      expect(screen.getByTestId('overlay-detail-host')).toBeTruthy();
      expect(screen.getByTestId('email-thread-view')).toBeTruthy();
    });

    await view.unmount();
    unregister();
    qc.clear();
  });

  it('renders Contact photos and verified BIMI SVGs in collapsed & expanded MessageReaderCard headers and PersonActionSheet, and invalidates sender-photos on Always allow sender', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    const contactPhotoUri = 'data:image/png;base64,iVBORw==';
    const bimiSvgUri =
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><rect width="36" height="36" fill="#16a34a"/></svg>',
      );

    const baseClient = createReaderApiClient({ grouping: true });
    const baseGet = baseClient.GET as jest.Mock;
    baseClient.GET = jest.fn(async (path: string, init?: { params?: Record<string, unknown> }) => {
      const res = await baseGet(path, init);
      if (path === '/api/v1/mail/conversations/{id}' && res.data?.messages) {
        return okResponse({
          ...res.data,
          messages: res.data.messages.map((msg: { id: string; from?: { name?: string; address: string } }) =>
            msg.id === 'msg_older'
              ? { ...msg, from: { name: 'Acme Billing', address: 'billing@acme.example' } }
              : msg,
          ),
        });
      }
      return res;
    }) as unknown as typeof baseClient.GET;

    const basePost = baseClient.POST as jest.Mock;
    baseClient.POST = jest.fn((path: string, init?: { body?: unknown }) => {
      if (path === '/api/v1/mail/sender-photos') {
        return okResponse({
          items: [
            {
              email: 'digest@news.example',
              contact_id: 'cnt_digest',
              photo_url: contactPhotoUri,
              source: 'contact',
            },
            {
              email: 'billing@acme.example',
              message_id: 'msg_older',
              photo_url: bimiSvgUri,
              source: 'bimi',
            },
          ],
        });
      }
      return basePost(path, init);
    }) as unknown as typeof baseClient.POST;

    const qc = createTestQueryClient();
    const invalidateSpy = jest.spyOn(qc, 'invalidateQueries');

    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="grouped"
              threadId="thr_100"
              apiClient={baseClient}
              instanceUrl="https://mail.outpost.test"
              calendars={[makeCalendar()]}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      // Older read message is collapsed and renders its verified BIMI SVG via SvgXml
      await waitFor(() => {
        const collapsedBimi = screen.getByTestId('message-collapsed-avatar-image-msg_older');
        expect(collapsedBimi.type).toBe('RNSVGSvgView');
      });

      // Latest message is expanded and renders Contact photo via AuthorizedImage
      await waitFor(() => {
        const expandedContact = screen.getByTestId('message-avatar-image-msg_latest');
        expect(expandedContact.props.source).toEqual({ uri: contactPhotoUri });
      });

      // Tapping sender opens PersonActionSheet with the Contact photo rendered via PersonAvatar
      await fireEvent.press(screen.getByTestId('message-sender-press-msg_latest'));
      await waitFor(() => {
        const sheetImg = screen.getByTestId('person-sheet-avatar-image');
        expect(sheetImg.props.source).toEqual({ uri: contactPhotoUri });
      });
      await fireEvent.press(screen.getByTestId('person-sheet-close'));

      // Clicking "Always allow sender" invalidates BOTH remote-image-senders AND sender-photos
      await waitFor(() => {
        expect(screen.getByTestId('remote-images-always-allow')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('remote-images-always-allow'));
      await waitFor(() => {
        expect(invalidateSpy).toHaveBeenCalledWith({
          queryKey: ['mail', 'sender-photos'],
        });
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('reads a Map-shaped senderPhotos snapshot cached by an older build without throwing', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    const baseClient = createReaderApiClient({ grouping: true });
    const apiClient = {
      ...baseClient,
      POST: jest.fn(async (path: string, init?: { body?: unknown }) => {
        if (path === '/api/v1/mail/sender-photos') {
          // The live lookup finds nothing, so the avatar can only come from the cached snapshot.
          return okResponse({ items: [] });
        }
        return (baseClient.POST as jest.Mock)(path, init);
      }),
    } as unknown as OutpostApiClient;
    const qc = createTestQueryClient();

    // An older build cached sender photos as a `Map` (revived from cache.db as a `Map`).
    const legacyMapSnapshot = new Map<string, SenderPhoto>([
      [
        'email:digest@news.example',
        {
          email: 'digest@news.example',
          source: 'contact',
          photo_url: 'data:image/png;base64,iVBORw0KGgo=',
          contact_id: 'cnt_digest',
        },
      ],
    ]) as unknown as SenderPhotoRecord;

    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="grouped"
              threadId="thr_100"
              messageId="msg_latest"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              calendars={[makeCalendar()]}
              senderPhotos={legacyMapSnapshot}
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
        expect(screen.getByTestId('message-avatar-image-msg_latest')).toBeTruthy();
      });
    } finally {
      await view.unmount();
      qc.clear();
    }
  });

  it('avoids double insets.bottom on inline EmailThreadView phone bar when enclosing BottomChromeInsetProvider already consumes bottom safe area (OverlayDetailHost)', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const apiClient = createReaderApiClient({ grouping: true });
    const qc = createTestQueryClient();

    // 1. Inside OverlayDetailHost (consumesBottomSafeArea=true, insets.bottom=34) -> no double insets.bottom
    const overlayView = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <BottomChromeInsetProvider height={34} consumesBottomSafeArea isOverlayLayer>
              <EmailThreadView
                mode="grouped"
                threadId="thr_100"
                isOverlay
                registerPhoneBottomBar={false}
                apiClient={apiClient}
                instanceUrl="https://mail.outpost.test"
                calendars={[makeCalendar()]}
              />
            </BottomChromeInsetProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('email-reader-phone-bar')).toBeTruthy();
    });
    const overlayBarStyle = StyleSheet.flatten(
      screen.getByTestId('email-reader-phone-bar').props.style,
    );
    expect(overlayBarStyle.paddingBottom).toBe(computePhoneBottomBarPaddingBottom(0));
    await overlayView.unmount();

    // 2. Standalone (consumesBottomSafeArea=false, insets.bottom=34) -> applies insets.bottom
    const standaloneView = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <BottomChromeInsetProvider height={0} consumesBottomSafeArea={false}>
              <EmailThreadView
                mode="grouped"
                threadId="thr_100"
                registerPhoneBottomBar={false}
                apiClient={apiClient}
                instanceUrl="https://mail.outpost.test"
                calendars={[makeCalendar()]}
              />
            </BottomChromeInsetProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => {
      expect(screen.getByTestId('email-reader-phone-bar')).toBeTruthy();
    });
    const standaloneBarStyle = StyleSheet.flatten(
      screen.getByTestId('email-reader-phone-bar').props.style,
    );
    expect(standaloneBarStyle.paddingBottom).toBe(
      computePhoneBottomBarPaddingBottom(SAFE_AREA_METRICS.insets.bottom),
    );
    await standaloneView.unmount();
    qc.clear();
  });

  it('uses unified multi-detent CalendarCreateEventSheet for Add to Calendar and surfaces confirmation via ToastHost', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 1024, height: 768, scale: 2, fontScale: 1 });
    resetToastStore();
    const postSpy = jest.fn();
    const apiClient = createReaderApiClient({ grouping: true, onPost: postSpy });
    const qc = createTestQueryClient();

    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 1024, height: 768 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="grouped"
              threadId="thr_100"
              apiClient={apiClient}
              instanceUrl="https://mail.outpost.test"
              calendars={[makeCalendar()]}
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-reader-toolbar-add-to-calendar')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-reader-toolbar-add-to-calendar'));

      // Opens unified multi-detent CalendarCreateEventSheet at Quick Create detent
      await waitFor(() => {
        expect(screen.getByTestId('calendar-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-quick-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Q4 Launch Sync');
      });

      // Expand in-place via "More options" into Full Editor inside the SAME SwipeDismissSheet
      await fireEvent.press(screen.getByTestId('calendar-quick-create-more-options'));
      await waitFor(() => {
        expect(screen.getByTestId('calendar-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-event-editor-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-editor-title').props.value).toBe('Q4 Launch Sync');
      });

      // Save -> posts event and surfaces global ToastHost confirmation
      await fireEvent.press(screen.getByTestId('calendar-editor-save'));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith(
          '/api/v1/calendar/events',
          expect.objectContaining({
            summary: 'Q4 Launch Sync',
            linked_email_id: 'msg_latest',
          }),
        );
        expect(screen.getByTestId('toast-item')).toBeTruthy();
      });
      expect(screen.getByText(/Added to Calendar/i)).toBeTruthy();
    } finally {
      await view.unmount();
      resetToastStore();
      qc.clear();
    }
  });

  it('opens an unvisited conversation and its indexed safe HTML instantaneously while offline', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-reader-offline-'));
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const qc = createTestQueryClient();

    try {
      const cachedHtml = prepareMailHtmlDocument(
        {
          id: 'msg_offline_1',
          html: '<!DOCTYPE html><html><head></head><body><p>Prefetched safe offline body</p></body></html>',
          content_security_policy: "default-src 'none'; img-src data:; script-src 'none'",
          remote_content_blocked: true,
          blocked_remote_count: 1,
          inline_images: [],
          remote_images_loaded: false,
          remote_image_count: 1,
          sender_address: 'alice@example.com',
          sender_always_loads: false,
        },
        { instanceUrl: 'https://mail.outpost.test' },
      );

      await upsertCachedMailConversations(cacheStore, [
        {
          threadId: 'thr_offline_1',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_inbox',
          folderIds: ['mfl_inbox'],
          subject: 'Offline Thread Subject',
          latestAt: '2026-12-20T10:00:00.000Z',
          detail: {
            id: 'thr_offline_1',
            account_id: 'mac_1',
            subject: 'Offline Thread Subject',
            drafts: [],
            messages: [
              {
                id: 'msg_offline_1',
                thread_id: 'thr_offline_1',
                account_id: 'mac_1',
                folder_id: 'mfl_inbox',
                etag: 'etag_off_1',
                subject: 'Offline Thread Subject',
                snippet: 'Prefetched snippet',
                from: { name: 'Alice Chen', address: 'alice@example.com' },
                to: [{ name: 'Alex', address: 'alex@example.com' }],
                received_at: '2026-12-20T10:00:00.000Z',
                sort_at: '2026-12-20T10:00:00.000Z',
                size_bytes: 1200,
                uid: 1,
                is_read: false,
                is_flagged: false,
                is_pinned: false,
                is_answered: false,
                is_draft: false,
                is_sent: false,
                has_attachments: false,
                has_html: true,
                copy_ids: ['msg_offline_1'],
              },
            ],
          },
        },
      ]);

      await upsertCachedMailMessages(cacheStore, [
        {
          messageId: 'msg_offline_1',
          threadId: 'thr_offline_1',
          accountId: 'mac_1',
          folderId: 'mfl_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
          detail: makeMessageDetail({
            id: 'msg_offline_1',
            thread_id: 'thr_offline_1',
            subject: 'Offline Thread Subject',
            has_html: true,
          }),
          safeHtml: cachedHtml as unknown as Parameters<typeof upsertCachedMailMessages>[1][number]['safeHtml'],
        },
      ]);

      const networkSpy = jest.fn(async () => {
        throw new Error('Must not hit network offline');
      });
      const offlineApi = { GET: networkSpy } as unknown as OutpostApiClient;

      await act(async () => {
        onlineManager.setOnline(false);
      });

      const view = await render(
        <QueryClientProvider client={qc}>
          <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
            <ThemeProvider initialMode="light">
              <EmailThreadView
                mode="grouped"
                threadId="thr_offline_1"
                apiClient={offlineApi}
                cacheStore={cacheStore}
                isOffline
                markReadDelay="manual"
                instanceUrl="https://mail.outpost.test"
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Offline Thread Subject')).toBeTruthy();
          expect(screen.getByTestId('mail-html-webview')).toBeTruthy();
        });
        expect(networkSpy).not.toHaveBeenCalled();
      } finally {
        await view.unmount();
        await act(async () => {
          onlineManager.setOnline(true);
        });
      }
    } finally {
      qc.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('requires ConfirmSheet before standalone EmailThreadView executes permanent delete in Trash and snapshots targets when opened (#1330)', async () => {
    const qc = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });
    const actionPosts: unknown[] = [];
    const conversationQueries: unknown[] = [];
    const onClose = jest.fn();

    const apiClient = {
      GET: jest.fn(async (path: string, init?: { params?: { query?: unknown } }) => {
        if (path === '/api/v1/mail/conversations/{id}') {
          conversationQueries.push(init?.params?.query);
          return {
            response: new Response(null, { status: 200 }),
            data: {
              id: 'thr_standalone_trash',
              subject: 'Trashed Conversation',
              messages: [
                makeMessageDetail({
                  id: 'msg_standalone_trash',
                  thread_id: 'thr_standalone_trash',
                  folder_id: 'mfl_trash_1',
                  subject: 'Trashed Conversation',
                  is_read: true,
                }),
              ],
              drafts: [],
            },
          };
        }
        if (path === '/api/v1/mail/messages/{id}') {
          return {
            response: new Response(null, { status: 200 }),
            data: makeMessageDetail({
              id: 'msg_flat_trash_1',
              thread_id: 'thr_flat_trash',
              folder_id: 'mfl_trash_1',
              subject: 'Flat Trashed Message',
              is_read: true,
            }),
          };
        }
        if (path === '/api/v1/mail/vips') {
          return { response: new Response(null, { status: 200 }), data: { items: [] } };
        }
        if (path === '/api/v1/mail/folders/suggestions') {
          return {
            response: new Response(null, { status: 200 }),
            data: { suggested: [], recent: [] },
          };
        }
        return { response: new Response(null, { status: 200 }), data: {} };
      }),
      POST: jest.fn(async (path: string, init?: { body?: unknown }) => {
        if (path === '/api/v1/mail/messages/actions') {
          actionPosts.push(init?.body);
        }
        return {
          response: new Response(null, { status: 200 }),
          data: { message_ids: ['msg_standalone_trash'], moved: [] },
        };
      }),
    } as unknown as OutpostApiClient;

    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
          <ThemeProvider initialMode="light">
            <EmailThreadView
              mode="grouped"
              threadId="thr_standalone_trash"
              folderId="mfl_trash_1"
              folderRole="trash"
              apiClient={apiClient}
              isOffline={false}
              markReadDelay="manual"
              onClose={onClose}
              instanceUrl="https://mail.outpost.test"
            />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByText('Trashed Conversation')).toBeTruthy();
      });
      // Grouped Trash reader fetches conversation with include_trash=true.
      expect(conversationQueries).toContainEqual({ include_trash: true });

      const deleteBtn = screen.getByTestId('email-reader-slot-trash');
      expect(deleteBtn.props.accessibilityLabel).toBe('Delete permanently');
      expect(within(deleteBtn).getByText('Delete permanently')).toBeTruthy();
      await fireEvent.press(deleteBtn);

      expect(await screen.findByTestId('email-reader-permanent-delete-confirm')).toBeTruthy();
      expect(screen.getByTestId('email-reader-permanent-delete-confirm-grab-handle')).toBeTruthy();
      expect(actionPosts).toHaveLength(0);
      expect(onClose).not.toHaveBeenCalled();

      await fireEvent.press(screen.getByTestId('email-reader-permanent-delete-confirm-cancel'));
      expect(screen.queryByTestId('email-reader-permanent-delete-confirm')).toBeNull();
      expect(actionPosts).toHaveLength(0);
      expect(onClose).not.toHaveBeenCalled();

      await fireEvent.press(deleteBtn);
      await fireEvent.press(await screen.findByTestId('email-reader-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toEqual([
          {
            action: 'delete',
            conversation_ids: ['thr_standalone_trash'],
            folder_id: 'mfl_trash_1',
          },
        ]);
        expect(onClose).toHaveBeenCalledTimes(1);
      });

      // Flat-mode standalone reader snapshots message_ids when ConfirmSheet opens
      // so a later message arrival/prop update cannot change what gets deleted.
      await view.rerender(
        <QueryClientProvider client={qc}>
          <SafeAreaProvider initialMetrics={SAFE_AREA_METRICS}>
            <ThemeProvider initialMode="light">
              <EmailThreadView
                mode="flat"
                messageId="msg_flat_trash_1"
                folderId="mfl_trash_1"
                folderRole="trash"
                apiClient={apiClient}
                isOffline={false}
                markReadDelay="manual"
                onClose={onClose}
                instanceUrl="https://mail.outpost.test"
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByText('Flat Trashed Message')).toBeTruthy();
      });

      await fireEvent.press(screen.getByTestId('email-reader-slot-trash'));
      expect(await screen.findByTestId('email-reader-permanent-delete-confirm')).toBeTruthy();

      // Simulate a new message replacing the query cache while ConfirmSheet is still open
      await act(async () => {
        qc.setQueryData(
          MAIL_QUERY_KEYS.message('msg_flat_trash_1'),
          makeMessageDetail({
            id: 'msg_arrived_later',
            thread_id: 'thr_flat_trash',
            folder_id: 'mfl_trash_1',
            subject: 'Flat Trashed Message',
            is_read: true,
          }),
        );
      });

      await fireEvent.press(screen.getByTestId('email-reader-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toHaveLength(2);
        expect(actionPosts[1]).toEqual({
          action: 'delete',
          message_ids: ['msg_flat_trash_1'],
        });
      });
    } finally {
      qc.clear();
      await view.unmount();
    }
  });
});

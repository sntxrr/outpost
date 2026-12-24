import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { Animated, Dimensions, PanResponder, StyleSheet } from 'react-native';
import * as GestureHandler from 'react-native-gesture-handler';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import {
  clearAuthorizedImageCache,
  MobileRuntimeProvider,
  RootProviders,
  type AuthSessionState,
  type MobileRuntimeContextValue,
} from '@/core';
import { AppShell, resetComposerBus, subscribeComposerRequests, type ComposerLaunchRequest } from '@/navigation';
import { BottomChromeInsetProvider } from '@/layout';
import { resetToastStore, ToastHost } from '@/surfaces';
import {
  createPendingChangesEngine,
  createPendingChangesRegistry,
  MAIL_PENDING_ACTIONS,
  registerMailReplayRules,
} from '@/queue';
import {
  attachQueryCachePersistence,
  createDurableMailStagingStore,
  hydrateQueryClientFromCache,
  openCacheDatabase,
  openDurableDatabase,
  searchMailOffline,
  upsertCachedMailConversations,
} from '@/storage';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
} from '@/storage/node-sqlite-adapter';
import {
  createInstanceReachabilityTracker,
  type SyncEngineEvent,
  type SyncEngineEventListener,
  type SyncEngineListener,
} from '@/sync';
import { ThemeProvider, type SurfaceStyle } from '@/theme';
import type { OutpostApiClient, components } from '@outpost/api-client';

import { EmailBulkBar } from './EmailBulkBar';
import { EmailDrawerContent } from './EmailDrawerContent';
import { EmailListPane } from './EmailListPane';
import { EmailRow } from './EmailRow';
import { EmailScreen } from './EmailScreen';
import {
  resetMailPreferences,
  setMailRowDensity,
  setShowMailAvatars,
} from './mail-preferences';

import * as mailQueries from './mail-queries';
import {
  buildOwnMailAddressSet,
  buildSenderPhotoTargetsForMailItems,
  chunkSenderPhotoRequests,
  followUpDrawerBadge,
  groupEmailListItems,
  hydrateMailListIntoSearchIndex,
  indexSenderPhotos,
  invalidateMailSenderPhotos,
  isPinnedFirstSelection,
  lookupMailSenderPhotosBatch,
  MAIL_QUERY_KEYS,
  normalizeConversationSummary,
  normalizeMessageSummary,
  orderMailViews,
  resolveConfiguredSwipeAction,
  resolveEmailRowCorrespondent,
  resolveRowAvatar,
  resolveSecondarySwipeActions,
  senderPhotoEmailKey,
  senderPhotoMessageKey,
  shouldStartRowSwipe,
  type EmailListItem,
  type ResolvedSwipeAction,
  type SenderPhotoRecord,
} from './mail-queries';

type MailConversationSummary = components['schemas']['MailConversationSummary'];
type MailMessageSummary = components['schemas']['MailMessageSummary'];
type MailViewResource = components['schemas']['MailViewResource'];
type SenderPhoto = components['schemas']['SenderPhoto'];

interface MockPanGesture {
  readonly config: Record<string, unknown>;
  readonly handlers: {
    readonly onBegin?: (event: Record<string, unknown>) => void;
    readonly onStart?: (event: Record<string, unknown>) => void;
    readonly onUpdate?: (event: Record<string, unknown>) => void;
    readonly onEnd?: (event: Record<string, unknown>, success: boolean) => void;
    readonly onFinalize?: (event: Record<string, unknown>, success: boolean) => void;
  };
}

function getMockPanGesture(testId: string): MockPanGesture {
  const mod = GestureHandler as unknown as {
    readonly __getMockGestureByTestId: (id: string) => MockPanGesture | undefined;
  };
  const found = mod.__getMockGestureByTestId(testId);
  if (!found) {
    throw new Error(`Expected mock Gesture.Pan with testId "${testId}"`);
  }
  return found;
}

async function simulateRowPan(
  testId: string,
  steps: {
    readonly beginX?: number;
    readonly translationX: number;
    readonly velocityX?: number;
  },
) {
  const gesture = getMockPanGesture(testId);
  const startX = steps.beginX ?? 120;
  await act(async () => {
    gesture.handlers.onBegin?.({ x: startX, y: 24, absoluteX: startX, absoluteY: 120 });
    gesture.handlers.onStart?.({
      x: startX,
      y: 24,
      absoluteX: startX,
      absoluteY: 120,
      translationX: 0,
      translationY: 0,
      velocityX: 0,
      velocityY: 0,
    });
    const endEvent = {
      x: startX + steps.translationX,
      y: 24,
      absoluteX: startX + steps.translationX,
      absoluteY: 120,
      translationX: steps.translationX,
      translationY: 0,
      velocityX: steps.velocityX ?? 0,
      velocityY: 0,
    };
    gesture.handlers.onUpdate?.(endEvent);
    gesture.handlers.onEnd?.(endEvent, true);
    gesture.handlers.onFinalize?.(endEvent, true);
  });
}

function makeConversation(
  overrides: Partial<MailConversationSummary> = {},
): MailConversationSummary {
  return {
    id: 'thr_1',
    account_id: 'mac_1',
    latest_message_id: 'msg_1',
    subject: 'Q4 Launch Plan',
    snippet: 'Please review the updated timeline.',
    from: { name: 'Maya Lin', address: 'maya@example.com' },
    participants: [{ name: 'Maya Lin', address: 'maya@example.com' }],
    latest_at: '2026-12-19T14:00:00Z',
    sort_at: '2026-12-19T14:00:00Z',
    is_read: false,
    is_flagged: false,
    is_pinned: false,
    has_attachments: false,
    message_count: 2,
    unread_count: 1,
    ...overrides,
  };
}

function makeMessage(
  overrides: Partial<MailMessageSummary> = {},
): MailMessageSummary {
  return {
    id: 'msg_10',
    thread_id: 'thr_10',
    account_id: 'mac_1',
    folder_id: 'mfl_inbox_1',
    etag: '"etag-10"',
    uid: 10,
    subject: 'Flat Mode Receipt',
    snippet: 'Your order has shipped.',
    from: { name: 'Billing Team', address: 'billing@shop.example' },
    to: [{ name: 'Alex', address: 'alex@example.com' }],
    received_at: '2026-12-19T11:00:00Z',
    sort_at: '2026-12-19T11:00:00Z',
    size_bytes: 2048,
    is_read: true,
    is_flagged: false,
    is_pinned: false,
    is_answered: false,
    is_draft: false,
    has_attachments: false,
    has_html: true,
    ...overrides,
  };
}

describe('Wave 1 Email list domain logic (mail-queries)', () => {
  it('floats pinned messages to a top Pinned section in Inbox/All Inboxes under default sort and groups remaining rows into chronological date buckets', () => {
    const now = new Date('2026-12-19T18:00:00Z'); // Saturday, Dec 19, 2026

    expect(isPinnedFirstSelection({ kind: 'unified', id: 'all_inboxes' }, 'inbox', 'default')).toBe(
      true,
    );
    expect(isPinnedFirstSelection({ kind: 'folder', id: 'mfl_inbox' }, 'inbox', 'default')).toBe(
      true,
    );
    expect(isPinnedFirstSelection({ kind: 'unified', id: 'all_inboxes' }, 'inbox', 'newest')).toBe(
      false,
    );
    expect(isPinnedFirstSelection({ kind: 'folder', id: 'mfl_archive' }, 'archive', 'default')).toBe(
      false,
    );

    const rows: EmailListItem[] = [
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_pinned',
          latest_message_id: 'msg_pinned',
          is_pinned: true,
          sort_at: '2026-11-05T10:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_today',
          latest_message_id: 'msg_today',
          sort_at: '2026-12-19T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_yesterday',
          latest_message_id: 'msg_yesterday',
          sort_at: '2026-12-18T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_this_week',
          latest_message_id: 'msg_this_week',
          sort_at: '2026-12-15T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_last_week',
          latest_message_id: 'msg_last_week',
          sort_at: '2026-12-08T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_earlier_month',
          latest_message_id: 'msg_earlier_month',
          sort_at: '2026-12-02T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_last_month',
          latest_message_id: 'msg_last_month',
          sort_at: '2026-11-20T12:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_older',
          latest_message_id: 'msg_older',
          sort_at: '2026-09-10T12:00:00Z',
        }),
      ),
    ];

    const sections = groupEmailListItems(rows, {
      pinnedFirst: true,
      now,
      timeZone: 'UTC',
      weekStart: 'sunday',
    });

    expect(sections.map((s) => s.label)).toEqual([
      'Pinned',
      'Today',
      'Yesterday',
      'This week',
      'Last week',
      'Earlier this month',
      'Last month',
      'September 2026',
    ]);
    expect(sections[0]?.data.map((r) => r.id)).toEqual(['thr_pinned']);
    expect(sections[1]?.data.map((r) => r.id)).toEqual(['thr_today']);
  });

  it('adapts configurable swipe actions contextually, deduplicates secondary reveals, and protects the 20pt left bezel for AppDrawer', () => {
    const unreadItem = normalizeConversationSummary(
      makeConversation({ id: 'thr_1', latest_message_id: 'msg_1', is_read: false }),
    );
    const readItem = normalizeConversationSummary(
      makeConversation({ id: 'thr_2', latest_message_id: 'msg_2', is_read: true }),
    );

    // Archive adapts contextually by folder role
    expect(resolveConfiguredSwipeAction('archive', unreadItem, 'inbox')?.actionKind).toBe(
      'archive',
    );
    expect(resolveConfiguredSwipeAction('archive', unreadItem, 'archive')?.actionKind).toBe(
      'move_to_inbox',
    );
    expect(resolveConfiguredSwipeAction('archive', unreadItem, 'spam')?.actionKind).toBe(
      'not_spam',
    );
    const trashDelete = resolveConfiguredSwipeAction('archive', unreadItem, 'trash');
    expect(trashDelete?.actionKind).toBe('delete');
    expect(trashDelete?.onlineOnly).toBe(true);

    // toggle_read always resolves to explicit absolute state
    expect(resolveConfiguredSwipeAction('toggle_read', unreadItem, 'inbox')?.actionKind).toBe(
      'mark_read',
    );
    expect(resolveConfiguredSwipeAction('toggle_read', readItem, 'inbox')?.actionKind).toBe(
      'mark_unread',
    );

    // Secondary reveal buttons never duplicate primary or opposite primary
    const leftPrimary = resolveConfiguredSwipeAction('archive', unreadItem, 'inbox');
    const rightPrimary = resolveConfiguredSwipeAction('toggle_read', unreadItem, 'inbox');
    const leftSecondaries = resolveSecondarySwipeActions(
      'left',
      leftPrimary,
      rightPrimary,
      unreadItem,
      'inbox',
    );
    expect(leftSecondaries.length).toBeGreaterThan(0);
    expect(leftSecondaries.some((a) => a.actionKind === leftPrimary?.actionKind)).toBe(false);
    expect(leftSecondaries.some((a) => a.actionKind === rightPrimary?.actionKind)).toBe(false);

    // ~20pt outer left bezel blocks rightward row swipe so AppDrawer wins
    expect(
      shouldStartRowSwipe({
        startX: 12,
        dx: 32,
        dy: 2,
        hasLeftAction: true,
        hasRightAction: true,
      }),
    ).toBe(false);
    expect(
      shouldStartRowSwipe({
        startX: 48,
        dx: 32,
        dy: 2,
        hasLeftAction: true,
        hasRightAction: true,
      }),
    ).toBe(true);
  });

  it('resolves sender avatar priority: Contact photo -> server-verified BIMI (no client allowlist race drop) -> deterministic colored initials', () => {
    const contactPhoto: SenderPhoto = {
      email: 'maya@example.com',
      contact_id: 'cnt_1',
      photo_url: '/api/v1/contacts/cnt_1/photo',
      source: 'contact',
    };
    const bimiPhoto: SenderPhoto = {
      email: 'billing@brand.example',
      message_id: 'msg_bimi',
      photo_url: '/api/v1/mail/messages/msg_bimi/bimi-logo',
      source: 'bimi',
    };

    const photos: SenderPhotoRecord = {
      'email:maya@example.com': contactPhoto,
      'msg:msg_bimi': bimiPhoto,
    };

    // 1. Contact photo takes top priority
    const contactResolved = resolveRowAvatar({
      sender: { name: 'Maya Lin', address: 'maya@example.com' },
      messageId: 'msg_bimi',
      photos,
      dmarcPassed: true,
      isDark: false,
    });
    expect(contactResolved.kind).toBe('contact');

    // 2. Server-verified BIMI logo is trusted immediately without client-side allowlist race drops
    //    (even when remoteImageAllowlist is empty or still loading).
    const bimiWithoutAllowlist = resolveRowAvatar({
      sender: { name: 'Brand Billing', address: 'billing@brand.example' },
      messageId: 'msg_bimi',
      photos,
      remoteImageAllowlist: new Set(),
      dmarcPassed: true,
      isDark: false,
    });
    expect(bimiWithoutAllowlist).toEqual({
      kind: 'bimi',
      url: '/api/v1/mail/messages/msg_bimi/bimi-logo',
    });

    // 3. BIMI blocked when DMARC explicitly failed -> falls back to deterministic initials
    const bimiNoDmarc = resolveRowAvatar({
      sender: { name: 'Brand Billing', address: 'billing@brand.example' },
      messageId: 'msg_bimi',
      photos,
      dmarcPassed: false,
      isDark: false,
    });
    expect(bimiNoDmarc.kind).toBe('initials');
    if (bimiNoDmarc.kind === 'initials') {
      expect(bimiNoDmarc.initials).toBe('BB');
    }
  });

  it('chunks /api/v1/mail/sender-photos batches past 100 items and merges all results', async () => {
    const items = Array.from({ length: 235 }, (_, idx) => ({
      from: { name: `Sender ${idx}`, address: `sender${String(idx).padStart(3, '0')}@example.com` },
      latestMessageId: `msg_${String(idx).padStart(3, '0')}`,
    }));

    const chunks = chunkSenderPhotoRequests(
      items.map((item) => ({ email: item.from.address, messageId: item.latestMessageId })),
    );
    expect(chunks).toHaveLength(3);
    expect(chunks[0]?.addresses).toHaveLength(100);
    expect(chunks[1]?.addresses).toHaveLength(100);
    expect(chunks[2]?.addresses).toHaveLength(35);
    expect(chunks[2]?.messageIds).toHaveLength(35);

    const postBodies: { addresses?: string[]; message_ids?: string[] }[] = [];
    const fakeClient = {
      POST: jest.fn(async (_path: string, init?: { body?: { addresses?: string[]; message_ids?: string[] } }) => {
        const body = init?.body ?? {};
        postBodies.push(body);
        const batchItems: SenderPhoto[] = [];
        if (body.addresses?.includes('sender234@example.com')) {
          batchItems.push({
            email: 'sender234@example.com',
            contact_id: 'cnt_234',
            photo_url: '/api/v1/contacts/cnt_234/photo',
            source: 'contact',
          });
        }
        if (body.message_ids?.includes('msg_150')) {
          batchItems.push({
            email: 'sender150@example.com',
            message_id: 'msg_150',
            photo_url: '/api/v1/mail/messages/msg_150/bimi-logo',
            source: 'bimi',
          });
        }
        return {
          data: { items: batchItems },
          error: undefined,
          response: new Response(JSON.stringify({ items: batchItems }), { status: 200 }),
        };
      }),
    } as unknown as OutpostApiClient;

    const merged = await lookupMailSenderPhotosBatch(fakeClient, items);
    expect(postBodies).toHaveLength(3);
    for (const body of postBodies) {
      expect((body.addresses ?? []).length).toBeLessThanOrEqual(100);
      expect((body.message_ids ?? []).length).toBeLessThanOrEqual(100);
    }
    expect(merged['email:sender234@example.com']?.photo_url).toBe('/api/v1/contacts/cnt_234/photo');
    expect(merged['msg:msg_150']?.photo_url).toBe('/api/v1/mail/messages/msg_150/bimi-logo');
  });

  it('retries addresses alone when a combined chunk returns 404, and rejects mixed-chunk transient failures so partial maps are never cached', async () => {
    const items = Array.from({ length: 220 }, (_, idx) => ({
      from: { name: `User ${idx}`, address: `user${String(idx).padStart(3, '0')}@example.com` },
      latestMessageId: `msg_${String(idx).padStart(3, '0')}`,
    }));

    // 1. Combined chunk hits 404 (deleted msg_id) -> addresses-only fallback succeeds and merges with healthy chunks.
    const fallback404Client = {
      POST: jest.fn(
        async (
          _path: string,
          init?: { body?: { addresses?: string[]; message_ids?: string[] } },
        ) => {
          const addresses = init?.body?.addresses ?? [];
          const messageIds = init?.body?.message_ids ?? [];
          if (addresses.includes('user000@example.com')) {
            const batchItems: SenderPhoto[] = [
              {
                email: 'user000@example.com',
                contact_id: 'cnt_000',
                photo_url: '/api/v1/contacts/cnt_000/photo',
                source: 'contact',
              },
            ];
            return {
              data: { items: batchItems },
              error: undefined,
              response: new Response(JSON.stringify({ items: batchItems }), { status: 200 }),
            };
          }
          if (addresses.includes('user200@example.com') && messageIds.length > 0) {
            return {
              data: undefined,
              error: { title: 'Not found' },
              response: new Response(JSON.stringify({ title: 'Not found' }), { status: 404 }),
            };
          }
          if (addresses.includes('user200@example.com') && messageIds.length === 0) {
            const batchItems: SenderPhoto[] = [
              {
                email: 'user200@example.com',
                contact_id: 'cnt_200',
                photo_url: '/api/v1/contacts/cnt_200/photo',
                source: 'contact',
              },
            ];
            return {
              data: { items: batchItems },
              error: undefined,
              response: new Response(JSON.stringify({ items: batchItems }), { status: 200 }),
            };
          }
          return {
            data: { items: [] },
            error: undefined,
            response: new Response(JSON.stringify({ items: [] }), { status: 200 }),
          };
        },
      ),
    } as unknown as OutpostApiClient;

    const merged = await lookupMailSenderPhotosBatch(fallback404Client, items);
    expect(merged['email:user000@example.com']?.photo_url).toBe('/api/v1/contacts/cnt_000/photo');
    expect(merged['email:user200@example.com']?.photo_url).toBe('/api/v1/contacts/cnt_200/photo');

    // 2. Mixed-chunk transient failure: Batch 1 returns photos, Batch 2 fails transiently -> MUST reject
    //    so TanStack Query does not cache/persist a partial map leaving Batch 2 senders stuck as initials.
    const mixedFailClient = {
      POST: jest.fn(
        async (_path: string, init?: { body?: { addresses?: string[] } }) => {
          const addresses = init?.body?.addresses ?? [];
          if (addresses.includes('user000@example.com')) {
            const batchItems: SenderPhoto[] = [
              {
                email: 'user000@example.com',
                contact_id: 'cnt_000',
                photo_url: '/api/v1/contacts/cnt_000/photo',
                source: 'contact',
              },
            ];
            return {
              data: { items: batchItems },
              error: undefined,
              response: new Response(JSON.stringify({ items: batchItems }), { status: 200 }),
            };
          }
          if (addresses.includes('user100@example.com')) {
            throw new Error('transient batch failure');
          }
          return {
            data: { items: [] },
            error: undefined,
            response: new Response(JSON.stringify({ items: [] }), { status: 200 }),
          };
        },
      ),
    } as unknown as OutpostApiClient;

    await expect(lookupMailSenderPhotosBatch(mixedFailClient, items)).rejects.toThrow(
      'transient batch failure',
    );
  });

  it('throws instead of returning empty {} when sender-photo lookup fails transiently or offline', async () => {
    const targetItems = [
      { from: { name: 'Maya Lin', address: 'maya@example.com' }, latestMessageId: 'msg_1' },
    ];

    // 1. Network / offline rejection must throw (never resolve to {}).
    const offlineClient = {
      POST: jest.fn(async () => {
        throw new Error('Network request failed');
      }),
    } as unknown as OutpostApiClient;
    await expect(lookupMailSenderPhotosBatch(offlineClient, targetItems)).rejects.toThrow(
      'Network request failed',
    );

    // 2. Transient HTTP 503 must throw (and must NOT fire an extra addresses-only fallback).
    const serverErrClient = {
      POST: jest.fn(async () => ({
        data: undefined,
        error: { title: 'Service Unavailable' },
        response: new Response(JSON.stringify({ title: 'Service Unavailable' }), { status: 503 }),
      })),
    } as unknown as OutpostApiClient;
    await expect(lookupMailSenderPhotosBatch(serverErrClient, targetItems)).rejects.toThrow(
      /503/,
    );
    expect(serverErrClient.POST).toHaveBeenCalledTimes(1);

    // 3. HTTP 401 must throw (never resolve to {}).
    const unauthClient = {
      POST: jest.fn(async () => ({
        data: undefined,
        error: { title: 'Unauthorized' },
        response: new Response(JSON.stringify({ title: 'Unauthorized' }), { status: 401 }),
      })),
    } as unknown as OutpostApiClient;
    await expect(lookupMailSenderPhotosBatch(unauthClient, targetItems)).rejects.toThrow(/401/);

    // 4. Multi-chunk: if chunk 1 succeeds with 0 photos and chunk 2 fails transiently, throw instead of caching {}.
    const manyItems = Array.from({ length: 120 }, (_, idx) => ({
      from: { name: `User ${idx}`, address: `u${String(idx).padStart(3, '0')}@example.com` },
      latestMessageId: `msg_${String(idx).padStart(3, '0')}`,
    }));
    const partialEmptyFailClient = {
      POST: jest.fn(
        async (_path: string, init?: { body?: { addresses?: string[] } }) => {
          const addresses = init?.body?.addresses ?? [];
          if (addresses.includes('u000@example.com')) {
            return {
              data: { items: [] },
              error: undefined,
              response: new Response(JSON.stringify({ items: [] }), { status: 200 }),
            };
          }
          throw new Error('chunk 2 timed out');
        },
      ),
    } as unknown as OutpostApiClient;
    await expect(lookupMailSenderPhotosBatch(partialEmptyFailClient, manyItems)).rejects.toThrow(
      'chunk 2 timed out',
    );

    // 5. Genuine 200 OK with empty items resolves cleanly to {}.
    const emptyOkClient = {
      POST: jest.fn(async () => ({
        data: { items: [] },
        error: undefined,
        response: new Response(JSON.stringify({ items: [] }), { status: 200 }),
      })),
    } as unknown as OutpostApiClient;
    await expect(lookupMailSenderPhotosBatch(emptyOkClient, targetItems)).resolves.toEqual({});
  });

  it('invalidates ["mail", "sender-photos"] cache via invalidateMailSenderPhotos', async () => {
    const queryClient = new QueryClient();
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    await invalidateMailSenderPhotos(queryClient);
    expect(invalidateSpy).toHaveBeenCalledWith({
      queryKey: MAIL_QUERY_KEYS.senderPhotosPrefix,
    });
    expect(MAIL_QUERY_KEYS.senderPhotosPrefix).toEqual(['mail', 'sender-photos']);
    queryClient.clear();
  });

  it('stores sender photos as a JSON-serializable plain record that survives cache.db persistence and rehydration', async () => {
    const items: SenderPhoto[] = [
      {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo',
        source: 'contact',
      },
      {
        email: 'orders@cedarroasters.example',
        message_id: 'msg_cedar_1',
        photo_url: '/api/v1/mail/messages/msg_cedar_1/bimi-logo?v=abc123',
        source: 'bimi',
      },
    ];
    const fakeClient = {
      POST: jest.fn(async () => ({
        data: { items },
        error: undefined,
        response: new Response(JSON.stringify({ items }), { status: 200 }),
      })),
    } as unknown as OutpostApiClient;

    const record = await lookupMailSenderPhotosBatch(fakeClient, [
      { from: { name: 'Maya Lin', address: 'maya@example.com' }, latestMessageId: 'msg_1' },
      { from: { name: 'Cedar Roasters', address: 'orders@cedarroasters.example' }, latestMessageId: 'msg_cedar_1' },
    ]);

    expect(record instanceof Map).toBe(false);
    expect(Object.getPrototypeOf(record)).toBe(Object.prototype);
    expect(JSON.parse(JSON.stringify(record))).toEqual(indexSenderPhotos(items));

    const { store: cacheStore } = await openCacheDatabase({
      dbPath: ':memory:',
      driver: createNodeSqliteDriver(),
    });
    const writerClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const hydratedClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const persistence = attachQueryCachePersistence(writerClient, cacheStore);

    try {
      const queryKey = MAIL_QUERY_KEYS.senderPhotos('maya@example.com,orders@cedarroasters.example|msg_1,msg_cedar_1');
      writerClient.setQueryData(queryKey, record);
      await persistence.flush();

      await hydrateQueryClientFromCache(hydratedClient, cacheStore);
      const restored = hydratedClient.getQueryData<SenderPhotoRecord>(queryKey);
      expect(restored).toBeDefined();
      expect(restored?.[senderPhotoEmailKey('maya@example.com')]?.photo_url).toBe(
        '/api/v1/contacts/cnt_maya/photo',
      );
      expect(restored?.[senderPhotoMessageKey('msg_cedar_1')]?.photo_url).toBe(
        '/api/v1/mail/messages/msg_cedar_1/bimi-logo?v=abc123',
      );

      const resolvedContact = resolveRowAvatar({
        sender: { name: 'Maya Lin', address: 'maya@example.com' },
        messageId: 'msg_1',
        photos: restored,
        isDark: false,
      });
      expect(resolvedContact).toEqual({
        kind: 'contact',
        url: '/api/v1/contacts/cnt_maya/photo',
        contactId: 'cnt_maya',
      });

      const resolvedBimi = resolveRowAvatar({
        sender: { name: 'Cedar Roasters', address: 'orders@cedarroasters.example' },
        messageId: 'msg_cedar_1',
        photos: restored,
        isDark: false,
      });
      expect(resolvedBimi).toEqual({
        kind: 'bimi',
        url: '/api/v1/mail/messages/msg_cedar_1/bimi-logo?v=abc123',
      });
    } finally {
      await persistence.dispose();
      writerClient.clear();
      hydratedClient.clear();
      await cacheStore.close();
    }
  });

  it('orders built-in Mail Views honoring hidden views, appends rule views, and computes Follow-ups badge strictly on due_count > 0', () => {
    const rawViews: MailViewResource[] = [
      {
        id: 'purchases',
        name: 'Purchases',
        kind: 'builtin',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 2,
        unread_messages: 3,
      },
      {
        id: 'mrl_2',
        name: 'Clients',
        kind: 'rule',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 1,
        unread_messages: 1,
      },
      {
        id: 'vip',
        name: 'VIP',
        kind: 'builtin',
        hidden: false,
        supports_overrides: false,
        unread_conversations: 4,
        unread_messages: 5,
      },
      {
        id: 'newsletters',
        name: 'Newsletters',
        kind: 'builtin',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 9,
        unread_messages: 12,
      },
      {
        id: 'invites',
        name: 'Invites',
        kind: 'builtin',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 0,
        unread_messages: 0,
      },
      {
        id: 'notifications',
        name: 'Notifications',
        kind: 'builtin',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 1,
        unread_messages: 1,
      },
      {
        id: 'mrl_1',
        name: 'Engineering',
        kind: 'rule',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 2,
        unread_messages: 2,
      },
    ];

    const ordered = orderMailViews(rawViews, ['newsletters']);
    expect(ordered.map((v) => v.id)).toEqual([
      'vip',
      'invites',
      'notifications',
      'purchases',
      'mrl_2',
      'mrl_1',
    ]);

    expect(followUpDrawerBadge(0, 'count')).toEqual({ kind: 'none' });
    expect(followUpDrawerBadge(3, 'off')).toEqual({ kind: 'none' });
    expect(followUpDrawerBadge(3, 'dot')).toEqual({ kind: 'dot', ariaLabel: '3 due' });
    expect(followUpDrawerBadge(3, 'count')).toEqual({
      kind: 'count',
      text: '3',
      ariaLabel: '3 due',
    });
  });

  it('populates the on-device FTS5 search index when hydrating grouped conversations and flat messages', async () => {
    const { store: cache } = await openCacheDatabase({
      driver: createNodeSqliteDriver(),
      dbPath: ':memory:',
    });
    try {
      await hydrateMailListIntoSearchIndex(cache, {
        mode: 'grouped',
        folderId: 'mfl_inbox_1',
        conversations: [
          makeConversation({
            id: 'thr_fts_1',
            latest_message_id: 'msg_fts_1',
            subject: 'Architecture Review Notes',
            snippet: 'Virtualization checklist attached',
          }),
        ],
      });
      await hydrateMailListIntoSearchIndex(cache, {
        mode: 'flat',
        folderId: 'mfl_inbox_1',
        messages: [
          makeMessage({
            id: 'msg_fts_2',
            thread_id: 'thr_fts_2',
            subject: 'Invoice #9042 Paid',
            snippet: 'Thank you for your payment',
          }),
        ],
      });

      const hits1 = await searchMailOffline(cache, 'Architecture');
      expect(hits1.map((h) => h.messageId)).toEqual(['msg_fts_1']);

      const hits2 = await searchMailOffline(cache, '9042');
      expect(hits2.map((h) => h.messageId)).toEqual(['msg_fts_2']);
    } finally {
      await cache.close();
    }
  });
});

describe('EmailRow (virtualized row, avatars, density, account color bar, configurable swipes)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('renders 3px account color bar, ThreadDraftCard, density, avatar source, and contextual swipe reveals without per-row PanResponder or RN Animated.Value', async () => {
    const panResponderSpy = jest.spyOn(PanResponder, 'create');
    const animatedSpringSpy = jest.spyOn(Animated, 'spring');

    const item = normalizeConversationSummary(
      makeConversation({
        id: 'thr_row_1',
        latest_message_id: 'msg_row_1',
        is_read: false,
        has_draft: true,
        draft_id: 'drf_42',
        draft_snippet: 'Sending revised deck shortly',
        draft_count: 1,
      }),
    );

    const onExecuteSwipeAction = jest.fn();
    const onOpenDraft = jest.fn();
    const onOpenSwipeChange = jest.fn();

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailRow
          item={item}
          selected={false}
          checked={false}
          selectionMode={false}
          isLast={false}
          rowDensity="comfortable"
          showAvatar
          avatar={{
            kind: 'bimi',
            url: 'https://mail.example.com/api/v1/mail/messages/msg_row_1/bimi-logo',
          }}
          showAccountColorBar
          accountColor="#2563EB"
          folderRole="inbox"
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          openSwipeSide="left"
          onOpenSwipeChange={onOpenSwipeChange}
          onPress={jest.fn()}
          onLongPress={jest.fn()}
          onToggleCheck={jest.fn()}
          onOpenDraft={onOpenDraft}
          onExecuteSwipeAction={onExecuteSwipeAction}
        />
      </ThemeProvider>,
    );

    // Zero per-row PanResponder or RN Animated.spring allocations
    expect(panResponderSpy).not.toHaveBeenCalled();
    expect(animatedSpringSpy).not.toHaveBeenCalled();

    // Native RNGH Gesture.Pan registered with 20pt left bezel exclusion
    const pan = getMockPanGesture('email-swipe-pan-thr_row_1');
    expect(pan.config.hitSlop).toEqual({ left: -20 });

    // 3px left-edge account color bar
    const colorBarStyle = StyleSheet.flatten(
      screen.getByTestId('email-account-color-bar-thr_row_1').props.style,
    );
    expect(colorBarStyle.width).toBe(3);
    expect(colorBarStyle.backgroundColor).toBe('#2563EB');

    // BIMI avatar rendered
    expect(screen.getByTestId('email-avatar-thr_row_1')).toBeTruthy();
    expect(screen.getByTestId('email-avatar-image-thr_row_1').props.accessibilityLabel).toContain(
      'BIMI',
    );

    // ThreadDraftCard rendered and tappable
    await fireEvent.press(screen.getByTestId('email-thread-draft-card-thr_row_1'));
    expect(onOpenDraft).toHaveBeenCalledWith(item);

    // Revealed left swipe tray shows Archive (primary) + deduplicated secondary buttons (Trash, Snooze)
    expect(screen.getByTestId('email-swipe-action-thr_row_1-archive')).toBeTruthy();
    expect(screen.getByTestId('email-swipe-action-thr_row_1-trash')).toBeTruthy();
    expect(screen.queryByTestId('email-swipe-action-thr_row_1-mark_read')).toBeNull();

    // Sliding open 3-action (204pt) tray back toward closed NEVER fires Archive/Delete
    await simulateRowPan('email-swipe-pan-thr_row_1', {
      beginX: 160,
      translationX: 90,
      velocityX: 180,
    });
    expect(onExecuteSwipeAction).not.toHaveBeenCalled();
    expect(onOpenSwipeChange).toHaveBeenLastCalledWith('thr_row_1', null);

    // Re-open tray and tap primary Archive button explicitly
    await view.rerender(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailRow
          item={item}
          selected={false}
          checked={false}
          selectionMode={false}
          isLast={false}
          rowDensity="comfortable"
          showAvatar
          avatar={{
            kind: 'bimi',
            url: 'https://mail.example.com/api/v1/mail/messages/msg_row_1/bimi-logo',
          }}
          showAccountColorBar
          accountColor="#2563EB"
          folderRole="inbox"
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          openSwipeSide="left"
          onOpenSwipeChange={onOpenSwipeChange}
          onPress={jest.fn()}
          onLongPress={jest.fn()}
          onToggleCheck={jest.fn()}
          onOpenDraft={onOpenDraft}
          onExecuteSwipeAction={onExecuteSwipeAction}
        />
      </ThemeProvider>,
    );
    await fireEvent.press(screen.getByTestId('email-swipe-action-thr_row_1-archive'));
    expect(onExecuteSwipeAction).toHaveBeenCalledWith(
      item,
      expect.objectContaining({ actionKind: 'archive' }),
    );

    await view.unmount();
  });
});

describe('EmailBulkBar (bottom-docked shared BulkActionBar with Select all & single vs batch parity)', () => {
  it('renders shared BulkActionBar with Select all, single-select parity vs batch subset, and never renders Create rule', async () => {
    const onAction = jest.fn();
    const onOpenViewsPicker = jest.fn();
    const onClear = jest.fn();
    const onSelectAll = jest.fn();
    const onSingleReply = jest.fn();
    const onSingleReplyAll = jest.fn();
    const onSingleForward = jest.fn();
    const onSingleAddToTasks = jest.fn();
    const onSingleAddToCalendar = jest.fn();
    const onSingleToggleVip = jest.fn();
    const onSinglePrint = jest.fn();

    const renderBar = (selectedCount: number, singleSenderIsVip = false) => (
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, right: 0, bottom: 34, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <BottomChromeInsetProvider height={84} consumesBottomSafeArea>
            <EmailBulkBar
              selectedCount={selectedCount}
              totalCount={5}
              folderRole="inbox"
              anyUnread
              allPinned={false}
              allFlagged={false}
              isOffline={false}
              canEditViews
              conversationMode
              singleSubject="Quarterly review"
              singleHasSender
              singleSenderIsVip={singleSenderIsVip}
              onClearSelection={onClear}
              onSelectAll={onSelectAll}
              onAction={onAction}
              onOpenViewsPicker={onOpenViewsPicker}
              onSingleReply={onSingleReply}
              onSingleReplyAll={onSingleReplyAll}
              onSingleForward={onSingleForward}
              onSingleAddToTasks={onSingleAddToTasks}
              onSingleAddToCalendar={onSingleAddToCalendar}
              onSingleToggleVip={onSingleToggleVip}
              onSinglePrint={onSinglePrint}
            />
          </BottomChromeInsetProvider>
        </ThemeProvider>
      </SafeAreaProvider>
    );

    // 1) Single selection -> exposes full detail parity in overflow alongside batch actions
    const view = await render(renderBar(1, false));

    expect(screen.getByTestId('email-bulk-bar')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-bar').props.accessibilityLabel).toBe(
      '1 conversation selected',
    );
    expect(screen.getByTestId('email-bulk-bar-count').props.children).toBe('1 selected');
    expect(screen.getByTestId('email-bulk-bar-select-all')).toBeTruthy();

    // Respects enclosing BottomChromeInsetProvider.consumesBottomSafeArea (no double insets.bottom)
    const barStyle = StyleSheet.flatten(screen.getByTestId('email-bulk-bar').props.style);
    expect(barStyle.paddingBottom).toBeLessThan(34);

    // Exactly 3 primary icon buttons + overflow button
    expect(screen.getByTestId('email-bulk-primary-archive')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-primary-trash')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-primary-mark_read')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-bar-overflow-trigger')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-bulk-bar-select-all'));
    expect(onSelectAll).toHaveBeenCalledTimes(1);

    // Open overflow menu in single mode -> single parity actions present
    await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
    expect(screen.getByTestId('email-bulk-bar-overflow-sheet-grab-handle')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-reply')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-reply-all')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-forward')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-add-to-tasks')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-add-to-calendar')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-vip')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-print')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-pin')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-star')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-snooze')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-move')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-views')).toBeTruthy();
    expect(screen.queryByText(/create rule/i)).toBeNull();

    await fireEvent.press(screen.getByTestId('email-bulk-overflow-reply'));
    expect(onSingleReply).toHaveBeenCalledTimes(1);

    // 2) Batch selection (2 items) -> hides single-only actions, retains batch subset
    await view.rerender(renderBar(2, false));
    expect(screen.getByTestId('email-bulk-bar-count').props.children).toBe('2 selected');

    // Primary mark_read fires explicit absolute action
    await fireEvent.press(screen.getByTestId('email-bulk-primary-mark_read'));
    expect(onAction).toHaveBeenCalledWith('mark_read');

    await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
    expect(screen.queryByTestId('email-bulk-overflow-reply')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-reply-all')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-forward')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-add-to-tasks')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-add-to-calendar')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-vip')).toBeNull();
    expect(screen.queryByTestId('email-bulk-overflow-print')).toBeNull();
    expect(screen.getByTestId('email-bulk-overflow-pin')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-star')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-snooze')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-move')).toBeTruthy();
    expect(screen.getByTestId('email-bulk-overflow-views')).toBeTruthy();

    await fireEvent.press(screen.getByTestId('email-bulk-overflow-views'));
    expect(onOpenViewsPicker).toHaveBeenCalledTimes(1);

    await view.unmount();
  });
});

describe('EmailDrawerContent (unified views, distinct Outbox vs Waiting to send, Views, folder trees & CRUD)', () => {
  it('renders unified views, conditional Outbox distinct from local Waiting to send, collapsible Views, folder trees, reconnect banner, and online-only Empty Trash', async () => {
    const onSelect = jest.fn();
    const onCreateFolder = jest.fn(async () => undefined);
    const onRenameFolder = jest.fn(async () => undefined);
    const onDeleteFolder = jest.fn(async () => undefined);
    const onEmptyFolder = jest.fn(async () => undefined);
    const onOpenWebReconnect = jest.fn();

    const accounts: components['schemas']['MailAccountResource'][] = [
      {
        id: 'mac_1',
        name: 'Work',
        email: 'maya@work.example',
        color: '#2563EB',
        provider: 'fastmail',
        protocol: 'imap',
        auth_kind: 'password',
        state: 'reauthorization_required',
        last_error: 'Token expired',
        include_in_all_inboxes: true,
        has_pinned_cert: false,
        has_smtp: true,
        imap_host: 'imap.fastmail.com',
        imap_port: 993,
        imap_security: 'tls',
        imap_username: 'maya@work.example',
        local_copy_window: '90d',
        plain_text_default: false,
        saves_sent_mail: false,
        search_all_mail: false,
        smtp_max_message_bytes: 25_000_000,
        etag: '"acc-1"',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-12-19T00:00:00Z',
      },
    ];

    const folders: components['schemas']['MailFolderResource'][] = [
      {
        id: 'mfl_inbox_1',
        account_id: 'mac_1',
        delimiter: '/',
        display_name: 'INBOX',
        imap_name: 'INBOX',
        role: 'inbox',
        selectable: true,
        total_count: 14,
        unread_count: 4,
      },
      {
        id: 'mfl_trash_1',
        account_id: 'mac_1',
        delimiter: '/',
        display_name: 'Trash',
        imap_name: 'Trash',
        role: 'trash',
        selectable: true,
        total_count: 3,
        unread_count: 0,
      },
      {
        id: 'mfl_custom_1',
        account_id: 'mac_1',
        delimiter: '/',
        display_name: 'Projects',
        imap_name: 'Projects',
        selectable: true,
        total_count: 8,
        unread_count: 2,
      },
    ];

    const views: MailViewResource[] = [
      {
        id: 'vip',
        name: 'VIP',
        kind: 'builtin',
        hidden: false,
        supports_overrides: false,
        unread_conversations: 2,
        unread_messages: 2,
      },
      {
        id: 'invites',
        name: 'Invites',
        kind: 'builtin',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 0,
        unread_messages: 0,
      },
      {
        id: 'mrl_eng',
        name: 'Engineering',
        kind: 'rule',
        hidden: false,
        supports_overrides: true,
        unread_conversations: 5,
        unread_messages: 7,
      },
    ];

    const view = await render(
      <SafeAreaProvider
        initialMetrics={{
          frame: { x: 0, y: 0, width: 390, height: 844 },
          insets: { top: 0, right: 0, bottom: 0, left: 0 },
        }}
      >
        <ThemeProvider initialPaletteId="graphite" initialMode="light">
          <EmailDrawerContent
            selection={{ kind: 'unified', id: 'all_inboxes' }}
            accounts={accounts}
            folders={folders}
            views={views}
            hiddenViews={[]}
            grouping
            badgeMode="count"
            followUpsDueCount={2}
            snoozedCount={1}
            scheduledCount={3}
            draftsCount={1}
            serverOutboxCount={1}
            waitingToSendCount={2}
            waitingToSendExpiredCount={1}
            isOffline={false}
            instanceUrl="https://outpost.example.com"
            onSelect={onSelect}
            onCreateFolder={onCreateFolder}
            onRenameFolder={onRenameFolder}
            onDeleteFolder={onDeleteFolder}
            onEmptyFolder={onEmptyFolder}
            onOpenWebReconnect={onOpenWebReconnect}
          />
        </ThemeProvider>
      </SafeAreaProvider>,
    );

    // Unified views & Follow-ups badge (due_count > 0)
    expect(screen.getByTestId('email-drawer-unified-all_inboxes')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-followups-badge-count').props.children).toBe('2');

    // Distinct server Outbox vs. local "Waiting to send"
    expect(screen.getByTestId('email-drawer-server-outbox')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-waiting-to-send')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-drawer-waiting-to-send'));
    expect(onSelect).toHaveBeenCalledWith({ kind: 'waiting_to_send' });
    await fireEvent.press(screen.getByTestId('email-drawer-server-outbox'));
    expect(onSelect).toHaveBeenCalledWith({ kind: 'outbox' });

    // Collapsible Views section
    expect(screen.getByTestId('email-drawer-view-vip')).toBeTruthy();
    expect(screen.getByTestId('email-drawer-view-mrl_eng')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-drawer-views-toggle'));
    expect(screen.queryByTestId('email-drawer-view-vip')).toBeNull();
    await fireEvent.press(screen.getByTestId('email-drawer-views-toggle'));
    expect(screen.getByTestId('email-drawer-view-vip')).toBeTruthy();

    // Non-blocking reconnect banner linking to web
    await fireEvent.press(screen.getByTestId('email-drawer-reconnect-mac_1'));
    expect(onOpenWebReconnect).toHaveBeenCalledWith('https://outpost.example.com/settings/mail');

    // Mailbox folders start collapsed by default; expand account to manage folders
    expect(screen.queryByTestId('email-drawer-folder-menu-mfl_custom_1')).toBeNull();
    await fireEvent.press(screen.getByTestId('email-drawer-account-toggle-mac_1'));

    // Custom folder Rename dialog (mounted on SwipeDismissSheet)
    await fireEvent.press(screen.getByTestId('email-drawer-folder-menu-mfl_custom_1'));
    expect(screen.getByTestId('email-folder-menu-grab-handle')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-folder-action-rename'));
    expect(screen.getByTestId('email-folder-input-grab-handle')).toBeTruthy();
    await fireEvent.changeText(screen.getByTestId('email-folder-dialog-input'), 'Roadmap');
    await fireEvent.press(screen.getByTestId('email-folder-dialog-confirm'));
    expect(onRenameFolder).toHaveBeenCalledWith('mfl_custom_1', 'Roadmap');

    // Online-only Empty Trash confirmation (mounted on shared ConfirmSheet)
    await fireEvent.press(screen.getByTestId('email-drawer-folder-menu-mfl_trash_1'));
    await fireEvent.press(screen.getByTestId('email-folder-action-empty'));
    expect(screen.getByTestId('email-folder-confirm-grab-handle')).toBeTruthy();
    expect(within(screen.getByTestId('email-folder-confirm-confirm')).getByText('Empty Trash')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-folder-confirm-confirm'));
    expect(onEmptyFolder).toHaveBeenCalledWith('mfl_trash_1');

    await view.unmount();
  });
});

describe('EmailListPane (virtualized SectionList/FlatList, collapsible buckets, Waiting to send)', () => {
  it('renders virtualized SectionList with collapsible Pinned & date buckets and local Waiting to send actions (Cancel, Edit, >=24h confirm)', async () => {
    const now = new Date('2026-12-19T18:00:00Z');
    const items: EmailListItem[] = [
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_pin',
          latest_message_id: 'msg_pin',
          subject: 'Pinned Spec',
          is_pinned: true,
          sort_at: '2026-12-10T10:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_now',
          latest_message_id: 'msg_now',
          subject: 'Today Release',
          is_pinned: false,
          sort_at: '2026-12-19T15:00:00Z',
        }),
      ),
    ];

    const onSelectItem = jest.fn();
    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'all_inboxes' }}
          items={items}
          accounts={[]}
          folders={[]}
          views={[]}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          now={now}
          waitingToSendItems={[
            {
              recordId: 'pc_expired_1',
              itemKey: 'mail_draft:local_drf_1',
              action: 'mail.draft.send',
              localDraftId: 'local_drf_1',
              serverDraftId: 'drf_srv_1',
              subject: 'Offline Flight Reply',
              recipientsLabel: 'maya@example.com',
              status: 'waiting_user',
              createdAt: '2026-12-18T10:00:00Z',
              lastError: 'Queued longer than 24 hours',
              lastErrorCode: 'mail_send_expired_24h',
              isExpired24h: true,
              requiresForegroundCalendarConfirm: false,
              deliverAt: null,
            },
          ]}
          onSelectItem={onSelectItem}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
          onOpenWaitingToSend={jest.fn()}
        />
      </ThemeProvider>,
    );

    // Virtualized SectionList mounted with Pinned + Today headers
    expect(screen.getByTestId('email-section-list')).toBeTruthy();
    expect(screen.getByTestId('email-section-header-pinned')).toBeTruthy();
    expect(screen.getByTestId('email-section-header-today')).toBeTruthy();
    expect(screen.getByTestId('email-row-thr_pin')).toBeTruthy();
    expect(screen.getByTestId('email-row-thr_now')).toBeTruthy();

    // Collapsing Today hides its row cleanly
    await fireEvent.press(screen.getByTestId('email-section-header-today'));
    expect(screen.queryByTestId('email-row-thr_now')).toBeNull();
    await fireEvent.press(screen.getByTestId('email-section-header-today'));
    expect(screen.getByTestId('email-row-thr_now')).toBeTruthy();

    // Waiting to send banner shown at top
    expect(screen.getByTestId('email-waiting-to-send-banner')).toBeTruthy();
    await view.unmount();

    // Dedicated Waiting to send view exposes 1-tap Cancel, 1-tap Edit, and >=24h Confirm
    const onCancel = jest.fn();
    const onEdit = jest.fn();
    const onConfirm24h = jest.fn();
    const wtsView = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailListPane
          selection={{ kind: 'waiting_to_send' }}
          items={[]}
          accounts={[]}
          folders={[]}
          views={[]}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          now={now}
          waitingToSendItems={[
            {
              recordId: 'pc_expired_1',
              itemKey: 'mail_draft:local_drf_1',
              action: 'mail.draft.send',
              localDraftId: 'local_drf_1',
              serverDraftId: 'drf_srv_1',
              subject: 'Offline Flight Reply',
              recipientsLabel: 'maya@example.com',
              status: 'waiting_user',
              createdAt: '2026-12-18T10:00:00Z',
              lastError: 'Queued longer than 24 hours',
              lastErrorCode: 'mail_send_expired_24h',
              isExpired24h: true,
              requiresForegroundCalendarConfirm: false,
              deliverAt: null,
            },
          ]}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
          onCancelWaitingToSend={onCancel}
          onEditWaitingToSend={onEdit}
          onConfirmExpiredWaitingToSend={onConfirm24h}
        />
      </ThemeProvider>,
    );

    expect(screen.getByTestId('email-waiting-to-send-list')).toBeTruthy();
    await fireEvent.press(screen.getByTestId('email-wts-cancel-pc_expired_1'));
    expect(onCancel).toHaveBeenCalledWith('pc_expired_1');
    await fireEvent.press(screen.getByTestId('email-wts-edit-pc_expired_1'));
    expect(onEdit).toHaveBeenCalledWith(expect.objectContaining({ recordId: 'pc_expired_1' }));
    await fireEvent.press(screen.getByTestId('email-wts-confirm-24h-pc_expired_1'));
    expect(onConfirm24h).toHaveBeenCalledWith('pc_expired_1');

    await wtsView.unmount();
  });

  it('migrates SwipeableDraftRow onto SwipeableRow and closes open rows on list scroll without RN Animated.spring', async () => {
    const animatedSpringSpy = jest.spyOn(Animated, 'spring');
    const onDiscardDraftItem = jest.fn();
    const onOpenDraft = jest.fn();
    const draftItem: components['schemas']['MailDraftsViewItem'] = {
      kind: 'draft',
      id: 'drf_swipe_1',
      account_id: 'mac_1',
      subject: 'Draft Roadmap',
      snippet: 'Working notes',
      to: [{ name: 'Alex', address: 'alex@example.com' }],
      date: '2026-12-19T14:00:00Z',
    };

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'drafts' }}
          items={[]}
          accounts={[]}
          folders={[]}
          views={[]}
          draftsViewItems={[draftItem]}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onOpenDraft={onOpenDraft}
          onDiscardDraftItem={onDiscardDraftItem}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
        />
      </ThemeProvider>,
    );

    expect(animatedSpringSpy).not.toHaveBeenCalled();

    // Short left swipe opens the Discard tray without discarding immediately
    await simulateRowPan('email-draft-swipe-pan-drf_swipe_1', {
      beginX: 280,
      translationX: -80,
      velocityX: -120,
    });
    expect(onDiscardDraftItem).not.toHaveBeenCalled();
    expect(screen.getByTestId('email-draft-swipe-discard-drf_swipe_1')).toBeTruthy();

    // Scrolling the drafts list springs the open tray closed
    await fireEvent(screen.getByTestId('email-drafts-list'), 'scrollBeginDrag');
    expect(screen.queryByTestId('email-draft-swipe-discard-drf_swipe_1')).toBeNull();
    expect(onDiscardDraftItem).not.toHaveBeenCalled();

    // Deliberate full left swipe past proportional threshold (>= 241.8pt on 390pt row) discards draft
    await simulateRowPan('email-draft-swipe-pan-drf_swipe_1', {
      beginX: 320,
      translationX: -270,
      velocityX: -120,
    });
    expect(onDiscardDraftItem).toHaveBeenCalledWith(draftItem);

    animatedSpringSpy.mockRestore();
    await view.unmount();
  });

  it('backfills newly added and updated Contact photos across all already-mounted EmailListPane rows via extraData', async () => {
    const now = new Date('2026-12-19T18:00:00Z');
    const items: EmailListItem[] = [
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_bf_1',
          latest_message_id: 'msg_bf_1',
          from: { name: 'Maya Lin', address: 'maya@example.com' },
          subject: 'First note from Maya',
          sort_at: '2026-12-19T16:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_bf_2',
          latest_message_id: 'msg_bf_2',
          from: { name: 'Maya Lin', address: 'maya@example.com' },
          subject: 'Second note from Maya',
          sort_at: '2026-12-19T15:00:00Z',
        }),
      ),
      normalizeConversationSummary(
        makeConversation({
          id: 'thr_bf_3',
          latest_message_id: 'msg_bf_3',
          from: { name: 'Ada Lovelace', address: 'ada@example.com' },
          subject: 'Note from Ada',
          sort_at: '2026-12-19T14:00:00Z',
        }),
      ),
    ];

    const selectedIds = new Set<string>();
    const renderPane = (senderPhotos?: SenderPhotoRecord) => (
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'all_inboxes' }}
          items={items}
          accounts={[]}
          folders={[]}
          views={[]}
          senderPhotos={senderPhotos}
          selectedItemId={null}
          selectedIds={selectedIds}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          now={now}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
        />
      </ThemeProvider>
    );

    const view = await render(renderPane({}));

    try {
      const list = screen.getByTestId('email-section-list');
      expect(list.props.extraData).toBeDefined();
      expect(list.props.extraData.senderPhotos).toEqual({});
      expect(list.props.extraData.selectedIds).toBe(selectedIds);
      expect(list.props.extraData.selectedItemId).toBeNull();
      expect(list.props.extraData.openSwipe).toBeNull();

      // Initially all rows render initials (no Contact photos yet).
      expect(screen.getByTestId('email-avatar-initials-thr_bf_1').props.children).toBe('ML');
      expect(screen.getByTestId('email-avatar-initials-thr_bf_2').props.children).toBe('ML');
      expect(screen.getByTestId('email-avatar-initials-thr_bf_3').props.children).toBe('AL');
      expect(screen.queryByTestId('email-avatar-image-thr_bf_1')).toBeNull();
      expect(screen.queryByTestId('email-avatar-image-thr_bf_2')).toBeNull();

      // Add a Contact photo for Maya while keeping the EXACT same `items` array reference.
      const photoV1 = 'data:image/png;base64,iVBORw==';
      const photosV1: SenderPhotoRecord = {
        [senderPhotoEmailKey('maya@example.com')]: {
          email: 'maya@example.com',
          contact_id: 'cnt_maya',
          photo_url: photoV1,
          source: 'contact',
        },
      };
      await view.rerender(renderPane(photosV1));

      expect(screen.getByTestId('email-section-list').props.extraData.senderPhotos).toBe(photosV1);
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-image-thr_bf_1').props.source).toEqual({
          uri: photoV1,
        });
        expect(screen.getByTestId('email-avatar-image-thr_bf_2').props.source).toEqual({
          uri: photoV1,
        });
      });
      // Ada still has initials.
      expect(screen.getByTestId('email-avatar-initials-thr_bf_3').props.children).toBe('AL');

      // Change Maya's Contact photo -> all already-mounted rows update immediately.
      const photoV2 = 'data:image/jpeg;base64,/9j/4A==';
      const photosV2: SenderPhotoRecord = {
        [senderPhotoEmailKey('maya@example.com')]: {
          email: 'maya@example.com',
          contact_id: 'cnt_maya',
          photo_url: photoV2,
          source: 'contact',
        },
      };
      await view.rerender(renderPane(photosV2));

      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-image-thr_bf_1').props.source).toEqual({
          uri: photoV2,
        });
        expect(screen.getByTestId('email-avatar-image-thr_bf_2').props.source).toEqual({
          uri: photoV2,
        });
      });
    } finally {
      await view.unmount();
    }
  });
});

function createMockMailApiClient(options: {
  readonly grouping: boolean;
  readonly swipeLeft?: string;
  readonly swipeRight?: string;
  readonly onPost?: (path: string, body: unknown) => void;
}): OutpostApiClient {
  const accounts: components['schemas']['MailAccountResource'][] = [
    {
      id: 'mac_1',
      name: 'Personal',
      email: 'maya@outpost.example',
      color: '#2563EB',
      provider: 'fastmail',
      protocol: 'imap',
      auth_kind: 'password',
      state: 'ready',
      include_in_all_inboxes: true,
      has_pinned_cert: false,
      has_smtp: true,
      imap_host: 'imap.fastmail.com',
      imap_port: 993,
      imap_security: 'tls',
      imap_username: 'maya@outpost.example',
      local_copy_window: '90d',
      plain_text_default: false,
      saves_sent_mail: false,
      search_all_mail: false,
      smtp_max_message_bytes: 25_000_000,
      etag: '"acc-1"',
      created_at: '2026-01-01T00:00:00Z',
      updated_at: '2026-12-19T00:00:00Z',
    },
  ];
  const folders: components['schemas']['MailFolderResource'][] = [
    {
      id: 'mfl_inbox_1',
      account_id: 'mac_1',
      delimiter: '/',
      display_name: 'INBOX',
      imap_name: 'INBOX',
      role: 'inbox',
      selectable: true,
      total_count: 2,
      unread_count: 1,
    },
  ];
  const views: MailViewResource[] = [
    {
      id: 'vip',
      name: 'VIP',
      kind: 'builtin',
      hidden: false,
      supports_overrides: false,
      unread_conversations: 1,
      unread_messages: 1,
    },
    {
      id: 'invites',
      name: 'Invites',
      kind: 'builtin',
      hidden: false,
      supports_overrides: true,
      unread_conversations: 0,
      unread_messages: 0,
    },
  ];

  const conversations: MailConversationSummary[] = [
    makeConversation({
      id: 'thr_live_1',
      latest_message_id: 'msg_live_1',
      subject: 'Grouped Live Thread',
      is_read: false,
      is_pinned: true,
      has_draft: true,
      draft_id: 'drf_live_1',
      draft_snippet: 'Draft reply in thread',
      sort_at: '2026-12-19T14:00:00Z',
    }),
  ];

  const messages: MailMessageSummary[] = [
    makeMessage({
      id: 'msg_flat_1',
      thread_id: 'thr_flat_1',
      subject: 'Flat Live Message',
      is_read: false,
      sort_at: '2026-12-19T14:00:00Z',
    }),
  ];

  const ok = <T,>(data: T) =>
    Promise.resolve({
      data,
      error: undefined,
      response: new Response(JSON.stringify(data), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      }),
    });

  return {
    GET: jest.fn((path: string) => {
      switch (path) {
        case '/api/v1/me/preferences':
          return ok({
            theme: 'graphite',
            mode: 'light',
            surface: 'flat',
            badge_mode: 'count',
            mail_conversation_grouping: options.grouping,
            mail_swipe_left: options.swipeLeft ?? 'archive',
            mail_swipe_right: options.swipeRight ?? 'toggle_read',
            mail_startup_account_id: '',
            mail_hidden_views: [],
            etag: '"pref-1"',
          });
        case '/api/v1/mail/accounts':
          return ok({ items: accounts });
        case '/api/v1/mail/folders':
          return ok({ items: folders });
        case '/api/v1/mail/views':
          return ok({ items: views });
        case '/api/v1/mail/conversations':
          return ok({
            items: conversations,
            has_more: false,
            next_cursor: null,
            total_count: conversations.length,
          });
        case '/api/v1/mail/messages':
          return ok({
            items: messages,
            has_more: false,
            next_cursor: null,
            total_count: messages.length,
          });
        case '/api/v1/mail/follow-ups/counts':
          return ok({ due_count: 1, waiting_count: 2 });
        case '/api/v1/mail/follow-ups':
          return ok({ due: [], waiting: [], due_count: 0, waiting_count: 0 });
        case '/api/v1/mail/snoozes/counts':
          return ok({ conversation_count: 0, message_count: 0 });
        case '/api/v1/mail/drafts/view':
          return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
        case '/api/v1/mail/scheduled':
          return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
        case '/api/v1/mail/outbox':
          return ok({ items: [] });
        case '/api/v1/mail/remote-image-senders':
          return ok({ items: [] });
        default:
          return ok({});
      }
    }),
    POST: jest.fn((path: string, init?: { body?: unknown }) => {
      options.onPost?.(path, init?.body);
      if (path === '/api/v1/mail/sender-photos') {
        return ok({ items: [] });
      }
      return ok({ message_ids: ['msg_live_1'], moved: [] });
    }),
    PATCH: jest.fn(() => ok({})),
    DELETE: jest.fn(() =>
      Promise.resolve({ data: undefined, error: undefined, response: new Response(null, { status: 204 }) }),
    ),
  } as unknown as OutpostApiClient;
}

describe('EmailScreen live integration (grouped vs flat, Pending Changes swipes, FTS5 hydration, 3 Surface styles)', () => {
  afterEach(() => {
    resetMailPreferences();
    jest.restoreAllMocks();
  });

  it('hydrates live grouped threads into FTS5, keeps clean ShellHeader without filter strip, and enqueues explicit message_ids + absolute read state on swipe', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({ driver, dbPath: ':memory:' });
    const durable = await openDurableDatabase({ driver, dbPath: ':memory:' });
    const stagingStore = createDurableMailStagingStore({
      durableStore: durable,
      pendingUploadsDir: '/outpost-persistent/pending-uploads',
      durableFilesDir: '/outpost-persistent',
      automaticCacheDir: '/outpost-cache',
      binaryFiles: createNodeBinaryFileStore(),
    });
    const registry = createPendingChangesRegistry();
    registerMailReplayRules(registry, {
      durableStore: durable,
      stagingStore,
      getCapabilities: () => [],
    });
    const reachability = createInstanceReachabilityTracker({ offlineDebounceMs: 0 });
    reachability.setOsNetworkConnected(false);
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.com',
      durableStore: durable,
      cacheStore: cache,
      registry,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.com',
          familyId: 'fam_1',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: () => 'tok_test',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_test',
          accessExpiresAt: '2026-12-20T00:00:00Z',
        }),
        signOut: async () => undefined,
      },
      reachability,
    });
    await queueEngine.start();

    const apiClient = createMockMailApiClient({ grouping: true });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen
                apiClient={apiClient}
                queueEngine={queueEngine}
                cacheStore={cache}
                queryClient={queryClient}
                isOffline
              />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_live_1')).toBeTruthy();
      });

      // Clean ShellHeader with no redundant filter-pill strip
      expect(screen.queryByTestId('email-filter-bar')).toBeNull();
      expect(screen.getByTestId('email-drawer-toggle')).toBeTruthy();

      // Pinned section & ThreadDraftCard rendered
      expect(screen.getByTestId('email-section-header-pinned')).toBeTruthy();
      expect(screen.getByTestId('email-thread-draft-card-thr_live_1')).toBeTruthy();

      // FTS5 index populated during live hydration
      await waitFor(async () => {
        const hits = await searchMailOffline(cache, 'Grouped');
        expect(hits.map((h) => h.messageId)).toEqual(['msg_live_1']);
      });

      // Swipe right (full swipe past proportional commit threshold starting outside 20pt left bezel) -> enqueues explicit message_ids + absolute mark_read
      await simulateRowPan('email-swipe-pan-thr_live_1', {
        beginX: 60,
        translationX: 280,
        velocityX: 120,
      });

      await waitFor(() => {
        const queued = queueEngine.getSnapshot().items;
        expect(queued.length).toBe(1);
        expect(queued[0]?.action).toBe(MAIL_PENDING_ACTIONS.MARK_READ);
        expect(queued[0]?.payload).toEqual({ messageIds: ['msg_live_1'] });
      });
    } finally {
      await view.unmount();
      queryClient.clear();
      await queueEngine.stop();
      reachability.dispose();
      await durable.close();
      await cache.close();
    }
  });

  it('honors mail_conversation_grouping=false by querying /api/v1/mail/messages (flat mode)', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const apiClient = createMockMailApiClient({ grouping: false });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-row-msg_flat_1')).toBeTruthy();
      });
      expect(screen.queryByTestId('email-row-thr_live_1')).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('renders responsive tablet 2-pane framing across all 3 Surface styles in Light and Dark modes and single Phone look on phones', async () => {
    const tabletCombos: readonly { readonly surface: SurfaceStyle; readonly mode: 'light' | 'dark' }[] = [
      { surface: 'inset', mode: 'light' },
      { surface: 'inset', mode: 'dark' },
      { surface: 'hybrid', mode: 'light' },
      { surface: 'hybrid', mode: 'dark' },
      { surface: 'flat', mode: 'light' },
      { surface: 'flat', mode: 'dark' },
    ];

    for (const combo of tabletCombos) {
      jest.spyOn(Dimensions, 'get').mockReturnValue({
        width: 1024,
        height: 768,
        scale: 2,
        fontScale: 1,
      });
      const apiClient = createMockMailApiClient({ grouping: true });
      const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider
            initialMetrics={{
              frame: { x: 0, y: 0, width: 1024, height: 768 },
              insets: { top: 0, right: 0, bottom: 0, left: 0 },
            }}
          >
            <ThemeProvider
              initialPaletteId="graphite"
              initialMode={combo.mode}
            >
              <AppShell activeRoute="email" onNavigate={jest.fn()}>
                <EmailScreen apiClient={apiClient} queryClient={queryClient} />
              </AppShell>
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_live_1')).toBeTruthy();
      });
      expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
      expect(screen.getByTestId('email-screen-detail-pane')).toBeTruthy();
      expect(screen.getByTestId('email-app-drawer-panel')).toBeTruthy();
      await view.unmount();
      queryClient.clear();
    }

    // Phone renders single-pane Phone look, honors Row density & Show sender avatars, and supports bulk bar + Mail Views picker (excluding VIP)
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 375,
      height: 667,
      scale: 2,
      fontScale: 1,
    });
    const postSpy = jest.fn();
    const phoneApi = createMockMailApiClient({ grouping: true, onPost: postSpy });
    const phoneQueryClient = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const phoneView = await render(
      <QueryClientProvider client={phoneQueryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 375, height: 667 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={phoneApi} queryClient={phoneQueryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_live_1')).toBeTruthy();
      });
      // Single-pane Phone look
      expect(screen.getByTestId('email-screen-list-pane')).toBeTruthy();
      expect(screen.queryByTestId('email-screen-detail-pane')).toBeNull();

      // Local Show sender avatars & Row density preferences apply live
      expect(screen.getByTestId('email-avatar-thr_live_1')).toBeTruthy();
      await act(async () => {
        setShowMailAvatars(false);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('email-avatar-thr_live_1')).toBeNull();
      });
      await act(async () => {
        setShowMailAvatars(true);
        setMailRowDensity('compact');
      });
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-thr_live_1')).toBeTruthy();
      });

      // Multi-select via avatar tap -> bottom-docked shared BulkActionBar -> Mail Views picker omits VIP & overflow omits Create rule…
      await fireEvent.press(screen.getByTestId('email-avatar-thr_live_1'));
      expect(screen.getByTestId('email-bulk-bar')).toBeTruthy();
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      expect(screen.queryByText(/create rule/i)).toBeNull();
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-views'));
      expect(screen.getByTestId('email-view-override-add-invites')).toBeTruthy();
      expect(screen.queryByTestId('email-view-override-add-vip')).toBeNull();
      await fireEvent.press(screen.getByTestId('email-view-override-add-invites'));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith('/api/v1/mail/views/{id}/overrides', {
          action: 'manual_add',
          message_ids: ['msg_live_1'],
        });
      });

      // Open overlay AppDrawer via ShellHeader button
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      expect(screen.getByTestId('email-app-drawer-overlay')).toBeTruthy();
    } finally {
      await phoneView.unmount();
      phoneQueryClient.clear();
    }
  });

  it('renders Contact photos and BIMI SVGs via SvgXml in EmailRow without client-side allowlist race drop', async () => {
    const svgDataUri =
      'data:image/svg+xml;utf8,' +
      encodeURIComponent(
        '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 36 36"><circle cx="18" cy="18" r="16" fill="#2563eb"/></svg>',
      );
    const contactDataUri = 'data:image/png;base64,iVBORw==';

    const contactRow = normalizeConversationSummary(
      makeConversation({
        id: 'thr_contact_avatar',
        latest_message_id: 'msg_contact_1',
        from: { name: 'Maya Lin', address: 'maya@example.com' },
        subject: 'Contact photo row',
      }),
    );
    const bimiRow = normalizeConversationSummary(
      makeConversation({
        id: 'thr_bimi_avatar',
        latest_message_id: 'msg_bimi_1',
        from: { name: 'Acme Billing', address: 'billing@acme.example' },
        subject: 'BIMI SVG row',
      }),
    );

    const view = await render(
      <ThemeProvider initialMode="light">
        <>
          <EmailRow
            item={contactRow}
            selected={false}
            checked={false}
            selectionMode={false}
            isLast={false}
            rowDensity="comfortable"
            showAvatar
            avatar={{ kind: 'contact', url: contactDataUri, contactId: 'cnt_maya' }}
            showAccountColorBar={false}
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            openSwipeSide={null}
            onOpenSwipeChange={jest.fn()}
            onPress={jest.fn()}
            onLongPress={jest.fn()}
            onToggleCheck={jest.fn()}
            onExecuteSwipeAction={jest.fn()}
          />
          <EmailRow
            item={bimiRow}
            selected={false}
            checked={false}
            selectionMode={false}
            isLast
            rowDensity="comfortable"
            showAvatar
            avatar={{ kind: 'bimi', url: svgDataUri }}
            showAccountColorBar={false}
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            openSwipeSide={null}
            onOpenSwipeChange={jest.fn()}
            onPress={jest.fn()}
            onLongPress={jest.fn()}
            onToggleCheck={jest.fn()}
            onExecuteSwipeAction={jest.fn()}
          />
        </>
      </ThemeProvider>,
    );

    try {
      const contactImg = screen.getByTestId('email-avatar-image-thr_contact_avatar');
      expect(contactImg.props.source).toEqual({ uri: contactDataUri });

      // BIMI SVG must render via SvgXml (RNSVGSvgView), never RN <Image>
      const bimiSvg = screen.getByTestId('email-avatar-image-thr_bimi_avatar');
      expect(bimiSvg.type).toBe('RNSVGSvgView');
    } finally {
      await view.unmount();
    }
  });

  it('keeps existing Mail avatars visible via keepPreviousData while a refreshed sender-photos batch is still pending', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const contactDataUri = 'data:image/png;base64,iVBORw==';
    const conv1 = makeConversation({
      id: 'thr_keep_1',
      latest_message_id: 'msg_keep_1',
      from: { name: 'Maya Lin', address: 'maya@example.com' },
      subject: 'First thread',
    });
    const conv2 = makeConversation({
      id: 'thr_keep_2',
      latest_message_id: 'msg_keep_2',
      from: { name: 'Ada Lovelace', address: 'ada@example.com' },
      subject: 'Second thread',
    });

    let resolveSecondPhotoBatch: ((val: unknown) => void) | null = null;
    let photoCalls = 0;

    const apiClient = createMockMailApiClient({ grouping: true });
    const baseGet = apiClient.GET as jest.Mock;
    apiClient.GET = jest.fn((path: string, init?: { params?: { query?: { cursor?: string } } }) => {
      if (path === '/api/v1/mail/conversations') {
        const cursor = init?.params?.query?.cursor;
        if (!cursor) {
          return Promise.resolve({
            data: { items: [conv1], has_more: true, next_cursor: 'cur_page_2', total_count: 2 },
            error: undefined,
            response: new Response(JSON.stringify({ items: [conv1] }), { status: 200 }),
          });
        }
        return Promise.resolve({
          data: { items: [conv2], has_more: false, next_cursor: null, total_count: 2 },
          error: undefined,
          response: new Response(JSON.stringify({ items: [conv2] }), { status: 200 }),
        });
      }
      return baseGet(path, init);
    }) as unknown as typeof apiClient.GET;

    const basePost = apiClient.POST as jest.Mock;
    apiClient.POST = jest.fn((path: string, init?: { body?: unknown }) => {
      if (path === '/api/v1/mail/sender-photos') {
        photoCalls += 1;
        if (photoCalls === 1) {
          const items: SenderPhoto[] = [
            {
              email: 'maya@example.com',
              contact_id: 'cnt_maya',
              photo_url: contactDataUri,
              source: 'contact',
            },
          ];
          return Promise.resolve({
            data: { items },
            error: undefined,
            response: new Response(JSON.stringify({ items }), { status: 200 }),
          });
        }
        // Hold second sender-photos batch pending while verifying existing avatar doesn't flash!
        return new Promise((resolve) => {
          resolveSecondPhotoBatch = resolve;
        });
      }
      return basePost(path, init);
    }) as unknown as typeof apiClient.POST;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-image-thr_keep_1').props.source).toEqual({
          uri: contactDataUri,
        });
      });

      // Load page 2 -> batch key changes and second sender-photos request is in flight.
      const list = screen.getByTestId('email-section-list');
      await act(async () => {
        list.props.onEndReached?.();
      });

      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_keep_2')).toBeTruthy();
        expect(photoCalls).toBeGreaterThanOrEqual(2);
      });

      // Maya's avatar MUST remain rendered (no flash back to initials) while batch 2 is pending!
      expect(screen.getByTestId('email-avatar-image-thr_keep_1').props.source).toEqual({
        uri: contactDataUri,
      });
      expect(screen.queryByTestId('email-avatar-initials-thr_keep_1')).toBeNull();

      // Settle pending promise cleanly before unmount
      await act(async () => {
        resolveSecondPhotoBatch?.({
          data: {
            items: [
              {
                email: 'maya@example.com',
                contact_id: 'cnt_maya',
                photo_url: contactDataUri,
                source: 'contact',
              },
            ],
          },
          error: undefined,
          response: new Response(JSON.stringify({ items: [] }), { status: 200 }),
        });
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('returns smoothly to All Inboxes when re-tapping the Email tab from filtered views (Snoozed, Starred, Drafts, Follow-ups, folder) with removeClippedSubviews={false} and per-view list container keys (#1103)', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const apiClient = createMockMailApiClient({ grouping: true });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        const list = screen.getByTestId('email-section-list');
        expect(list.props.removeClippedSubviews).toBe(false);
        expect(screen.getByTestId('email-list-container-chronological:folder:mfl_inbox_1')).toBeTruthy();
        expect(screen.getByTestId('email-row-thr_live_1')).toBeTruthy();
      });

      const assertAllInboxesActive = async () => {
        await waitFor(() => {
          const list = screen.getByTestId('email-section-list');
          expect(list.props.removeClippedSubviews).toBe(false);
          expect(screen.getByTestId('email-list-container-chronological:unified:all_inboxes')).toBeTruthy();
          expect(screen.getByTestId('email-row-thr_live_1')).toBeTruthy();
        });
      };

      // 1. Filtered unified views (Snoozed, Starred/Flagged) -> re-tap Email tab -> All Inboxes
      for (const [drawerTestId, expectedContainerId] of [
        ['email-drawer-unified-snoozed', 'email-list-container-chronological:unified:snoozed'],
        ['email-drawer-unified-flagged', 'email-list-container-chronological:unified:flagged'],
      ] as const) {
        await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
        await waitFor(() => {
          expect(screen.getByTestId(drawerTestId)).toBeTruthy();
        });
        await fireEvent.press(screen.getByTestId(drawerTestId));
        await waitFor(() => {
          expect(screen.getByTestId(expectedContainerId)).toBeTruthy();
          expect(screen.getByTestId('email-section-list').props.removeClippedSubviews).toBe(false);
        });

        await fireEvent.press(screen.getByTestId('nav-tab-email'));
        await assertAllInboxesActive();
      }

      // 2. Drafts (FlatList) -> re-tap Email tab -> All Inboxes (SectionList)
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-unified-drafts')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-unified-drafts'));
      await waitFor(() => {
        expect(screen.getByTestId('email-list-container-drafts:unified:drafts')).toBeTruthy();
        expect(screen.getByTestId('email-drafts-list').props.removeClippedSubviews).toBe(false);
      });
      await fireEvent.press(screen.getByTestId('nav-tab-email'));
      await assertAllInboxesActive();

      // 3. Follow-ups (specialized SectionList) -> re-tap Email tab -> All Inboxes (chronological SectionList)
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-unified-follow_ups')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-unified-follow_ups'));
      await waitFor(() => {
        expect(screen.getByTestId('email-list-container-follow_ups:follow_ups')).toBeTruthy();
        expect(screen.getByTestId('email-followups-list').props.removeClippedSubviews).toBe(false);
      });
      await fireEvent.press(screen.getByTestId('nav-tab-email'));
      await assertAllInboxesActive();

      // 4. Account folder view -> re-tap Email tab -> All Inboxes
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-account-toggle-mac_1')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-account-toggle-mac_1'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-folder-mfl_inbox_1')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-folder-mfl_inbox_1'));
      await waitFor(() => {
        expect(screen.getByTestId('email-list-container-chronological:folder:mfl_inbox_1')).toBeTruthy();
        expect(screen.getByTestId('email-section-list').props.removeClippedSubviews).toBe(false);
      });
      await fireEvent.press(screen.getByTestId('nav-tab-email'));
      await assertAllInboxesActive();

      // 5. Mail View (VIP) -> re-tap Email tab -> All Inboxes
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-view-vip')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-view-vip'));
      await waitFor(() => {
        expect(screen.getByTestId('email-list-container-chronological:mail_view:vip')).toBeTruthy();
        expect(screen.getByTestId('email-section-list').props.removeClippedSubviews).toBe(false);
      });
      await fireEvent.press(screen.getByTestId('nav-tab-email'));
      await assertAllInboxesActive();
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('backfills newly added Contact photos across all already-mounted EmailScreen rows when sender-photos query invalidates', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const conv1 = makeConversation({
      id: 'thr_live_bf_1',
      latest_message_id: 'msg_live_bf_1',
      from: { name: 'Maya Lin', address: 'maya@example.com' },
      subject: 'Thread 1 from Maya',
    });
    const conv2 = makeConversation({
      id: 'thr_live_bf_2',
      latest_message_id: 'msg_live_bf_2',
      from: { name: 'Maya Lin', address: 'maya@example.com' },
      subject: 'Thread 2 from Maya',
    });

    const apiClient = createMockMailApiClient({ grouping: true });
    const baseGet = apiClient.GET as jest.Mock;
    apiClient.GET = jest.fn((path: string, init?: unknown) => {
      if (path === '/api/v1/mail/conversations') {
        return Promise.resolve({
          data: { items: [conv1, conv2], has_more: false, next_cursor: null, total_count: 2 },
          error: undefined,
          response: new Response(JSON.stringify({ items: [conv1, conv2] }), { status: 200 }),
        });
      }
      return baseGet(path, init);
    }) as unknown as typeof apiClient.GET;

    let contactPhotoUrl: string | null = null;
    const basePost = apiClient.POST as jest.Mock;
    apiClient.POST = jest.fn((path: string, init?: unknown) => {
      if (path === '/api/v1/mail/sender-photos') {
        const items: SenderPhoto[] = contactPhotoUrl
          ? [
              {
                email: 'maya@example.com',
                contact_id: 'cnt_maya',
                photo_url: contactPhotoUrl,
                source: 'contact',
              },
            ]
          : [];
        return Promise.resolve({
          data: { items },
          error: undefined,
          response: new Response(JSON.stringify({ items }), { status: 200 }),
        });
      }
      return basePost(path, init);
    }) as unknown as typeof apiClient.POST;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-initials-thr_live_bf_1').props.children).toBe('ML');
        expect(screen.getByTestId('email-avatar-initials-thr_live_bf_2').props.children).toBe('ML');
      });

      // User adds a photo to Maya's Contact -> ContactEditorSheet invalidates sender-photos.
      contactPhotoUrl = 'data:image/png;base64,iVBORw==';
      await act(async () => {
        await invalidateMailSenderPhotos(queryClient);
      });

      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-image-thr_live_bf_1').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
        expect(screen.getByTestId('email-avatar-image-thr_live_bf_2').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
      });
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('forwards instanceUrl and Bearer auth from EmailListPane -> EmailRow under app_too_old and degraded compatibility states', async () => {
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const compatStates: readonly { readonly label: string; readonly state: AuthSessionState; readonly token: string }[] = [
      {
        label: 'app_too_old',
        state: {
          status: 'app_too_old',
          instanceUrl: 'https://outpost.example.com',
          minMobileProtocolRevision: 9,
        },
        token: 'tok-app-too-old',
      },
      {
        label: 'warn_app_update_soon',
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.com',
          familyId: 'fam_1',
          protocolStatus: 'warn_app_update_soon',
          capabilities: [],
        },
        token: 'tok-warn-app',
      },
      {
        label: 'warn_server_update_soon',
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.com',
          familyId: 'fam_1',
          protocolStatus: 'warn_server_update_soon',
          capabilities: [],
        },
        token: 'tok-warn-server',
      },
    ];

    const item = normalizeConversationSummary(
      makeConversation({
        id: 'thr_compat_photo',
        latest_message_id: 'msg_compat_1',
        from: { name: 'Maya Lin', address: 'maya@example.com' },
        participants: [{ name: 'Maya Lin', address: 'maya@example.com' }],
      }),
    );

    const photos: SenderPhotoRecord = {
      [senderPhotoEmailKey('maya@example.com')]: {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    };

    for (const scenario of compatStates) {
      clearAuthorizedImageCache();
      const fetchCalls: { readonly url: string; readonly auth: string | null }[] = [];
      const fakeFetch = jest.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const headers = new Headers(
          typeof input !== 'string' && !(input instanceof URL) ? input.headers : init?.headers,
        );
        fetchCalls.push({
          url: typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url,
          auth: headers.get('authorization'),
        });
        return new Response(pngBytes, {
          status: 200,
          headers: { 'Content-Type': 'image/png' },
        });
      }) as unknown as typeof fetch;

      const view = await render(
        <RootProviders
          authSession={{
            state: scenario.state,
            getAccessToken: () => scenario.token,
            refreshSession: async () => ({ status: 'transient_error', error: new Error('unused') }),
            signOut: async () => undefined,
          }}
        >
          <EmailListPane
            selection={{ kind: 'unified', id: 'all_inboxes' }}
            items={[item]}
            accounts={[]}
            folders={[]}
            views={[]}
            senderPhotos={photos}
            instanceUrl="https://outpost.example.com"
            fetchImpl={fakeFetch}
            selectedItemId={null}
            selectedIds={new Set()}
            rowDensity="comfortable"
            showAvatars
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            isOffline={false}
            isLoading={false}
            hasMore={false}
            onSelectItem={jest.fn()}
            onToggleCheck={jest.fn()}
            onLongPressItem={jest.fn()}
            onClearSelection={jest.fn()}
            onSelectAll={jest.fn()}
            onExecuteSwipeAction={jest.fn()}
            onBulkAction={jest.fn()}
          />
        </RootProviders>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByTestId('email-avatar-image-thr_compat_photo').props.source).toEqual({
            uri: 'data:image/png;base64,iVBORw==',
          });
        });
        expect(fetchCalls).toEqual([
          {
            url: 'https://outpost.example.com/api/v1/contacts/cnt_maya/photo?v=1',
            auth: `Bearer ${scenario.token}`,
          },
        ]);
      } finally {
        await view.unmount();
      }
    }
  });

  it('resolves the external correspondent for grouped conversation rows when the User sent the latest message', async () => {
    const ownAddresses = buildOwnMailAddressSet(
      [{ email: 'andrew@outpost.example' }],
      ['alias@outpost.example'],
    );

    // 1. User sent the latest message in a 2-person thread -> pick Maya, omit User's sent messageId.
    const repliedTwoParty = normalizeConversationSummary(
      makeConversation({
        id: 'thr_replied_maya',
        latest_message_id: 'msg_user_reply_1',
        from: { name: 'Andrew', address: 'andrew@outpost.example' },
        participants: [
          { name: 'Maya Lin', address: 'maya@example.com' },
          { name: 'Andrew', address: 'andrew@outpost.example' },
        ],
      }),
    );
    expect(resolveEmailRowCorrespondent(repliedTwoParty, ownAddresses)).toEqual({
      name: 'Maya Lin',
      address: 'maya@example.com',
    });

    // 2. Multi-party thread where User sent the latest -> pick the newest external correspondent (Bob).
    const repliedMultiParty = normalizeConversationSummary(
      makeConversation({
        id: 'thr_replied_multi',
        latest_message_id: 'msg_user_reply_2',
        from: { name: 'Andrew', address: 'ANDREW@outpost.example' },
        participants: [
          { name: 'Maya Lin', address: 'maya@example.com' },
          { name: 'Bob Ross', address: 'bob@studio.example' },
          { name: 'Andrew', address: 'andrew@outpost.example' },
        ],
      }),
    );
    expect(resolveEmailRowCorrespondent(repliedMultiParty, ownAddresses)).toEqual({
      name: 'Bob Ross',
      address: 'bob@studio.example',
    });

    // 3. Self-only thread -> falls back gracefully to User's own address.
    const selfOnly = normalizeConversationSummary(
      makeConversation({
        id: 'thr_self_only',
        latest_message_id: 'msg_self_1',
        from: { name: 'Andrew', address: 'andrew@outpost.example' },
        participants: [{ name: 'Andrew', address: 'andrew@outpost.example' }],
      }),
    );
    expect(resolveEmailRowCorrespondent(selfOnly, ownAddresses)).toEqual({
      name: 'Andrew',
      address: 'andrew@outpost.example',
    });

    // 4. Flat mode keeps item.from as-is.
    const flatUserMsg = normalizeMessageSummary(
      makeMessage({
        id: 'msg_flat_user',
        from: { name: 'Andrew', address: 'andrew@outpost.example' },
      }),
    );
    expect(resolveEmailRowCorrespondent(flatUserMsg, ownAddresses)).toEqual({
      name: 'Andrew',
      address: 'andrew@outpost.example',
    });

    // 5. Batch photo lookup targets external correspondent email without attaching User's sent latestMessageId.
    const targets = buildSenderPhotoTargetsForMailItems([repliedTwoParty], ownAddresses);
    expect(targets).toEqual([{ email: 'maya@example.com', messageId: undefined }]);

    // 6. EmailListPane renders Maya's Contact photo (and Maya's initials when no photo) on a grouped row where User sent latest.
    const accounts: components['schemas']['MailAccountResource'][] = [
      {
        id: 'mac_1',
        name: 'Work',
        email: 'andrew@outpost.example',
        color: '#2563EB',
        provider: 'generic',
        protocol: 'imap',
        auth_kind: 'password',
        imap_host: 'imap.outpost.example',
        imap_port: 993,
        imap_security: 'tls',
        imap_username: 'andrew@outpost.example',
        has_smtp: true,
        has_pinned_cert: false,
        include_in_all_inboxes: true,
        plain_text_default: false,
        saves_sent_mail: true,
        search_all_mail: false,
        local_copy_window: '90d',
        smtp_max_message_bytes: 25_000_000,
        state: 'ready',
        created_at: '2026-01-01T00:00:00Z',
        updated_at: '2026-01-01T00:00:00Z',
        etag: 'e1',
      },
    ];
    const mayaPhoto = 'data:image/png;base64,iVBORw==';
    const view = await render(
      <ThemeProvider initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'all_inboxes' }}
          items={[repliedTwoParty, repliedMultiParty]}
          accounts={accounts}
          folders={[]}
          views={[]}
          senderPhotos={{
            [senderPhotoEmailKey('maya@example.com')]: {
              email: 'maya@example.com',
              contact_id: 'cnt_maya',
              photo_url: mayaPhoto,
              source: 'contact',
            },
          }}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
        />
      </ThemeProvider>,
    );

    try {
      // Maya's row gets Maya's Contact photo (not Andrew's initials).
      expect(screen.getByTestId('email-avatar-image-thr_replied_maya').props.source).toEqual({
        uri: mayaPhoto,
      });
      // Bob's row (no photo yet) gets Bob's initials "BR" (not Andrew's "A").
      expect(screen.getByTestId('email-avatar-initials-thr_replied_multi').props.children).toBe('BR');
    } finally {
      await view.unmount();
    }
  });
});

describe('Mail #1221: Bottom BulkActionBar single parity, removing-swipe collapse, and offline cancel-by-ID Undo', () => {
  beforeEach(() => {
    resetToastStore();
    resetComposerBus();
  });

  afterEach(() => {
    resetToastStore();
    resetComposerBus();
  });

  it('docks EmailBulkBar at the bottom of EmailListPane and wires single-select Reply, VIP, Print, Add to Tasks, and Add to Calendar in EmailScreen', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const composerRequests: ComposerLaunchRequest[] = [];
    const unsubscribeComposer = subscribeComposerRequests((req) => composerRequests.push(req));
    const onPrint = jest.fn(async () => undefined);
    const postSpy = jest.fn();

    const conv1 = makeConversation({
      id: 'thr_parity_1',
      latest_message_id: 'msg_parity_1',
      account_id: 'mac_1',
      subject: 'Roadmap Q4',
      from: { name: 'Maya Lin', address: 'maya@example.com' },
      is_read: false,
      sort_at: '2026-12-19T16:00:00Z',
    });

    const ok = <T,>(data: T) =>
      Promise.resolve({
        data,
        error: undefined,
        response: new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      });

    const apiClient = {
      GET: jest.fn((path: string) => {
        if (path === '/api/v1/me/preferences') {
          return ok({ mail_conversation_grouping: true });
        }
        if (path === '/api/v1/mail/accounts') {
          return ok({
            items: [
              {
                id: 'mac_1',
                name: 'Work',
                email: 'andrew@outpost.example',
                state: 'ready',
                color: '#2563EB',
                include_in_all_inboxes: true,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/folders') {
          return ok({
            items: [
              {
                id: 'mfl_inbox',
                account_id: 'mac_1',
                display_name: 'INBOX',
                imap_name: 'INBOX',
                role: 'inbox',
                selectable: true,
                total_count: 1,
                unread_count: 1,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/conversations') {
          return ok({ items: [conv1], has_more: false, next_cursor: null, total_count: 1 });
        }
        if (path === '/api/v1/mail/vips') {
          return ok({ items: [], resolved_emails: [] });
        }
        if (path === '/api/v1/calendar/calendars') {
          return ok({
            items: [{ id: 'cal_1', name: 'Work', color: '#2563EB', read_only: false, is_primary: true }],
          });
        }
        if (path === '/api/v1/mail/messages/{id}/html') {
          return ok({
            id: 'msg_parity_1',
            html: '<p><strong>Formatted Q4</strong> milestones</p>',
            content_security_policy: "default-src 'none'",
            remote_content_blocked: true,
            blocked_remote_count: 0,
            inline_images: [],
            remote_images_loaded: false,
            remote_image_count: 0,
            sender_address: 'maya@example.com',
            sender_always_loads: false,
          });
        }
        if (path === '/api/v1/mail/messages/{id}') {
          return ok({
            id: 'msg_parity_1',
            subject: 'Roadmap Q4',
            from: { name: 'Maya Lin', address: 'maya@example.com' },
            received_at: '2026-12-19T16:00:00Z',
            text_body: 'Let us review Q4 milestones.',
          });
        }
        return ok({
          items: [],
          due_count: 0,
          waiting_count: 0,
          conversation_count: 0,
          message_count: 0,
          total_count: 0,
        });
      }),
      POST: jest.fn((path: string, init?: { body?: unknown }) => {
        postSpy(path, init?.body);
        if (path === '/api/v1/mail/sender-photos') {
          return ok({ items: [] });
        }
        return ok({ id: 'vip_1', email_address: 'maya@example.com' });
      }),
      DELETE: jest.fn(() =>
        Promise.resolve({
          data: undefined,
          error: undefined,
          response: new Response(null, { status: 204 }),
        }),
      ),
    } as unknown as OutpostApiClient;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 44, right: 0, bottom: 34, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={qc} onPrint={onPrint} />
            </AppShell>
            <ToastHost reduceMotion />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-thr_parity_1')).toBeTruthy();
      });

      // Select single message -> EmailBulkBar renders AFTER the list body (bottom-docked)
      await fireEvent.press(screen.getByTestId('email-avatar-thr_parity_1'));
      const pane = screen.getByTestId('email-list-pane');
      const directChildTestIds = React.Children.toArray(pane.props.children)
        .filter((child): child is React.ReactElement<{ testID?: string }> => React.isValidElement(child))
        .map((child) => child.props.testID);
      const listIdx = directChildTestIds.findIndex((id) => id?.startsWith('email-list-container-'));
      expect(listIdx).toBeGreaterThanOrEqual(0);
      expect(screen.getByTestId('email-bulk-bar')).toBeTruthy();
      // List container must come first (index 0) and bulk bar must come after it at the bottom.
      expect(listIdx).toBe(0);

      // Single-select Reply opens composer with Re: Roadmap Q4
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-reply'));
      expect(composerRequests).toHaveLength(1);
      expect(composerRequests[0]!.seed).toEqual(
        expect.objectContaining({
          mode: 'reply',
          subject: 'Re: Roadmap Q4',
          to: [{ email: 'maya@example.com', name: 'Maya Lin' }],
        }),
      );

      // Re-select and trigger Mark as VIP -> POST /api/v1/mail/vips + global ToastHost notice
      await fireEvent.press(screen.getByTestId('email-avatar-thr_parity_1'));
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-vip'));
      await waitFor(() => {
        expect(postSpy).toHaveBeenCalledWith('/api/v1/mail/vips', {
          email_address: 'maya@example.com',
        });
      });

      // Re-select and trigger Print -> uses prepared HTML body and passes to onPrint
      await fireEvent.press(screen.getByTestId('email-avatar-thr_parity_1'));
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-print'));
      await waitFor(() => {
        expect(onPrint).toHaveBeenCalledWith(expect.stringContaining('Roadmap Q4'));
      });
      expect(onPrint).toHaveBeenCalledWith(
        expect.stringContaining('<strong>Formatted Q4</strong> milestones'),
      );

      // Re-select and trigger Add to Calendar -> opens unified CalendarCreateEventSheet
      await fireEvent.press(screen.getByTestId('email-avatar-thr_parity_1'));
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-add-to-calendar'));
      await waitFor(() => {
        expect(screen.getByTestId('calendar-create-sheet')).toBeTruthy();
        expect(screen.getByTestId('calendar-quick-create-title').props.value).toBe('Roadmap Q4');
      });
    } finally {
      unsubscribeComposer();
      await view.unmount();
      qc.clear();
    }
  });

  it('supports offline Trash cancel-by-ID Undo before dispatch AND live reconnected server restore when already flushed', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const driver = createNodeSqliteDriver();
    const { store: cache } = await openCacheDatabase({ driver, dbPath: ':memory:' });
    const durable = await openDurableDatabase({ driver, dbPath: ':memory:' });
    const reachability = createInstanceReachabilityTracker({ offlineDebounceMs: 0 });
    reachability.setOsNetworkConnected(false);

    const actionCalls: { action: string; message_ids: string[] }[] = [];
    const ok = <T,>(data: T) =>
      Promise.resolve({
        data,
        error: undefined,
        response: new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      });

    const apiClient = {
      GET: jest.fn((path: string) => {
        if (path === '/api/v1/me/preferences') {
          return ok({ mail_conversation_grouping: true });
        }
        if (path === '/api/v1/mail/accounts') {
          return ok({
            items: [
              {
                id: 'mac_1',
                name: 'Work',
                email: 'andrew@outpost.example',
                state: 'ready',
                include_in_all_inboxes: true,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/folders') {
          return ok({
            items: [
              {
                id: 'mfl_inbox',
                account_id: 'mac_1',
                display_name: 'INBOX',
                imap_name: 'INBOX',
                role: 'inbox',
                selectable: true,
                total_count: 2,
                unread_count: 2,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/conversations') {
          return ok({
            items: [
              makeConversation({
                id: 'thr_off_1',
                latest_message_id: 'msg_off_1',
                account_id: 'mac_1',
                subject: 'Offline Cancel Me',
                sort_at: '2026-12-19T16:00:00Z',
              }),
              makeConversation({
                id: 'thr_off_2',
                latest_message_id: 'msg_off_2',
                account_id: 'mac_1',
                subject: 'Reconnect Restore Me',
                sort_at: '2026-12-19T15:00:00Z',
              }),
            ],
            has_more: false,
            next_cursor: null,
            total_count: 2,
          });
        }
        return ok({
          items: [],
          resolved_emails: [],
          due_count: 0,
          waiting_count: 0,
          conversation_count: 0,
          message_count: 0,
          total_count: 0,
        });
      }),
      POST: jest.fn((path: string, init?: { body?: { action?: string; message_ids?: string[] } }) => {
        if (path === '/api/v1/mail/sender-photos') {
          return ok({ items: [] });
        }
        if (path === '/api/v1/mail/messages/actions' && init?.body?.action) {
          actionCalls.push({
            action: init.body.action,
            message_ids: init.body.message_ids ?? [],
          });
        }
        return ok({ message_ids: init?.body?.message_ids ?? [] });
      }),
    } as unknown as OutpostApiClient;

    let networkOnline = false;
    const replayFetch: typeof fetch = jest.fn(async (input, init) => {
      if (!networkOnline) {
        throw new TypeError('Network request failed');
      }
      const url = typeof input === 'string' ? input : input.toString();
      if (url.endsWith('/api/v1/mail/messages/actions') && init?.body) {
        const parsed = JSON.parse(String(init.body)) as {
          action?: string;
          message_ids?: string[];
        };
        if (parsed.action) {
          actionCalls.push({
            action: parsed.action,
            message_ids: parsed.message_ids ?? [],
          });
        }
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      });
    });

    const registry = createPendingChangesRegistry();
    const stagingStore = createDurableMailStagingStore({
      durableStore: durable,
      pendingUploadsDir: '/outpost-persistent/pending-uploads',
      durableFilesDir: '/outpost-persistent',
      automaticCacheDir: '/outpost-cache',
      binaryFiles: createNodeBinaryFileStore(),
    });
    registerMailReplayRules(registry, {
      durableStore: durable,
      stagingStore,
      getCapabilities: () => [],
    });
    const queueEngine = createPendingChangesEngine({
      instanceUrl: 'https://outpost.example.com',
      durableStore: durable,
      cacheStore: cache,
      registry,
      fetchImpl: replayFetch,
      authSession: {
        state: {
          status: 'signed_in',
          instanceUrl: 'https://outpost.example.com',
          familyId: 'fam_1',
          userId: 'usr_1',
          protocolStatus: 'compatible',
          capabilities: [],
        },
        getAccessToken: () => 'tok_test',
        refreshSession: async () => ({
          status: 'ok',
          accessToken: 'tok_test',
          accessExpiresAt: '2026-12-20T00:00:00Z',
        }),
        signOut: async () => undefined,
      },
      reachability,
    });
    await queueEngine.start();

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const renderScreen = (offline: boolean) => (
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <EmailScreen
              apiClient={apiClient}
              queueEngine={queueEngine}
              queryClient={qc}
              isOffline={offline}
            />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>
    );

    const view = await render(renderScreen(true));

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_off_1')).toBeTruthy();
        expect(screen.getByTestId('email-row-thr_off_2')).toBeTruthy();
      });

      // Case A: Trash while offline -> shows `Moved "Offline Cancel Me" to Trash · Offline` + Undo cancels queued mutation by ID
      await fireEvent.press(screen.getByTestId('email-avatar-thr_off_1'));
      await fireEvent.press(screen.getByTestId('email-bulk-primary-trash'));

      await waitFor(() => {
        expect(screen.queryByTestId('email-row-thr_off_1')).toBeNull();
        expect(screen.getByTestId('toast-message').props.accessibilityLabel).toBe(
          'Moved "Offline Cancel Me" to Trash · Offline',
        );
      });
      expect(screen.queryByTestId('email-action-toast')).toBeNull();
      expect(queueEngine.getSnapshot().items).toHaveLength(1);

      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_off_1')).toBeTruthy();
        expect(queueEngine.getSnapshot().items).toHaveLength(0);
      });
      // Zero server calls needed when cancelled pre-dispatch
      expect(actionCalls).toHaveLength(0);

      // Case B: Trash while offline, then reconnect & flush so mutation already completed before Undo is tapped
      await fireEvent.press(screen.getByTestId('email-avatar-thr_off_2'));
      await fireEvent.press(screen.getByTestId('email-bulk-primary-trash'));

      await waitFor(() => {
        expect(screen.queryByTestId('email-row-thr_off_2')).toBeNull();
        expect(screen.getByTestId('toast-message').props.accessibilityLabel).toBe(
          'Moved "Reconnect Restore Me" to Trash · Offline',
        );
      });

      // App comes back online & drains the queued trash mutation
      networkOnline = true;
      reachability.setOsNetworkConnected(true);
      reachability.recordSuccess();
      await view.rerender(renderScreen(false));
      await act(async () => {
        await queueEngine.flush({ ignoreBackoff: true });
      });
      await waitFor(() => {
        expect(actionCalls).toContainEqual({
          action: 'trash',
          message_ids: ['msg_off_2'],
        });
      });

      // Tapping Undo now must read the LIVE online state and issue server `move_to_inbox` restore!
      await fireEvent.press(screen.getByTestId('toast-action'));
      await waitFor(() => {
        expect(actionCalls).toContainEqual({
          action: 'move_to_inbox',
          message_ids: ['msg_off_2'],
        });
        expect(screen.getByTestId('email-row-thr_off_2')).toBeTruthy();
      });
    } finally {
      await view.unmount();
      queueEngine.stop();
      await durable.close();
      await cache.close();
      qc.clear();
    }
  });

  it('collapses removing swipes in Inbox to height 0 on success, restores on false return or resetKey bump, and keeps Archive in-place in All Mail', async () => {
    const item = normalizeConversationSummary(
      makeConversation({
        id: 'thr_collapse_1',
        latest_message_id: 'msg_collapse_1',
        subject: 'Collapsible thread',
      }),
    );

    // 1. Inbox Archive -> removing swipe collapses height to 0 on success, and resetKey bump restores it
    const onSuccessArchive = jest.fn(async () => true);
    const renderInboxRow = (
      resetKey: string,
      handler: (i: EmailListItem, a: ResolvedSwipeAction) => Promise<boolean>,
    ) => (
      <ThemeProvider initialMode="light">
        <EmailRow
          item={item}
          selected={false}
          checked={false}
          selectionMode={false}
          isLast={false}
          rowDensity="comfortable"
          showAvatar
          avatar={{ kind: 'initials', initials: 'ML', backgroundColor: '#2563EB', textColor: '#FFF' }}
          showAccountColorBar={false}
          selection={{ kind: 'unified', id: 'all_inboxes' }}
          folderRole="inbox"
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          openSwipeSide="left"
          resetKey={resetKey}
          onOpenSwipeChange={jest.fn()}
          onPress={jest.fn()}
          onLongPress={jest.fn()}
          onToggleCheck={jest.fn()}
          onExecuteSwipeAction={handler}
        />
      </ThemeProvider>
    );

    const view = await render(renderInboxRow('thr_collapse_1:0', onSuccessArchive));
    try {
      await fireEvent(screen.getByTestId('email-swipe-container-thr_collapse_1'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });

      // Trigger removing Archive swipe in Inbox -> collapses row height to 0
      await fireEvent.press(screen.getByTestId('email-swipe-action-thr_collapse_1-archive'));
      await waitFor(() => {
        expect(onSuccessArchive).toHaveBeenCalledWith(
          item,
          expect.objectContaining({ actionKind: 'archive' }),
        );
      });
      expect(
        StyleSheet.flatten(screen.getByTestId('email-swipe-container-thr_collapse_1').props.style)
          .height,
      ).toBe(0);

      // Bumping resetKey (e.g. after Undo) uncollapses the row back to concrete cleared height
      const onFailArchive = jest.fn(async () => false);
      await view.rerender(renderInboxRow('thr_collapse_1:1', onFailArchive));
      expect(
        StyleSheet.flatten(screen.getByTestId('email-swipe-container-thr_collapse_1').props.style)
          .height,
      ).toBeNull();

      // Returning `false` on failure restores the row instead of leaving height at 0
      await fireEvent.press(screen.getByTestId('email-swipe-action-thr_collapse_1-archive'));
      await waitFor(() => {
        expect(onFailArchive).toHaveBeenCalledTimes(1);
      });
      await waitFor(() => {
        expect(
          StyleSheet.flatten(screen.getByTestId('email-swipe-container-thr_collapse_1').props.style)
            .height,
        ).toBeNull();
      });

      // 2. All Mail Archive -> stays in-place (never collapses row height to 0)
      const onAllMailArchive = jest.fn(async () => true);
      await view.rerender(
        <ThemeProvider initialMode="light">
          <EmailRow
            item={item}
            selected={false}
            checked={false}
            selectionMode={false}
            isLast={false}
            rowDensity="comfortable"
            showAvatar
            avatar={{ kind: 'initials', initials: 'ML', backgroundColor: '#2563EB', textColor: '#FFF' }}
            showAccountColorBar={false}
            selection={{ kind: 'unified', id: 'all_mail' }}
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            openSwipeSide="left"
            resetKey="thr_collapse_1:2"
            onOpenSwipeChange={jest.fn()}
            onPress={jest.fn()}
            onLongPress={jest.fn()}
            onToggleCheck={jest.fn()}
            onExecuteSwipeAction={onAllMailArchive}
          />
        </ThemeProvider>,
      );
      await fireEvent(screen.getByTestId('email-swipe-container-thr_collapse_1'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });
      await fireEvent.press(screen.getByTestId('email-swipe-action-thr_collapse_1-archive'));
      await waitFor(() => {
        expect(onAllMailArchive).toHaveBeenCalledTimes(1);
      });
      expect(
        StyleSheet.flatten(screen.getByTestId('email-swipe-container-thr_collapse_1').props.style)
          .height,
      ).toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('surfaces an error toast instead of false success when Mail VIP toggle returns non-OK', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({ width: 390, height: 844, scale: 3, fontScale: 1 });
    const ok = <T,>(data: T) =>
      Promise.resolve({
        data,
        error: undefined,
        response: new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      });
    const conv = makeConversation({
      id: 'thr_vip_err',
      latest_message_id: 'msg_vip_err',
      account_id: 'mac_1',
      subject: 'VIP Failure Test',
      from: { name: 'Maya Lin', address: 'maya@example.com' },
      sort_at: '2026-12-19T16:00:00Z',
    });
    const apiClient = {
      GET: jest.fn((path: string) => {
        if (path === '/api/v1/me/preferences') return ok({ mail_conversation_grouping: true });
        if (path === '/api/v1/mail/accounts') {
          return ok({
            items: [
              {
                id: 'mac_1',
                name: 'Work',
                email: 'andrew@outpost.example',
                state: 'ready',
                include_in_all_inboxes: true,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/folders') {
          return ok({
            items: [
              {
                id: 'mfl_inbox',
                account_id: 'mac_1',
                display_name: 'INBOX',
                imap_name: 'INBOX',
                role: 'inbox',
                selectable: true,
                total_count: 1,
                unread_count: 1,
              },
            ],
          });
        }
        if (path === '/api/v1/mail/conversations') {
          return ok({ items: [conv], has_more: false, next_cursor: null, total_count: 1 });
        }
        return ok({ items: [], resolved_emails: [], due_count: 0, waiting_count: 0, conversation_count: 0, message_count: 0, total_count: 0 });
      }),
      POST: jest.fn((path: string) => {
        if (path === '/api/v1/mail/sender-photos') return ok({ items: [] });
        return Promise.resolve({
          data: undefined,
          error: { title: 'Server error' },
          response: new Response(JSON.stringify({ title: 'Server error' }), { status: 500 }),
        });
      }),
    } as unknown as OutpostApiClient;

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    const view = await render(
      <QueryClientProvider client={qc}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <EmailScreen apiClient={apiClient} queryClient={qc} />
            <ToastHost reduceMotion />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-avatar-thr_vip_err')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-avatar-thr_vip_err'));
      await fireEvent.press(screen.getByTestId('email-bulk-bar-overflow-trigger'));
      await fireEvent.press(screen.getByTestId('email-bulk-overflow-vip'));

      await waitFor(() => {
        expect(screen.getByTestId('toast-message').props.children).toBe(
          'Could not update Mail VIP.',
        );
      });
      expect(screen.queryByText('Marked as Mail VIP.')).toBeNull();
    } finally {
      await view.unmount();
      qc.clear();
    }
  });
});

describe('Android Fabric view-tree stability in EmailListPane & EmailScreen (#1309)', () => {
  it('creates a distinct keyed RefreshControl per remounted list branch and omits empty ListHeaderComponent until a banner is active', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const apiClient = createMockMailApiClient({ grouping: true });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen apiClient={apiClient} queryClient={queryClient} />
            </AppShell>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-section-list')).toBeTruthy();
        expect(
          screen.getByTestId('email-list-container-chronological:folder:mfl_inbox_1'),
        ).toBeTruthy();
      });

      const inboxList = screen.getByTestId('email-section-list');
      // No empty <View /> ListHeaderComponent when neither Waiting-to-send nor reconnect banner is shown
      expect(inboxList.props.ListHeaderComponent).toBeUndefined();
      // SectionList must provide a CellRendererComponent to protect section cells from view flattening
      expect(inboxList.props.CellRendererComponent).toBeDefined();
      // Container wrapper disables view flattening
      expect(
        screen.getByTestId('email-list-container-chronological:folder:mfl_inbox_1').props
          .collapsable,
      ).toBe(false);

      const inboxRefreshControl = inboxList.props.refreshControl as React.ReactElement;
      expect(inboxRefreshControl).toBeTruthy();
      expect(inboxRefreshControl.key).toContain('chronological:folder:mfl_inbox_1');

      // Switch to Drafts (FlatList branch) -> distinct RefreshControl instance & key
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-unified-drafts')).toBeTruthy();
      });
      await fireEvent.press(screen.getByTestId('email-drawer-unified-drafts'));
      await waitFor(() => {
        expect(screen.getByTestId('email-drafts-list')).toBeTruthy();
      });

      const draftsList = screen.getByTestId('email-drafts-list');
      const draftsRefreshControl = draftsList.props.refreshControl as React.ReactElement;
      expect(draftsRefreshControl).toBeTruthy();
      expect(draftsRefreshControl).not.toBe(inboxRefreshControl);
      expect(draftsRefreshControl.key).not.toBe(inboxRefreshControl.key);
      expect(draftsList.props.ListHeaderComponent).toBeUndefined();

      // Switch to All Inboxes (SectionList branch) -> distinct RefreshControl instance & key again
      await fireEvent.press(screen.getByTestId('nav-tab-email'));
      await waitFor(() => {
        expect(
          screen.getByTestId('email-list-container-chronological:unified:all_inboxes'),
        ).toBeTruthy();
      });

      const allInboxesRefreshControl = screen.getByTestId('email-section-list').props
        .refreshControl as React.ReactElement;
      expect(allInboxesRefreshControl).toBeTruthy();
      expect(allInboxesRefreshControl).not.toBe(inboxRefreshControl);
      expect(allInboxesRefreshControl).not.toBe(draftsRefreshControl);
      expect(allInboxesRefreshControl.key).toContain('chronological:unified:all_inboxes');
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('keeps ListHeaderComponent collapsable={false} when a banner is active and drops it cleanly when banners clear', async () => {
    const item = normalizeConversationSummary(
      makeConversation({ id: 'thr_hdr_1', latest_message_id: 'msg_hdr_1' }),
    );
    const baseProps = {
      selection: { kind: 'unified', id: 'all_inboxes' } as const,
      items: [item],
      accounts: [],
      folders: [],
      views: [],
      selectedItemId: null,
      selectedIds: new Set<string>(),
      rowDensity: 'comfortable' as const,
      showAvatars: true,
      swipeLeftConfig: 'archive' as const,
      swipeRightConfig: 'toggle_read' as const,
      isOffline: false,
      isLoading: false,
      hasMore: false,
      onSelectItem: jest.fn(),
      onToggleCheck: jest.fn(),
      onLongPressItem: jest.fn(),
      onClearSelection: jest.fn(),
      onSelectAll: jest.fn(),
      onExecuteSwipeAction: jest.fn(),
      onBulkAction: jest.fn(),
      now: new Date('2026-12-19T18:00:00Z'),
    };

    const view = await render(
      <ThemeProvider initialMode="light">
        <EmailListPane {...baseProps} waitingToSendItems={[]} />
      </ThemeProvider>,
    );

    try {
      expect(screen.getByTestId('email-section-list').props.ListHeaderComponent).toBeUndefined();

      await view.rerender(
        <ThemeProvider initialMode="light">
          <EmailListPane
            {...baseProps}
            waitingToSendItems={[
              {
                recordId: 'pc_1',
                itemKey: 'mail:send:pc_1',
                action: MAIL_PENDING_ACTIONS.DRAFT_SEND,
                subject: 'Queued note',
                recipientsLabel: 'alex@example.com',
                createdAt: '2026-12-19T17:50:00Z',
                isExpired24h: false,
                requiresForegroundCalendarConfirm: false,
                status: 'pending',
                lastError: null,
                lastErrorCode: null,
                localDraftId: null,
                serverDraftId: null,
                deliverAt: null,
              },
            ]}
          />
        </ThemeProvider>,
      );

      const headerEl = screen.getByTestId('email-section-list').props
        .ListHeaderComponent as React.ReactElement<{ collapsable?: boolean }>;
      expect(headerEl).toBeTruthy();
      expect(headerEl.props.collapsable).toBe(false);
      expect(screen.getByTestId('email-waiting-to-send-banner')).toBeTruthy();

      // Clearing banners drops ListHeaderComponent back to undefined (never empty View)
      await view.rerender(
        <ThemeProvider initialMode="light">
          <EmailListPane {...baseProps} waitingToSendItems={[]} />
        </ThemeProvider>,
      );
      expect(screen.getByTestId('email-section-list').props.ListHeaderComponent).toBeUndefined();
    } finally {
      await view.unmount();
    }
  });

  it('prevents SectionList section-collapse corruption when the last row of a section is optimistically removed and restored via Undo', async () => {
    const now = new Date('2026-12-19T18:00:00Z');
    const todayItem = normalizeConversationSummary(
      makeConversation({
        id: 'thr_sec_today',
        latest_message_id: 'msg_sec_today',
        subject: 'Only Today Email',
        sort_at: '2026-12-19T15:00:00Z',
      }),
    );
    const yesterdayItem = normalizeConversationSummary(
      makeConversation({
        id: 'thr_sec_yest',
        latest_message_id: 'msg_sec_yest',
        subject: 'Yesterday Email',
        sort_at: '2026-12-18T15:00:00Z',
      }),
    );

    const onSelectItem = jest.fn();
    function SectionRemovalHarness({ items }: { readonly items: readonly EmailListItem[] }) {
      return (
        <ThemeProvider initialMode="light">
          <EmailListPane
            selection={{ kind: 'unified', id: 'all_inboxes' }}
            items={items}
            accounts={[]}
            folders={[]}
            views={[]}
            selectedItemId={null}
            selectedIds={new Set()}
            rowDensity="comfortable"
            showAvatars
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            isOffline={false}
            isLoading={false}
            hasMore={false}
            onSelectItem={onSelectItem}
            onToggleCheck={jest.fn()}
            onLongPressItem={jest.fn()}
            onClearSelection={jest.fn()}
            onSelectAll={jest.fn()}
            onExecuteSwipeAction={jest.fn()}
            onBulkAction={jest.fn()}
            now={now}
            timeZone="UTC"
          />
        </ThemeProvider>
      );
    }

    const view = await render(<SectionRemovalHarness items={[todayItem, yesterdayItem]} />);

    try {
      // Collapse Today section
      expect(screen.getByTestId('email-section-header-today').props.collapsable).toBe(false);
      await fireEvent.press(screen.getByTestId('email-section-header-today'));
      expect(screen.queryByTestId('email-row-thr_sec_today')).toBeNull();
      expect(screen.getByTestId('email-row-thr_sec_yest')).toBeTruthy();

      // Optimistically remove the last item in Today -> Today section vanishes, Yesterday stays interactive
      await view.rerender(<SectionRemovalHarness items={[yesterdayItem]} />);
      expect(screen.queryByTestId('email-section-header-today')).toBeNull();
      expect(screen.getByTestId('email-section-header-yesterday')).toBeTruthy();

      await fireEvent.press(screen.getByTestId('email-row-thr_sec_yest'));
      expect(onSelectItem).toHaveBeenCalledWith(yesterdayItem);

      // Restore Today item (e.g. Undo or new arrival) -> Today reappears expanded (stale collapse pruned)
      await view.rerender(<SectionRemovalHarness items={[todayItem, yesterdayItem]} />);
      expect(screen.getByTestId('email-section-header-today')).toBeTruthy();
      expect(screen.getByTestId('email-row-thr_sec_today')).toBeTruthy();

      // Collapsing the only remaining section and emptying the settled list also prunes stale collapse
      await view.rerender(<SectionRemovalHarness items={[todayItem]} />);
      await fireEvent.press(screen.getByTestId('email-section-header-today'));
      expect(screen.queryByTestId('email-row-thr_sec_today')).toBeNull();
      await view.rerender(<SectionRemovalHarness items={[]} />);
      expect(screen.getByTestId('email-empty-state')).toBeTruthy();
      await view.rerender(<SectionRemovalHarness items={[todayItem]} />);
      expect(screen.getByTestId('email-row-thr_sec_today')).toBeTruthy();
    } finally {
      await view.unmount();
    }
  });

  it('reduces row prop churn: swiping one row open does not churn listExtraData for unchanged selection objects or re-render unaffected sibling rows', async () => {
    const now = new Date('2026-12-19T18:00:00Z');
    const itemA = normalizeConversationSummary(
      makeConversation({
        id: 'thr_churn_a',
        latest_message_id: 'msg_churn_a',
        subject: 'Alpha Message',
        sort_at: '2026-12-19T15:00:00Z',
      }),
    );
    const itemB = normalizeConversationSummary(
      makeConversation({
        id: 'thr_churn_b',
        latest_message_id: 'msg_churn_b',
        subject: 'Beta Message',
        from: { name: 'Sam Rivera', address: 'sam@example.com' },
        participants: [{ name: 'Sam Rivera', address: 'sam@example.com' }],
        sort_at: '2026-12-19T14:00:00Z',
      }),
    );

    const emptySelectedIds = new Set<string>();
    const stableHandlers = {
      onSelectItem: jest.fn(),
      onToggleCheck: jest.fn(),
      onLongPressItem: jest.fn(),
      onClearSelection: jest.fn(),
      onSelectAll: jest.fn(),
      onExecuteSwipeAction: jest.fn(),
      onBulkAction: jest.fn(),
    };

    const timestampSpy = jest.spyOn(mailQueries, 'formatEmailTimestamp');

    const view = await render(
      <ThemeProvider initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'all_inboxes' }}
          items={[itemA, itemB]}
          accounts={[]}
          folders={[]}
          views={[]}
          selectedItemId={null}
          selectedIds={emptySelectedIds}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          {...stableHandlers}
          now={now}
          timeZone="UTC"
        />
      </ThemeProvider>,
    );

    try {
      const initialExtraData = screen.getByTestId('email-section-list').props.extraData;
      const panBBefore = getMockPanGesture('email-swipe-pan-thr_churn_b');

      // Re-render with a freshly-allocated but equal `selection` object and same `accounts`
      timestampSpy.mockClear();
      await view.rerender(
        <ThemeProvider initialMode="light">
          <EmailListPane
            selection={{ kind: 'unified', id: 'all_inboxes' }}
            items={[itemA, itemB]}
            accounts={[]}
            folders={[]}
            views={[]}
            selectedItemId={null}
            selectedIds={emptySelectedIds}
            rowDensity="comfortable"
            showAvatars
            swipeLeftConfig="archive"
            swipeRightConfig="toggle_read"
            isOffline={false}
            isLoading={false}
            hasMore={false}
            {...stableHandlers}
            now={now}
            timeZone="UTC"
          />
        </ThemeProvider>,
      );

      // Selection object identity churn must not mutate listExtraData or re-render either row
      expect(screen.getByTestId('email-section-list').props.extraData).toBe(initialExtraData);
      expect(timestampSpy).not.toHaveBeenCalled();

      // Swipe row A open -> row A re-renders, while unaffected sibling row B skips re-rendering
      // completely (0 calls to EmailRow's render body for itemB) and keeps its Gesture.Pan intact
      await fireEvent(screen.getByTestId('email-swipe-container-thr_churn_a'), 'layout', {
        nativeEvent: { layout: { width: 390, height: 72 } },
      });
      timestampSpy.mockClear();
      await simulateRowPan('email-swipe-pan-thr_churn_a', {
        beginX: 320,
        translationX: -140,
        velocityX: -280,
      });

      expect(screen.getByTestId('email-swipe-action-thr_churn_a-archive')).toBeTruthy();
      expect(getMockPanGesture('email-swipe-pan-thr_churn_b')).toBe(panBBefore);
      const renderedTimestamps = timestampSpy.mock.calls.map(([iso]) => iso);
      expect(renderedTimestamps).toContain(itemA.sortAt);
      expect(renderedTimestamps).not.toContain(itemB.sortAt);
    } finally {
      timestampSpy.mockRestore();
      await view.unmount();
    }
  });
});

describe('Email pull-to-refresh upstream sync and SSE job.updated sequencing (#1312)', () => {
  function createMailAccount(
    id: string,
    state: components['schemas']['MailAccountResource']['state'],
  ): components['schemas']['MailAccountResource'] {
    return {
      id,
      name: `Account ${id}`,
      email: `${id}@example.com`,
      color: '#3b82f6',
      provider: 'fastmail',
      protocol: 'imap',
      auth_kind: 'password',
      imap_host: 'imap.example.com',
      imap_port: 993,
      imap_security: 'tls',
      imap_username: `${id}@example.com`,
      has_smtp: true,
      has_pinned_cert: false,
      include_in_all_inboxes: true,
      local_copy_window: '90d',
      plain_text_default: false,
      saves_sent_mail: false,
      search_all_mail: false,
      smtp_max_message_bytes: 25_000_000,
      state,
      created_at: '2026-12-01T00:00:00Z',
      updated_at: '2026-12-19T00:00:00Z',
      etag: `"${id}-1"`,
    };
  }

  function createFolder(
    id: string,
    accountId: string,
    role: components['schemas']['MailFolderResource']['role'] = 'inbox',
  ): components['schemas']['MailFolderResource'] {
    const label = role === 'inbox' ? 'INBOX' : 'Projects';
    return {
      id,
      account_id: accountId,
      delimiter: '/',
      display_name: label,
      imap_name: label,
      role,
      selectable: true,
      unread_count: 1,
      total_count: 5,
    };
  }

  it('selects active account in single-account folder view and all non-reauthorization_required accounts (including error) in Unified/Mail Views', () => {
    const accounts = [
      createMailAccount('mac_ok', 'ready'),
      createMailAccount('mac_err', 'error'),
      createMailAccount('mac_reauth', 'reauthorization_required'),
    ];
    const folders = [
      createFolder('mfl_ok_inbox', 'mac_ok', 'inbox'),
      createFolder('mfl_err_inbox', 'mac_err', 'inbox'),
      createFolder('mfl_reauth_inbox', 'mac_reauth', 'inbox'),
    ];

    expect(
      mailQueries.resolveMailPullToRefreshAccountIds(
        { kind: 'folder', id: 'mfl_ok_inbox' },
        accounts,
        folders,
      ),
    ).toEqual(['mac_ok']);

    // Error account in single-account view still retries sync.
    expect(
      mailQueries.resolveMailPullToRefreshAccountIds(
        { kind: 'folder', id: 'mfl_err_inbox' },
        accounts,
        folders,
      ),
    ).toEqual(['mac_err']);

    // Paused reauthorization_required account is skipped.
    expect(
      mailQueries.resolveMailPullToRefreshAccountIds(
        { kind: 'folder', id: 'mfl_reauth_inbox' },
        accounts,
        folders,
      ),
    ).toEqual([]);

    // Unified view and Mail View sync all non-reauthorization_required accounts (retrying error).
    expect(
      mailQueries.resolveMailPullToRefreshAccountIds(
        { kind: 'unified', id: 'all_inboxes' },
        accounts,
        folders,
      ),
    ).toEqual(['mac_ok', 'mac_err']);
    expect(
      mailQueries.resolveMailPullToRefreshAccountIds(
        { kind: 'mail_view', id: 'vip' },
        accounts,
        folders,
      ),
    ).toEqual(['mac_ok', 'mac_err']);
  });

  it('EmailScreen pull-to-refresh sequences flush -> subscribe SSE job.updated -> POST /api/v1/mail/accounts/{id}/sync -> catchUpNow -> mail refetch across Unified and single-account views', async () => {
    const accounts = [
      createMailAccount('mac_ok', 'ready'),
      createMailAccount('mac_err', 'error'),
      createMailAccount('mac_reauth', 'reauthorization_required'),
    ];
    const folders = [
      createFolder('mfl_ok_inbox', 'mac_ok', 'inbox'),
      createFolder('mfl_err_inbox', 'mac_err', 'inbox'),
      createFolder('mfl_reauth_inbox', 'mac_reauth', 'inbox'),
    ];

    const order: string[] = [];
    const syncedAccountIds: string[] = [];
    let listFetches = 0;

    const eventListeners = new Set<SyncEngineEventListener>();
    const stateListeners = new Set<SyncEngineListener>();
    const emitJobUpdated = (jobId: string, status: string) => {
      const payload = { job_id: jobId, kind: 'mail.sync', status };
      const event: SyncEngineEvent = {
        event: 'job.updated',
        data: JSON.stringify(payload),
        payload,
      };
      for (const listener of [...eventListeners]) {
        listener(event);
      }
    };

    const syncEngine = {
      getSnapshot: jest.fn(() => ({
        cursor: '10',
        sseState: 'connected' as const,
        lastSyncAt: null,
        reachability: { status: 'online' as const, lastReachableAt: null, reason: null },
        retryAttempt: 0,
        lastError: null,
      })),
      subscribe: jest.fn((listener: SyncEngineListener) => {
        stateListeners.add(listener);
        return () => {
          stateListeners.delete(listener);
        };
      }),
      subscribeEvents: jest.fn((listener: SyncEngineEventListener) => {
        order.push('2a:subscribe_events');
        eventListeners.add(listener);
        return () => {
          eventListeners.delete(listener);
        };
      }),
      triggerSyncNow: jest.fn(),
      catchUpNow: jest.fn(async () => {
        order.push('3:catch_up');
        return {
          status: 'caught_up' as const,
          previousCursor: '10',
          cursor: '11',
          changesApplied: 1,
          pagesFetched: 1,
          changes: [],
        };
      }),
    };

    const emptyQueueSnapshot = {
      items: [],
      counts: {
        total: 0,
        pending: 0,
        inFlight: 0,
        conflict: 0,
        failed: 0,
        waitingUser: 0,
        stuck: 0,
      },
    };
    const queueEngine = {
      getSnapshot: jest.fn(() => emptyQueueSnapshot),
      subscribe: jest.fn(() => () => undefined),
      flush: jest.fn(async () => {
        order.push('1:flush');
        return emptyQueueSnapshot;
      }),
    };

    const apiClient = {
      GET: jest.fn(async (path: string) => {
        if (path === '/api/v1/me/preferences') {
          return { data: {}, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/accounts') {
          return { data: { items: accounts }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/folders') {
          return { data: { items: folders }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/views') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/follow-ups/counts') {
          return {
            data: { due_count: 0, waiting_count: 0 },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/mail/snoozes/counts') {
          return {
            data: { conversation_count: 0, message_count: 0 },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/mail/drafts/view' || path === '/api/v1/mail/scheduled') {
          return {
            data: { items: [], has_more: false, next_cursor: null, total_count: 0 },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/mail/outbox') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/vips') {
          return {
            data: { items: [], resolved_emails: [] },
            response: new Response(null, { status: 200 }),
          };
        }
        if (path === '/api/v1/calendars') {
          return { data: { items: [] }, response: new Response(null, { status: 200 }) };
        }
        if (path === '/api/v1/mail/conversations' || path === '/api/v1/mail/messages') {
          listFetches += 1;
          if (order.length > 0) {
            order.push('4:refetch');
          }
          return {
            data: {
              items: [
                makeConversation({
                  id: 'thr_ptr_1',
                  latest_message_id: 'msg_ptr_1',
                  subject: 'Pull to Refresh Subject',
                }),
              ],
              has_more: false,
              next_cursor: null,
            },
            response: new Response(null, { status: 200 }),
          };
        }
        return { data: {}, response: new Response(null, { status: 200 }) };
      }),
      POST: jest.fn(async (path: string, opts?: { params?: { path?: { id?: string } } }) => {
        if (path === '/api/v1/mail/accounts/{id}/sync') {
          const accountId = opts?.params?.path?.id ?? '';
          expect(eventListeners.size).toBeGreaterThan(0);
          syncedAccountIds.push(accountId);
          order.push(`2b:post_${accountId}`);
          return {
            data: { job_id: `job_${accountId}` },
            response: new Response(null, { status: 202 }),
          };
        }
        if (path === '/api/v1/mail/sender-photos') {
          return { data: { photos: {} }, response: new Response(null, { status: 200 }) };
        }
        throw new Error(`Unexpected POST ${path}`);
      }),
    } as unknown as OutpostApiClient;

    const mobileRuntime = {
      ready: true,
      credentialsTemporarilyUnavailable: false,
      authStore: null,
      signOutController: null,
      storage: null,
      syncEngine: syncEngine as unknown as MobileRuntimeContextValue['syncEngine'],
      queueEngine: queueEngine as unknown as MobileRuntimeContextValue['queueEngine'],
      queueRegistry: null,
      appearanceCache: null,
      userProfile: null,
      refreshUserProfile: jest.fn(async () => true),
      retryCredentialUnlock: jest.fn(async () => undefined),
    } satisfies MobileRuntimeContextValue;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <MobileRuntimeProvider value={mobileRuntime}>
              <AppShell activeRoute="email" onNavigate={jest.fn()}>
                <EmailScreen
                  apiClient={apiClient}
                  queueEngine={queueEngine as never}
                  queryClient={queryClient}
                />
              </AppShell>
            </MobileRuntimeProvider>
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_ptr_1')).toBeTruthy();
      });
      const fetchesBeforePull = listFetches;
      order.length = 0;

      const list = screen.getByTestId('email-section-list');
      const refreshControl = list.props.refreshControl as React.ReactElement<{
        refreshing: boolean;
        onRefresh: () => void;
      }>;
      expect(refreshControl.props.refreshing).toBe(false);

      // Pull to refresh in Unified All Inboxes: flushes queue -> subscribes SSE -> POSTs mac_ok + mac_err (skips mac_reauth).
      await act(async () => {
        refreshControl.props.onRefresh();
      });

      await waitFor(() => {
        expect(syncedAccountIds).toEqual(['mac_ok', 'mac_err']);
      });
      // Still waiting for SSE job.updated -> catchUpNow has NOT started yet!
      expect(syncEngine.catchUpNow).not.toHaveBeenCalled();
      expect(syncEngine.triggerSyncNow).not.toHaveBeenCalled();

      // Complete both upstream jobs via SSE job.updated -> catchUpNow & refetch finish!
      await act(async () => {
        emitJobUpdated('job_mac_ok', 'running');
        emitJobUpdated('job_mac_ok', 'succeeded');
        emitJobUpdated('job_mac_err', 'succeeded');
      });

      await waitFor(() => {
        expect(syncEngine.catchUpNow).toHaveBeenCalledTimes(1);
        expect(listFetches).toBeGreaterThan(fetchesBeforePull);
        const rc = screen.getByTestId('email-section-list').props.refreshControl as React.ReactElement<{
          refreshing: boolean;
        }>;
        expect(rc.props.refreshing).toBe(false);
      });

      // Verify strict 4-step sequence.
      expect(order.indexOf('1:flush')).toBe(0);
      expect(order.indexOf('2a:subscribe_events')).toBe(1);
      expect(order.indexOf('2b:post_mac_ok')).toBeGreaterThan(1);
      expect(order.indexOf('2b:post_mac_err')).toBeGreaterThan(1);
      expect(order.indexOf('3:catch_up')).toBeGreaterThan(order.indexOf('2b:post_mac_ok'));
      expect(order.indexOf('3:catch_up')).toBeGreaterThan(order.indexOf('2b:post_mac_err'));
      expect(order.indexOf('4:refetch')).toBeGreaterThan(order.indexOf('3:catch_up'));
      expect(eventListeners.size).toBe(0);

      // Now switch to single-account folder view (`mfl_ok_inbox`) and pull to refresh:
      // only the active account (`mac_ok`) must be synced.
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await fireEvent.press(await screen.findByTestId('email-drawer-account-toggle-mac_ok'));
      await fireEvent.press(await screen.findByTestId('email-drawer-folder-mfl_ok_inbox'));
      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_ptr_1')).toBeTruthy();
      });

      syncedAccountIds.length = 0;
      const folderRefreshControl = screen.getByTestId('email-section-list').props
        .refreshControl as React.ReactElement<{ onRefresh: () => void }>;
      await act(async () => {
        folderRefreshControl.props.onRefresh();
      });
      await waitFor(() => {
        expect(syncedAccountIds).toEqual(['mac_ok']);
      });
      await act(async () => {
        emitJobUpdated('job_mac_ok', 'succeeded');
      });
      await waitFor(() => {
        expect(syncEngine.catchUpNow).toHaveBeenCalledTimes(2);
        const rc = screen.getByTestId('email-section-list').props.refreshControl as React.ReactElement<{
          refreshing: boolean;
        }>;
        expect(rc.props.refreshing).toBe(false);
      });
    } finally {
      await view.unmount();
    }
  });

  it('triggerMailUpstreamSync degrades non-fatally when offline or when one account POST fails', async () => {
    const accounts = [
      createMailAccount('mac_ok', 'ready'),
      createMailAccount('mac_err', 'error'),
    ];
    const folders = [
      createFolder('mfl_ok_inbox', 'mac_ok', 'inbox'),
      createFolder('mfl_err_inbox', 'mac_err', 'inbox'),
    ];

    const offlinePost = jest.fn();
    const offlineResult = await mailQueries.triggerMailUpstreamSync({
      apiClient: { POST: offlinePost } as unknown as OutpostApiClient,
      isOffline: true,
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts,
      folders,
      syncEngine: null,
      maxWaitMs: 7_000,
    });
    expect(offlineResult).toEqual({ enqueuedJobIds: [], completedJobIds: [], timedOut: false });
    expect(offlinePost).not.toHaveBeenCalled();

    const eventListeners = new Set<SyncEngineEventListener>();
    const syncEngine = {
      getSnapshot: () => ({
        cursor: '1',
        sseState: 'connected' as const,
        lastSyncAt: null,
        reachability: { status: 'online' as const, lastReachableAt: null, reason: null },
        retryAttempt: 0,
        lastError: null,
      }),
      subscribe: () => () => undefined,
      subscribeEvents: (listener: SyncEngineEventListener) => {
        eventListeners.add(listener);
        return () => eventListeners.delete(listener);
      },
    };
    const apiClient = {
      POST: jest.fn(async (_path: string, opts?: { params?: { path?: { id?: string } } }) => {
        const id = opts?.params?.path?.id;
        if (id === 'mac_err') {
          throw new Error('upstream timeout');
        }
        // Fast completion before POST resolves proves subscribe-before-POST ordering.
        const payload = { job_id: 'job_ok_fast', kind: 'mail.sync', status: 'succeeded' };
        for (const listener of [...eventListeners]) {
          listener({ event: 'job.updated', data: JSON.stringify(payload), payload });
        }
        return { data: { job_id: 'job_ok_fast' }, response: new Response(null, { status: 202 }) };
      }),
    } as unknown as OutpostApiClient;

    const partialResult = await mailQueries.triggerMailUpstreamSync({
      apiClient,
      isOffline: false,
      selection: { kind: 'unified', id: 'all_inboxes' },
      accounts,
      folders,
      syncEngine,
      maxWaitMs: 7_000,
    });
    expect(partialResult).toEqual({
      enqueuedJobIds: ['job_ok_fast'],
      completedJobIds: ['job_ok_fast'],
      timedOut: false,
    });
    expect(eventListeners.size).toBe(0);
  });
});

describe('Mail offline bulk cache readers (#1322)', () => {
  it('opens an unvisited Mail folder and unified view instantaneously offline from indexed cache.db tables', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-offline-reader-'));
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: Infinity } },
    });

    try {
      const accounts: mailQueries.MailAccountResource[] = [
        {
          id: 'mac_1',
          email: 'alex@example.com',
          display_name: 'Alex',
          provider: 'imap',
          state: 'connected',
          include_in_all_inboxes: true,
          local_copy_window: '90d',
          created_at: '2026-01-01T00:00:00.000Z',
          updated_at: '2026-01-01T00:00:00.000Z',
        } as unknown as mailQueries.MailAccountResource,
      ];
      const folders: mailQueries.MailFolderResource[] = [
        {
          id: 'mfl_inbox',
          account_id: 'mac_1',
          delimiter: '/',
          display_name: 'Inbox',
          imap_name: 'INBOX',
          role: 'inbox',
          selectable: true,
          unread_count: 1,
          total_count: 1,
        },
        {
          id: 'mfl_archive',
          account_id: 'mac_1',
          delimiter: '/',
          display_name: 'Archive',
          imap_name: 'Archive',
          role: 'archive',
          selectable: true,
          unread_count: 0,
          total_count: 1,
        },
      ];

      await upsertCachedMailConversations(cacheStore, [
        {
          threadId: 'thr_unvisited_inbox',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_inbox',
          folderIds: ['mfl_inbox'],
          subject: 'Offline Inbox Brief',
          latestAt: '2026-12-20T11:00:00.000Z',
          isRead: false,
          isFlagged: true,
          summary: {
            id: 'thr_unvisited_inbox',
            account_id: 'mac_1',
            latest_message_id: 'msg_unvisited_1',
            subject: 'Offline Inbox Brief',
            snippet: 'Already prefetched in background',
            latest_at: '2026-12-20T11:00:00.000Z',
            sort_at: '2026-12-20T11:00:00.000Z',
            is_read: false,
            is_flagged: true,
            is_pinned: false,
            has_attachments: false,
            message_count: 1,
            unread_count: 1,
            from: { name: 'Dana', address: 'dana@example.com' },
            participants: [{ name: 'Dana', address: 'dana@example.com' }],
          },
        },
        {
          threadId: 'thr_unvisited_archive',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_archive',
          folderIds: ['mfl_archive'],
          subject: 'Archived Quarterly Report',
          latestAt: '2026-11-15T09:00:00.000Z',
          isRead: true,
          isFlagged: false,
          summary: {
            id: 'thr_unvisited_archive',
            account_id: 'mac_1',
            latest_message_id: 'msg_unvisited_2',
            subject: 'Archived Quarterly Report',
            snippet: 'Backfilled over Wi-Fi',
            latest_at: '2026-11-15T09:00:00.000Z',
            sort_at: '2026-11-15T09:00:00.000Z',
            is_read: true,
            is_flagged: false,
            is_pinned: false,
            has_attachments: false,
            message_count: 1,
            unread_count: 0,
            from: { name: 'Sam', address: 'sam@example.com' },
            participants: [{ name: 'Sam', address: 'sam@example.com' }],
          },
        },
      ]);

      const networkSpy = jest.fn(async () => {
        throw new Error('Must not call network while offline');
      });
      const offlineApi = { GET: networkSpy } as unknown as OutpostApiClient;

      // Direct query helper reads unvisited Archive folder offline without hitting the network.
      const archivePage = await mailQueries.fetchMailListPage(offlineApi, {
        selection: { kind: 'folder', id: 'mfl_archive' },
        grouping: true,
        isOffline: true,
        cacheStore,
        accounts,
        folders,
      });
      expect(archivePage.items.map((item) => item.subject)).toEqual([
        'Archived Quarterly Report',
      ]);
      expect(networkSpy).not.toHaveBeenCalled();

      // Direct query helper reads unified Starred view offline.
      const starredPage = await mailQueries.fetchMailListPage(offlineApi, {
        selection: { kind: 'unified', id: 'flagged' },
        grouping: true,
        isOffline: true,
        cacheStore,
        accounts,
        folders,
      });
      expect(starredPage.items.map((item) => item.subject)).toEqual(['Offline Inbox Brief']);

      // Seed compact launch metadata (accounts + folders) and mount EmailScreen offline
      // with ZERO prior mail list query in QueryClient (unvisited tab) while TanStack is offline.
      queryClient.setQueryData(mailQueries.MAIL_QUERY_KEYS.accounts, accounts);
      queryClient.setQueryData(mailQueries.MAIL_QUERY_KEYS.folders, folders);
      queryClient.setQueryData(mailQueries.MAIL_QUERY_KEYS.views, []);

      await act(async () => {
        onlineManager.setOnline(false);
      });

      const view = await render(
        <QueryClientProvider client={queryClient}>
          <SafeAreaProvider
            initialMetrics={{
              frame: { x: 0, y: 0, width: 390, height: 844 },
              insets: { top: 44, right: 0, bottom: 34, left: 0 },
            }}
          >
            <ThemeProvider initialMode="light">
              <EmailScreen
                apiClient={offlineApi}
                cacheStore={cacheStore}
                queryClient={queryClient}
                isOffline
              />
            </ThemeProvider>
          </SafeAreaProvider>
        </QueryClientProvider>,
      );

      try {
        await waitFor(() => {
          expect(screen.getByText('Offline Inbox Brief')).toBeTruthy();
        });
        expect(networkSpy).not.toHaveBeenCalled();
      } finally {
        await view.unmount();
        await act(async () => {
          onlineManager.setOnline(true);
        });
      }
    } finally {
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });

  it('never sends phone-only cache: cursors to the server, pages offline by loadedItemCount on server cursors, waits for folders on unified views, and falls back to cache on 5xx / prunes on 404', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-cursor-guard-'));
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });

    try {
      await upsertCachedMailConversations(cacheStore, [
        {
          threadId: 'thr_1',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_inbox',
          folderIds: ['mfl_inbox'],
          subject: 'First',
          latestAt: '2026-12-20T12:00:00.000Z',
          summary: {
            id: 'thr_1',
            account_id: 'mac_1',
            latest_message_id: 'msg_1',
            subject: 'First',
            snippet: '1',
            latest_at: '2026-12-20T12:00:00.000Z',
            sort_at: '2026-12-20T12:00:00.000Z',
            is_read: false,
            is_flagged: false,
            is_pinned: false,
            has_attachments: false,
            message_count: 1,
            unread_count: 1,
          },
          detail: {
            id: 'thr_1',
            account_id: 'mac_1',
            subject: 'First',
            drafts: [],
            messages: [],
          },
        },
        {
          threadId: 'thr_2',
          accountId: 'mac_1',
          primaryFolderId: 'mfl_inbox',
          folderIds: ['mfl_inbox'],
          subject: 'Second',
          latestAt: '2026-12-20T11:00:00.000Z',
          summary: {
            id: 'thr_2',
            account_id: 'mac_1',
            latest_message_id: 'msg_2',
            subject: 'Second',
            snippet: '2',
            latest_at: '2026-12-20T11:00:00.000Z',
            sort_at: '2026-12-20T11:00:00.000Z',
            is_read: false,
            is_flagged: false,
            is_pinned: false,
            has_attachments: false,
            message_count: 1,
            unread_count: 1,
          },
        },
      ]);

      // 1. Online fetch strips phone-only `cache:50` cursor so server never receives it.
      const observedQueries: Record<string, unknown>[] = [];
      const mockOnlineApi = {
        GET: jest.fn(async (_url: string, opts?: { params?: { query?: Record<string, unknown> } }) => {
          observedQueries.push(opts?.params?.query ?? {});
          return {
            response: new Response(null, { status: 200 }),
            data: { items: [], has_more: false, next_cursor: null },
          };
        }),
      } as unknown as OutpostApiClient;

      await mailQueries.fetchMailListPage(mockOnlineApi, {
        selection: { kind: 'folder', id: 'mfl_inbox' },
        grouping: true,
        cursor: 'cache:50',
      });
      expect(observedQueries[0]).not.toHaveProperty('cursor');

      // 2. Offline fetch receiving a server cursor advances by `loadedItemCount` instead of repeating page 1.
      const page2 = await mailQueries.readCachedMailListPage(cacheStore, {
        selection: { kind: 'folder', id: 'mfl_inbox' },
        grouping: true,
        cursor: 'srv_opaque_cursor_abc',
        loadedItemCount: 1,
        limit: 1,
      });
      expect(page2.items.map((item) => item.id)).toEqual(['thr_2']);

      // 3. Unified views return empty before folders load (preventing Trash/Spam/Sent leaks).
      const beforeFolders = await mailQueries.readCachedMailListPage(cacheStore, {
        selection: { kind: 'unified', id: 'all_inboxes' },
        grouping: true,
        folders: [],
      });
      expect(beforeFolders.items).toEqual([]);

      // 4. 5xx server error falls back to cached conversation; 404 deletes stale cached row.
      const api503 = {
        GET: jest.fn(async () => ({ response: new Response(null, { status: 503 }) })),
      } as unknown as OutpostApiClient;
      const fallbackConv = await mailQueries.fetchMailConversation(api503, {
        threadId: 'thr_1',
        cacheStore,
      });
      expect(fallbackConv?.id).toBe('thr_1');

      const api404 = {
        GET: jest.fn(async () => ({ response: new Response(null, { status: 404 }) })),
      } as unknown as OutpostApiClient;
      const missingConv = await mailQueries.fetchMailConversation(api404, {
        threadId: 'thr_1',
        cacheStore,
      });
      expect(missingConv).toBeNull();
      expect(await mailQueries.readCachedMailConversation(cacheStore, 'thr_1')).toBeNull();
    } finally {
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

describe('Mobile Email delete-safety and unowned remote draft Discard (#1330)', () => {
  afterEach(() => {
    resetMailPreferences();
    resetToastStore();
    jest.restoreAllMocks();
  });

  it('labels unowned remote draft swipes Discard (not Trash) in EmailListPane', async () => {
    const onDiscardDraftItem = jest.fn();
    const remoteDraft: components['schemas']['MailDraftsViewItem'] = {
      kind: 'message',
      id: 'msg_remote_draft_1',
      account_id: 'mac_1',
      subject: 'Remote IMAP Draft',
      snippet: 'Synced from another client',
      to: [{ name: 'Alex', address: 'alex@example.com' }],
      date: '2026-12-19T14:00:00Z',
    };

    const view = await render(
      <ThemeProvider initialPaletteId="graphite" initialMode="light">
        <EmailListPane
          selection={{ kind: 'unified', id: 'drafts' }}
          items={[]}
          accounts={[]}
          folders={[]}
          views={[]}
          draftsViewItems={[remoteDraft]}
          selectedItemId={null}
          selectedIds={new Set()}
          rowDensity="comfortable"
          showAvatars
          swipeLeftConfig="archive"
          swipeRightConfig="toggle_read"
          isOffline={false}
          isLoading={false}
          hasMore={false}
          onSelectItem={jest.fn()}
          onToggleCheck={jest.fn()}
          onLongPressItem={jest.fn()}
          onClearSelection={jest.fn()}
          onSelectAll={jest.fn()}
          onOpenDraft={jest.fn()}
          onDiscardDraftItem={onDiscardDraftItem}
          onExecuteSwipeAction={jest.fn()}
          onBulkAction={jest.fn()}
        />
      </ThemeProvider>,
    );

    try {
      await simulateRowPan('email-draft-swipe-pan-msg_remote_draft_1', {
        beginX: 280,
        translationX: -80,
        velocityX: -120,
      });
      const discardBtn = screen.getByTestId('email-draft-swipe-discard-msg_remote_draft_1');
      expect(discardBtn.props.accessibilityLabel).toBe('Discard draft');
      expect(screen.getByText('Discard')).toBeTruthy();
      expect(screen.queryByText('Trash')).toBeNull();

      await fireEvent.press(discardBtn);
      expect(onDiscardDraftItem).toHaveBeenCalledWith(remoteDraft);
    } finally {
      await view.unmount();
    }
  });

  it('routes unowned remote draft swipes in EmailScreen to POST /api/v1/mail/drafts/discard with Discard toast instead of action: trash', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const remoteDraft: components['schemas']['MailDraftsViewItem'] = {
      kind: 'message',
      id: 'msg_remote_draft_2',
      account_id: 'mac_1',
      subject: 'Unowned Remote Draft',
      snippet: 'Written on Apple Mail',
      to: [{ name: 'Alex', address: 'alex@example.com' }],
      date: '2026-12-19T14:00:00Z',
    };
    let draftsItems: components['schemas']['MailDraftsViewItem'][] = [remoteDraft];
    const posts: { path: string; body: unknown }[] = [];
    let failDiscard = false;

    const ok = <T,>(data: T) =>
      Promise.resolve({
        data,
        error: undefined,
        response: new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      });

    const apiClient = {
      GET: jest.fn((path: string) => {
        switch (path) {
          case '/api/v1/me/preferences':
            return ok({
              theme: 'graphite',
              mode: 'light',
              surface: 'flat',
              badge_mode: 'count',
              mail_conversation_grouping: true,
              mail_swipe_left: 'archive',
              mail_swipe_right: 'toggle_read',
              mail_startup_account_id: '',
              mail_hidden_views: [],
              etag: '"pref-1"',
            });
          case '/api/v1/mail/accounts':
            return ok({
              items: [
                {
                  id: 'mac_1',
                  name: 'Personal',
                  email: 'maya@outpost.example',
                  color: '#2563EB',
                  provider: 'fastmail',
                  protocol: 'imap',
                  auth_kind: 'password',
                  state: 'ready',
                  include_in_all_inboxes: true,
                  has_pinned_cert: false,
                  has_smtp: true,
                  imap_host: 'imap.fastmail.com',
                  imap_port: 993,
                  imap_security: 'tls',
                  imap_username: 'maya@outpost.example',
                  local_copy_window: '90d',
                  plain_text_default: false,
                  saves_sent_mail: false,
                  search_all_mail: false,
                  smtp_max_message_bytes: 25_000_000,
                  etag: '"acc-1"',
                  created_at: '2026-01-01T00:00:00Z',
                  updated_at: '2026-12-19T00:00:00Z',
                },
              ],
            });
          case '/api/v1/mail/folders':
            return ok({
              items: [
                {
                  id: 'mfl_inbox_1',
                  account_id: 'mac_1',
                  delimiter: '/',
                  display_name: 'INBOX',
                  imap_name: 'INBOX',
                  role: 'inbox',
                  selectable: true,
                  total_count: 1,
                  unread_count: 0,
                },
                {
                  id: 'mfl_drafts_1',
                  account_id: 'mac_1',
                  delimiter: '/',
                  display_name: 'Drafts',
                  imap_name: 'Drafts',
                  role: 'drafts',
                  selectable: true,
                  total_count: draftsItems.length,
                  unread_count: 0,
                },
              ],
            });
          case '/api/v1/mail/views':
            return ok({ items: [] });
          case '/api/v1/mail/conversations':
            return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
          case '/api/v1/mail/messages':
            return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
          case '/api/v1/mail/follow-ups/counts':
            return ok({ due_count: 0, waiting_count: 0 });
          case '/api/v1/mail/follow-ups':
            return ok({ due: [], waiting: [], due_count: 0, waiting_count: 0 });
          case '/api/v1/mail/snoozes/counts':
            return ok({ conversation_count: 0, message_count: 0 });
          case '/api/v1/mail/drafts/view':
            return ok({
              items: draftsItems,
              has_more: false,
              next_cursor: null,
              total_count: draftsItems.length,
            });
          case '/api/v1/mail/scheduled':
            return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
          case '/api/v1/mail/outbox':
            return ok({ items: [] });
          case '/api/v1/mail/remote-image-senders':
            return ok({ items: [] });
          default:
            return ok({});
        }
      }),
      POST: jest.fn((path: string, init?: { body?: unknown }) => {
        posts.push({ path, body: init?.body });
        if (path === '/api/v1/mail/drafts/discard') {
          if (failDiscard) {
            return Promise.resolve({
              data: undefined,
              error: { detail: 'Draft no longer available' },
              response: new Response(null, { status: 404 }),
            });
          }
          const body = (init?.body ?? {}) as { message_ids?: string[] };
          const discarded = new Set(body.message_ids ?? []);
          draftsItems = draftsItems.filter((item) => !discarded.has(item.id));
          return ok({
            deleted_count: discarded.size,
            draft_ids: [],
            message_ids: [...discarded],
          });
        }
        if (path === '/api/v1/mail/sender-photos') {
          return ok({ items: [] });
        }
        return ok({ message_ids: [], moved: [] });
      }),
      PATCH: jest.fn(() => ok({})),
      DELETE: jest.fn(() =>
        Promise.resolve({ data: undefined, error: undefined, response: new Response(null, { status: 204 }) }),
      ),
    } as unknown as OutpostApiClient;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen
                apiClient={apiClient}
                queryClient={queryClient}
                isOffline={false}
              />
            </AppShell>
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-toggle')).toBeTruthy();
      });

      // Open drawer and navigate to Drafts
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await fireEvent.press(await screen.findByTestId('email-drawer-unified-drafts'));

      await waitFor(() => {
        expect(screen.getByTestId('email-draft-row-msg_remote_draft_2')).toBeTruthy();
      });

      // Failure path first: 404 from DiscardDrafts surfaces error toast and keeps row intact
      failDiscard = true;
      await simulateRowPan('email-draft-swipe-pan-msg_remote_draft_2', {
        beginX: 320,
        translationX: -270,
        velocityX: -120,
      });

      await waitFor(() => {
        expect(posts).toContainEqual({
          path: '/api/v1/mail/drafts/discard',
          body: { message_ids: ['msg_remote_draft_2'] },
        });
      });
      expect(posts.some((p) => p.path === '/api/v1/mail/messages/actions')).toBe(false);
      await waitFor(() => {
        expect(screen.getByText('Draft no longer available')).toBeTruthy();
      });

      // Success path: DiscardDrafts removes remote draft and shows Discarded draft toast (not Trash toast)
      failDiscard = false;
      posts.length = 0;
      await simulateRowPan('email-draft-swipe-pan-msg_remote_draft_2', {
        beginX: 320,
        translationX: -270,
        velocityX: -120,
      });

      await waitFor(() => {
        expect(posts).toContainEqual({
          path: '/api/v1/mail/drafts/discard',
          body: { message_ids: ['msg_remote_draft_2'] },
        });
      });
      expect(posts.some((p) => p.path === '/api/v1/mail/messages/actions')).toBe(false);
      await waitFor(() => {
        expect(screen.getByText('Discarded draft')).toBeTruthy();
      });
      expect(screen.queryByText(/Moved .* to Trash/)).toBeNull();
    } finally {
      queryClient.clear();
      await view.unmount();
    }
  });

  it('requires ConfirmSheet confirmation before single (swipe/reader) and bulk permanent delete in Trash and Spam in EmailScreen', async () => {
    jest.spyOn(Dimensions, 'get').mockReturnValue({
      width: 390,
      height: 844,
      scale: 3,
      fontScale: 1,
    });

    const trashConv1 = makeConversation({
      id: 'thr_trash_1',
      latest_message_id: 'msg_trash_1b',
      message_count: 2,
      subject: 'Multi-Message Thread All In Trash',
      is_read: true,
      sort_at: '2026-12-19T12:00:00Z',
    });
    const trashConvMixed = makeConversation({
      id: 'thr_trash_mixed',
      latest_message_id: 'msg_mixed_trash',
      message_count: 2,
      subject: 'Mixed Inbox And Trash Thread',
      is_read: true,
      sort_at: '2026-12-19T11:30:00Z',
    });
    const trashConv2 = makeConversation({
      id: 'thr_trash_2',
      latest_message_id: 'msg_trash_2',
      message_count: 1,
      subject: 'Second Trash Item',
      is_read: true,
      sort_at: '2026-12-19T11:00:00Z',
    });
    const spamConv1 = makeConversation({
      id: 'thr_spam_1',
      latest_message_id: 'msg_spam_1',
      message_count: 2,
      subject: 'Spam Offer One',
      is_read: true,
      sort_at: '2026-12-19T10:00:00Z',
    });
    const spamConv2 = makeConversation({
      id: 'thr_spam_2',
      latest_message_id: 'msg_spam_2',
      message_count: 1,
      subject: 'Spam Offer Two',
      is_read: true,
      sort_at: '2026-12-19T09:00:00Z',
    });

    let trashConversations: MailConversationSummary[] = [trashConv1, trashConvMixed, trashConv2];
    let spamConversations: MailConversationSummary[] = [spamConv1, spamConv2];
    const actionPosts: unknown[] = [];
    let rejectNextDeleteNetwork = false;

    const ok = <T,>(data: T) =>
      Promise.resolve({
        data,
        error: undefined,
        response: new Response(JSON.stringify(data), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        }),
      });

    const apiClient = {
      GET: jest.fn(
        (
          path: string,
          init?: {
            params?: {
              query?: { folder_id?: string; include_trash?: boolean };
              path?: { id?: string };
            };
          },
        ) => {
          switch (path) {
            case '/api/v1/me/preferences':
              return ok({
                theme: 'graphite',
                mode: 'light',
                surface: 'flat',
                badge_mode: 'count',
                mail_conversation_grouping: true,
                mail_swipe_left: 'archive',
                mail_swipe_right: 'toggle_read',
                mail_mark_read_delay: 'manual',
                mail_startup_account_id: '',
                mail_hidden_views: [],
                etag: '"pref-1"',
              });
            case '/api/v1/mail/accounts':
              return ok({
                items: [
                  {
                    id: 'mac_1',
                    name: 'Personal',
                    email: 'maya@outpost.example',
                    color: '#2563EB',
                    provider: 'fastmail',
                    protocol: 'imap',
                    auth_kind: 'password',
                    state: 'ready',
                    include_in_all_inboxes: true,
                    has_pinned_cert: false,
                    has_smtp: true,
                    imap_host: 'imap.fastmail.com',
                    imap_port: 993,
                    imap_security: 'tls',
                    imap_username: 'maya@outpost.example',
                    local_copy_window: '90d',
                    plain_text_default: false,
                    saves_sent_mail: false,
                    search_all_mail: false,
                    smtp_max_message_bytes: 25_000_000,
                    etag: '"acc-1"',
                    created_at: '2026-01-01T00:00:00Z',
                    updated_at: '2026-12-19T00:00:00Z',
                  },
                ],
              });
            case '/api/v1/mail/folders':
              return ok({
                items: [
                  {
                    id: 'mfl_inbox_1',
                    account_id: 'mac_1',
                    delimiter: '/',
                    display_name: 'INBOX',
                    imap_name: 'INBOX',
                    role: 'inbox',
                    selectable: true,
                    total_count: 1,
                    unread_count: 0,
                  },
                  {
                    id: 'mfl_trash_1',
                    account_id: 'mac_1',
                    delimiter: '/',
                    display_name: 'Trash',
                    imap_name: 'Trash',
                    role: 'trash',
                    selectable: true,
                    total_count: trashConversations.length,
                    unread_count: 0,
                  },
                  {
                    id: 'mfl_spam_1',
                    account_id: 'mac_1',
                    delimiter: '/',
                    display_name: 'Spam',
                    imap_name: 'Spam',
                    role: 'spam',
                    selectable: true,
                    total_count: spamConversations.length,
                    unread_count: 0,
                  },
                ],
              });
            case '/api/v1/mail/views':
              return ok({ items: [] });
            case '/api/v1/mail/conversations': {
              const folderId = init?.params?.query?.folder_id;
              const list =
                folderId === 'mfl_trash_1'
                  ? trashConversations
                  : folderId === 'mfl_spam_1'
                    ? spamConversations
                    : [];
              return ok({
                items: list,
                has_more: false,
                next_cursor: null,
                total_count: list.length,
              });
            }
            case '/api/v1/mail/conversations/{id}': {
              const id = init?.params?.path?.id ?? '';
              const includeTrash = Boolean(init?.params?.query?.include_trash);
              // Mirror real server semantics: without include_trash=true, all-Trash threads 404
              // and mixed threads return only their non-Trash Inbox copy.
              if (id === 'thr_trash_mixed' && !includeTrash) {
                return ok({
                  id,
                  subject: 'Mixed Inbox And Trash Thread',
                  messages: [
                    {
                      id: 'msg_mixed_inbox',
                      account_id: 'mac_1',
                      folder_id: 'mfl_inbox_1',
                      thread_id: id,
                      subject: 'Mixed Inbox And Trash Thread',
                      snippet: 'Still in inbox',
                      from: { name: 'Sender', address: 'sender@example.com' },
                      to: [{ name: 'Maya', address: 'maya@outpost.example' }],
                      cc: [],
                      bcc: [],
                      received_at: '2026-12-19T11:30:00Z',
                      is_read: true,
                      is_flagged: false,
                      is_pinned: false,
                      is_draft: false,
                      has_attachments: false,
                      has_html: false,
                      text_body: 'Inbox copy',
                      attachments: [],
                    },
                  ],
                  drafts: [],
                });
              }
              if (!includeTrash) {
                return Promise.resolve({
                  data: undefined,
                  error: { detail: 'Conversation not found' },
                  response: new Response(null, { status: 404 }),
                });
              }
              const allConvs = [...trashConversations, ...spamConversations];
              const conv = allConvs.find((c) => c.id === id);
              const msgId = conv?.latest_message_id ?? 'msg_trash_2';
              const subj = conv?.subject ?? 'Second Trash Item';
              const fldId = id.includes('spam') ? 'mfl_spam_1' : 'mfl_trash_1';
              return ok({
                id,
                subject: subj,
                messages: [
                  {
                    id: msgId,
                    account_id: 'mac_1',
                    folder_id: fldId,
                    thread_id: id,
                    subject: subj,
                    snippet: 'In trash',
                    from: { name: 'Sender', address: 'sender@example.com' },
                    to: [{ name: 'Maya', address: 'maya@outpost.example' }],
                    cc: [],
                    bcc: [],
                    received_at: '2026-12-19T11:00:00Z',
                    is_read: true,
                    is_flagged: false,
                    is_pinned: false,
                    is_draft: false,
                    has_attachments: false,
                    has_html: false,
                    text_body: 'Body text',
                    attachments: [],
                  },
                ],
                drafts: [],
              });
            }
            case '/api/v1/mail/messages':
              return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
            case '/api/v1/mail/follow-ups/counts':
              return ok({ due_count: 0, waiting_count: 0 });
            case '/api/v1/mail/follow-ups':
              return ok({ due: [], waiting: [], due_count: 0, waiting_count: 0 });
            case '/api/v1/mail/snoozes/counts':
              return ok({ conversation_count: 0, message_count: 0 });
            case '/api/v1/mail/drafts/view':
              return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
            case '/api/v1/mail/scheduled':
              return ok({ items: [], has_more: false, next_cursor: null, total_count: 0 });
            case '/api/v1/mail/outbox':
              return ok({ items: [] });
            case '/api/v1/mail/remote-image-senders':
              return ok({ items: [] });
            case '/api/v1/mail/vips':
              return ok({ items: [] });
            case '/api/v1/mail/folders/suggestions':
              return ok({ suggested: [], recent: [] });
            default:
              return ok({});
          }
        },
      ),
      POST: jest.fn((path: string, init?: { body?: unknown }) => {
        if (path === '/api/v1/mail/messages/actions') {
          if (rejectNextDeleteNetwork) {
            rejectNextDeleteNetwork = false;
            return Promise.reject(new Error('Network request failed'));
          }
          actionPosts.push(init?.body);
          const body = (init?.body ?? {}) as {
            action?: string;
            message_ids?: string[];
            conversation_ids?: string[];
            folder_id?: string;
          };
          if (body.action === 'delete') {
            const deletedMsgs = new Set(body.message_ids ?? []);
            const deletedConvs = new Set(body.conversation_ids ?? []);
            trashConversations = trashConversations.filter(
              (c) => !deletedMsgs.has(c.latest_message_id) && !deletedConvs.has(c.id),
            );
            spamConversations = spamConversations.filter(
              (c) => !deletedMsgs.has(c.latest_message_id) && !deletedConvs.has(c.id),
            );
          }
          return ok({ message_ids: body.message_ids ?? [], moved: [] });
        }
        if (path === '/api/v1/mail/sender-photos') {
          return ok({ items: [] });
        }
        return ok({ message_ids: [], moved: [] });
      }),
      PATCH: jest.fn(() => ok({})),
      DELETE: jest.fn(() =>
        Promise.resolve({ data: undefined, error: undefined, response: new Response(null, { status: 204 }) }),
      ),
    } as unknown as OutpostApiClient;

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false, gcTime: 0 } },
    });

    const view = await render(
      <QueryClientProvider client={queryClient}>
        <SafeAreaProvider
          initialMetrics={{
            frame: { x: 0, y: 0, width: 390, height: 844 },
            insets: { top: 0, right: 0, bottom: 0, left: 0 },
          }}
        >
          <ThemeProvider initialPaletteId="graphite" initialMode="light">
            <AppShell activeRoute="email" onNavigate={jest.fn()}>
              <EmailScreen
                apiClient={apiClient}
                queryClient={queryClient}
                isOffline={false}
              />
            </AppShell>
            <ToastHost />
          </ThemeProvider>
        </SafeAreaProvider>
      </QueryClientProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('email-drawer-toggle')).toBeTruthy();
      });

      // 1. Navigate to Trash folder
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await fireEvent.press(await screen.findByTestId('email-drawer-folder-mfl_trash_1'));

      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_trash_1')).toBeTruthy();
        expect(screen.getByTestId('email-row-thr_trash_mixed')).toBeTruthy();
      });

      // Single swipe permanent delete on a multi-message all-in-Trash conversation opens ConfirmSheet
      await simulateRowPan('email-swipe-pan-thr_trash_1', {
        beginX: 350,
        translationX: -310,
        velocityX: -120,
      });

      expect(await screen.findByTestId('email-permanent-delete-confirm')).toBeTruthy();
      expect(screen.getByTestId('email-permanent-delete-confirm-grab-handle')).toBeTruthy();
      expect(screen.getByText('Delete conversation permanently?')).toBeTruthy();
      expect(actionPosts).toHaveLength(0);

      // Canceling leaves item untouched with zero API calls
      await fireEvent.press(screen.getByTestId('email-permanent-delete-confirm-cancel'));
      expect(screen.queryByTestId('email-permanent-delete-confirm')).toBeNull();
      expect(actionPosts).toHaveLength(0);
      expect(screen.getByTestId('email-row-thr_trash_1')).toBeTruthy();

      // Confirming via swipe tray button sends conversation_ids + folder_id (never only latest_message_id)
      await simulateRowPan('email-swipe-pan-thr_trash_1', {
        beginX: 280,
        translationX: -120,
        velocityX: -120,
      });
      await fireEvent.press(await screen.findByTestId('email-swipe-action-thr_trash_1-delete'));
      await fireEvent.press(await screen.findByTestId('email-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toEqual([
          { action: 'delete', conversation_ids: ['thr_trash_1'], folder_id: 'mfl_trash_1' },
        ]);
      });
      await waitFor(() => {
        expect(screen.queryByTestId('email-row-thr_trash_1')).toBeNull();
      });

      // Mixed Inbox+Trash conversation also sends conversation_ids + folder_id (server deletes only Trash copy)
      await simulateRowPan('email-swipe-pan-thr_trash_mixed', {
        beginX: 350,
        translationX: -310,
        velocityX: -120,
      });
      await fireEvent.press(await screen.findByTestId('email-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toHaveLength(2);
        expect(actionPosts[1]).toEqual({
          action: 'delete',
          conversation_ids: ['thr_trash_mixed'],
          folder_id: 'mfl_trash_1',
        });
      });

      // 2. Opening a Trash conversation and tapping Delete permanently in the reader also requires ConfirmSheet (single confirmation)
      await fireEvent.press(screen.getByTestId('email-row-thr_trash_2'));
      const readerDeleteBtn = await screen.findByTestId('email-reader-slot-trash');
      expect(within(readerDeleteBtn).getByText('Delete permanently')).toBeTruthy();
      await fireEvent.press(readerDeleteBtn);
      expect(await screen.findByTestId('email-permanent-delete-confirm')).toBeTruthy();
      expect(actionPosts).toHaveLength(2);
      await fireEvent.press(screen.getByTestId('email-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toHaveLength(3);
        expect(actionPosts[2]).toEqual({
          action: 'delete',
          conversation_ids: ['thr_trash_2'],
          folder_id: 'mfl_trash_1',
        });
      });

      // 3. Navigate to Spam folder and test bulk permanent delete confirmation + network error handling
      await fireEvent.press(screen.getByTestId('email-drawer-toggle'));
      await fireEvent.press(await screen.findByTestId('email-drawer-folder-mfl_spam_1'));

      await waitFor(() => {
        expect(screen.getByTestId('email-row-thr_spam_1')).toBeTruthy();
        expect(screen.getByTestId('email-row-thr_spam_2')).toBeTruthy();
      });

      // Select both Spam rows
      await fireEvent(screen.getByTestId('email-row-thr_spam_1'), 'longPress');
      await fireEvent.press(screen.getByTestId('email-avatar-thr_spam_2'));
      expect(screen.getByTestId('email-bulk-primary-delete')).toBeTruthy();

      // Tap bulk Delete -> opens ConfirmSheet for 2 conversations, zero API calls yet
      await fireEvent.press(screen.getByTestId('email-bulk-primary-delete'));
      expect(await screen.findByTestId('email-permanent-delete-confirm')).toBeTruthy();
      expect(screen.getByText('Delete 2 conversations permanently?')).toBeTruthy();
      expect(actionPosts).toHaveLength(3);

      // Canceling preserves selection and skips API call
      await fireEvent.press(screen.getByTestId('email-permanent-delete-confirm-cancel'));
      expect(screen.queryByTestId('email-permanent-delete-confirm')).toBeNull();
      expect(actionPosts).toHaveLength(3);
      expect(screen.getByTestId('email-bulk-primary-delete')).toBeTruthy();

      // Network failure during confirmed bulk delete shows error toast, closes sheet, and preserves selection
      rejectNextDeleteNetwork = true;
      await fireEvent.press(screen.getByTestId('email-bulk-primary-delete'));
      await fireEvent.press(await screen.findByTestId('email-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(screen.getByText('Network request failed')).toBeTruthy();
      });
      expect(screen.queryByTestId('email-permanent-delete-confirm')).toBeNull();
      expect(screen.getByTestId('email-bulk-primary-delete')).toBeTruthy();

      // Confirming again succeeds, sends conversation_ids + folder_id, and clears selection
      await fireEvent.press(screen.getByTestId('email-bulk-primary-delete'));
      await fireEvent.press(await screen.findByTestId('email-permanent-delete-confirm-confirm'));
      await waitFor(() => {
        expect(actionPosts).toHaveLength(4);
        expect(actionPosts[3]).toEqual({
          action: 'delete',
          conversation_ids: ['thr_spam_1', 'thr_spam_2'],
          folder_id: 'mfl_spam_1',
        });
      });
      await waitFor(() => {
        expect(screen.queryByTestId('email-bulk-primary-delete')).toBeNull();
      });
    } finally {
      queryClient.clear();
      await view.unmount();
    }
  });
});

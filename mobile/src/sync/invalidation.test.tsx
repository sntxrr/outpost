import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';
import { act, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import { AuthorizedImage, clearAuthorizedImageCache } from '@/core';
import { MAIL_QUERY_KEYS } from '@/screens/email/mail-queries';
import { SEARCH_QUERY_KEYS } from '@/screens/search/search-query';
import {
  getCachedMailConversation,
  getCachedMailMessage,
  openCacheDatabase,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from '@/storage';
import { createNodeSqliteDriver } from '@/storage/node-sqlite-adapter';
import { PersonAvatar } from '@/surfaces';
import { ThemeProvider } from '@/theme';

import {
  createMailCacheInvalidationRegistry,
  defaultQueryKeysForChange,
  invalidateDefaultQueriesForChange,
  invalidateQueriesForChanges,
  invalidateQueriesForOperationalEvent,
  type SyncPillarInvalidationRegistry,
} from './invalidation';

describe('Contacts SSE invalidation & AuthorizedImage cache busting (#1205)', () => {
  beforeEach(() => {
    clearAuthorizedImageCache();
  });

  it('includes Mail, Unified Search, and Calendar photo prefixes in defaultQueryKeysForChange for contacts', () => {
    const keys = defaultQueryKeysForChange({
      seq: 42,
      pillar: 'contacts',
      resource_type: 'contact',
      resource_id: 'cnt_maya',
      op: 'upsert',
    });

    expect(keys).toEqual(
      expect.arrayContaining([
        ['contacts'],
        ['calendar-birthdays'],
        MAIL_QUERY_KEYS.senderPhotosPrefix,
        SEARCH_QUERY_KEYS.senderPhotosPrefix,
        ['calendar', 'attendee-photos'],
      ]),
    );
  });

  it('invalidates Mail, Unified Search, and Calendar sender-photo queries and busts AuthorizedImage cache on Contacts SSE item.changed', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mailPhotoKey = MAIL_QUERY_KEYS.senderPhotos('maya@example.com|msg_1');
    const searchPhotoKey = SEARCH_QUERY_KEYS.senderPhotos('maya@example.com|msg_1');
    const calPhotoKey = ['calendar', 'attendee-photos', 'maya@example.com'] as const;

    queryClient.setQueryData(mailPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });
    queryClient.setQueryData(searchPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });
    queryClient.setQueryData(calPhotoKey, {
      'email:maya@example.com': {
        email: 'maya@example.com',
        contact_id: 'cnt_maya',
        photo_url: '/api/v1/contacts/cnt_maya/photo?v=1',
        source: 'contact',
      },
    });

    const firstPng = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    const updatedJpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0]);
    const callsByUrl: Record<string, number> = {};
    let mayaUpdated = false;

    const fetchMock = jest.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      callsByUrl[url] = (callsByUrl[url] ?? 0) + 1;
      if (url.includes('cnt_maya')) {
        const bytes = mayaUpdated ? updatedJpeg : firstPng;
        const mime = mayaUpdated ? 'image/jpeg' : 'image/png';
        return new Response(bytes, { status: 200, headers: { 'Content-Type': mime } });
      }
      if (url.includes('cnt_newly_uploaded')) {
        if (!mayaUpdated) {
          return new Response('', { status: 404 });
        }
        return new Response(updatedJpeg, { status: 200, headers: { 'Content-Type': 'image/jpeg' } });
      }
      return new Response(firstPng, { status: 200, headers: { 'Content-Type': 'image/png' } });
    }) as unknown as typeof fetch;

    const view = await render(
      <ThemeProvider initialMode="light">
        <AuthorizedImage
          testID="sse-maya-photo"
          uri="/api/v1/contacts/cnt_maya/photo?v=1"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
          fallback={<Text testID="sse-maya-fb">ML</Text>}
        />
        <PersonAvatar
          testID="sse-new-avatar"
          imageTestID="sse-new-avatar-img"
          initialsTestID="sse-new-avatar-initials"
          name="Ada Lovelace"
          email="ada@example.com"
          photoUrl="/api/v1/contacts/cnt_newly_uploaded/photo"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
        />
        <AuthorizedImage
          testID="sse-other-photo"
          uri="/api/v1/contacts/cnt_other/photo?v=1"
          instanceUrl="https://outpost.example.test"
          getAccessToken={async () => 'tok-sse'}
          fetchImpl={fetchMock}
          fallback={<Text testID="sse-other-fb">OT</Text>}
        />
      </ThemeProvider>,
    );

    try {
      await waitFor(() => {
        expect(screen.getByTestId('sse-maya-photo').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
        expect(screen.getByTestId('sse-new-avatar-initials').props.children).toBe('AL');
        expect(screen.getByTestId('sse-other-photo').props.source).toEqual({
          uri: 'data:image/png;base64,iVBORw==',
        });
      });

      // Contacts SSE arrives for Maya (updated photo) and Ada (newly uploaded photo).
      mayaUpdated = true;
      await act(async () => {
        await invalidateQueriesForChanges(queryClient, [
          {
            seq: 43,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_maya',
            op: 'upsert',
          },
          {
            seq: 44,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_newly_uploaded',
            op: 'upsert',
          },
        ]);
      });

      // All three sender/attendee photo query families are invalidated immediately.
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(calPhotoKey)?.isInvalidated).toBe(true);

      // Both changed contact photos re-fetch immediately (even Ada's previously 404'd PersonAvatar latch).
      await waitFor(() => {
        expect(screen.getByTestId('sse-maya-photo').props.source).toEqual({
          uri: 'data:image/jpeg;base64,/9j/4A==',
        });
        expect(screen.getByTestId('sse-new-avatar-img').props.source).toEqual({
          uri: 'data:image/jpeg;base64,/9j/4A==',
        });
      });

      // Unrelated contact stayed cached without redundant network requests.
      expect(callsByUrl['https://outpost.example.test/api/v1/contacts/cnt_other/photo?v=1']).toBe(1);
    } finally {
      await view.unmount();
      queryClient.clear();
    }
  });

  it('evicts contact photo cache through invalidateDefaultQueriesForChange and invalidates photo queries on contacts sync.status', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const mailPhotoKey = MAIL_QUERY_KEYS.senderPhotos('bob@example.com|msg_2');
    const searchPhotoKey = SEARCH_QUERY_KEYS.senderPhotos('bob@example.com|msg_2');
    queryClient.setQueryData(mailPhotoKey, { 'email:bob@example.com': { source: 'contact', photo_url: '/api/v1/contacts/cnt_bob/photo?v=1' } });
    queryClient.setQueryData(searchPhotoKey, { 'email:bob@example.com': { source: 'contact', photo_url: '/api/v1/contacts/cnt_bob/photo?v=1' } });

    try {
      invalidateQueriesForOperationalEvent(queryClient, 'sync.status', { pillar: 'contacts' });
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);

      // Re-seed fresh queries and verify custom-registry helper path (`invalidateDefaultQueriesForChange`) invalidates both.
      queryClient.setQueryData(mailPhotoKey, { 'email:bob@example.com': { source: 'contact', photo_url: '/api/v1/contacts/cnt_bob/photo?v=2' } });
      queryClient.setQueryData(searchPhotoKey, { 'email:bob@example.com': { source: 'contact', photo_url: '/api/v1/contacts/cnt_bob/photo?v=2' } });

      invalidateDefaultQueriesForChange(queryClient, {
        seq: 45,
        pillar: 'contacts',
        resource_type: 'contact',
        resource_id: 'cnt_bob',
        op: 'upsert',
      });
      expect(queryClient.getQueryState(mailPhotoKey)?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(searchPhotoKey)?.isInvalidated).toBe(true);
    } finally {
      queryClient.clear();
    }
  });

  it('deduplicates queryClient.invalidateQueries across large catch-up batches even with custom pillar registries', async () => {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const invalidateSpy = jest.spyOn(queryClient, 'invalidateQueries');
    const seenChangeIds: string[] = [];

    const customRegistry: SyncPillarInvalidationRegistry = {
      mail: (qc, change) => {
        invalidateDefaultQueriesForChange(qc, change);
        seenChangeIds.push(change.resource_id);
      },
      notes: (qc, change) => {
        invalidateDefaultQueriesForChange(qc, change);
        seenChangeIds.push(change.resource_id);
      },
    };

    const changes = [
      ...Array.from({ length: 150 }, (_, i) => ({
        seq: i + 1,
        pillar: 'mail',
        resource_type: 'message',
        resource_id: `msg_${i + 1}`,
        op: 'upsert' as const,
      })),
      ...Array.from({ length: 50 }, (_, i) => ({
        seq: 151 + i,
        pillar: 'notes',
        resource_type: 'note',
        resource_id: `note_${i + 1}`,
        op: 'upsert' as const,
      })),
    ];

    try {
      await invalidateQueriesForChanges(queryClient, changes, customRegistry);

      // Every custom handler still observed every change in order.
      expect(seenChangeIds).toHaveLength(200);
      // Simple queryKey invalidations were coalesced to once per unique key:
      // ['mail'], ['notes'], ['drive'], ['tags'].
      const invalidatedKeys = invalidateSpy.mock.calls.map((call) => call[0]?.queryKey);
      expect(invalidatedKeys).toEqual([['mail'], ['notes'], ['drive'], ['tags']]);
    } finally {
      invalidateSpy.mockRestore();
      queryClient.clear();
    }
  });

  it('reconciles Mail bulk cache tombstones and quietly refreshes inactive Mail caches on foreground delta catch-up (#1322)', async () => {
    const tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mail-invalidation-'));
    const driver = createNodeSqliteDriver();
    const { store: cacheStore } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache.db'),
      driver,
    });
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });

    try {
      await upsertCachedMailConversations(cacheStore, [
        {
          threadId: 'thr_single_del',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Single message to delete',
          latestAt: '2026-12-20T10:00:00.000Z',
        },
        {
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Multi-message thread',
          latestAt: '2026-12-20T10:05:00.000Z',
          detail: {
            id: 'thr_multi_del',
            account_id: 'acc_1',
            messages: [
              { id: 'msg_keep', folder_id: 'fld_inbox' },
              { id: 'msg_drop', folder_id: 'fld_inbox' },
            ],
          },
        },
      ]);
      await upsertCachedMailMessages(cacheStore, [
        {
          messageId: 'msg_single_del',
          threadId: 'thr_single_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
        },
        {
          messageId: 'msg_keep',
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:05:00.000Z',
        },
        {
          messageId: 'msg_drop',
          threadId: 'thr_multi_del',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:02:00.000Z',
        },
      ]);

      let mailTabActive = false;
      const refreshes: {
        readonly threadIds: readonly string[];
        readonly messageIds: readonly string[];
      }[] = [];

      const mailCache = createMailCacheInvalidationRegistry({
        cacheStore,
        isMailTabActive: () => mailTabActive,
        onInactiveMailRefresh: async ({ threadIds, messageIds }) => {
          refreshes.push({ threadIds: [...threadIds], messageIds: [...messageIds] });
        },
      });

      // 1. Inactive Mail tab receives server `mail_message` delete tombstones + upserts.
      await invalidateQueriesForChanges(
        queryClient,
        [
          { seq: 1, pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_single_del', op: 'delete' },
          { seq: 2, pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_drop', op: 'delete' },
          { seq: 3, pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_new_1', op: 'upsert' },
          { seq: 4, pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_new_1', op: 'upsert' },
        ],
        mailCache.registry,
      );
      await mailCache.waitForIdle();

      // Single-message thread disappears completely when its only message is deleted!
      expect(await getCachedMailMessage(cacheStore, 'msg_single_del')).toBeNull();
      expect(await getCachedMailConversation(cacheStore, 'thr_single_del')).toBeNull();
      // Multi-message thread immediately prunes deleted msg_drop and queues thr_multi_del for refetch!
      expect(await getCachedMailMessage(cacheStore, 'msg_drop')).toBeNull();
      const keptConv = await getCachedMailConversation<unknown, { messages: { id: string }[] }>(
        cacheStore,
        'thr_multi_del',
      );
      expect(keptConv?.detail?.messages.map((m) => m.id)).toEqual(['msg_keep']);

      // Coalesced to one quiet inactive refresh with deduplicated IDs.
      expect(refreshes).toEqual([
        { threadIds: ['thr_multi_del'], messageIds: ['msg_new_1'] },
      ]);

      // 2. When Mail tab IS active, quiet inactive refresher does NOT run (active queries handle it).
      mailTabActive = true;
      await invalidateQueriesForChanges(
        queryClient,
        [
          { seq: 6, pillar: 'mail', resource_type: 'mail_message', resource_id: 'msg_active_1', op: 'upsert' },
        ],
        mailCache.registry,
      );
      await mailCache.waitForIdle();
      expect(refreshes).toHaveLength(1);

      mailCache.dispose();
    } finally {
      queryClient.clear();
      await cacheStore.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  });
});

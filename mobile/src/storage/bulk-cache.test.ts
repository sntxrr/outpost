import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import {
  countCachedContacts,
  createDiskFullGuard,
  deleteCachedCalendarEvent,
  deleteCachedCalendarEventsByCalendar,
  deleteCachedCalendarOccurrencesByCalendar,
  deleteCachedCalendarOccurrencesByEvent,
  deleteCachedContacts,
  deleteCachedContactsByAddressBook,
  deleteCachedDriveItems,
  deleteCachedDriveSubtree,
  deleteCachedMailConversations,
  deleteCachedMailConversationsByFolder,
  deleteCachedMailMessages,
  getCachedCalendarEvent,
  getCachedContact,
  getCachedDriveBreadcrumbs,
  getCachedDriveFolderStats,
  getCachedDriveItem,
  getCachedMailConversation,
  getCachedMailMessage,
  getCachedMailSafeHtml,
  isDiskFullError,
  isSafeBlockedMailHtmlDocument,
  listCachedCalendarOccurrences,
  listCachedContacts,
  listCachedDriveChildren,
  listCachedDriveRecent,
  listCachedDriveStarred,
  listCachedMailConversations,
  listCachedMailMessages,
  pruneCachedMailBefore,
  reconcileCachedContacts,
  removeGroupFromCachedContacts,
  replaceCachedCalendarOccurrencesInRange,
  replaceCachedDriveTree,
  runWithDiskFullGuard,
  saveCachedMailSafeHtml,
  setCachedContactGroupMembers,
  upsertCachedCalendarEvents,
  upsertCachedCalendarOccurrences,
  upsertCachedContacts,
  upsertCachedDriveItems,
  upsertCachedMailConversations,
  upsertCachedMailMessages,
} from './bulk-cache';
import { openCacheDatabase } from './cache-db';
import { createNodeSqliteDriver } from './node-sqlite-adapter';
import type { SqliteDatabase, SqliteDatabaseDriver } from './types';

describe('Indexed on-demand bulk cache tables & disk-full guards (cache.db v5, #1313)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-bulk-cache-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('stores and queries Mail conversations, messages, strictly blocked safe HTML, and window pruning', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-bulk.db'),
      driver,
    });

    try {
      await upsertCachedMailConversations(store, [
        {
          threadId: 'thr_recent',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox', 'fld_all'],
          subject: 'Weekly sync',
          latestAt: '2026-12-20T10:00:00.000Z',
          isRead: false,
          isFlagged: true,
          summary: { id: 'thr_recent', subject: 'Weekly sync' },
        },
        {
          threadId: 'thr_old',
          accountId: 'acc_1',
          primaryFolderId: 'fld_archive',
          subject: '2025 receipt',
          latestAt: '2025-10-01T10:00:00.000Z',
          isRead: true,
          summary: { id: 'thr_old', subject: '2025 receipt' },
        },
      ]);

      // Adding detail without isRead/isFlagged preserves previously saved summary_json,
      // folderIds, isRead, and isFlagged (M3).
      await upsertCachedMailConversations(store, [
        {
          threadId: 'thr_recent',
          accountId: 'acc_1',
          detail: { id: 'thr_recent', messages: ['msg_1'] },
        },
      ]);

      const conv = await getCachedMailConversation(store, 'thr_recent');
      expect(conv).toMatchObject({
        threadId: 'thr_recent',
        accountId: 'acc_1',
        primaryFolderId: 'fld_inbox',
        folderIds: ['fld_inbox', 'fld_all'],
        subject: 'Weekly sync',
        isRead: false,
        isFlagged: true,
        summary: { id: 'thr_recent', subject: 'Weekly sync' },
        detail: { id: 'thr_recent', messages: ['msg_1'] },
      });

      // Multi-folder thread lookup finds the thread under BOTH fld_inbox and fld_all (M4).
      const inboxConvs = await listCachedMailConversations(store, {
        accountId: 'acc_1',
        folderId: 'fld_inbox',
      });
      expect(inboxConvs.map((c) => c.threadId)).toEqual(['thr_recent']);
      const allFolderConvs = await listCachedMailConversations(store, {
        accountId: 'acc_1',
        folderId: 'fld_all',
      });
      expect(allFolderConvs.map((c) => c.threadId)).toEqual(['thr_recent']);

      const blockedHtml = {
        messageId: 'msg_1',
        html: '<p>Safe offline body</p>',
        remoteImagesLoaded: false as const,
        securityPolicy: { mode: 'blocked' as const },
      };
      const unsafeRemoteHtml = {
        messageId: 'msg_2',
        html: '<img src="/api/v1/mail/image-proxy?sig=expiring" />',
        remoteImagesLoaded: true,
        securityPolicy: { mode: 'proxy' },
      };

      expect(isSafeBlockedMailHtmlDocument(blockedHtml)).toBe(true);
      expect(isSafeBlockedMailHtmlDocument(unsafeRemoteHtml)).toBe(false);

      await upsertCachedMailMessages(store, [
        {
          messageId: 'msg_1',
          threadId: 'thr_recent',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T10:00:00.000Z',
          summary: { id: 'msg_1' },
          detail: { id: 'msg_1', body_text: 'Hello' },
          safeHtml: blockedHtml,
        },
        {
          messageId: 'msg_2',
          threadId: 'thr_old',
          accountId: 'acc_1',
          folderId: 'fld_archive',
          dateIso: '2025-10-01T10:00:00.000Z',
          summary: { id: 'msg_2' },
          // Deliberately pass unsafe load_remote=true shape to verify runtime guard rejects it.
          safeHtml: unsafeRemoteHtml as unknown as typeof blockedHtml,
        },
      ]);

      expect(await getCachedMailSafeHtml(store, 'msg_1')).toEqual(blockedHtml);
      expect(await getCachedMailSafeHtml(store, 'msg_2')).toBeNull();
      expect(await saveCachedMailSafeHtml(store, 'msg_2', unsafeRemoteHtml)).toBe(false);
      // Mismatched doc.messageId is rejected (L4).
      expect(
        await saveCachedMailSafeHtml(store, 'msg_2', {
          messageId: 'msg_other',
          html: '<p>Wrong message</p>',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        }),
      ).toBe(false);
      expect(
        await saveCachedMailSafeHtml(store, 'msg_2', {
          messageId: 'msg_2',
          html: '<p>Sanitized</p>',
          remoteImagesLoaded: false,
          securityPolicy: { mode: 'blocked' },
        }),
      ).toBe(true);
      expect((await getCachedMailMessage(store, 'msg_2'))?.safeHtml?.html).toBe('<p>Sanitized</p>');

      // Partial message upsert preserves isRead/isFlagged (M3) and explicit safeHtml: null clears HTML (L4).
      await upsertCachedMailMessages(store, [
        {
          messageId: 'msg_1',
          threadId: 'thr_recent',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          isRead: true,
          isFlagged: true,
        },
      ]);
      await upsertCachedMailMessages(store, [
        {
          messageId: 'msg_1',
          threadId: 'thr_recent',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          safeHtml: null,
        },
      ]);
      const updatedMsg1 = await getCachedMailMessage(store, 'msg_1');
      expect(updatedMsg1?.isRead).toBe(true);
      expect(updatedMsg1?.isFlagged).toBe(true);
      expect(updatedMsg1?.safeHtml).toBeNull();

      expect(
        (await listCachedMailMessages(store, { threadId: 'thr_recent', order: 'asc' })).map(
          (m) => m.messageId,
        ),
      ).toEqual(['msg_1']);

      // Prune strictly older than 2026-01-01 removes old message & conversation while keeping recent ones.
      const pruned = await pruneCachedMailBefore(
        store,
        'acc_1',
        Date.parse('2026-01-01T00:00:00.000Z'),
      );
      expect(pruned).toEqual({ deletedMessages: 1, deletedConversations: 1 });
      expect(await getCachedMailMessage(store, 'msg_2')).toBeNull();
      expect(await getCachedMailConversation(store, 'thr_old')).toBeNull();
      expect(await getCachedMailMessage(store, 'msg_1')).not.toBeNull();

      expect(await deleteCachedMailMessages(store, ['msg_1'])).toBe(1);
      expect(await deleteCachedMailConversations(store, ['thr_recent'])).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('stores Calendar ±1y occurrences with range overlap queries and never evicts past events outside replaced window', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'calendar-bulk.db'),
      driver,
    });

    try {
      await upsertCachedCalendarOccurrences(store, [
        {
          eventId: 'evt_past',
          calendarId: 'cal_work',
          startIso: '2025-03-10T09:00:00.000Z',
          endIso: '2025-03-10T10:00:00.000Z',
          payload: { id: 'evt_past', summary: '2025 kickoff' },
          etag: '"e1"',
        },
        {
          eventId: 'evt_dec_stale',
          calendarId: 'cal_work',
          startIso: '2026-12-20T14:00:00.000Z',
          endIso: '2026-12-20T15:00:00.000Z',
          payload: { id: 'evt_dec_stale', summary: 'Stale meeting' },
        },
        {
          eventId: 'evt_multiday_deleted',
          calendarId: 'cal_work',
          startIso: '2026-11-28T00:00:00.000Z',
          endIso: '2026-12-03T00:00:00.000Z',
          allDay: true,
          payload: { id: 'evt_multiday_deleted', summary: 'Deleted multi-day spanning into Dec' },
        },
        {
          eventId: 'evt_future',
          calendarId: 'cal_personal',
          startIso: '2027-08-15T12:00:00.000Z',
          endIso: '2027-08-15T13:00:00.000Z',
          payload: { id: 'evt_future', summary: 'Summer trip' },
        },
      ]);

      // Refreshing December 2026 replaces stale Dec event without evicting 2025 past event or 2027 future event!
      const replaced = await replaceCachedCalendarOccurrencesInRange(
        store,
        [
          {
            eventId: 'evt_dec_fresh',
            calendarId: 'cal_work',
            startIso: '2026-12-22T16:00:00.000Z',
            endIso: '2026-12-22T17:00:00.000Z',
            payload: { id: 'evt_dec_fresh', summary: 'Fresh meeting' },
          },
        ],
        {
          rangeStartMs: Date.parse('2026-12-01T00:00:00.000Z'),
          rangeEndMs: Date.parse('2027-01-01T00:00:00.000Z'),
        },
      );
      expect(replaced).toEqual({ writtenCount: 1, stoppedOnDiskFull: false });

      const decItems = await listCachedCalendarOccurrences(store, {
        startMs: Date.parse('2026-12-01T00:00:00.000Z'),
        endMs: Date.parse('2027-01-01T00:00:00.000Z'),
      });
      expect(decItems.map((e) => e.eventId)).toEqual(['evt_dec_fresh']);

      const allItems = await listCachedCalendarOccurrences(store, {
        startMs: Date.parse('2025-01-01T00:00:00.000Z'),
        endMs: Date.parse('2028-01-01T00:00:00.000Z'),
      });
      expect(allItems.map((e) => e.eventId)).toEqual(['evt_past', 'evt_dec_fresh', 'evt_future']);

      const workOnly = await listCachedCalendarOccurrences(store, {
        startMs: Date.parse('2025-01-01T00:00:00.000Z'),
        endMs: Date.parse('2028-01-01T00:00:00.000Z'),
        calendarIds: ['cal_work'],
      });
      expect(workOnly.map((e) => e.eventId)).toEqual(['evt_past', 'evt_dec_fresh']);

      // Explicit empty calendarIds (all calendars hidden) returns [] instead of unfiltered results (L3).
      expect(
        await listCachedCalendarOccurrences(store, {
          startMs: Date.parse('2025-01-01T00:00:00.000Z'),
          endMs: Date.parse('2028-01-01T00:00:00.000Z'),
          calendarIds: [],
        }),
      ).toEqual([]);

      // Full event documents
      await upsertCachedCalendarEvents(store, [
        {
          eventId: 'evt_dec_fresh',
          calendarId: 'cal_work',
          payload: { id: 'evt_dec_fresh', description: 'Bring slides' },
          etag: '"ev2"',
        },
      ]);
      expect(await getCachedCalendarEvent(store, 'evt_dec_fresh')).toMatchObject({
        eventId: 'evt_dec_fresh',
        calendarId: 'cal_work',
        payload: { id: 'evt_dec_fresh', description: 'Bring slides' },
        etag: '"ev2"',
      });

      expect(await deleteCachedCalendarOccurrencesByEvent(store, 'evt_past')).toBe(1);
      expect(await deleteCachedCalendarOccurrencesByCalendar(store, 'cal_work')).toBe(1);
      expect(await deleteCachedCalendarEvent(store, 'evt_dec_fresh')).toBe(1);
      expect(await deleteCachedCalendarEventsByCalendar(store, 'cal_work')).toBe(0);
    } finally {
      await store.close();
    }
  });

  it('stores Contacts bulk metadata, preserves fresh details on same etag, invalidates details on etag change, and supports sort/group filters', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'contacts-bulk.db'),
      driver,
    });

    try {
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_maya',
          addressBookId: 'ab_1',
          displayName: 'Maya Lin',
          firstName: 'Maya',
          lastName: 'Lin',
          groupIds: ['grp_team'],
          summary: { id: 'cnt_maya', display_name: 'Maya Lin' },
          detail: { id: 'cnt_maya', notes: 'Architect' },
          etag: '"c1"',
        },
        {
          contactId: 'cnt_ada',
          addressBookId: 'ab_1',
          displayName: 'Ada Lovelace',
          firstName: 'Ada',
          lastName: 'Lovelace',
          groupIds: ['grp_team', 'grp_vip'],
          summary: { id: 'cnt_ada', display_name: 'Ada Lovelace' },
          etag: '"c2"',
        },
        {
          contactId: 'cnt_zoe',
          addressBookId: 'ab_2',
          displayName: 'Zoe Adams',
          firstName: 'Zoe',
          lastName: 'Adams',
          summary: { id: 'cnt_zoe', display_name: 'Zoe Adams' },
          etag: '"c3"',
        },
      ]);

      // Re-upserting summary with SAME etag keeps detail_json intact.
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_maya',
          addressBookId: 'ab_1',
          displayName: 'Maya Lin',
          firstName: 'Maya',
          lastName: 'Lin',
          summary: { id: 'cnt_maya', display_name: 'Maya Lin' },
          etag: '"c1"',
        },
      ]);
      expect((await getCachedContact(store, 'cnt_maya'))?.detail).toEqual({
        id: 'cnt_maya',
        notes: 'Architect',
      });

      // Re-upserting summary with CHANGED etag clears stale detail_json until refetched.
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_maya',
          addressBookId: 'ab_1',
          displayName: 'Maya Lin',
          firstName: 'Maya',
          lastName: 'Lin',
          summary: { id: 'cnt_maya', display_name: 'Maya Lin' },
          etag: '"c1-v2"',
        },
      ]);
      expect((await getCachedContact(store, 'cnt_maya'))?.detail).toBeNull();

      // Re-upserting summary WITHOUT an etag clears stale detail_json (L8).
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_maya',
          addressBookId: 'ab_1',
          displayName: 'Maya Lin',
          firstName: 'Maya',
          lastName: 'Lin',
          summary: { id: 'cnt_maya', display_name: 'Maya Lin' },
          detail: { id: 'cnt_maya', notes: 'Fresh detail' },
          etag: '"c1-v2"',
        },
      ]);
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_maya',
          addressBookId: 'ab_1',
          displayName: 'Maya Lin',
          firstName: 'Maya',
          lastName: 'Lin',
          summary: { id: 'cnt_maya', display_name: 'Maya Lin' },
        },
      ]);
      expect((await getCachedContact(store, 'cnt_maya'))?.detail).toBeNull();

      expect(await countCachedContacts(store)).toBe(3);
      expect(await countCachedContacts(store, 'ab_1')).toBe(2);

      expect((await listCachedContacts(store, { sort: 'first' })).map((c) => c.contactId)).toEqual([
        'cnt_ada',
        'cnt_maya',
        'cnt_zoe',
      ]);
      expect((await listCachedContacts(store, { sort: 'last' })).map((c) => c.contactId)).toEqual([
        'cnt_zoe',
        'cnt_maya',
        'cnt_ada',
      ]);
      expect(
        (await listCachedContacts(store, { addressBookId: 'ab_1', groupId: 'grp_vip' })).map(
          (c) => c.contactId,
        ),
      ).toEqual(['cnt_ada']);

      expect(await deleteCachedContacts(store, ['cnt_ada'])).toBe(1);
      expect(await deleteCachedContactsByAddressBook(store, 'ab_1')).toBe(1);
      expect(await countCachedContacts(store)).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('stores full Drive tree metadata, computes breadcrumbs & folder stats, sorts listings locally, and deletes subtrees', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'drive-bulk.db'),
      driver,
    });

    try {
      await replaceCachedDriveTree(store, [
        {
          itemId: 'fld_projects',
          parentId: null,
          kind: 'folder',
          name: 'Projects',
          path: 'Projects',
          modifiedAt: '2026-12-10T00:00:00.000Z',
          item: { id: 'fld_projects', kind: 'folder', name: 'Projects' },
        },
        {
          itemId: 'fld_2026',
          parentId: 'fld_projects',
          kind: 'folder',
          name: '2026',
          path: 'Projects/2026',
          modifiedAt: '2026-12-12T00:00:00.000Z',
          item: { id: 'fld_2026', kind: 'folder', name: '2026' },
        },
        {
          itemId: 'fil_spec',
          parentId: 'fld_2026',
          kind: 'file',
          name: 'Spec.pdf',
          path: 'Projects/2026/Spec.pdf',
          mimeType: 'application/pdf',
          sizeBytes: 2048,
          starred: true,
          modifiedAt: '2026-12-20T00:00:00.000Z',
          etag: '"e-spec"',
          writeEtag: '"w-spec"',
          item: { id: 'fil_spec', kind: 'file', name: 'Spec.pdf' },
        },
        {
          itemId: 'fil_hidden',
          parentId: 'fld_projects',
          kind: 'file',
          name: '.DS_Store',
          path: 'Projects/.DS_Store',
          hidden: true,
          sizeBytes: 64,
          modifiedAt: '2026-12-21T00:00:00.000Z',
          item: { id: 'fil_hidden', kind: 'file', name: '.DS_Store', hidden: true },
        },
        {
          itemId: 'fil_root_note',
          parentId: null,
          kind: 'file',
          name: 'README.md',
          path: 'README.md',
          mimeType: 'text/markdown',
          sizeBytes: 512,
          modifiedAt: '2026-12-19T00:00:00.000Z',
          item: { id: 'fil_root_note', kind: 'file', name: 'README.md' },
        },
      ]);

      // Root children: folders first, then files.
      const rootChildren = await listCachedDriveChildren(store, { parentId: null });
      expect(rootChildren.map((i) => i.itemId)).toEqual(['fld_projects', 'fil_root_note']);

      // Hidden filtering respected.
      const projectsDefault = await listCachedDriveChildren(store, { parentId: 'fld_projects' });
      expect(projectsDefault.map((i) => i.itemId)).toEqual(['fld_2026']);
      const projectsWithHidden = await listCachedDriveChildren(store, {
        parentId: 'fld_projects',
        showHidden: true,
      });
      expect(projectsWithHidden.map((i) => i.itemId)).toEqual(['fld_2026', 'fil_hidden']);

      // Recent (files only, newest first) & Starred.
      expect((await listCachedDriveRecent(store)).map((i) => i.itemId)).toEqual([
        'fil_spec',
        'fil_root_note',
      ]);
      expect((await listCachedDriveStarred(store)).map((i) => i.itemId)).toEqual(['fil_spec']);

      // Breadcrumbs walk parent_id up to root, and return [] if an ancestor is missing (L9).
      expect(await getCachedDriveBreadcrumbs(store, 'fld_2026')).toEqual([
        { id: 'fld_projects', name: 'Projects', path: 'Projects' },
        { id: 'fld_2026', name: '2026', path: 'Projects/2026' },
      ]);
      await upsertCachedDriveItems(store, [
        {
          itemId: 'fld_orphan',
          parentId: 'fld_missing_ancestor',
          kind: 'folder',
          name: 'Orphan',
          path: 'Missing/Orphan',
          item: { id: 'fld_orphan', kind: 'folder', name: 'Orphan' },
        },
        // Sibling with same ASCII letters in lowercase to prove case-sensitive subtree delete (L1).
        {
          itemId: 'fld_projects_lower',
          parentId: null,
          kind: 'folder',
          name: 'projects',
          path: 'projects',
          item: { id: 'fld_projects_lower', kind: 'folder', name: 'projects' },
        },
        {
          itemId: 'fil_projects_lower',
          parentId: 'fld_projects_lower',
          kind: 'file',
          name: 'keep.txt',
          path: 'projects/keep.txt',
          item: { id: 'fil_projects_lower', kind: 'file', name: 'keep.txt' },
        },
      ]);
      expect(await getCachedDriveBreadcrumbs(store, 'fld_orphan')).toEqual([]);

      // Derived folder stats match #1284 contract (with & without hidden items).
      const statsDefault = await getCachedDriveFolderStats(store, ['fld_projects', 'fld_2026']);
      expect(statsDefault.get('fld_projects')).toMatchObject({
        itemCount: 1,
        hasSubfolders: true,
      });
      expect(statsDefault.get('fld_2026')).toMatchObject({
        itemCount: 1,
        hasSubfolders: false,
      });
      const statsHidden = await getCachedDriveFolderStats(store, ['fld_projects'], {
        showHidden: true,
      });
      expect(statsHidden.get('fld_projects')?.itemCount).toBe(2);

      // Subtree delete removes `Projects/` + descendants without touching `projects/keep.txt` (L1) or root README.
      expect(await deleteCachedDriveSubtree(store, 'fld_projects')).toBe(4);
      expect(await getCachedDriveItem(store, 'fil_spec')).toBeNull();
      expect(await getCachedDriveItem(store, 'fil_projects_lower')).not.toBeNull();
      expect(await getCachedDriveItem(store, 'fil_root_note')).not.toBeNull();

      // Missing parent row with no pathPrefix still walks nested descendants via parent_id BFS (L1).
      await upsertCachedDriveItems(store, [
        {
          itemId: 'fld_grandchild',
          parentId: 'fld_orphan',
          kind: 'file',
          name: 'nested.txt',
          path: 'Missing/Orphan/nested.txt',
          item: { id: 'fld_grandchild' },
        },
      ]);
      expect(await deleteCachedDriveSubtree(store, 'fld_missing_ancestor')).toBe(2);
      expect(await getCachedDriveItem(store, 'fld_orphan')).toBeNull();
      expect(await getCachedDriveItem(store, 'fld_grandchild')).toBeNull();

      await upsertCachedDriveItems(store, [
        {
          itemId: 'fil_extra',
          parentId: null,
          kind: 'file',
          name: 'Extra.txt',
          path: 'Extra.txt',
          item: { id: 'fil_extra' },
        },
      ]);
      expect(await deleteCachedDriveItems(store, ['fil_extra'])).toBe(1);
    } finally {
      await store.close();
    }
  });

  it('detects disk-full errors, halts subsequent chunked bulk writes cleanly, and rethrows non-disk-full errors', async () => {
    expect(isDiskFullError(Object.assign(new Error('SQLITE_FULL: database or disk is full'), { errcode: 13 }))).toBe(true);
    expect(isDiskFullError(Object.assign(new Error('write failed'), { code: 'ENOSPC' }))).toBe(true);
    expect(
      isDiskFullError(
        new Error('wrapper', {
          cause: Object.assign(new Error('android.database.sqlite.SQLiteFullException'), {
            code: 'SQLITE_FULL',
          }),
        }),
      ),
    ).toBe(true);
    expect(isDiskFullError(Object.assign(new Error('SQLITE_BUSY: locked'), { errcode: 5 }))).toBe(
      false,
    );

    const onDiskFull = jest.fn();
    const guard = createDiskFullGuard({ onDiskFull });

    // Non-disk-full errors must NEVER be swallowed.
    await expect(
      runWithDiskFullGuard(async () => {
        throw Object.assign(new Error('SQLITE_BUSY'), { code: 'SQLITE_BUSY' });
      }),
    ).rejects.toThrow('SQLITE_BUSY');

    // Simulate SQLITE_FULL occurring on the 2nd transaction chunk during a bulk write.
    const baseDriver = createNodeSqliteDriver();
    let txCounter = 0;
    const flakyDriver: SqliteDatabaseDriver = {
      async open(filePath: string): Promise<SqliteDatabase> {
        const inner = await baseDriver.open(filePath);
        return {
          path: inner.path,
          exec: (sql) => inner.exec(sql),
          run: (sql, params) => inner.run(sql, params),
          getFirst: (sql, params) => inner.getFirst(sql, params),
          getAll: (sql, params) => inner.getAll(sql, params),
          close: () => inner.close(),
          async transaction(fn) {
            txCounter += 1;
            // Tx 1 is initial schema creation; tx 2 is chunk 1; tx 3 fails with SQLITE_FULL.
            if (txCounter === 3) {
              throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
                errcode: 13,
              });
            }
            return inner.transaction(fn);
          },
        };
      },
      deleteFile: (filePath) => baseDriver.deleteFile(filePath),
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'disk-full.db'),
      driver: flakyDriver,
    });

    try {
      const items = Array.from({ length: 6 }, (_, i) => ({
        itemId: `fil_${i}`,
        parentId: null,
        kind: 'file' as const,
        name: `File-${i}.txt`,
        path: `File-${i}.txt`,
        item: { id: `fil_${i}` },
      }));

      const writeRes = await upsertCachedDriveItems(store, items, {
        chunkSize: 2,
        diskFullGuard: guard,
      });
      expect(writeRes).toEqual({ writtenCount: 2, stoppedOnDiskFull: true });
      expect(guard.isDiskFull()).toBe(true);
      expect(onDiskFull).toHaveBeenCalledTimes(1);

      // Subsequent guarded writes short-circuit without touching SQLite again.
      const txBeforeShortCircuit = txCounter;
      const skipped = await upsertCachedContacts(
        store,
        [
          {
            contactId: 'cnt_skip',
            addressBookId: 'ab_1',
            summary: { id: 'cnt_skip' },
          },
        ],
        { diskFullGuard: guard },
      );
      expect(skipped).toEqual({ writtenCount: 0, stoppedOnDiskFull: true });
      expect(txCounter).toBe(txBeforeShortCircuit);

      guard.reset();
      expect(guard.isDiskFull()).toBe(false);
    } finally {
      await store.close();
    }
  });

  it('uses chunked generation-marker replaces that preserve prior Drive tree and Calendar rows if disk fills mid-refresh (M5)', async () => {
    const baseDriver = createNodeSqliteDriver();
    let failNextTx = false;
    let txCount = 0;
    const flakyDriver: SqliteDatabaseDriver = {
      async open(filePath: string): Promise<SqliteDatabase> {
        const inner = await baseDriver.open(filePath);
        return {
          path: inner.path,
          exec: (sql) => inner.exec(sql),
          run: (sql, params) => inner.run(sql, params),
          getFirst: (sql, params) => inner.getFirst(sql, params),
          getAll: (sql, params) => inner.getAll(sql, params),
          close: () => inner.close(),
          async transaction(fn) {
            txCount += 1;
            if (failNextTx) {
              failNextTx = false;
              throw Object.assign(new Error('SQLITE_FULL: database or disk is full'), {
                errcode: 13,
              });
            }
            return inner.transaction(fn);
          },
        };
      },
      deleteFile: (filePath) => baseDriver.deleteFile(filePath),
      fileSizeBytes: (filePath) => baseDriver.fileSizeBytes(filePath),
    };

    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'chunked-replace.db'),
      driver: flakyDriver,
    });

    try {
      // Seed initial Drive tree.
      await replaceCachedDriveTree(
        store,
        [
          {
            itemId: 'fil_old_keep',
            parentId: null,
            kind: 'file',
            name: 'Keep.txt',
            path: 'Keep.txt',
            item: { id: 'fil_old_keep' },
          },
        ],
        { chunkSize: 1 },
      );

      // Simulate disk-full on the sweep/second chunk -> prior item is NOT wiped!
      const guard = createDiskFullGuard();
      const txBefore = txCount;
      failNextTx = true;
      const aborted = await replaceCachedDriveTree(
        store,
        [
          {
            itemId: 'fil_new_1',
            parentId: null,
            kind: 'file',
            name: 'New1.txt',
            path: 'New1.txt',
            item: { id: 'fil_new_1' },
          },
          {
            itemId: 'fil_new_2',
            parentId: null,
            kind: 'file',
            name: 'New2.txt',
            path: 'New2.txt',
            item: { id: 'fil_new_2' },
          },
        ],
        { chunkSize: 1, diskFullGuard: guard },
      );
      expect(aborted.stoppedOnDiskFull).toBe(true);
      expect(await getCachedDriveItem(store, 'fil_old_keep')).not.toBeNull();

      // Successful chunked replace uses multiple transactions (chunk1 + chunk2 + sweep) and removes old generation.
      guard.reset();
      const txBeforeOk = txCount;
      const ok = await replaceCachedDriveTree(
        store,
        [
          {
            itemId: 'fil_new_1',
            parentId: null,
            kind: 'file',
            name: 'New1.txt',
            path: 'New1.txt',
            item: { id: 'fil_new_1' },
          },
          {
            itemId: 'fil_new_2',
            parentId: null,
            kind: 'file',
            name: 'New2.txt',
            path: 'New2.txt',
            item: { id: 'fil_new_2' },
          },
        ],
        { chunkSize: 1, diskFullGuard: guard },
      );
      expect(ok).toEqual({ writtenCount: 2, stoppedOnDiskFull: false });
      expect(txCount - txBeforeOk).toBe(3); // 2 chunk upserts + 1 old-generation sweep
      expect(txBefore).toBeGreaterThan(0);
      expect(await getCachedDriveItem(store, 'fil_old_keep')).toBeNull();
      expect(await getCachedDriveItem(store, 'fil_new_1')).not.toBeNull();
      expect(await getCachedDriveItem(store, 'fil_new_2')).not.toBeNull();
    } finally {
      await store.close();
    }
  });

  it('merges multi-folder thread links, filters cached Mail by folderIds/excludeFolderIds/isFlagged, deletes by folder, and rejects forged remote-image proxy URLs', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'mail-filters.db'),
      driver,
    });

    try {
      await upsertCachedMailConversations(store, [
        {
          threadId: 'thr_multi',
          accountId: 'acc_1',
          primaryFolderId: 'fld_inbox',
          folderIds: ['fld_inbox'],
          subject: 'Multi-folder thread',
          latestAt: '2026-12-20T12:00:00.000Z',
          isRead: false,
          isFlagged: true,
          summary: { id: 'thr_multi' },
        },
        {
          threadId: 'thr_trash',
          accountId: 'acc_1',
          primaryFolderId: 'fld_trash',
          folderIds: ['fld_trash'],
          subject: 'Trashed thread',
          latestAt: '2026-12-20T11:00:00.000Z',
          isRead: true,
          isFlagged: true,
          summary: { id: 'thr_trash' },
        },
      ]);

      // Merging folderIds preserves fld_inbox while adding fld_archive.
      await upsertCachedMailConversations(store, [
        {
          threadId: 'thr_multi',
          accountId: 'acc_1',
          folderIds: ['fld_archive'],
          mergeFolderIds: true,
        },
      ]);

      const merged = await getCachedMailConversation(store, 'thr_multi');
      expect(merged?.folderIds).toEqual(expect.arrayContaining(['fld_inbox', 'fld_archive']));
      expect(
        (await listCachedMailConversations(store, { folderIds: ['fld_inbox', 'fld_other'] })).map(
          (c) => c.threadId,
        ),
      ).toEqual(['thr_multi']);
      expect(
        (await listCachedMailConversations(store, { folderIds: ['fld_archive'] })).map(
          (c) => c.threadId,
        ),
      ).toEqual(['thr_multi']);

      // Unified Starred / All Mail filters exclude Trash/Spam folders.
      expect(
        (
          await listCachedMailConversations(store, {
            isFlagged: true,
            excludeFolderIds: ['fld_trash'],
          })
        ).map((c) => c.threadId),
      ).toEqual(['thr_multi']);

      await upsertCachedMailMessages(store, [
        {
          messageId: 'msg_inbox_1',
          threadId: 'thr_multi',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          dateIso: '2026-12-20T12:00:00.000Z',
          isFlagged: true,
        },
        {
          messageId: 'msg_trash_1',
          threadId: 'thr_trash',
          accountId: 'acc_1',
          folderId: 'fld_trash',
          dateIso: '2026-12-20T11:00:00.000Z',
          isFlagged: true,
        },
      ]);

      expect(
        (
          await listCachedMailMessages(store, {
            isFlagged: true,
            excludeFolderIds: ['fld_trash'],
          })
        ).map((m) => m.messageId),
      ).toEqual(['msg_inbox_1']);

      // Forged blocked doc with signed remote-image proxy URL is strictly rejected.
      const forgedProxyDoc = {
        messageId: 'msg_inbox_1',
        html: '<img src="/api/v1/mail/remote-image?u=abc&sig=deadbeef" />',
        remoteImagesLoaded: false as const,
        securityPolicy: { mode: 'blocked' as const },
      };
      expect(isSafeBlockedMailHtmlDocument(forgedProxyDoc)).toBe(false);
      expect(await saveCachedMailSafeHtml(store, 'msg_inbox_1', forgedProxyDoc)).toBe(false);

      // Deleting by folder removes folder-only conversations while keeping multi-folder ones intact.
      expect(await deleteCachedMailConversationsByFolder(store, 'fld_trash')).toBe(1);
      expect(await getCachedMailConversation(store, 'thr_trash')).toBeNull();
      expect(await deleteCachedMailConversationsByFolder(store, 'fld_archive')).toBe(0);
      expect((await getCachedMailConversation(store, 'thr_multi'))?.folderIds).toEqual([
        'fld_inbox',
      ]);
    } finally {
      await store.close();
    }
  });

  it('reconciles deleted contacts, updates group memberships, and strips deleted groups cleanly (#1326)', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'contacts-reconcile.db'),
      driver,
    });

    try {
      await upsertCachedContacts(store, [
        {
          contactId: 'cnt_keep',
          addressBookId: 'ab_1',
          displayName: 'Ada Lovelace',
          firstName: 'Ada',
          lastName: 'Lovelace',
          groupIds: ['grp_1'],
          summary: { id: 'cnt_keep', display_name: 'Ada Lovelace' },
          etag: 'e1',
        },
        {
          contactId: 'cnt_drop',
          addressBookId: 'ab_1',
          displayName: 'Deleted Person',
          firstName: 'Deleted',
          lastName: 'Person',
          groupIds: ['grp_1'],
          summary: { id: 'cnt_drop', display_name: 'Deleted Person' },
          etag: 'e2',
        },
        {
          contactId: 'cnt_other_book',
          addressBookId: 'ab_2',
          displayName: 'Grace Hopper',
          firstName: 'Grace',
          lastName: 'Hopper',
          groupIds: ['grp_2'],
          summary: { id: 'cnt_other_book', display_name: 'Grace Hopper' },
          etag: 'e3',
        },
      ]);

      // Scoped reconciliation removes only stale contacts in ab_1.
      const scoped = await reconcileCachedContacts(store, ['cnt_keep'], { addressBookId: 'ab_1' });
      expect(scoped).toEqual({ deletedCount: 1, stoppedOnDiskFull: false });
      expect(await getCachedContact(store, 'cnt_drop')).toBeNull();
      expect(await getCachedContact(store, 'cnt_keep')).not.toBeNull();
      expect(await getCachedContact(store, 'cnt_other_book')).not.toBeNull();

      // Set group membership adds grp_vip to cnt_keep and preserves grp_1.
      const groupSet = await setCachedContactGroupMembers(store, 'grp_vip', ['cnt_keep'], {
        addressBookId: 'ab_1',
      });
      expect(groupSet).toEqual({ updatedCount: 1, stoppedOnDiskFull: false });
      expect((await getCachedContact(store, 'cnt_keep'))?.groupIds).toEqual(
        expect.arrayContaining(['grp_1', 'grp_vip']),
      );

      // Stripping deleted group removes only that group ID across all books.
      const stripped = await removeGroupFromCachedContacts(store, 'grp_1');
      expect(stripped).toEqual({ updatedCount: 1, stoppedOnDiskFull: false });
      expect((await getCachedContact(store, 'cnt_keep'))?.groupIds).toEqual(['grp_vip']);
      expect((await getCachedContact(store, 'cnt_other_book'))?.groupIds).toEqual(['grp_2']);
    } finally {
      await store.close();
    }
  });
});

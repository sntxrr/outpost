import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';

import {
  composeInvalidationRegistries,
  createPreferencesInvalidationRegistry,
  createSearchIndexInvalidationRegistry,
  defaultQueryKeysForChange,
  invalidateQueriesForChanges,
} from '../sync';
import {
  CACHE_SCHEMA_VERSION,
  MAX_RECENT_OPENED_ITEMS,
  MAX_RECENT_SEARCHES,
  buildFts5MatchQuery,
  clearRecentActivity,
  clearRecentOpenedItems,
  clearRecentSearches,
  evictCalendarSearchItems,
  evictCalendarSearchItemsByCalendar,
  evictContactSearchItems,
  evictDriveSearchItems,
  evictMailSearchItems,
  evictOfflineNotes,
  evictTaskSearchItems,
  evictTaskSearchItemsByColumn,
  getOfflineNoteText,
  listRecentOpenedItems,
  listRecentSearches,
  openCacheDatabase,
  openMobileStorage,
  reconcileSearchIndexForSyncChanges,
  recordRecentOpenedItem,
  recordRecentSearch,
  removeRecentOpenedItem,
  removeRecentSearch,
  searchCalendarOffline,
  searchContactsOffline,
  searchDriveOffline,
  searchMailOffline,
  searchNotesOffline,
  searchOfflineUnified,
  searchTasksOffline,
  touchOfflineNoteOpened,
  upsertCalendarEventsFromDocuments,
  upsertCalendarOccurrences,
  upsertCalendarSearchItems,
  upsertContactFromDetail,
  upsertContactSearchItems,
  upsertContactsFromSummaries,
  upsertDriveItemsFromListing,
  upsertMailConversationsFromSummaries,
  upsertMailMessagesFromSummaries,
  upsertMailSearchItems,
  upsertNotesOfflineText,
  upsertTaskSearchItems,
  upsertTasksFromResources,
} from './index';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';

describe('Wave 2 offline FTS5 search index & recent activity (cache.db v3)', () => {
  let tempDir: string;
  let roots: StorageRootPaths;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-search-'));
    roots = {
      persistentBaseDir: path.join(tempDir, 'persistent'),
      cacheBaseDir: path.join(tempDir, 'caches'),
      handoffBaseDir: path.join(tempDir, 'handoff'),
    };
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('bumps CACHE_SCHEMA_VERSION to 5 and triggers clean cache-only rebuild from v4 without touching durable.db', async () => {
    expect(CACHE_SCHEMA_VERSION).toBe(5);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const v4 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
      cacheSchemaVersion: 4,
    });
    try {
      await v4.durable.enqueuePendingChange({
        id: 'chg_durable_v4_survives',
        itemKey: 'mail:draft_1',
        entityType: 'mail_draft',
        entityId: 'draft_1',
        action: 'mail.send',
        payload: { subject: 'Must survive cache v4->v5 rebuild' },
        idempotencyKey: 'idem-v4-v5',
      });
      await v4.cache.setSyncCursor('55');
    } finally {
      await v4.close();
    }

    const v5 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
    });
    try {
      expect(v5.cacheRebuiltOnOpen).toBe(true);
      expect(v5.previousCacheSchemaVersion).toBe(4);
      expect(v5.cache.schemaVersion).toBe(5);
      expect(await v5.cache.getSyncCursor()).toBeNull();
      expect((await v5.durable.getPendingChangeById('chg_durable_v4_survives'))?.id).toBe(
        'chg_durable_v4_survives',
      );

      const tables = await v5.cache.withDatabase(async (db) => {
        const rows = await db.getAll<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
        );
        return rows.map((row) => row.name);
      });
      expect(tables).toEqual(
        expect.arrayContaining([
          'mail_search_items',
          'mail_search_fts',
          'notes_offline_text',
          'notes_search_fts',
          'drive_search_items',
          'drive_search_fts',
          'automatic_cache_entries',
          'contacts_search_items',
          'contacts_search_fts',
          'calendar_search_items',
          'calendar_search_fts',
          'tasks_search_items',
          'tasks_search_fts',
          'recent_searches',
          'recent_opened_items',
          'mail_cached_conversations',
          'mail_cached_conversation_folders',
          'mail_cached_messages',
          'calendar_cached_occurrences',
          'calendar_cached_events',
          'contacts_cached_items',
          'drive_cached_items',
        ]),
      );

      // Verify `last_opened_ms` column exists on `notes_offline_text`, persists across
      // re-upserts, and governs LRU eviction (never-opened oldest-modified first, then
      // least-recently-opened first).
      await upsertNotesOfflineText(v5.cache, [
        {
          noteId: 'nte_old_opened',
          title: 'Old Opened',
          name: 'old-opened.md',
          path: 'Notes/old-opened.md',
          content: 'a'.repeat(100),
          modifiedAt: '2026-01-01T00:00:00.000Z',
        },
        {
          noteId: 'nte_mid_never',
          title: 'Mid Never',
          name: 'mid-never.md',
          path: 'Notes/mid-never.md',
          content: 'b'.repeat(100),
          modifiedAt: '2026-06-01T00:00:00.000Z',
        },
        {
          noteId: 'nte_new_opened_earlier',
          title: 'New Opened Earlier',
          name: 'new-opened-earlier.md',
          path: 'Notes/new-opened-earlier.md',
          content: 'c'.repeat(100),
          modifiedAt: '2026-12-01T00:00:00.000Z',
        },
      ]);

      expect(await touchOfflineNoteOpened(v5.cache, 'nte_old_opened', 2_000)).toBe(true);
      expect(await touchOfflineNoteOpened(v5.cache, 'nte_new_opened_earlier', 1_000)).toBe(true);
      expect(await touchOfflineNoteOpened(v5.cache, 'nte_missing', 3_000)).toBe(false);

      // Re-upserting without lastOpenedMs preserves existing last_opened_ms.
      await upsertNotesOfflineText(v5.cache, [
        {
          noteId: 'nte_old_opened',
          title: 'Old Opened Updated',
          name: 'old-opened.md',
          path: 'Notes/old-opened.md',
          content: 'a'.repeat(100),
          modifiedAt: '2026-01-02T00:00:00.000Z',
        },
      ]);
      expect((await getOfflineNoteText(v5.cache, 'nte_old_opened'))?.lastOpenedMs).toBe(2_000);

      // Evicting to 100 bytes drops never-opened first (`nte_mid_never`), then least-recently-opened
      // (`nte_new_opened_earlier`), protecting the most recently opened note (`nte_old_opened`).
      const evicted = await upsertNotesOfflineText(v5.cache, [], { maxBytes: 100 });
      expect(evicted.evictedIds).toEqual(['nte_mid_never', 'nte_new_opened_earlier']);
      expect(await getOfflineNoteText(v5.cache, 'nte_old_opened')).not.toBeNull();
    } finally {
      await v5.close();
    }
  });

  it('rebuilds cache.db if a required FTS5 table is missing on open', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    for (const table of ['mail_search_fts', 'calendar_search_fts', 'tasks_search_fts'] as const) {
      const first = await openCacheDatabase({ dbPath: cachePath, driver });
      try {
        await first.store.setSyncCursor('12');
        await first.store.withDatabase(async (db) => {
          await db.exec(`DROP TABLE ${table}`);
        });
      } finally {
        await first.store.close();
      }

      const reopened = await openCacheDatabase({ dbPath: cachePath, driver });
      try {
        expect(reopened.rebuilt).toBe(true);
        expect(await reopened.store.getSyncCursor()).toBeNull();
        const hasTable = await reopened.store.withDatabase(async (db) => {
          const row = await db.getFirst<{ name: string }>(
            `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
            [table],
          );
          return row?.name ?? null;
        });
        expect(hasTable).toBe(table);
      } finally {
        await reopened.store.close();
      }
    }
  });

  it('indexes Email metadata with diacritic-folded FTS5 queries, filters, and safe query sanitization', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_cafe',
          threadId: 'thr_cafe',
          accountId: 'acc_work',
          folderId: 'fld_inbox',
          subject: 'Café résumé review — Q4',
          senderName: 'Renée Müller',
          senderAddress: 'renee.muller@studio-nord.example',
          snippet: 'Attached are the latest notes.',
          date: '2026-12-19T12:00:00.000Z',
          isRead: false,
          isStarred: true,
          hasAttachments: true,
        },
        {
          messageId: 'msg_invoice',
          threadId: 'thr_invoice',
          accountId: 'acc_personal',
          folderId: 'fld_archive',
          subject: 'Invoice #8841 — Studio Nord',
          senderName: 'Billing Desk',
          senderAddress: 'billing@studio-nord.example',
          snippet: 'Payment due next Friday.',
          date: '2026-12-18T09:30:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ]);

      // Diacritic-folded ASCII query matches accented subject and sender name.
      const cafeHits = await searchMailOffline(store, 'cafe resume');
      expect(cafeHits.map((h) => h.messageId)).toEqual(['msg_cafe']);
      expect(cafeHits[0]).toMatchObject({
        messageId: 'msg_cafe',
        threadId: 'thr_cafe',
        accountId: 'acc_work',
        folderId: 'fld_inbox',
        isRead: false,
        isStarred: true,
        hasAttachments: true,
      });

      const senderHits = await searchMailOffline(store, 'renee muller');
      expect(senderHits.map((h) => h.messageId)).toEqual(['msg_cafe']);

      // Matches both messages; subject+sender match (`msg_invoice`) ranks above sender-only match (`msg_cafe`).
      const domainHits = await searchMailOffline(store, 'studio-nord.example');
      expect(domainHits.map((h) => h.messageId)).toEqual(['msg_invoice', 'msg_cafe']);

      // Filters narrow results accurately.
      expect(
        (await searchMailOffline(store, 'studio-nord', { unreadOnly: true })).map((h) => h.messageId),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { starredOnly: true })).map((h) => h.messageId),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { hasAttachmentsOnly: true })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_cafe']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { accountId: 'acc_personal' })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_invoice']);
      expect(
        (await searchMailOffline(store, 'studio-nord', { folderId: 'fld_archive' })).map(
          (h) => h.messageId,
        ),
      ).toEqual(['msg_invoice']);

      // FTS5 operator / punctuation characters never throw syntax errors.
      expect(buildFts5MatchQuery('   --- !!!   ')).toBeNull();
      expect(await searchMailOffline(store, 'NOT (OR) "café"* : ^')).toEqual([]);
      expect(await searchMailOffline(store, '---')).toEqual([]);

      // Updating an existing message reindexes FTS5 text cleanly.
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_cafe',
          threadId: 'thr_cafe',
          accountId: 'acc_work',
          folderId: 'fld_inbox',
          subject: 'Updated agenda',
          senderName: 'Renée Müller',
          senderAddress: 'renee.muller@studio-nord.example',
          date: '2026-12-19T12:00:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: true,
        },
      ]);
      expect(await searchMailOffline(store, 'cafe')).toEqual([]);
      expect((await searchMailOffline(store, 'agenda')).map((h) => h.messageId)).toEqual([
        'msg_cafe',
      ]);

      // Explicit eviction removes both base row and FTS5 entry.
      expect(await evictMailSearchItems(store, ['msg_cafe'])).toBe(1);
      expect(await searchMailOffline(store, 'agenda')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('enforces bounded mail retention cap by evicting oldest messages from both table and FTS5', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailSearchItems(
        store,
        [
          {
            messageId: 'msg_old_1',
            threadId: 'thr_1',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr vintage oldest report',
            senderName: 'Alice',
            senderAddress: 'alice@example.test',
            date: '2026-12-01T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_mid_2',
            threadId: 'thr_2',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr mid report',
            senderName: 'Bob',
            senderAddress: 'bob@example.test',
            date: '2026-12-10T10:00:00.000Z',
            isRead: true,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_new_3',
            threadId: 'thr_3',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr newest report',
            senderName: 'Carol',
            senderAddress: 'carol@example.test',
            date: '2026-12-19T10:00:00.000Z',
            isRead: false,
            isStarred: false,
            hasAttachments: false,
          },
          {
            messageId: 'msg_newest_4',
            threadId: 'thr_4',
            accountId: 'acc_1',
            folderId: 'fld_inbox',
            subject: 'Zephyr latest dispatch',
            senderName: 'Dan',
            senderAddress: 'dan@example.test',
            date: '2026-12-19T15:00:00.000Z',
            isRead: false,
            isStarred: true,
            hasAttachments: false,
          },
        ],
        { maxMailItems: 2 },
      );

      const hits = await searchMailOffline(store, 'zephyr');
      expect(hits.map((h) => h.messageId).sort()).toEqual(['msg_new_3', 'msg_newest_4']);
      expect(await searchMailOffline(store, 'vintage')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('indexes Contacts fields (names, org, emails, phones, groups) and preserves detail emails/phones on unchanged summary hydration', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertContactFromDetail(
        store,
        {
          id: 'cnt_jose',
          address_book_id: 'ab_work',
          display_name: 'José Álvarez',
          first_name: 'José',
          last_name: 'Álvarez',
          organization: 'Fjord & Co.',
          email: 'jose@fjord.example',
          phone: '+1 (415) 555-0192',
          etag: '"cnt_jose-1"',
          details: [
            { kind: 'EMAIL', value: 'jose@fjord.example' },
            { kind: 'EMAIL', value: 'jalvarez@alt-mail.example' },
            { kind: 'TEL', value: '+1 (415) 555-0192' },
            { kind: 'TEL', value: '+34 612 345 678' },
          ],
        },
        { groupIds: ['grp_design', 'grp_eu'] },
      );

      // Re-hydrating list summary with the SAME etag keeps secondary detail emails/phones and adds groupId context.
      await upsertContactsFromSummaries(
        store,
        [
          {
            id: 'cnt_jose',
            address_book_id: 'ab_work',
            display_name: 'José Álvarez',
            first_name: 'José',
            last_name: 'Álvarez',
            organization: 'Fjord & Co.',
            email: 'jose@fjord.example',
            phone: '+1 (415) 555-0192',
            etag: '"cnt_jose-1"',
          },
        ],
        { groupId: 'grp_leads' },
      );

      // Diacritic-folded name, org, secondary email, formatted phone, digits-only phone, and group filter all match.
      expect((await searchContactsOffline(store, 'jose alvarez')).map((h) => h.contactId)).toEqual([
        'cnt_jose',
      ]);
      expect((await searchContactsOffline(store, 'fjord')).map((h) => h.contactId)).toEqual([
        'cnt_jose',
      ]);
      expect((await searchContactsOffline(store, 'alt-mail')).map((h) => h.contactId)).toEqual([
        'cnt_jose',
      ]);
      expect((await searchContactsOffline(store, '555-0192')).map((h) => h.contactId)).toEqual([
        'cnt_jose',
      ]);
      expect((await searchContactsOffline(store, '4155550192')).map((h) => h.contactId)).toEqual([
        'cnt_jose',
      ]);
      expect(
        (await searchContactsOffline(store, 'jose', { groupId: 'grp_leads' })).map(
          (h) => h.contactId,
        ),
      ).toEqual(['cnt_jose']);
      expect(
        (await searchContactsOffline(store, 'jose', { addressBookId: 'ab_other' })).map(
          (h) => h.contactId,
        ),
      ).toEqual([]);

      // Hydrating with a NEW etag replaces stale secondary emails so deleted emails never linger.
      await upsertContactsFromSummaries(store, [
        {
          id: 'cnt_jose',
          address_book_id: 'ab_work',
          display_name: 'José Álvarez',
          first_name: 'José',
          last_name: 'Álvarez',
          organization: 'Fjord & Co.',
          email: 'jose@fjord.example',
          phone: '+1 (415) 555-0192',
          etag: '"cnt_jose-2"',
        },
      ]);
      expect(await searchContactsOffline(store, 'alt-mail')).toEqual([]);

      // Explicit eviction removes contact from FTS5.
      expect(await evictContactSearchItems(store, ['cnt_jose'])).toBe(1);
      expect(await searchContactsOffline(store, 'jose')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('hydrates Mail messages/conversations and runs scoped unified offline search across Email and Contacts', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailMessagesFromSummaries(store, [
        {
          id: 'msg_1',
          thread_id: 'thr_1',
          account_id: 'acc_1',
          folder_id: 'fld_inbox',
          subject: 'Solstice planning kickoff',
          from: { name: 'Claire', address: 'claire@solstice.example' },
          snippet: 'See you Monday',
          received_at: '2026-12-19T08:00:00.000Z',
          sort_at: '2026-12-19T08:00:00.000Z',
          is_read: false,
          is_flagged: true,
          has_attachments: false,
        },
      ]);
      await upsertMailConversationsFromSummaries(
        store,
        [
          {
            id: 'thr_2',
            latest_message_id: 'msg_2',
            account_id: 'acc_1',
            subject: 'Solstice catering quote',
            participants: [{ name: 'Bistro', address: 'hello@bistro.example' }],
            snippet: 'Menu attached',
            latest_at: '2026-12-19T09:00:00.000Z',
            sort_at: '2026-12-19T09:00:00.000Z',
            is_read: true,
            is_flagged: false,
            has_attachments: true,
          },
        ],
        { folderId: 'fld_inbox' },
      );
      await upsertContactSearchItems(store, [
        {
          contactId: 'cnt_solstice',
          addressBookId: 'ab_personal',
          displayName: 'Solstice Events',
          organization: 'Solstice Events LLC',
          emails: ['events@solstice.example'],
          phones: ['+1 206 555 0144'],
        },
      ]);
      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_solstice',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Solstice Banquet',
          start: '2026-12-21T18:00:00Z',
          end: '2026-12-21T20:00:00Z',
        },
      ]);
      await upsertTaskSearchItems(store, [
        {
          taskId: 'tsk_solstice',
          taskNumber: 21,
          ref: 'T-21',
          columnId: 'col_inbox',
          title: 'Confirm Solstice menu',
          priority: 'high',
        },
      ]);

      const all = await searchOfflineUnified(store, 'solstice');
      expect(all.mail.map((m) => m.messageId).sort()).toEqual(['msg_1', 'msg_2']);
      expect(all.contacts.map((c) => c.contactId)).toEqual(['cnt_solstice']);
      expect(all.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(all.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);

      const mailOnly = await searchOfflineUnified(store, 'solstice', { scope: 'mail' });
      expect(mailOnly.mail).toHaveLength(2);
      expect(mailOnly.contacts).toEqual([]);
      expect(mailOnly.calendar).toEqual([]);
      expect(mailOnly.tasks).toEqual([]);

      const contactsOnly = await searchOfflineUnified(store, 'solstice', { scope: 'contacts' });
      expect(contactsOnly.mail).toEqual([]);
      expect(contactsOnly.contacts).toHaveLength(1);
      expect(contactsOnly.calendar).toEqual([]);
      expect(contactsOnly.tasks).toEqual([]);

      const calendarOnly = await searchOfflineUnified(store, 'solstice', {
        scope: 'calendar',
        calendar: { calendarId: 'cal_work' },
      });
      expect(calendarOnly.mail).toEqual([]);
      expect(calendarOnly.contacts).toEqual([]);
      expect(calendarOnly.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(calendarOnly.tasks).toEqual([]);

      const tasksOnly = await searchOfflineUnified(store, 'solstice', {
        scope: 'tasks',
        tasks: { highPriority: true },
      });
      expect(tasksOnly.mail).toEqual([]);
      expect(tasksOnly.contacts).toEqual([]);
      expect(tasksOnly.calendar).toEqual([]);
      expect(tasksOnly.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);

      // Empty query with no filters returns empty arrays for all 6 scopes.
      expect(await searchOfflineUnified(store, '   ')).toEqual({
        query: '',
        mail: [],
        contacts: [],
        calendar: [],
        tasks: [],
        notes: [],
        drive: [],
      });

      // Empty query WITH explicit Calendar or Task filters still returns matching hits.
      const calFilterOnly = await searchOfflineUnified(store, '', {
        scope: 'calendar',
        calendar: { calendarId: 'cal_work' },
      });
      expect(calFilterOnly.calendar.map((e) => e.eventId)).toEqual(['evt_solstice']);
      expect(calFilterOnly.mail).toEqual([]);
      expect(calFilterOnly.tasks).toEqual([]);

      const taskFilterOnly = await searchOfflineUnified(store, '', {
        scope: 'tasks',
        tasks: { highPriority: true },
      });
      expect(taskFilterOnly.tasks.map((t) => t.taskId)).toEqual(['tsk_solstice']);
      expect(taskFilterOnly.calendar).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('stores per-device recent searches (max 6) and recently opened items (max 15) inside cache.db and clears on explicit clear, clearCache(), and sign-out', async () => {
    expect(MAX_RECENT_SEARCHES).toBe(6);
    expect(MAX_RECENT_OPENED_ITEMS).toBe(15);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const storage = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      // Blank query is ignored.
      expect(await recordRecentSearch(storage.cache, { query: '   ' })).toBeNull();

      // Insert 8 searches -> retains newest 6.
      for (let i = 1; i <= 8; i += 1) {
        await recordRecentSearch(storage.cache, {
          query: `Query ${i}`,
          scope: i % 2 === 0 ? 'mail' : 'all',
          searchedAt: `2026-12-19T10:00:0${i}.000Z`,
        });
      }
      const afterEight = await listRecentSearches(storage.cache);
      expect(afterEight.map((r) => r.query)).toEqual([
        'Query 8',
        'Query 7',
        'Query 6',
        'Query 5',
        'Query 4',
        'Query 3',
      ]);

      // Re-searching an existing query (case/whitespace variant) deduplicates and bumps to top.
      await recordRecentSearch(storage.cache, {
        query: '  query   4 ',
        scope: 'contacts',
        searchedAt: '2026-12-19T10:01:00.000Z',
      });
      const afterBump = await listRecentSearches(storage.cache);
      expect(afterBump).toHaveLength(6);
      expect(afterBump[0]).toEqual({
        query: 'query 4',
        scope: 'contacts',
        searchedAt: '2026-12-19T10:01:00.000Z',
      });

      // Remove one search and verify explicit clearRecentSearches.
      await removeRecentSearch(storage.cache, 'QUERY 7');
      expect((await listRecentSearches(storage.cache)).map((r) => r.query)).not.toContain(
        'Query 7',
      );
      await clearRecentSearches(storage.cache);
      expect(await listRecentSearches(storage.cache)).toEqual([]);

      // Insert 17 opened items -> retains newest 15.
      for (let i = 1; i <= 17; i += 1) {
        const padded = String(i).padStart(2, '0');
        await recordRecentOpenedItem(storage.cache, {
          pillar: i % 2 === 0 ? 'contacts' : 'mail',
          itemId: `itm_${padded}`,
          title: `Item ${padded}`,
          subtitle: `Sub ${padded}`,
          route: i % 2 === 0 ? `/contacts/${padded}` : `/email/${padded}`,
          metadata: { seq: i },
          openedAt: `2026-12-19T11:00:${padded}.000Z`,
        });
      }
      const recentItems = await listRecentOpenedItems(storage.cache);
      expect(recentItems).toHaveLength(15);
      expect(recentItems[0]?.itemId).toBe('itm_17');
      expect(recentItems[14]?.itemId).toBe('itm_03');

      // Re-opening an older item bumps it to top and updates metadata without duplicating.
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'itm_05',
        title: 'Item 05 Updated',
        subtitle: 'Updated',
        metadata: { seq: 500 },
        openedAt: '2026-12-19T11:05:00.000Z',
      });
      const afterReopen = await listRecentOpenedItems(storage.cache);
      expect(afterReopen).toHaveLength(15);
      expect(afterReopen[0]).toMatchObject({
        pillar: 'mail',
        itemId: 'itm_05',
        title: 'Item 05 Updated',
        metadata: { seq: 500 },
      });

      // Pillar filtering & single-item removal.
      const onlyContacts = await listRecentOpenedItems(storage.cache, { pillar: 'contacts' });
      expect(onlyContacts.every((item) => item.pillar === 'contacts')).toBe(true);
      await removeRecentOpenedItem(storage.cache, 'mail', 'itm_05');
      expect((await listRecentOpenedItems(storage.cache)).map((i) => i.itemId)).not.toContain(
        'itm_05',
      );

      // Explicit Unified Search Clear button wipes both searches and opened items.
      await recordRecentSearch(storage.cache, { query: 'keep before clear' });
      await clearRecentActivity(storage.cache);
      expect(await listRecentSearches(storage.cache)).toEqual([]);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);

      // Re-seed and verify clearCache() wipes both while keeping durable.db intact.
      await storage.durable.enqueuePendingChange({
        id: 'chg_keep_on_clear_cache',
        itemKey: 'mail:draft_keep',
        entityType: 'mail_draft',
        entityId: 'draft_keep',
        action: 'mail.send',
        payload: {},
        idempotencyKey: 'idem-keep-recent',
      });
      await recordRecentSearch(storage.cache, { query: 'before clear cache' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'contacts',
        itemId: 'cnt_1',
        title: 'Maya Lin',
      });
      await storage.clearCache();
      expect(await listRecentSearches(storage.cache)).toEqual([]);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);
      expect((await storage.durable.getPendingChangeById('chg_keep_on_clear_cache'))?.id).toBe(
        'chg_keep_on_clear_cache',
      );

      // Re-seed, clearRecentOpenedItems works independently, and wipeScope() (sign-out) wipes all.
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_99',
        title: 'Thread 99',
      });
      await clearRecentOpenedItems(storage.cache);
      expect(await listRecentOpenedItems(storage.cache)).toEqual([]);

      await recordRecentSearch(storage.cache, { query: 'before signout' });
      await recordRecentOpenedItem(storage.cache, {
        pillar: 'mail',
        itemId: 'msg_signout',
        title: 'Signout thread',
      });
      await storage.wipeScope();
    } finally {
      await storage.close();
    }

    // Reopening after sign-out wipe starts with an empty cache.db.
    const afterSignOut = await openMobileStorage({ roots, scope, driver, filesystem });
    try {
      expect(await listRecentSearches(afterSignOut.cache)).toEqual([]);
      expect(await listRecentOpenedItems(afterSignOut.cache)).toEqual([]);
    } finally {
      await afterSignOut.close();
    }
  });

  it('evicts deleted and moved Email and Contacts rows via sync invalidation while keeping same-parent updates and composed registries intact', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const queryClient = new QueryClient();

    try {
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_delete_me',
          threadId: 'thr_1',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha delete tombstone',
          senderName: 'Alice',
          senderAddress: 'alice@example.test',
          date: '2026-12-19T10:00:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_move_me',
          threadId: 'thr_2',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha moved to trash',
          senderName: 'Bob',
          senderAddress: 'bob@example.test',
          date: '2026-12-19T10:01:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_keep_flag_toggle',
          threadId: 'thr_3',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Alpha stays in inbox',
          senderName: 'Carol',
          senderAddress: 'carol@example.test',
          date: '2026-12-19T10:02:00.000Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_folder',
          threadId: 'thr_4',
          accountId: 'acc_1',
          folderId: 'fld_doomed',
          subject: 'Alpha folder wipe',
          senderName: 'Dan',
          senderAddress: 'dan@example.test',
          date: '2026-12-19T10:03:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
        {
          messageId: 'msg_in_deleted_account',
          threadId: 'thr_5',
          accountId: 'acc_doomed',
          folderId: 'fld_other',
          subject: 'Alpha account wipe',
          senderName: 'Eve',
          senderAddress: 'eve@example.test',
          date: '2026-12-19T10:04:00.000Z',
          isRead: true,
          isStarred: false,
          hasAttachments: false,
        },
      ]);

      await upsertContactSearchItems(store, [
        {
          contactId: 'cnt_delete_me',
          addressBookId: 'ab_1',
          groupIds: ['grp_1'],
          displayName: 'Alpha Contact Deleted',
          emails: ['del@example.test'],
        },
        {
          contactId: 'cnt_move_me',
          addressBookId: 'ab_1',
          groupIds: ['grp_1'],
          displayName: 'Alpha Contact Moved',
          emails: ['move@example.test'],
        },
        {
          contactId: 'cnt_group_member',
          addressBookId: 'ab_1',
          groupIds: ['grp_doomed', 'grp_keep'],
          displayName: 'Alpha Contact Stays',
          emails: ['stay@example.test'],
        },
        {
          contactId: 'cnt_book_deleted',
          addressBookId: 'ab_doomed',
          displayName: 'Alpha Book Wiped',
          emails: ['book@example.test'],
        },
      ]);

      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_delete_me',
        title: 'Alpha delete tombstone',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'contacts',
        itemId: 'cnt_delete_me',
        title: 'Alpha Contact Deleted',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'mail',
        itemId: 'msg_keep_flag_toggle',
        title: 'Alpha stays in inbox',
      });

      queryClient.setQueryData(['mail', 'list'], []);
      queryClient.setQueryData(['contacts', 'list'], []);
      queryClient.setQueryData(['me', 'preferences'], { badge_mode: 'count' });

      const prefEvents: string[] = [];
      const composedRegistry = composeInvalidationRegistries(
        createPreferencesInvalidationRegistry((change) => {
          prefEvents.push(change.resource_id);
        }),
        createSearchIndexInvalidationRegistry(store),
      );

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_delete_me',
            parent_id: 'fld_inbox',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_move_me',
            parent_id: 'fld_trash',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'mail',
            resource_type: 'mail_message',
            resource_id: 'msg_keep_flag_toggle',
            parent_id: 'fld_inbox',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'mail',
            resource_type: 'mail_folder',
            resource_id: 'fld_doomed',
            parent_id: 'acc_1',
            op: 'delete',
          },
          {
            seq: 5,
            pillar: 'mail',
            resource_type: 'mail_account',
            resource_id: 'acc_doomed',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_delete_me',
            parent_id: 'ab_1',
            op: 'delete',
          },
          {
            seq: 7,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_move_me',
            parent_id: 'ab_2',
            op: 'upsert',
          },
          {
            seq: 8,
            pillar: 'contacts',
            resource_type: 'address_book',
            resource_id: 'ab_doomed',
            op: 'delete',
          },
          {
            seq: 9,
            pillar: 'contacts',
            resource_type: 'contact_group',
            resource_id: 'grp_doomed',
            parent_id: 'ab_1',
            op: 'delete',
          },
          {
            seq: 10,
            pillar: 'settings',
            resource_type: 'preferences',
            resource_id: 'prefs',
            op: 'upsert',
          },
        ],
        composedRegistry,
        { cacheStore: store },
      );

      // Only the unchanged-parent mail message and surviving contact remain indexed.
      expect((await searchMailOffline(store, 'alpha')).map((h) => h.messageId)).toEqual([
        'msg_keep_flag_toggle',
      ]);
      const remainingContacts = await searchContactsOffline(store, 'alpha');
      expect(remainingContacts.map((c) => c.contactId)).toEqual(['cnt_group_member']);
      expect(remainingContacts[0]?.groupIds).toEqual(['grp_keep']);
      expect(await searchContactsOffline(store, 'alpha', { groupId: 'grp_doomed' })).toEqual([]);

      // Deleted items were also pruned from recently opened items.
      expect((await listRecentOpenedItems(store)).map((i) => i.itemId)).toEqual([
        'msg_keep_flag_toggle',
      ]);

      // TanStack Query invalidations and composed preferences callback still fired cleanly.
      expect(queryClient.getQueryState(['mail', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['contacts', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['me', 'preferences'])?.isInvalidated).toBe(true);
      expect(prefEvents).toEqual(['prefs']);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('preserves grouped Unified View rows with empty folder_id on sync upserts (Spec #26) and supports offline filter-only Mail search (Spec #31)', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-filter.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertMailConversationsFromSummaries(
        store,
        [
          {
            id: 'thr_unified',
            latest_message_id: 'msg_unified',
            account_id: 'acc_1',
            subject: 'Unified view digest',
            participants: [{ name: 'Sam', address: 'sam@example.test' }],
            snippet: 'Unread summary',
            latest_at: '2026-12-19T10:00:00.000Z',
            sort_at: '2026-12-19T10:00:00.000Z',
            is_read: false,
            is_flagged: true,
            has_attachments: true,
          },
        ],
        { folderId: '' },
      );

      // Ordinary sync upsert carrying parent_id='fld_inbox' must NOT evict the folder_id='' row.
      await reconcileSearchIndexForSyncChanges(store, [
        {
          pillar: 'mail',
          resource_type: 'mail_message',
          resource_id: 'msg_unified',
          parent_id: 'fld_inbox',
          op: 'upsert',
        },
      ]);

      const afterSync = await searchMailOffline(store, 'digest');
      expect(afterSync.map((h) => h.messageId)).toEqual(['msg_unified']);

      // Filter-only offline search (empty text query + unread/starred/attachment filters) returns matches.
      const unreadOnly = await searchMailOffline(store, '', { unreadOnly: true });
      expect(unreadOnly.map((h) => h.messageId)).toEqual(['msg_unified']);

      const starredWithAttachment = await searchMailOffline(store, '', {
        starredOnly: true,
        hasAttachmentsOnly: true,
      });
      expect(starredWithAttachment.map((h) => h.messageId)).toEqual(['msg_unified']);
    } finally {
      await store.close();
    }
  });

  it('indexes Calendar events and occurrences with diacritic-folded FTS5, calendar/date-range filters, and eviction', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-calendar.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertCalendarEventsFromDocuments(
        store,
        [
          {
            id: 'evt_cafe',
            calendar_id: 'cal_work',
            summary: 'Café kickoff & résumé review',
            location: 'Zürich Studio Room B',
            description: 'Review Q4 milestones with the design team.',
            attendees: ['Renée Müller <renee@studio-nord.example>'],
            start: '2026-12-20T14:00:00Z',
            end: '2026-12-20T15:00:00Z',
            wall_start: '2026-12-20T09:00:00',
            wall_end: '2026-12-20T10:00:00',
            timezone: 'America/New_York',
            recurring: false,
            etag: '"evt_cafe-1"',
          },
          {
            id: 'evt_retreat',
            calendar_id: 'cal_personal',
            summary: 'Alpine Retreat',
            location: 'Chamonix',
            description: 'Annual winter cabin stay.',
            attendees: [],
            start: '2026-12-24',
            end: '2026-12-27',
            wall_start: '2026-12-24',
            wall_end: '2026-12-27',
            recurring: false,
            etag: '"evt_retreat-1"',
          },
        ],
        {
          calendarNameById: {
            cal_work: 'Work',
            cal_personal: 'Personal',
          },
        },
      );

      // Re-hydrating evt_cafe via summary/occurrence with the SAME etag keeps richer location/attendees/description.
      await upsertCalendarOccurrences(
        store,
        [
          {
            id: 'evt_cafe',
            calendar_id: 'cal_work',
            summary: 'Café kickoff & résumé review',
            start: '2026-12-20T14:00:00Z',
            end: '2026-12-20T15:00:00Z',
            recurring: false,
            etag: '"evt_cafe-1"',
          },
          {
            id: 'evt_occ_only',
            calendar_id: 'cal_work',
            summary: 'Solstice Sync',
            start: '2026-12-21T16:00:00Z',
            end: '2026-12-21T16:30:00Z',
            recurring: true,
            recurrence_id: '2026-12-21T16:00:00Z',
            etag: '"evt_occ_only-1"',
            occurrence_details: {
              location: 'Boardroom 4',
              description: 'Weekly solstice sync',
              attendees: ['claire@solstice.example'],
            },
          },
          {
            id: 'evt_occ_only',
            calendar_id: 'cal_work',
            summary: 'Solstice Sync',
            start: '2026-12-28T16:00:00Z',
            end: '2026-12-28T16:30:00Z',
            recurring: true,
            recurrence_id: '2026-12-28T16:00:00Z',
            etag: '"evt_occ_only-1"',
            occurrence_details: {
              location: 'Boardroom 4',
              description: 'Weekly solstice sync',
              attendees: ['claire@solstice.example'],
            },
          },
        ],
        { calendarNameById: new Map([['cal_work', 'Work']]) },
      );

      // Diacritic-folded summary, location, attendee, and description queries match.
      expect((await searchCalendarOffline(store, 'cafe resume')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'zurich')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'renee muller')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);
      expect((await searchCalendarOffline(store, 'milestones')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);

      // Multiple cached occurrences with identical text deduplicate to one hit per series.
      const solsticeNoRange = await searchCalendarOffline(store, 'solstice');
      expect(solsticeNoRange.map((h) => h.eventId)).toEqual(['evt_occ_only']);

      // Date range selects the matching cached occurrence in range.
      const solsticeLateDec = await searchCalendarOffline(store, 'solstice', {
        start: '2026-12-27',
        end: '2026-12-30',
        timezone: 'UTC',
      });
      expect(solsticeLateDec).toHaveLength(1);
      expect(solsticeLateDec[0]?.start).toBe('2026-12-28T16:00:00Z');
      expect(solsticeLateDec[0]?.recurrenceId).toBe('2026-12-28T16:00:00Z');

      // Multi-day all-day event overlaps middle day (2026-12-25) and stops before exclusive end (2026-12-27).
      expect(
        (
          await searchCalendarOffline(store, 'retreat', {
            start: '2026-12-25',
            end: '2026-12-26',
            timezone: 'UTC',
          })
        ).map((h) => h.eventId),
      ).toEqual(['evt_retreat']);
      expect(
        await searchCalendarOffline(store, 'retreat', {
          start: '2026-12-27',
          end: '2026-12-28',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Calendar filter + filter-only (empty query) search.
      expect(
        (await searchCalendarOffline(store, '', { calendarId: 'cal_personal' })).map(
          (h) => h.eventId,
        ),
      ).toEqual(['evt_retreat']);
      expect(await searchCalendarOffline(store, '')).toEqual([]);

      // Updating an event replaces FTS5 text cleanly.
      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_cafe',
          calendarId: 'cal_work',
          calendarName: 'Work',
          summary: 'Renamed roadmap sync',
          start: '2026-12-20T14:00:00Z',
          end: '2026-12-20T15:00:00Z',
        },
      ]);
      expect(await searchCalendarOffline(store, 'cafe')).toEqual([]);
      expect((await searchCalendarOffline(store, 'roadmap')).map((h) => h.eventId)).toEqual([
        'evt_cafe',
      ]);

      // Explicit eviction by eventId and by calendarId.
      expect(await evictCalendarSearchItems(store, ['evt_occ_only'])).toBe(2);
      expect(await searchCalendarOffline(store, 'solstice')).toEqual([]);
      expect(await evictCalendarSearchItemsByCalendar(store, 'cal_work')).toBe(1);
      expect(await searchCalendarOffline(store, 'roadmap')).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('expands repeating Calendar events via calendar-primitives/recurrence when filtering offline by date range', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-calendar-recur.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    try {
      await upsertCalendarEventsFromDocuments(store, [
        {
          id: 'evt_weekly_standup',
          calendar_id: 'cal_work',
          summary: 'Engineering Standup',
          start: '2026-01-05T14:00:00Z', // Monday 09:00 America/New_York (EST)
          end: '2026-01-05T14:30:00Z',
          wall_start: '2026-01-05T09:00:00',
          wall_end: '2026-01-05T09:30:00',
          timezone: 'America/New_York',
          recurring: true,
          recurrence: {
            frequency: 'weekly',
            interval: 2,
            weekdays: ['MO', 'WE'],
          },
          etag: '"evt_weekly_standup-1"',
        },
        {
          id: 'evt_monthly_31',
          calendar_id: 'cal_work',
          summary: 'Month-End Close',
          start: '2026-01-31',
          end: '2026-02-01',
          wall_start: '2026-01-31',
          wall_end: '2026-02-01',
          recurring: true,
          recurrence: {
            frequency: 'monthly',
            monthly_by: 'date',
          },
          etag: '"evt_monthly_31-1"',
        },
        {
          id: 'evt_monthly_weekday',
          calendar_id: 'cal_work',
          summary: 'Board Governance',
          start: '2026-01-13T15:00:00Z', // 2nd Tuesday of Jan 2026
          end: '2026-01-13T16:00:00Z',
          wall_start: '2026-01-13T15:00:00',
          wall_end: '2026-01-13T16:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: {
            frequency: 'monthly',
            monthly_by: 'weekday',
          },
          etag: '"evt_monthly_weekday-1"',
        },
        {
          id: 'evt_count_limited',
          calendar_id: 'cal_work',
          summary: 'Onboarding Sprint',
          start: '2026-03-01',
          end: '2026-03-02',
          wall_start: '2026-03-01',
          wall_end: '2026-03-02',
          recurring: true,
          recurrence: {
            frequency: 'daily',
            count: 3,
          },
          etag: '"evt_count_limited-1"',
        },
        {
          id: 'evt_until_limited',
          calendar_id: 'cal_personal',
          summary: 'Guitar Lesson',
          start: '2026-04-02',
          end: '2026-04-03',
          wall_start: '2026-04-02',
          wall_end: '2026-04-03',
          recurring: true,
          recurrence: {
            frequency: 'weekly',
            until: '2026-04-16',
          },
          etag: '"evt_until_limited-1"',
        },
        {
          id: 'evt_yearly_ical',
          calendar_id: 'cal_personal',
          summary: 'Founding Anniversary',
          start: '2024-02-29',
          end: '2024-03-01',
          wall_start: '2024-02-29',
          wall_end: '2024-03-01',
          recurring: true,
          icalendar: 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=YEARLY\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"evt_yearly_ical-1"',
        },
      ]);

      // Bi-weekly MO/WE standup: Jan 5 & 7 (week 0), skip week 1 (Jan 12 & 14), hit week 2 (Jan 19 & 21).
      expect(
        await searchCalendarOffline(store, 'standup', {
          start: '2026-01-12',
          end: '2026-01-16',
          timezone: 'America/New_York',
        }),
      ).toEqual([]);

      const standupJan21 = await searchCalendarOffline(store, 'standup', {
        start: '2026-01-20',
        end: '2026-01-22',
        timezone: 'America/New_York',
      });
      expect(standupJan21).toHaveLength(1);
      expect(standupJan21[0]?.eventId).toBe('evt_weekly_standup');
      expect(standupJan21[0]?.start).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.recurrenceId).toBe('2026-01-21T14:00:00Z');
      expect(standupJan21[0]?.start).not.toMatch(/\.\d+Z$/);
      expect(standupJan21[0]?.recurrenceId).not.toMatch(/\.\d+Z$/);

      // DST check: after US spring-forward (Mar 8, 2026), 09:00 America/New_York is 13:00Z (EDT), not 14:00Z.
      const standupEdt = await searchCalendarOffline(store, 'standup', {
        start: '2026-03-16',
        end: '2026-03-17',
        timezone: 'America/New_York',
      });
      expect(standupEdt).toHaveLength(1);
      expect(standupEdt[0]?.start).toBe('2026-03-16T13:00:00Z');
      expect(standupEdt[0]?.recurrenceId).toBe('2026-03-16T13:00:00Z');

      // Monthly on the 31st skips February and hits March 31.
      expect(
        await searchCalendarOffline(store, 'Month-End', {
          start: '2026-02-01',
          end: '2026-03-01',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      const mar31 = await searchCalendarOffline(store, 'Month-End', {
        start: '2026-03-31',
        end: '2026-04-01',
        timezone: 'UTC',
      });
      expect(mar31).toHaveLength(1);
      expect(mar31[0]?.start).toBe('2026-03-31');

      // Monthly on the 2nd Tuesday hits Feb 10, 2026.
      const febBoard = await searchCalendarOffline(store, 'Governance', {
        start: '2026-02-10',
        end: '2026-02-11',
        timezone: 'UTC',
      });
      expect(febBoard).toHaveLength(1);
      expect(febBoard[0]?.start).toBe('2026-02-10T15:00:00Z');

      // Count-limited daily rule (Mar 1, 2, 3) matches Mar 3 but NOT Mar 4.
      expect(
        (
          await searchCalendarOffline(store, 'Onboarding', {
            start: '2026-03-03',
            end: '2026-03-04',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-03']);
      expect(
        await searchCalendarOffline(store, 'Onboarding', {
          start: '2026-03-04',
          end: '2026-03-10',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Until-limited weekly rule matches Apr 16 (inclusive) but NOT Apr 23.
      expect(
        (
          await searchCalendarOffline(store, 'Guitar', {
            start: '2026-04-16',
            end: '2026-04-17',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-04-16']);
      expect(
        await searchCalendarOffline(store, 'Guitar', {
          start: '2026-04-23',
          end: '2026-04-24',
          timezone: 'UTC',
        }),
      ).toEqual([]);

      // Yearly Feb 29 (parsed from RRULE in icalendar) skips non-leap 2026 and hits leap 2028.
      expect(
        await searchCalendarOffline(store, 'Anniversary', {
          start: '2026-02-01',
          end: '2026-03-05',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      expect(
        (
          await searchCalendarOffline(store, 'Anniversary', {
            start: '2028-02-29',
            end: '2028-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2028-02-29']);

      // Imported BYDAY=-1FR (last Friday of every month) starting 2026-01-30 (5th Friday)
      // hits 2026-02-27 (4th/last Friday of Feb) and 2026-03-27 (4th/last Friday of Mar).
      await upsertCalendarEventsFromDocuments(store, [
        {
          id: 'evt_last_friday',
          calendar_id: 'cal_work',
          summary: 'Last Friday Demo',
          start: '2026-01-30',
          end: '2026-01-31',
          wall_start: '2026-01-30',
          wall_end: '2026-01-31',
          recurring: true,
          icalendar:
            'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nRRULE:FREQ=MONTHLY;BYDAY=-1FR\r\nEND:VEVENT\r\nEND:VCALENDAR',
          etag: '"evt_last_friday-1"',
        },
        // Series with EXDATE (deleted occurrence on Dec 14) and RECURRENCE-ID override (Dec 21 moved to Dec 23).
        {
          id: 'evt_exdate_override',
          calendar_id: 'cal_work',
          summary: 'Weekly Operations Sync',
          start: '2026-12-07T14:00:00Z',
          end: '2026-12-07T15:00:00Z',
          wall_start: '2026-12-07T14:00:00',
          wall_end: '2026-12-07T15:00:00',
          timezone: 'UTC',
          recurring: true,
          recurrence: { frequency: 'weekly', weekdays: ['MO'] },
          icalendar: [
            'BEGIN:VCALENDAR',
            'VERSION:2.0',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'DTSTART:20261207T140000Z',
            'DTEND:20261207T150000Z',
            'RRULE:FREQ=WEEKLY;BYDAY=MO',
            'EXDATE:20261214T140000Z',
            'SUMMARY:Weekly Operations Sync',
            'END:VEVENT',
            'BEGIN:VEVENT',
            'UID:ops-sync@example.test',
            'RECURRENCE-ID:20261221T140000Z',
            'DTSTART:20261223T160000Z',
            'DTEND:20261223T170000Z',
            'SUMMARY:Weekly Operations Sync (Moved)',
            'END:VEVENT',
            'END:VCALENDAR',
          ].join('\r\n'),
          etag: '"evt_exdate_override-1"',
        },
      ]);

      expect(
        (
          await searchCalendarOffline(store, 'Last Friday', {
            start: '2026-02-01',
            end: '2026-03-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-02-27']);
      expect(
        (
          await searchCalendarOffline(store, 'Last Friday', {
            start: '2026-03-01',
            end: '2026-04-01',
            timezone: 'UTC',
          })
        ).map((h) => h.start),
      ).toEqual(['2026-03-27']);

      // Deleted (EXDATE) Dec 14 slot does NOT appear.
      expect(
        await searchCalendarOffline(store, 'Operations Sync', {
          start: '2026-12-14',
          end: '2026-12-15',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      // Original Dec 21 slot overridden by RECURRENCE-ID does NOT appear on Dec 21.
      expect(
        await searchCalendarOffline(store, 'Operations Sync', {
          start: '2026-12-21',
          end: '2026-12-22',
          timezone: 'UTC',
        }),
      ).toEqual([]);
      // Moved override DOES appear on Dec 23 with its original recurrenceId.
      const movedHit = await searchCalendarOffline(store, 'Operations Sync', {
        start: '2026-12-23',
        end: '2026-12-24',
        timezone: 'UTC',
      });
      expect(movedHit).toHaveLength(1);
      expect(movedHit[0]).toMatchObject({
        eventId: 'evt_exdate_override',
        start: '2026-12-23T16:00:00Z',
        recurrenceId: '2026-12-21T14:00:00Z',
        summary: 'Weekly Operations Sync (Moved)',
      });
      // Subsequent normal slot (Dec 28) still expands cleanly.
      const dec28Hit = await searchCalendarOffline(store, 'Operations Sync', {
        start: '2026-12-28',
        end: '2026-12-29',
        timezone: 'UTC',
      });
      expect(dec28Hit).toHaveLength(1);
      expect(dec28Hit[0]?.start).toBe('2026-12-28T14:00:00Z');
    } finally {
      await store.close();
    }
  });

  it('indexes Tasks & Subtasks with diacritic-folded FTS5, T- refs, and all Task filter predicates', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-tasks.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });

    const today = '2026-12-20';

    try {
      await upsertTasksFromResources(
        store,
        [
          {
            id: 'tsk_due_today_high',
            task_number: 7,
            ref: 'T-07',
            column_id: 'col_inbox',
            title: 'Prepare résumé & café menu',
            description: 'Finalize the Q4 deck before the meeting.',
            priority: 'high',
            due_date: '2026-12-20',
            due_time: '15:00',
            has_recurrence: false,
            is_blocked: true,
            tags: ['work/planning', 'urgent'],
            waiting_on: [{ label: 'Renée Müller', target_id: 'cnt_renee' }],
            etag: '"tsk_due_today_high-1"',
            updated_at: '2026-12-19T10:00:00Z',
            subtasks: [
              {
                id: 'tsk_sub_1',
                task_number: 8,
                ref: 'T-08',
                parent_id: 'tsk_due_today_high',
                column_id: 'col_inbox',
                title: 'Print handouts for café',
                description: 'Double-sided color copies',
                priority: 'low',
                due_date: '2026-12-18',
                has_recurrence: false,
                is_blocked: false,
                tags: ['work/planning'],
                etag: '"tsk_sub_1-1"',
                updated_at: '2026-12-19T10:05:00Z',
              },
            ],
          },
          {
            id: 'tsk_done_plain',
            task_number: 12,
            ref: 'T-12',
            column_id: 'col_done',
            title: 'Submit quarterly taxes',
            description: 'Filed electronically.',
            priority: 'medium',
            due_date: '2026-12-15',
            completed_at: '2026-12-15T18:00:00Z',
            has_recurrence: false,
            is_blocked: false,
            tags: ['finance'],
            etag: '"tsk_done_plain-1"',
            updated_at: '2026-12-15T18:00:00Z',
          },
          {
            id: 'tsk_recurring_returned',
            task_number: 14,
            ref: 'T-14',
            column_id: 'col_inbox',
            title: 'Water office ferns',
            description: 'Weekly plant care.',
            priority: 'none',
            due_date: '2026-12-19',
            completed_at: '2026-12-12T10:00:00Z',
            return_date: '2026-12-19', // return_date <= today -> counts as OPEN & OVERDUE!
            has_recurrence: true,
            is_blocked: false,
            tags: ['office'],
            etag: '"tsk_recurring_returned-1"',
            updated_at: '2026-12-12T10:00:00Z',
          },
          {
            id: 'tsk_recurring_sleeping',
            task_number: 15,
            ref: 'T-15',
            column_id: 'col_done',
            title: 'Rotate backup keys',
            description: 'Monthly key rotation.',
            priority: 'high',
            due_date: '2026-12-19',
            completed_at: '2026-12-19T09:00:00Z',
            return_date: '2026-12-25', // return_date > today -> still DONE, not overdue!
            has_recurrence: true,
            is_blocked: false,
            tags: ['security'],
            etag: '"tsk_recurring_sleeping-1"',
            updated_at: '2026-12-19T09:00:00Z',
          },
          {
            id: 'tsk_archived',
            task_number: 16,
            ref: 'T-16',
            column_id: 'col_done',
            title: 'Archived café remodel',
            description: 'Completed last quarter.',
            priority: 'medium',
            completed_at: '2026-10-01T12:00:00Z',
            archived_at: '2026-11-01T12:00:00Z',
            has_recurrence: false,
            is_blocked: false,
            tags: ['work/archive'],
            etag: '"tsk_archived-1"',
            updated_at: '2026-11-01T12:00:00Z',
          },
          {
            id: 'tsk_trashed',
            task_number: 17,
            ref: 'T-17',
            column_id: 'col_inbox',
            title: 'Trashed café draft',
            description: 'Discarded idea.',
            priority: 'high',
            deleted_at: '2026-12-18T12:00:00Z',
            has_recurrence: false,
            is_blocked: false,
            tags: ['work'],
            etag: '"tsk_trashed-1"',
            updated_at: '2026-12-18T12:00:00Z',
          },
        ],
        {
          columnMetaById: {
            col_inbox: { name: 'Inbox', role: 'inbox' },
            col_done: { name: 'Done', role: 'done' },
          },
        },
      );

      // Default search excludes Archive and Trash, matches diacritic-folded title, description, tags, waiting_on, and T- refs (both T-7 and T-07).
      expect(
        (await searchTasksOffline(store, 'cafe', { today })).map((h) => h.taskId).sort(),
      ).toEqual(['tsk_due_today_high', 'tsk_sub_1']);
      expect(
        (await searchTasksOffline(store, 'resume', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);
      expect(
        (await searchTasksOffline(store, 'renee muller', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);
      expect(
        (await searchTasksOffline(store, 'T-7', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);
      expect(
        (await searchTasksOffline(store, 'T-07', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);
      expect(
        (await searchTasksOffline(store, 'T-12', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_done_plain']);

      // Ordinary bare numbers ("7") or "t" must NOT match `task_ref` unless explicitly queried as `T-7`
      // (or actually present in title/tags/description/waiting_on).
      await upsertTaskSearchItems(store, [
        {
          taskId: 'tsk_ref_guard',
          taskNumber: 9,
          ref: 'T-09',
          columnId: 'col_inbox',
          title: 'Pay electric bill',
          description: 'Monthly utility invoice',
          priority: 'low',
          tags: ['home'],
        },
      ]);
      expect(
        (await searchTasksOffline(store, '9', { today })).map((h) => h.taskId),
      ).toEqual([]);
      expect(
        (await searchTasksOffline(store, 't', { today })).map((h) => h.taskId),
      ).not.toContain('tsk_ref_guard');
      expect(
        (await searchTasksOffline(store, 'T-9', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_ref_guard']);
      expect(
        (await searchTasksOffline(store, 'T-09', { today })).map((h) => h.taskId),
      ).toEqual(['tsk_ref_guard']);
      await evictTaskSearchItems(store, ['tsk_ref_guard']);

      // Subtask inherited parentTitle and column metadata.
      const subHit = (await searchTasksOffline(store, 'handouts', { today }))[0];
      expect(subHit).toMatchObject({
        taskId: 'tsk_sub_1',
        parentId: 'tsk_due_today_high',
        parentTitle: 'Prepare résumé & café menu',
        columnId: 'col_inbox',
        columnName: 'Inbox',
        columnRole: 'inbox',
      });

      // Every Task filter predicate works accurately (including filter-only empty query).
      expect(
        (await searchTasksOffline(store, '', { today, dueToday: true })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);

      expect(
        (await searchTasksOffline(store, '', { today, overdue: true })).map((h) => h.taskId).sort(),
      ).toEqual(['tsk_recurring_returned', 'tsk_sub_1']);

      expect(
        (await searchTasksOffline(store, '', { today, highPriority: true }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_due_today_high', 'tsk_recurring_sleeping']);

      expect(
        (await searchTasksOffline(store, '', { today, openOnly: true }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_due_today_high', 'tsk_recurring_returned', 'tsk_sub_1']);

      expect(
        (await searchTasksOffline(store, '', { today, doneOnly: true }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_done_plain', 'tsk_recurring_sleeping']);

      expect(
        (await searchTasksOffline(store, '', { today, blockedOnly: true })).map((h) => h.taskId),
      ).toEqual(['tsk_due_today_high']);

      expect(
        (await searchTasksOffline(store, '', { today, recurringOnly: true }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_recurring_returned', 'tsk_recurring_sleeping']);

      expect(
        (await searchTasksOffline(store, 'cafe', { today, inArchive: true })).map((h) => h.taskId),
      ).toEqual(['tsk_archived']);

      expect(
        (await searchTasksOffline(store, 'cafe', { today, inTrash: true })).map((h) => h.taskId),
      ).toEqual(['tsk_trashed']);

      expect(
        (await searchTasksOffline(store, 'cafe', { today, inArchive: true, inTrash: true }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_archived', 'tsk_trashed']);

      // Nested tag filter (`#work` matches `work/planning`) and Stage (`columnId`) filter.
      expect(
        (await searchTasksOffline(store, '', { today, tag: '#work' })).map((h) => h.taskId).sort(),
      ).toEqual(['tsk_due_today_high', 'tsk_sub_1']);
      expect(
        (await searchTasksOffline(store, '', { today, columnId: 'col_done' }))
          .map((h) => h.taskId)
          .sort(),
      ).toEqual(['tsk_done_plain', 'tsk_recurring_sleeping']);

      // Empty query with no filters returns [].
      expect(await searchTasksOffline(store, '', { today })).toEqual([]);

      // Updating a task reindexes FTS5 cleanly.
      await upsertTaskSearchItems(store, [
        {
          taskId: 'tsk_due_today_high',
          taskNumber: 7,
          ref: 'T-07',
          columnId: 'col_inbox',
          title: 'Renamed launch checklist',
          priority: 'high',
        },
      ]);
      expect((await searchTasksOffline(store, 'resume', { today }))).toEqual([]);
      expect((await searchTasksOffline(store, 'checklist', { today })).map((h) => h.taskId)).toEqual([
        'tsk_due_today_high',
      ]);

      // Explicit eviction by taskId and by columnId.
      expect(await evictTaskSearchItems(store, ['tsk_sub_1'])).toBe(1);
      expect(await searchTasksOffline(store, 'handouts', { today })).toEqual([]);
      expect(await evictTaskSearchItemsByColumn(store, 'col_done')).toBe(3); // done_plain, recurring_sleeping, archived
      expect(await searchTasksOffline(store, 'taxes', { today })).toEqual([]);
    } finally {
      await store.close();
    }
  });

  it('reconciles Calendar and Task tombstones/moves/archives/trash via sync invalidation and invalidates Mail sender-photos on Contacts changes', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache-sync-wave2.db');
    const { store } = await openCacheDatabase({ dbPath: cachePath, driver });
    const queryClient = new QueryClient();

    try {
      // Contacts changes must invalidate Mail sender-photos so updated Contact avatars refresh immediately.
      expect(
        defaultQueryKeysForChange({
          seq: 1,
          pillar: 'contacts',
          resource_type: 'contact',
          resource_id: 'cnt_1',
          op: 'upsert',
        }),
      ).toEqual(
        expect.arrayContaining([['contacts'], ['calendar-birthdays'], ['mail', 'sender-photos']]),
      );

      await upsertCalendarSearchItems(store, [
        {
          eventId: 'evt_delete',
          calendarId: 'cal_1',
          summary: 'Delta event delete',
          start: '2026-12-20T10:00:00Z',
          end: '2026-12-20T11:00:00Z',
          etag: '"evt_delete-1"',
        },
        {
          eventId: 'evt_move',
          calendarId: 'cal_1',
          summary: 'Delta event move',
          start: '2026-12-20T11:00:00Z',
          end: '2026-12-20T12:00:00Z',
          etag: '"evt_move-1"',
        },
        {
          eventId: 'evt_edited',
          calendarId: 'cal_1',
          summary: 'Delta event edited remotely',
          start: '2026-12-20T12:00:00Z',
          end: '2026-12-20T13:00:00Z',
          etag: '"evt_edited-1"',
        },
        {
          eventId: 'evt_keep',
          calendarId: 'cal_1',
          summary: 'Delta event stays',
          start: '2026-12-20T13:00:00Z',
          end: '2026-12-20T14:00:00Z',
          etag: '"evt_keep-1"',
        },
        {
          eventId: 'evt_in_doomed_cal',
          calendarId: 'cal_doomed',
          summary: 'Delta doomed calendar event',
          start: '2026-12-20T14:00:00Z',
          end: '2026-12-20T15:00:00Z',
          etag: '"evt_in_doomed_cal-1"',
        },
        {
          eventId: 'evt_trash_restored',
          calendarId: 'cal_1',
          summary: 'Delta restored from trash',
          start: '2026-12-20T15:00:00Z',
          end: '2026-12-20T16:00:00Z',
          etag: '"evt_trash_restored-1"',
        },
      ]);

      await upsertTaskSearchItems(store, [
        {
          taskId: 'tsk_delete_parent',
          taskNumber: 1,
          ref: 'T-01',
          columnId: 'col_inbox',
          title: 'Delta task delete parent',
          etag: '"tsk_delete_parent-1"',
        },
        {
          taskId: 'tsk_delete_child',
          taskNumber: 2,
          ref: 'T-02',
          parentId: 'tsk_delete_parent',
          columnId: 'col_inbox',
          title: 'Delta task delete child',
          etag: '"tsk_delete_child-1"',
        },
        {
          taskId: 'tsk_archived_remotely',
          taskNumber: 3,
          ref: 'T-03',
          columnId: 'col_done',
          title: 'Delta task archived remotely',
          etag: '"tsk_archived_remotely-1"',
        },
        {
          taskId: 'tsk_keep',
          taskNumber: 4,
          ref: 'T-04',
          columnId: 'col_inbox',
          title: 'Delta task stays fresh',
          etag: '"tsk_keep-1"',
        },
        {
          taskId: 'tsk_in_doomed_col',
          taskNumber: 5,
          ref: 'T-05',
          columnId: 'col_doomed',
          title: 'Delta task doomed stage',
          etag: '"tsk_in_doomed_col-1"',
        },
      ]);

      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_delete',
        title: 'Delta event delete',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_keep',
        title: 'Delta event stays',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'calendar',
        itemId: 'evt_trash_restored',
        title: 'Delta restored from trash',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'tasks',
        itemId: 'tsk_delete_parent',
        title: 'Delta task delete parent',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'tasks',
        itemId: 'tsk_keep',
        title: 'Delta task stays fresh',
      });

      queryClient.setQueryData(['calendar', 'occurrences'], []);
      queryClient.setQueryData(['tasks', 'list'], []);
      queryClient.setQueryData(['tags', 'all'], []);
      queryClient.setQueryData(['mail', 'sender-photos', 'alice@example.test'], { url: '/photo' });

      // Pass ONLY the search-index invalidation registry (without options.cacheStore) to prove
      // createSearchIndexInvalidationRegistry wires calendar & tasks reconciliation directly.
      const registry = createSearchIndexInvalidationRegistry(store);

      await invalidateQueriesForChanges(
        queryClient,
        [
          {
            seq: 1,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_delete',
            parent_id: 'cal_1',
            op: 'delete',
          },
          {
            seq: 2,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_move',
            parent_id: 'cal_2',
            op: 'upsert',
          },
          {
            seq: 3,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_edited',
            parent_id: 'cal_1',
            etag: '"evt_edited-2"',
            op: 'upsert',
          },
          {
            seq: 4,
            pillar: 'calendar',
            resource_type: 'event',
            resource_id: 'evt_keep',
            parent_id: 'cal_1',
            etag: '"evt_keep-1"',
            op: 'upsert',
          },
          {
            seq: 5,
            pillar: 'calendar',
            resource_type: 'calendar',
            resource_id: 'cal_doomed',
            op: 'delete',
          },
          {
            seq: 6,
            pillar: 'calendar',
            resource_type: 'calendar_trash',
            resource_id: 'evt_trash_restored',
            op: 'delete',
          },
          {
            seq: 7,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_delete_parent',
            op: 'delete',
          },
          {
            seq: 8,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_archived_remotely',
            etag: '"tsk_archived_remotely-2"',
            op: 'upsert',
          },
          {
            seq: 9,
            pillar: 'tasks',
            resource_type: 'task',
            resource_id: 'tsk_keep',
            etag: '"tsk_keep-1"',
            op: 'upsert',
          },
          {
            seq: 10,
            pillar: 'tasks',
            resource_type: 'column',
            resource_id: 'col_doomed',
            op: 'delete',
          },
          {
            seq: 11,
            pillar: 'contacts',
            resource_type: 'contact',
            resource_id: 'cnt_photo',
            parent_id: 'ab_1',
            op: 'upsert',
          },
        ],
        registry,
      );

      // `calendar_trash` delete (emitted on restore/purge/empty-trash) must NOT wipe a restored live event.
      expect((await searchCalendarOffline(store, 'delta')).map((h) => h.eventId).sort()).toEqual([
        'evt_keep',
        'evt_trash_restored',
      ]);
      expect(
        (await searchTasksOffline(store, 'delta', { today: '2026-12-20' })).map((h) => h.taskId),
      ).toEqual(['tsk_keep']);

      expect((await listRecentOpenedItems(store)).map((i) => i.itemId).sort()).toEqual([
        'evt_keep',
        'evt_trash_restored',
        'tsk_keep',
      ]);

      expect(queryClient.getQueryState(['calendar', 'occurrences'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['tasks', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['tags', 'all'])?.isInvalidated).toBe(true);
      expect(
        queryClient.getQueryState(['mail', 'sender-photos', 'alice@example.test'])?.isInvalidated,
      ).toBe(true);
    } finally {
      queryClient.clear();
      await store.close();
    }
  });

  it('indexes Mail snippet text, full Note Markdown, and Drive names/paths/tags in cache.db v5 FTS5 and reconciles Notes/Drive tombstones and moves', async () => {
    const driver = createNodeSqliteDriver();
    const { store } = await openCacheDatabase({
      dbPath: path.join(tempDir, 'cache-v4-fts5.db'),
      driver,
    });
    const queryClient = new QueryClient();

    try {
      // 1. Mail snippet FTS5: word "boat" appears ONLY in snippet (not subject or sender).
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_boat',
          threadId: 'thr_boat',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Weekend plans',
          senderName: 'Sam Rivera',
          senderAddress: 'sam@example.test',
          snippet: 'Remember to bring life jackets for the boat on Saturday morning.',
          date: '2026-12-20T09:00:00Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect((await searchMailOffline(store, 'boat')).map((h) => h.messageId)).toEqual([
        'msg_boat',
      ]);

      // Updating snippet replaces FTS tokens cleanly.
      await upsertMailSearchItems(store, [
        {
          messageId: 'msg_boat',
          threadId: 'thr_boat',
          accountId: 'acc_1',
          folderId: 'fld_inbox',
          subject: 'Weekend plans',
          senderName: 'Sam Rivera',
          senderAddress: 'sam@example.test',
          snippet: 'Switched plans to mountain hiking trail.',
          date: '2026-12-20T09:05:00Z',
          isRead: false,
          isStarred: false,
          hasAttachments: false,
        },
      ]);
      expect(await searchMailOffline(store, 'boat')).toEqual([]);
      expect((await searchMailOffline(store, 'hiking')).map((h) => h.messageId)).toEqual([
        'msg_boat',
      ]);

      // 2. Notes FTS5: full body text, tags, paths, and filters.
      await upsertNotesOfflineText(store, [
        {
          noteId: 'nt_harbor',
          title: 'Harbor Maintenance',
          name: 'Harbor Maintenance.md',
          path: 'Notes/Marine/Harbor Maintenance.md',
          relPath: 'Marine/Harbor Maintenance.md',
          parentId: 'fld_marine',
          noteFolderId: 'fld_notes',
          pinned: true,
          tags: ['sailing/rigging', 'ops'],
          content: '# Harbor Maintenance\nInspect the keel bolts and bilge pump before spring launch.',
          etag: '"nt-1"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          noteId: 'nt_delete',
          title: 'Temporary Scratch',
          name: 'Temporary Scratch.md',
          path: 'Notes/Marine/Temporary Scratch.md',
          parentId: 'fld_marine',
          noteFolderId: 'fld_notes',
          pinned: false,
          tags: ['temp'],
          content: 'Disposable note about keel paint.',
          etag: '"nt-2"',
          modifiedAt: '2026-12-19T10:00:00Z',
        },
      ]);

      expect((await searchNotesOffline(store, 'bilge pump')).map((h) => h.noteId)).toEqual([
        'nt_harbor',
      ]);
      expect(
        (await searchNotesOffline(store, '', { tag: 'sailing', pinnedOnly: true })).map(
          (h) => h.noteId,
        ),
      ).toEqual(['nt_harbor']);

      // 3. Drive FTS5: names, paths, tags, extensions, and hidden exclusion.
      await upsertDriveItemsFromListing(store, [
        {
          id: 'fld_marine',
          kind: 'folder',
          name: 'Marine',
          path: 'Projects/Marine',
          size_bytes: 0,
          starred: false,
          hidden: false,
          tags: ['ops'],
        },
        {
          id: 'drv_manual',
          parent_id: 'fld_marine',
          kind: 'file',
          name: 'Outboard-Manual.pdf',
          path: 'Projects/Marine/Outboard-Manual.pdf',
          size_bytes: 4096,
          starred: true,
          hidden: false,
          tags: ['marine/engine'],
          modified_at: '2026-12-20T08:00:00Z',
        },
        {
          id: 'drv_hidden',
          parent_id: 'fld_marine',
          kind: 'file',
          name: '.outboard-secret.pdf',
          path: 'Projects/Marine/.outboard-secret.pdf',
          size_bytes: 128,
          starred: false,
          hidden: true,
          tags: [],
        },
        {
          id: 'drv_move',
          parent_id: 'fld_marine',
          kind: 'file',
          name: 'Rigging-Spec.xlsx',
          path: 'Projects/Marine/Rigging-Spec.xlsx',
          size_bytes: 2048,
          starred: false,
          hidden: false,
          tags: ['rigging'],
        },
      ]);

      // Hidden dotfiles excluded by default, included when includeHidden=true.
      expect((await searchDriveOffline(store, 'outboard')).map((h) => h.itemId)).toEqual([
        'drv_manual',
      ]);
      expect(
        (await searchDriveOffline(store, 'outboard', { includeHidden: true }))
          .map((h) => h.itemId)
          .sort(),
      ).toEqual(['drv_hidden', 'drv_manual']);
      expect(
        (await searchDriveOffline(store, '', { tag: 'marine', starredOnly: true })).map(
          (h) => h.itemId,
        ),
      ).toEqual(['drv_manual']);

      // Unified search covers all 6 scopes including notes & drive.
      const unified = await searchOfflineUnified(store, 'rigging');
      expect(unified.notes.map((n) => n.noteId)).toEqual(['nt_harbor']);
      expect(unified.drive.map((d) => d.itemId)).toEqual(['drv_move']);

      // 4. Delta sync invalidation & tombstones for Notes and Drive:
      await recordRecentOpenedItem(store, {
        pillar: 'notes',
        itemId: 'nt_delete',
        title: 'Temporary Scratch',
      });
      await recordRecentOpenedItem(store, {
        pillar: 'drive',
        itemId: 'drv_manual',
        title: 'Outboard-Manual.pdf',
      });

      queryClient.setQueryData(['notes', 'list'], []);
      queryClient.setQueryData(['drive', 'list'], []);
      const registry = createSearchIndexInvalidationRegistry(store);

      await invalidateQueriesForChanges(
        queryClient,
        [
          // Unpinning a note (`note_pin` delete) toggles `pinned` in place without deleting the note!
          {
            seq: 1,
            pillar: 'notes',
            resource_type: 'note_pin',
            resource_id: 'nt_harbor',
            op: 'delete',
          },
          // Moving `nt_delete` to Trash (`trash_item` upsert) evicts it + its recent item.
          {
            seq: 2,
            pillar: 'drive',
            resource_type: 'trash_item',
            resource_id: 'nt_delete',
            op: 'upsert',
          },
          // Moving `drv_move` to another folder (`parent_id` changed) evicts stale path row.
          {
            seq: 3,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_move',
            parent_id: 'fld_archive',
            op: 'upsert',
          },
          // Deleting `drv_manual` evicts it + its recent item.
          {
            seq: 4,
            pillar: 'drive',
            resource_type: 'item',
            resource_id: 'drv_manual',
            op: 'delete',
          },
        ],
        registry,
      );

      expect((await getOfflineNoteText(store, 'nt_harbor'))?.pinned).toBe(false);
      expect(await getOfflineNoteText(store, 'nt_delete')).toBeNull();
      expect(await searchNotesOffline(store, 'disposable')).toEqual([]);
      expect(await searchDriveOffline(store, 'rigging')).toEqual([]);
      expect(await searchDriveOffline(store, 'outboard')).toEqual([]);
      expect(await listRecentOpenedItems(store)).toEqual([]);
      expect(queryClient.getQueryState(['notes', 'list'])?.isInvalidated).toBe(true);
      expect(queryClient.getQueryState(['drive', 'list'])?.isInvalidated).toBe(true);

      // Clean direct evict helpers also work cleanly.
      expect(await evictOfflineNotes(store, ['nt_harbor'])).toBe(1);
      expect(await evictDriveSearchItems(store, ['fld_marine'])).toBe(1);

      // 5. Moving a Drive file to the Workspace root omits `parent_id` (Go `omitempty`)
      //    and must still evict the stale subfolder entry; deleting an unindexed folder
      //    must cascade-evict nested subfolder notes by derived path prefix.
      await upsertDriveItemsFromListing(store, [
        {
          id: 'drv_to_root',
          parent_id: 'fld_sub',
          kind: 'file',
          name: 'MoveToRoot.pdf',
          path: 'Sub/MoveToRoot.pdf',
          size_bytes: 512,
          starred: false,
          hidden: false,
        },
      ]);
      await upsertNotesOfflineText(store, [
        {
          noteId: 'nt_direct_child',
          title: 'Direct Child',
          name: 'Direct Child.md',
          path: 'Notes/Team/Direct Child.md',
          parentId: 'fld_unindexed_team',
          noteFolderId: 'fld_notes',
          content: 'Direct child note inside deleted folder.',
          etag: '"dc-1"',
          modifiedAt: '2026-12-20T10:00:00Z',
        },
        {
          noteId: 'nt_nested_descendant',
          title: 'Nested Descendant',
          name: 'Nested Descendant.md',
          path: 'Notes/Team/Deep/Nested Descendant.md',
          parentId: 'fld_deep',
          noteFolderId: 'fld_notes',
          content: 'Deeply nested note inside deleted folder.',
          etag: '"nd-1"',
          modifiedAt: '2026-12-20T10:01:00Z',
        },
      ]);

      await reconcileSearchIndexForSyncChanges(store, [
        {
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'drv_to_root',
          // parent_id intentionally omitted (moved to Workspace root)
          op: 'upsert',
        },
        {
          pillar: 'drive',
          resource_type: 'item',
          resource_id: 'fld_unindexed_team',
          op: 'delete',
        },
      ]);

      expect(await searchDriveOffline(store, 'MoveToRoot')).toEqual([]);
      expect(await getOfflineNoteText(store, 'nt_direct_child')).toBeNull();
      expect(await getOfflineNoteText(store, 'nt_nested_descendant')).toBeNull();
    } finally {
      queryClient.clear();
      await store.close();
    }
  });
});

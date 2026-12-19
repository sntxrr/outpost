import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { QueryClient } from '@tanstack/react-query';

import {
  composeInvalidationRegistries,
  createPreferencesInvalidationRegistry,
  createSearchIndexInvalidationRegistry,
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
  evictContactSearchItems,
  evictMailSearchItems,
  listRecentOpenedItems,
  listRecentSearches,
  openCacheDatabase,
  openMobileStorage,
  reconcileSearchIndexForSyncChanges,
  recordRecentOpenedItem,
  recordRecentSearch,
  removeRecentOpenedItem,
  removeRecentSearch,
  searchContactsOffline,
  searchMailOffline,
  searchOfflineUnified,
  upsertContactFromDetail,
  upsertContactSearchItems,
  upsertContactsFromSummaries,
  upsertMailConversationsFromSummaries,
  upsertMailMessagesFromSummaries,
  upsertMailSearchItems,
} from './index';
import {
  createNodeSqliteDriver,
  createNodeStorageFilesystem,
} from './node-sqlite-adapter';
import type { StorageRootPaths } from './paths';

describe('Wave 1 offline FTS5 search index & recent activity (cache.db v2)', () => {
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

  it('bumps CACHE_SCHEMA_VERSION to 2 and triggers clean cache-only rebuild from v1 without touching durable.db', async () => {
    expect(CACHE_SCHEMA_VERSION).toBe(2);

    const driver = createNodeSqliteDriver();
    const filesystem = createNodeStorageFilesystem();
    const scope = { instanceUrl: 'https://outpost.example.test', userId: 'usr_maya' };

    const v1 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
      cacheSchemaVersion: 1,
    });
    try {
      await v1.durable.enqueuePendingChange({
        id: 'chg_durable_v1_survives',
        itemKey: 'mail:draft_1',
        entityType: 'mail_draft',
        entityId: 'draft_1',
        action: 'mail.send',
        payload: { subject: 'Must survive cache v1->v2 rebuild' },
        idempotencyKey: 'idem-v1-v2',
      });
      await v1.cache.setSyncCursor('55');
    } finally {
      await v1.close();
    }

    const v2 = await openMobileStorage({
      roots,
      scope,
      driver,
      filesystem,
    });
    try {
      expect(v2.cacheRebuiltOnOpen).toBe(true);
      expect(v2.previousCacheSchemaVersion).toBe(1);
      expect(v2.cache.schemaVersion).toBe(2);
      expect(await v2.cache.getSyncCursor()).toBeNull();
      expect((await v2.durable.getPendingChangeById('chg_durable_v1_survives'))?.id).toBe(
        'chg_durable_v1_survives',
      );

      const tables = await v2.cache.withDatabase(async (db) => {
        const rows = await db.getAll<{ name: string }>(
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
        );
        return rows.map((row) => row.name);
      });
      expect(tables).toEqual(
        expect.arrayContaining([
          'mail_search_items',
          'mail_search_fts',
          'contacts_search_items',
          'contacts_search_fts',
          'recent_searches',
          'recent_opened_items',
        ]),
      );
    } finally {
      await v2.close();
    }
  });

  it('rebuilds cache.db if a required FTS5 table is missing on open', async () => {
    const driver = createNodeSqliteDriver();
    const cachePath = path.join(tempDir, 'cache.db');

    const first = await openCacheDatabase({ dbPath: cachePath, driver });
    try {
      await first.store.setSyncCursor('12');
      await first.store.withDatabase(async (db) => {
        await db.exec('DROP TABLE mail_search_fts');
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
          `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'mail_search_fts'`,
        );
        return row?.name ?? null;
      });
      expect(hasTable).toBe('mail_search_fts');
    } finally {
      await reopened.store.close();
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

      const all = await searchOfflineUnified(store, 'solstice');
      expect(all.mail.map((m) => m.messageId).sort()).toEqual(['msg_1', 'msg_2']);
      expect(all.contacts.map((c) => c.contactId)).toEqual(['cnt_solstice']);

      const mailOnly = await searchOfflineUnified(store, 'solstice', { scope: 'mail' });
      expect(mailOnly.mail).toHaveLength(2);
      expect(mailOnly.contacts).toEqual([]);

      const contactsOnly = await searchOfflineUnified(store, 'solstice', { scope: 'contacts' });
      expect(contactsOnly.mail).toEqual([]);
      expect(contactsOnly.contacts).toHaveLength(1);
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
});

import type { CacheStore } from './cache-db';
import type { SqliteBindValue, SqliteTransaction } from './types';

export const DEFAULT_MAIL_SEARCH_RETENTION_CAP = 5_000;
export const DEFAULT_OFFLINE_SEARCH_LIMIT = 25;
const MAX_OFFLINE_SEARCH_LIMIT = 200;
const MAX_FTS5_QUERY_TOKENS = 16;

export interface MailSearchItemInput {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName?: string | null;
  readonly senderAddress?: string | null;
  readonly snippet?: string | null;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
}

export interface MailSearchHit {
  readonly messageId: string;
  readonly threadId: string;
  readonly accountId: string;
  readonly folderId: string;
  readonly subject: string;
  readonly senderName: string;
  readonly senderAddress: string;
  readonly snippet: string;
  readonly date: string;
  readonly isRead: boolean;
  readonly isStarred: boolean;
  readonly hasAttachments: boolean;
  readonly rank: number;
}

export interface UpsertMailSearchOptions {
  /** Bounded retention cap for cached mail metadata rows (defaults to 5,000). */
  readonly maxMailItems?: number;
  readonly now?: string;
}

export interface SearchMailOptions {
  readonly limit?: number;
  readonly accountId?: string;
  readonly folderId?: string;
  readonly unreadOnly?: boolean;
  readonly starredOnly?: boolean;
  readonly hasAttachmentsOnly?: boolean;
}

/**
 * Structural input matching `@outpost/api-client`'s `MailMessageSummary`,
 * `MailMessageDetail`, and `MailConversationMessage`.
 */
export interface MailMessageIndexSource {
  readonly id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly snippet?: string | null;
  readonly received_at?: string | null;
  readonly sent_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

/**
 * Structural input matching `@outpost/api-client`'s `MailConversationSummary`.
 */
export interface MailConversationSummaryIndexSource {
  readonly id: string;
  readonly latest_message_id: string;
  readonly account_id: string;
  readonly subject: string;
  readonly from?: { readonly name?: string | null; readonly address?: string | null } | null;
  readonly participants?:
    | readonly { readonly name?: string | null; readonly address?: string | null }[]
    | null;
  readonly snippet?: string | null;
  readonly latest_at?: string | null;
  readonly sort_at?: string | null;
  readonly is_read: boolean;
  readonly is_flagged: boolean;
  readonly has_attachments: boolean;
}

export interface UpsertMailConversationsOptions extends UpsertMailSearchOptions {
  readonly folderId: string;
}

export interface ContactSearchItemInput {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly groupIds?: readonly string[];
  readonly displayName?: string | null;
  readonly firstName?: string | null;
  readonly lastName?: string | null;
  readonly organization?: string | null;
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly etag?: string | null;
}

export interface ContactSearchHit {
  readonly contactId: string;
  readonly addressBookId: string;
  readonly groupIds: readonly string[];
  readonly displayName: string;
  readonly firstName: string;
  readonly lastName: string;
  readonly organization: string;
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly rank: number;
}

export interface UpsertContactSearchOptions {
  readonly now?: string;
}

export interface SearchContactsOptions {
  readonly limit?: number;
  readonly addressBookId?: string;
  readonly groupId?: string;
}

/**
 * Structural input matching `@outpost/api-client`'s `ContactSummary`.
 */
export interface ContactSummaryIndexSource {
  readonly id: string;
  readonly address_book_id: string;
  readonly display_name?: string | null;
  readonly first_name?: string | null;
  readonly last_name?: string | null;
  readonly organization?: string | null;
  readonly email?: string | null;
  readonly phone?: string | null;
  readonly etag?: string | null;
}

/**
 * Structural input matching `@outpost/api-client`'s `ContactOutputBody`.
 */
export interface ContactDetailIndexSource extends ContactSummaryIndexSource {
  readonly details?:
    | readonly {
        readonly kind: string;
        readonly value: string;
      }[]
    | null;
}

export interface UpsertContactSummariesOptions {
  /** Optional Contact Group ID when hydrating a group-scoped Contact list. */
  readonly groupId?: string;
  readonly now?: string;
}

export interface UpsertContactDetailOptions {
  readonly groupIds?: readonly string[];
  readonly now?: string;
}

export type OfflineSearchScope = 'all' | 'mail' | 'contacts';

export interface OfflineUnifiedSearchOptions {
  readonly scope?: OfflineSearchScope;
  readonly mailLimit?: number;
  readonly contactsLimit?: number;
  readonly mail?: SearchMailOptions;
  readonly contacts?: SearchContactsOptions;
}

export interface OfflineUnifiedSearchResult {
  readonly query: string;
  readonly mail: readonly MailSearchHit[];
  readonly contacts: readonly ContactSearchHit[];
}

/**
 * Structural subset of `SyncChangeItem` so `storage/search-index.ts` stays
 * free of circular imports with `sync/`.
 */
export interface SearchIndexSyncChange {
  readonly pillar: string;
  readonly resource_type: string;
  readonly resource_id: string;
  readonly parent_id?: string | null;
  readonly op: string;
}

export interface SearchIndexSyncReconcileResult {
  readonly mailEvicted: number;
  readonly contactsEvicted: number;
  readonly recentItemsRemoved: number;
}

interface RawMailSearchRow {
  readonly message_id: string;
  readonly thread_id: string;
  readonly account_id: string;
  readonly folder_id: string;
  readonly subject: string;
  readonly sender_name: string;
  readonly sender_address: string;
  readonly snippet: string;
  readonly date_iso: string;
  readonly is_read: number;
  readonly is_starred: number;
  readonly has_attachments: number;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawContactSearchRow {
  readonly contact_id: string;
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly display_name: string;
  readonly first_name: string;
  readonly last_name: string;
  readonly organization: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly rank: number;
  readonly [key: string]: unknown;
}

interface RawExistingContactRow {
  readonly address_book_id: string;
  readonly group_ids_json: string;
  readonly emails_json: string;
  readonly phones_json: string;
  readonly etag: string | null;
  readonly [key: string]: unknown;
}

function clampSearchLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_OFFLINE_SEARCH_LIMIT;
  }
  return Math.max(1, Math.min(MAX_OFFLINE_SEARCH_LIMIT, Math.floor(limit)));
}

function normalizeRetentionCap(cap: number | undefined): number {
  if (cap === undefined || !Number.isFinite(cap)) {
    return DEFAULT_MAIL_SEARCH_RETENTION_CAP;
  }
  return Math.max(1, Math.floor(cap));
}

function parseDateMs(dateIso: string): number {
  if (!dateIso) {
    return 0;
  }
  const parsed = Date.parse(dateIso);
  return Number.isFinite(parsed) ? parsed : 0;
}

function dedupeStrings(values: readonly (string | null | undefined)[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function dedupeIds(values: readonly (string | null | undefined)[] | undefined): string[] {
  if (!values || values.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    if (typeof raw !== 'string') {
      continue;
    }
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) {
      continue;
    }
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    return [];
  }
}

function buildPhonesSearchText(phones: readonly string[]): string {
  if (phones.length === 0) {
    return '';
  }
  const parts: string[] = [];
  for (const phone of phones) {
    parts.push(phone);
    const allDigits = phone.replace(/\D+/g, '');
    if (allDigits && allDigits !== phone) {
      parts.push(allDigits);
    }
    // Also index local digits without a leading international calling code (e.g. "+1 (415) 555-0192" -> "4155550192").
    const strippedCountry = phone.replace(/^\+\d{1,3}[\s().-]+/, '');
    if (strippedCountry !== phone) {
      const localDigits = strippedCountry.replace(/\D+/g, '');
      if (localDigits && localDigits !== allDigits) {
        parts.push(localDigits);
      }
    }
  }
  return parts.join('\n');
}

function resolveDisplayName(
  displayName: string | null | undefined,
  firstName: string | null | undefined,
  lastName: string | null | undefined,
): string {
  const explicit = (displayName ?? '').trim();
  if (explicit) {
    return explicit;
  }
  return [firstName ?? '', lastName ?? '']
    .map((part) => part.trim())
    .filter(Boolean)
    .join(' ');
}

/**
 * Converts free-form user input into a safe SQLite FTS5 `MATCH` expression with
 * prefix matching on every alphanumeric Unicode token.
 *
 * Double-quoting every token neutralizes all FTS5 operators (`OR`, `NOT`, `NEAR`,
 * `*`, `:`, `"`, `^`, parentheses) so user queries never trigger FTS5 syntax errors.
 */
export function buildFts5MatchQuery(rawQuery: string): string | null {
  const matches = rawQuery.match(/[\p{L}\p{N}]+/gu);
  if (!matches || matches.length === 0) {
    return null;
  }
  const seen = new Set<string>();
  const tokens: string[] = [];
  for (const token of matches) {
    const lower = token.toLowerCase();
    if (seen.has(lower)) {
      continue;
    }
    seen.add(lower);
    tokens.push(`"${token}"*`);
    if (tokens.length >= MAX_FTS5_QUERY_TOKENS) {
      break;
    }
  }
  return tokens.length > 0 ? tokens.join(' ') : null;
}

async function enforceMailRetentionCapTx(tx: SqliteTransaction, maxMailItems: number): Promise<number> {
  const countRow = await tx.getFirst<{ count: number }>(
    'SELECT COUNT(*) AS count FROM mail_search_items',
  );
  const total = Number(countRow?.count ?? 0);
  if (total <= maxMailItems) {
    return 0;
  }
  const result = await tx.run(
    `DELETE FROM mail_search_items
     WHERE fts_rowid NOT IN (
       SELECT fts_rowid
       FROM mail_search_items
       ORDER BY date_ms DESC, indexed_at DESC, message_id ASC
       LIMIT ?
     )`,
    [maxMailItems],
  );
  return result.changes;
}

/**
 * Upserts cached Email metadata into `mail_search_items` (and `mail_search_fts`
 * via SQLite triggers), enforcing the bounded retention cap in the same transaction.
 */
export async function upsertMailSearchItems(
  cache: CacheStore,
  items: readonly MailSearchItemInput[],
  options?: UpsertMailSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const maxMailItems = normalizeRetentionCap(options?.maxMailItems);
  const indexedAt = options?.now ?? new Date().toISOString();

  await cache.withTransaction(async (tx) => {
    for (const item of items) {
      const messageId = item.messageId.trim();
      if (!messageId) {
        continue;
      }
      const dateIso = (item.date ?? '').trim();
      const dateMs = parseDateMs(dateIso);
      await tx.run(
        `INSERT INTO mail_search_items (
          message_id,
          thread_id,
          account_id,
          folder_id,
          subject,
          sender_name,
          sender_address,
          snippet,
          date_iso,
          date_ms,
          is_read,
          is_starred,
          has_attachments,
          indexed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(message_id) DO UPDATE SET
          thread_id = excluded.thread_id,
          account_id = excluded.account_id,
          folder_id = excluded.folder_id,
          subject = excluded.subject,
          sender_name = excluded.sender_name,
          sender_address = excluded.sender_address,
          snippet = excluded.snippet,
          date_iso = excluded.date_iso,
          date_ms = excluded.date_ms,
          is_read = excluded.is_read,
          is_starred = excluded.is_starred,
          has_attachments = excluded.has_attachments,
          indexed_at = excluded.indexed_at`,
        [
          messageId,
          item.threadId.trim(),
          item.accountId.trim(),
          item.folderId.trim(),
          (item.subject ?? '').trim(),
          (item.senderName ?? '').trim(),
          (item.senderAddress ?? '').trim(),
          (item.snippet ?? '').trim(),
          dateIso,
          dateMs,
          item.isRead ? 1 : 0,
          item.isStarred ? 1 : 0,
          item.hasAttachments ? 1 : 0,
          indexedAt,
        ],
      );
    }

    await enforceMailRetentionCapTx(tx, maxMailItems);
  });
}

/**
 * Hydration helper for Mail message list/detail queries (`MailMessageSummary`,
 * `MailMessageDetail`, or `MailConversationMessage`).
 */
export async function upsertMailMessagesFromSummaries(
  cache: CacheStore,
  messages: readonly MailMessageIndexSource[],
  options?: UpsertMailSearchOptions,
): Promise<void> {
  if (messages.length === 0) {
    return;
  }
  const items: MailSearchItemInput[] = messages.map((msg) => ({
    messageId: msg.id,
    threadId: msg.thread_id,
    accountId: msg.account_id,
    folderId: msg.folder_id,
    subject: msg.subject,
    senderName: msg.from?.name ?? '',
    senderAddress: msg.from?.address ?? '',
    snippet: msg.snippet ?? '',
    date: msg.sort_at ?? msg.received_at ?? msg.sent_at ?? '',
    isRead: msg.is_read,
    isStarred: msg.is_flagged,
    hasAttachments: msg.has_attachments,
  }));
  await upsertMailSearchItems(cache, items, options);
}

/**
 * Hydration helper for Mail conversation list queries (`MailConversationSummary`).
 */
export async function upsertMailConversationsFromSummaries(
  cache: CacheStore,
  conversations: readonly MailConversationSummaryIndexSource[],
  options: UpsertMailConversationsOptions,
): Promise<void> {
  if (conversations.length === 0) {
    return;
  }
  const items: MailSearchItemInput[] = conversations.map((conv) => {
    const primarySender = conv.from ?? conv.participants?.[0] ?? null;
    return {
      messageId: conv.latest_message_id,
      threadId: conv.id,
      accountId: conv.account_id,
      folderId: options.folderId,
      subject: conv.subject,
      senderName: primarySender?.name ?? '',
      senderAddress: primarySender?.address ?? '',
      snippet: conv.snippet ?? '',
      date: conv.sort_at ?? conv.latest_at ?? '',
      isRead: conv.is_read,
      isStarred: conv.is_flagged,
      hasAttachments: conv.has_attachments,
    };
  });
  await upsertMailSearchItems(cache, items, options);
}

/**
 * Searches cached Email metadata offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchMailOffline(
  cache: CacheStore,
  query: string,
  options?: SearchMailOptions,
): Promise<MailSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  const hasExplicitFilter = Boolean(
    options?.accountId ||
      options?.folderId ||
      options?.unreadOnly ||
      options?.starredOnly ||
      options?.hasAttachmentsOnly,
  );
  if (!ftsQuery && !hasExplicitFilter) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = [];
  const params: SqliteBindValue[] = [];
  if (ftsQuery) {
    whereClauses.push('mail_search_fts MATCH ?');
    params.push(ftsQuery);
  }

  if (options?.accountId) {
    whereClauses.push('m.account_id = ?');
    params.push(options.accountId);
  }
  if (options?.folderId) {
    whereClauses.push('m.folder_id = ?');
    params.push(options.folderId);
  }
  if (options?.unreadOnly) {
    whereClauses.push('m.is_read = 0');
  }
  if (options?.starredOnly) {
    whereClauses.push('m.is_starred = 1');
  }
  if (options?.hasAttachmentsOnly) {
    whereClauses.push('m.has_attachments = 1');
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const sql = ftsQuery
      ? `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          bm25(mail_search_fts, 4.0, 2.0, 2.0) AS rank
         FROM mail_search_fts
         JOIN mail_search_items m ON m.fts_rowid = mail_search_fts.rowid
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY rank ASC, m.date_ms DESC, m.message_id ASC
         LIMIT ?`
      : `SELECT
          m.message_id,
          m.thread_id,
          m.account_id,
          m.folder_id,
          m.subject,
          m.sender_name,
          m.sender_address,
          m.snippet,
          m.date_iso,
          m.is_read,
          m.is_starred,
          m.has_attachments,
          0 AS rank
         FROM mail_search_items m
         WHERE ${whereClauses.join(' AND ')}
         ORDER BY m.date_ms DESC, m.message_id ASC
         LIMIT ?`;
    const rows = await db.getAll<RawMailSearchRow>(sql, params);

    return rows.map((row) => ({
      messageId: row.message_id,
      threadId: row.thread_id,
      accountId: row.account_id,
      folderId: row.folder_id,
      subject: row.subject,
      senderName: row.sender_name,
      senderAddress: row.sender_address,
      snippet: row.snippet,
      date: row.date_iso,
      isRead: row.is_read === 1,
      isStarred: row.is_starred === 1,
      hasAttachments: row.has_attachments === 1,
      rank: Number(row.rank),
    }));
  });
}

async function upsertContactRowTx(
  tx: SqliteTransaction,
  item: {
    readonly contactId: string;
    readonly addressBookId: string;
    readonly groupIds: readonly string[];
    readonly displayName: string;
    readonly firstName: string;
    readonly lastName: string;
    readonly organization: string;
    readonly emails: readonly string[];
    readonly phones: readonly string[];
    readonly etag: string | null;
    readonly indexedAt: string;
  },
): Promise<void> {
  const emailsText = item.emails.join('\n');
  const phonesText = buildPhonesSearchText(item.phones);
  await tx.run(
    `INSERT INTO contacts_search_items (
      contact_id,
      address_book_id,
      group_ids_json,
      display_name,
      first_name,
      last_name,
      organization,
      emails_json,
      emails_text,
      phones_json,
      phones_text,
      etag,
      indexed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(contact_id) DO UPDATE SET
      address_book_id = excluded.address_book_id,
      group_ids_json = excluded.group_ids_json,
      display_name = excluded.display_name,
      first_name = excluded.first_name,
      last_name = excluded.last_name,
      organization = excluded.organization,
      emails_json = excluded.emails_json,
      emails_text = excluded.emails_text,
      phones_json = excluded.phones_json,
      phones_text = excluded.phones_text,
      etag = excluded.etag,
      indexed_at = excluded.indexed_at`,
    [
      item.contactId,
      item.addressBookId,
      JSON.stringify(item.groupIds),
      item.displayName,
      item.firstName,
      item.lastName,
      item.organization,
      JSON.stringify(item.emails),
      emailsText,
      JSON.stringify(item.phones),
      phonesText,
      item.etag,
      item.indexedAt,
    ],
  );
}

/**
 * Authoritatively upserts cached Contacts into `contacts_search_items` (and
 * `contacts_search_fts` via SQLite triggers).
 */
export async function upsertContactSearchItems(
  cache: CacheStore,
  items: readonly ContactSearchItemInput[],
  options?: UpsertContactSearchOptions,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();

  await cache.withTransaction(async (tx) => {
    for (const item of items) {
      const contactId = item.contactId.trim();
      if (!contactId) {
        continue;
      }
      const firstName = (item.firstName ?? '').trim();
      const lastName = (item.lastName ?? '').trim();
      const displayName = resolveDisplayName(item.displayName, firstName, lastName);
      await upsertContactRowTx(tx, {
        contactId,
        addressBookId: item.addressBookId.trim(),
        groupIds: dedupeIds(item.groupIds),
        displayName,
        firstName,
        lastName,
        organization: (item.organization ?? '').trim(),
        emails: dedupeStrings(item.emails),
        phones: dedupeStrings(item.phones),
        etag: item.etag ?? null,
        indexedAt,
      });
    }
  });
}

/**
 * Hydration helper for Contact list queries (`ContactSummary`).
 *
 * When a Contact's `etag` and `address_book_id` match the already-indexed row
 * (e.g. from an earlier detail fetch), richer secondary emails/phones and known
 * group memberships are preserved rather than downgraded by the list summary.
 * When `etag` changes or the Contact moved books, stale fields are replaced cleanly.
 */
export async function upsertContactsFromSummaries(
  cache: CacheStore,
  contacts: readonly ContactSummaryIndexSource[],
  options?: UpsertContactSummariesOptions,
): Promise<void> {
  if (contacts.length === 0) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();
  const contextGroupId = options?.groupId?.trim() || null;

  await cache.withTransaction(async (tx) => {
    for (const contact of contacts) {
      const contactId = contact.id.trim();
      if (!contactId) {
        continue;
      }
      const addressBookId = contact.address_book_id.trim();
      const incomingEtag = contact.etag?.trim() || null;
      const existing = await tx.getFirst<RawExistingContactRow>(
        `SELECT address_book_id, group_ids_json, emails_json, phones_json, etag
         FROM contacts_search_items
         WHERE contact_id = ?`,
        [contactId],
      );

      const sameBook = existing !== null && existing.address_book_id === addressBookId;
      const sameVersion =
        sameBook &&
        incomingEtag !== null &&
        existing.etag !== null &&
        existing.etag === incomingEtag;

      const summaryEmails = dedupeStrings([contact.email]);
      const summaryPhones = dedupeStrings([contact.phone]);

      const emails = sameVersion
        ? dedupeStrings([...summaryEmails, ...parseJsonStringArray(existing.emails_json)])
        : summaryEmails;
      const phones = sameVersion
        ? dedupeStrings([...summaryPhones, ...parseJsonStringArray(existing.phones_json)])
        : summaryPhones;

      const baseGroups = sameBook ? parseJsonStringArray(existing.group_ids_json) : [];
      const groupIds = dedupeIds(contextGroupId ? [...baseGroups, contextGroupId] : baseGroups);

      const firstName = (contact.first_name ?? '').trim();
      const lastName = (contact.last_name ?? '').trim();
      const displayName = resolveDisplayName(contact.display_name, firstName, lastName);

      await upsertContactRowTx(tx, {
        contactId,
        addressBookId,
        groupIds,
        displayName,
        firstName,
        lastName,
        organization: (contact.organization ?? '').trim(),
        emails,
        phones,
        etag: incomingEtag,
        indexedAt,
      });
    }
  });
}

/**
 * Hydration helper for Contact detail queries (`ContactOutputBody`).
 * Extracts all `EMAIL` and `TEL` values from `details` (plus summary fallbacks)
 * and writes them authoritatively into `contacts_search_items`.
 */
export async function upsertContactFromDetail(
  cache: CacheStore,
  contact: ContactDetailIndexSource,
  options?: UpsertContactDetailOptions,
): Promise<void> {
  const contactId = contact.id.trim();
  if (!contactId) {
    return;
  }
  const indexedAt = options?.now ?? new Date().toISOString();
  const addressBookId = contact.address_book_id.trim();
  const detailEmails: string[] = [];
  const detailPhones: string[] = [];

  for (const detail of contact.details ?? []) {
    const kind = detail.kind.trim().toUpperCase();
    if (kind === 'EMAIL') {
      detailEmails.push(detail.value);
    } else if (kind === 'TEL') {
      detailPhones.push(detail.value);
    }
  }

  const emails = dedupeStrings([...detailEmails, contact.email]);
  const phones = dedupeStrings([...detailPhones, contact.phone]);
  const firstName = (contact.first_name ?? '').trim();
  const lastName = (contact.last_name ?? '').trim();
  const displayName = resolveDisplayName(contact.display_name, firstName, lastName);

  await cache.withTransaction(async (tx) => {
    let groupIds: string[];
    if (options?.groupIds !== undefined) {
      groupIds = dedupeIds(options.groupIds);
    } else {
      const existing = await tx.getFirst<{ address_book_id: string; group_ids_json: string }>(
        'SELECT address_book_id, group_ids_json FROM contacts_search_items WHERE contact_id = ?',
        [contactId],
      );
      groupIds =
        existing && existing.address_book_id === addressBookId
          ? parseJsonStringArray(existing.group_ids_json)
          : [];
    }

    await upsertContactRowTx(tx, {
      contactId,
      addressBookId,
      groupIds,
      displayName,
      firstName,
      lastName,
      organization: (contact.organization ?? '').trim(),
      emails,
      phones,
      etag: contact.etag?.trim() || null,
      indexedAt,
    });
  });
}

/**
 * Searches cached Contacts offline using SQLite FTS5 (`unicode61 remove_diacritics 2`).
 */
export async function searchContactsOffline(
  cache: CacheStore,
  query: string,
  options?: SearchContactsOptions,
): Promise<ContactSearchHit[]> {
  const ftsQuery = buildFts5MatchQuery(query);
  if (!ftsQuery) {
    return [];
  }
  const limit = clampSearchLimit(options?.limit);

  const whereClauses: string[] = ['contacts_search_fts MATCH ?'];
  const params: SqliteBindValue[] = [ftsQuery];

  if (options?.addressBookId) {
    whereClauses.push('c.address_book_id = ?');
    params.push(options.addressBookId);
  }
  if (options?.groupId) {
    whereClauses.push(
      'EXISTS (SELECT 1 FROM json_each(c.group_ids_json) WHERE json_each.value = ?)',
    );
    params.push(options.groupId);
  }
  params.push(limit);

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawContactSearchRow>(
      `SELECT
        c.contact_id,
        c.address_book_id,
        c.group_ids_json,
        c.display_name,
        c.first_name,
        c.last_name,
        c.organization,
        c.emails_json,
        c.phones_json,
        bm25(contacts_search_fts, 4.0, 3.0, 3.0, 2.0, 2.0, 1.5) AS rank
       FROM contacts_search_fts
       JOIN contacts_search_items c ON c.fts_rowid = contacts_search_fts.rowid
       WHERE ${whereClauses.join(' AND ')}
       ORDER BY rank ASC, c.display_name COLLATE NOCASE ASC, c.contact_id ASC
       LIMIT ?`,
      params,
    );

    return rows.map((row) => ({
      contactId: row.contact_id,
      addressBookId: row.address_book_id,
      groupIds: parseJsonStringArray(row.group_ids_json),
      displayName: row.display_name,
      firstName: row.first_name,
      lastName: row.last_name,
      organization: row.organization,
      emails: parseJsonStringArray(row.emails_json),
      phones: parseJsonStringArray(row.phones_json),
      rank: Number(row.rank),
    }));
  });
}

/**
 * Executes a scoped offline `Unified Search` across cached Email and Contacts.
 */
export async function searchOfflineUnified(
  cache: CacheStore,
  query: string,
  options?: OfflineUnifiedSearchOptions,
): Promise<OfflineUnifiedSearchResult> {
  const trimmed = query.trim();
  const scope: OfflineSearchScope = options?.scope ?? 'all';
  if (!trimmed || !buildFts5MatchQuery(trimmed)) {
    return { query: trimmed, mail: [], contacts: [] };
  }

  const mailPromise =
    scope === 'all' || scope === 'mail'
      ? searchMailOffline(cache, trimmed, {
          ...options?.mail,
          ...(options?.mailLimit !== undefined ? { limit: options.mailLimit } : {}),
        })
      : Promise.resolve([] as MailSearchHit[]);

  const contactsPromise =
    scope === 'all' || scope === 'contacts'
      ? searchContactsOffline(cache, trimmed, {
          ...options?.contacts,
          ...(options?.contactsLimit !== undefined ? { limit: options.contactsLimit } : {}),
        })
      : Promise.resolve([] as ContactSearchHit[]);

  const [mail, contacts] = await Promise.all([mailPromise, contactsPromise]);
  return { query: trimmed, mail, contacts };
}

export async function evictMailSearchItems(
  cache: CacheStore,
  messageIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(messageIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let total = 0;
    for (const id of ids) {
      const res = await tx.run('DELETE FROM mail_search_items WHERE message_id = ?', [id]);
      total += res.changes;
    }
    return total;
  });
}

export async function evictMailSearchItemsByFolder(
  cache: CacheStore,
  folderId: string,
): Promise<number> {
  const trimmed = folderId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withDatabase(async (db) => {
    const res = await db.run('DELETE FROM mail_search_items WHERE folder_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function evictMailSearchItemsByAccount(
  cache: CacheStore,
  accountId: string,
): Promise<number> {
  const trimmed = accountId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withDatabase(async (db) => {
    const res = await db.run('DELETE FROM mail_search_items WHERE account_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function evictMailSearchItemsByThread(
  cache: CacheStore,
  threadId: string,
): Promise<number> {
  const trimmed = threadId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withDatabase(async (db) => {
    const res = await db.run('DELETE FROM mail_search_items WHERE thread_id = ?', [trimmed]);
    return res.changes;
  });
}

export async function evictContactSearchItems(
  cache: CacheStore,
  contactIds: readonly string[],
): Promise<number> {
  const ids = dedupeIds(contactIds);
  if (ids.length === 0) {
    return 0;
  }
  return cache.withTransaction(async (tx) => {
    let total = 0;
    for (const id of ids) {
      const res = await tx.run('DELETE FROM contacts_search_items WHERE contact_id = ?', [id]);
      total += res.changes;
    }
    return total;
  });
}

export async function evictContactSearchItemsByAddressBook(
  cache: CacheStore,
  addressBookId: string,
): Promise<number> {
  const trimmed = addressBookId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withDatabase(async (db) => {
    const res = await db.run('DELETE FROM contacts_search_items WHERE address_book_id = ?', [
      trimmed,
    ]);
    return res.changes;
  });
}

async function removeContactGroupTx(tx: SqliteTransaction, groupId: string): Promise<number> {
  const rows = await tx.getAll<{ contact_id: string; group_ids_json: string }>(
    `SELECT contact_id, group_ids_json
     FROM contacts_search_items
     WHERE EXISTS (SELECT 1 FROM json_each(group_ids_json) WHERE json_each.value = ?)`,
    [groupId],
  );
  let updated = 0;
  for (const row of rows) {
    const nextGroups = parseJsonStringArray(row.group_ids_json).filter((id) => id !== groupId);
    const res = await tx.run(
      'UPDATE contacts_search_items SET group_ids_json = ? WHERE contact_id = ?',
      [JSON.stringify(nextGroups), row.contact_id],
    );
    updated += res.changes;
  }
  return updated;
}

export async function removeContactGroupFromSearchIndex(
  cache: CacheStore,
  groupId: string,
): Promise<number> {
  const trimmed = groupId.trim();
  if (!trimmed) {
    return 0;
  }
  return cache.withTransaction((tx) => removeContactGroupTx(tx, trimmed));
}

function isRelevantSearchIndexChange(change: SearchIndexSyncChange): boolean {
  const pillar = change.pillar.trim().toLowerCase();
  return pillar === 'mail' || pillar === 'contacts';
}

/**
 * Reconciles `mail_search_items`, `contacts_search_items` (plus FTS5 via triggers),
 * and `recent_opened_items` against ordered delta changes from `/api/v1/sync/changes`
 * or live SSE `item.changed` events.
 *
 * - Delete tombstones remove rows immediately (including cascading folder,
 *   account, and address-book deletes, and group deletions).
 * - Folder/address-book moves (`op: 'upsert'` with a different `parent_id`)
 *   evict the stale row immediately so offline search never returns deleted,
 *   trashed, spammed, or moved items under stale state.
 */
export async function reconcileSearchIndexForSyncChanges(
  cache: CacheStore,
  changes: readonly SearchIndexSyncChange[],
): Promise<SearchIndexSyncReconcileResult> {
  const relevant = changes.filter(isRelevantSearchIndexChange);
  if (relevant.length === 0) {
    return { mailEvicted: 0, contactsEvicted: 0, recentItemsRemoved: 0 };
  }

  return cache.withTransaction(async (tx) => {
    let mailEvicted = 0;
    let contactsEvicted = 0;
    let recentItemsRemoved = 0;

    for (const change of relevant) {
      const pillar = change.pillar.trim().toLowerCase();
      const resourceType = change.resource_type.trim().toLowerCase();
      const op = change.op.trim().toLowerCase();
      const resourceId = change.resource_id.trim();
      const parentId = (change.parent_id ?? '').trim();

      if (!resourceId) {
        continue;
      }

      if (pillar === 'mail') {
        if (resourceType === 'mail_message') {
          if (op === 'delete') {
            const del = await tx.run('DELETE FROM mail_search_items WHERE message_id = ?', [
              resourceId,
            ]);
            mailEvicted += del.changes;
            const rec = await tx.run(
              `DELETE FROM recent_opened_items WHERE pillar = 'mail' AND item_id = ?`,
              [resourceId],
            );
            recentItemsRemoved += rec.changes;
          } else if (op === 'upsert' && parentId) {
            // A folder change (move, archive, trash, spam) changes `parent_id`.
            // Evict the stale row immediately so offline search never returns moved/trashed items,
            // while preserving grouped Unified View / Mail View rows whose `folder_id` is empty.
            const del = await tx.run(
              "DELETE FROM mail_search_items WHERE message_id = ? AND folder_id <> '' AND folder_id <> ?",
              [resourceId, parentId],
            );
            mailEvicted += del.changes;
          }
        } else if (resourceType === 'mail_folder' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'mail'
               AND item_id IN (SELECT message_id FROM mail_search_items WHERE folder_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM mail_search_items WHERE folder_id = ?', [
            resourceId,
          ]);
          mailEvicted += del.changes;
        } else if (resourceType === 'mail_account' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'mail'
               AND item_id IN (SELECT message_id FROM mail_search_items WHERE account_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run('DELETE FROM mail_search_items WHERE account_id = ?', [
            resourceId,
          ]);
          mailEvicted += del.changes;
        }
      } else if (pillar === 'contacts') {
        if (resourceType === 'contact') {
          if (op === 'delete') {
            const del = await tx.run('DELETE FROM contacts_search_items WHERE contact_id = ?', [
              resourceId,
            ]);
            contactsEvicted += del.changes;
            const rec = await tx.run(
              `DELETE FROM recent_opened_items WHERE pillar = 'contacts' AND item_id = ?`,
              [resourceId],
            );
            recentItemsRemoved += rec.changes;
          } else if (op === 'upsert' && parentId) {
            // Moving a contact between Address Books emits `op: 'upsert'` with the new book ID as `parent_id`.
            const del = await tx.run(
              'DELETE FROM contacts_search_items WHERE contact_id = ? AND address_book_id <> ?',
              [resourceId, parentId],
            );
            contactsEvicted += del.changes;
          }
        } else if (resourceType === 'address_book' && op === 'delete') {
          const rec = await tx.run(
            `DELETE FROM recent_opened_items
             WHERE pillar = 'contacts'
               AND item_id IN (SELECT contact_id FROM contacts_search_items WHERE address_book_id = ?)`,
            [resourceId],
          );
          recentItemsRemoved += rec.changes;
          const del = await tx.run(
            'DELETE FROM contacts_search_items WHERE address_book_id = ?',
            [resourceId],
          );
          contactsEvicted += del.changes;
        } else if (resourceType === 'contact_group' && op === 'delete') {
          await removeContactGroupTx(tx, resourceId);
        }
      }
    }

    return { mailEvicted, contactsEvicted, recentItemsRemoved };
  });
}

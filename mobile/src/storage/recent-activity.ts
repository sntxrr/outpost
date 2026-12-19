import type { CacheStore } from './cache-db';
import type { SqliteBindValue } from './types';

export const MAX_RECENT_SEARCHES = 6;
export const MAX_RECENT_OPENED_ITEMS = 15;

export type RecentSearchScope =
  | 'all'
  | 'mail'
  | 'contacts'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'drive';

export interface RecentSearchRecord {
  readonly query: string;
  readonly scope: RecentSearchScope;
  readonly searchedAt: string;
}

export interface RecordRecentSearchInput {
  readonly query: string;
  readonly scope?: RecentSearchScope;
  readonly searchedAt?: string;
  readonly limit?: number;
}

export type RecentOpenedItemPillar =
  | 'mail'
  | 'contacts'
  | 'calendar'
  | 'tasks'
  | 'notes'
  | 'drive';

export interface RecentOpenedItemRecord {
  readonly pillar: RecentOpenedItemPillar;
  readonly itemId: string;
  readonly title: string;
  readonly subtitle: string;
  readonly route: string | null;
  readonly metadata: Readonly<Record<string, unknown>> | null;
  readonly openedAt: string;
}

export interface RecordRecentOpenedItemInput {
  readonly pillar: RecentOpenedItemPillar;
  readonly itemId: string;
  readonly title: string;
  readonly subtitle?: string | null;
  readonly route?: string | null;
  readonly metadata?: Readonly<Record<string, unknown>> | null;
  readonly openedAt?: string;
  readonly limit?: number;
}

export interface ListRecentOpenedItemsOptions {
  readonly limit?: number;
  readonly pillar?: RecentOpenedItemPillar;
}

interface RawRecentSearchRow {
  readonly query: string;
  readonly scope: string;
  readonly searched_at: string;
  readonly [key: string]: unknown;
}

interface RawRecentOpenedItemRow {
  readonly pillar: string;
  readonly item_id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly route: string | null;
  readonly metadata_json: string | null;
  readonly opened_at: string;
  readonly [key: string]: unknown;
}

function normalizeQueryDisplay(raw: string): string {
  return raw.trim().replace(/\s+/g, ' ');
}

function normalizeQueryKey(raw: string): string {
  return normalizeQueryDisplay(raw).toLowerCase();
}

function normalizeCap(raw: number | undefined, fallback: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return fallback;
  }
  return Math.max(1, Math.floor(raw));
}

function parseMetadataJson(raw: string | null): Readonly<Record<string, unknown>> | null {
  if (!raw) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Readonly<Record<string, unknown>>;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Records a per-device recent search inside per-Instance/User `cache.db`,
 * deduplicating case/whitespace-insensitively and keeping at most `limit`
 * entries (default 6).
 */
export async function recordRecentSearch(
  cache: CacheStore,
  input: RecordRecentSearchInput,
): Promise<RecentSearchRecord | null> {
  const displayQuery = normalizeQueryDisplay(input.query);
  if (!displayQuery) {
    return null;
  }
  const normalizedKey = displayQuery.toLowerCase();
  const scope: RecentSearchScope = input.scope ?? 'all';
  const searchedAt = input.searchedAt ?? new Date().toISOString();
  const limit = normalizeCap(input.limit, MAX_RECENT_SEARCHES);

  await cache.withTransaction(async (tx) => {
    await tx.run('DELETE FROM recent_searches WHERE normalized_query = ?', [normalizedKey]);
    await tx.run(
      `INSERT INTO recent_searches (normalized_query, query, scope, searched_at)
       VALUES (?, ?, ?, ?)`,
      [normalizedKey, displayQuery, scope, searchedAt],
    );
    await tx.run(
      `DELETE FROM recent_searches
       WHERE id NOT IN (
         SELECT id FROM recent_searches
         ORDER BY searched_at DESC, id DESC
         LIMIT ?
       )`,
      [limit],
    );
  });

  return { query: displayQuery, scope, searchedAt };
}

export async function listRecentSearches(
  cache: CacheStore,
  limit = MAX_RECENT_SEARCHES,
): Promise<RecentSearchRecord[]> {
  const cap = normalizeCap(limit, MAX_RECENT_SEARCHES);
  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawRecentSearchRow>(
      `SELECT query, scope, searched_at
       FROM recent_searches
       ORDER BY searched_at DESC, id DESC
       LIMIT ?`,
      [cap],
    );
    return rows.map((row) => ({
      query: row.query,
      scope: row.scope as RecentSearchScope,
      searchedAt: row.searched_at,
    }));
  });
}

export async function removeRecentSearch(cache: CacheStore, query: string): Promise<void> {
  const key = normalizeQueryKey(query);
  if (!key) {
    return;
  }
  await cache.withDatabase(async (db) => {
    await db.run('DELETE FROM recent_searches WHERE normalized_query = ?', [key]);
  });
}

export async function clearRecentSearches(cache: CacheStore): Promise<void> {
  await cache.withDatabase(async (db) => {
    await db.run('DELETE FROM recent_searches');
  });
}

/**
 * Records a per-device recently opened item inside per-Instance/User `cache.db`,
 * deduplicating by `(pillar, itemId)` and keeping at most `limit` entries (default 15).
 */
export async function recordRecentOpenedItem(
  cache: CacheStore,
  input: RecordRecentOpenedItemInput,
): Promise<RecentOpenedItemRecord> {
  const itemId = input.itemId.trim();
  if (!itemId) {
    throw new Error('Recent opened item requires a non-empty itemId');
  }
  const pillar = input.pillar;
  const itemKey = `${pillar}:${itemId}`;
  const title = (input.title ?? '').trim();
  const subtitle = (input.subtitle ?? '').trim();
  const route = input.route?.trim() || null;
  const metadata = input.metadata ?? null;
  const metadataJson = metadata !== null ? JSON.stringify(metadata) : null;
  const openedAt = input.openedAt ?? new Date().toISOString();
  const limit = normalizeCap(input.limit, MAX_RECENT_OPENED_ITEMS);

  await cache.withTransaction(async (tx) => {
    await tx.run('DELETE FROM recent_opened_items WHERE item_key = ?', [itemKey]);
    await tx.run(
      `INSERT INTO recent_opened_items (
        item_key,
        pillar,
        item_id,
        title,
        subtitle,
        route,
        metadata_json,
        opened_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [itemKey, pillar, itemId, title, subtitle, route, metadataJson, openedAt],
    );
    await tx.run(
      `DELETE FROM recent_opened_items
       WHERE id NOT IN (
         SELECT id FROM recent_opened_items
         ORDER BY opened_at DESC, id DESC
         LIMIT ?
       )`,
      [limit],
    );
  });

  return {
    pillar,
    itemId,
    title,
    subtitle,
    route,
    metadata,
    openedAt,
  };
}

export async function listRecentOpenedItems(
  cache: CacheStore,
  options?: ListRecentOpenedItemsOptions,
): Promise<RecentOpenedItemRecord[]> {
  const cap = normalizeCap(options?.limit, MAX_RECENT_OPENED_ITEMS);
  const params: SqliteBindValue[] = [];
  let whereSql = '';
  if (options?.pillar) {
    whereSql = 'WHERE pillar = ?';
    params.push(options.pillar);
  }
  params.push(cap);

  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawRecentOpenedItemRow>(
      `SELECT pillar, item_id, title, subtitle, route, metadata_json, opened_at
       FROM recent_opened_items
       ${whereSql}
       ORDER BY opened_at DESC, id DESC
       LIMIT ?`,
      params,
    );
    return rows.map((row) => ({
      pillar: row.pillar as RecentOpenedItemPillar,
      itemId: row.item_id,
      title: row.title,
      subtitle: row.subtitle,
      route: row.route ?? null,
      metadata: parseMetadataJson(row.metadata_json),
      openedAt: row.opened_at,
    }));
  });
}

export async function removeRecentOpenedItem(
  cache: CacheStore,
  pillar: RecentOpenedItemPillar,
  itemId: string,
): Promise<void> {
  const trimmed = itemId.trim();
  if (!trimmed) {
    return;
  }
  const itemKey = `${pillar}:${trimmed}`;
  await cache.withDatabase(async (db) => {
    await db.run('DELETE FROM recent_opened_items WHERE item_key = ?', [itemKey]);
  });
}

export async function clearRecentOpenedItems(cache: CacheStore): Promise<void> {
  await cache.withDatabase(async (db) => {
    await db.run('DELETE FROM recent_opened_items');
  });
}

/**
 * Clears both recent searches and recently opened items atomically
 * (backs the explicit Clear button in `Unified Search`).
 */
export async function clearRecentActivity(cache: CacheStore): Promise<void> {
  await cache.withTransaction(async (tx) => {
    await tx.run('DELETE FROM recent_searches');
    await tx.run('DELETE FROM recent_opened_items');
  });
}

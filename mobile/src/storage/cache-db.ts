import type { QueryKey } from '@tanstack/react-query';

import type {
  SqliteDatabase,
  SqliteDatabaseDriver,
  SqliteQueryExecutor,
  SqliteTransaction,
} from './types';

export const CACHE_SCHEMA_VERSION = 5;
/**
 * Maximum FTS5 rows written per SQLite transaction during bulk catch-up/hydration
 * bursts so foreground UI reads (`normal` priority) can interleave immediately
 * between bounded chunks without waiting behind a monolithic write lock.
 */
export const DEFAULT_FTS_WRITE_CHUNK_SIZE = 25;

export type CacheOperationPriority = 'normal' | 'background';

export interface CacheOperationOptions {
  readonly priority?: CacheOperationPriority;
}

const REQUIRED_CACHE_TABLES = [
  'query_snapshots',
  'sync_cursor',
  'cache_values',
  'mail_search_items',
  'mail_search_fts',
  'contacts_search_items',
  'contacts_search_fts',
  'calendar_search_items',
  'calendar_search_fts',
  'tasks_search_items',
  'tasks_search_fts',
  'notes_offline_text',
  'notes_search_fts',
  'drive_search_items',
  'drive_search_fts',
  'automatic_cache_entries',
  'recent_searches',
  'recent_opened_items',
  'mail_cached_conversations',
  'mail_cached_conversation_folders',
  'mail_cached_messages',
  'calendar_cached_occurrences',
  'calendar_cached_events',
  'contacts_cached_items',
  'drive_cached_items',
] as const;

const CACHE_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS query_snapshots (
  query_hash TEXT PRIMARY KEY,
  query_key_json TEXT NOT NULL,
  data_json TEXT NOT NULL,
  data_updated_at INTEGER NOT NULL,
  etag TEXT,
  latest_seq TEXT,
  persisted_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_query_snapshots_updated_at
  ON query_snapshots (data_updated_at DESC);

CREATE TABLE IF NOT EXISTS sync_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  last_seq TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS cache_values (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS mail_search_items (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id TEXT NOT NULL UNIQUE,
  thread_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  sender_address TEXT NOT NULL DEFAULT '',
  snippet TEXT NOT NULL DEFAULT '',
  date_iso TEXT NOT NULL DEFAULT '',
  date_ms INTEGER NOT NULL DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  is_starred INTEGER NOT NULL DEFAULT 0 CHECK (is_starred IN (0, 1)),
  has_attachments INTEGER NOT NULL DEFAULT 0 CHECK (has_attachments IN (0, 1)),
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mail_search_items_account_folder
  ON mail_search_items (account_id, folder_id);

CREATE INDEX IF NOT EXISTS idx_mail_search_items_folder
  ON mail_search_items (folder_id);

CREATE INDEX IF NOT EXISTS idx_mail_search_items_thread
  ON mail_search_items (thread_id);

CREATE INDEX IF NOT EXISTS idx_mail_search_items_retention
  ON mail_search_items (date_ms DESC, indexed_at DESC, message_id ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS mail_search_fts USING fts5(
  subject,
  sender_name,
  sender_address,
  snippet,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_mail_search_items_ai
AFTER INSERT ON mail_search_items
BEGIN
  INSERT INTO mail_search_fts (rowid, subject, sender_name, sender_address, snippet)
  VALUES (NEW.fts_rowid, NEW.subject, NEW.sender_name, NEW.sender_address, NEW.snippet);
END;

CREATE TRIGGER IF NOT EXISTS trg_mail_search_items_au
AFTER UPDATE OF subject, sender_name, sender_address, snippet ON mail_search_items
WHEN OLD.subject IS NOT NEW.subject
  OR OLD.sender_name IS NOT NEW.sender_name
  OR OLD.sender_address IS NOT NEW.sender_address
  OR OLD.snippet IS NOT NEW.snippet
BEGIN
  DELETE FROM mail_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO mail_search_fts (rowid, subject, sender_name, sender_address, snippet)
  VALUES (NEW.fts_rowid, NEW.subject, NEW.sender_name, NEW.sender_address, NEW.snippet);
END;

CREATE TRIGGER IF NOT EXISTS trg_mail_search_items_ad
AFTER DELETE ON mail_search_items
BEGIN
  DELETE FROM mail_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS contacts_search_items (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  contact_id TEXT NOT NULL UNIQUE,
  address_book_id TEXT NOT NULL,
  group_ids_json TEXT NOT NULL DEFAULT '[]',
  display_name TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  organization TEXT NOT NULL DEFAULT '',
  emails_json TEXT NOT NULL DEFAULT '[]',
  emails_text TEXT NOT NULL DEFAULT '',
  phones_json TEXT NOT NULL DEFAULT '[]',
  phones_text TEXT NOT NULL DEFAULT '',
  etag TEXT,
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_search_items_book
  ON contacts_search_items (address_book_id);

CREATE VIRTUAL TABLE IF NOT EXISTS contacts_search_fts USING fts5(
  display_name,
  first_name,
  last_name,
  organization,
  emails,
  phones,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_contacts_search_items_ai
AFTER INSERT ON contacts_search_items
BEGIN
  INSERT INTO contacts_search_fts (
    rowid,
    display_name,
    first_name,
    last_name,
    organization,
    emails,
    phones
  )
  VALUES (
    NEW.fts_rowid,
    NEW.display_name,
    NEW.first_name,
    NEW.last_name,
    NEW.organization,
    NEW.emails_text,
    NEW.phones_text
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_contacts_search_items_au
AFTER UPDATE OF display_name, first_name, last_name, organization, emails_text, phones_text ON contacts_search_items
WHEN OLD.display_name IS NOT NEW.display_name
  OR OLD.first_name IS NOT NEW.first_name
  OR OLD.last_name IS NOT NEW.last_name
  OR OLD.organization IS NOT NEW.organization
  OR OLD.emails_text IS NOT NEW.emails_text
  OR OLD.phones_text IS NOT NEW.phones_text
BEGIN
  DELETE FROM contacts_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO contacts_search_fts (
    rowid,
    display_name,
    first_name,
    last_name,
    organization,
    emails,
    phones
  )
  VALUES (
    NEW.fts_rowid,
    NEW.display_name,
    NEW.first_name,
    NEW.last_name,
    NEW.organization,
    NEW.emails_text,
    NEW.phones_text
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_contacts_search_items_ad
AFTER DELETE ON contacts_search_items
BEGIN
  DELETE FROM contacts_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS calendar_search_items (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  event_id TEXT NOT NULL,
  recurrence_id TEXT NOT NULL DEFAULT '',
  calendar_id TEXT NOT NULL,
  calendar_name TEXT NOT NULL DEFAULT '',
  summary TEXT NOT NULL DEFAULT '',
  location TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  attendees_json TEXT NOT NULL DEFAULT '[]',
  attendees_text TEXT NOT NULL DEFAULT '',
  starts_at TEXT NOT NULL DEFAULT '',
  ends_at TEXT NOT NULL DEFAULT '',
  wall_start TEXT NOT NULL DEFAULT '',
  wall_end TEXT NOT NULL DEFAULT '',
  timezone TEXT NOT NULL DEFAULT '',
  all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
  recurring INTEGER NOT NULL DEFAULT 0 CHECK (recurring IN (0, 1)),
  recurrence_json TEXT,
  excluded_dates_json TEXT NOT NULL DEFAULT '[]',
  etag TEXT,
  indexed_at TEXT NOT NULL,
  UNIQUE (event_id, recurrence_id)
);

CREATE INDEX IF NOT EXISTS idx_calendar_search_items_event
  ON calendar_search_items (event_id);

CREATE INDEX IF NOT EXISTS idx_calendar_search_items_calendar
  ON calendar_search_items (calendar_id);

CREATE INDEX IF NOT EXISTS idx_calendar_search_items_starts
  ON calendar_search_items (starts_at, event_id);

CREATE VIRTUAL TABLE IF NOT EXISTS calendar_search_fts USING fts5(
  summary,
  location,
  attendees,
  description,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_calendar_search_items_ai
AFTER INSERT ON calendar_search_items
BEGIN
  INSERT INTO calendar_search_fts (
    rowid,
    summary,
    location,
    attendees,
    description
  )
  VALUES (
    NEW.fts_rowid,
    NEW.summary,
    NEW.location,
    NEW.attendees_text,
    NEW.description
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_calendar_search_items_au
AFTER UPDATE OF summary, location, attendees_text, description ON calendar_search_items
WHEN OLD.summary IS NOT NEW.summary
  OR OLD.location IS NOT NEW.location
  OR OLD.attendees_text IS NOT NEW.attendees_text
  OR OLD.description IS NOT NEW.description
BEGIN
  DELETE FROM calendar_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO calendar_search_fts (
    rowid,
    summary,
    location,
    attendees,
    description
  )
  VALUES (
    NEW.fts_rowid,
    NEW.summary,
    NEW.location,
    NEW.attendees_text,
    NEW.description
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_calendar_search_items_ad
AFTER DELETE ON calendar_search_items
BEGIN
  DELETE FROM calendar_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS tasks_search_items (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT NOT NULL UNIQUE,
  task_number INTEGER NOT NULL DEFAULT 0,
  task_ref TEXT NOT NULL DEFAULT '',
  task_ref_search TEXT NOT NULL DEFAULT '',
  parent_id TEXT,
  parent_title TEXT NOT NULL DEFAULT '',
  column_id TEXT NOT NULL DEFAULT '',
  column_name TEXT NOT NULL DEFAULT '',
  column_role TEXT NOT NULL DEFAULT '',
  title TEXT NOT NULL DEFAULT '',
  description TEXT NOT NULL DEFAULT '',
  priority TEXT NOT NULL DEFAULT 'none',
  due_date TEXT,
  due_time TEXT,
  start_date TEXT,
  return_date TEXT,
  completed_at TEXT,
  archived_at TEXT,
  deleted_at TEXT,
  has_recurrence INTEGER NOT NULL DEFAULT 0 CHECK (has_recurrence IN (0, 1)),
  is_blocked INTEGER NOT NULL DEFAULT 0 CHECK (is_blocked IN (0, 1)),
  tags_json TEXT NOT NULL DEFAULT '[]',
  tags_text TEXT NOT NULL DEFAULT '',
  waiting_on_json TEXT NOT NULL DEFAULT '[]',
  waiting_on_text TEXT NOT NULL DEFAULT '',
  etag TEXT,
  updated_at TEXT NOT NULL DEFAULT '',
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_tasks_search_items_column
  ON tasks_search_items (column_id);

CREATE INDEX IF NOT EXISTS idx_tasks_search_items_parent
  ON tasks_search_items (parent_id);

CREATE INDEX IF NOT EXISTS idx_tasks_search_items_lifecycle
  ON tasks_search_items (deleted_at, archived_at, due_date);

CREATE VIRTUAL TABLE IF NOT EXISTS tasks_search_fts USING fts5(
  task_ref,
  title,
  tags,
  description,
  waiting_on,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_tasks_search_items_ai
AFTER INSERT ON tasks_search_items
BEGIN
  INSERT INTO tasks_search_fts (
    rowid,
    task_ref,
    title,
    tags,
    description,
    waiting_on
  )
  VALUES (
    NEW.fts_rowid,
    NEW.task_ref_search,
    NEW.title,
    NEW.tags_text,
    NEW.description,
    NEW.waiting_on_text
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_search_items_au
AFTER UPDATE OF task_ref_search, title, tags_text, description, waiting_on_text ON tasks_search_items
WHEN OLD.task_ref_search IS NOT NEW.task_ref_search
  OR OLD.title IS NOT NEW.title
  OR OLD.tags_text IS NOT NEW.tags_text
  OR OLD.description IS NOT NEW.description
  OR OLD.waiting_on_text IS NOT NEW.waiting_on_text
BEGIN
  DELETE FROM tasks_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO tasks_search_fts (
    rowid,
    task_ref,
    title,
    tags,
    description,
    waiting_on
  )
  VALUES (
    NEW.fts_rowid,
    NEW.task_ref_search,
    NEW.title,
    NEW.tags_text,
    NEW.description,
    NEW.waiting_on_text
  );
END;

CREATE TRIGGER IF NOT EXISTS trg_tasks_search_items_ad
AFTER DELETE ON tasks_search_items
BEGIN
  DELETE FROM tasks_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS notes_offline_text (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  note_id TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  rel_path TEXT NOT NULL DEFAULT '',
  parent_id TEXT,
  note_folder_id TEXT,
  in_note_folder INTEGER NOT NULL DEFAULT 0 CHECK (in_note_folder IN (0, 1)),
  pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
  tags_json TEXT NOT NULL DEFAULT '[]',
  tags_text TEXT NOT NULL DEFAULT '',
  headings_json TEXT NOT NULL DEFAULT '[]',
  content TEXT NOT NULL DEFAULT '',
  content_bytes INTEGER NOT NULL DEFAULT 0 CHECK (content_bytes >= 0),
  etag TEXT NOT NULL DEFAULT '',
  modified_at TEXT NOT NULL DEFAULT '',
  modified_ms INTEGER NOT NULL DEFAULT 0,
  last_opened_ms INTEGER NOT NULL DEFAULT 0,
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_notes_offline_text_modified
  ON notes_offline_text (modified_ms DESC, note_id ASC);

CREATE INDEX IF NOT EXISTS idx_notes_offline_text_folder
  ON notes_offline_text (note_folder_id, parent_id);

CREATE INDEX IF NOT EXISTS idx_notes_offline_text_pinned
  ON notes_offline_text (pinned DESC, modified_ms DESC, note_id ASC);

CREATE INDEX IF NOT EXISTS idx_notes_offline_text_lru
  ON notes_offline_text (last_opened_ms ASC, modified_ms ASC, note_id DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS notes_search_fts USING fts5(
  title,
  tags,
  path,
  content,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_notes_offline_text_ai
AFTER INSERT ON notes_offline_text
BEGIN
  INSERT INTO notes_search_fts (rowid, title, tags, path, content)
  VALUES (NEW.fts_rowid, NEW.title, NEW.tags_text, NEW.path, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_notes_offline_text_au
AFTER UPDATE OF title, tags_text, path, content ON notes_offline_text
WHEN OLD.title IS NOT NEW.title
  OR OLD.tags_text IS NOT NEW.tags_text
  OR OLD.path IS NOT NEW.path
  OR OLD.content IS NOT NEW.content
BEGIN
  DELETE FROM notes_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO notes_search_fts (rowid, title, tags, path, content)
  VALUES (NEW.fts_rowid, NEW.title, NEW.tags_text, NEW.path, NEW.content);
END;

CREATE TRIGGER IF NOT EXISTS trg_notes_offline_text_ad
AFTER DELETE ON notes_offline_text
BEGIN
  DELETE FROM notes_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS drive_search_items (
  fts_rowid INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id TEXT NOT NULL UNIQUE,
  parent_id TEXT,
  kind TEXT NOT NULL DEFAULT 'file' CHECK (kind IN ('file', 'folder')),
  name TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  extension TEXT NOT NULL DEFAULT '',
  media_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  tags_json TEXT NOT NULL DEFAULT '[]',
  tags_text TEXT NOT NULL DEFAULT '',
  modified_at TEXT NOT NULL DEFAULT '',
  modified_ms INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  indexed_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drive_search_items_parent
  ON drive_search_items (parent_id);

CREATE INDEX IF NOT EXISTS idx_drive_search_items_kind_starred
  ON drive_search_items (kind, starred, hidden, modified_ms DESC);

CREATE VIRTUAL TABLE IF NOT EXISTS drive_search_fts USING fts5(
  name,
  path,
  tags,
  extension,
  tokenize = 'unicode61 remove_diacritics 2',
  prefix = '2 3'
);

CREATE TRIGGER IF NOT EXISTS trg_drive_search_items_ai
AFTER INSERT ON drive_search_items
BEGIN
  INSERT INTO drive_search_fts (rowid, name, path, tags, extension)
  VALUES (NEW.fts_rowid, NEW.name, NEW.path, NEW.tags_text, NEW.extension);
END;

CREATE TRIGGER IF NOT EXISTS trg_drive_search_items_au
AFTER UPDATE OF name, path, tags_text, extension ON drive_search_items
WHEN OLD.name IS NOT NEW.name
  OR OLD.path IS NOT NEW.path
  OR OLD.tags_text IS NOT NEW.tags_text
  OR OLD.extension IS NOT NEW.extension
BEGIN
  DELETE FROM drive_search_fts WHERE rowid = OLD.fts_rowid;
  INSERT INTO drive_search_fts (rowid, name, path, tags, extension)
  VALUES (NEW.fts_rowid, NEW.name, NEW.path, NEW.tags_text, NEW.extension);
END;

CREATE TRIGGER IF NOT EXISTS trg_drive_search_items_ad
AFTER DELETE ON drive_search_items
BEGIN
  DELETE FROM drive_search_fts WHERE rowid = OLD.fts_rowid;
END;

CREATE TABLE IF NOT EXISTS automatic_cache_entries (
  cache_key TEXT PRIMARY KEY,
  content_etag TEXT NOT NULL DEFAULT '',
  category TEXT NOT NULL DEFAULT 'general',
  relative_path TEXT NOT NULL UNIQUE,
  mime_type TEXT,
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  last_accessed_ms INTEGER NOT NULL DEFAULT 0,
  access_seq INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_automatic_cache_entries_lru
  ON automatic_cache_entries (last_accessed_ms ASC, access_seq ASC, cache_key ASC);

CREATE INDEX IF NOT EXISTS idx_automatic_cache_entries_etag
  ON automatic_cache_entries (content_etag)
  WHERE content_etag <> '';

CREATE INDEX IF NOT EXISTS idx_automatic_cache_entries_category
  ON automatic_cache_entries (category);

CREATE TABLE IF NOT EXISTS recent_searches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  normalized_query TEXT NOT NULL UNIQUE,
  query TEXT NOT NULL,
  scope TEXT NOT NULL DEFAULT 'all',
  searched_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recent_searches_order
  ON recent_searches (searched_at DESC, id DESC);

CREATE TABLE IF NOT EXISTS recent_opened_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  item_key TEXT NOT NULL UNIQUE,
  pillar TEXT NOT NULL,
  item_id TEXT NOT NULL,
  title TEXT NOT NULL DEFAULT '',
  subtitle TEXT NOT NULL DEFAULT '',
  route TEXT,
  metadata_json TEXT,
  opened_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_recent_opened_items_order
  ON recent_opened_items (opened_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_recent_opened_items_pillar_item
  ON recent_opened_items (pillar, item_id);

CREATE TABLE IF NOT EXISTS mail_cached_conversations (
  thread_id TEXT PRIMARY KEY,
  account_id TEXT NOT NULL,
  primary_folder_id TEXT NOT NULL DEFAULT '',
  folder_ids_json TEXT NOT NULL DEFAULT '[]',
  subject TEXT NOT NULL DEFAULT '',
  latest_at TEXT NOT NULL DEFAULT '',
  latest_at_ms INTEGER NOT NULL DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
  summary_json TEXT,
  detail_json TEXT,
  cached_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mail_cached_conversations_account_date
  ON mail_cached_conversations (account_id, latest_at_ms DESC, thread_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_conversations_folder_date
  ON mail_cached_conversations (primary_folder_id, latest_at_ms DESC, thread_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_conversations_date
  ON mail_cached_conversations (latest_at_ms DESC, thread_id ASC);

CREATE TABLE IF NOT EXISTS mail_cached_conversation_folders (
  thread_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  latest_at_ms INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (thread_id, folder_id)
);

CREATE INDEX IF NOT EXISTS idx_mail_cached_conv_folders_lookup
  ON mail_cached_conversation_folders (folder_id, latest_at_ms DESC, thread_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_conv_folders_account
  ON mail_cached_conversation_folders (account_id, folder_id, latest_at_ms DESC, thread_id ASC);

CREATE TABLE IF NOT EXISTS mail_cached_messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  account_id TEXT NOT NULL,
  folder_id TEXT NOT NULL,
  date_iso TEXT NOT NULL DEFAULT '',
  date_ms INTEGER NOT NULL DEFAULT 0,
  is_read INTEGER NOT NULL DEFAULT 0 CHECK (is_read IN (0, 1)),
  is_flagged INTEGER NOT NULL DEFAULT 0 CHECK (is_flagged IN (0, 1)),
  summary_json TEXT,
  detail_json TEXT,
  safe_html_json TEXT,
  cached_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mail_cached_messages_thread
  ON mail_cached_messages (thread_id, date_ms ASC, message_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_messages_account_folder_date
  ON mail_cached_messages (account_id, folder_id, date_ms DESC, message_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_messages_folder_date
  ON mail_cached_messages (folder_id, date_ms DESC, message_id ASC);

CREATE INDEX IF NOT EXISTS idx_mail_cached_messages_date
  ON mail_cached_messages (date_ms DESC, message_id ASC);

CREATE TABLE IF NOT EXISTS calendar_cached_occurrences (
  occurrence_key TEXT PRIMARY KEY,
  event_id TEXT NOT NULL,
  recurrence_id TEXT NOT NULL DEFAULT '',
  calendar_id TEXT NOT NULL,
  start_iso TEXT NOT NULL,
  end_iso TEXT NOT NULL,
  start_ms INTEGER NOT NULL,
  end_ms INTEGER NOT NULL,
  all_day INTEGER NOT NULL DEFAULT 0 CHECK (all_day IN (0, 1)),
  payload_json TEXT NOT NULL,
  etag TEXT,
  sync_generation TEXT NOT NULL DEFAULT '',
  cached_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_calendar_cached_occurrences_range
  ON calendar_cached_occurrences (start_ms, end_ms, calendar_id);

CREATE INDEX IF NOT EXISTS idx_calendar_cached_occurrences_end_start
  ON calendar_cached_occurrences (end_ms, start_ms);

CREATE INDEX IF NOT EXISTS idx_calendar_cached_occurrences_calendar
  ON calendar_cached_occurrences (calendar_id, start_ms);

CREATE INDEX IF NOT EXISTS idx_calendar_cached_occurrences_event
  ON calendar_cached_occurrences (event_id, recurrence_id);

CREATE TABLE IF NOT EXISTS calendar_cached_events (
  event_id TEXT NOT NULL,
  recurrence_id TEXT NOT NULL DEFAULT '',
  calendar_id TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  etag TEXT,
  cached_at TEXT NOT NULL,
  PRIMARY KEY (event_id, recurrence_id)
);

CREATE INDEX IF NOT EXISTS idx_calendar_cached_events_calendar
  ON calendar_cached_events (calendar_id);

CREATE TABLE IF NOT EXISTS contacts_cached_items (
  contact_id TEXT PRIMARY KEY,
  address_book_id TEXT NOT NULL,
  display_name TEXT NOT NULL DEFAULT '',
  first_name TEXT NOT NULL DEFAULT '',
  last_name TEXT NOT NULL DEFAULT '',
  sort_first TEXT NOT NULL DEFAULT '',
  sort_last TEXT NOT NULL DEFAULT '',
  group_ids_json TEXT NOT NULL DEFAULT '[]',
  summary_json TEXT NOT NULL,
  detail_json TEXT,
  etag TEXT,
  cached_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_contacts_cached_items_book_first
  ON contacts_cached_items (address_book_id, sort_first ASC, contact_id ASC);

CREATE INDEX IF NOT EXISTS idx_contacts_cached_items_book_last
  ON contacts_cached_items (address_book_id, sort_last ASC, contact_id ASC);

CREATE INDEX IF NOT EXISTS idx_contacts_cached_items_first
  ON contacts_cached_items (sort_first ASC, contact_id ASC);

CREATE INDEX IF NOT EXISTS idx_contacts_cached_items_last
  ON contacts_cached_items (sort_last ASC, contact_id ASC);

CREATE TABLE IF NOT EXISTS drive_cached_items (
  item_id TEXT PRIMARY KEY,
  parent_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'file' CHECK (kind IN ('file', 'folder')),
  name TEXT NOT NULL DEFAULT '',
  name_lower TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  mime_type TEXT NOT NULL DEFAULT '',
  size_bytes INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  starred INTEGER NOT NULL DEFAULT 0 CHECK (starred IN (0, 1)),
  hidden INTEGER NOT NULL DEFAULT 0 CHECK (hidden IN (0, 1)),
  modified_at TEXT NOT NULL DEFAULT '',
  modified_ms INTEGER NOT NULL DEFAULT 0,
  etag TEXT,
  write_etag TEXT,
  sync_generation TEXT NOT NULL DEFAULT '',
  item_json TEXT NOT NULL,
  cached_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_parent_name
  ON drive_cached_items (parent_id, hidden, kind, name_lower ASC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_parent_modified
  ON drive_cached_items (parent_id, hidden, modified_ms DESC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_parent_size
  ON drive_cached_items (parent_id, hidden, size_bytes DESC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_starred
  ON drive_cached_items (starred, hidden, name_lower ASC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_recent
  ON drive_cached_items (kind, hidden, modified_ms DESC, item_id ASC);

CREATE INDEX IF NOT EXISTS idx_drive_cached_items_path
  ON drive_cached_items (path);
`;

export interface QuerySnapshotRecord {
  readonly queryHash: string;
  readonly queryKey: QueryKey;
  readonly data: unknown;
  readonly dataUpdatedAt: number;
  readonly etag: string | null;
  readonly latestSeq: string | null;
  readonly persistedAt: string;
}

export interface SyncCursorRecord {
  readonly lastSeq: string;
  readonly updatedAt: string;
}

export interface OpenCacheDatabaseOptions {
  readonly dbPath: string;
  readonly driver: SqliteDatabaseDriver;
  /** Override schema version in tests to verify cache-only rebuild behavior. */
  readonly schemaVersion?: number;
  readonly now?: () => string;
  /**
   * Optional disk-cleanup hook invoked on EVERY cache rebuild (schema bump,
   * corruption recovery, or explicit `rebuild()` / 410 resync) right after the
   * old `cache.db` is deleted and before the fresh database is reopened, so
   * `automatic-cache/` can never accumulate orphan files across rebuilds.
   */
  readonly onBeforeRebuildReopen?: () => Promise<void>;
}

export interface OpenCacheDatabaseResult {
  readonly store: CacheStore;
  readonly rebuilt: boolean;
  readonly previousSchemaVersion: number | null;
}

export interface CacheStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  saveQuerySnapshot(snapshot: QuerySnapshotRecord, options?: CacheOperationOptions): Promise<void>;
  saveQuerySnapshots(
    snapshots: readonly QuerySnapshotRecord[],
    options?: CacheOperationOptions,
  ): Promise<void>;
  getQuerySnapshot(queryHash: string): Promise<QuerySnapshotRecord | null>;
  listQuerySnapshots(): Promise<QuerySnapshotRecord[]>;
  deleteQuerySnapshot(queryHash: string, options?: CacheOperationOptions): Promise<void>;
  deleteQuerySnapshots(
    queryHashes: readonly string[],
    options?: CacheOperationOptions,
  ): Promise<void>;
  clearQuerySnapshots(): Promise<void>;
  getSyncCursor(): Promise<SyncCursorRecord | null>;
  setSyncCursor(lastSeq: string | bigint, updatedAt?: string): Promise<void>;
  clearSyncCursor(): Promise<void>;
  getValue<T = unknown>(key: string): Promise<T | null>;
  setValue<T = unknown>(key: string, value: T, updatedAt?: string): Promise<void>;
  deleteValue(key: string): Promise<void>;
  /** Executes read/write queries serialized against cache lifecycle (`rebuild()`/`close()`). */
  withDatabase<T>(
    fn: (db: SqliteQueryExecutor) => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T>;
  /** Executes a transaction serialized against cache lifecycle (`rebuild()`/`close()`). */
  withTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T>;
  /**
   * Deletes and recreates ONLY the cache DB file (plus disk-cleanup hook for
   * `automatic-cache/`), preserving `durable.db` and `available-offline/` untouched.
   */
  rebuild(): Promise<void>;
  /** Subscribes to post-rebuild notifications (e.g. to trigger offline note re-hydration). */
  onRebuild(listener: () => void): () => void;
  close(): Promise<void>;
}

interface RawQuerySnapshotRow {
  readonly query_hash: string;
  readonly query_key_json: string;
  readonly data_json: string;
  readonly data_updated_at: number;
  readonly etag: string | null;
  readonly latest_seq: string | null;
  readonly persisted_at: string;
  readonly [key: string]: unknown;
}

interface RawSyncCursorRow {
  readonly last_seq: string;
  readonly updated_at: string;
  readonly [key: string]: unknown;
}

interface RawCacheValueRow {
  readonly value_json: string;
  readonly [key: string]: unknown;
}

function validateSchemaVersion(version: number): number {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Cache schema version must be a positive integer (got ${version})`);
  }
  return version;
}

function normalizeSeqString(seq: string | bigint): string {
  if (typeof seq === 'bigint') {
    if (seq < 0n) {
      throw new Error(`Sync cursor sequence must be non-negative (got ${seq.toString()})`);
    }
    return seq.toString();
  }
  const trimmed = seq.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`Sync cursor sequence must be a non-negative integer string (got ${seq})`);
  }
  return trimmed;
}

async function configureCachePragmas(db: SqliteDatabase): Promise<void> {
  await db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;');
}

async function readUserVersion(db: SqliteDatabase): Promise<number> {
  const row = await db.getFirst<{ user_version?: number }>('PRAGMA user_version');
  return typeof row?.user_version === 'number' ? row.user_version : 0;
}

async function listUserTables(db: SqliteDatabase): Promise<string[]> {
  const rows = await db.getAll<{ name: string }>(
    `SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`,
  );
  return rows.map((row) => row.name);
}

async function initializeFreshCacheSchema(
  db: SqliteDatabase,
  schemaVersion: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    await tx.exec(CACHE_SCHEMA_SQL);
    await tx.exec(`PRAGMA user_version = ${schemaVersion}`);
  });
}

function isSqliteCorruptionError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false;
  }
  const err = error as { code?: unknown; errcode?: unknown; message?: unknown };
  const code = String(err.code ?? '');
  const errcode = typeof err.errcode === 'number' ? err.errcode : null;
  const message = String(err.message ?? '');
  // SQLITE_CORRUPT (11) or SQLITE_NOTADB (26) (including extended codes masking to 11/26).
  if (errcode !== null && ((errcode & 0xff) === 11 || (errcode & 0xff) === 26)) {
    return true;
  }
  return (
    /SQLITE_CORRUPT|SQLITE_NOTADB/i.test(code) ||
    /file is not a database|database disk image is malformed|malformed|SQLITE_CORRUPT|SQLITE_NOTADB/i.test(
      message,
    )
  );
}

async function openAndInitializeCacheHandle(
  dbPath: string,
  driver: SqliteDatabaseDriver,
  schemaVersion: number,
  onBeforeRebuildReopen?: () => Promise<void>,
): Promise<{
  readonly db: SqliteDatabase;
  readonly rebuilt: boolean;
  readonly previousSchemaVersion: number | null;
}> {
  let db: SqliteDatabase | null = null;
  let previousSchemaVersion: number | null = null;
  let needsRebuild = false;

  try {
    db = await driver.open(dbPath);
    await configureCachePragmas(db);
    const currentVersion = await readUserVersion(db);
    const tables = await listUserTables(db);

    if (currentVersion === 0) {
      if (tables.length === 0) {
        await initializeFreshCacheSchema(db, schemaVersion);
        return { db, rebuilt: false, previousSchemaVersion: null };
      }
      // Unversioned pre-existing tables cannot be trusted; rebuild cleanly.
      previousSchemaVersion = 0;
      needsRebuild = true;
    } else if (currentVersion !== schemaVersion) {
      previousSchemaVersion = currentVersion;
      needsRebuild = true;
    } else {
      const tableSet = new Set(tables);
      const hasAllRequired = REQUIRED_CACHE_TABLES.every((table) => tableSet.has(table));
      if (!hasAllRequired) {
        previousSchemaVersion = currentVersion;
        needsRebuild = true;
      } else {
        return { db, rebuilt: false, previousSchemaVersion: null };
      }
    }
  } catch (error) {
    if (!isSqliteCorruptionError(error)) {
      if (db) {
        await db.close().catch(() => undefined);
      }
      throw error;
    }
    needsRebuild = true;
  }

  if (db) {
    try {
      await db.close();
    } catch {
      // Ignore close errors on corrupt handles before deleting the cache file.
    }
  }

  if (!needsRebuild) {
    throw new Error('Unreachable cache initialization state');
  }

  // ADR-0036: Delete ONLY the cache DB file (and its WAL/SHM sidecars), never migrating it,
  // and clear/reconcile `automatic-cache/` so no orphaned cache files escape the 2 GiB cap.
  await driver.deleteFile(dbPath);
  if (onBeforeRebuildReopen) {
    await onBeforeRebuildReopen();
  }
  const freshDb = await driver.open(dbPath);
  try {
    await configureCachePragmas(freshDb);
    await initializeFreshCacheSchema(freshDb, schemaVersion);
    return { db: freshDb, rebuilt: true, previousSchemaVersion };
  } catch (error) {
    await freshDb.close().catch(() => undefined);
    throw error;
  }
}

const SERIALIZED_TYPE_KEY = '__outpostSerializedType';

function serializeQuerySnapshotData(data: unknown): string | undefined {
  return JSON.stringify(data, (_key, value: unknown) => {
    if (value instanceof Map) {
      return {
        [SERIALIZED_TYPE_KEY]: 'Map',
        entries: Array.from(value.entries()),
      };
    }
    if (value instanceof Set) {
      return {
        [SERIALIZED_TYPE_KEY]: 'Set',
        values: Array.from(value.values()),
      };
    }
    return value;
  });
}

function deserializeQuerySnapshotData(rawJson: string): unknown {
  return JSON.parse(rawJson, (_key, value: unknown) => {
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      const tagged = value as Record<string, unknown>;
      if (tagged[SERIALIZED_TYPE_KEY] === 'Map' && Array.isArray(tagged.entries)) {
        return new Map(tagged.entries as [unknown, unknown][]);
      }
      if (tagged[SERIALIZED_TYPE_KEY] === 'Set' && Array.isArray(tagged.values)) {
        return new Set(tagged.values);
      }
    }
    return value;
  });
}

function decodeSnapshotRow(row: RawQuerySnapshotRow): QuerySnapshotRecord | null {
  try {
    const queryKey = JSON.parse(row.query_key_json) as QueryKey;
    const data = deserializeQuerySnapshotData(row.data_json);
    return {
      queryHash: row.query_hash,
      queryKey,
      data,
      dataUpdatedAt: Number(row.data_updated_at),
      etag: row.etag ?? null,
      latestSeq: row.latest_seq ?? null,
      persistedAt: row.persisted_at,
    };
  } catch {
    return null;
  }
}

const ftsWriteQueueByStore = new WeakMap<CacheStore, Promise<void>>();

/**
 * Serializes burst SQLite `cache.db` FTS5 write tasks per `CacheStore` so
 * concurrent catch-up sync, Notes hydration, Contacts prefetch, and Drive/Mail
 * indexing never contend on overlapping `BEGIN IMMEDIATE` write locks.
 */
export function serializeCacheFtsWrite<T>(
  cache: CacheStore,
  task: () => Promise<T>,
): Promise<T> {
  const prev = ftsWriteQueueByStore.get(cache) ?? Promise.resolve();
  const next = prev.then(task, task);
  const tail = next.then(
    () => undefined,
    () => undefined,
  );
  ftsWriteQueueByStore.set(cache, tail);
  return next;
}

type InternalCacheQueueLane = 'normal' | 'lifecycle' | 'background';

interface QueuedCacheOperation {
  readonly lane: InternalCacheQueueLane;
  readonly run: () => Promise<void>;
}

class SqliteCacheStore implements CacheStore {
  readonly dbPath: string;
  readonly schemaVersion: number;
  private readonly driver: SqliteDatabaseDriver;
  private readonly now: () => string;
  private readonly onBeforeRebuildReopen?: () => Promise<void>;
  private readonly rebuildListeners = new Set<() => void>();
  private db: SqliteDatabase | null;
  private running = false;
  private readonly pendingQueue: QueuedCacheOperation[] = [];

  constructor(
    dbPath: string,
    schemaVersion: number,
    driver: SqliteDatabaseDriver,
    db: SqliteDatabase,
    now: () => string,
    onBeforeRebuildReopen?: () => Promise<void>,
  ) {
    this.dbPath = dbPath;
    this.schemaVersion = schemaVersion;
    this.driver = driver;
    this.db = db;
    this.now = now;
    this.onBeforeRebuildReopen = onBeforeRebuildReopen;
  }

  private dequeueNext(): QueuedCacheOperation | null {
    if (this.pendingQueue.length === 0) {
      return null;
    }
    // Treat `lifecycle` (`rebuild()` / `close()`) as a strict barrier:
    // - No operation queued AFTER a lifecycle barrier may overtake it.
    // - `normal` operations queued BEFORE the barrier run ahead of it and ahead of `background`.
    // - If only `background` operations sit ahead of a barrier, run the barrier immediately
    //   so sign-out/wipe or cache rebuild is never stalled by bulk FTS5 writes.
    const firstBarrierIndex = this.pendingQueue.findIndex((op) => op.lane === 'lifecycle');
    if (firstBarrierIndex === 0) {
      return this.pendingQueue.shift() ?? null;
    }
    const searchLimit = firstBarrierIndex >= 0 ? firstBarrierIndex : this.pendingQueue.length;
    for (let i = 0; i < searchLimit; i += 1) {
      if (this.pendingQueue[i]!.lane === 'normal') {
        return this.pendingQueue.splice(i, 1)[0] ?? null;
      }
    }
    if (firstBarrierIndex > 0) {
      return this.pendingQueue.splice(firstBarrierIndex, 1)[0] ?? null;
    }
    return this.pendingQueue.shift() ?? null;
  }

  private pumpQueue(): void {
    if (this.running) {
      return;
    }
    const next = this.dequeueNext();
    if (!next) {
      return;
    }
    this.running = true;
    void next.run().finally(() => {
      this.running = false;
      this.pumpQueue();
    });
  }

  private enqueue<T>(lane: InternalCacheQueueLane, fn: () => Promise<T>): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.pendingQueue.push({
        lane,
        run: async () => {
          try {
            resolve(await fn());
          } catch (error) {
            reject(error);
          }
        },
      });
      this.pumpQueue();
    });
  }

  private runSerialized<T>(
    fn: (db: SqliteDatabase) => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T> {
    const lane: InternalCacheQueueLane =
      options?.priority === 'background' ? 'background' : 'normal';
    return this.enqueue(lane, async () => {
      if (!this.db) {
        throw new Error(`Cache database is closed: ${this.dbPath}`);
      }
      return fn(this.db);
    });
  }

  saveQuerySnapshot(
    snapshot: QuerySnapshotRecord,
    options?: CacheOperationOptions,
  ): Promise<void> {
    return this.saveQuerySnapshots([snapshot], options);
  }

  saveQuerySnapshots(
    snapshots: readonly QuerySnapshotRecord[],
    options?: CacheOperationOptions,
  ): Promise<void> {
    if (snapshots.length === 0) {
      return Promise.resolve();
    }
    return this.runSerialized(async (db) => {
      await db.transaction(async (tx) => {
        for (const snapshot of snapshots) {
          const queryKeyJson = JSON.stringify(snapshot.queryKey);
          const dataJson = serializeQuerySnapshotData(snapshot.data);
          if (dataJson === undefined) {
            continue;
          }
          await tx.run(
            `INSERT INTO query_snapshots (
              query_hash,
              query_key_json,
              data_json,
              data_updated_at,
              etag,
              latest_seq,
              persisted_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(query_hash) DO UPDATE SET
              query_key_json = excluded.query_key_json,
              data_json = excluded.data_json,
              data_updated_at = excluded.data_updated_at,
              etag = excluded.etag,
              latest_seq = excluded.latest_seq,
              persisted_at = excluded.persisted_at`,
            [
              snapshot.queryHash,
              queryKeyJson,
              dataJson,
              snapshot.dataUpdatedAt,
              snapshot.etag,
              snapshot.latestSeq,
              snapshot.persistedAt,
            ],
          );
        }
      });
    }, options);
  }

  getQuerySnapshot(queryHash: string): Promise<QuerySnapshotRecord | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawQuerySnapshotRow>(
        `SELECT query_hash, query_key_json, data_json, data_updated_at, etag, latest_seq, persisted_at
         FROM query_snapshots
         WHERE query_hash = ?`,
        [queryHash],
      );
      if (!row) {
        return null;
      }
      return decodeSnapshotRow(row);
    });
  }

  listQuerySnapshots(): Promise<QuerySnapshotRecord[]> {
    return this.runSerialized(async (db) => {
      const rows = await db.getAll<RawQuerySnapshotRow>(
        `SELECT query_hash, query_key_json, data_json, data_updated_at, etag, latest_seq, persisted_at
         FROM query_snapshots
         ORDER BY data_updated_at DESC, query_hash ASC`,
      );
      const decoded: QuerySnapshotRecord[] = [];
      for (const row of rows) {
        const parsed = decodeSnapshotRow(row);
        if (parsed) {
          decoded.push(parsed);
        }
      }
      return decoded;
    });
  }

  deleteQuerySnapshot(queryHash: string, options?: CacheOperationOptions): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM query_snapshots WHERE query_hash = ?', [queryHash]);
    }, options);
  }

  deleteQuerySnapshots(
    queryHashes: readonly string[],
    options?: CacheOperationOptions,
  ): Promise<void> {
    if (queryHashes.length === 0) {
      return Promise.resolve();
    }
    return this.runSerialized(async (db) => {
      await db.transaction(async (tx) => {
        for (const queryHash of queryHashes) {
          await tx.run('DELETE FROM query_snapshots WHERE query_hash = ?', [queryHash]);
        }
      });
    }, options);
  }

  clearQuerySnapshots(): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM query_snapshots');
    });
  }

  getSyncCursor(): Promise<SyncCursorRecord | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawSyncCursorRow>(
        'SELECT last_seq, updated_at FROM sync_cursor WHERE id = 1',
      );
      if (!row) {
        return null;
      }
      return {
        lastSeq: row.last_seq,
        updatedAt: row.updated_at,
      };
    });
  }

  setSyncCursor(lastSeq: string | bigint, updatedAt?: string): Promise<void> {
    const normalized = normalizeSeqString(lastSeq);
    const timestamp = updatedAt ?? this.now();
    return this.runSerialized(async (db) => {
      await db.run(
        `INSERT INTO sync_cursor (id, last_seq, updated_at)
         VALUES (1, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           last_seq = excluded.last_seq,
           updated_at = excluded.updated_at`,
        [normalized, timestamp],
      );
    });
  }

  clearSyncCursor(): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM sync_cursor WHERE id = 1');
    });
  }

  getValue<T = unknown>(key: string): Promise<T | null> {
    return this.runSerialized(async (db) => {
      const row = await db.getFirst<RawCacheValueRow>(
        'SELECT value_json FROM cache_values WHERE key = ?',
        [key],
      );
      if (!row) {
        return null;
      }
      try {
        return JSON.parse(row.value_json) as T;
      } catch {
        return null;
      }
    });
  }

  setValue<T = unknown>(key: string, value: T, updatedAt?: string): Promise<void> {
    const serialized = JSON.stringify(value);
    if (serialized === undefined) {
      throw new Error(`Cache value for key "${key}" is not JSON-serializable`);
    }
    const timestamp = updatedAt ?? this.now();
    return this.runSerialized(async (db) => {
      await db.run(
        `INSERT INTO cache_values (key, value_json, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value_json = excluded.value_json,
           updated_at = excluded.updated_at`,
        [key, serialized, timestamp],
      );
    });
  }

  deleteValue(key: string): Promise<void> {
    return this.runSerialized(async (db) => {
      await db.run('DELETE FROM cache_values WHERE key = ?', [key]);
    });
  }

  withDatabase<T>(
    fn: (db: SqliteQueryExecutor) => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T> {
    return this.runSerialized((db) => fn(db), options);
  }

  withTransaction<T>(
    fn: (tx: SqliteTransaction) => Promise<T>,
    options?: CacheOperationOptions,
  ): Promise<T> {
    return this.runSerialized((db) => db.transaction(fn), options);
  }

  rebuild(): Promise<void> {
    return this.enqueue('lifecycle', async () => {
      if (this.db) {
        const previous = this.db;
        // Close before clearing `this.db` or deleting files so a failed close
        // never wedges the store or unlinks WAL files under a live handle.
        await previous.close();
        this.db = null;
      }
      await this.driver.deleteFile(this.dbPath);
      if (this.onBeforeRebuildReopen) {
        await this.onBeforeRebuildReopen();
      }
      const fresh = await this.driver.open(this.dbPath);
      try {
        await configureCachePragmas(fresh);
        await initializeFreshCacheSchema(fresh, this.schemaVersion);
        this.db = fresh;
      } catch (error) {
        await fresh.close().catch(() => undefined);
        throw error;
      }
    }).then(() => {
      for (const listener of [...this.rebuildListeners]) {
        if (!this.rebuildListeners.has(listener)) {
          continue;
        }
        try {
          listener();
        } catch {
          // Never let a post-rebuild listener abort cache rebuild completion.
        }
      }
    });
  }

  onRebuild(listener: () => void): () => void {
    this.rebuildListeners.add(listener);
    return () => {
      this.rebuildListeners.delete(listener);
    };
  }

  close(): Promise<void> {
    return this.enqueue('lifecycle', async () => {
      if (!this.db) {
        return;
      }
      const current = this.db;
      this.db = null;
      await current.close();
    });
  }
}

/**
 * Opens the disposable per-Instance/User cache SQLite database.
 * If the cache schema version changed (or the file is corrupt), deletes and
 * rebuilds ONLY the cache database without touching the durable database.
 */
export async function openCacheDatabase(
  options: OpenCacheDatabaseOptions,
): Promise<OpenCacheDatabaseResult> {
  const schemaVersion = validateSchemaVersion(options.schemaVersion ?? CACHE_SCHEMA_VERSION);
  const now = options.now ?? (() => new Date().toISOString());

  const { db, rebuilt, previousSchemaVersion } = await openAndInitializeCacheHandle(
    options.dbPath,
    options.driver,
    schemaVersion,
    options.onBeforeRebuildReopen,
  );

  const store = new SqliteCacheStore(
    options.dbPath,
    schemaVersion,
    options.driver,
    db,
    now,
    options.onBeforeRebuildReopen,
  );
  return { store, rebuilt, previousSchemaVersion };
}

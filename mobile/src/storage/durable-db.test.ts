import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import {
  CURRENT_DURABLE_SCHEMA_VERSION,
  DURABLE_MIGRATIONS,
  DurableStorageMigrationError,
  type DurableMigration,
} from './durable-migrations';
import { openDurableDatabase } from './durable-db';
import {
  buildStagedInlinePlaceholder,
  createDurableMailStagingStore,
  DurableStagingPathError,
  UnsupportedInlineImageTypeError,
} from './durable-staging';
import { createDurableAvailableOfflineStore } from './available-offline-store';
import { createDurableDriveStagingStore } from './durable-drive-staging';
import { createDurableNotesStagingStore } from './durable-notes-staging';
import { createDurableWave2StagingStore } from './durable-wave2-staging';
import {
  createNodeBinaryFileStore,
  createNodeSqliteDriver,
} from './node-sqlite-adapter';
import { buildStorageLayout } from './paths';

/**
 * Independent frozen v1 durable database fixture written by schema version 1
 * (before migration 2 added retry timestamps, display_label, available_offline_marks,
 * and upload_jobs). Kept as a frozen literal independent of DURABLE_MIGRATIONS so
 * the upgrade test genuinely proves forward-only migration compatibility (ADR-0036).
 */
const FROZEN_V1_FIXTURE_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE pending_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  if_match TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'failed', 'conflict', 'waiting_user')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_pending_changes_item_seq ON pending_changes (item_key, seq);
CREATE INDEX idx_pending_changes_status_seq ON pending_changes (status, seq);

INSERT INTO schema_migrations (version, name, applied_at)
VALUES (1, '0001_initial_pending_changes', '2026-11-01T08:00:00.000Z');

INSERT INTO pending_changes (
  id, item_key, entity_type, entity_id, action, payload_json,
  idempotency_key, if_match, status, attempt_count, last_error, last_error_code,
  created_at, updated_at
) VALUES
  (
    'chg_v1_note_edit',
    'note:nt_42',
    'note',
    'nt_42',
    'note.update',
    '{"title":"Train notes","body":"Draft typed offline"}',
    'idem-v1-note-42-1',
    '"etag-note-7"',
    'pending',
    1,
    'network_timeout',
    'transient_network',
    '2026-11-01T08:15:00.000Z',
    '2026-11-01T08:16:00.000Z'
  ),
  (
    'chg_v1_task_done',
    'task:tsk_99',
    'task',
    'tsk_99',
    'task.complete',
    '{"completed":true}',
    'idem-v1-task-99-1',
    NULL,
    'failed',
    3,
    '503 Service Unavailable',
    'http_503',
    '2026-11-01T08:20:00.000Z',
    '2026-11-01T08:25:00.000Z'
  );

PRAGMA user_version = 1;
`;

/**
 * Independent frozen Wave 0 (v2) durable database fixture written by schema version 2
 * (before migration 3 added `mail_pending_drafts` and `mail_staged_attachments`).
 * Kept as a frozen literal independent of DURABLE_MIGRATIONS so the upgrade test
 * genuinely proves forward-only migration compatibility from Wave 0 -> Wave 1 (ADR-0036).
 */
const FROZEN_V2_FIXTURE_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE pending_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  if_match TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'failed', 'conflict', 'waiting_user')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_attempt_at TEXT,
  next_retry_at TEXT,
  display_label TEXT
);

CREATE INDEX idx_pending_changes_item_seq ON pending_changes (item_key, seq);
CREATE INDEX idx_pending_changes_status_seq ON pending_changes (status, seq);
CREATE INDEX idx_pending_changes_status_retry ON pending_changes (status, next_retry_at, seq);

CREATE TABLE available_offline_marks (
  item_id TEXT PRIMARY KEY,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('file', 'folder')),
  local_rel_path TEXT,
  etag TEXT,
  marked_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE TABLE upload_jobs (
  id TEXT PRIMARY KEY,
  local_rel_path TEXT NOT NULL,
  target_parent_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT,
  byte_size INTEGER NOT NULL,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  tus_upload_url TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'uploading', 'paused', 'failed', 'completed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_upload_jobs_status_created ON upload_jobs (status, created_at);

INSERT INTO schema_migrations (version, name, applied_at) VALUES
  (1, '0001_initial_pending_changes', '2026-11-01T08:00:00.000Z'),
  (2, '0002_durable_retry_and_offline_tables', '2026-12-01T09:00:00.000Z');

INSERT INTO pending_changes (
  id, item_key, entity_type, entity_id, action, payload_json,
  idempotency_key, if_match, status, attempt_count, last_error, last_error_code,
  last_attempt_at, next_retry_at, display_label, created_at, updated_at
) VALUES
  (
    'chg_v2_pref_patch',
    'preferences:me',
    'preferences',
    'me',
    'test.pref.patch',
    '{"theme":"dark"}',
    '11111111-1111-4111-8111-111111111111',
    '"etag-pref-4"',
    'pending',
    1,
    'offline',
    'network_error',
    '2026-12-10T10:05:00.000Z',
    '2026-12-10T10:06:00.000Z',
    'Update theme',
    '2026-12-10T10:00:00.000Z',
    '2026-12-10T10:05:00.000Z'
  );

INSERT INTO available_offline_marks (
  item_id, item_kind, local_rel_path, etag, marked_at, synced_at
) VALUES (
  'itm_offline_doc_1',
  'file',
  'docs/handbook.pdf',
  '"etag-doc-1"',
  '2026-12-10T10:00:00.000Z',
  '2026-12-10T10:01:00.000Z'
);

INSERT INTO upload_jobs (
  id, local_rel_path, target_parent_id, filename, mime_type,
  byte_size, bytes_uploaded, tus_upload_url, idempotency_key, status,
  attempt_count, last_error, created_at, updated_at
) VALUES (
  'upl_v2_photo_1',
  'pending-photo.jpg',
  'fld_root',
  'photo.jpg',
  'image/jpeg',
  4096,
  1024,
  NULL,
  '22222222-2222-4222-8222-222222222222',
  'paused',
  1,
  NULL,
  '2026-12-10T10:02:00.000Z',
  '2026-12-10T10:03:00.000Z'
);

PRAGMA user_version = 2;
`;

/**
 * Independent frozen Wave 1 (v3) durable database fixture written by schema version 3
 * (before migration 4 added `wave2_pending_entity_links` and
 * `task_description_conflicts`). Kept as a frozen literal independent of
 * DURABLE_MIGRATIONS so the upgrade test genuinely proves forward-only migration
 * compatibility from Wave 1 -> Wave 2 (ADR-0036).
 */
const FROZEN_V3_FIXTURE_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE pending_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  if_match TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'failed', 'conflict', 'waiting_user')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_attempt_at TEXT,
  next_retry_at TEXT,
  display_label TEXT
);

CREATE INDEX idx_pending_changes_item_seq ON pending_changes (item_key, seq);
CREATE INDEX idx_pending_changes_status_seq ON pending_changes (status, seq);
CREATE INDEX idx_pending_changes_status_retry ON pending_changes (status, next_retry_at, seq);

CREATE TABLE available_offline_marks (
  item_id TEXT PRIMARY KEY,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('file', 'folder')),
  local_rel_path TEXT,
  etag TEXT,
  marked_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE TABLE upload_jobs (
  id TEXT PRIMARY KEY,
  local_rel_path TEXT NOT NULL,
  target_parent_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT,
  byte_size INTEGER NOT NULL,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  tus_upload_url TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'uploading', 'paused', 'failed', 'completed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_upload_jobs_status_created ON upload_jobs (status, created_at);

CREATE TABLE mail_pending_drafts (
  local_draft_id TEXT PRIMARY KEY,
  server_draft_id TEXT,
  etag TEXT,
  etag_trusted INTEGER NOT NULL DEFAULT 0 CHECK (etag_trusted IN (0, 1)),
  create_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (create_dispatched IN (0, 1)),
  create_idempotency_key TEXT,
  send_idempotency_key TEXT,
  has_calendar_invite INTEGER NOT NULL DEFAULT 0 CHECK (has_calendar_invite IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_mail_pending_drafts_server_id
  ON mail_pending_drafts (server_draft_id)
  WHERE server_draft_id IS NOT NULL;

CREATE TABLE mail_staged_attachments (
  id TEXT PRIMARY KEY,
  draft_local_key TEXT NOT NULL,
  pending_change_id TEXT,
  placeholder_id TEXT,
  local_rel_path TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  is_inline INTEGER NOT NULL DEFAULT 0 CHECK (is_inline IN (0, 1)),
  width INTEGER,
  height INTEGER,
  server_draft_id TEXT,
  server_attachment_id TEXT,
  server_content_url TEXT,
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'uploading', 'uploaded', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_mail_staged_attachments_draft
  ON mail_staged_attachments (draft_local_key, created_at);
CREATE INDEX idx_mail_staged_attachments_pending
  ON mail_staged_attachments (pending_change_id);

INSERT INTO schema_migrations (version, name, applied_at) VALUES
  (1, '0001_initial_pending_changes', '2026-11-01T08:00:00.000Z'),
  (2, '0002_durable_retry_and_offline_tables', '2026-12-01T09:00:00.000Z'),
  (3, '0003_wave1_mail_pending_staging', '2026-12-19T12:00:00.000Z');

INSERT INTO pending_changes (
  id, item_key, entity_type, entity_id, action, payload_json,
  idempotency_key, if_match, status, attempt_count, last_error, last_error_code,
  last_attempt_at, next_retry_at, display_label, created_at, updated_at
) VALUES
  (
    'chg_v3_mail_archive',
    'mail_msg:msg_101',
    'mail_message',
    'msg_101',
    'mail.triage.archive',
    '{"messageIds":["msg_101"]}',
    '33333333-3333-4333-8333-333333333333',
    NULL,
    'pending',
    0,
    NULL,
    NULL,
    NULL,
    NULL,
    'Archive message',
    '2026-12-19T15:00:00.000Z',
    '2026-12-19T15:00:00.000Z'
  );

INSERT INTO mail_pending_drafts (
  local_draft_id, server_draft_id, etag, etag_trusted, create_dispatched,
  create_idempotency_key, send_idempotency_key, has_calendar_invite,
  created_at, updated_at
) VALUES (
  'local_drf_v3_1',
  'drf_srv_v3_1',
  '"etag-drf-1"',
  1,
  1,
  '44444444-4444-4444-8444-444444444444',
  '55555555-5555-4555-8555-555555555555',
  0,
  '2026-12-19T15:01:00.000Z',
  '2026-12-19T15:02:00.000Z'
);

INSERT INTO mail_staged_attachments (
  id, draft_local_key, pending_change_id, placeholder_id, local_rel_path,
  filename, content_type, byte_size, is_inline, width, height,
  server_draft_id, server_attachment_id, server_content_url, status,
  created_at, updated_at
) VALUES (
  'stg_v3_att_1',
  'local_drf_v3_1',
  NULL,
  'outpost-staged://stg_v3_att_1',
  'mail-attachments/drf_v3/stg_v3_att_1.jpg',
  'inline.jpg',
  'image/jpeg',
  2048,
  1,
  320,
  240,
  'drf_srv_v3_1',
  NULL,
  NULL,
  'staged',
  '2026-12-19T15:01:00.000Z',
  '2026-12-19T15:01:00.000Z'
);

PRAGMA user_version = 3;
`;

/**
 * Independent frozen v4 (Wave 2) durable database fixture. Kept as a literal
 * independent of DURABLE_MIGRATIONS so the v4 -> v5 upgrade test proves real
 * forward compatibility for devices already running Wave 2 (ADR-0036).
 */
const FROZEN_V4_FIXTURE_SQL = `
PRAGMA journal_mode = WAL;
PRAGMA synchronous = FULL;
PRAGMA foreign_keys = ON;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);

CREATE TABLE pending_changes (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  item_key TEXT NOT NULL,
  entity_type TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  action TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  idempotency_key TEXT NOT NULL UNIQUE,
  if_match TEXT,
  status TEXT NOT NULL CHECK (status IN ('pending', 'in_flight', 'failed', 'conflict', 'waiting_user')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  last_error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_attempt_at TEXT,
  next_retry_at TEXT,
  display_label TEXT
);

CREATE INDEX idx_pending_changes_item_seq ON pending_changes (item_key, seq);
CREATE INDEX idx_pending_changes_status_seq ON pending_changes (status, seq);
CREATE INDEX idx_pending_changes_status_retry ON pending_changes (status, next_retry_at, seq);

CREATE TABLE available_offline_marks (
  item_id TEXT PRIMARY KEY,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('file', 'folder')),
  local_rel_path TEXT,
  etag TEXT,
  marked_at TEXT NOT NULL,
  synced_at TEXT
);

CREATE TABLE upload_jobs (
  id TEXT PRIMARY KEY,
  local_rel_path TEXT NOT NULL,
  target_parent_id TEXT,
  filename TEXT NOT NULL,
  mime_type TEXT,
  byte_size INTEGER NOT NULL,
  bytes_uploaded INTEGER NOT NULL DEFAULT 0,
  tus_upload_url TEXT,
  idempotency_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('queued', 'uploading', 'paused', 'failed', 'completed')),
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_upload_jobs_status_created ON upload_jobs (status, created_at);

CREATE TABLE mail_pending_drafts (
  local_draft_id TEXT PRIMARY KEY,
  server_draft_id TEXT,
  etag TEXT,
  etag_trusted INTEGER NOT NULL DEFAULT 0 CHECK (etag_trusted IN (0, 1)),
  create_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (create_dispatched IN (0, 1)),
  create_idempotency_key TEXT,
  send_idempotency_key TEXT,
  has_calendar_invite INTEGER NOT NULL DEFAULT 0 CHECK (has_calendar_invite IN (0, 1)),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_mail_pending_drafts_server_id
  ON mail_pending_drafts (server_draft_id)
  WHERE server_draft_id IS NOT NULL;

CREATE TABLE mail_staged_attachments (
  id TEXT PRIMARY KEY,
  draft_local_key TEXT NOT NULL,
  pending_change_id TEXT,
  placeholder_id TEXT,
  local_rel_path TEXT NOT NULL UNIQUE,
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size >= 0),
  is_inline INTEGER NOT NULL DEFAULT 0 CHECK (is_inline IN (0, 1)),
  width INTEGER,
  height INTEGER,
  server_draft_id TEXT,
  server_attachment_id TEXT,
  server_content_url TEXT,
  status TEXT NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'uploading', 'uploaded', 'failed')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_mail_staged_attachments_draft
  ON mail_staged_attachments (draft_local_key, created_at);
CREATE INDEX idx_mail_staged_attachments_pending
  ON mail_staged_attachments (pending_change_id);

CREATE TABLE wave2_pending_entity_links (
  entity_type TEXT NOT NULL CHECK (entity_type IN ('calendar_event', 'task')),
  local_id TEXT NOT NULL,
  server_id TEXT,
  etag TEXT,
  etag_trusted INTEGER NOT NULL DEFAULT 0 CHECK (etag_trusted IN (0, 1)),
  create_dispatched INTEGER NOT NULL DEFAULT 0 CHECK (create_dispatched IN (0, 1)),
  create_idempotency_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (entity_type, local_id)
);

CREATE UNIQUE INDEX idx_wave2_pending_entity_links_server_id
  ON wave2_pending_entity_links (entity_type, server_id)
  WHERE server_id IS NOT NULL;

CREATE TABLE task_description_conflicts (
  task_id TEXT PRIMARY KEY,
  pending_change_id TEXT NOT NULL UNIQUE,
  base_etag TEXT,
  server_etag TEXT,
  local_description TEXT NOT NULL,
  server_description TEXT NOT NULL,
  base_description TEXT,
  detected_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX idx_task_description_conflicts_detected
  ON task_description_conflicts (detected_at DESC, task_id ASC);

INSERT INTO schema_migrations (version, name, applied_at) VALUES
  (1, '0001_initial_pending_changes', '2026-11-01T08:00:00.000Z'),
  (2, '0002_durable_retry_and_offline_tables', '2026-12-01T09:00:00.000Z'),
  (3, '0003_wave1_mail_pending_staging', '2026-12-19T12:00:00.000Z'),
  (4, '0004_wave2_calendar_tasks_pending', '2026-12-20T06:30:00.000Z');

INSERT INTO pending_changes (
  id, item_key, entity_type, entity_id, action, payload_json,
  idempotency_key, if_match, status, attempt_count, last_error, last_error_code,
  last_attempt_at, next_retry_at, display_label, created_at, updated_at
) VALUES
  (
    'chg_v4_task_desc', 'task:local_tsk_v4', 'task', 'local_tsk_v4',
    'tasks.task.description_update', '{"localTaskId":"local_tsk_v4","description":"offline prose"}',
    '77777777-7777-4777-8777-777777777777', '"tsk-v4-1"', 'conflict', 1,
    'Task description changed on another device.', 'task_description_conflict',
    '2026-12-20T07:00:00.000Z', NULL, 'Update task description',
    '2026-12-20T06:50:00.000Z', '2026-12-20T07:00:00.000Z'
  ),
  (
    'chg_v4_mail_archive', 'mail_msg:msg_404', 'mail_message', 'msg_404',
    'mail.triage.archive', '{"messageIds":["msg_404"]}',
    '88888888-8888-4888-8888-888888888888', NULL, 'pending', 0, NULL, NULL,
    NULL, NULL, 'Archive message', '2026-12-20T06:55:00.000Z', '2026-12-20T06:55:00.000Z'
  );

INSERT INTO available_offline_marks (item_id, item_kind, local_rel_path, etag, marked_at, synced_at) VALUES
  ('itm_v4_file', 'file', 'available-offline/itm_v4_file/report.pdf', '"file-e1"', '2026-12-10T10:00:00.000Z', '2026-12-10T10:05:00.000Z'),
  ('itm_v4_folder', 'folder', NULL, NULL, '2026-12-11T11:00:00.000Z', NULL);

INSERT INTO upload_jobs (
  id, local_rel_path, target_parent_id, filename, mime_type, byte_size, bytes_uploaded,
  tus_upload_url, idempotency_key, status, attempt_count, last_error, created_at, updated_at
) VALUES
  (
    'upl_v4_small', 'pending-uploads/upl_v4_small/photo.jpg', 'itm_parent', 'photo.jpg', 'image/jpeg',
    1048576, 0, NULL, '99999999-9999-4999-8999-999999999991', 'queued', 0, NULL,
    '2026-12-20T05:00:00.000Z', '2026-12-20T05:00:00.000Z'
  ),
  (
    'upl_v4_large', 'pending-uploads/upl_v4_large/video.mov', NULL, 'video.mov', 'video/quicktime',
    52428800, 16777216, 'https://outpost.example.test/api/v1/uploads/upl_srv_1',
    '99999999-9999-4999-8999-999999999992', 'paused', 2, 'network lost',
    '2026-12-20T05:10:00.000Z', '2026-12-20T05:20:00.000Z'
  );

INSERT INTO mail_pending_drafts (
  local_draft_id, server_draft_id, etag, etag_trusted, create_dispatched,
  create_idempotency_key, send_idempotency_key, has_calendar_invite, created_at, updated_at
) VALUES (
  'local_drf_v4_1', 'drf_srv_v4_1', '"etag-drf-v4"', 1, 1,
  'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', NULL, 0,
  '2026-12-20T06:00:00.000Z', '2026-12-20T06:01:00.000Z'
);

INSERT INTO wave2_pending_entity_links (
  entity_type, local_id, server_id, etag, etag_trusted, create_dispatched,
  create_idempotency_key, created_at, updated_at
) VALUES (
  'task', 'local_tsk_v4', 'tsk_srv_v4', '"tsk-v4-2"', 0, 1,
  'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb', '2026-12-20T06:50:00.000Z', '2026-12-20T07:00:00.000Z'
);

INSERT INTO task_description_conflicts (
  task_id, pending_change_id, base_etag, server_etag, local_description,
  server_description, base_description, detected_at, updated_at
) VALUES (
  'tsk_srv_v4', 'chg_v4_task_desc', '"tsk-v4-1"', '"tsk-v4-2"', 'offline prose',
  'desktop prose', 'original prose', '2026-12-20T07:00:00.000Z', '2026-12-20T07:00:00.000Z'
);

PRAGMA user_version = 4;
`;

describe('Durable SQLite database and forward-only migrations (ADR-0036)', () => {
  let tempDir: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(path.join(tmpdir(), 'outpost-mobile-durable-'));
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('enables WAL mode and FULL synchronous durability on fresh durable DB', async () => {
    const driver = createNodeSqliteDriver();
    const durablePath = path.join(tempDir, 'durable.db');

    const store = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      expect(store.schemaVersion).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
      const journalMode = await store.db.getFirst<{ journal_mode: string }>('PRAGMA journal_mode');
      const syncMode = await store.db.getFirst<{ synchronous: number }>('PRAGMA synchronous');
      const foreignKeys = await store.db.getFirst<{ foreign_keys: number }>('PRAGMA foreign_keys');
      const userVersion = await store.db.getFirst<{ user_version: number }>('PRAGMA user_version');

      expect(journalMode?.journal_mode.toLowerCase()).toBe('wal');
      expect(syncMode?.synchronous).toBe(2); // FULL
      expect(foreignKeys?.foreign_keys).toBe(1);
      expect(userVersion?.user_version).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
    } finally {
      await store.close();
    }
  });

  it('upgrades a real v1 fixture durable DB forward to current schema while preserving all rows', async () => {
    const durablePath = path.join(tempDir, 'durable-v1-fixture.db');
    const rawFixture = new DatabaseSync(durablePath);
    try {
      rawFixture.exec(FROZEN_V1_FIXTURE_SQL);
    } finally {
      rawFixture.close();
    }

    const driver = createNodeSqliteDriver();
    const upgraded = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-18T12:00:00.000Z',
    });

    try {
      expect(upgraded.schemaVersion).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
      const migrations = await upgraded.getAppliedMigrations();
      expect(migrations.map((m) => m.version)).toEqual(DURABLE_MIGRATIONS.map((m) => m.version));
      expect(migrations[0]?.appliedAt).toBe('2026-11-01T08:00:00.000Z');
      expect(migrations[1]?.appliedAt).toBe('2026-12-18T12:00:00.000Z');

      const existing = await upgraded.listPendingChanges();
      expect(existing).toHaveLength(2);
      expect(existing[0]).toMatchObject({
        id: 'chg_v1_note_edit',
        itemKey: 'note:nt_42',
        entityType: 'note',
        entityId: 'nt_42',
        action: 'note.update',
        payload: { title: 'Train notes', body: 'Draft typed offline' },
        idempotencyKey: 'idem-v1-note-42-1',
        ifMatch: '"etag-note-7"',
        status: 'pending',
        attemptCount: 1,
        lastError: 'network_timeout',
        lastErrorCode: 'transient_network',
        lastAttemptAt: null,
        nextRetryAt: null,
        displayLabel: null,
        createdAt: '2026-11-01T08:15:00.000Z',
        updatedAt: '2026-11-01T08:16:00.000Z',
      });
      expect(existing[1]).toMatchObject({
        id: 'chg_v1_task_done',
        itemKey: 'task:tsk_99',
        status: 'failed',
        attemptCount: 3,
      });

      // Verify v2 tables exist and new v2 columns are writable on migrated rows.
      const tables = await upgraded.db.getAll<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('available_offline_marks', 'upload_jobs') ORDER BY name`,
      );
      expect(tables.map((t) => t.name)).toEqual(['available_offline_marks', 'upload_jobs']);

      const updated = await upgraded.updatePendingChange('chg_v1_note_edit', {
        lastAttemptAt: '2026-12-18T12:01:00.000Z',
        nextRetryAt: '2026-12-18T12:02:00.000Z',
        displayLabel: 'Save note "Train notes"',
      });
      expect(updated?.lastAttemptAt).toBe('2026-12-18T12:01:00.000Z');
      expect(updated?.nextRetryAt).toBe('2026-12-18T12:02:00.000Z');
      expect(updated?.displayLabel).toBe('Save note "Train notes"');
    } finally {
      await upgraded.close();
    }

    // Re-opening after upgrade is idempotent.
    const reopened = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      expect(await reopened.countPendingChanges()).toBe(2);
      const migrations = await reopened.getAppliedMigrations();
      expect(migrations).toHaveLength(DURABLE_MIGRATIONS.length);
    } finally {
      await reopened.close();
    }
  });

  it('upgrades a frozen Wave 0 (v2) fixture durable DB cleanly to v3 without data loss', async () => {
    const durablePath = path.join(tempDir, 'durable-v2-fixture.db');
    const rawFixture = new DatabaseSync(durablePath);
    try {
      rawFixture.exec(FROZEN_V2_FIXTURE_SQL);
    } finally {
      rawFixture.close();
    }

    const driver = createNodeSqliteDriver();
    const v3Migrations = DURABLE_MIGRATIONS.slice(0, 3);
    const upgraded = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      migrations: v3Migrations,
      now: () => '2026-12-19T12:00:00.000Z',
    });

    try {
      expect(upgraded.schemaVersion).toBe(3);
      const userVersion = await upgraded.db.getFirst<{ user_version: number }>(
        'PRAGMA user_version',
      );
      expect(userVersion?.user_version).toBe(3);

      const migrations = await upgraded.getAppliedMigrations();
      expect(migrations).toEqual([
        {
          version: 1,
          name: '0001_initial_pending_changes',
          appliedAt: '2026-11-01T08:00:00.000Z',
        },
        {
          version: 2,
          name: '0002_durable_retry_and_offline_tables',
          appliedAt: '2026-12-01T09:00:00.000Z',
        },
        {
          version: 3,
          name: '0003_wave1_mail_pending_staging',
          appliedAt: '2026-12-19T12:00:00.000Z',
        },
      ]);

      // All v2 rows across pending_changes, available_offline_marks, and upload_jobs remain intact.
      const pending = await upgraded.listPendingChanges();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        id: 'chg_v2_pref_patch',
        itemKey: 'preferences:me',
        idempotencyKey: '11111111-1111-4111-8111-111111111111',
        ifMatch: '"etag-pref-4"',
        displayLabel: 'Update theme',
        lastAttemptAt: '2026-12-10T10:05:00.000Z',
        nextRetryAt: '2026-12-10T10:06:00.000Z',
      });

      const offlineMark = await upgraded.db.getFirst<{ item_id: string; local_rel_path: string }>(
        'SELECT item_id, local_rel_path FROM available_offline_marks WHERE item_id = ?',
        ['itm_offline_doc_1'],
      );
      expect(offlineMark).toEqual({
        item_id: 'itm_offline_doc_1',
        local_rel_path: 'docs/handbook.pdf',
      });

      const uploadJob = await upgraded.db.getFirst<{ id: string; bytes_uploaded: number }>(
        'SELECT id, bytes_uploaded FROM upload_jobs WHERE id = ?',
        ['upl_v2_photo_1'],
      );
      expect(uploadJob).toEqual({
        id: 'upl_v2_photo_1',
        bytes_uploaded: 1024,
      });

      // Verify v3 mail staging tables exist and accept writes.
      const v3Tables = await upgraded.db.getAll<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('mail_pending_drafts', 'mail_staged_attachments') ORDER BY name`,
      );
      expect(v3Tables.map((t) => t.name)).toEqual([
        'mail_pending_drafts',
        'mail_staged_attachments',
      ]);
    } finally {
      await upgraded.close();
    }

    // Re-opening after v2 -> v3 upgrade is idempotent.
    const reopened = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      migrations: v3Migrations,
    });
    try {
      expect(reopened.schemaVersion).toBe(3);
      expect(await reopened.countPendingChanges()).toBe(1);
    } finally {
      await reopened.close();
    }
  });

  it('upgrades a frozen Wave 1 (v3) fixture durable DB cleanly to v4 without data loss', async () => {
    const durablePath = path.join(tempDir, 'durable-v3-fixture.db');
    const rawFixture = new DatabaseSync(durablePath);
    try {
      rawFixture.exec(FROZEN_V3_FIXTURE_SQL);
    } finally {
      rawFixture.close();
    }

    const driver = createNodeSqliteDriver();
    const upgraded = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-20T06:30:00.000Z',
    });

    try {
      expect(upgraded.schemaVersion).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
      const userVersion = await upgraded.db.getFirst<{ user_version: number }>(
        'PRAGMA user_version',
      );
      expect(userVersion?.user_version).toBe(CURRENT_DURABLE_SCHEMA_VERSION);

      const migrations = await upgraded.getAppliedMigrations();
      expect(migrations.slice(0, 4)).toEqual([
        {
          version: 1,
          name: '0001_initial_pending_changes',
          appliedAt: '2026-11-01T08:00:00.000Z',
        },
        {
          version: 2,
          name: '0002_durable_retry_and_offline_tables',
          appliedAt: '2026-12-01T09:00:00.000Z',
        },
        {
          version: 3,
          name: '0003_wave1_mail_pending_staging',
          appliedAt: '2026-12-19T12:00:00.000Z',
        },
        {
          version: 4,
          name: '0004_wave2_calendar_tasks_pending',
          appliedAt: '2026-12-20T06:30:00.000Z',
        },
      ]);

      // All v3 rows across pending_changes, mail_pending_drafts, and mail_staged_attachments remain intact.
      const pending = await upgraded.listPendingChanges();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        id: 'chg_v3_mail_archive',
        itemKey: 'mail_msg:msg_101',
        action: 'mail.triage.archive',
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
      });

      const mailDraft = await upgraded.db.getFirst<{
        local_draft_id: string;
        server_draft_id: string;
      }>('SELECT local_draft_id, server_draft_id FROM mail_pending_drafts WHERE local_draft_id = ?', [
        'local_drf_v3_1',
      ]);
      expect(mailDraft).toEqual({
        local_draft_id: 'local_drf_v3_1',
        server_draft_id: 'drf_srv_v3_1',
      });

      const stagedAtt = await upgraded.db.getFirst<{ id: string; filename: string }>(
        'SELECT id, filename FROM mail_staged_attachments WHERE id = ?',
        ['stg_v3_att_1'],
      );
      expect(stagedAtt).toEqual({
        id: 'stg_v3_att_1',
        filename: 'inline.jpg',
      });

      // Verify v4 tables exist and work through createDurableWave2StagingStore.
      const v4Tables = await upgraded.db.getAll<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('wave2_pending_entity_links', 'task_description_conflicts') ORDER BY name`,
      );
      expect(v4Tables.map((t) => t.name)).toEqual([
        'task_description_conflicts',
        'wave2_pending_entity_links',
      ]);

      const wave2Staging = createDurableWave2StagingStore({
        durableStore: upgraded,
        now: () => '2026-12-20T06:35:00.000Z',
      });

      const calLink = await wave2Staging.upsertEntityLink({
        entityType: 'calendar_event',
        localId: 'local_evt_1',
        createDispatched: true,
        createIdempotencyKey: '66666666-6666-4666-8666-666666666666',
      });
      expect(calLink).toMatchObject({
        entityType: 'calendar_event',
        localId: 'local_evt_1',
        serverId: null,
        etag: null,
        etagTrusted: false,
        createDispatched: true,
      });

      const boundCal = await wave2Staging.upsertEntityLink({
        entityType: 'calendar_event',
        localId: 'local_evt_1',
        serverId: 'evt_srv_101',
        etag: '"evt-v1"',
        etagTrusted: true,
      });
      expect(boundCal.serverId).toBe('evt_srv_101');
      expect(boundCal.etag).toBe('"evt-v1"');
      expect(boundCal.etagTrusted).toBe(true);
      expect(
        (await wave2Staging.getEntityLinkByServerId('calendar_event', 'evt_srv_101'))?.localId,
      ).toBe('local_evt_1');
      expect(await wave2Staging.resolveServerId('calendar_event', 'local_evt_1')).toBe(
        'evt_srv_101',
      );

      // Task links and Calendar links do not collide on localId/serverId namespaces.
      const taskLink = await wave2Staging.upsertEntityLink({
        entityType: 'task',
        localId: 'local_tsk_1',
        serverId: 'tsk_srv_1',
        etag: '"tsk-v1"',
        etagTrusted: true,
      });
      expect(taskLink.entityType).toBe('task');
      expect(await wave2Staging.listEntityLinks('calendar_event')).toHaveLength(1);
      expect(await wave2Staging.listEntityLinks('task')).toHaveLength(1);
      expect(await wave2Staging.listEntityLinks()).toHaveLength(2);

      // Task Markdown description 412 conflict snapshot persists across reads/updates.
      const conflict = await wave2Staging.saveTaskDescriptionConflict({
        taskId: 'tsk_srv_1',
        pendingChangeId: 'chg_tsk_desc_1',
        baseEtag: '"tsk-v1"',
        serverEtag: '"tsk-v2"',
        localDescription: '# My offline notes\n- Do not lose this prose',
        serverDescription: '# Server notes\n- Edited on desktop',
        baseDescription: '# Original notes',
      });
      expect(conflict).toMatchObject({
        taskId: 'tsk_srv_1',
        pendingChangeId: 'chg_tsk_desc_1',
        baseEtag: '"tsk-v1"',
        serverEtag: '"tsk-v2"',
        localDescription: '# My offline notes\n- Do not lose this prose',
        serverDescription: '# Server notes\n- Edited on desktop',
        baseDescription: '# Original notes',
      });
      expect(await wave2Staging.getTaskDescriptionConflict('tsk_srv_1')).toEqual(conflict);
      expect(
        await wave2Staging.getTaskDescriptionConflictByPendingChangeId('chg_tsk_desc_1'),
      ).toEqual(conflict);
      expect(await wave2Staging.listTaskDescriptionConflicts()).toHaveLength(1);

      expect(await wave2Staging.deleteTaskDescriptionConflict('tsk_srv_1')).toBe(true);
      expect(await wave2Staging.getTaskDescriptionConflict('tsk_srv_1')).toBeNull();

      await wave2Staging.saveTaskDescriptionConflict({
        taskId: 'tsk_srv_2',
        pendingChangeId: 'chg_tsk_desc_2',
        baseEtag: '"tsk-2-v1"',
        serverEtag: '"tsk-2-v2"',
        localDescription: 'Local v2',
        serverDescription: 'Server v2',
      });
      expect(
        await wave2Staging.deleteTaskDescriptionConflictByPendingChangeId('chg_tsk_desc_2'),
      ).toBe(true);
      expect(await wave2Staging.getTaskDescriptionConflict('tsk_srv_2')).toBeNull();
      expect(await wave2Staging.deleteEntityLink('calendar_event', 'local_evt_1')).toBe(true);
      expect(await wave2Staging.getEntityLink('calendar_event', 'local_evt_1')).toBeNull();
    } finally {
      await upgraded.close();
    }

    // Re-opening after the v3 upgrade is idempotent.
    const reopened = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      expect(reopened.schemaVersion).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
      expect(await reopened.countPendingChanges()).toBe(1);
    } finally {
      await reopened.close();
    }
  });

  it('upgrades a frozen Wave 2 (v4) fixture durable DB cleanly through v5 and v6 without data loss', async () => {
    const durablePath = path.join(tempDir, 'durable-v4-fixture.db');
    const rawFixture = new DatabaseSync(durablePath);
    try {
      rawFixture.exec(FROZEN_V4_FIXTURE_SQL);
    } finally {
      rawFixture.close();
    }

    const driver = createNodeSqliteDriver();
    const upgraded = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-21T09:00:00.000Z',
    });

    try {
      expect(CURRENT_DURABLE_SCHEMA_VERSION).toBe(7);
      expect(upgraded.schemaVersion).toBe(7);
      const userVersion = await upgraded.db.getFirst<{ user_version: number }>(
        'PRAGMA user_version',
      );
      expect(userVersion?.user_version).toBe(7);
      const migrations = await upgraded.getAppliedMigrations();
      expect(migrations.map((m) => [m.version, m.name, m.appliedAt])).toEqual([
        [1, '0001_initial_pending_changes', '2026-11-01T08:00:00.000Z'],
        [2, '0002_durable_retry_and_offline_tables', '2026-12-01T09:00:00.000Z'],
        [3, '0003_wave1_mail_pending_staging', '2026-12-19T12:00:00.000Z'],
        [4, '0004_wave2_calendar_tasks_pending', '2026-12-20T06:30:00.000Z'],
        [5, '0005_wave3_notes_drive_offline', '2026-12-21T09:00:00.000Z'],
        [6, '0006_device_settings', '2026-12-21T09:00:00.000Z'],
        [7, '0007_drive_unified_offline_and_conflicts', '2026-12-21T09:00:00.000Z'],
      ]);

      // Every v4 row survives untouched.
      const pending = await upgraded.listPendingChanges();
      expect(pending.map((row) => [row.id, row.status, row.ifMatch])).toEqual([
        ['chg_v4_task_desc', 'conflict', '"tsk-v4-1"'],
        ['chg_v4_mail_archive', 'pending', null],
      ]);
      const wave2 = createDurableWave2StagingStore({ durableStore: upgraded });
      expect(await wave2.resolveServerId('task', 'local_tsk_v4')).toBe('tsk_srv_v4');
      expect(
        (await wave2.getTaskDescriptionConflictByPendingChangeId('chg_v4_task_desc'))
          ?.serverDescription,
      ).toBe('desktop prose');
      expect(
        await upgraded.db.getFirst('SELECT server_draft_id FROM mail_pending_drafts'),
      ).toEqual({ server_draft_id: 'drf_srv_v4_1' });

      // upload_jobs is rebuilt with every row kept and the new columns backfilled.
      const uploads = await upgraded.db.getAll<Record<string, unknown>>(
        `SELECT id, status, bytes_uploaded, tus_upload_url, idempotency_key, attempt_count,
                last_error, tier, collision_policy, if_match, interactive, target_item_id
         FROM upload_jobs ORDER BY id`,
      );
      expect(uploads).toEqual([
        {
          id: 'upl_v4_large',
          status: 'paused',
          bytes_uploaded: 16777216,
          tus_upload_url: 'https://outpost.example.test/api/v1/uploads/upl_srv_1',
          idempotency_key: '99999999-9999-4999-8999-999999999992',
          attempt_count: 2,
          last_error: 'network lost',
          tier: 'tus',
          collision_policy: 'keep_both',
          if_match: null,
          interactive: 0,
          target_item_id: null,
        },
        {
          id: 'upl_v4_small',
          status: 'queued',
          bytes_uploaded: 0,
          tus_upload_url: null,
          idempotency_key: '99999999-9999-4999-8999-999999999991',
          attempt_count: 0,
          last_error: null,
          tier: 'simple',
          collision_policy: 'keep_both',
          if_match: null,
          interactive: 0,
          target_item_id: null,
        },
      ]);
      // The widened status set is accepted; anything else is still refused.
      for (const status of ['waiting_wifi', 'collision', 'needs_retry', 'cancelled']) {
        await upgraded.db.run('UPDATE upload_jobs SET status = ? WHERE id = ?', [
          status,
          'upl_v4_small',
        ]);
      }
      await expect(
        upgraded.db.run(`UPDATE upload_jobs SET status = 'exploded' WHERE id = 'upl_v4_small'`),
      ).rejects.toThrow();
      await expect(
        upgraded.db.run(`UPDATE upload_jobs SET tier = 'carrier_pigeon' WHERE id = 'upl_v4_small'`),
      ).rejects.toThrow();
      await expect(
        upgraded.db.run(
          `INSERT INTO upload_jobs (id, local_rel_path, filename, byte_size, idempotency_key, status, tier, created_at, updated_at)
           VALUES ('upl_dup', 'p', 'f', 1, '99999999-9999-4999-8999-999999999991', 'queued', 'simple', 'x', 'x')`,
        ),
      ).rejects.toThrow();
      const uploadIndex = await upgraded.db.getFirst<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_upload_jobs_status_created'`,
      );
      expect(uploadIndex?.name).toBe('idx_upload_jobs_status_created');

      // Available Offline: v4 marks stay, and the new inventory + download queue work.
      const offline = createDurableAvailableOfflineStore({
        durableStore: upgraded,
        now: () => '2026-12-21T09:05:00.000Z',
      });
      expect((await offline.listMarks()).map((m) => [m.itemId, m.itemKind, m.syncedAt])).toEqual([
        ['itm_v4_file', 'file', '2026-12-10T10:05:00.000Z'],
        ['itm_v4_folder', 'folder', null],
      ]);
      // The same file is covered by its own file mark and by the marked folder.
      await offline.upsertFile({
        markItemId: 'itm_v4_file',
        itemId: 'itm_v4_file',
        localRelPath: 'available-offline/itm_v4_file/report.pdf',
        contentEtag: '"file-e1"',
        byteSize: 4096,
        syncStatus: 'synced',
      });
      await offline.upsertFile({
        markItemId: 'itm_v4_folder',
        itemId: 'itm_v4_file',
        localRelPath: 'available-offline/itm_v4_file/report.pdf',
        contentEtag: '"file-e1"',
        byteSize: 4096,
        syncStatus: 'synced',
      });
      await offline.upsertFile({
        markItemId: 'itm_v4_folder',
        itemId: 'itm_child',
        localRelPath: 'available-offline/itm_child/notes.txt',
        byteSize: 100,
      });
      expect(await offline.totalOfflineBytes()).toBe(4096);
      expect(await offline.isAvailableOffline('itm_child')).toBe(true);
      expect(await offline.isAvailableOffline('itm_elsewhere')).toBe(false);

      const job = await offline.enqueueDownloadJob({
        id: 'dl_1',
        markItemId: 'itm_v4_folder',
        itemId: 'itm_child',
        localRelPath: 'available-offline/itm_child/notes.txt',
        byteSize: 100,
        status: 'waiting_wifi',
      });
      expect(job).toMatchObject({ id: 'dl_1', status: 'waiting_wifi', bytesDownloaded: 0 });
      // One live download per item: a second enqueue returns the existing job.
      const duplicate = await offline.enqueueDownloadJob({
        id: 'dl_2',
        markItemId: 'itm_v4_folder',
        itemId: 'itm_child',
        localRelPath: 'available-offline/itm_child/notes.txt',
      });
      expect(duplicate.id).toBe('dl_1');
      expect(
        await offline.updateDownloadJob('dl_1', { status: 'downloading', bytesDownloaded: 50 }),
      ).toMatchObject({ status: 'downloading', bytesDownloaded: 50 });
      expect((await offline.listDownloadJobs({ status: 'downloading' })).map((j) => j.id)).toEqual([
        'dl_1',
      ]);

      // A refresh started by the folder mark for the file both marks cover.
      await offline.enqueueDownloadJob({
        id: 'dl_shared',
        markItemId: 'itm_v4_folder',
        itemId: 'itm_v4_file',
        localRelPath: 'available-offline/itm_v4_file/report.pdf',
        byteSize: 4096,
      });
      // Stale files still hold their old bytes on disk until the refresh lands.
      await offline.upsertFile({
        markItemId: 'itm_v4_file',
        itemId: 'itm_v4_file',
        localRelPath: 'available-offline/itm_v4_file/report.pdf',
        byteSize: 4096,
        syncStatus: 'stale',
      });
      await offline.upsertFile({
        markItemId: 'itm_v4_folder',
        itemId: 'itm_v4_file',
        localRelPath: 'available-offline/itm_v4_file/report.pdf',
        byteSize: 4096,
        syncStatus: 'stale',
      });
      expect(await offline.totalOfflineBytes()).toBe(4096);

      // Removing the folder mark keeps the file the file mark still covers (its live
      // refresh moves to the file mark), and drops the folder's own inventory and jobs.
      const removed = await offline.removeMark('itm_v4_folder');
      expect(removed).toEqual({
        removed: true,
        orphanedLocalRelPaths: ['available-offline/itm_child/notes.txt'],
      });
      expect(await offline.getDownloadJob('dl_1')).toBeNull();
      expect(await offline.getDownloadJob('dl_shared')).toMatchObject({
        markItemId: 'itm_v4_file',
        status: 'queued',
      });
      expect(await offline.isAvailableOffline('itm_child')).toBe(false);
      expect((await offline.listFilesForItem('itm_v4_file')).map((f) => f.markItemId)).toEqual([
        'itm_v4_file',
      ]);
      expect(await offline.removeMark('itm_v4_file')).toEqual({
        removed: true,
        orphanedLocalRelPaths: ['available-offline/itm_v4_file/report.pdf'],
      });
      await expect(
        offline.upsertFile({ markItemId: 'itm_missing', itemId: 'x', localRelPath: 'x' }),
      ).rejects.toThrow();

      // Notes: temporary local IDs remap to server IDs; 412 snapshots persist.
      const notes = createDurableNotesStagingStore({
        durableStore: upgraded,
        now: () => '2026-12-21T09:10:00.000Z',
      });
      await notes.upsertLink({
        localId: 'local_note_1',
        createDispatched: true,
        createIdempotencyKey: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      });
      await notes.upsertLink({ localId: 'local_note_1', serverId: 'itm_note_1', etag: '"n1"' });
      expect(await notes.resolveServerId('local_note_1')).toBe('itm_note_1');
      expect((await notes.getLinkByServerId('itm_note_1'))?.localId).toBe('local_note_1');
      await expect(
        notes.upsertLink({ localId: 'local_note_2', serverId: 'itm_note_1' }),
      ).rejects.toThrow();

      const noteConflict = await notes.saveConflict({
        pendingChangeId: 'chg_note_save',
        targetKind: 'note',
        noteId: 'itm_note_1',
        title: 'Trip plan',
        baseEtag: '"n1"',
        serverEtag: '"n2"',
        localContent: '# Trip\nmine',
        serverContent: '# Trip\ntheirs',
        baseContent: '# Trip',
      });
      const scratchConflict = await notes.saveConflict({
        pendingChangeId: 'chg_scratch_save',
        targetKind: 'scratchpad',
        serverEtag: '"s2"',
        localContent: 'local scratch',
        serverContent: 'server scratch',
      });
      expect(scratchConflict.noteId).toBeNull();
      expect(await notes.getConflictByPendingChangeId('chg_note_save')).toEqual(noteConflict);
      // A note conflict without a note ID is refused.
      await expect(
        notes.saveConflict({
          pendingChangeId: 'chg_bad',
          targetKind: 'note',
          localContent: 'a',
          serverContent: 'b',
        }),
      ).rejects.toThrow();
      expect(await notes.deleteConflictsForNote('itm_note_1')).toBe(1);
      expect((await notes.listConflicts()).map((c) => c.pendingChangeId)).toEqual([
        'chg_scratch_save',
      ]);
    } finally {
      await upgraded.close();
    }

    // Re-opening after v4 -> v5 is idempotent and keeps the queue intact.
    const reopened = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      expect(reopened.schemaVersion).toBe(CURRENT_DURABLE_SCHEMA_VERSION);
      expect(await reopened.countPendingChanges()).toBe(2);
      expect(
        await reopened.db.getFirst<{ count: number }>('SELECT COUNT(*) AS count FROM upload_jobs'),
      ).toEqual({ count: 2 });
    } finally {
      await reopened.close();
    }
  });

  it('refuses to downgrade a durable DB written by a newer schema version', async () => {
    const durablePath = path.join(tempDir, 'future-durable.db');
    const raw = new DatabaseSync(durablePath);
    try {
      raw.exec('PRAGMA journal_mode = WAL; PRAGMA user_version = 99;');
    } finally {
      raw.close();
    }

    const driver = createNodeSqliteDriver();
    await expect(openDurableDatabase({ dbPath: durablePath, driver })).rejects.toThrow(
      DurableStorageMigrationError,
    );
  });

  it('rolls back a failing migration atomically without losing existing rows', async () => {
    const durablePath = path.join(tempDir, 'rollback-durable.db');
    const driver = createNodeSqliteDriver();

    const initial = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      await initial.enqueuePendingChange({
        id: 'chg_keep_me',
        itemKey: 'note:nt_keep',
        entityType: 'note',
        entityId: 'nt_keep',
        action: 'note.update',
        payload: { body: 'must not be lost' },
        idempotencyKey: 'idem-keep-1',
      });
    } finally {
      await initial.close();
    }

    const brokenMigration: DurableMigration = {
      version: CURRENT_DURABLE_SCHEMA_VERSION + 1,
      name: '9999_broken_migration',
      sql: `
        CREATE TABLE partial_should_rollback (id INTEGER PRIMARY KEY);
        INSERT INTO nonexistent_table_causes_error VALUES (1);
      `,
    };

    await expect(
      openDurableDatabase({
        dbPath: durablePath,
        driver,
        migrations: [...DURABLE_MIGRATIONS, brokenMigration],
      }),
    ).rejects.toThrow(DurableStorageMigrationError);

    const recovered = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      const userVersion = await recovered.db.getFirst<{ user_version: number }>(
        'PRAGMA user_version',
      );
      expect(userVersion?.user_version).toBe(CURRENT_DURABLE_SCHEMA_VERSION);

      const partialTable = await recovered.db.getFirst<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'partial_should_rollback'`,
      );
      expect(partialTable).toBeNull();

      const kept = await recovered.getPendingChangeById('chg_keep_me');
      expect(kept?.payload).toEqual({ body: 'must not be lost' });
    } finally {
      await recovered.close();
    }
  });

  it('preserves per-item FIFO ordering, enforces idempotency uniqueness, and supports lifecycle updates', async () => {
    const durablePath = path.join(tempDir, 'queue-durable.db');
    const driver = createNodeSqliteDriver();

    const store = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-18T14:00:00.000Z',
    });

    try {
      const first = await store.enqueuePendingChange({
        id: 'chg_1',
        itemKey: 'note:nt_1',
        entityType: 'note',
        entityId: 'nt_1',
        action: 'note.update',
        payload: { rev: 1 },
        idempotencyKey: 'idem-1',
        ifMatch: '"e1"',
        displayLabel: 'Update note',
      });
      const secondOtherItem = await store.enqueuePendingChange({
        id: 'chg_2',
        itemKey: 'task:tsk_1',
        entityType: 'task',
        entityId: 'tsk_1',
        action: 'task.complete',
        payload: { completed: true },
        idempotencyKey: 'idem-2',
      });
      const thirdSameItem = await store.enqueuePendingChange({
        id: 'chg_3',
        itemKey: 'note:nt_1',
        entityType: 'note',
        entityId: 'nt_1',
        action: 'note.update',
        payload: { rev: 2 },
        idempotencyKey: 'idem-3',
        ifMatch: '"e2"',
      });

      expect(first.seq).toBeLessThan(secondOtherItem.seq);
      expect(secondOtherItem.seq).toBeLessThan(thirdSameItem.seq);

      const noteItems = await store.listPendingChangesForItem('note:nt_1');
      expect(noteItems.map((c) => c.id)).toEqual(['chg_1', 'chg_3']);

      // Duplicate idempotency key is rejected by SQLite UNIQUE constraint.
      await expect(
        store.enqueuePendingChange({
          id: 'chg_dup',
          itemKey: 'note:nt_1',
          entityType: 'note',
          entityId: 'nt_1',
          action: 'note.update',
          payload: { rev: 3 },
          idempotencyKey: 'idem-1',
        }),
      ).rejects.toThrow();

      const updated = await store.updatePendingChange('chg_1', {
        status: 'failed',
        attemptCount: 1,
        lastError: 'connection refused',
        lastErrorCode: 'network_error',
        lastAttemptAt: '2026-12-18T14:01:00.000Z',
        nextRetryAt: '2026-12-18T14:02:00.000Z',
      });
      expect(updated?.status).toBe('failed');
      expect(updated?.attemptCount).toBe(1);
      expect(updated?.lastError).toBe('connection refused');

      const failedOnly = await store.listPendingChanges({ status: 'failed' });
      expect(failedOnly.map((c) => c.id)).toEqual(['chg_1']);
      expect(await store.countPendingChanges('failed')).toBe(1);
      expect(await store.countPendingChanges()).toBe(3);

      expect(await store.removePendingChange('chg_2')).toBe(true);
      expect(await store.removePendingChange('chg_2')).toBe(false);
      expect(await store.countPendingChanges()).toBe(2);
    } finally {
      await store.close();
    }
  });

  it('stages inline images and attachments in the backup-excluded persistent tier, rejects cacheDir and HEIC inline images, and persists draft links', async () => {
    const layout = buildStorageLayout(
      {
        persistentBaseDir: path.join(tempDir, 'persistent'),
        cacheBaseDir: path.join(tempDir, 'cache'),
      },
      { instanceUrl: 'https://mail.example.test', userId: 'usr_1' },
    );

    const driver = createNodeSqliteDriver();
    const binaryFiles = createNodeBinaryFileStore();
    const store = await openDurableDatabase({
      dbPath: layout.durableDbPath,
      driver,
      now: () => '2026-12-19T14:00:00.000Z',
    });

    try {
      // Refuses staging root pointed at the OS-clearable automatic cache tier.
      expect(() =>
        createDurableMailStagingStore({
          durableStore: store,
          binaryFiles,
          pendingUploadsDir: layout.automaticCacheDir,
          durableFilesDir: layout.durableFilesDir,
          automaticCacheDir: layout.automaticCacheDir,
        }),
      ).toThrow(DurableStagingPathError);

      const staging = createDurableMailStagingStore({
        durableStore: store,
        binaryFiles,
        pendingUploadsDir: layout.pendingUploadsDir,
        durableFilesDir: layout.durableFilesDir,
        automaticCacheDir: layout.automaticCacheDir,
        now: () => '2026-12-19T14:00:00.000Z',
      });

      // Rejects unconverted HEIC/HEIF inline images (must be converted to JPEG before staging).
      await expect(
        staging.stageAttachment({
          draftLocalKey: 'local_drf_1',
          filename: 'IMG_0001.heic',
          contentType: 'image/heic',
          bytes: new Uint8Array([1, 2, 3]),
          isInline: true,
        }),
      ).rejects.toThrow(UnsupportedInlineImageTypeError);

      // Stages a JPEG-converted inline image under the persistent backup-excluded pendingUploadsDir.
      const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
      const staged = await staging.stageAttachment({
        id: 'stg_img_1',
        draftLocalKey: 'local_drf_1',
        filename: 'photo.jpg',
        contentType: 'image/jpeg',
        bytes: jpegBytes,
        isInline: true,
        width: 480,
        height: 360,
      });

      expect(staged.placeholderId).toBe(buildStagedInlinePlaceholder('stg_img_1'));
      expect(staged.absolutePath.startsWith(layout.pendingUploadsDir)).toBe(true);
      expect(staged.absolutePath.startsWith(layout.automaticCacheDir)).toBe(false);
      expect(staged.byteSize).toBe(jpegBytes.byteLength);
      expect(staged.status).toBe('staged');
      expect(await binaryFiles.exists(staged.absolutePath)).toBe(true);
      expect(await staging.readStagedAttachmentBytes('stg_img_1')).toEqual(jpegBytes);

      // Persists and updates draft local -> server link metadata.
      const link = await staging.upsertDraftLink({
        localDraftId: 'local_drf_1',
        createDispatched: true,
        createIdempotencyKey: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        sendIdempotencyKey: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        hasCalendarInvite: true,
      });
      expect(link).toMatchObject({
        localDraftId: 'local_drf_1',
        serverDraftId: null,
        etagTrusted: false,
        createDispatched: true,
        hasCalendarInvite: true,
      });

      const bound = await staging.upsertDraftLink({
        localDraftId: 'local_drf_1',
        serverDraftId: 'drf_server_1',
        etag: '"v1"',
        etagTrusted: false,
      });
      expect(bound.serverDraftId).toBe('drf_server_1');
      expect(bound.etagTrusted).toBe(false);
      expect(bound.hasCalendarInvite).toBe(true);
      expect((await staging.getDraftLinkByServerId('drf_server_1'))?.localDraftId).toBe(
        'local_drf_1',
      );

      // Marks attachment uploaded and deletes local bytes while keeping serverContentUrl mapping.
      const uploaded = await staging.markAttachmentUploaded('stg_img_1', {
        serverDraftId: 'drf_server_1',
        serverAttachmentId: 'att_99',
        serverContentUrl: '/api/v1/mail/drafts/drf_server_1/attachments/att_99',
      });
      expect(uploaded?.status).toBe('uploaded');
      expect(uploaded?.serverContentUrl).toBe(
        '/api/v1/mail/drafts/drf_server_1/attachments/att_99',
      );
      expect(await binaryFiles.exists(staged.absolutePath)).toBe(false);

      // Cleanup removes staging metadata and draft link cleanly.
      await staging.cleanupDraftStaging('local_drf_1');
      expect(await staging.listStagedAttachmentsForDraft('local_drf_1')).toEqual([]);
      expect(await staging.getDraftLink('local_drf_1')).toBeNull();
    } finally {
      await store.close();
    }
  });

  it('persists dependsOnIds, drive_pending_links, and drive_conflicts in durable.db v7 (#1287)', async () => {
    const durablePath = path.join(tempDir, 'drive-v7-durable.db');
    const driver = createNodeSqliteDriver();
    const store = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-23T09:00:00.000Z',
    });

    try {
      const parentRow = await store.enqueuePendingChange({
        id: 'chg_drv_fld_1',
        itemKey: 'drive:local_drv_fld_1',
        entityType: 'drive',
        entityId: 'local_drv_fld_1',
        action: 'drive.folder.create',
        payload: { name: 'Projects' },
        idempotencyKey: '77777777-7777-4777-8777-777777777771',
      });
      expect(parentRow.dependsOnIds).toEqual([]);

      const childRow = await store.enqueuePendingChange({
        id: 'chg_drv_file_1',
        itemKey: 'drive:local_drv_file_1',
        entityType: 'drive',
        entityId: 'local_drv_file_1',
        action: 'drive.file.create',
        payload: { name: 'plan.md' },
        idempotencyKey: '77777777-7777-4777-8777-777777777772',
        dependsOnIds: [parentRow.id, parentRow.id, '  '],
      });
      expect(childRow.dependsOnIds).toEqual([parentRow.id]);

      const driveStaging = createDurableDriveStagingStore({
        durableStore: store,
        now: () => '2026-12-23T09:05:00.000Z',
      });

      const createdLink = await driveStaging.upsertLink({
        localId: 'local_drv_fld_1',
        kind: 'folder',
        name: 'Projects',
        createDispatched: true,
        createIdempotencyKey: '77777777-7777-4777-8777-777777777771',
      });
      expect(createdLink.serverId).toBeNull();

      const resolvedLink = await driveStaging.upsertLink({
        localId: 'local_drv_fld_1',
        serverId: 'fld_srv_1',
        writeEtag: '"w1"',
        etagTrusted: true,
      });
      expect(resolvedLink.serverId).toBe('fld_srv_1');
      expect(await driveStaging.resolveServerId('local_drv_fld_1')).toBe('fld_srv_1');
      expect((await driveStaging.getLinkByServerId('fld_srv_1'))?.writeEtag).toBe('"w1"');

      const conflict = await driveStaging.saveConflict({
        pendingChangeId: childRow.id,
        conflictId: 'cnf_drv_1',
        source: 'in_app',
        conflictKind: 'version_conflict',
        itemId: 'itm_srv_9',
        itemKind: 'file',
        itemName: 'plan.md',
        parentId: 'fld_srv_1',
        localContentText: 'local draft',
        localContentSha256: 'aaaa',
        localModifiedAt: '2026-12-23T09:01:00.000Z',
        localDeviceName: 'iPhone',
        serverContentText: 'server draft',
        serverContentSha256: 'bbbb',
        serverWriteEtag: '"w2"',
        serverModifiedAt: '2026-12-23T09:02:00.000Z',
        serverModifiedDeviceName: 'MacBook Pro',
        serverModifiedSource: 'drive',
      });
      expect(conflict.serverModifiedDeviceName).toBe('MacBook Pro');
      expect(conflict.serverModifiedSource).toBe('drive');
      expect((await driveStaging.getConflictByConflictId('cnf_drv_1'))?.pendingChangeId).toBe(
        childRow.id,
      );
      expect(await driveStaging.deleteConflictByPendingChangeId(childRow.id)).toBe(true);
      expect(await driveStaging.listConflicts()).toEqual([]);
    } finally {
      await store.close();
    }
  });
});

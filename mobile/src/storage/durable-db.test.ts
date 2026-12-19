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
    const upgraded = await openDurableDatabase({
      dbPath: durablePath,
      driver,
      now: () => '2026-12-19T12:00:00.000Z',
    });

    try {
      expect(upgraded.schemaVersion).toBe(3);
      expect(CURRENT_DURABLE_SCHEMA_VERSION).toBe(3);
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
    const reopened = await openDurableDatabase({ dbPath: durablePath, driver });
    try {
      expect(reopened.schemaVersion).toBe(3);
      expect(await reopened.countPendingChanges()).toBe(1);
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
});

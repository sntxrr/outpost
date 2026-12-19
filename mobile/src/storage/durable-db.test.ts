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
import { createNodeSqliteDriver } from './node-sqlite-adapter';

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
});

import type { SqliteDatabase, SqliteTransaction } from './types';

export interface DurableMigration {
  readonly version: number;
  readonly name: string;
  readonly sql?: string;
  readonly up?: (tx: SqliteTransaction) => Promise<void>;
}

export interface AppliedMigrationRecord {
  readonly version: number;
  readonly name: string;
  readonly appliedAt: string;
}

export class DurableStorageMigrationError extends Error {
  readonly migrationVersion?: number;
  readonly migrationName?: string;

  constructor(
    message: string,
    options?: {
      readonly cause?: unknown;
      readonly migrationVersion?: number;
      readonly migrationName?: string;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'DurableStorageMigrationError';
    this.migrationVersion = options?.migrationVersion;
    this.migrationName = options?.migrationName;
  }
}

/**
 * Forward-only versioned migrations for the durable SQLite database (ADR-0036).
 *
 * Rules:
 * - Never edit or delete a released migration in place; append the next version.
 * - Every migration runs inside an atomic SQLite transaction alongside its
 *   `schema_migrations` record and `PRAGMA user_version` update.
 */
export const DURABLE_MIGRATIONS: readonly DurableMigration[] = [
  {
    version: 1,
    name: '0001_initial_pending_changes',
    sql: `
      CREATE TABLE IF NOT EXISTS pending_changes (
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

      CREATE INDEX IF NOT EXISTS idx_pending_changes_item_seq
        ON pending_changes (item_key, seq);

      CREATE INDEX IF NOT EXISTS idx_pending_changes_status_seq
        ON pending_changes (status, seq);
    `,
  },
  {
    version: 2,
    name: '0002_durable_retry_and_offline_tables',
    sql: `
      ALTER TABLE pending_changes ADD COLUMN last_attempt_at TEXT;
      ALTER TABLE pending_changes ADD COLUMN next_retry_at TEXT;
      ALTER TABLE pending_changes ADD COLUMN display_label TEXT;

      CREATE INDEX IF NOT EXISTS idx_pending_changes_status_retry
        ON pending_changes (status, next_retry_at, seq);

      CREATE TABLE IF NOT EXISTS available_offline_marks (
        item_id TEXT PRIMARY KEY,
        item_kind TEXT NOT NULL CHECK (item_kind IN ('file', 'folder')),
        local_rel_path TEXT,
        etag TEXT,
        marked_at TEXT NOT NULL,
        synced_at TEXT
      );

      CREATE TABLE IF NOT EXISTS upload_jobs (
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

      CREATE INDEX IF NOT EXISTS idx_upload_jobs_status_created
        ON upload_jobs (status, created_at);
    `,
  },
  {
    version: 3,
    name: '0003_wave1_mail_pending_staging',
    sql: `
      CREATE TABLE IF NOT EXISTS mail_pending_drafts (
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

      CREATE UNIQUE INDEX IF NOT EXISTS idx_mail_pending_drafts_server_id
        ON mail_pending_drafts (server_draft_id)
        WHERE server_draft_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS mail_staged_attachments (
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

      CREATE INDEX IF NOT EXISTS idx_mail_staged_attachments_draft
        ON mail_staged_attachments (draft_local_key, created_at);

      CREATE INDEX IF NOT EXISTS idx_mail_staged_attachments_pending
        ON mail_staged_attachments (pending_change_id);
    `,
  },
  {
    version: 4,
    name: '0004_wave2_calendar_tasks_pending',
    sql: `
      CREATE TABLE IF NOT EXISTS wave2_pending_entity_links (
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

      CREATE UNIQUE INDEX IF NOT EXISTS idx_wave2_pending_entity_links_server_id
        ON wave2_pending_entity_links (entity_type, server_id)
        WHERE server_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS task_description_conflicts (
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

      CREATE INDEX IF NOT EXISTS idx_task_description_conflicts_detected
        ON task_description_conflicts (detected_at DESC, task_id ASC);
    `,
  },
] as const;

export const CURRENT_DURABLE_SCHEMA_VERSION =
  DURABLE_MIGRATIONS[DURABLE_MIGRATIONS.length - 1]!.version;

const SCHEMA_MIGRATIONS_DDL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  applied_at TEXT NOT NULL
);
`;

function validateMigrationList(migrations: readonly DurableMigration[]): void {
  if (migrations.length === 0) {
    throw new DurableStorageMigrationError('Durable migration list must not be empty');
  }
  for (let index = 0; index < migrations.length; index += 1) {
    const migration = migrations[index]!;
    const expectedVersion = index + 1;
    if (migration.version !== expectedVersion) {
      throw new DurableStorageMigrationError(
        `Durable migrations must be contiguous starting at 1 (expected ${expectedVersion}, got ${migration.version})`,
        { migrationVersion: migration.version, migrationName: migration.name },
      );
    }
    if (!migration.name.trim()) {
      throw new DurableStorageMigrationError(
        `Durable migration version ${migration.version} must have a non-empty name`,
        { migrationVersion: migration.version },
      );
    }
    if (!migration.sql && !migration.up) {
      throw new DurableStorageMigrationError(
        `Durable migration ${migration.version} (${migration.name}) must define sql or up`,
        { migrationVersion: migration.version, migrationName: migration.name },
      );
    }
  }
}

export async function runDurableMigrations(
  db: SqliteDatabase,
  options: {
    readonly migrations?: readonly DurableMigration[];
    readonly now?: () => string;
  } = {},
): Promise<number> {
  const migrations = options.migrations ?? DURABLE_MIGRATIONS;
  const now = options.now ?? (() => new Date().toISOString());
  validateMigrationList(migrations);

  const targetVersion = migrations[migrations.length - 1]!.version;

  const userVersionRow = await db.getFirst<{ user_version?: number }>('PRAGMA user_version');
  const userVersion = typeof userVersionRow?.user_version === 'number' ? userVersionRow.user_version : 0;

  if (userVersion > targetVersion) {
    throw new DurableStorageMigrationError(
      `Refusing to downgrade durable database from schema version ${userVersion} to ${targetVersion}`,
      { migrationVersion: userVersion },
    );
  }

  await db.exec(SCHEMA_MIGRATIONS_DDL);

  const appliedRows = await db.getAll<{ version: number; name: string }>(
    'SELECT version, name FROM schema_migrations ORDER BY version ASC',
  );
  const appliedMap = new Map<number, string>();
  let maxRecordedVersion = 0;
  for (const row of appliedRows) {
    appliedMap.set(row.version, row.name);
    if (row.version > maxRecordedVersion) {
      maxRecordedVersion = row.version;
    }
  }

  if (maxRecordedVersion > targetVersion) {
    throw new DurableStorageMigrationError(
      `Refusing to downgrade durable database with recorded migration ${maxRecordedVersion} > ${targetVersion}`,
      { migrationVersion: maxRecordedVersion },
    );
  }

  const currentVersion = Math.max(userVersion, maxRecordedVersion);

  for (const migration of migrations) {
    if (migration.version <= currentVersion) {
      if (appliedMap.has(migration.version)) {
        continue;
      }
      // If user_version indicates this migration was already applied before
      // schema_migrations existed, refuse silently skipping a gap.
      throw new DurableStorageMigrationError(
        `Durable database schema_migrations is missing version ${migration.version} while user_version is ${userVersion}`,
        { migrationVersion: migration.version, migrationName: migration.name },
      );
    }

    try {
      await db.transaction(async (tx) => {
        if (migration.sql) {
          await tx.exec(migration.sql);
        }
        if (migration.up) {
          await migration.up(tx);
        }
        await tx.run(
          'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
          [migration.version, migration.name, now()],
        );
        await tx.exec(`PRAGMA user_version = ${migration.version}`);
      });
    } catch (error) {
      if (error instanceof DurableStorageMigrationError) {
        throw error;
      }
      throw new DurableStorageMigrationError(
        `Durable migration ${migration.version} (${migration.name}) failed`,
        {
          cause: error,
          migrationVersion: migration.version,
          migrationName: migration.name,
        },
      );
    }
  }

  return targetVersion;
}

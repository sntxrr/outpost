import type { CacheStore } from './cache-db';

/** Characters of note text kept per row for the list preview line. */
export const OFFLINE_NOTE_PREVIEW_CHARS = 600;

/**
 * One Note in the offline text store, without its full Markdown body.
 *
 * The Notes list reads every Note at once, and the store holds up to 500 MiB of
 * text, so the list only takes a short prefix for the preview line. The full body
 * stays in SQLite until a Note is opened (`getOfflineNoteText`).
 */
export interface NoteOfflineSummary {
  readonly noteId: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly relPath: string;
  readonly parentId: string | null;
  readonly noteFolderId: string | null;
  readonly pinned: boolean;
  readonly tags: readonly string[];
  /** The first `OFFLINE_NOTE_PREVIEW_CHARS` characters of the Markdown body. */
  readonly contentPrefix: string;
  readonly contentBytes: number;
  readonly etag: string;
  readonly modifiedAt: string;
  readonly lastOpenedMs: number;
}

type RawSummaryRow = {
  readonly note_id: string;
  readonly title: string;
  readonly name: string;
  readonly path: string;
  readonly rel_path: string;
  readonly parent_id: string | null;
  readonly note_folder_id: string | null;
  readonly pinned: number;
  readonly tags_json: string;
  readonly content_prefix: string;
  readonly content_bytes: number;
  readonly etag: string;
  readonly modified_at: string;
  readonly last_opened_ms: number;
};

function parseTags(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string')
      : [];
  } catch {
    return [];
  }
}

/**
 * Lists every Note inside the Workspace Notes folder from `cache.db`, pinned first
 * and then most recently modified, with only a preview prefix of each body.
 */
export async function listOfflineNoteSummaries(
  cache: CacheStore,
  options?: { readonly previewChars?: number },
): Promise<NoteOfflineSummary[]> {
  const previewChars = Math.max(0, Math.floor(options?.previewChars ?? OFFLINE_NOTE_PREVIEW_CHARS));
  return cache.withDatabase(async (db) => {
    const rows = await db.getAll<RawSummaryRow>(
      `SELECT note_id, title, name, path, rel_path, parent_id, note_folder_id, pinned,
              tags_json, substr(content, 1, ?) AS content_prefix, content_bytes, etag,
              modified_at, last_opened_ms
       FROM notes_offline_text
       WHERE in_note_folder = 1
       ORDER BY pinned DESC, modified_ms DESC, note_id ASC`,
      [previewChars],
    );
    return rows.map((row) => ({
      noteId: row.note_id,
      title: row.title,
      name: row.name,
      path: row.path,
      relPath: row.rel_path,
      parentId: row.parent_id ?? null,
      noteFolderId: row.note_folder_id ?? null,
      pinned: row.pinned === 1,
      tags: parseTags(row.tags_json),
      contentPrefix: row.content_prefix ?? '',
      contentBytes: Number(row.content_bytes),
      etag: row.etag,
      modifiedAt: row.modified_at,
      lastOpenedMs: Number(row.last_opened_ms ?? 0),
    }));
  });
}

/** Sets a Note's pin in the offline store so the list shows a queued Pin/Unpin at once. */
export async function setOfflineNotePinned(
  cache: CacheStore,
  noteIds: readonly string[],
  pinned: boolean,
): Promise<void> {
  if (noteIds.length === 0) {
    return;
  }
  await cache.withTransaction(async (tx) => {
    for (const id of noteIds) {
      await tx.run('UPDATE notes_offline_text SET pinned = ? WHERE note_id = ?', [
        pinned ? 1 : 0,
        id,
      ]);
    }
  });
}

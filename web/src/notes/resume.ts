/*
 * Picking up where you left off: the note and list last open in Notes,
 * per-item editor cursor and scroll positions kept in this browser, and
 * clean-up for a new note that was left empty.
 */
import {
  MAX_EDITOR_POSITIONS,
  normalizePositionScroll,
  type EditorPosition,
  type PositionStoreAdapter,
} from '@outpost/notes-editor-core/text';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { getNoteRequest, type ListedNote } from './api';

export {
  clampEditorSelection,
  clampSelectionOffset,
  editorPositionKey,
  MAX_EDITOR_POSITIONS,
  resolveInitialEditorPosition,
  type EditorPosition,
  type EditorPositionSurface,
  type ResolvedInitialPosition,
  type ResolveInitialPositionOptions,
} from '@outpost/notes-editor-core/text';

interface LastNote {
  note: string;
  in?: string;
}

interface StoredEditorPositionEntry extends EditorPosition {
  key: string;
}

interface StoredEditorPositionsPayload {
  v: 1;
  entries: StoredEditorPositionEntry[];
}

const key = (userID: string) => `outpost.notes.last.${userID}`;
const positionsKey = (userID: string) => `outpost.notes.positions.${userID}`;

function normalizeOffset(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

function parseEntry(raw: unknown): StoredEditorPositionEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.key !== 'string' || !candidate.key) return null;
  const anchor = normalizeOffset(candidate.anchor);
  const head = normalizeOffset(candidate.head);
  const scrollTop = normalizePositionScroll(candidate.scrollTop);
  const scrollLeft = normalizePositionScroll(candidate.scrollLeft);
  if (anchor === null || head === null || scrollTop === null || scrollLeft === null) return null;
  const entry: StoredEditorPositionEntry = { key: candidate.key, anchor, head, scrollTop, scrollLeft };
  const topPos = normalizeOffset(candidate.topPos);
  const topOffset = normalizePositionScroll(candidate.topOffset);
  if (topPos !== null) {
    entry.topPos = topPos;
    if (topOffset !== null) entry.topOffset = topOffset;
  }
  return entry;
}

function readPositionEntries(userID: string): StoredEditorPositionEntry[] {
  if (!userID) return [];
  try {
    const raw = localStorage.getItem(positionsKey(userID));
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    const list = parsed && typeof parsed === 'object' && Array.isArray((parsed as StoredEditorPositionsPayload).entries)
      ? (parsed as StoredEditorPositionsPayload).entries
      : null;
    if (!list) return [];
    const entries: StoredEditorPositionEntry[] = [];
    const seen = new Set<string>();
    // Keep the latest occurrence if storage was manually edited with duplicates.
    for (let i = list.length - 1; i >= 0; i--) {
      const entry = parseEntry(list[i]);
      if (!entry || seen.has(entry.key)) continue;
      seen.add(entry.key);
      entries.push(entry);
    }
    entries.reverse();
    return entries;
  } catch {
    return [];
  }
}

export function readEditorPosition(userID: string, itemKey: string): EditorPosition | undefined {
  if (!userID || !itemKey) return undefined;
  const entries = readPositionEntries(userID);
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (entry.key === itemKey) {
      const result: EditorPosition = {
        anchor: entry.anchor,
        head: entry.head,
        scrollTop: entry.scrollTop,
        scrollLeft: entry.scrollLeft,
      };
      if (entry.topPos !== undefined) result.topPos = entry.topPos;
      if (entry.topOffset !== undefined) result.topOffset = entry.topOffset;
      return result;
    }
  }
  return undefined;
}

export function saveEditorPosition(
  userID: string,
  itemKey: string,
  position: EditorPosition,
  maxEntries = MAX_EDITOR_POSITIONS,
): void {
  if (!userID || !itemKey) return;
  const cap = Math.max(1, Math.floor(maxEntries));
  const anchor = normalizeOffset(position.anchor) ?? 0;
  const head = normalizeOffset(position.head) ?? anchor;
  const scrollTop = normalizePositionScroll(position.scrollTop) ?? 0;
  const scrollLeft = normalizePositionScroll(position.scrollLeft) ?? 0;
  const nextEntry: StoredEditorPositionEntry = { key: itemKey, anchor, head, scrollTop, scrollLeft };
  const topPos = normalizeOffset(position.topPos);
  const topOffset = normalizePositionScroll(position.topOffset);
  if (topPos !== null) {
    nextEntry.topPos = topPos;
    if (topOffset !== null) nextEntry.topOffset = topOffset;
  }
  const entries = readPositionEntries(userID).filter((entry) => entry.key !== itemKey);
  entries.push(nextEntry);
  const bounded = entries.length > cap ? entries.slice(entries.length - cap) : entries;
  const payload: StoredEditorPositionsPayload = { v: 1, entries: bounded };
  try {
    localStorage.setItem(positionsKey(userID), JSON.stringify(payload));
  } catch {
    // Storage can be blocked or full; skip persisting position silently.
  }
}

export const webPositionStoreAdapter: PositionStoreAdapter = {
  read: (userID, itemKey) => readEditorPosition(userID, itemKey),
  save: (userID, itemKey, position) => saveEditorPosition(userID, itemKey, position),
};

export function rememberLastNote(userID: string, last: LastNote) {
  try {
    localStorage.setItem(key(userID), JSON.stringify(last));
  } catch {
    // Storage can be blocked; Notes then opens on the most recent note.
  }
}

export function readLastNote(userID: string): LastNote | undefined {
  try {
    const value: unknown = JSON.parse(localStorage.getItem(key(userID)) ?? 'null');
    if (value && typeof value === 'object' && typeof (value as LastNote).note === 'string') return value as LastNote;
  } catch {
    // Missing or unreadable: fall back to the most recent note.
  }
  return undefined;
}

/**
 * Verifies that a note kept warm in memory still exists inside a Notes folder
 * on the server. Only definitive missing/moved states (`404`/`410` or
 * `in_note_folder === false`) return `false`; transient network or server
 * errors are rethrown so the caller keeps the active note on screen.
 */
export async function validateWarmNote(itemID: string, signal: AbortSignal): Promise<boolean> {
  try {
    const doc = await getNoteRequest(itemID, signal);
    return Boolean(doc.in_note_folder);
  } catch (error) {
    if (error instanceof APIError && (error.status === 404 || error.status === 410)) {
      return false;
    }
    throw error;
  }
}

/** The note to open on arrival: the last one open, if it is still a note, else the most recently edited. */
export async function noteToResume(userID: string, signal: AbortSignal): Promise<LastNote | undefined> {
  const last = readLastNote(userID);
  if (last) {
    const doc = await getNoteRequest(last.note, signal).catch(() => undefined);
    if (doc?.in_note_folder) return last;
  }
  // Pinned notes come first in the list, so take the newest of the first page.
  const recent = requireData(await apiClient.GET('/api/v1/notes', {
    signal, params: { query: { sort: 'modified', limit: 100 } },
  }));
  const note = (recent.items ?? []).reduce<ListedNote | undefined>(
    (newest, item) => !newest || Date.parse(item.modified_at) > Date.parse(newest.modified_at) ? item : newest, undefined);
  return note ? { note: note.id } : undefined;
}

/**
 * Moves a note made with New note to Trash when it was left with no title and
 * no body. It is still under the name it was created with and holds only
 * whitespace. Leaving a note saves it first, so the server copy is the one to
 * check. It goes to Trash rather than away for good: if another tab wrote in
 * it after the check, it can still be restored from Recently deleted.
 */
export async function discardIfBlank(created: { id: string; name: string }): Promise<boolean> {
  const doc = await getNoteRequest(created.id).catch(() => undefined);
  if (!doc || doc.name !== created.name || doc.content.trim() !== '') return false;
  checkResponse(await apiClient.POST('/api/v1/drive/trash', { body: { item_ids: [created.id] } }));
  return true;
}

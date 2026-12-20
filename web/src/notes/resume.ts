/*
 * Picking up where you left off: the note and list last open in Notes,
 * per-item editor cursor and scroll positions kept in this browser, and
 * clean-up for a new note that was left empty.
 */
import type { PositionStoreAdapter } from '@outpost/notes-editor-core';
import { apiClient } from '../api/client';
import { APIError, checkResponse, requireData } from '../api/result';
import { getNoteRequest, type ListedNote } from './api';

interface LastNote {
  note: string;
  in?: string;
}

export interface EditorPosition {
  anchor: number;
  head: number;
  scrollTop: number;
  scrollLeft: number;
  /** Document offset of the top visible line block when saved (for height-independent restore). */
  topPos?: number;
  /** Pixel offset into the top visible line block when saved. */
  topOffset?: number;
}

export type EditorPositionSurface = 'notes' | 'drive' | 'scratchpad' | 'workbench';

export const MAX_EDITOR_POSITIONS = 100;

interface StoredEditorPositionEntry extends EditorPosition {
  key: string;
}

interface StoredEditorPositionsPayload {
  v: 1;
  entries: StoredEditorPositionEntry[];
}

const key = (userID: string) => `outpost.notes.last.${userID}`;
const positionsKey = (userID: string) => `outpost.notes.positions.${userID}`;

/**
 * Returns the per-item key inside the user's editor position map.
 * Full-pane Scratchpad and Workbench Scratchpad use distinct keys so scrolling
 * one never jumps the other.
 */
export function editorPositionKey(surface: 'notes' | 'drive', itemID: string): string;
export function editorPositionKey(surface: 'scratchpad' | 'workbench'): string;
export function editorPositionKey(surface: EditorPositionSurface, itemID?: string): string;
export function editorPositionKey(surface: EditorPositionSurface, itemID?: string): string {
  if (surface === 'scratchpad') return 'scratchpad:pane';
  if (surface === 'workbench') return 'scratchpad:workbench';
  return `note:${itemID ?? ''}`;
}

function normalizeOffset(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, Math.floor(value));
}

function normalizeScroll(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  return Math.max(0, value);
}

function parseEntry(raw: unknown): StoredEditorPositionEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (typeof candidate.key !== 'string' || !candidate.key) return null;
  const anchor = normalizeOffset(candidate.anchor);
  const head = normalizeOffset(candidate.head);
  const scrollTop = normalizeScroll(candidate.scrollTop);
  const scrollLeft = normalizeScroll(candidate.scrollLeft);
  if (anchor === null || head === null || scrollTop === null || scrollLeft === null) return null;
  const entry: StoredEditorPositionEntry = { key: candidate.key, anchor, head, scrollTop, scrollLeft };
  const topPos = normalizeOffset(candidate.topPos);
  const topOffset = normalizeScroll(candidate.topOffset);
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
  const scrollTop = normalizeScroll(position.scrollTop) ?? 0;
  const scrollLeft = normalizeScroll(position.scrollLeft) ?? 0;
  const nextEntry: StoredEditorPositionEntry = { key: itemKey, anchor, head, scrollTop, scrollLeft };
  const topPos = normalizeOffset(position.topPos);
  const topOffset = normalizeScroll(position.topOffset);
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

export function clampSelectionOffset(offset: number, docLength: number, minOffset = 0): number {
  const max = Math.max(0, Math.floor(docLength));
  const min = Math.max(0, Math.min(max, Math.floor(minOffset)));
  if (!Number.isFinite(offset)) return min;
  return Math.max(min, Math.min(max, Math.floor(offset)));
}

export function clampEditorSelection(
  selection: { anchor: number; head: number },
  docLength: number,
  minOffset = 0,
): { anchor: number; head: number } {
  return {
    anchor: clampSelectionOffset(selection.anchor, docLength, minOffset),
    head: clampSelectionOffset(selection.head, docLength, minOffset),
  };
}

export interface ResolveInitialPositionOptions {
  docLength: number;
  lineCount: number;
  lineFrom: (lineNumber: number) => number;
  /** First allowed offset after concealed frontmatter (or 0 when none is concealed). */
  minOffset: number;
  /** Default initial caret offset (e.g. skipping frontmatter and leading `# Title`). */
  defaultAnchor: number;
  autoFocusTitle?: boolean;
  jumpLine?: number;
  remembered?: EditorPosition;
}

export type ResolvedInitialPosition =
  | { kind: 'title' }
  | { kind: 'jump'; anchor: number; head: number }
  | {
      kind: 'remembered';
      anchor: number;
      head: number;
      scrollTop: number;
      scrollLeft: number;
      topPos?: number;
      topOffset?: number;
    }
  | { kind: 'default'; anchor: number; head: number };

/**
 * Enforces strict opening precedence for an editor:
 * 1. autoFocusTitle (newly created note or explicit rename)
 * 2. explicit line/heading jump (wikilink `?line=N`)
 * 3. remembered selection & scroll position (clamped to doc & skipping concealed frontmatter)
 * 4. default initial caret (skipping frontmatter and leading `# Title`)
 */
export function resolveInitialEditorPosition({
  docLength,
  lineCount,
  lineFrom,
  minOffset,
  defaultAnchor,
  autoFocusTitle = false,
  jumpLine,
  remembered,
}: ResolveInitialPositionOptions): ResolvedInitialPosition {
  if (autoFocusTitle) {
    return { kind: 'title' };
  }
  if (typeof jumpLine === 'number' && Number.isInteger(jumpLine) && jumpLine >= 1 && jumpLine <= lineCount) {
    const pos = clampSelectionOffset(lineFrom(jumpLine), docLength, 0);
    return { kind: 'jump', anchor: pos, head: pos };
  }
  if (remembered) {
    const clamped = clampEditorSelection(remembered, docLength, minOffset);
    const resolved: Extract<ResolvedInitialPosition, { kind: 'remembered' }> = {
      kind: 'remembered',
      anchor: clamped.anchor,
      head: clamped.head,
      scrollTop: normalizeScroll(remembered.scrollTop) ?? 0,
      scrollLeft: normalizeScroll(remembered.scrollLeft) ?? 0,
    };
    if (remembered.topPos !== undefined && Number.isFinite(remembered.topPos)) {
      resolved.topPos = clampSelectionOffset(remembered.topPos, docLength, minOffset);
      resolved.topOffset = normalizeScroll(remembered.topOffset) ?? 0;
    }
    return resolved;
  }
  const anchor = clampSelectionOffset(defaultAnchor, docLength, minOffset);
  return { kind: 'default', anchor, head: anchor };
}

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

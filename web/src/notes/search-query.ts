import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { normalizeCanonicalTag } from './inline-tags';

type SearchQuery = NonNullable<operations['searchNotes']['parameters']['query']>;
export type NoteSearchSort = NonNullable<SearchQuery['sort']>;
export type NoteSearchResults = components['schemas']['NoteSearchResults'];

export async function searchNotesRequest(query: SearchQuery, signal: AbortSignal): Promise<NoteSearchResults> {
  return requireData(await apiClient.GET('/api/v1/notes/search', { signal, params: { query } }));
}

export const MAX_NOTE_SEARCH_TAGS = 20;

/**
 * Mirrors Go `notemeta.NormalizeTag`: strips leading `#`, validates segments
 * and max 256 UTF-8 bytes, rejects all-digit tags, and applies full Unicode
 * case folding + NFC normalization.
 */
export function normalizeNoteSearchTag(raw: string): string | null {
  return normalizeCanonicalTag(raw);
}

export type VirtualNoteView = 'all' | 'pinned' | 'deleted';

/** Reports whether a Notes `in` query param names a virtual view rather than a folder ID. */
export function isVirtualInView(value: string | undefined): value is VirtualNoteView {
  return value === 'all' || value === 'pinned' || value === 'deleted';
}

export interface NoteSearchParams {
  q?: string;
  tags?: string[];
  folder?: string;
  sort?: NoteSearchSort;
  /** What the note list shows: a virtual view (`all`, `pinned`, `deleted`), or a folder ID. Not part of the search itself. */
  in?: string;
  /** On a phone, the folders screen in front of the list; or `scratchpad` for the private Scratchpad. */
  view?: 'folders' | 'scratchpad';
}

export function validateNoteSearch(search: Record<string, unknown>): NoteSearchParams {
  const out: NoteSearchParams = {};
  if (typeof search.q === 'string' && search.q.trim()) out.q = search.q;
  const rawTags: unknown[] = [
    ...(Array.isArray(search.tags) ? search.tags : typeof search.tags === 'string' ? [search.tags] : []),
    // Keep legacy singular `tag` URL param backward-compatible.
    ...(Array.isArray(search.tag) ? search.tag : typeof search.tag === 'string' ? [search.tag] : []),
  ];
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const norm = normalizeNoteSearchTag(item);
    if (norm && !tags.includes(norm)) {
      tags.push(norm);
      if (tags.length >= MAX_NOTE_SEARCH_TAGS) break;
    }
  }
  if (tags.length > 0) out.tags = tags;
  if (typeof search.folder === 'string' && search.folder && !isVirtualInView(search.folder)) out.folder = search.folder;
  if (search.sort === 'relevance' || search.sort === 'newest' || search.sort === 'oldest' || search.sort === 'name') {
    out.sort = search.sort;
  }
  if (typeof search.in === 'string' && search.in) out.in = search.in;
  if (search.view === 'folders' || search.view === 'scratchpad') out.view = search.view;
  return out;
}

export function toggleNoteSearchTag(current: readonly string[] | undefined, tag: string): string[] | undefined {
  const norm = normalizeNoteSearchTag(tag);
  if (!norm) return current && current.length > 0 ? [...current] : undefined;
  const list = current ?? [];
  if (list.includes(norm)) {
    const next = list.filter((item) => item !== norm);
    return next.length > 0 ? next : undefined;
  }
  if (list.length >= MAX_NOTE_SEARCH_TAGS) return [...list];
  return [...list, norm];
}

export function isNoteSearchActive(params: NoteSearchParams): boolean {
  return Boolean(params.q?.trim() || (params.tags && params.tags.length > 0) || params.folder);
}

import {
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';

import type {
  DriveSearchHit as OfflineDriveSearchHit,
  NoteSearchHit as OfflineNoteSearchHit,
} from '@/storage';

type HighlightedText = components['schemas']['HighlightedText'];
export type OnlineNoteSearchHit = components['schemas']['NoteSearchHit'];
export type OnlineNoteSearchResults = components['schemas']['NoteSearchResults'];
export type OnlineDriveSearchHit = components['schemas']['SearchHit'];
export type OnlineDriveSearchResults = components['schemas']['SearchResults'];

// ---------------------------------------------------------------------------
// Notes filters: tag chips + sort chips
// ---------------------------------------------------------------------------

export type NotesSearchSort = 'relevance' | 'newest' | 'oldest' | 'name';

export const NOTES_SORT_OPTIONS: readonly { readonly id: NotesSearchSort; readonly label: string }[] = [
  { id: 'relevance', label: 'Best match' },
  { id: 'newest', label: 'Newest' },
  { id: 'oldest', label: 'Oldest' },
  { id: 'name', label: 'Name' },
];

export interface NotesFilterState {
  /** One tag (without `#`), matching the tag or any nested descendant. */
  readonly tag: string | null;
  readonly sort: NotesSearchSort;
}

export const EMPTY_NOTES_FILTERS: NotesFilterState = { tag: null, sort: 'relevance' };

/** Maximum tag chips offered from the current Notes results (the active tag is always kept). */
export const MAX_NOTE_TAG_CHIPS = 8;

// ---------------------------------------------------------------------------
// Drive filters: file type chips + Starred chip
// ---------------------------------------------------------------------------

/** Subset of the server's Drive `media_category` values offered as one-tap chips. */
export type DriveTypeFilter =
  | 'folder'
  | 'image'
  | 'pdf'
  | 'document'
  | 'spreadsheet'
  | 'presentation'
  | 'video'
  | 'audio';

export const DRIVE_TYPE_FILTER_OPTIONS: readonly {
  readonly id: DriveTypeFilter;
  readonly label: string;
}[] = [
  { id: 'folder', label: 'Folders' },
  { id: 'image', label: 'Images' },
  { id: 'pdf', label: 'PDFs' },
  { id: 'document', label: 'Documents' },
  { id: 'spreadsheet', label: 'Spreadsheets' },
  { id: 'presentation', label: 'Presentations' },
  { id: 'video', label: 'Videos' },
  { id: 'audio', label: 'Audio' },
];

export interface DriveFilterState {
  readonly type: DriveTypeFilter | null;
  readonly starred: boolean;
}

export const EMPTY_DRIVE_FILTERS: DriveFilterState = { type: null, starred: false };

export function hasActiveNotesFilters(filters: NotesFilterState): boolean {
  return Boolean(filters.tag);
}

export function hasActiveDriveFilters(filters: DriveFilterState): boolean {
  return filters.starred || filters.type !== null;
}

// ---------------------------------------------------------------------------
// Normalized result rows
// ---------------------------------------------------------------------------

export interface UnifiedNoteResultItem {
  readonly noteId: string;
  readonly title: string;
  readonly titleHighlight?: HighlightedText | null;
  readonly path: string;
  readonly snippet?: HighlightedText | null;
  readonly snippetText: string;
  readonly tags: readonly string[];
  readonly modifiedAt: string;
  readonly source: 'online' | 'offline';
}

export interface UnifiedDriveResultItem {
  readonly itemId: string;
  readonly parentId: string | null;
  readonly kind: 'file' | 'folder';
  readonly name: string;
  readonly nameHighlight?: HighlightedText | null;
  readonly path: string;
  readonly pathHighlight?: HighlightedText | null;
  readonly snippet?: HighlightedText | null;
  readonly extension: string;
  readonly mediaCategory: string;
  readonly sizeBytes: number;
  readonly starred: boolean;
  readonly tags: readonly string[];
  readonly modifiedAt: string;
  readonly source: 'online' | 'offline';
}

function stripMarkdownExtension(name: string): string {
  return name.replace(/\.md$/i, '');
}

export function normalizeOnlineNoteHit(hit: OnlineNoteSearchHit): UnifiedNoteResultItem {
  return {
    noteId: hit.id,
    title: hit.title || stripMarkdownExtension(hit.path.split('/').pop() ?? '') || 'Untitled',
    titleHighlight: hit.title_highlight,
    path: hit.path,
    snippet: hit.snippet ?? null,
    snippetText: hit.snippet?.text ?? '',
    tags: hit.tags ?? [],
    modifiedAt: hit.modified_at ?? '',
    source: 'online',
  };
}

export function normalizeOfflineNoteHit(hit: OfflineNoteSearchHit): UnifiedNoteResultItem {
  return {
    noteId: hit.noteId,
    title: hit.title || stripMarkdownExtension(hit.name) || 'Untitled',
    path: hit.path,
    snippet: null,
    snippetText: hit.snippet,
    tags: hit.tags,
    modifiedAt: hit.modifiedAt,
    source: 'offline',
  };
}

export function normalizeOnlineDriveHit(hit: OnlineDriveSearchHit): UnifiedDriveResultItem {
  return {
    itemId: hit.id,
    parentId: hit.parent_id ?? null,
    kind: hit.kind,
    name: hit.name,
    nameHighlight: hit.name_highlight,
    path: hit.path,
    pathHighlight: hit.path_highlight,
    snippet: hit.body_snippet ?? null,
    extension: (hit.extension ?? '').toLowerCase(),
    mediaCategory: hit.media_category,
    sizeBytes: hit.size_bytes,
    starred: hit.starred,
    tags: hit.tags ?? [],
    modifiedAt: hit.modified_at ?? '',
    source: 'online',
  };
}

export function normalizeOfflineDriveHit(hit: OfflineDriveSearchHit): UnifiedDriveResultItem {
  return {
    itemId: hit.itemId,
    parentId: hit.parentId,
    kind: hit.kind,
    name: hit.name,
    path: hit.path,
    snippet: null,
    extension: hit.extension.toLowerCase(),
    mediaCategory: classifyDriveMediaCategory(hit.kind, hit.extension, hit.mediaType),
    sizeBytes: hit.sizeBytes,
    starred: hit.starred,
    tags: hit.tags,
    modifiedAt: hit.modifiedAt,
    source: 'offline',
  };
}

const CATEGORY_BY_EXTENSION: Readonly<Record<string, DriveTypeFilter>> = {
  pdf: 'pdf',
  doc: 'document',
  docx: 'document',
  odt: 'document',
  rtf: 'document',
  pages: 'document',
  xls: 'spreadsheet',
  xlsx: 'spreadsheet',
  ods: 'spreadsheet',
  csv: 'spreadsheet',
  numbers: 'spreadsheet',
  ppt: 'presentation',
  pptx: 'presentation',
  odp: 'presentation',
  key: 'presentation',
};

/**
 * Mirrors the server's Drive `media_category` for cached items, which store only an
 * extension and media type, so the file type chips filter the same way offline.
 */
export function classifyDriveMediaCategory(
  kind: 'file' | 'folder',
  extension: string | null | undefined,
  mediaType: string | null | undefined,
): string {
  if (kind === 'folder') {
    return 'folder';
  }
  const ext = (extension ?? '').trim().replace(/^\./, '').toLowerCase();
  const mime = (mediaType ?? '').trim().toLowerCase();
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (mime.startsWith('image/')) {
    return 'image';
  }
  if (mime.startsWith('video/')) {
    return 'video';
  }
  if (mime.startsWith('audio/')) {
    return 'audio';
  }
  const byExt = CATEGORY_BY_EXTENSION[ext];
  if (byExt) {
    return byExt;
  }
  if (['png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'heif', 'svg', 'bmp', 'tif', 'tiff'].includes(ext)) {
    return 'image';
  }
  if (['mp4', 'mov', 'm4v', 'webm', 'mkv', 'avi'].includes(ext)) {
    return 'video';
  }
  if (['mp3', 'm4a', 'aac', 'wav', 'flac', 'ogg', 'opus'].includes(ext)) {
    return 'audio';
  }
  if (ext === 'md' || ext === 'markdown') {
    return 'markdown';
  }
  return 'other';
}

/**
 * Lists tag chips for the Notes scope: the active tag first (so it can always be
 * cleared), then the most common tags across the current results.
 */
export function collectNoteTagChips(
  items: readonly UnifiedNoteResultItem[],
  activeTag: string | null,
  max: number = MAX_NOTE_TAG_CHIPS,
): readonly string[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const raw of item.tags) {
      const tag = raw.trim().replace(/^#+/, '').toLowerCase();
      if (tag) {
        counts.set(tag, (counts.get(tag) ?? 0) + 1);
      }
    }
  }
  const ranked = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([tag]) => tag);
  const active = activeTag?.trim().toLowerCase() || null;
  const out = active ? [active, ...ranked.filter((t) => t !== active)] : ranked;
  return out.slice(0, Math.max(active ? 1 : 0, max));
}

/** Orders offline Notes hits the way the server orders them for each sort chip. */
export function sortNoteResults(
  items: readonly UnifiedNoteResultItem[],
  sort: NotesSearchSort,
): readonly UnifiedNoteResultItem[] {
  if (sort === 'relevance') {
    return items;
  }
  const copy = [...items];
  if (sort === 'name') {
    copy.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
    return copy;
  }
  const direction = sort === 'newest' ? -1 : 1;
  copy.sort((a, b) => direction * a.modifiedAt.localeCompare(b.modifiedAt));
  return copy;
}

/**
 * Tag chips for the Notes scope. With results, the tags they carry; before any
 * search, the Workspace's most used tags, so a tag alone can start a search.
 */
export function pickNoteTagChips(
  items: readonly UnifiedNoteResultItem[],
  workspaceTags: readonly string[],
  activeTag: string | null,
  max: number = MAX_NOTE_TAG_CHIPS,
): readonly string[] {
  if (items.length > 0) {
    return collectNoteTagChips(items, activeTag, max);
  }
  const active = activeTag?.trim().replace(/^#+/, '').toLowerCase() || null;
  const ranked = workspaceTags
    .map((tag) => tag.trim().replace(/^#+/, '').toLowerCase())
    .filter((tag, index, all) => tag.length > 0 && all.indexOf(tag) === index && tag !== active);
  return (active ? [active, ...ranked] : ranked).slice(0, Math.max(active ? 1 : 0, max));
}

const TYPED_TAG = /(^|\s)#([^\s#]+)/u;
const TYPED_STARRED = /(^|\s)is:starred(?=\s|$)/giu;

function collapseSpaces(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Offline Notes search reads a typed `#tag` the way the server does: the tag
 * filters, the rest is the text to match. Only the first tag is used.
 */
export function parseOfflineNotesQuery(rawQuery: string): { readonly text: string; readonly tag: string | null } {
  const match = TYPED_TAG.exec(rawQuery);
  if (!match) {
    return { text: collapseSpaces(rawQuery), tag: null };
  }
  const tag = match[2]!.toLowerCase();
  const text = collapseSpaces(rawQuery.slice(0, match.index) + ' ' + rawQuery.slice(match.index + match[0].length));
  return { text, tag };
}

/** Offline Drive search reads a typed `is:starred` like the Starred chip. */
export function parseOfflineDriveQuery(rawQuery: string): { readonly text: string; readonly starred: boolean } {
  const starred = new RegExp(TYPED_STARRED.source, 'iu').test(rawQuery);
  return { text: collapseSpaces(rawQuery.replace(TYPED_STARRED, ' ')), starred };
}

export function filterOfflineDriveResults(
  items: readonly UnifiedDriveResultItem[],
  filters: DriveFilterState,
): readonly UnifiedDriveResultItem[] {
  return items.filter(
    (item) =>
      (!filters.starred || item.starred) &&
      (filters.type === null || item.mediaCategory === filters.type),
  );
}

// ---------------------------------------------------------------------------
// Online endpoints
// ---------------------------------------------------------------------------

export async function searchNotesOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly tag?: string | null;
    readonly sort?: NotesSearchSort;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineNoteSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/notes/search', {
      params: {
        query: {
          ...(params.q ? { q: params.q } : {}),
          ...(params.tag ? { tag: [params.tag] } : {}),
          ...(params.sort && params.sort !== 'relevance' ? { sort: params.sort } : {}),
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

/** Drive search has no Starred parameter, so the chip rides on the `is:starred` operator. */
export function buildOnlineDriveQuery(rawQuery: string, filters: DriveFilterState): string {
  const trimmed = rawQuery.trim();
  if (!filters.starred || /(^|\s)is:starred(\s|$)/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed ? `${trimmed} is:starred` : 'is:starred';
}

export async function searchDriveOnline(
  apiClient: OutpostApiClient,
  params: {
    readonly q: string;
    readonly type?: DriveTypeFilter | null;
    readonly limit: number;
    readonly cursor?: string;
  },
  signal?: AbortSignal,
): Promise<OnlineDriveSearchResults> {
  return requireData(
    await apiClient.GET('/api/v1/drive/search', {
      params: {
        query: {
          ...(params.q ? { q: params.q } : {}),
          ...(params.type ? { type: params.type } : {}),
          limit: params.limit,
          ...(params.cursor ? { cursor: params.cursor } : {}),
        },
      },
      signal,
    }),
  );
}

// ---------------------------------------------------------------------------
// Opening results through the in-app link router (#1125 overlay stack)
// ---------------------------------------------------------------------------

export function buildNoteResultLink(item: Pick<UnifiedNoteResultItem, 'noteId'>): string {
  return `outpost-item://note/${encodeURIComponent(item.noteId)}`;
}

export function buildDriveResultLink(
  item: Pick<UnifiedDriveResultItem, 'itemId' | 'kind' | 'parentId'>,
): string {
  const kind = item.kind === 'folder' ? 'folder' : 'file';
  const parent =
    item.kind === 'file' && item.parentId ? `?parent_id=${encodeURIComponent(item.parentId)}` : '';
  return `outpost-item://${kind}/${encodeURIComponent(item.itemId)}${parent}`;
}

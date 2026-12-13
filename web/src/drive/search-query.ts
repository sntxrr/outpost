import { apiClient } from '../api/client';
import type { components, operations } from '../api/schema';
import {
  MAX_TAG_FILTER_TAGS,
  normalizeCanonicalTag,
  toggleTagSelection,
} from '../lib/tags';
import { requireDriveData, type DriveQuerySeqTarget } from '../realtime/drive-seq';
import type { DriveView } from './listing';

export type SearchResults = components['schemas']['SearchResults'];
export type SearchHit = components['schemas']['SearchHit'];
export type DriveSearchQuery = NonNullable<operations['searchDriveItems']['parameters']['query']>;

export const MAX_DRIVE_SEARCH_TAGS = MAX_TAG_FILTER_TAGS;

/**
 * Mirrors Go `notemeta.NormalizeTag`: strips leading `#`, validates segments
 * and max 256 UTF-8 bytes, rejects all-digit tags, and applies full Unicode
 * case folding + NFC normalization.
 */
export function normalizeDriveSearchTag(raw: string): string | null {
  return normalizeCanonicalTag(raw);
}

export function toggleDriveSearchTag(
  current: readonly string[] | undefined,
  tag: string,
): string[] | undefined {
  return toggleTagSelection(current, tag, MAX_DRIVE_SEARCH_TAGS);
}

export async function searchDriveRequest(
  query: DriveSearchQuery,
  signal: AbortSignal,
  seqTarget?: Omit<DriveQuerySeqTarget, 'signal'>,
): Promise<SearchResults> {
  return requireDriveData(
    await apiClient.GET('/api/v1/drive/search', { signal, params: { query } }),
    seqTarget ? { ...seqTarget, signal } : undefined,
  );
}

export type DriveSearchSort = NonNullable<DriveSearchQuery['sort']>;
export type DriveSearchScope = 'folder' | 'trash';
export type DriveRouteView = DriveView | 'trash' | 'shared';

export interface DriveSearchParams {
  q?: string;
  tags?: string[];
  type?: string;
  scope?: DriveSearchScope;
  hidden?: boolean;
  sort?: DriveSearchSort;
}

export type DriveRouteParams = DriveSearchParams & {
  folder?: string;
  view?: DriveRouteView;
  file?: string;
  preview?: string;
  select?: string;
};

const validDriveSearchSorts = new Set<DriveSearchSort>(['relevance', 'newest', 'oldest', 'name', 'size']);

/**
 * Single-source URL search validator for `/drive`, shared between TanStack
 * Router, Drive's in-page search controls, and the Workspace Header search bar.
 */
export function validateDriveSearch(search: Record<string, unknown>): DriveRouteParams {
  const out: DriveRouteParams = {};
  if (typeof search.folder === 'string' && search.folder) {
    out.folder = search.folder;
  }
  if (typeof search.file === 'string' && search.file) {
    return { ...out, file: search.file };
  }
  if (search.hidden === true || search.hidden === 'true') out.hidden = true;
  if (typeof search.preview === 'string' && search.preview) {
    return { ...out, preview: search.preview };
  }
  if (!out.folder && (search.view === 'recent' || search.view === 'starred' || search.view === 'trash' || search.view === 'shared')) {
    out.view = search.view;
  }
  // A search result's path opens its folder with that item selected.
  if (typeof search.select === 'string' && search.select && !out.view) out.select = search.select;
  if (typeof search.q === 'string' && search.q.trim()) out.q = search.q;
  const rawTags: unknown[] = [
    ...(Array.isArray(search.tags) ? search.tags : typeof search.tags === 'string' ? [search.tags] : []),
    // Keep legacy singular `tag` URL param backward-compatible.
    ...(Array.isArray(search.tag) ? search.tag : typeof search.tag === 'string' ? [search.tag] : []),
  ];
  const tags: string[] = [];
  for (const item of rawTags) {
    if (typeof item !== 'string') continue;
    const norm = normalizeDriveSearchTag(item);
    if (norm && !tags.includes(norm)) {
      tags.push(norm);
      if (tags.length >= MAX_DRIVE_SEARCH_TAGS) break;
    }
  }
  if (tags.length > 0) out.tags = tags;
  if (typeof search.type === 'string' && search.type.trim()) out.type = search.type.trim();
  if (search.scope === 'trash' && out.view !== 'trash') out.scope = 'trash';
  if (search.scope === 'folder' && out.folder) out.scope = 'folder';
  if (typeof search.sort === 'string' && validDriveSearchSorts.has(search.sort as DriveSearchSort)) {
    out.sort = search.sort as DriveSearchSort;
  }
  return out;
}

export function isDriveSearchActive(params: DriveSearchParams): boolean {
  return Boolean(
    params.q?.trim() ||
    (params.tags && params.tags.length > 0) ||
    params.type ||
    params.scope ||
    params.hidden,
  );
}

export function isDriveTagOnlyFilter(params: DriveSearchParams): boolean {
  return Boolean(
    params.tags &&
    params.tags.length > 0 &&
    !params.q?.trim() &&
    !params.type &&
    !params.scope &&
    !params.hidden,
  );
}

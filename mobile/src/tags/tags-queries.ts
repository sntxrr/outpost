import {
  requireData,
  type components,
  type OutpostApiClient,
} from '@outpost/api-client';
import { normalizeTag } from '@outpost/tasks-quick-add';
import { keepPreviousData, useQuery, type UseQueryResult } from '@tanstack/react-query';

import { useOptionalCoreRuntime } from '@/core';

export type SharedTag = components['schemas']['SharedTag'];
export type SharedTagList = components['schemas']['SharedTagList'];

/** Default and server-enforced maximum number of rows returned by `GET /api/v1/tags`. */
export const DEFAULT_SHARED_TAGS_LIMIT = 8;
export const MAX_SHARED_TAGS_LIMIT = 8;

export const tagsQueryKeys = {
  all: ['tags'] as const,
  shared: (prefix: string, limit: number) => ['tags', 'shared', prefix, limit] as const,
} as const;

export function cleanTagSearchPrefix(rawQuery: string): string {
  const trimmed = rawQuery.trim().replace(/^#/, '');
  return trimmed ? trimmed.normalize('NFC').toLowerCase() : '';
}

function clampSharedTagsLimit(limit?: number): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return DEFAULT_SHARED_TAGS_LIMIT;
  }
  return Math.min(MAX_SHARED_TAGS_LIMIT, Math.max(1, Math.floor(limit)));
}

export interface FetchSharedTagsOptions {
  readonly prefix?: string;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

/**
 * Fetches merged Workspace-wide tag suggestions across Notes, Tasks, and Drive
 * from `GET /api/v1/tags`.
 */
export async function fetchSharedTags(
  apiClient: OutpostApiClient,
  options: FetchSharedTagsOptions = {},
): Promise<SharedTag[]> {
  const prefix = cleanTagSearchPrefix(options.prefix ?? '');
  const limit = clampSharedTagsLimit(options.limit);

  const data = requireData(
    await apiClient.GET('/api/v1/tags', {
      signal: options.signal,
      params: {
        query: {
          ...(prefix ? { prefix } : {}),
          limit,
        },
      },
    }),
  );
  return data.items ?? [];
}

export interface UseSharedTagsQueryOptions {
  readonly apiClient?: OutpostApiClient | null;
  readonly prefix?: string;
  readonly limit?: number;
  readonly enabled?: boolean;
}

/**
 * TanStack Query hook wrapping `GET /api/v1/tags`. Resolves `apiClient` from
 * `useOptionalCoreRuntime()` when no explicit client is supplied.
 */
export function useSharedTagsQuery(
  options: UseSharedTagsQueryOptions = {},
): UseQueryResult<SharedTag[], Error> {
  const coreRuntime = useOptionalCoreRuntime();
  const apiClient = options.apiClient !== undefined ? options.apiClient : (coreRuntime?.apiClient ?? null);
  const prefix = cleanTagSearchPrefix(options.prefix ?? '');
  const limit = clampSharedTagsLimit(options.limit);
  const enabled = (options.enabled ?? true) && apiClient !== null;

  return useQuery<SharedTag[], Error>({
    queryKey: tagsQueryKeys.shared(prefix, limit),
    staleTime: 10_000,
    placeholderData: keepPreviousData,
    enabled,
    queryFn: ({ signal }) => {
      if (!apiClient) {
        return Promise.resolve([]);
      }
      return fetchSharedTags(apiClient, { prefix, limit, signal });
    },
  });
}

/**
 * Normalizes and deduplicates an array of raw tags using `@outpost/tasks-quick-add`'s
 * canonical `normalizeTag`, preserving first-seen order.
 */
export function normalizeTagList(tags: readonly string[] | null | undefined): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of tags) {
    const normalized = normalizeTag(raw);
    if (!normalized || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

export interface TagPickerOption {
  readonly key: string;
  readonly tag: string;
  readonly count?: number;
  readonly selected: boolean;
  readonly isCreate?: boolean;
}

export interface BuildTagPickerOptionsResult {
  readonly options: readonly TagPickerOption[];
  readonly normalizedQuery: string | null;
  readonly invalidQuery: boolean;
}

function tagMatchesPrefix(tag: string, cleanedLowerPrefix: string): boolean {
  if (!cleanedLowerPrefix) {
    return true;
  }
  if (tag.startsWith(cleanedLowerPrefix)) {
    return true;
  }
  return tag.split('/').some((segment) => segment.startsWith(cleanedLowerPrefix));
}

/**
 * Combines currently selected tags, server suggestions from `GET /api/v1/tags`,
 * and an optional `"Create #x"` entry when the user's normalized query is valid
 * and does not already exist in the visible selection or suggestions.
 */
export function buildTagPickerOptions(params: {
  readonly query: string;
  readonly selectedTags: readonly string[];
  readonly suggestions: readonly SharedTag[];
}): BuildTagPickerOptionsResult {
  const normalizedSelected = normalizeTagList(params.selectedTags);
  const selectedSet = new Set(normalizedSelected);
  const cleanedPrefix = cleanTagSearchPrefix(params.query);
  const cleanedLowerPrefix = cleanedPrefix.normalize('NFC').toLowerCase();
  const normalizedQuery = cleanedPrefix.length > 0 ? normalizeTag(params.query) : null;
  const isPartialNestedPrefix =
    cleanedPrefix.endsWith('/') &&
    cleanedPrefix.length > 1 &&
    normalizeTag(cleanedPrefix.slice(0, -1)) !== null;
  const invalidQuery =
    cleanedPrefix.length > 0 && normalizedQuery === null && !isPartialNestedPrefix;

  const suggestionEntries: { readonly tag: string; readonly count: number }[] = [];
  const suggestionPathSet = new Set<string>();
  for (const item of params.suggestions) {
    const canonical = normalizeTag(item.path);
    if (!canonical || suggestionPathSet.has(canonical)) {
      continue;
    }
    suggestionPathSet.add(canonical);
    suggestionEntries.push({ tag: canonical, count: item.count });
  }

  const options: TagPickerOption[] = [];
  const seen = new Set<string>();

  // Keep selected tags visible and untickable even when outside the top-8 server suggestions.
  for (const tag of normalizedSelected) {
    if (suggestionPathSet.has(tag)) {
      continue;
    }
    if (!tagMatchesPrefix(tag, cleanedLowerPrefix)) {
      continue;
    }
    seen.add(tag);
    options.push({
      key: `tag:${tag}`,
      tag,
      selected: true,
    });
  }

  // Server suggestions preserve recency / prefix relevance order and show ticks for selected items.
  for (const entry of suggestionEntries) {
    if (seen.has(entry.tag)) {
      continue;
    }
    seen.add(entry.tag);
    options.push({
      key: `tag:${entry.tag}`,
      tag: entry.tag,
      count: entry.count,
      selected: selectedSet.has(entry.tag),
    });
  }

  // Offer "Create #x" when the canonical tag is valid and not already selected or suggested.
  if (
    normalizedQuery &&
    !selectedSet.has(normalizedQuery) &&
    !seen.has(normalizedQuery)
  ) {
    options.push({
      key: `create:${normalizedQuery}`,
      tag: normalizedQuery,
      selected: false,
      isCreate: true,
    });
  }

  return {
    options,
    normalizedQuery,
    invalidQuery,
  };
}

import type { components, OutpostApiClient } from '@outpost/api-client';
import {
  useInfiniteQuery,
  type InfiniteData,
  type QueryClient,
  type UseInfiniteQueryResult,
} from '@tanstack/react-query';

import { useOptionalCoreRuntime } from '@/core';

export type ShareLink = components['schemas']['ShareLink'];
export type ShareLinkPage = components['schemas']['PageShareLink'];
export type CreateShareLinkInput = components['schemas']['CreateShareLinkInputBody'];
export type UpdateShareLinkInput = components['schemas']['UpdateShareLinkInputBody'];
export type ShareLinkLifecycle = 'current' | 'archived';

/** Server rules for a Share Link password (`CreateShareLinkInputBody.password`). */
export const SHARE_PASSWORD_MIN_LENGTH = 8;
export const SHARE_PASSWORD_MAX_BYTES = 1024;
export const SHARE_LABEL_MAX_LENGTH = 128;

/**
 * Query keys. Every Share Link query lives under `['shares']`, so one invalidation
 * after create/edit/revoke (or a Trash) refreshes Drive's Shared view, a Note's Share
 * menu, and the cached counts the offline Trash warning reads.
 */
export const shareLinksQueryKeys = {
  all: ['shares'] as const,
  list: (itemId: string | null | undefined, lifecycle: ShareLinkLifecycle) =>
    ['shares', itemId ?? 'all', lifecycle] as const,
} as const;

/** A failed Share Link call, carrying the server's plain-language `detail` when it sent one. */
export class ShareLinkRequestError extends Error {
  readonly status: number;
  readonly code: string | null;

  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.name = 'ShareLinkRequestError';
    this.status = status;
    this.code = code;
  }
}

function problemFields(error: unknown): { detail: string | null; code: string | null } {
  if (!error || typeof error !== 'object') {
    return { detail: null, code: null };
  }
  const record = error as Record<string, unknown>;
  const detail =
    (typeof record.detail === 'string' && record.detail.trim()) ||
    (typeof record.title === 'string' && record.title.trim()) ||
    null;
  return { detail, code: typeof record.code === 'string' ? record.code : null };
}

function unwrap<T>(
  result: { readonly data?: T; readonly error?: unknown; readonly response: Response },
  fallback: string,
): T {
  if (result.response.ok && result.data !== undefined) {
    return result.data;
  }
  const { detail, code } = problemFields(result.error);
  throw new ShareLinkRequestError(result.response.status, detail ?? fallback, code);
}

export interface FetchShareLinksOptions {
  readonly itemId?: string | null;
  readonly lifecycle?: ShareLinkLifecycle;
  readonly cursor?: string | null;
  readonly limit?: number;
  readonly signal?: AbortSignal;
}

export async function fetchShareLinks(
  apiClient: OutpostApiClient,
  options: FetchShareLinksOptions = {},
): Promise<ShareLinkPage> {
  const result = await apiClient.GET('/api/v1/shares', {
    signal: options.signal,
    params: {
      query: {
        ...(options.itemId ? { item_id: options.itemId } : {}),
        lifecycle: options.lifecycle ?? 'current',
        ...(options.cursor ? { cursor: options.cursor } : {}),
        ...(options.limit ? { limit: options.limit } : {}),
      },
    },
  });
  return unwrap(result, 'Could not load Share Links.');
}

export async function createShareLink(
  apiClient: OutpostApiClient,
  input: CreateShareLinkInput,
): Promise<ShareLink> {
  const result = await apiClient.POST('/api/v1/shares', { body: input });
  return unwrap(result, 'Could not create the Share Link.');
}

export async function updateShareLink(
  apiClient: OutpostApiClient,
  id: string,
  input: UpdateShareLinkInput,
): Promise<ShareLink> {
  const result = await apiClient.PATCH('/api/v1/shares/{id}', {
    params: { path: { id } },
    body: input,
  });
  return unwrap(result, 'Could not update the Share Link.');
}

export async function revokeShareLink(apiClient: OutpostApiClient, id: string): Promise<void> {
  const result = await apiClient.DELETE('/api/v1/shares/{id}', { params: { path: { id } } });
  if (!result.response.ok) {
    const { detail, code } = problemFields(result.error);
    throw new ShareLinkRequestError(
      result.response.status,
      detail ?? 'Could not revoke the Share Link.',
      code,
    );
  }
}

/** Name shown for a link: its label, else the shared item's name. */
export function shareLinkDisplayName(link: Pick<ShareLink, 'label' | 'item_name'>): string {
  return link.label?.trim() || link.item_name?.trim() || 'Unavailable item';
}

export function isActiveShareLink(link: Pick<ShareLink, 'status' | 'revoked_at'>): boolean {
  return link.status === 'active' && !link.revoked_at;
}

export function countActiveShareLinks(links: readonly Pick<ShareLink, 'status' | 'revoked_at'>[]): number {
  return links.reduce((count, link) => (isActiveShareLink(link) ? count + 1 : count), 0);
}

export function flattenShareLinkPages(data: InfiniteData<ShareLinkPage> | undefined): ShareLink[] {
  return data?.pages.flatMap((page) => page.items ?? []) ?? [];
}

/**
 * Active Share Links this device last saw for `itemId`, from any cached Share Link
 * list (the item's own Share menu or Drive's Shared view). `null` when nothing for the
 * item is cached, so callers can tell "no links" from "never looked". Offline Note
 * delete uses this to warn before a public link would be revoked.
 */
export function getCachedActiveShareCount(queryClient: QueryClient, itemId: string): number | null {
  const own = queryClient.getQueryData<InfiniteData<ShareLinkPage>>(
    shareLinksQueryKeys.list(itemId, 'current'),
  );
  if (own) {
    return countActiveShareLinks(flattenShareLinkPages(own));
  }
  const everything = queryClient.getQueryData<InfiniteData<ShareLinkPage>>(
    shareLinksQueryKeys.list(null, 'current'),
  );
  if (everything) {
    return countActiveShareLinks(flattenShareLinkPages(everything).filter((link) => link.item_id === itemId));
  }
  return null;
}

export interface UseShareLinksQueryOptions {
  /** One item's links; omit for every link in the Workspace (Drive's Shared view). */
  readonly itemId?: string | null;
  readonly lifecycle?: ShareLinkLifecycle;
  readonly enabled?: boolean;
  readonly apiClient?: OutpostApiClient | null;
}

/** Paged `GET /api/v1/shares` for one item or the whole Workspace. */
export function useShareLinksQuery(
  options: UseShareLinksQueryOptions = {},
): UseInfiniteQueryResult<InfiniteData<ShareLinkPage>, Error> {
  const runtime = useOptionalCoreRuntime();
  const apiClient = options.apiClient !== undefined ? options.apiClient : (runtime?.apiClient ?? null);
  const lifecycle = options.lifecycle ?? 'current';
  return useInfiniteQuery<
    ShareLinkPage,
    Error,
    InfiniteData<ShareLinkPage>,
    ReturnType<typeof shareLinksQueryKeys.list>,
    string | null
  >({
    queryKey: shareLinksQueryKeys.list(options.itemId, lifecycle),
    enabled: (options.enabled ?? true) && apiClient !== null,
    initialPageParam: null,
    staleTime: 15_000,
    queryFn: ({ signal, pageParam }) => {
      if (!apiClient) {
        return Promise.reject(new Error('Not signed in'));
      }
      return fetchShareLinks(apiClient, {
        itemId: options.itemId,
        lifecycle,
        cursor: pageParam,
        signal,
      });
    },
    getNextPageParam: (page) => (page.has_more && page.next_cursor ? page.next_cursor : undefined),
  });
}

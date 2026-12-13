import {
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
  type InfiniteData,
  type QueryKey,
} from '@tanstack/react-query';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components, operations } from '../api/schema';
import { isMarkdownFile, isPathInNoteFolders, type NoteFolder } from '../notes/api';
import { requireDriveData } from '../realtime/drive-seq';
import { isIndexing, type Item } from './listing';

export const MAX_DRIVE_EXPLICIT_TAGS = 50;
export const MAX_DRIVE_BULK_TAG_ITEMS = 100;

export type DriveTag = components['schemas']['DriveTag'];
export type DriveTagList = components['schemas']['DriveTagList'];
export type DriveItemTags = components['schemas']['ItemTags'];
export type BulkDriveTagResult = components['schemas']['BulkTagResult'];
export type DriveTagsSort = NonNullable<operations['listDriveTags']['parameters']['query']>['sort'];

export function driveTagsQueryKey(userID: string, sort: DriveTagsSort = 'count', limit?: number) {
  return ['drive', userID, 'tags', sort, limit ?? null] as const;
}

export function driveItemQueryKey(userID: string, itemID: string | undefined, showHidden = false) {
  return ['drive', userID, 'item', itemID, showHidden] as const;
}

/**
 * Reports whether an item is a Markdown file inside a registered Note Folder.
 * Those files are owned by Notes and cannot receive explicit Drive tags.
 */
export function isNoteFolderMarkdown(
  item: Pick<Item, 'kind' | 'name' | 'path'>,
  noteFolders: readonly NoteFolder[],
): boolean {
  return item.kind === 'file' && isMarkdownFile(item.name) && isPathInNoteFolders(item.path, noteFolders);
}

/**
 * Splits an item's tags into editable explicit DB tags and read-only Markdown
 * content-sourced tags while preserving overlap metadata.
 */
export function partitionDriveItemTags(
  item?: Pick<Item, 'tags' | 'explicit_tags' | 'content_tags'> | null,
): {
  tags: string[];
  explicitTags: string[];
  contentTags: string[];
  contentOnlyTags: string[];
  explicitAndContentSet: Set<string>;
} {
  const explicitTags = [...(item?.explicit_tags ?? [])];
  const contentTags = [...(item?.content_tags ?? [])];
  const explicitSet = new Set(explicitTags);
  const contentSet = new Set(contentTags);
  const contentOnlyTags = contentTags.filter((tag) => !explicitSet.has(tag));
  const explicitAndContentSet = new Set(explicitTags.filter((tag) => contentSet.has(tag)));
  const tags = item?.tags
    ? [...item.tags]
    : [...new Set([...explicitTags, ...contentTags])].sort();
  return { tags, explicitTags, contentTags, contentOnlyTags, explicitAndContentSet };
}

/** Counts explicit DB tags across a selection of items for the bulk Tag dialog. */
export function collectExistingExplicitTags(
  items: readonly Pick<Item, 'explicit_tags'>[],
): Array<[tag: string, count: number]> {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of item.explicit_tags ?? []) {
      counts.set(tag, (counts.get(tag) ?? 0) + 1);
    }
  }
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

/** Collects read-only content-sourced tags not present as explicit tags across a selection. */
export function collectContentOnlyTags(
  items: readonly Pick<Item, 'explicit_tags' | 'content_tags'>[],
): string[] {
  const explicit = new Set<string>();
  const content = new Set<string>();
  for (const item of items) {
    for (const tag of item.explicit_tags ?? []) explicit.add(tag);
    for (const tag of item.content_tags ?? []) content.add(tag);
  }
  return [...content].filter((tag) => !explicit.has(tag)).sort();
}

export function useDriveTags(
  userID: string,
  enabled = true,
  options?: { sort?: DriveTagsSort; limit?: number },
) {
  const sort = options?.sort ?? 'count';
  const limit = options?.limit;
  return useInfiniteQuery<DriveTagList, Error, InfiniteData<DriveTagList>, QueryKey, string | undefined>({
    queryKey: driveTagsQueryKey(userID, sort, limit),
    enabled,
    initialPageParam: undefined,
    retry: (failureCount, error) => !isIndexing(error) && failureCount < 1,
    refetchInterval: (query) => (isIndexing(query.state.error) ? 1000 : false),
    getNextPageParam: (page) => page.next_cursor ?? undefined,
    queryFn: async ({ client, queryKey, signal, pageParam }): Promise<DriveTagList> => requireDriveData(
      await apiClient.GET('/api/v1/drive/tags', {
        signal,
        params: { query: { sort, cursor: pageParam, ...(limit !== undefined ? { limit } : {}) } },
      }),
      { client, queryKey, isNextPage: pageParam !== undefined, signal },
    ),
  });
}

export function useDriveItem(
  userID: string,
  itemID: string | undefined,
  showHidden = false,
  enabled = true,
) {
  return useQuery({
    queryKey: driveItemQueryKey(userID, itemID, showHidden),
    queryFn: itemID && enabled
      ? async ({ client, queryKey, signal }) => requireDriveData(
          await apiClient.GET('/api/v1/drive/items/{id}', {
            signal,
            params: { path: { id: itemID }, query: { show_hidden: showHidden || undefined } },
          }),
          { client, queryKey, signal },
        )
      : skipToken,
    retry: false,
    refetchInterval: (query) => (isIndexing(query.state.error) ? 1000 : false),
  });
}

export interface SetDriveItemTagsVariables {
  itemID: string;
  tags: string[];
  showHidden?: boolean;
}

export function useSetDriveItemTags(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({ itemID, tags, showHidden }: SetDriveItemTagsVariables): Promise<DriveItemTags> =>
      requireData(
        await apiClient.PUT('/api/v1/drive/items/{id}/tags', {
          params: {
            path: { id: itemID },
            query: showHidden ? { show_hidden: true } : undefined,
          },
          body: { tags },
        }),
      ),
    onSuccess: (updated, { itemID, showHidden }) => {
      queryClient.setQueryData<Item>(
        driveItemQueryKey(userID, itemID, Boolean(showHidden)),
        (current) =>
          current
            ? {
                ...current,
                tags: updated.tags,
                explicit_tags: updated.explicit_tags,
                content_tags: updated.content_tags,
              }
            : current,
      );
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
    },
  });
}

export interface BulkUpdateDriveItemTagsVariables {
  itemIDs: string[];
  add?: string[];
  remove?: string[];
  showHidden?: boolean;
}

export function useBulkUpdateDriveItemTags(userID: string) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async ({
      itemIDs,
      add,
      remove,
      showHidden,
    }: BulkUpdateDriveItemTagsVariables): Promise<BulkDriveTagResult> =>
      requireData(
        await apiClient.POST('/api/v1/drive/items/tags', {
          body: {
            item_ids: itemIDs,
            ...(add && add.length > 0 ? { add } : {}),
            ...(remove && remove.length > 0 ? { remove } : {}),
            ...(showHidden ? { show_hidden: true } : {}),
          },
        }),
      ),
    onSuccess: (result, { showHidden }) => {
      for (const item of result.items ?? []) {
        queryClient.setQueryData<Item>(
          driveItemQueryKey(userID, item.id, Boolean(showHidden || item.hidden)),
          (current) => (current ? { ...current, ...item } : current),
        );
      }
      void queryClient.invalidateQueries({ queryKey: ['drive', userID] });
      void queryClient.invalidateQueries({ queryKey: ['tags', userID] });
    },
  });
}

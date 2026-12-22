import type { OutpostApiClient } from '@outpost/api-client';

import type {
  SharedDriveFolderEntry,
  SharedDriveFolderSnapshot,
} from '../../modules/outpost-auth-store/src/types';
import { normalizeInstanceOrigin } from '../storage/paths';

/**
 * Cap on exported Drive folders so `drive-folders.json` stays compact (<50 KB)
 * within the iOS Share Extension's ~15–20 MB Jetsam memory budget (ADR-0036).
 */
export const MAX_SHARED_DRIVE_FOLDERS = 500;
const MAX_API_REFRESH_DEPTH = 6;
const MAX_API_PAGES_PER_PARENT = 10;

export interface DriveFolderSnapshotScope {
  readonly instanceUrl: string;
  readonly userId: string;
}

export interface DriveFolderLikeItem {
  readonly id?: string | null;
  readonly name?: string | null;
  readonly kind?: string | null;
  readonly parent_id?: string | null;
  readonly path?: string | null;
  readonly trashed_at?: string | null;
}

export interface PublishDriveFoldersOptions {
  /**
   * - `merge`: replaces direct children of `refreshedParentId` (when provided) and
   *   upserts listed folders without disturbing other branches.
   * - `replace`: replaces the full folder list for the active scope.
   */
  readonly mode?: 'merge' | 'replace';
  /** Parent folder whose full child list was just refreshed (`null` = Drive root). */
  readonly refreshedParentId?: string | null;
  /** Optional explicit last-used folder ID update. */
  readonly lastUsedFolderId?: string | null;
}

export interface RefreshDriveFoldersApiOptions {
  readonly showHidden?: boolean;
  readonly maxDepth?: number;
  readonly maxFolders?: number;
  readonly signal?: AbortSignal;
}

export interface CreateDriveFolderSnapshotPublisherOptions {
  readonly readSnapshot: () => Promise<SharedDriveFolderSnapshot | null>;
  readonly writeSnapshot: (snapshot: SharedDriveFolderSnapshot) => Promise<void>;
  readonly now?: () => string;
  readonly maxFolders?: number;
}

export interface DriveFolderSnapshotPublisher {
  publishFoldersFromItems(
    scope: DriveFolderSnapshotScope,
    items: readonly DriveFolderLikeItem[],
    options?: PublishDriveFoldersOptions,
  ): Promise<SharedDriveFolderSnapshot>;
  recordLastUsedFolderId(
    scope: DriveFolderSnapshotScope,
    folderId: string | null,
  ): Promise<SharedDriveFolderSnapshot>;
  refreshFromApi(
    scope: DriveFolderSnapshotScope,
    apiClient: OutpostApiClient,
    options?: RefreshDriveFoldersApiOptions,
  ): Promise<SharedDriveFolderSnapshot>;
  getLastPublished(): SharedDriveFolderSnapshot | null;
  resetMemoryCache(): void;
}

function normalizeScope(scope: DriveFolderSnapshotScope): {
  readonly instanceUrl: string;
  readonly userId: string;
} {
  return {
    instanceUrl: normalizeInstanceOrigin(scope.instanceUrl),
    userId: scope.userId.trim(),
  };
}

function sameSnapshotScope(
  snapshot: SharedDriveFolderSnapshot | null,
  scope: { readonly instanceUrl: string; readonly userId: string },
): boolean {
  if (!snapshot) return false;
  try {
    return (
      normalizeInstanceOrigin(snapshot.instanceUrl) === scope.instanceUrl &&
      (snapshot.userId?.trim() ?? '') === scope.userId
    );
  } catch {
    return false;
  }
}

function extractFolderEntries(items: readonly DriveFolderLikeItem[]): SharedDriveFolderEntry[] {
  const byId = new Map<string, SharedDriveFolderEntry>();
  for (const item of items) {
    if (item.kind !== 'folder') continue;
    if (typeof item.trashed_at === 'string' && item.trashed_at.trim().length > 0) continue;
    const id = typeof item.id === 'string' ? item.id.trim() : '';
    const name = typeof item.name === 'string' ? item.name.trim() : '';
    if (!id || !name) continue;
    const parentId =
      typeof item.parent_id === 'string' && item.parent_id.trim().length > 0
        ? item.parent_id.trim()
        : null;
    const pathValue =
      typeof item.path === 'string' && item.path.trim().length > 0 ? item.path.trim() : null;
    byId.set(id, {
      id,
      name,
      parentId,
      path: pathValue,
    });
  }
  return [...byId.values()];
}

function sortAndCapFolders(
  folders: readonly SharedDriveFolderEntry[],
  maxFolders: number,
): SharedDriveFolderEntry[] {
  const sorted = [...folders].sort((a, b) => {
    const parentA = a.parentId ?? '';
    const parentB = b.parentId ?? '';
    if (parentA !== parentB) {
      if (parentA === '') return -1;
      if (parentB === '') return 1;
      return parentA.localeCompare(parentB);
    }
    const nameCmp = a.name.toLowerCase().localeCompare(b.name.toLowerCase());
    if (nameCmp !== 0) {
      return nameCmp;
    }
    return a.id.localeCompare(b.id);
  });
  return sorted.slice(0, maxFolders);
}

function pruneOrphanedDescendants(
  map: Map<string, SharedDriveFolderEntry>,
  removedIds: ReadonlySet<string>,
): void {
  if (removedIds.size === 0) return;
  const dead = new Set<string>(removedIds);
  let changed = true;
  while (changed) {
    changed = false;
    for (const [id, entry] of map.entries()) {
      if (entry.parentId && dead.has(entry.parentId)) {
        map.delete(id);
        dead.add(id);
        changed = true;
      }
    }
  }
}

/**
 * Maintains Outpost's lightweight Drive folder-tree JSON snapshot (`drive-folders.json`
 * in `outpost-auth-store`'s `SharedMetadataStorage`) so iOS Share Extension and Android
 * Share Activity can pick a destination folder without opening app SQLite databases (ADR-0036).
 */
export function createDriveFolderSnapshotPublisher(
  options: CreateDriveFolderSnapshotPublisherOptions,
): DriveFolderSnapshotPublisher {
  const now = options.now ?? (() => new Date().toISOString());
  const maxFolders = Math.max(1, Math.floor(options.maxFolders ?? MAX_SHARED_DRIVE_FOLDERS));
  let cached: SharedDriveFolderSnapshot | null = null;
  let tail: Promise<unknown> = Promise.resolve();

  function enqueue<T>(fn: () => Promise<T>): Promise<T> {
    const run = tail.then(fn, fn);
    tail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async function loadScopedBase(scope: {
    readonly instanceUrl: string;
    readonly userId: string;
  }): Promise<SharedDriveFolderSnapshot | null> {
    if (sameSnapshotScope(cached, scope)) {
      return cached;
    }
    const existing = await options.readSnapshot().catch(() => null);
    if (sameSnapshotScope(existing, scope)) {
      cached = existing;
      return existing;
    }
    return null;
  }

  async function commitSnapshot(snapshot: SharedDriveFolderSnapshot): Promise<SharedDriveFolderSnapshot> {
    await options.writeSnapshot(snapshot);
    cached = snapshot;
    return snapshot;
  }

  return {
    publishFoldersFromItems(scopeInput, items, publishOptions = {}) {
      return enqueue(async () => {
        const scope = normalizeScope(scopeInput);
        const base = await loadScopedBase(scope);
        const extracted = extractFolderEntries(items);
        const mode = publishOptions.mode ?? 'merge';

        let nextFolders: SharedDriveFolderEntry[];
        if (mode === 'replace') {
          nextFolders = sortAndCapFolders(extracted, maxFolders);
        } else {
          const map = new Map<string, SharedDriveFolderEntry>();
          for (const entry of base?.folders ?? []) {
            map.set(entry.id, entry);
          }

          const refreshedParentId = publishOptions.refreshedParentId;
          if (refreshedParentId !== undefined) {
            const incomingIds = new Set(extracted.map((entry) => entry.id));
            const removedIds = new Set<string>();
            for (const [id, entry] of map.entries()) {
              if ((entry.parentId ?? null) === refreshedParentId && !incomingIds.has(id)) {
                map.delete(id);
                removedIds.add(id);
              }
            }
            pruneOrphanedDescendants(map, removedIds);
          }

          for (const entry of extracted) {
            map.set(entry.id, entry);
          }
          nextFolders = sortAndCapFolders([...map.values()], maxFolders);
        }

        const folderIds = new Set(nextFolders.map((entry) => entry.id));
        const candidateLastUsed =
          publishOptions.lastUsedFolderId !== undefined
            ? publishOptions.lastUsedFolderId
            : (base?.lastUsedFolderId ?? null);
        const normalizedLastUsed =
          candidateLastUsed && candidateLastUsed.trim() && folderIds.has(candidateLastUsed.trim())
            ? candidateLastUsed.trim()
            : undefined;

        const snapshot: SharedDriveFolderSnapshot = {
          instanceUrl: scope.instanceUrl,
          userId: scope.userId,
          folders: nextFolders,
          ...(normalizedLastUsed ? { lastUsedFolderId: normalizedLastUsed } : {}),
          updatedAt: now(),
        };
        return commitSnapshot(snapshot);
      });
    },

    recordLastUsedFolderId(scopeInput, folderId) {
      return enqueue(async () => {
        const scope = normalizeScope(scopeInput);
        const base = await loadScopedBase(scope);
        const trimmed = folderId?.trim() || undefined;
        const snapshot: SharedDriveFolderSnapshot = {
          instanceUrl: scope.instanceUrl,
          userId: scope.userId,
          folders: base?.folders ?? [],
          ...(trimmed ? { lastUsedFolderId: trimmed } : {}),
          updatedAt: now(),
        };
        return commitSnapshot(snapshot);
      });
    },

    async refreshFromApi(scopeInput, apiClient, refreshOptions = {}) {
      const scope = normalizeScope(scopeInput);
      const maxDepth = Math.max(1, Math.floor(refreshOptions.maxDepth ?? MAX_API_REFRESH_DEPTH));
      const limitCap = Math.min(
        maxFolders,
        Math.max(1, Math.floor(refreshOptions.maxFolders ?? maxFolders)),
      );
      const showHidden = Boolean(refreshOptions.showHidden);

      const collected: DriveFolderLikeItem[] = [];
      const visitedParents = new Set<string>();
      const queue: { readonly parentId: string | null; readonly depth: number }[] = [
        { parentId: null, depth: 0 },
      ];

      while (queue.length > 0 && collected.length < limitCap) {
        if (refreshOptions.signal?.aborted) {
          break;
        }
        const current = queue.shift()!;
        const key = current.parentId ?? '__root__';
        if (visitedParents.has(key)) continue;
        visitedParents.add(key);

        let cursor: string | null = null;
        for (let page = 0; page < MAX_API_PAGES_PER_PARENT && collected.length < limitCap; page += 1) {
          const listingResp: Awaited<ReturnType<OutpostApiClient['GET']>> = await apiClient.GET(
            '/api/v1/drive/items',
            {
              signal: refreshOptions.signal,
              params: {
                query: {
                  view: 'folder',
                  ...(current.parentId ? { parent_id: current.parentId } : {}),
                  folders_only: true,
                  sort: 'name',
                  order: 'asc',
                  ...(showHidden ? { show_hidden: true } : {}),
                  ...(cursor ? { cursor } : {}),
                  limit: 200,
                },
              },
            },
          );
          if (!listingResp.response.ok || !listingResp.data) {
            break;
          }
          const data = listingResp.data as {
            readonly items?: readonly DriveFolderLikeItem[] | null;
            readonly has_more?: boolean;
            readonly next_cursor?: string | null;
          };
          const pageItems = data.items ?? [];
          for (const item of pageItems) {
            if (item.kind !== 'folder') continue;
            if (typeof item.trashed_at === 'string' && item.trashed_at.trim().length > 0) continue;
            collected.push(item);
            if (current.depth + 1 < maxDepth && typeof item.id === 'string' && item.id.trim()) {
              queue.push({ parentId: item.id.trim(), depth: current.depth + 1 });
            }
            if (collected.length >= limitCap) {
              break;
            }
          }
          if (!data.has_more || !data.next_cursor) {
            break;
          }
          cursor = data.next_cursor;
        }
      }

      return this.publishFoldersFromItems(scope, collected, { mode: 'replace' });
    },

    getLastPublished(): SharedDriveFolderSnapshot | null {
      return cached;
    },

    resetMemoryCache(): void {
      cached = null;
    },
  };
}

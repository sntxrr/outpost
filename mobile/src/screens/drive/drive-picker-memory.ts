import type { CacheStore } from '@/storage';

/**
 * Remembers the last chosen Drive destination folder per device (and per picker flow,
 * e.g. Mail "Save to Drive" vs default). Kept in memory for instant restore and backed
 * by `cache.db` `query_snapshots` so it persists across restarts and clears automatically
 * on sign-out wipe.
 */

export interface RememberedDriveFolder {
  readonly folderId: string | null;
  readonly trail: readonly { readonly id: string; readonly name: string }[];
}

const DEFAULT_MEMORY_KEY = 'default';
const inMemoryFolders = new Map<string, RememberedDriveFolder>();

function storageKeyFor(memoryKey: string): string {
  return `drive:picker-last-folder:${memoryKey || DEFAULT_MEMORY_KEY}`;
}

export function getRememberedDriveFolder(
  memoryKey = DEFAULT_MEMORY_KEY,
): RememberedDriveFolder | null {
  return inMemoryFolders.get(memoryKey || DEFAULT_MEMORY_KEY) ?? null;
}

export async function loadRememberedDriveFolder(
  cacheStore: CacheStore | null | undefined,
  memoryKey = DEFAULT_MEMORY_KEY,
): Promise<RememberedDriveFolder | null> {
  const key = memoryKey || DEFAULT_MEMORY_KEY;
  const cached = inMemoryFolders.get(key);
  if (cached) {
    return cached;
  }
  if (!cacheStore) {
    return null;
  }
  try {
    const raw = await cacheStore.getValue<Record<string, unknown>>(storageKeyFor(key));
    if (!raw || typeof raw !== 'object') {
      return null;
    }
    const folderId = typeof raw.folderId === 'string' && raw.folderId.trim() ? raw.folderId.trim() : null;
    const trail = Array.isArray(raw.trail)
      ? raw.trail
          .filter(
            (entry): entry is { id: string; name: string } =>
              Boolean(entry) &&
              typeof entry === 'object' &&
              typeof (entry as Record<string, unknown>).id === 'string' &&
              typeof (entry as Record<string, unknown>).name === 'string',
          )
          .map((entry) => ({ id: entry.id, name: entry.name }))
      : [];
    const parsed: RememberedDriveFolder = { folderId, trail };
    inMemoryFolders.set(key, parsed);
    return parsed;
  } catch {
    return null;
  }
}

export async function setRememberedDriveFolder(
  cacheStore: CacheStore | null | undefined,
  memoryKey: string,
  value: RememberedDriveFolder,
): Promise<void> {
  const key = memoryKey || DEFAULT_MEMORY_KEY;
  inMemoryFolders.set(key, value);
  if (!cacheStore) {
    return;
  }
  await cacheStore.setValue(storageKeyFor(key), value).catch(() => undefined);
}

/** Clears the in-memory picker memory (called on sign-out wipe and in tests). */
export function clearDrivePickerMemory(): void {
  inMemoryFolders.clear();
}

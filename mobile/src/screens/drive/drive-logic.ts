import type { components } from '@outpost/api-client';

/**
 * Pure Drive browser rules (no React, no network), shared by the Drive screen,
 * its drawer, menus, bulk bar and tests.
 */

export type DriveItem = components['schemas']['Item'];
export type DriveBreadcrumb = components['schemas']['Breadcrumb'];
export type DriveListing = components['schemas']['Listing'];
export type DriveTrashItem = components['schemas']['TrashItem'];
export type DriveTrashListing = components['schemas']['TrashListing'];
export type DriveTag = components['schemas']['DriveTag'];
export type DriveS3Job = components['schemas']['S3JobActivity'];
export type DriveSearchHit = components['schemas']['SearchHit'];

export type DriveSort = 'name' | 'modified' | 'size' | 'type';
export type DriveOrder = 'asc' | 'desc';
export type DriveLayout = 'list' | 'grid';
/** A folder's saved layout: `default` follows the synced Drive default. */
export type DriveFolderLayout = 'default' | 'list' | 'grid';

/** What the Drive browser is showing, picked in the App Drawer. */
export type DriveScope =
  /** A folder. `folderId: null` is **All files** (the top of Drive). */
  | { readonly kind: 'folder'; readonly folderId: string | null }
  | { readonly kind: 'recent' }
  | { readonly kind: 'starred' }
  /** Items marked `Available Offline` on this device. */
  | { readonly kind: 'offline' }
  /** Items with an active Share Link. */
  | { readonly kind: 'shared' }
  | { readonly kind: 'trash' }
  /** Every Drive item carrying `#tag` (or a nested child tag). */
  | { readonly kind: 'tag'; readonly tag: string };

export const ALL_FILES_SCOPE: DriveScope = { kind: 'folder', folderId: null };

export const DRIVE_SORT_LABELS: Readonly<Record<DriveSort, string>> = {
  name: 'Name',
  modified: 'Modified',
  size: 'Size',
  type: 'Type',
};

/** Stable key for a scope (query keys, per-view sort memory, test IDs). */
export function driveScopeKey(scope: DriveScope): string {
  switch (scope.kind) {
    case 'folder':
      return scope.folderId ? `folder:${scope.folderId}` : 'all';
    case 'tag':
      return `tag:${scope.tag}`;
    default:
      return scope.kind;
  }
}

export function isSameDriveScope(a: DriveScope, b: DriveScope): boolean {
  return driveScopeKey(a) === driveScopeKey(b);
}

/** Folder views (All files and any folder) can hold new items, layouts and swipes to Trash. */
export function isFolderScope(
  scope: DriveScope,
): scope is { readonly kind: 'folder'; readonly folderId: string | null } {
  return scope.kind === 'folder';
}

/** Sort a view opens with, matching web: Recent by newest first, everything else by name. */
export function defaultDriveSort(scope: DriveScope): { sort: DriveSort; order: DriveOrder } {
  return scope.kind === 'recent' ? { sort: 'modified', order: 'desc' } : { sort: 'name', order: 'asc' };
}

/** Order to use when picking a new sort column: dates and sizes read best largest/newest first. */
export function defaultOrderForSort(sort: DriveSort): DriveOrder {
  return sort === 'modified' || sort === 'size' ? 'desc' : 'asc';
}

/** Title for the header and the phone path button. */
export function driveScopeTitle(
  scope: DriveScope,
  breadcrumbs: readonly DriveBreadcrumb[] = [],
): string {
  switch (scope.kind) {
    case 'folder': {
      if (!scope.folderId) {
        return 'All files';
      }
      const current = breadcrumbs.find((crumb) => crumb.id === scope.folderId) ?? breadcrumbs.at(-1);
      return current?.name ?? 'Folder';
    }
    case 'recent':
      return 'Recent';
    case 'starred':
      return 'Starred';
    case 'offline':
      return 'Offline';
    case 'shared':
      return 'Shared';
    case 'trash':
      return 'Trash';
    case 'tag':
      return `#${scope.tag}`;
  }
}

export interface ResolveDriveLayoutInput {
  readonly scope: DriveScope;
  /** `Listing.folder_layout` for an open folder (absent means `default`). */
  readonly folderLayout?: DriveFolderLayout | null;
  /** Synced `drive_root_layout` (All files override). */
  readonly rootLayout?: DriveFolderLayout | null;
  /** Synced `drive_layout` (default for folders without an override). */
  readonly fallback?: DriveLayout | null;
  readonly breadcrumbs?: readonly DriveBreadcrumb[];
}

/**
 * The layout a view shows, mirroring web Drive:
 * - All files uses the synced `drive_root_layout`; a folder uses its own saved override.
 * - `default` (or a non-folder view) falls back to `drive_layout`, except inside the top-level
 *   `Photos` and `Videos` folders, which open as a grid.
 */
export function resolveDriveLayout(input: ResolveDriveLayoutInput): DriveLayout {
  const fallback: DriveLayout = input.fallback === 'grid' ? 'grid' : 'list';
  const topFolder = input.breadcrumbs?.[0]?.name;
  const inherited: DriveLayout = topFolder === 'Photos' || topFolder === 'Videos' ? 'grid' : fallback;
  if (input.scope.kind !== 'folder') {
    return fallback;
  }
  const saved = input.scope.folderId ? input.folderLayout : input.rootLayout;
  if (saved === 'list' || saved === 'grid') {
    return saved;
  }
  return input.scope.folderId ? inherited : fallback;
}

/** Only files can be added to Tasks: folders have no Task link kind. */
export function canAddToTasks(item: Pick<DriveItem, 'kind'> | null | undefined): boolean {
  return item?.kind === 'file';
}

const SIZE_UNITS = ['KB', 'MB', 'GB', 'TB'] as const;

/** Human file size (`812 bytes`, `1.4 MB`), base 1024 like web Drive. */
export function formatDriveSize(bytes: number | null | undefined): string {
  const value = Number(bytes ?? 0);
  if (!Number.isFinite(value) || value <= 0) {
    return '0 bytes';
  }
  if (value < 1024) {
    return `${value} ${value === 1 ? 'byte' : 'bytes'}`;
  }
  let size = value / 1024;
  let unit = 0;
  while (size >= 1024 && unit < SIZE_UNITS.length - 1) {
    size /= 1024;
    unit += 1;
  }
  const rounded = size >= 10 ? Math.round(size) : Math.round(size * 10) / 10;
  return `${rounded} ${SIZE_UNITS[unit]}`;
}

export function pluralize(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

const SHORT_DATE = new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric', year: 'numeric' });

/** `Dec 3, 2026`, or `''` for a missing or bad date. */
export function formatDriveDate(iso: string | null | undefined): string {
  if (!iso) {
    return '';
  }
  const date = new Date(iso);
  return Number.isNaN(date.getTime()) ? '' : SHORT_DATE.format(date);
}

/** Second line of a row: `3 items` for folders, `1.4 MB · Dec 3, 2026` for files. */
export function describeDriveItem(item: DriveItem): string {
  if (item.kind === 'folder') {
    return typeof item.item_count === 'number' ? pluralize(item.item_count, 'item', 'items') : 'Folder';
  }
  const date = formatDriveDate(item.modified_at);
  return date ? `${formatDriveSize(item.size_bytes)} · ${date}` : formatDriveSize(item.size_bytes);
}

/** File extension (lower case, no dot), `''` for folders and names without one. */
export function driveItemExtension(item: Pick<DriveItem, 'kind' | 'name'>): string {
  if (item.kind === 'folder') {
    return '';
  }
  const dot = item.name.lastIndexOf('.');
  return dot > 0 && dot < item.name.length - 1 ? item.name.slice(dot + 1).toLowerCase() : '';
}

/** "“Report.pdf”" for one item, "3 items" for several. */
export function selectionLabel(items: readonly Pick<DriveItem, 'name'>[]): string {
  if (items.length === 1) {
    return items[0]!.name;
  }
  return pluralize(items.length, 'item', 'items');
}

export interface DriveBulkPlan {
  readonly count: number;
  readonly canMove: boolean;
  readonly canCopy: boolean;
  readonly canTrash: boolean;
  readonly canTag: boolean;
  readonly canRename: boolean;
  readonly canShareFile: boolean;
  /** Star when any selected item is unstarred, else unstar. */
  readonly starTarget: boolean;
  readonly canStar: boolean;
  /** Mark offline when any selected item is not marked, else remove all from Offline. */
  readonly offlineTarget: boolean;
  /** Add to Tasks only works on exactly one file. */
  readonly canAddToTasks: boolean;
  /** Plain-language reason the write actions are off (`"Needs connection"`). */
  readonly disabledReason: string | null;
}

export const NEEDS_CONNECTION = 'Needs connection';

/** What the 3-icon + `⋯` bulk bar can do with the selection right now. */
export function planDriveBulkActions(
  items: readonly DriveItem[],
  options: {
    readonly isOffline: boolean;
    readonly markedOfflineIds?: ReadonlySet<string>;
    readonly canQueueOfflineTrash?: boolean;
    readonly canQueueOfflineMove?: boolean;
    readonly canQueueOfflineRename?: boolean;
    readonly structuralOfflineReason?: string | null;
  },
): DriveBulkPlan {
  const count = items.length;
  const online = !options.isOffline;
  const some = count > 0;
  const writable = online && some;
  const single = count === 1 ? items[0]! : null;
  const markedOfflineIds = options.markedOfflineIds;
  const offlineTarget =
    markedOfflineIds && some
      ? items.some((item) => !markedOfflineIds.has(item.id))
      : true;
  return {
    count,
    canMove: some && (online || Boolean(options.canQueueOfflineMove)),
    canCopy: writable,
    canTrash: some && (online || Boolean(options.canQueueOfflineTrash)),
    canTag: writable && count <= 100,
    canRename: single !== null && (online || Boolean(options.canQueueOfflineRename)),
    canShareFile: single !== null && single.kind === 'file',
    canStar: writable,
    starTarget: items.some((item) => !item.starred),
    offlineTarget,
    canAddToTasks: online && single !== null && canAddToTasks(single),
    disabledReason:
      some && !online ? (options.structuralOfflineReason ?? NEEDS_CONNECTION) : null,
  };
}

/** `Accepted` (`202`) S3 job bodies carry `job_id`; finished results do not. */
export function acceptedJobId(data: unknown): string | null {
  if (data && typeof data === 'object' && 'job_id' in data) {
    const id = (data as { job_id?: unknown }).job_id;
    return typeof id === 'string' && id.trim() ? id.trim() : null;
  }
  return null;
}

export type DriveJobStatus = DriveS3Job['status'];

export function isDriveJobActive(status: DriveJobStatus): boolean {
  return status === 'queued' || status === 'running';
}

const JOB_VERBS: Readonly<Record<DriveS3Job['operation'], { readonly active: string; readonly done: string }>> = {
  move: { active: 'Moving', done: 'Moved' },
  copy: { active: 'Copying', done: 'Copied' },
  rename: { active: 'Renaming', done: 'Renamed' },
  trash: { active: 'Moving to Trash', done: 'Moved to Trash' },
  restore: { active: 'Restoring', done: 'Restored' },
  purge: { active: 'Deleting permanently', done: 'Deleted permanently' },
  empty: { active: 'Emptying Trash', done: 'Emptied Trash' },
};

/** One line for the S3 job banner, e.g. `Moving to Trash “Photos” · 3 of 10`. */
export function describeDriveJob(job: Pick<DriveS3Job, 'operation' | 'status' | 'name' | 'progress' | 'error'>): string {
  const verbs = JOB_VERBS[job.operation] ?? { active: 'Working on', done: 'Finished' };
  const subject = job.name?.trim() ? ` “${job.name.trim()}”` : '';
  if (job.status === 'failed') {
    return `Couldn’t finish: ${verbs.active.toLowerCase()}${subject}`;
  }
  if (job.status === 'cancelled') {
    return `Cancelled: ${verbs.active.toLowerCase()}${subject}`;
  }
  if (job.status === 'succeeded') {
    return `${verbs.done}${subject}`;
  }
  const progress = job.progress;
  const counter =
    progress && progress.total > 0 ? ` · ${Math.min(progress.completed, progress.total)} of ${progress.total}` : '';
  return `${verbs.active}${subject}…${counter}`;
}

/** 0–1 progress for a job, or `null` when the server has not counted the work yet. */
export function driveJobFraction(job: Pick<DriveS3Job, 'progress' | 'status'>): number | null {
  if (job.status === 'succeeded') {
    return 1;
  }
  const progress = job.progress;
  if (!progress || progress.total <= 0) {
    return null;
  }
  return Math.max(0, Math.min(1, progress.completed / progress.total));
}

/** Converts a `GET /api/v1/drive/search` hit (tag views) into a browser row. */
export function searchHitToDriveItem(hit: DriveSearchHit): DriveItem {
  return {
    id: hit.id,
    kind: hit.kind,
    name: hit.name,
    path: hit.path,
    hidden: hit.hidden,
    starred: hit.starred,
    size_bytes: hit.size_bytes,
    ...(hit.parent_id ? { parent_id: hit.parent_id } : {}),
    ...(hit.modified_at ? { modified_at: hit.modified_at } : {}),
    tags: hit.tags ?? [],
  };
}

/**
 * Sorts rows the way Drive listings do (folders first) for views the server cannot sort,
 * such as Offline and Shared.
 */
export function sortDriveItems(items: readonly DriveItem[], sort: DriveSort, order: DriveOrder): DriveItem[] {
  const direction = order === 'desc' ? -1 : 1;
  const byName = (a: DriveItem, b: DriveItem) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
  return [...items].sort((a, b) => {
    if (a.kind !== b.kind) {
      return a.kind === 'folder' ? -1 : 1;
    }
    let result = 0;
    if (sort === 'modified') {
      result = (Date.parse(a.modified_at ?? '') || 0) - (Date.parse(b.modified_at ?? '') || 0);
    } else if (sort === 'size') {
      result = (a.size_bytes ?? 0) - (b.size_bytes ?? 0);
    } else if (sort === 'type') {
      result = driveItemExtension(a).localeCompare(driveItemExtension(b));
    }
    if (result === 0) {
      result = byName(a, b);
    }
    return result * direction;
  });
}

/** Splits `parent/child` tag paths into the drawer's tag rows (sorted, de-duplicated). */
export function normalizeDriveTags(tags: readonly DriveTag[]): DriveTag[] {
  const seen = new Map<string, DriveTag>();
  for (const tag of tags) {
    const path = tag.path.trim().replace(/^#+/, '');
    if (path && !seen.has(path)) {
      seen.set(path, { path, count: tag.count });
    }
  }
  return [...seen.values()].sort((a, b) => a.path.localeCompare(b.path));
}

/** Validates a new name the way the server will (no slashes, not blank, not `.`/`..`). */
export function validateDriveName(raw: string): string | null {
  const name = raw.trim();
  if (!name) {
    return 'Enter a name.';
  }
  if (name === '.' || name === '..') {
    return 'That name is reserved.';
  }
  if (/[/\\]/.test(name)) {
    return 'Names can’t contain / or \\.';
  }
  return null;
}

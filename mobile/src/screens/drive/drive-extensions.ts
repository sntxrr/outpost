import type React from 'react';
import { useSyncExternalStore } from 'react';

import type { AvailableOfflineMark } from '@/storage';

import type { DriveItem } from './drive-logic';

/**
 * Seam for later Drive tickets (T22 background transfers, uploads and Available Offline
 * downloads) to plug into the Drive browser without editing its files.
 *
 * Each ticket registers what it adds at startup (or in its own screen effect); the browser
 * reads the merged result. Registration returns an unregister function.
 */

export interface DriveNewMenuContext {
  /** Folder new items land in (`null` = All files). */
  readonly folderId: string | null;
  readonly isOffline: boolean;
}

export interface DriveNewMenuEntry {
  readonly key: string;
  readonly label: string;
  readonly icon: (color: string) => React.ReactNode;
  /** Shown under the label (e.g. `"Needs connection"`). */
  readonly hint?: string;
  readonly disabled?: boolean;
  readonly onPress: (context: DriveNewMenuContext) => void;
}

export interface DriveAvailableOfflineEvent {
  readonly item: Pick<DriveItem, 'id' | 'kind' | 'name' | 'path' | 'size_bytes'>;
}

export interface DriveExtensions {
  /**
   * Extra `+ New` entries (Take photo or video, Photo library, Browse files). Drive's own
   * **New folder** entry is always last.
   */
  readonly newMenuEntries?: (context: DriveNewMenuContext) => readonly DriveNewMenuEntry[];
  /** Inline Transfers progress row shown above the file list (taps open the Transfers sheet). */
  readonly TransfersIndicator?: React.ComponentType<{ readonly folderId: string | null }>;
  /**
   * Asked before an item is marked `Available Offline` (e.g. the `1 GiB` folder summary
   * prompt). Resolve `false` to leave it unmarked.
   */
  readonly confirmAvailableOffline?: (event: DriveAvailableOfflineEvent) => Promise<boolean>;
  /** The mark is saved in `durable.db`; start the OS-background download. */
  readonly onAvailableOfflineMarked?: (event: DriveAvailableOfflineEvent & { readonly mark: AvailableOfflineMark }) => void;
  /**
   * The mark is gone. `orphanedLocalRelPaths` are offline copies no other mark still
   * covers, for the caller to delete from disk.
   */
  readonly onAvailableOfflineUnmarked?: (event: {
    readonly itemId: string;
    readonly orphanedLocalRelPaths: readonly string[];
  }) => void;
}

type Listener = () => void;

let registrations: {
  readonly id: number;
  readonly extensions: DriveExtensions;
  readonly fallback: boolean;
}[] = [];
let snapshot: DriveExtensions = {};
let nextId = 1;
const listeners = new Set<Listener>();

function rebuildSnapshot(): void {
  const merged: {
    -readonly [K in keyof DriveExtensions]?: DriveExtensions[K];
  } = {};
  const entryBuilders = registrations
    .map((registration) => registration.extensions.newMenuEntries)
    .filter((builder): builder is NonNullable<DriveExtensions['newMenuEntries']> => Boolean(builder));
  if (entryBuilders.length > 0) {
    merged.newMenuEntries = (context) => entryBuilders.flatMap((builder) => [...builder(context)]);
  }
  // App-wide fallbacks first, so any screen registration wins whatever order effects ran in.
  const ordered = [
    ...registrations.filter((registration) => registration.fallback),
    ...registrations.filter((registration) => !registration.fallback),
  ];
  for (const { extensions } of ordered) {
    if (extensions.TransfersIndicator) merged.TransfersIndicator = extensions.TransfersIndicator;
    if (extensions.confirmAvailableOffline) merged.confirmAvailableOffline = extensions.confirmAvailableOffline;
    if (extensions.onAvailableOfflineMarked) merged.onAvailableOfflineMarked = extensions.onAvailableOfflineMarked;
    if (extensions.onAvailableOfflineUnmarked) merged.onAvailableOfflineUnmarked = extensions.onAvailableOfflineUnmarked;
  }
  snapshot = merged;
  for (const listener of listeners) {
    listener();
  }
}

/**
 * Adds Drive extensions; later registrations win for single-slot hooks. A `fallback`
 * registration (app-wide defaults, such as background Available Offline downloads) is
 * used only for the slots no screen registration fills.
 */
export function registerDriveExtensions(
  extensions: DriveExtensions,
  options: { readonly fallback?: boolean } = {},
): () => void {
  const id = nextId;
  nextId += 1;
  registrations = [...registrations, { id, extensions, fallback: options.fallback === true }];
  rebuildSnapshot();
  return () => {
    registrations = registrations.filter((registration) => registration.id !== id);
    rebuildSnapshot();
  };
}

export function getDriveExtensions(): DriveExtensions {
  return snapshot;
}

/** Test helper: drops every registration. */
export function resetDriveExtensions(): void {
  registrations = [];
  rebuildSnapshot();
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useDriveExtensions(): DriveExtensions {
  return useSyncExternalStore(subscribe, getDriveExtensions, getDriveExtensions);
}

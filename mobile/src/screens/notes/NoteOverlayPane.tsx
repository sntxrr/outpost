import type { components, OutpostApiClient } from '@outpost/api-client';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { closeAllOverlayDetails, type DriveFolderHref } from '@/navigation';
import type { PendingChangesEngine } from '@/queue/engine';
import {
  checkTrashImpact,
  formatTrashImpactWarning,
  getCachedActiveShareCount,
  type TrashImpactWarning,
} from '@/shares';
import {
  getOfflineNoteText,
  type CacheStore,
  type DurableNotesStagingStore,
} from '@/storage';
import { ConfirmSheet, showToast } from '@/surfaces';

import {
  DEFAULT_NOTES_EDITOR_PREFERENCES,
  navigateToDriveFolderHref,
  NoteEditorPane,
  type NotesEditorPreferences,
} from './NoteEditorPane';
import {
  invalidateNotesQueries,
  moveNotes,
  setNotesPinned,
  showNotesTrashOutcomeToast,
  trashNotes,
  type NotesMutationContext,
} from './notes-mutations';
import {
  NOTES_QUERY_KEYS,
  NotesRequestError,
  fetchNoteFolderTree,
  type NoteFolder,
  type NoteListItem,
} from './notes-queries';

type ServerPreferences = components['schemas']['Preferences'];

export interface NoteOverlayPaneProps {
  readonly noteId: string;
  readonly initialTitle?: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly isOffline?: boolean;
  readonly onOpenNote: (noteId: string) => void;
  readonly onPressTag?: (tag: string) => void;
  readonly onClose: () => void;
  /** `OverlayDetailHost` dismissal guard: the Note is saved before the overlay closes. */
  readonly onRegisterBeforeClose?: (guard: (() => boolean | Promise<boolean>) | null) => void;
  /** Overrides "Show in Drive" navigation (tests). */
  readonly navigateToHref?: (href: DriveFolderHref) => void;
}

const FOLDERS_SNAPSHOT_KEY = 'notes.folders.snapshot';

function findPinnedInNotesQueryCache(
  queryClient: ReturnType<typeof useQueryClient>,
  noteId: string,
): boolean | undefined {
  const entries = queryClient.getQueriesData<unknown>({ queryKey: NOTES_QUERY_KEYS.root });
  for (const [, data] of entries) {
    if (!data || typeof data !== 'object') {
      continue;
    }
    const obj = data as {
      readonly pages?: readonly { readonly items?: readonly { readonly id?: string; readonly pinned?: boolean }[] | null }[];
      readonly items?: readonly { readonly id?: string; readonly pinned?: boolean }[] | null;
    };
    if (Array.isArray(obj.items)) {
      const hit = obj.items.find((item) => item?.id === noteId);
      if (hit && typeof hit.pinned === 'boolean') {
        return hit.pinned;
      }
    }
    if (Array.isArray(obj.pages)) {
      for (const page of obj.pages) {
        const hit = page?.items?.find(
          (item: { readonly id?: string; readonly pinned?: boolean }) => item?.id === noteId,
        );
        if (hit && typeof hit.pinned === 'boolean') {
          return hit.pinned;
        }
      }
    }
  }
  return undefined;
}

/**
 * Full Notes editor wired for `OverlayDetailHost` (phone full-screen overlay and tablet
 * centered sheet). Loaded lazily on first Note link tap so cold startup never pulls in
 * the Markdown editor or parser.
 */
export function NoteOverlayPane({
  noteId,
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  queueEngine: queueEngineProp,
  notesStagingStore: stagingProp,
  isOffline: isOfflineProp,
  onOpenNote,
  onPressTag,
  onClose,
  onRegisterBeforeClose,
  navigateToHref: navigateToHrefProp,
}: NoteOverlayPaneProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const cacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine =
    queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    stagingProp !== undefined ? stagingProp : (mobileRuntime?.notesStagingStore ?? null);
  const isOffline =
    isOfflineProp !== undefined
      ? isOfflineProp
      : coreRuntime?.reachability.status === 'offline';
  const live = !isOffline && apiClient !== null;

  const [localPinnedOverride, setLocalPinnedOverride] = useState<boolean | undefined>(undefined);
  const [pendingTrashConfirm, setPendingTrashConfirm] = useState<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (confirmed: boolean) => void;
  } | null>(null);
  const pendingTrashConfirmRef = useRef<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (confirmed: boolean) => void;
  } | null>(null);

  useEffect(() => {
    pendingTrashConfirmRef.current = pendingTrashConfirm;
  }, [pendingTrashConfirm]);

  useEffect(() => {
    return () => {
      pendingTrashConfirmRef.current?.resolve(false);
      pendingTrashConfirmRef.current = null;
    };
  }, []);

  const confirmTrashWarning = useCallback(
    (warning: TrashImpactWarning) =>
      new Promise<boolean>((resolve) => {
        setPendingTrashConfirm((prev) => {
          prev?.resolve(false);
          return { warning, resolve };
        });
      }),
    [],
  );

  const resolveTrashConfirm = useCallback((confirmed: boolean) => {
    setPendingTrashConfirm((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const notify = useCallback((message: string, isError = false) => {
    showToast({ message, ...(isError ? { tone: 'error' as const } : {}) });
  }, []);

  // Throws on non-ok response to match `useNotesLibrary` so an error never overwrites the
  // shared `NOTES_QUERY_KEYS.preferences` cache entry with `null`.
  const prefsQuery = useQuery<ServerPreferences | null>({
    queryKey: NOTES_QUERY_KEYS.preferences,
    networkMode: 'always',
    enabled: live,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      const res = await apiClient!.GET('/api/v1/me/preferences', { signal });
      if (!res.response.ok) {
        throw new NotesRequestError(res.response.status, 'Could not load preferences.');
      }
      return res.data ?? null;
    },
  });

  const foldersQuery = useQuery<readonly NoteFolder[]>({
    queryKey: [...NOTES_QUERY_KEYS.folders, 'overlay', live ? 'live' : 'offline'],
    networkMode: 'always',
    enabled: live || cacheStore !== null,
    staleTime: 30_000,
    queryFn: async ({ signal }) => {
      if (live && apiClient) {
        try {
          const tree = await fetchNoteFolderTree(apiClient, signal);
          return tree.items ?? [];
        } catch {
          // Fall through to cached snapshot
        }
      }
      if (cacheStore) {
        const snap = await cacheStore
          .getValue<{ readonly items?: readonly NoteFolder[] | null }>(FOLDERS_SNAPSHOT_KEY)
          .catch(() => null);
        return snap?.items ?? [];
      }
      return [];
    },
  });

  // Hydrate the real pinned flag from query cache or local SQLite (`notes_offline_text`)
  // instead of passing a fake placeholder `NoteListItem` stub to `NoteEditorPane`.
  const pinnedQuery = useQuery<boolean>({
    queryKey: ['notes', 'overlay-pinned', noteId],
    networkMode: 'always',
    staleTime: 15_000,
    queryFn: async ({ signal }) => {
      const fromCache = findPinnedInNotesQueryCache(queryClient, noteId);
      if (fromCache !== undefined) {
        return fromCache;
      }
      if (cacheStore) {
        const offline = await getOfflineNoteText(cacheStore, noteId).catch(() => null);
        if (offline) {
          return offline.pinned;
        }
      }
      if (live && apiClient) {
        const res = await apiClient.GET('/api/v1/notes', {
          signal,
          params: { query: { pinned: true, limit: 100 } },
        });
        if (res.response.ok && res.data?.items) {
          return res.data.items.some((item) => item.id === noteId);
        }
      }
      return false;
    },
  });

  const resolvedPinned =
    localPinnedOverride !== undefined ? localPinnedOverride : (pinnedQuery.data ?? false);

  const preferences = useMemo<NotesEditorPreferences>(() => {
    const raw = prefsQuery.data;
    if (!raw) {
      return DEFAULT_NOTES_EDITOR_PREFERENCES;
    }
    const width =
      raw.notes_editor_width === 'wide' || raw.notes_editor_width === 'full'
        ? raw.notes_editor_width
        : 'standard';
    return {
      autoUpdateLinks: raw.notes_auto_update_links !== false,
      editorWidth: width,
      templatesFolderId: raw.notes_templates_folder_id ?? null,
    };
  }, [prefsQuery.data]);

  const folders = useMemo<readonly NoteFolder[]>(
    () => foldersQuery.data ?? [],
    [foldersQuery.data],
  );

  const mutationCtx = useMemo<NotesMutationContext>(
    () => ({
      apiClient,
      isOffline,
      queueEngine,
      stagingStore,
      cacheStore,
      queryClient,
    }),
    [apiClient, cacheStore, isOffline, queryClient, queueEngine, stagingStore],
  );
  const mutationCtxRef = useRef(mutationCtx);
  useEffect(() => {
    mutationCtxRef.current = mutationCtx;
  }, [mutationCtx]);

  const handleTogglePin = useCallback(
    (note: NoteListItem) => {
      const nextPinned = !note.pinned;
      setLocalPinnedOverride(nextPinned);
      void setNotesPinned(mutationCtx, [note], nextPinned).catch((err: unknown) => {
        setLocalPinnedOverride(note.pinned);
        notify(err instanceof Error ? err.message : 'Could not update pin.', true);
      });
    },
    [mutationCtx, notify],
  );

  const handleMove = useCallback(
    async (note: NoteListItem, folder: NoteFolder) => {
      try {
        await moveNotes(mutationCtx, [note], folder);
        notify(`Moved to ${folder.name}`);
      } catch (err: unknown) {
        notify(err instanceof Error ? err.message : 'Could not move note.', true);
      }
    },
    [mutationCtx, notify],
  );

  const handleDelete = useCallback(
    (note: NoteListItem) => {
      void (async () => {
        try {
          const cachedCount = getCachedActiveShareCount(queryClient, note.id);
          // Same check as the Notes list: live `/drive/trash/impact` online, the cached
          // Share Link count offline. Only a warning the User actually confirmed is sent
          // as confirmed, so a Share Link added elsewhere still pauses the queued delete
          // in Sync issues on reconnect.
          const check = await checkTrashImpact({
            apiClient: isOffline ? null : apiClient,
            itemIds: [note.id],
            cachedActiveShareCount: cachedCount,
          });
          if (check.kind === 'gone') {
            notify(check.message, true);
            return;
          }
          let confirmedShares = false;
          const warning = formatTrashImpactWarning(check, note.title || note.name);
          if (warning) {
            if (!(await confirmTrashWarning(warning))) {
              return;
            }
            confirmedShares = check.kind === 'warn';
          }
          const outcome = await trashNotes(mutationCtx, [note], {
            confirmedShares,
            cachedActiveShareCounts: new Map([[note.id, cachedCount]]),
          });
          onClose();
          showNotesTrashOutcomeToast({
            ctx: mutationCtx,
            getCtx: () => mutationCtxRef.current,
            targets: [note],
            outcome,
          });
        } catch (err: unknown) {
          notify(err instanceof Error ? err.message : 'Could not delete note.', true);
        }
      })();
    },
    [apiClient, confirmTrashWarning, isOffline, mutationCtx, notify, onClose, queryClient],
  );

  // Save the Note before the overlay goes away (Back, swipe-down, backdrop, Close).
  const flushRef = useRef<(() => Promise<void>) | null>(null);
  const handleRegisterFlush = useCallback((flush: (() => Promise<void>) | null) => {
    flushRef.current = flush;
  }, []);
  useEffect(() => {
    if (!onRegisterBeforeClose) return undefined;
    onRegisterBeforeClose(async () => {
      await flushRef.current?.().catch(() => undefined);
      return true;
    });
    return () => onRegisterBeforeClose(null);
  }, [onRegisterBeforeClose]);

  // "Show in Drive" leaves the overlay: close the whole stack first so Drive is not
  // opened underneath it. The editor saves the Note before calling this.
  const handleNavigateToHref = useCallback(
    (href: DriveFolderHref) => {
      closeAllOverlayDetails();
      (navigateToHrefProp ?? navigateToDriveFolderHref)(href);
    },
    [navigateToHrefProp],
  );

  // Pass `note: null` so `NoteEditorPane` builds `listItem` from the live loaded `NoteDocument`
  // (real `parent_id`, `path`, `rel_path`, `title`, `name`, `note_folder_id`), while
  // `pinnedOverride` supplies the real pinned state.
  const target = useMemo(
    () => ({
      kind: 'note' as const,
      noteId,
      note: null,
    }),
    [noteId],
  );

  return (
    <View testID="note-overlay-pane" style={styles.root}>
      <NoteEditorPane
        key={`overlay-note:${noteId}`}
        target={target}
        pinnedOverride={resolvedPinned}
        hostSlot="overlay"
        apiClient={apiClient}
        cacheStore={cacheStore}
        queueEngine={queueEngine}
        notesStagingStore={stagingStore}
        isOffline={isOffline}
        preferences={preferences}
        folders={folders}
        onOpenNote={onOpenNote}
        onListsChanged={() => invalidateNotesQueries(queryClient)}
        onTogglePin={handleTogglePin}
        onDelete={handleDelete}
        onMove={handleMove}
        onFilterTag={onPressTag}
        notify={notify}
        navigateToHref={handleNavigateToHref}
        onRegisterFlush={handleRegisterFlush}
      />
      <ConfirmSheet
        visible={pendingTrashConfirm !== null}
        title={pendingTrashConfirm?.warning.title ?? ''}
        message={pendingTrashConfirm?.warning.message ?? null}
        confirmLabel={pendingTrashConfirm?.warning.confirmLabel ?? 'Move to Trash'}
        cancelLabel={pendingTrashConfirm?.warning.cancelLabel ?? 'Cancel'}
        tone="danger"
        onConfirm={() => resolveTrashConfirm(true)}
        onCancel={() => resolveTrashConfirm(false)}
        onDismiss={() => resolveTrashConfirm(false)}
        testID="note-overlay-trash-confirm"
      />
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
  },
});

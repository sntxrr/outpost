import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import type { CapabilitySource } from '@/auth/capabilities';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  AppDrawer,
  AppDrawerTitleTrigger,
  ShellHeaderNewButton,
  resolveAppDrawerMode,
  useIsShellRouteActive,
  useOpenInAppTarget,
  useShellHeaderSlot,
  useShellRouteReselect,
  type DriveFolderHref,
  type ShellHeaderSlotConfig,
} from '@/navigation';
import type { PendingChangesEngine } from '@/queue';
import {
  checkTrashImpact,
  formatTrashImpactWarning,
  getCachedActiveShareCount,
  type TrashImpactWarning,
} from '@/shares';
import type { CacheStore, DurableNotesStagingStore } from '@/storage';
import { ConfirmSheet, TwoPaneLayout, showToast, showTrashToast } from '@/surfaces';
import { setTabFocused } from '@/sync';
import { useTheme } from '@/theme';

import { NotesDetailPane, type NotesDetailSlotProps, type NotesDetailTarget } from './NoteDetailSeam';
import { DEFAULT_NOTES_EDITOR_PREFERENCES, type NotesEditorPreferences } from './NoteEditorPane';
import { NoteTemplateSheet } from './NoteTemplateSheet';
import type { NotesNoticeAction } from './ScratchpadView';
import type { NoteShareActions } from './note-share';
import { subscribeNotesCreateRequests } from './notes-create-actions';
import { NotesBulkBar } from './NotesBulkBar';
import { NotesDrawerContent } from './NotesDrawerContent';
import { NotesListPane } from './NotesListPane';
import { NotesTrashView } from './NotesTrashView';
import {
  createNoteFolder,
  deleteNoteForever,
  duplicateNote,
  moveNotes,
  renameNote,
  renameNoteFolder,
  restoreDeletedNote,
  restoreTrashedNoteIds,
  setNotesPinned,
  showNotesTrashOutcomeToast,
  tagNotes,
  trashNoteFolder,
  trashNotes,
  NotesNeedsConnectionError,
  type NotesMutationContext,
} from './notes-mutations';
import {
  ALL_NOTES_SCOPE,
  NEEDS_CONNECTION_LABEL,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_SCOPE,
  isFolderScope,
  resolveInitialNotesScope,
  useNotesLibrary,
  useNotesTrash,
  type NoteFolder,
  type NoteListItem,
  type NoteTrashItem,
} from './notes-queries';

export interface NotesScreenProps {
  /** Overrides for tests; default to the signed-in runtime. */
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  /** Optional explicit server capabilities override (tests). */
  readonly capabilities?: CapabilitySource;
  /** Asks before revoking Share Links; defaults to the shared `ConfirmSheet`. */
  readonly confirmTrashWarning?: (warning: TrashImpactWarning) => Promise<boolean>;
  /** Optional overrides for device share & Drive navigation (tests). */
  readonly shareActions?: NoteShareActions;
  readonly navigateToHref?: (href: DriveFolderHref) => void;
  /**
   * The editor / `Scratchpad` seam: renders the detail side for a Note, a new Note,
   * or the `Scratchpad`. Defaults to the live editor (`NotesDetailPane`).
   */
  readonly renderDetailPane?: (props: NotesDetailSlotProps) => React.ReactNode;
}

function errorMessage(error: unknown, fallback: string): string {
  if (error instanceof NotesNeedsConnectionError) {
    return NEEDS_CONNECTION_LABEL;
  }
  return error instanceof Error && error.message.trim() ? error.message.trim() : fallback;
}

function noteCountLabel(count: number): string {
  return `${count} ${count === 1 ? 'note' : 'notes'}`;
}

/**
 * Live Notes App: the App Drawer, the virtualized Notes list (live API with the
 * 500 MiB offline text store behind it), swipes, bulk actions, Recently deleted,
 * and the list/detail split on tablets. The detail side is a seam
 * (`renderDetailPane`) for the editor and `Scratchpad`.
 *
 * Renders with the app's QueryClient when there is one and a screen-local
 * client otherwise, so the screen also mounts outside the root providers.
 */
export function NotesScreen(props: NotesScreenProps = {}) {
  const existingQueryClient = useContext(QueryClientContext);
  const [fallbackQueryClient] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false } } }),
  );
  if (existingQueryClient) {
    return <NotesScreenInner {...props} />;
  }
  return (
    <QueryClientProvider client={fallbackQueryClient}>
      <NotesScreenInner {...props} />
    </QueryClientProvider>
  );
}

const liveNotesMutationContexts = new Map<symbol, NotesMutationContext>();

function NotesScreenInner({
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  queueEngine: queueEngineProp,
  notesStagingStore: stagingProp,
  capabilities,
  confirmTrashWarning: confirmTrashWarningProp,
  shareActions,
  navigateToHref,
  renderDetailPane,
}: NotesScreenProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;
  const drawerMode = resolveAppDrawerMode(layout.windowWidth, layout.isPhone);
  const isTwoPane = layout.paneCount === 2;

  const apiClient = apiClientProp !== undefined ? apiClientProp : (coreRuntime?.apiClient ?? null);
  const isOffline =
    isOfflineProp !== undefined ? isOfflineProp : coreRuntime?.reachability.status === 'offline';
  const cacheStore =
    cacheStoreProp !== undefined ? cacheStoreProp : (mobileRuntime?.storage?.cache ?? null);
  const queueEngine =
    queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
  const stagingStore =
    stagingProp !== undefined ? stagingProp : (mobileRuntime?.notesStagingStore ?? null);

  const ctx = useMemo<NotesMutationContext>(
    () => ({ apiClient, isOffline, queueEngine, stagingStore, cacheStore, queryClient }),
    [apiClient, cacheStore, isOffline, queryClient, queueEngine, stagingStore],
  );
  const [ctxKey] = useState(() => Symbol('notes-screen-ctx'));
  useEffect(() => {
    liveNotesMutationContexts.set(ctxKey, ctx);
    return () => {
      liveNotesMutationContexts.delete(ctxKey);
    };
  }, [ctx, ctxKey]);

  // ---------------------------------------------------------------------------
  // Scope (remembered per device) and tags
  // ---------------------------------------------------------------------------

  const [scopeId, setScopeId] = useState<string>(ALL_NOTES_SCOPE);
  const [activeTags, setActiveTags] = useState<readonly string[]>([]);
  const [drawerOpen, setDrawerOpen] = useState<boolean>(() => drawerMode === 'persistent');
  const [target, setTarget] = useState<NotesDetailTarget | null>(null);
  // Remounts the editor only when another Note (or a fresh `+ New`) opens, so a
  // `+ New` Note that gets its ID keeps its editor, cursor and keyboard.
  const [editorKey, setEditorKey] = useState('none');
  const newNoteCountRef = useRef(0);
  const [templateCreateParentId, setTemplateCreateParentId] = useState<string | null | undefined>(undefined);
  const [detailOpen, setDetailOpen] = useState(false);
  const [rawSelectedIds, setSelectedIds] = useState<ReadonlySet<string> | null>(null);
  const [rowResetVersions, setRowResetVersions] = useState<Readonly<Record<string, number>>>({});
  const [pendingTrashConfirm, setPendingTrashConfirm] = useState<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (confirmed: boolean) => void;
  } | null>(null);
  const pendingTrashConfirmRef = useRef<{
    readonly warning: TrashImpactWarning;
    readonly resolve: (confirmed: boolean) => void;
  } | null>(null);
  const [busy, setBusy] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const restoredRef = useRef(false);

  useEffect(() => {
    pendingTrashConfirmRef.current = pendingTrashConfirm;
  }, [pendingTrashConfirm]);

  useEffect(() => {
    return () => {
      pendingTrashConfirmRef.current?.resolve(false);
      pendingTrashConfirmRef.current = null;
    };
  }, []);

  const bumpRowResetVersions = useCallback((ids: readonly string[]) => {
    if (ids.length === 0) return;
    setRowResetVersions((prev) => {
      const next = { ...prev };
      for (const id of ids) {
        next[id] = (next[id] ?? 0) + 1;
      }
      return next;
    });
  }, []);

  const confirmTrashWarning = useCallback(
    (warning: TrashImpactWarning): Promise<boolean> => {
      if (confirmTrashWarningProp) {
        return confirmTrashWarningProp(warning);
      }
      return new Promise<boolean>((resolve) => {
        setPendingTrashConfirm((prev) => {
          prev?.resolve(false);
          return { warning, resolve };
        });
      });
    },
    [confirmTrashWarningProp],
  );

  const resolveTrashConfirm = useCallback((confirmed: boolean) => {
    setPendingTrashConfirm((current) => {
      current?.resolve(confirmed);
      return null;
    });
  }, []);

  const listScopeId = scopeId === SCRATCHPAD_SCOPE ? ALL_NOTES_SCOPE : scopeId;
  const library = useNotesLibrary({
    apiClient,
    cacheStore,
    isOffline,
    scopeId: listScopeId,
    tags: activeTags,
    capabilities,
  });
  const { folders, foldersById, notes, refetch: refetchLibrary } = library;

  useEffect(() => {
    if (restoredRef.current || !cacheStore) {
      return;
    }
    let cancelled = false;
    void (async () => {
      const [savedScope, savedNote] = await Promise.all([
        cacheStore.getValue<string>(NOTES_LAST_SCOPE_KEY).catch(() => null),
        cacheStore.getValue<string>(NOTES_LAST_NOTE_KEY).catch(() => null),
      ]);
      // A cancelled run (StrictMode re-mount, layout change) leaves the restore
      // to the next run instead of skipping it for good.
      if (cancelled || restoredRef.current) {
        return;
      }
      restoredRef.current = true;
      const initial = resolveInitialNotesScope(savedScope, null);
      if (initial !== SCRATCHPAD_SCOPE) {
        setScopeId(initial);
      }
      // Tablets reopen the last Note beside the list; phones never auto-open one.
      if (isTwoPane && savedNote) {
        setTarget((prev) => {
          if (prev) return prev;
          setEditorKey(`note:${savedNote}`);
          return { kind: 'note', noteId: savedNote, note: null };
        });
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [cacheStore, isTwoPane]);

  // A remembered folder that has left the Notes tree falls back to All notes
  // (adjusted during render, React's pattern for state derived from new data).
  if (folders && isFolderScope(scopeId) && resolveInitialNotesScope(scopeId, folders) !== scopeId) {
    setScopeId(ALL_NOTES_SCOPE);
  }

  const rememberScope = useCallback(
    (next: string) => {
      if (next !== SCRATCHPAD_SCOPE) {
        void cacheStore?.setValue(NOTES_LAST_SCOPE_KEY, next).catch(() => undefined);
      }
    },
    [cacheStore],
  );

  // ---------------------------------------------------------------------------
  // Route chrome
  // ---------------------------------------------------------------------------

  const isRouteActive = useIsShellRouteActive('notes');
  useEffect(() => {
    setTabFocused('notes', isRouteActive);
    return () => {
      setTabFocused('notes', false);
    };
  }, [isRouteActive]);
  const [prevRouteActive, setPrevRouteActive] = useState(isRouteActive);
  if (prevRouteActive !== isRouteActive) {
    setPrevRouteActive(isRouteActive);
    if (!isRouteActive && drawerMode === 'overlay') {
      setDrawerOpen(false);
    }
  }

  useShellRouteReselect(
    'notes',
    useCallback(() => {
      setDetailOpen(false);
      setSelectedIds(null);
    }, []),
  );

  // The selection only ever covers notes that are still listed.
  const selectedIds = useMemo<ReadonlySet<string> | null>(() => {
    if (!rawSelectedIds) {
      return null;
    }
    const listed = new Set(notes.map((note) => note.id));
    const kept = [...rawSelectedIds].filter((id) => listed.has(id));
    if (kept.length === 0) {
      return null;
    }
    return kept.length === rawSelectedIds.size ? rawSelectedIds : new Set(kept);
  }, [notes, rawSelectedIds]);

  const notify = useCallback((message: string, isError = false, action?: NotesNoticeAction) => {
    showToast({
      message,
      ...(isError ? { tone: 'error' as const } : {}),
      ...(action
        ? {
            action: {
              label: action.label,
              run: action.onPress,
            },
          }
        : {}),
    });
  }, []);

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  const handleSelectScope = useCallback(
    (next: string) => {
      setSelectedIds(null);
      if (next === RECENT_NOTES_SCOPE) {
        setActiveTags([]);
      }
      if (drawerMode === 'overlay') {
        setDrawerOpen(false);
      }
      setScopeId(next);
      rememberScope(next);
      if (next === SCRATCHPAD_SCOPE) {
        setTarget({ kind: 'scratchpad' });
        setDetailOpen(true);
        return;
      }
      setDetailOpen(false);
      if (target?.kind === 'scratchpad') {
        setTarget(null);
      }
    },
    [drawerMode, rememberScope, target],
  );

  const openNote = useCallback(
    (note: NoteListItem | string) => {
      const noteId = typeof note === 'string' ? note : note.id;
      setTarget({ kind: 'note', noteId, note: typeof note === 'string' ? null : note });
      setEditorKey(`note:${noteId}`);
      setDetailOpen(true);
      if (scopeId === SCRATCHPAD_SCOPE) {
        setScopeId(ALL_NOTES_SCOPE);
      }
      void cacheStore?.setValue(NOTES_LAST_NOTE_KEY, noteId).catch(() => undefined);
    },
    [cacheStore, scopeId],
  );

  // Listen to "Open in Notes" / "Open Notes Trash" promotions from OverlayDetailHost.
  useOpenInAppTarget('notes', (promoted) => {
    if (promoted.view === 'trash') {
      handleSelectScope(RECENTLY_DELETED_SCOPE);
      return;
    }
    if (promoted.id) {
      openNote(promoted.id);
    }
  });

  const toggleSelected = useCallback((note: NoteListItem) => {
    setSelectedIds((prev) => {
      const next = new Set(prev ?? []);
      if (next.has(note.id)) {
        next.delete(note.id);
      } else {
        next.add(note.id);
      }
      return next.size > 0 ? next : null;
    });
  }, []);

  const handlePressNote = useCallback(
    (note: NoteListItem) => {
      if (selectedIds) {
        toggleSelected(note);
        return;
      }
      openNote(note);
    },
    [openNote, selectedIds, toggleSelected],
  );

  const handleLongPressNote = useCallback(
    (note: NoteListItem) => {
      if (selectedIds) {
        toggleSelected(note);
        return;
      }
      setSelectedIds(new Set([note.id]));
    },
    [selectedIds, toggleSelected],
  );

  const handleBack = useCallback(() => {
    setDetailOpen(false);
    if (target?.kind === 'scratchpad') {
      setScopeId(ALL_NOTES_SCOPE);
      setTarget(null);
    }
  }, [target]);

  const handleCreateNote = useCallback(() => {
    const parent =
      isFolderScope(scopeId) && foldersById.get(scopeId)
        ? foldersById.get(scopeId)!
        : (library.notesFolder ?? null);
    setSelectedIds(null);
    newNoteCountRef.current += 1;
    setTarget({ kind: 'new', parent });
    setEditorKey(`new:${newNoteCountRef.current}`);
    setDetailOpen(true);
    if (scopeId === SCRATCHPAD_SCOPE) {
      setScopeId(ALL_NOTES_SCOPE);
    }
  }, [foldersById, library.notesFolder, scopeId]);

  /** A `+ New` Note now exists: point the detail at it without remounting the editor. */
  const handleCreated = useCallback(
    (noteId: string) => {
      setTarget({ kind: 'note', noteId, note: null });
      void cacheStore?.setValue(NOTES_LAST_NOTE_KEY, noteId).catch(() => undefined);
    },
    [cacheStore],
  );

  const syncedPreferences = library.preferences;
  const editorPreferences = useMemo<NotesEditorPreferences>(
    () =>
      syncedPreferences
        ? {
            autoUpdateLinks: syncedPreferences.notes_auto_update_links ?? true,
            editorWidth: syncedPreferences.notes_editor_width ?? 'standard',
            templatesFolderId: syncedPreferences.notes_templates_folder_id || null,
          }
        : DEFAULT_NOTES_EDITOR_PREFERENCES,
    [syncedPreferences],
  );

  // "New from template" requests from the long-press `+ New` sheet. Templates are
  // offered only when the synced Templates folder is set; otherwise it is a plain `+ New`.
  const createRequestRef = useRef({ handleCreateNote, handleSelectScope, editorPreferences, scopeId, foldersById, library });
  useEffect(() => {
    createRequestRef.current = { handleCreateNote, handleSelectScope, editorPreferences, scopeId, foldersById, library };
  });
  // A request that arrives before synced preferences load (a cold start from the
  // Universal Create sheet) waits for them instead of falling back to a plain note.
  const templateRequestWaiting = useRef(false);
  const resolveTemplateRequest = useCallback(() => {
    const latest = createRequestRef.current;
    if (latest.editorPreferences.templatesFolderId) {
      const parent =
        isFolderScope(latest.scopeId) && latest.foldersById.get(latest.scopeId)
          ? latest.foldersById.get(latest.scopeId)!
          : (latest.library.notesFolder ?? null);
      setTemplateCreateParentId(parent?.id ?? null);
      return;
    }
    latest.handleCreateNote();
  }, []);
  useEffect(
    () =>
      subscribeNotesCreateRequests((request) => {
        const latest = createRequestRef.current;
        if (request.kind === 'open-scratchpad') {
          latest.handleSelectScope(SCRATCHPAD_SCOPE);
        } else if (request.kind !== 'new-from-template') {
          latest.handleCreateNote();
        } else if (latest.library.preferencesPending) {
          templateRequestWaiting.current = true;
        } else {
          resolveTemplateRequest();
        }
      }),
    [resolveTemplateRequest],
  );
  const preferencesPending = library.preferencesPending;
  useEffect(() => {
    if (!templateRequestWaiting.current || preferencesPending) return;
    templateRequestWaiting.current = false;
    resolveTemplateRequest();
  }, [preferencesPending, resolveTemplateRequest]);

  // ---------------------------------------------------------------------------
  // Actions
  // ---------------------------------------------------------------------------

  const run = useCallback(
    async (work: () => Promise<void>, fallback: string): Promise<boolean> => {
      setBusy(true);
      try {
        await work();
        return true;
      } catch (error) {
        notify(errorMessage(error, fallback), true);
        return false;
      } finally {
        setBusy(false);
      }
    },
    [notify],
  );

  const pinNotes = useCallback(
    (targets: readonly NoteListItem[], pinned: boolean) =>
      run(async () => {
        const outcome = await setNotesPinned(ctx, targets, pinned);
        if (outcome.queued) {
          notify(`${pinned ? 'Pin' : 'Unpin'} queued · syncs when you're back online`);
        }
      }, pinned ? 'Could not pin.' : 'Could not unpin.'),
    [ctx, notify, run],
  );

  const deleteNotes = useCallback(
    async (targets: readonly NoteListItem[]): Promise<boolean> => {
      if (targets.length === 0) {
        return false;
      }
      let removed = false;
      const ok = await run(async () => {
        const cachedByNote = new Map(
          targets.map((note) => [note.id, getCachedActiveShareCount(queryClient, note.id)] as const),
        );
        const cached = [...cachedByNote.values()].reduce<number | null>(
          (sum, count) => (count === null ? sum : (sum ?? 0) + count),
          null,
        );
        const check = await checkTrashImpact({
          apiClient: isOffline ? null : apiClient,
          itemIds: targets.map((note) => note.id),
          cachedActiveShareCount: cached,
        });
        if (check.kind === 'gone') {
          notify(check.message, true);
          void refetchLibrary();
          removed = true;
          return;
        }
        let confirmed = false;
        const label =
          targets.length === 1 ? targets[0]!.title.trim() || 'Untitled Note' : `${targets.length} selected notes`;
        const warning = formatTrashImpactWarning(check, label);
        if (warning) {
          if (!(await confirmTrashWarning(warning))) {
            return;
          }
          confirmed = check.kind === 'warn';
        }
        // Each queued delete carries only its own note's cached Share Link count,
        // so a Share Link another device adds before replay still asks first.
        const outcome = await trashNotes(ctx, targets, {
          confirmedShares: confirmed,
          cachedActiveShareCounts: cachedByNote,
        });
        setSelectedIds(null);
        // On a 202 S3 background job, the note remains in the list until the job completes
        // (or if it fails); return false so SwipeableRow restores instead of staying collapsed at height 0.
        if (outcome.kind === 'job') {
          bumpRowResetVersions(targets.map((note) => note.id));
          showNotesTrashOutcomeToast({
            ctx,
            getCtx: () => liveNotesMutationContexts.get(ctxKey) ?? ctx,
            targets,
            outcome,
            onBeforeUndo: bumpRowResetVersions,
          });
          return;
        }
        removed = true;
        if (target?.kind === 'note' && targets.some((note) => note.id === target.noteId)) {
          setTarget(null);
          setDetailOpen(false);
        }
        showNotesTrashOutcomeToast({
          ctx,
          getCtx: () => liveNotesMutationContexts.get(ctxKey) ?? ctx,
          targets,
          outcome,
          onBeforeUndo: bumpRowResetVersions,
        });
      }, 'Could not delete.');
      return ok && removed;
    },
    [
      apiClient,
      bumpRowResetVersions,
      confirmTrashWarning,
      ctx,
      ctxKey,
      isOffline,
      notify,
      queryClient,
      refetchLibrary,
      run,
      target,
    ],
  );

  const handleTogglePinSingle = useCallback(
    (note: NoteListItem) => {
      void pinNotes([note], !note.pinned);
    },
    [pinNotes],
  );

  const handleDeleteSingle = useCallback(
    (note: NoteListItem) => deleteNotes([note]),
    [deleteNotes],
  );

  const selectedNotes = useMemo(
    () => (selectedIds ? notes.filter((note) => selectedIds.has(note.id)) : []),
    [notes, selectedIds],
  );

  const handleSelectAll = useCallback(() => {
    if (notes.length === 0) return;
    setSelectedIds(new Set(notes.map((note) => note.id)));
  }, [notes]);

  const handleBulkMove = useCallback(
    (folder: NoteFolder) =>
      run(async () => {
        await moveNotes(ctx, selectedNotes, folder);
        setSelectedIds(null);
        notify(`Moved ${noteCountLabel(selectedNotes.length)} to ${folder.name}`);
      }, 'Could not move.'),
    [ctx, notify, run, selectedNotes],
  );

  const handleBulkTag = useCallback(
    (add: readonly string[], remove: readonly string[]) =>
      run(async () => {
        const outcome = await tagNotes(ctx, selectedNotes, add, remove);
        if (outcome.skipped > 0 && outcome.changed + outcome.queued === 0) {
          throw new Error(`Not saved on this device · ${NEEDS_CONNECTION_LABEL}`);
        }
        if (outcome.skipped > 0) {
          notify(`${noteCountLabel(outcome.skipped)} not saved on this device · ${NEEDS_CONNECTION_LABEL}`, true);
        } else if (outcome.queued > 0) {
          notify(`Tags queued · syncs when you're back online`);
        }
      }, 'Could not tag.'),
    [ctx, notify, run, selectedNotes],
  );

  const handleBulkRename = useCallback(
    async (note: NoteListItem, nextTitle: string) => {
      const outcome = await renameNote(ctx, note, nextTitle);
      setSelectedIds(null);
      if (!outcome.changed) {
        return;
      }
      if (outcome.queued) {
        notify('Rename queued · syncs when you’re back online');
      } else {
        notify(`Renamed to “${outcome.title}”`);
      }
    },
    [ctx, notify],
  );

  const handleBulkDuplicate = useCallback(
    (note: NoteListItem) =>
      run(async () => {
        const created = await duplicateNote(ctx, note);
        setSelectedIds(null);
        notify(`Duplicated “${note.title.trim() || 'Untitled Note'}”`);
        openNote(created.id);
      }, 'Could not duplicate.'),
    [ctx, notify, openNote, run],
  );

  const handleCreateFolder = useCallback(
    (name: string, parent: NoteFolder) =>
      run(() => createNoteFolder(ctx, name, parent), 'Could not create the folder.'),
    [ctx, run],
  );

  const handleRenameFolder = useCallback(
    (folder: NoteFolder, name: string) =>
      run(() => renameNoteFolder(ctx, folder, name), 'Could not rename the folder.'),
    [ctx, run],
  );

  const handleDeleteFolder = useCallback(
    (folder: NoteFolder) =>
      run(async () => {
        if (isOffline || !apiClient) {
          throw new NotesNeedsConnectionError();
        }
        const check = await checkTrashImpact({ apiClient, itemIds: [folder.id] });
        if (check.kind === 'gone') {
          notify(check.message, true);
          return;
        }
        const warning = formatTrashImpactWarning(check, folder.name);
        if (warning && !(await confirmTrashWarning(warning))) {
          return;
        }
        const { queuedJob } = await trashNoteFolder(ctx, folder);
        if (scopeId === folder.id) {
          setScopeId(ALL_NOTES_SCOPE);
          rememberScope(ALL_NOTES_SCOPE);
        }
        if (queuedJob) {
          const folderName = folder.name.trim();
          notify(folderName ? `Moving "${folderName}" to Trash…` : 'Moving 1 folder to Trash…');
          return;
        }
        showTrashToast({
          id: `notes-folder-delete-${folder.id}`,
          title: folder.name,
          singularLabel: 'folder',
          onUndo: async () => {
            await restoreTrashedNoteIds(liveNotesMutationContexts.get(ctxKey) ?? ctx, [folder.id]);
          },
          onUndoError: (err) => {
            notify(errorMessage(err, 'Could not undo.'), true);
          },
        });
      }, 'Could not delete the folder.'),
    [apiClient, confirmTrashWarning, ctx, ctxKey, isOffline, notify, rememberScope, run, scopeId],
  );

  const trashQuery = useNotesTrash({
    apiClient,
    isOffline,
    notesPath: library.notesFolder?.path ?? null,
    enabled: scopeId === RECENTLY_DELETED_SCOPE,
  });

  const handleRestore = useCallback(
    async (item: NoteTrashItem) => {
      setTrashBusyId(item.id);
      try {
        const { queued } = await restoreDeletedNote(ctx, item);
        notify(queued ? 'Restoring…' : 'Restored');
        await trashQuery.refetch();
      } catch (error) {
        notify(errorMessage(error, 'Could not restore.'), true);
      } finally {
        setTrashBusyId(null);
      }
    },
    [ctx, notify, trashQuery],
  );

  const handleDeleteForever = useCallback(
    async (item: NoteTrashItem) => {
      setTrashBusyId(item.id);
      try {
        await deleteNoteForever(ctx, item);
        await trashQuery.refetch();
      } catch (error) {
        notify(errorMessage(error, 'Could not delete permanently.'), true);
      } finally {
        setTrashBusyId(null);
      }
    },
    [ctx, notify, trashQuery],
  );

  // ---------------------------------------------------------------------------
  // Header
  // ---------------------------------------------------------------------------

  const scopeTitle = useMemo(() => {
    if (scopeId === ALL_NOTES_SCOPE) {
      return 'All notes';
    }
    if (scopeId === RECENT_NOTES_SCOPE) {
      return 'Recent';
    }
    if (scopeId === PINNED_NOTES_SCOPE) {
      return 'Pinned';
    }
    if (scopeId === SCRATCHPAD_SCOPE) {
      return 'Scratchpad';
    }
    if (scopeId === RECENTLY_DELETED_SCOPE) {
      return 'Trash';
    }
    return foldersById.get(scopeId)?.name ?? 'Notes';
  }, [foldersById, scopeId]);

  const headerSlot = useMemo<ShellHeaderSlotConfig>(
    () => ({
      title: (
        <AppDrawerTitleTrigger
          testID="notes-folder-picker"
          title={scopeTitle}
          open={drawerOpen}
          onPress={() => setDrawerOpen((prev) => !prev)}
          accessibilityLabel={`Notes: ${scopeTitle}`}
        />
      ),
      rightActions: (
        <ShellHeaderNewButton
          testID="notes-new-button"
          accessibilityLabel="New note"
          onPress={handleCreateNote}
        />
      ),
      hasAttachedStrip: false,
    }),
    [drawerOpen, handleCreateNote, scopeTitle],
  );
  useShellHeaderSlot('notes', headerSlot);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const drawerContent = (
    <NotesDrawerContent
      folders={folders ?? []}
      counts={library.counts}
      activeScopeId={scopeId}
      tags={library.tags}
      activeTags={activeTags}
      isOffline={isOffline}
      onSelectScope={handleSelectScope}
      onToggleTag={(tag) => {
        setSelectedIds(null);
        if (
          scopeId === RECENTLY_DELETED_SCOPE ||
          scopeId === SCRATCHPAD_SCOPE ||
          scopeId === RECENT_NOTES_SCOPE
        ) {
          // A #tag filter applies to notes: show them instead of staying put.
          handleSelectScope(ALL_NOTES_SCOPE);
        }
        setActiveTags((prev) =>
          prev.some((t) => t.toLowerCase() === tag.toLowerCase())
            ? prev.filter((t) => t.toLowerCase() !== tag.toLowerCase())
            : [...prev, tag],
        );
      }}
      onClearTags={() => setActiveTags([])}
      onCreateFolder={handleCreateFolder}
      onRenameFolder={handleRenameFolder}
      onDeleteFolder={handleDeleteFolder}
    />
  );

  const tagSuggestions = useMemo(
    () =>
      library.tags.map((tag) => ({
        path: tag.tag,
        count: tag.count,
        note_count: tag.count,
        drive_count: 0,
        task_count: 0,
      })),
    [library.tags],
  );

  const bulkBar = selectedIds ? (
    <NotesBulkBar
      selectedNotes={selectedNotes}
      totalCount={notes.length}
      folders={folders ?? []}
      isOffline={isOffline}
      busy={busy}
      apiClient={apiClient}
      cacheStore={cacheStore}
      tagSuggestions={tagSuggestions}
      shareActions={shareActions}
      navigateToHref={navigateToHref}
      onSelectAll={handleSelectAll}
      onPin={(pinned) => pinNotes(selectedNotes, pinned).then(() => setSelectedIds(null))}
      onMove={handleBulkMove}
      onTag={handleBulkTag}
      onDelete={() => deleteNotes(selectedNotes)}
      onRename={handleBulkRename}
      onDuplicate={handleBulkDuplicate}
      onNotify={notify}
      onClear={() => setSelectedIds(null)}
    />
  ) : null;

  const listPane =
    scopeId === RECENTLY_DELETED_SCOPE ? (
      <NotesTrashView
        items={trashQuery.data?.items ?? []}
        retentionDays={trashQuery.data?.retentionDays ?? 30}
        isLoading={!isOffline && (trashQuery.isLoading || (!library.notesFolder && library.isLoading))}
        isOffline={isOffline}
        error={
          trashQuery.error instanceof Error
            ? trashQuery.error.message
            : !isOffline && !library.notesFolder
              ? (library.unavailableReason ?? library.error)
              : null
        }
        busyId={trashBusyId}
        onRefresh={async () => {
          await trashQuery.refetch();
        }}
        onRestore={handleRestore}
        onDeleteForever={handleDeleteForever}
      />
    ) : (
      <NotesListPane
        notes={notes}
        foldersById={foldersById}
        scopeId={listScopeId}
        activeTags={activeTags}
        layout={library.layout}
        selectedNoteId={target?.kind === 'note' ? target.noteId : null}
        selectedIds={selectedIds}
        isLoading={library.isLoading}
        error={library.unavailableReason ?? library.error}
        source={library.source}
        hasNextPage={library.hasNextPage}
        onEndReached={library.fetchNextPage}
        onRefresh={library.refetch}
        onPressNote={handlePressNote}
        onLongPressNote={handleLongPressNote}
        onTogglePin={handleTogglePinSingle}
        onDelete={handleDeleteSingle}
        rowResetVersions={rowResetVersions}
        footer={bulkBar}
      />
    );

  const slotTarget: NotesDetailTarget | null =
    target?.kind === 'note'
      ? { ...target, note: notes.find((note) => note.id === target.noteId) ?? target.note }
      : target;

  const slotProps: NotesDetailSlotProps | null = slotTarget
    ? {
        target: slotTarget,
        editorKey,
        apiClient,
        cacheStore,
        queueEngine,
        notesStagingStore: stagingStore,
        isOffline,
        isTwoPane,
        preferences: editorPreferences,
        folders: folders ?? [],
        onBack: handleBack,
        onOpenNote: (noteId) => openNote(noteId),
        onCreated: handleCreated,
        onListsChanged: () => void refetchLibrary(),
        onTogglePin: handleTogglePinSingle,
        onDelete: (note) => void deleteNotes([note]),
        onMove: (note, folder) =>
          run(async () => {
            await moveNotes(ctx, [note], folder);
            notify(`Moved to ${folder.name}`);
          }, 'Could not move.'),
        onFilterTag: (tag) => {
          setSelectedIds(null);
          if (
            scopeId === RECENTLY_DELETED_SCOPE ||
            scopeId === SCRATCHPAD_SCOPE ||
            scopeId === RECENT_NOTES_SCOPE
          ) {
            setScopeId(ALL_NOTES_SCOPE);
          }
          setActiveTags([tag]);
          if (!isTwoPane) {
            setDetailOpen(false);
          }
        },
        tagSuggestions,
        shareActions,
        navigateToHref,
        notify,
      }
    : null;

  const detailPane = slotProps
    ? renderDetailPane
      ? renderDetailPane(slotProps)
      : <NotesDetailPane {...slotProps} />
    : null;

  const emptyDetail = (
    <View testID="notes-detail-empty" style={[styles.emptyDetail, { padding: spacing.xxl }]}>
      <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
        Select a note to read it here.
      </Text>
    </View>
  );

  return (
    <AppDrawer
      testID="notes-app-drawer"
      title="Notes"
      open={drawerOpen}
      onOpenChange={setDrawerOpen}
      drawerContent={drawerContent}
    >
      <View style={styles.fill}>
        <TwoPaneLayout
          testID="notes-screen"
          listPane={listPane}
          detailPane={detailPane ?? emptyDetail}
          hasSelection={slotTarget !== null}
          emptyDetail={emptyDetail}
          isDetailOpen={detailOpen && slotTarget !== null}
          onBack={handleBack}
          backLabel="Notes"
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
          testID="notes-trash-confirm"
        />
        {templateCreateParentId !== undefined ? (
          <NoteTemplateSheet
            visible
            mode={{ kind: 'create', parentId: templateCreateParentId }}
            folderId={editorPreferences.templatesFolderId}
            apiClient={apiClient}
            isOffline={isOffline}
            onCreated={(note) => {
              setTemplateCreateParentId(undefined);
              void library.refetch();
              openNote(note.id);
            }}
            onDismiss={() => setTemplateCreateParentId(undefined)}
          />
        ) : null}
      </View>
    </AppDrawer>
  );
}

const styles = StyleSheet.create({
  fill: {
    flex: 1,
  },
  emptyDetail: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClient, QueryClientContext, QueryClientProvider, useQueryClient } from '@tanstack/react-query';
import { Undo2, X } from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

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
  type ShellHeaderSlotConfig,
} from '@/navigation';
import type { PendingChangesEngine } from '@/queue';
import {
  checkTrashImpact,
  confirmTrashImpactWarning,
  formatTrashImpactWarning,
  getCachedActiveShareCount,
  type TrashImpactWarning,
} from '@/shares';
import type { CacheStore, DurableNotesStagingStore } from '@/storage';
import { TwoPaneLayout, shadowTokenToStyle } from '@/surfaces';
import { useTheme } from '@/theme';

import { NotesDetailPane, type NotesDetailSlotProps, type NotesDetailTarget } from './NoteDetailSeam';
import { DEFAULT_NOTES_EDITOR_PREFERENCES, type NotesEditorPreferences } from './NoteEditorPane';
import { NoteTemplateSheet } from './NoteTemplateSheet';
import type { NotesNoticeAction } from './ScratchpadView';
import { subscribeNotesCreateRequests } from './notes-create-actions';
import { NotesBulkBar } from './NotesBulkBar';
import { NotesDrawerContent } from './NotesDrawerContent';
import { NotesListPane } from './NotesListPane';
import { NotesTrashView } from './NotesTrashView';
import {
  createNoteFolder,
  deleteNoteForever,
  moveNotes,
  renameNoteFolder,
  restoreDeletedNote,
  setNotesPinned,
  tagNotes,
  trashNoteFolder,
  trashNotes,
  undoTrashNotes,
  NotesNeedsConnectionError,
  type NotesMutationContext,
  type NotesTrashOutcome,
} from './notes-mutations';
import {
  ALL_NOTES_SCOPE,
  NEEDS_CONNECTION_LABEL,
  NOTES_LAST_NOTE_KEY,
  NOTES_LAST_SCOPE_KEY,
  PINNED_NOTES_SCOPE,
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
  /** Asks before revoking Share Links; defaults to the native alert. */
  readonly confirmTrashWarning?: (warning: TrashImpactWarning) => Promise<boolean>;
  /**
   * The editor / `Scratchpad` seam: renders the detail side for a Note, a new Note,
   * or the `Scratchpad`. Defaults to the live editor (`NotesDetailPane`).
   */
  readonly renderDetailPane?: (props: NotesDetailSlotProps) => React.ReactNode;
}

type Banner =
  | { readonly kind: 'undo'; readonly message: string; readonly outcome: NotesTrashOutcome }
  | {
      readonly kind: 'notice';
      readonly message: string;
      readonly isError: boolean;
      readonly action?: NotesNoticeAction;
    };

const BANNER_MS = 6_000;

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

function NotesScreenInner({
  apiClient: apiClientProp,
  cacheStore: cacheStoreProp,
  isOffline: isOfflineProp,
  queueEngine: queueEngineProp,
  notesStagingStore: stagingProp,
  confirmTrashWarning = confirmTrashImpactWarning,
  renderDetailPane,
}: NotesScreenProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useQueryClient();
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;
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
  const [banner, setBanner] = useState<Banner | null>(null);
  const [busy, setBusy] = useState(false);
  const [trashBusyId, setTrashBusyId] = useState<string | null>(null);
  const restoredRef = useRef(false);

  const listScopeId = scopeId === SCRATCHPAD_SCOPE ? ALL_NOTES_SCOPE : scopeId;
  const library = useNotesLibrary({
    apiClient,
    cacheStore,
    isOffline,
    scopeId: listScopeId,
    tags: activeTags,
  });
  const { folders, foldersById, notes } = library;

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

  useEffect(() => {
    if (!banner) {
      return;
    }
    const timer = setTimeout(() => setBanner(null), BANNER_MS);
    return () => clearTimeout(timer);
  }, [banner]);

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
    setBanner({ kind: 'notice', message, isError, ...(action ? { action } : {}) });
  }, []);

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  const handleSelectScope = useCallback(
    (next: string) => {
      setSelectedIds(null);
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
    (targets: readonly NoteListItem[]) =>
      run(async () => {
        if (targets.length === 0) {
          return;
        }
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
          void library.refetch();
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
        if (target?.kind === 'note' && targets.some((note) => note.id === target.noteId)) {
          setTarget(null);
          setDetailOpen(false);
        }
        const what = targets.length === 1 ? `“${label}”` : noteCountLabel(targets.length);
        if (outcome.kind === 'job') {
          notify('Delete queued in Activity & Uploads.');
          return;
        }
        setBanner({
          kind: 'undo',
          outcome,
          message: outcome.kind === 'queued' ? `Delete queued · ${what}` : `Moved ${what} to Recently deleted`,
        });
      }, 'Could not delete.'),
    [apiClient, confirmTrashWarning, ctx, isOffline, library, notify, queryClient, run, target],
  );

  const handleUndo = useCallback(async () => {
    if (banner?.kind !== 'undo') {
      return;
    }
    const { outcome } = banner;
    setBanner(null);
    await run(() => undoTrashNotes(ctx, outcome), 'Could not undo.');
  }, [banner, ctx, run]);

  const selectedNotes = useMemo(
    () => (selectedIds ? notes.filter((note) => selectedIds.has(note.id)) : []),
    [notes, selectedIds],
  );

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
        await trashNoteFolder(ctx, folder);
        if (scopeId === folder.id) {
          setScopeId(ALL_NOTES_SCOPE);
          rememberScope(ALL_NOTES_SCOPE);
        }
        notify(`Moved “${folder.name}” to Recently deleted`);
      }, 'Could not delete the folder.'),
    [apiClient, confirmTrashWarning, ctx, isOffline, notify, rememberScope, run, scopeId],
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
        notify(queued ? 'Restore queued in Activity & Uploads.' : 'Restored');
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
        notify(errorMessage(error, 'Could not delete forever.'), true);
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
    if (scopeId === PINNED_NOTES_SCOPE) {
      return 'Pinned';
    }
    if (scopeId === SCRATCHPAD_SCOPE) {
      return 'Scratchpad';
    }
    if (scopeId === RECENTLY_DELETED_SCOPE) {
      return 'Recently deleted';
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
        if (scopeId === RECENTLY_DELETED_SCOPE || scopeId === SCRATCHPAD_SCOPE) {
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

  const bulkBar = selectedIds ? (
    <NotesBulkBar
      selectedNotes={selectedNotes}
      folders={folders ?? []}
      isOffline={isOffline}
      busy={busy}
      apiClient={apiClient}
      tagSuggestions={library.tags.map((tag) => ({
        path: tag.tag,
        count: tag.count,
        note_count: tag.count,
        drive_count: 0,
        task_count: 0,
      }))}
      onPin={(pinned) => pinNotes(selectedNotes, pinned).then(() => setSelectedIds(null))}
      onMove={handleBulkMove}
      onTag={handleBulkTag}
      onDelete={() => deleteNotes(selectedNotes)}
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
        onTogglePin={(note) => void pinNotes([note], !note.pinned)}
        onDelete={(note) => void deleteNotes([note])}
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
        onListsChanged: () => void library.refetch(),
        onTogglePin: (note) => void pinNotes([note], !note.pinned),
        onDelete: (note) => void deleteNotes([note]),
        onMove: (note, folder) =>
          run(async () => {
            await moveNotes(ctx, [note], folder);
            notify(`Moved to ${folder.name}`);
          }, 'Could not move.'),
        onFilterTag: (tag) => {
          setSelectedIds(null);
          if (scopeId === RECENTLY_DELETED_SCOPE || scopeId === SCRATCHPAD_SCOPE) {
            setScopeId(ALL_NOTES_SCOPE);
          }
          setActiveTags([tag]);
          if (!isTwoPane) {
            setDetailOpen(false);
          }
        },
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

  const bannerShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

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
        {banner ? (
          <View
            testID={banner.kind === 'undo' ? 'notes-undo-banner' : 'notes-notice-banner'}
            accessibilityRole="alert"
            style={[
              styles.banner,
              {
                backgroundColor: colors.bgElevated,
                borderColor: banner.kind === 'notice' && banner.isError ? colors.statusErr : colors.borderStrong,
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                margin: spacing.md,
              },
              bannerShadow,
            ]}
          >
            <Text
              numberOfLines={2}
              style={[
                typography.secondary,
                styles.bannerText,
                { color: banner.kind === 'notice' && banner.isError ? colors.statusErr : colors.textPrimary },
              ]}
            >
              {banner.message}
            </Text>
            {banner.kind === 'notice' && banner.action ? (
              <Pressable
                testID="notes-banner-action"
                onPress={() => {
                  const { action } = banner;
                  setBanner(null);
                  action?.onPress();
                }}
                accessibilityRole="button"
                accessibilityLabel={banner.action.label}
                style={({ pressed }) => [
                  styles.undoAction,
                  { borderRadius: radii.xs, backgroundColor: pressed ? colors.bgHover : colors.selectionBg },
                ]}
              >
                <Text style={[typography.caption, { color: colors.accentText }]}>{banner.action.label}</Text>
              </Pressable>
            ) : null}
            {banner.kind === 'undo' ? (
              <Pressable
                testID="notes-undo-button"
                onPress={() => void handleUndo()}
                accessibilityRole="button"
                accessibilityLabel="Undo"
                style={({ pressed }) => [
                  styles.undoAction,
                  { borderRadius: radii.xs, backgroundColor: pressed ? colors.bgHover : colors.selectionBg },
                ]}
              >
                <Undo2 size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText }]}>Undo</Text>
              </Pressable>
            ) : null}
            <Pressable
              testID="notes-banner-dismiss"
              onPress={() => setBanner(null)}
              hitSlop={8}
              accessibilityRole="button"
              accessibilityLabel="Dismiss"
            >
              <X size={15} color={colors.textMuted} strokeWidth={1.8} />
            </Pressable>
          </View>
        ) : null}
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
  banner: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  bannerText: {
    flex: 1,
    minWidth: 0,
  },
  undoAction: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    paddingVertical: 5,
  },
});

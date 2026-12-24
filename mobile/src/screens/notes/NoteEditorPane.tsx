import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import {
  CloudOff,
  Code2,
  Copy,
  FileDown,
  Folder,
  FolderInput,
  FolderOpen,
  Info,
  LayoutTemplate,
  Link2,
  ListPlus,
  MessageSquareText,
  MoreHorizontal,
  Pin,
  PinOff,
  Share2,
  Tag,
  Trash2,
  Type,
} from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  MarkdownEditorSheet,
  createMobileMarkdownEditorHost,
  useNotesAttachmentPreferences,
  type EditorMode,
  type MarkdownAttachTarget,
  type MarkdownEditorSheetHandle,
  type MarkdownWarmHostSlot,
} from '@/markdown-editor';
import { buildDriveFolderHref, type DriveFolderHref } from '@/navigation';
import type { PendingChangesEngine } from '@/queue/engine';
import { ShareLinkSheet, useShareLinksAvailable } from '@/shares';
import type { CacheStore, DurableNotesStagingStore } from '@/storage';
import { ActionSheet, HairlineDivider, type ActionSheetAction } from '@/surfaces';
import { TagPicker, type SharedTag } from '@/tags';
import { useTheme } from '@/theme';

import { AddToTasksSheet } from '../tasks/AddToTasksSheet';
import { NoteConflictSheet } from './NoteConflictSheet';
import { NoteInfoSheet, NoteInfoSidePanel } from './NoteInfoPanel';
import { NoteTemplateSheet, type NoteTemplateSheetMode } from './NoteTemplateSheet';
import {
  UNTITLED_NOTE_PLACEHOLDER,
  createMobileNoteRefreshSubscribe,
  createNoteEditorController,
  findTemplateCommand,
  renderNoteTemplate,
  replaceTemplateCommand,
  type NoteEditorController,
  type NoteEditorSnapshot,
} from './note-editor-controller';
import type { NoteOutlineHeading } from './note-info';
import { createNoteShareActions, noteShareFileName, type NoteShareActions } from './note-share';
import { duplicateNote } from './notes-mutations';
import { applyInlineNoteTags, extractNoteTagsFromMarkdown } from './note-tags';
import {
  NEEDS_CONNECTION_LABEL,
  buildNotesFolderTree,
  type NoteFolder,
  type NoteListItem,
  type NotesFolderTreeNode,
} from './notes-queries';

export type NotesEditorWidth = 'standard' | 'wide' | 'full';

/** Synced Notes preferences the editor honors. */
export interface NotesEditorPreferences {
  /** `notes_auto_update_links` (default on). */
  readonly autoUpdateLinks: boolean;
  /** `notes_editor_width` (tablets). */
  readonly editorWidth: NotesEditorWidth;
  /** `notes_templates_folder_id`; Templates are hidden without one. */
  readonly templatesFolderId: string | null;
}

export const DEFAULT_NOTES_EDITOR_PREFERENCES: NotesEditorPreferences = {
  autoUpdateLinks: true,
  editorWidth: 'standard',
  templatesFolderId: null,
};

const EDITOR_MAX_WIDTH: Record<NotesEditorWidth, number | undefined> = {
  standard: 760,
  wide: 1040,
  full: undefined,
};

/** Styled / Raw per Note, remembered for this app session (default Styled). */
const rememberedModes = new Map<string, EditorMode>();

export function rememberedNoteEditorMode(key: string): EditorMode {
  return rememberedModes.get(key) ?? 'styled';
}

export type NoteEditorPaneTarget =
  | {
      readonly kind: 'note';
      readonly noteId: string;
      readonly note: NoteListItem | null;
    }
  | { readonly kind: 'new'; readonly parent: NoteFolder | null };

export interface NoteEditorPaneProps {
  readonly target: NoteEditorPaneTarget;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore: CacheStore | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly notesStagingStore?: DurableNotesStagingStore | null;
  readonly isOffline: boolean;
  readonly preferences: NotesEditorPreferences;
  readonly folders: readonly NoteFolder[];
  readonly onOpenNote: (noteId: string) => void;
  /** A `+ New` Note now exists (server ID, or `local_note_…` when created offline). */
  readonly onCreated?: (noteId: string) => void;
  readonly onListsChanged?: () => void;
  readonly onTogglePin: (note: NoteListItem) => void;
  readonly onDelete: (note: NoteListItem) => void;
  /** Resolves once moved, so the editor can pick up the new folder, path and ETag. */
  readonly onMove: (note: NoteListItem, folder: NoteFolder) => void | Promise<unknown>;
  readonly onFilterTag?: (tag: string) => void;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly notify: (message: string, isError?: boolean) => void;
  /** Overrides for tests. */
  readonly shareActions?: NoteShareActions;
  readonly navigateToHref?: (href: DriveFolderHref) => void;
  /** Optional known pinned flag when `target.note` is `null` (e.g. inside `OverlayDetailHost`). */
  readonly pinnedOverride?: boolean;
  /** Warm WebView slot (`'overlay'` inside `OverlayDetailHost` to avoid contending with active tabs). */
  readonly hostSlot?: MarkdownWarmHostSlot;
  /**
   * Receives a function that takes the editor's latest text and saves it (or queues it
   * offline), so a host can save before it dismisses the editor. `null` on unmount.
   */
  readonly onRegisterFlush?: (flush: (() => Promise<void>) | null) => void;
}

/** Opens a Drive folder link in the app (the default for "Show in Drive"). */
export function navigateToDriveFolderHref(href: DriveFolderHref) {
  // Loaded lazily so screens and tests that never navigate don't pull in the router.
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { router } = require('expo-router') as typeof import('expo-router');
  router.navigate(href);
}

const EMPTY_SNAPSHOT: NoteEditorSnapshot = {
  phase: 'loading',
  mode: 'none',
  serverNoteId: null,
  localNoteId: null,
  doc: null,
  title: '',
  source: { content: '', revision: 0 },
  draft: '',
  status: 'idle',
  offline: false,
  conflict: null,
  notice: '',
  error: '',
  working: false,
};
const noopSubscribe = () => () => undefined;

function statusLabel(snapshot: NoteEditorSnapshot): string {
  if (snapshot.phase === 'blank') return '';
  if (snapshot.phase === 'creating') return 'Creating…';
  if (snapshot.mode === 'queued') {
    if (snapshot.status === 'dirty') return 'Edited';
    if (snapshot.status === 'queued') return snapshot.offline ? 'Saved on this device · syncs when online' : 'Syncing…';
    return snapshot.offline ? 'Offline' : 'Syncing…';
  }
  switch (snapshot.status) {
    case 'saving':
      return 'Saving…';
    case 'saved':
      return 'Saved';
    case 'dirty':
      return 'Edited';
    case 'failed':
      return 'Not saved';
    default:
      return '';
  }
}

/** A minimal list row for a Note the list has not loaded yet (pin / delete / move need one). */
function fallbackNoteItem(snapshot: NoteEditorSnapshot, pinned: boolean): NoteListItem | null {
  const id = snapshot.serverNoteId ?? snapshot.localNoteId;
  if (!id) return null;
  const doc = snapshot.doc;
  return {
    id,
    title: doc?.title ?? (snapshot.title || UNTITLED_NOTE_PLACEHOLDER),
    name: doc?.name ?? `${snapshot.title || 'Untitled'}.md`,
    path: doc?.path ?? '',
    relPath: doc?.rel_path ?? '',
    parentId: doc?.parent_id ?? null,
    noteFolderId: doc?.note_folder_id ?? null,
    pinned,
    modifiedAt: doc?.modified_at ?? '',
    preview: '',
    tags: [],
    sizeBytes: doc?.size_bytes ?? 0,
  };
}

/**
 * Live Notes editor: a title field linked to the `.md` file name, the warm shared
 * CodeMirror editor (`surface="note"`, Styled/Raw, YAML frontmatter untouched), the
 * Info view, the Note `⋯` menu, Templates, and the `412` two-version compare.
 */
export function NoteEditorPane({
  target,
  apiClient,
  cacheStore,
  queueEngine: queueEngineProp,
  notesStagingStore: stagingProp,
  isOffline,
  preferences,
  folders,
  onOpenNote,
  onCreated,
  onListsChanged,
  onTogglePin,
  onDelete,
  onMove,
  onFilterTag,
  tagSuggestions,
  notify,
  shareActions: shareActionsProp,
  navigateToHref = navigateToDriveFolderHref,
  pinnedOverride,
  hostSlot,
  onRegisterFlush,
}: NoteEditorPaneProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext) ?? null;
  const layout = useResponsiveLayout();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;
  const queueEngine = queueEngineProp !== undefined ? queueEngineProp : (mobileRuntime?.queueEngine ?? null);
  const stagingStore = stagingProp !== undefined ? stagingProp : (mobileRuntime?.notesStagingStore ?? null);

  // ---------------------------------------------------------------------------
  // Controller (one per opened Note / `+ New`)
  // ---------------------------------------------------------------------------

  const initialTargetRef = useRef(target);
  const latestRef = useRef({ onCreated, onListsChanged, isOffline });
  useEffect(() => {
    latestRef.current = { onCreated, onListsChanged, isOffline };
  });
  const [controller, setController] = useState<NoteEditorController | null>(null);

  useEffect(() => {
    const initial = initialTargetRef.current;
    const created = createNoteEditorController({
      target:
        initial.kind === 'note'
          ? { kind: 'note', noteId: initial.noteId, title: initial.note?.title }
          : { kind: 'new', parentId: initial.parent?.id ?? null },
      apiClient,
      cacheStore,
      engine: queueEngine,
      stagingStore,
      isOffline: latestRef.current.isOffline,
      autoUpdateLinks: preferences.autoUpdateLinks,
      subscribeRefresh: createMobileNoteRefreshSubscribe(mobileRuntime?.syncEngine),
      onCreated: (id) => latestRef.current.onCreated?.(id),
      onListsChanged: () => latestRef.current.onListsChanged?.(),
    });
    created.start();
    setController(created);
    return () => {
      void created.dispose();
    };
    // One controller per mounted editor; the parent remounts the pane to open another Note.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    controller?.setOffline(isOffline);
  }, [controller, isOffline]);

  const snapshot = useSyncExternalStore(
    controller?.subscribe ?? noopSubscribe,
    controller?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
    controller?.getSnapshot ?? (() => EMPTY_SNAPSHOT),
  );

  const noteId = snapshot.serverNoteId ?? snapshot.localNoteId;
  const [docKey] = useState(() =>
    target.kind === 'note' ? `note:${target.noteId}` : `note:new:${Date.now().toString(36)}`,
  );
  const pinned =
    pinnedOverride !== undefined
      ? pinnedOverride
      : target.kind === 'note'
        ? (target.note?.pinned ?? false)
        : false;
  const listItem =
    target.kind === 'note' && target.note && target.note.id === noteId
      ? target.note
      : fallbackNoteItem(snapshot, pinned);

  // ---------------------------------------------------------------------------
  // Title (linked to the `.md` file name)
  // ---------------------------------------------------------------------------

  const [titleText, setTitleText] = useState(snapshot.title);
  const [titleFocused, setTitleFocused] = useState(false);
  const titleInputRef = useRef<React.ComponentRef<typeof TextInput>>(null);
  const editorRef = useRef<MarkdownEditorSheetHandle | null>(null);
  const pendingBodyFocusRef = useRef(false);
  // The committed title (a rename, or a refused one) shows unless the User is typing.
  const [prevSnapshotTitle, setPrevSnapshotTitle] = useState(snapshot.title);
  if (prevSnapshotTitle !== snapshot.title) {
    setPrevSnapshotTitle(snapshot.title);
    if (!titleFocused) setTitleText(snapshot.title);
  }

  const commitTitle = useCallback(
    async (text: string) => {
      if (!controller) return;
      await controller.commitTitle(text);
    },
    [controller],
  );

  // ---------------------------------------------------------------------------
  // Styled / Raw
  // ---------------------------------------------------------------------------

  const [mode, setMode] = useState<EditorMode>(() => rememberedNoteEditorMode(docKey));
  // Remembered under this editor's key and the Note's own, so a `+ New` Note reopened
  // from the list keeps the mode it was left in.
  const rememberMode = useCallback(
    (next: EditorMode) => {
      rememberedModes.set(docKey, next);
      if (noteId) rememberedModes.set(`note:${noteId}`, next);
    },
    [docKey, noteId],
  );
  useEffect(() => {
    if (noteId && mode !== 'styled') rememberedModes.set(`note:${noteId}`, mode);
  }, [mode, noteId]);
  const toggleMode = useCallback(() => {
    const next: EditorMode = mode === 'styled' ? 'raw' : 'styled';
    rememberMode(next);
    setMode(next);
    editorRef.current?.setMode(next);
  }, [mode, rememberMode]);

  // ---------------------------------------------------------------------------
  // Sheets
  // ---------------------------------------------------------------------------

  const [infoOpen, setInfoOpen] = useState(false);
  const [menu, setMenu] = useState<'none' | 'actions' | 'share' | 'move'>('none');
  const [shareLinkOpen, setShareLinkOpen] = useState(false);
  const [addToTasksOpen, setAddToTasksOpen] = useState(false);
  const [tagging, setTagging] = useState(false);
  const [pickerTags, setPickerTags] = useState<string[] | null>(null);
  const [templateMode, setTemplateMode] = useState<NoteTemplateSheetMode | null>(null);
  const [templateChipHeight, setTemplateChipHeight] = useState(0);
  const [conflictDismissed, setConflictDismissed] = useState(false);
  const templateFromCommandRef = useRef(false);
  const hadTemplateCommandRef = useRef(false);

  if (!snapshot.conflict && conflictDismissed) setConflictDismissed(false);

  const shareActions = useMemo(
    () =>
      shareActionsProp ??
      createNoteShareActions({
        automaticFileCache: mobileRuntime?.automaticFileCache ?? null,
        automaticCacheDir: mobileRuntime?.storage?.layout.automaticCacheDir ?? null,
      }),
    [mobileRuntime, shareActionsProp],
  );

  const { attachmentSyntax, attachmentDestination } = useNotesAttachmentPreferences(apiClient);
  const host = useMemo(
    () =>
      createMobileMarkdownEditorHost({
        apiClient: isOffline ? null : apiClient,
        noteId: snapshot.serverNoteId,
        notePath: snapshot.doc?.path ?? null,
        ...(attachmentSyntax ? { attachmentSyntax } : {}),
        automaticFileCache: mobileRuntime?.automaticFileCache ?? null,
        instanceUrl:
          coreRuntime?.authSession.state.status === 'signed_in' ? coreRuntime.authSession.state.instanceUrl : null,
        getAccessToken: coreRuntime ? async () => (await coreRuntime.authSession.getAccessToken()) ?? null : null,
      }),
    [apiClient, attachmentSyntax, coreRuntime, isOffline, mobileRuntime, snapshot.doc?.path, snapshot.serverNoteId],
  );
  // Photo library / Camera / Browse files upload next to this Note (per the synced destination).
  const noteParentId = snapshot.doc?.parent_id ?? (target.kind === 'new' ? (target.parent?.id ?? null) : null);
  const noteFolderId = snapshot.doc?.note_folder_id ?? null;
  const attachTarget = useMemo<MarkdownAttachTarget | undefined>(
    () => (snapshot.serverNoteId ? { parentId: noteParentId, noteFolderId } : undefined),
    [noteFolderId, noteParentId, snapshot.serverNoteId],
  );

  const templatesEnabled = preferences.templatesFolderId !== null;
  const shareLinksAvailable = useShareLinksAvailable(snapshot.serverNoteId ? { inTrash: false } : null);

  const handleChangeMarkdown = useCallback(
    (markdown: string, sourceRevision?: number) => {
      // `MarkdownEditorSheet` receives `revision={snapshot.source.revision + 1}` so
      // blank notes (`revision: 0`) still pass a positive revision; subtract 1 here to
      // match `snapshot.source.revision` in `note-editor-controller`.
      controller?.setContent(
        markdown,
        sourceRevision !== undefined ? sourceRevision - 1 : undefined,
      );
      const hasCommand = templatesEnabled && findTemplateCommand(markdown) !== null;
      if (hasCommand && !hadTemplateCommandRef.current) {
        templateFromCommandRef.current = true;
        setTemplateMode({ kind: 'insert' });
      }
      hadTemplateCommandRef.current = hasCommand;
    },
    [controller, templatesEnabled],
  );

  const insertTemplate = useCallback(
    async (templateId: string) => {
      if (!apiClient || !controller) throw new Error('Templates need a connection.');
      await controller.flush();
      const id = controller.getSnapshot().serverNoteId;
      if (!id) throw new Error('This note syncs first. Try again in a moment.');
      const rendered = await renderNoteTemplate(apiClient, id, templateId);
      const draft = controller.getSnapshot().draft;
      if (templateFromCommandRef.current && findTemplateCommand(draft)) {
        controller.replaceContent(replaceTemplateCommand(draft, rendered));
      } else {
        editorRef.current?.insertText(rendered);
      }
      templateFromCommandRef.current = false;
      hadTemplateCommandRef.current = false;
      setTemplateMode(null);
    },
    [apiClient, controller],
  );

  // ---------------------------------------------------------------------------
  // ⋯ menu
  // ---------------------------------------------------------------------------

  const exists = noteId !== null;
  const onServer = snapshot.serverNoteId !== null;
  const editable = snapshot.phase !== 'unavailable' && snapshot.phase !== 'error' && snapshot.phase !== 'missing';
  const shownTitle = titleText.trim() || snapshot.title || UNTITLED_NOTE_PLACEHOLDER;

  const bodyLoaded =
    snapshot.phase !== 'loading' || snapshot.source.revision > 0 || snapshot.draft.length > 0;
  const noteTags = useMemo(() => {
    if (bodyLoaded) {
      return extractNoteTagsFromMarkdown(snapshot.draft);
    }
    return listItem?.tags ?? [];
  }, [bodyLoaded, listItem?.tags, snapshot.draft]);

  /** Takes the editor's latest text (its change events are debounced), then saves it. */
  const flushEditor = useCallback(async () => {
    const markdown = await editorRef.current?.flushMarkdown().catch(() => undefined);
    if (markdown !== undefined && markdown !== controller?.getSnapshot().draft) controller?.setContent(markdown);
    await controller?.flush();
  }, [controller]);

  const flushEditorRef = useRef(flushEditor);
  useEffect(() => {
    flushEditorRef.current = flushEditor;
  });
  useEffect(() => {
    if (!onRegisterFlush) return undefined;
    onRegisterFlush(() => flushEditorRef.current());
    return () => onRegisterFlush(null);
  }, [onRegisterFlush]);

  const runShare = async (work: () => Promise<void>, fallback: string) => {
    try {
      await flushEditor();
      await work();
    } catch (error) {
      notify(error instanceof Error ? error.message : fallback, true);
    }
  };

  const handleDuplicate = async () => {
    if (!listItem || !onServer) return;
    try {
      await flushEditor();
      const created = await duplicateNote(
        { apiClient, isOffline, queueEngine, stagingStore, cacheStore, queryClient },
        listItem,
      );
      latestRef.current.onListsChanged?.();
      notify(`Duplicated “${shownTitle}”`);
      onOpenNote(created.id);
    } catch (error) {
      notify(error instanceof Error ? error.message : 'Could not duplicate this note.', true);
    }
  };

  const openTagPicker = async () => {
    const markdown = await editorRef.current?.flushMarkdown().catch(() => undefined);
    if (markdown !== undefined && markdown !== controller?.getSnapshot().draft) {
      controller?.setContent(markdown);
    }
    setPickerTags(null);
    setTagging(true);
  };

  const menuActions: ActionSheetAction[] = [
    {
      id: 'share',
      testID: 'note-actions-sheet-share',
      label: 'Share',
      icon: Share2,
      dismissOnPress: false,
      onPress: () => setMenu('share'),
    },
    {
      id: 'add-to-tasks',
      testID: 'note-actions-sheet-add-to-tasks',
      label: 'Add to Tasks',
      icon: ListPlus,
      disabled: !onServer,
      ...(onServer ? {} : { detail: 'Available once this note syncs' }),
      onPress: () => setAddToTasksOpen(true),
    },
    listItem?.pinned
      ? {
          id: 'unpin',
          testID: 'note-actions-sheet-unpin',
          label: 'Unpin',
          icon: PinOff,
          onPress: () => {
            if (listItem) onTogglePin(listItem);
          },
        }
      : {
          id: 'pin',
          testID: 'note-actions-sheet-pin',
          label: 'Pin',
          icon: Pin,
          onPress: () => {
            if (listItem) onTogglePin(listItem);
          },
        },
    {
      id: 'tag',
      testID: 'note-actions-sheet-tag',
      label: 'Tag…',
      icon: Tag,
      disabled: !editable,
      onPress: () => void openTagPicker(),
    },
    {
      id: 'move',
      testID: 'note-actions-sheet-move',
      label: 'Move',
      icon: FolderInput,
      disabled: isOffline || !onServer,
      ...(isOffline ? { detail: NEEDS_CONNECTION_LABEL } : {}),
      dismissOnPress: false,
      onPress: () => setMenu('move'),
    },
    {
      id: 'duplicate',
      testID: 'note-actions-sheet-duplicate',
      label: 'Duplicate',
      icon: Copy,
      disabled: isOffline || !onServer,
      ...(isOffline
        ? { detail: NEEDS_CONNECTION_LABEL }
        : !onServer
          ? { detail: 'Available once this note syncs' }
          : {}),
      onPress: () => void handleDuplicate(),
    },
    {
      id: 'show-in-drive',
      testID: 'note-actions-sheet-show-in-drive',
      label: 'Show in Drive',
      icon: FolderOpen,
      disabled: !onServer,
      onPress: () => {
        if (snapshot.serverNoteId) {
          const href = buildDriveFolderHref({
            folderId: snapshot.doc?.parent_id ?? null,
            selectItemId: snapshot.serverNoteId,
          });
          // Save first: leaving for Drive may close this editor (inside an overlay).
          void flushEditor()
            .catch(() => undefined)
            .finally(() => navigateToHref(href));
        }
      },
    },
    ...(templatesEnabled
      ? [
          {
            id: 'insert-template',
            testID: 'note-actions-sheet-insert-template',
            label: 'Insert template',
            icon: LayoutTemplate,
            disabled: isOffline,
            ...(isOffline ? { detail: NEEDS_CONNECTION_LABEL } : {}),
            onPress: () => {
              templateFromCommandRef.current = false;
              setTemplateMode({ kind: 'insert' });
            },
          },
        ]
      : []),
    {
      id: 'delete',
      testID: 'note-actions-sheet-delete',
      label: 'Move to Trash',
      icon: Trash2,
      tone: 'danger',
      onPress: () => {
        if (listItem) onDelete(listItem);
      },
    },
  ];

  const shareChoices: ActionSheetAction[] = [
    ...(shareLinksAvailable
      ? [
          {
            id: 'share-link',
            testID: 'note-share-sheet-share-link',
            label: 'Share Link',
            icon: Link2,
            disabled: isOffline,
            ...(isOffline ? { detail: NEEDS_CONNECTION_LABEL } : {}),
            onPress: () => setShareLinkOpen(true),
          },
        ]
      : []),
    {
      id: 'share-text',
      testID: 'note-share-sheet-share-text',
      label: 'Share as text',
      icon: MessageSquareText,
      onPress: () => {
        const markdown = () => controller?.getSnapshot().draft ?? snapshot.draft;
        void runShare(() => shareActions.shareText(shownTitle, markdown()), 'Could not share this note.');
      },
    },
    {
      id: 'share-md',
      testID: 'note-share-sheet-share-md',
      label: 'Share .md file',
      icon: FileDown,
      onPress: () => {
        const markdown = () => controller?.getSnapshot().draft ?? snapshot.draft;
        void runShare(
          () => shareActions.shareMarkdownFile(noteShareFileName(snapshot.doc?.title ?? shownTitle), markdown()),
          'Could not share the .md file.',
        );
      },
    },
  ];

  const folderTree = useMemo(() => buildNotesFolderTree(folders), [folders]);
  const moveFolderRows = useMemo(() => {
    const rows: {
      readonly folder: NoteFolder;
      readonly current: boolean;
      readonly detail?: string;
    }[] = [];
    const rootFolder = folders[0];
    if (rootFolder) {
      const current = rootFolder.id === snapshot.doc?.parent_id;
      rows.push({
        folder: rootFolder,
        current,
        ...(current ? { detail: 'Current folder' } : {}),
      });
    }
    const walk = (nodes: readonly NotesFolderTreeNode[], trail: readonly string[]) => {
      for (const node of nodes) {
        const current = node.folder.id === snapshot.doc?.parent_id;
        const parentHint = trail.length > 0 ? trail.join(' / ') : undefined;
        rows.push({
          folder: node.folder,
          current,
          detail: current ? 'Current folder' : parentHint,
        });
        walk(node.children, [...trail, node.folder.name]);
      }
    };
    walk(folderTree, []);
    return rows;
  }, [folderTree, folders, snapshot.doc?.parent_id]);

  const handleMoveToFolder = useCallback(
    (folder: NoteFolder) => {
      if (!listItem) return;
      void (async () => {
        const markdown = await editorRef.current?.flushMarkdown().catch(() => undefined);
        if (markdown !== undefined && markdown !== controller?.getSnapshot().draft) {
          controller?.setContent(markdown);
        }
        await controller?.flush().catch(() => undefined);
        await onMove(listItem, folder);
        controller?.refresh();
      })();
    },
    [controller, listItem, onMove],
  );

  // Notices from the save engine (rename link updates, conflict copies) surface as banners.
  useEffect(() => {
    if (snapshot.notice) notify(snapshot.notice);
  }, [notify, snapshot.notice]);

  // ---------------------------------------------------------------------------
  // Render
  // ---------------------------------------------------------------------------

  const isTablet = !layout.isPhone;
  const maxWidth = isTablet ? EDITOR_MAX_WIDTH[preferences.editorWidth] : undefined;
  const horizontalPadding = surfaceMetrics.contentPaddingHorizontal;
  const status = statusLabel(snapshot);
  const showEditor = controller !== null && (snapshot.phase !== 'loading' || snapshot.source.revision > 0);
  const toolbarRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  useEffect(() => {
    if (showEditor && pendingBodyFocusRef.current && editorRef.current) {
      pendingBodyFocusRef.current = false;
      editorRef.current.focus('end');
    }
  }, [showEditor]);

  const infoProps = {
    noteId,
    title: shownTitle,
    markdown: snapshot.draft,
    apiClient,
    cacheStore,
    isOffline,
    onOpenNote,
    onAddToTasks: () => setAddToTasksOpen(true),
    onJumpToHeading: (heading: NoteOutlineHeading) => editorRef.current?.revealSourceAt?.(heading.from),
  };

  const centeredContentStyle = maxWidth ? { maxWidth, width: '100%' as const, alignSelf: 'center' as const } : null;

  const editorColumn = (
    <View style={styles.column}>
      <View style={[styles.toolbar, { paddingHorizontal: horizontalPadding, paddingTop: spacing.xs }]}>
        <View style={styles.statusRow}>
          {snapshot.offline && exists ? <CloudOff size={13} color={colors.textMuted} strokeWidth={2} /> : null}
          <Text testID="note-editor-status" numberOfLines={1} style={[typography.micro, { color: colors.textMuted }]}>
            {status}
          </Text>
        </View>
        <ToolbarIconButton
          testID="note-editor-mode-toggle"
          label={mode === 'styled' ? 'Switch to Raw Markdown' : 'Switch to Styled'}
          icon={
            mode === 'styled' ? (
              <Type size={17} color={colors.textSecondary} strokeWidth={1.9} />
            ) : (
              <Code2 size={17} color={colors.accentText} strokeWidth={1.9} />
            )
          }
          onPress={toggleMode}
          selected={mode === 'raw'}
          radius={toolbarRadius}
        />
        <ToolbarIconButton
          testID="note-editor-info"
          label="Info"
          icon={<Info size={17} color={infoOpen ? colors.accentText : colors.textSecondary} strokeWidth={1.9} />}
          onPress={() => setInfoOpen((open) => !open)}
          selected={infoOpen && isTablet}
          disabled={!exists}
          radius={toolbarRadius}
        />
        <ToolbarIconButton
          testID="note-editor-menu"
          label="More actions"
          icon={<MoreHorizontal size={18} color={colors.textSecondary} strokeWidth={1.9} />}
          onPress={() => setMenu('actions')}
          disabled={!exists}
          radius={toolbarRadius}
        />
      </View>
      <HairlineDivider />

      <View style={centeredContentStyle}>
        <TextInput
          ref={titleInputRef}
          testID="note-title-input"
          value={titleText}
          onChangeText={(text) => {
            setTitleText(text);
            controller?.setTitleDraft(text);
          }}
          onFocus={() => {
            pendingBodyFocusRef.current = false;
            setTitleFocused(true);
          }}
          onBlur={() => {
            setTitleFocused(false);
            void commitTitle(titleText);
          }}
          onSubmitEditing={() => {
            titleInputRef.current?.blur();
            void commitTitle(titleText);
            if (editorRef.current) {
              editorRef.current.focus('end');
            } else {
              pendingBodyFocusRef.current = true;
            }
          }}
          autoFocus={target.kind === 'new'}
          editable={editable}
          returnKeyType="default"
          submitBehavior="blurAndSubmit"
          autoCapitalize="sentences"
          placeholder={UNTITLED_NOTE_PLACEHOLDER}
          placeholderTextColor={colors.textMuted}
          accessibilityLabel="Note title"
          selectionColor={colors.accent}
          style={[
            layout.isCompactLandscape ? typography.title : typography.display,
            styles.titleInput,
            { color: colors.textPrimary, paddingHorizontal: horizontalPadding },
          ]}
        />
        {snapshot.error ? (
          <Text
            testID="note-editor-error"
            accessibilityRole="alert"
            style={[typography.secondary, { color: colors.statusErr, paddingHorizontal: horizontalPadding }]}
          >
            {snapshot.error}
          </Text>
        ) : null}
      </View>

      {snapshot.phase === 'missing' ? (
        <View testID="note-editor-missing" style={[styles.notice, { padding: spacing.lg, gap: spacing.sm }]}>
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            This note was deleted or moved somewhere you can’t reach.
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            Your text is still here. Save it as a new note to keep it.
          </Text>
          <Pressable
            testID="note-editor-save-as-new"
            onPress={() => void controller?.saveAsNew()}
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.pill,
              {
                borderRadius: toolbarRadius,
                backgroundColor: pressed ? colors.accentHover : colors.accent,
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.accentFg }]}>Save as new note</Text>
          </Pressable>
        </View>
      ) : null}

      {snapshot.phase === 'unavailable' ? (
        <View testID="note-editor-unavailable" style={[styles.notice, { padding: spacing.lg }]}>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>{snapshot.error}</Text>
        </View>
      ) : showEditor ? (
        <MarkdownEditorSheet
          ref={editorRef}
          testID="note-markdown-editor"
          docKey={docKey}
          initialMarkdown={snapshot.source.content}
          revision={snapshot.source.revision + 1}
          title={shownTitle}
          placeholder="Start writing…"
          surface="note"
          initialMode={mode}
          readOnly={!editable}
          showHeader={false}
          framed={false}
          contentMaxWidth={maxWidth}
          applyTopSafeArea={false}
          extraBottomOffset={
            target.kind === 'new' && snapshot.phase === 'blank' && templatesEnabled && !isOffline
              ? templateChipHeight
              : 0
          }
          autoFocus={target.kind === 'note'}
          host={host}
          apiClient={apiClient}
          cacheStore={cacheStore}
          isOffline={isOffline}
          notePath={snapshot.doc?.path ?? undefined}
          {...(attachmentSyntax ? { attachmentSyntax } : {})}
          attachTarget={attachTarget}
          attachDestination={attachmentDestination}
          currentItemId={snapshot.serverNoteId ?? undefined}
          supportsNoteWikilinks
          hostSlot={hostSlot}
          onChangeMarkdown={handleChangeMarkdown}
          onModeChange={(next) => {
            rememberMode(next);
            setMode(next);
          }}
          onOpenNote={(id) => onOpenNote(id)}
          onFilterTag={onFilterTag}
          style={styles.editor}
        />
      ) : (
        <View testID="note-editor-loading" style={[styles.notice, { padding: spacing.lg }]}>
          <Text style={[typography.secondary, { color: colors.textMuted }]}>Loading…</Text>
        </View>
      )}

      {target.kind === 'new' && snapshot.phase === 'blank' && templatesEnabled && !isOffline ? (
        <View
          onLayout={(event) => {
            const next = Math.round(event.nativeEvent.layout.height);
            setTemplateChipHeight((prev) => (prev === next ? prev : next));
          }}
        >
          <Pressable
            testID="note-editor-new-from-template"
            onPress={() =>
              setTemplateMode({
                kind: 'create',
                parentId: target.parent?.id ?? null,
              })
            }
            accessibilityRole="button"
            style={({ pressed }) => [
              styles.templateChip,
              {
                margin: horizontalPadding,
                borderRadius: radii.pill,
                borderColor: colors.borderStrong,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
              },
            ]}
          >
            <LayoutTemplate size={15} color={colors.textSecondary} strokeWidth={1.9} />
            <Text style={[typography.caption, { color: colors.textPrimary }]}>New from template</Text>
          </Pressable>
        </View>
      ) : null}
    </View>
  );

  return (
    <View testID="note-editor-pane" style={styles.container}>
      <View style={styles.row}>
        {/* A column slot, so the width cap centers horizontally and the editor keeps full height. */}
        <View style={styles.editorSlot}>{editorColumn}</View>
        {isTablet && infoOpen && exists ? (
          <NoteInfoSidePanel {...infoProps} onClose={() => setInfoOpen(false)} />
        ) : null}
      </View>

      {!isTablet ? (
        <NoteInfoSheet visible={infoOpen && exists} onDismiss={() => setInfoOpen(false)} {...infoProps} />
      ) : null}

      <ActionSheet
        visible={menu === 'actions'}
        title={shownTitle}
        actions={menuActions}
        onDismiss={() => setMenu('none')}
        testID="note-actions-sheet"
      />
      <ActionSheet
        visible={menu === 'share'}
        title="Share"
        subtitle={shownTitle}
        actions={shareChoices}
        onDismiss={() => setMenu('none')}
        testID="note-share-sheet"
      />
      <NoteMoveFolderSheet
        visible={menu === 'move'}
        subtitle={shownTitle}
        rows={moveFolderRows}
        onSelectFolder={handleMoveToFolder}
        onDismiss={() => setMenu('none')}
      />
      <TagPicker
        testID="note-editor-tag-picker"
        visible={tagging}
        title={`Tag “${shownTitle}”`}
        selectedTags={pickerTags ?? noteTags}
        apiClient={apiClient}
        suggestions={tagSuggestions}
        isOffline={isOffline}
        onChange={(next) => setPickerTags(next)}
        onToggleTag={(tag, selected) => {
          if (!controller) return;
          const currentDraft = controller.getSnapshot().draft;
          const existing = extractNoteTagsFromMarkdown(currentDraft);
          const next = applyInlineNoteTags(
            currentDraft,
            selected ? [tag] : [],
            selected ? [] : [tag],
            existing,
          );
          if (next !== currentDraft) {
            controller.replaceContent(next);
          }
        }}
        onClose={() => {
          setTagging(false);
          setPickerTags(null);
        }}
      />
      <ShareLinkSheet
        visible={shareLinkOpen && onServer}
        target={
          snapshot.serverNoteId
            ? {
                id: snapshot.serverNoteId,
                name: snapshot.doc?.name ?? `${shownTitle}.md`,
              }
            : null
        }
        apiClient={apiClient}
        onDismiss={() => setShareLinkOpen(false)}
        testID="note-share-link-sheet"
      />
      <AddToTasksSheet
        visible={addToTasksOpen && onServer}
        target={snapshot.serverNoteId ? { kind: 'note', id: snapshot.serverNoteId, title: shownTitle } : null}
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        onNotice={(notice) => notify(notice.message, notice.tone === 'error')}
        onClose={() => setAddToTasksOpen(false)}
        testID="note-add-to-tasks"
      />
      {templateMode ? (
        <NoteTemplateSheet
          visible
          mode={templateMode}
          folderId={preferences.templatesFolderId}
          apiClient={apiClient}
          isOffline={isOffline}
          onPickTemplate={insertTemplate}
          onCreated={(note) => {
            setTemplateMode(null);
            latestRef.current.onListsChanged?.();
            onOpenNote(note.id);
          }}
          onDismiss={() => {
            templateFromCommandRef.current = false;
            setTemplateMode(null);
          }}
        />
      ) : null}
      <NoteConflictSheet
        visible={snapshot.conflict !== null && !conflictDismissed}
        latest={snapshot.conflict?.latest ?? null}
        draft={snapshot.conflict?.draft ?? ''}
        kind="note"
        busy={snapshot.working}
        error={snapshot.conflict ? snapshot.error : null}
        onReloadLatest={() => void controller?.reloadLatest()}
        onSaveCopy={() => void controller?.saveConflictCopy()}
        onOverwrite={() => void controller?.overwrite()}
        onCopyUnsaved={() =>
          void shareActions
            .copyText(snapshot.conflict?.draft ?? snapshot.draft)
            .then(() => notify('Copied your unsaved text'))
            .catch(() => notify('Could not copy.', true))
        }
        onDismiss={() => setConflictDismissed(true)}
      />
      {snapshot.conflict && conflictDismissed ? (
        <Pressable
          testID="note-editor-conflict-reopen"
          onPress={() => setConflictDismissed(false)}
          accessibilityRole="button"
          style={[styles.conflictBar, { backgroundColor: colors.statusWarn, padding: spacing.sm }]}
        >
          <Text style={[typography.caption, { color: colors.bgCanvas }]}>
            This note changed on another device · Compare versions
          </Text>
        </Pressable>
      ) : null}
    </View>
  );
}

function NoteMoveFolderSheet({
  visible,
  subtitle,
  rows,
  onSelectFolder,
  onDismiss,
}: {
  readonly visible: boolean;
  readonly subtitle: string;
  readonly rows: readonly {
    readonly folder: NoteFolder;
    readonly current: boolean;
    readonly detail?: string;
  }[];
  readonly onSelectFolder: (folder: NoteFolder) => void;
  readonly onDismiss: () => void;
}) {
  const actions: ActionSheetAction[] = rows.map((row) => ({
    id: row.folder.id,
    testID: `note-move-sheet-${row.folder.id}`,
    label: row.folder.name,
    icon: Folder,
    disabled: row.current,
    ...(row.detail ? { detail: row.detail } : {}),
    onPress: () => onSelectFolder(row.folder),
  }));
  return (
    <ActionSheet
      visible={visible}
      title="Move to folder"
      subtitle={subtitle}
      actions={actions}
      onDismiss={onDismiss}
      testID="note-move-sheet"
    />
  );
}

function ToolbarIconButton({
  testID,
  label,
  icon,
  onPress,
  selected = false,
  disabled = false,
  radius,
}: {
  readonly testID: string;
  readonly label: string;
  readonly icon: React.ReactNode;
  readonly onPress: () => void;
  readonly selected?: boolean;
  readonly disabled?: boolean;
  readonly radius: number;
}) {
  const { theme } = useTheme();
  const { colors } = theme;
  return (
    <Pressable
      testID={testID}
      onPress={onPress}
      disabled={disabled}
      hitSlop={6}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ selected, disabled }}
      style={({ pressed }) => [
        styles.iconButton,
        {
          borderRadius: radius,
          backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
          opacity: disabled ? 0.45 : 1,
        },
      ]}
    >
      {icon}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  container: {
    flex: 1,
    minHeight: 0,
  },
  row: {
    flex: 1,
    flexDirection: 'row',
    minHeight: 0,
  },
  editorSlot: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  column: {
    flex: 1,
    minWidth: 0,
    minHeight: 0,
  },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    minHeight: 36,
  },
  statusRow: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconButton: {
    minWidth: 36,
    minHeight: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  titleInput: {
    paddingTop: 12,
    paddingBottom: 6,
  },
  editor: {
    flex: 1,
    minHeight: 0,
  },
  notice: {
    alignItems: 'flex-start',
  },
  pill: {
    paddingHorizontal: 14,
    minHeight: 40,
    justifyContent: 'center',
  },
  templateChip: {
    flexDirection: 'row',
    alignItems: 'center',
    alignSelf: 'flex-start',
    gap: 6,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 6,
  },
  conflictBar: {
    alignItems: 'center',
  },
});

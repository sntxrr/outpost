import type { OutpostApiClient } from '@outpost/api-client';
import {
  Copy,
  FileDown,
  Folder,
  FolderInput,
  FolderOpen,
  Link2,
  ListPlus,
  MessageSquareText,
  Pencil,
  Pin,
  PinOff,
  Share2,
  Tag,
  Trash2,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, StyleSheet, Text, TextInput, View } from 'react-native';

import { useOptionalMobileRuntime } from '@/core';
import { buildDriveFolderHref, type DriveFolderHref } from '@/navigation';
import { isLocalNoteId } from '@/queue';
import { ShareLinkSheet, useShareLinksAvailable } from '@/shares';
import type { CacheStore } from '@/storage';
import {
  ActionSheet,
  BulkActionBar,
  SwipeDismissSheet,
  type ActionSheetAction,
  type BulkActionItem,
} from '@/surfaces';
import { TagPicker, type SharedTag } from '@/tags';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import { AddToTasksSheet } from '../tasks/AddToTasksSheet';
import { navigateToDriveFolderHref } from './NoteEditorPane';
import { createNoteShareActions, noteShareFileName, type NoteShareActions } from './note-share';
import { fetchNoteMarkdownForShare } from './notes-mutations';
import {
  NEEDS_CONNECTION_LABEL,
  buildNotesFolderTree,
  type NoteFolder,
  type NoteListItem,
  type NotesFolderTreeNode,
} from './notes-queries';

export interface NotesBulkBarProps {
  readonly selectedNotes: readonly NoteListItem[];
  /** Total selectable notes in the active list (controls `Select all` visibility). */
  readonly totalCount?: number;
  /** `folders[0]` is the Workspace Notes folder. */
  readonly folders: readonly NoteFolder[];
  readonly isOffline: boolean;
  readonly busy?: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly shareActions?: NoteShareActions;
  readonly navigateToHref?: (href: DriveFolderHref) => void;
  readonly onSelectAll?: () => void;
  readonly onPin: (pinned: boolean) => void | Promise<unknown>;
  readonly onMove: (folder: NoteFolder) => void | Promise<unknown>;
  /** Resolves `false` when the tag edit did not apply, so the picker un-does the tap. */
  readonly onTag: (add: readonly string[], remove: readonly string[]) => void | Promise<boolean | void>;
  readonly onDelete: () => void | Promise<unknown>;
  readonly onRename?: (note: NoteListItem, title: string) => void | Promise<unknown>;
  readonly onDuplicate?: (note: NoteListItem) => void | Promise<unknown>;
  readonly onNotify?: (message: string, isError?: boolean) => void;
  readonly onClear: () => void;
}

function commonTags(notes: readonly NoteListItem[]): string[] {
  if (notes.length === 0) {
    return [];
  }
  const shared = new Set(notes[0]!.tags.map((tag) => tag.toLowerCase()));
  for (const note of notes.slice(1)) {
    const own = new Set(note.tags.map((tag) => tag.toLowerCase()));
    for (const tag of [...shared]) {
      if (!own.has(tag)) {
        shared.delete(tag);
      }
    }
  }
  return [...shared].sort();
}

type ActiveSubSheet = 'move' | 'share' | null;

/**
 * Multi-select action bar for Notes built on shared `BulkActionBar` (ADR-0038):
 * - Bottom-docked on phones respecting `BottomChromeInsetProvider` (no double inset above `BottomTabBar`).
 * - Exposes `Select all`.
 * - `single` (1 note): full `⋯` parity — `Pin`, `Move`, `Share` (Link / text / `.md`),
 *   `Add to Tasks`, `Tag…`, `Show in Drive`, `Rename`, `Duplicate`, `Delete`.
 * - `batch` (2+ notes): `Pin`, `Move`, `Tag…`, `Delete`.
 */
export function NotesBulkBar({
  selectedNotes,
  totalCount,
  folders,
  isOffline,
  busy = false,
  apiClient = null,
  cacheStore = null,
  tagSuggestions,
  shareActions: shareActionsProp,
  navigateToHref = navigateToDriveFolderHref,
  onSelectAll,
  onPin,
  onMove,
  onTag,
  onDelete,
  onRename,
  onDuplicate,
  onNotify,
  onClear,
}: NotesBulkBarProps) {
  const mobileRuntime = useOptionalMobileRuntime();
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [activeSheet, setActiveSheet] = useState<ActiveSubSheet>(null);
  const [tagging, setTagging] = useState(false);
  const [pickerTags, setPickerTags] = useState<string[] | null>(null);
  const [shareLinkOpen, setShareLinkOpen] = useState(false);
  const [addToTasksOpen, setAddToTasksOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState<NoteListItem | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);
  const tagChain = useRef<Promise<void>>(Promise.resolve());

  const count = selectedNotes.length;
  const singleNote = count === 1 ? selectedNotes[0]! : null;
  const singleOnServer = singleNote !== null && !isLocalNoteId(singleNote.id);
  const singleTitle = singleNote ? singleNote.title.trim() || 'Untitled Note' : '';
  const allPinned = count > 0 && selectedNotes.every((note) => note.pinned);
  const hasLocalOnly = selectedNotes.some((note) => isLocalNoteId(note.id));
  const tree = useMemo(() => buildNotesFolderTree(folders), [folders]);
  const shared = useMemo(() => commonTags(selectedNotes), [selectedNotes]);
  const shareLinksAvailable = useShareLinksAvailable(singleOnServer ? { inTrash: false } : null);

  const shareActions = useMemo(
    () =>
      shareActionsProp ??
      createNoteShareActions({
        automaticFileCache: mobileRuntime?.automaticFileCache ?? null,
        automaticCacheDir: mobileRuntime?.storage?.layout.automaticCacheDir ?? null,
      }),
    [mobileRuntime, shareActionsProp],
  );

  const runSingleShare = useCallback(
    async (kind: 'text' | 'md') => {
      if (!singleNote) return;
      try {
        const markdown = await fetchNoteMarkdownForShare(
          { apiClient, isOffline, cacheStore },
          singleNote,
        );
        if (kind === 'text') {
          await shareActions.shareText(singleTitle, markdown);
        } else {
          await shareActions.shareMarkdownFile(noteShareFileName(singleTitle), markdown);
        }
      } catch (error) {
        onNotify?.(
          error instanceof Error && error.message.trim()
            ? error.message.trim()
            : kind === 'md'
              ? 'Could not share the .md file.'
              : 'Could not share this note.',
          true,
        );
      }
    },
    [apiClient, cacheStore, isOffline, onNotify, shareActions, singleNote, singleTitle],
  );

  const actions = useMemo<readonly BulkActionItem[]>(() => {
    const moveDisabled = isOffline || hasLocalOnly;
    return [
      {
        id: 'pin',
        testID: 'notes-bulk-pin',
        scope: 'both',
        placement: 'primary',
        label: allPinned ? 'Unpin' : 'Pin',
        accessibilityLabel: allPinned ? 'Unpin selected notes' : 'Pin selected notes',
        icon: allPinned ? PinOff : Pin,
        onPress: () => onPin(!allPinned),
      },
      {
        id: 'move',
        testID: 'notes-bulk-move',
        scope: 'both',
        placement: 'primary',
        label: 'Move',
        accessibilityLabel: isOffline
          ? `Move, ${NEEDS_CONNECTION_LABEL}`
          : hasLocalOnly
            ? 'Move, Available once this note syncs'
            : 'Move selected notes',
        detail: isOffline
          ? NEEDS_CONNECTION_LABEL
          : hasLocalOnly
            ? 'Available once this note syncs'
            : undefined,
        icon: FolderInput,
        disabled: moveDisabled,
        onPress: () => setActiveSheet('move'),
      },
      {
        id: 'delete',
        testID: 'notes-bulk-delete',
        scope: 'both',
        placement: 'primary',
        label: 'Move to Trash',
        accessibilityLabel: `Move ${count} ${count === 1 ? 'note' : 'notes'} to Trash`,
        icon: Trash2,
        tone: 'danger',
        onPress: () => onDelete(),
      },
      {
        id: 'share',
        testID: 'notes-bulk-action-share',
        scope: 'single',
        placement: 'overflow',
        label: 'Share',
        icon: Share2,
        onPress: () => setActiveSheet('share'),
      },
      {
        id: 'add-to-tasks',
        testID: 'notes-bulk-action-add-to-tasks',
        scope: 'single',
        placement: 'overflow',
        label: 'Add to Tasks',
        icon: ListPlus,
        disabled: !singleOnServer,
        detail: singleOnServer ? undefined : 'Available once this note syncs',
        onPress: () => setAddToTasksOpen(true),
      },
      {
        id: 'tag',
        testID: 'notes-bulk-action-tag',
        scope: 'both',
        placement: 'overflow',
        label: 'Tag…',
        accessibilityLabel: 'Tag selected notes',
        icon: Tag,
        onPress: () => {
          setPickerTags(null);
          setTagging(true);
        },
      },
      {
        id: 'show-in-drive',
        testID: 'notes-bulk-action-show-in-drive',
        scope: 'single',
        placement: 'overflow',
        label: 'Show in Drive',
        icon: FolderOpen,
        disabled: !singleOnServer,
        detail: singleOnServer ? undefined : 'Available once this note syncs',
        onPress: () => {
          if (!singleNote || !singleOnServer) return;
          onClear();
          navigateToHref(
            buildDriveFolderHref({
              folderId: singleNote.parentId,
              selectItemId: singleNote.id,
            }),
          );
        },
      },
      {
        id: 'rename',
        testID: 'notes-bulk-action-rename',
        scope: 'single',
        placement: 'overflow',
        label: 'Rename',
        icon: Pencil,
        visible: typeof onRename === 'function',
        onPress: () => {
          if (!singleNote) return;
          setRenameError(null);
          setRenameDraft(singleNote.title);
          setRenameTarget(singleNote);
        },
      },
      {
        id: 'duplicate',
        testID: 'notes-bulk-action-duplicate',
        scope: 'single',
        placement: 'overflow',
        label: 'Duplicate',
        icon: Copy,
        visible: typeof onDuplicate === 'function',
        disabled: isOffline || !singleOnServer,
        detail: isOffline
          ? NEEDS_CONNECTION_LABEL
          : !singleOnServer
            ? 'Available once this note syncs'
            : undefined,
        onPress: () => {
          if (!singleNote) return;
          void onDuplicate?.(singleNote);
        },
      },
    ];
  }, [
    allPinned,
    count,
    hasLocalOnly,
    isOffline,
    navigateToHref,
    onClear,
    onDelete,
    onDuplicate,
    onPin,
    onRename,
    singleNote,
    singleOnServer,
  ]);

  const moveActions = useMemo<readonly ActionSheetAction[]>(() => {
    const rows: ActionSheetAction[] = [];
    const walk = (nodes: readonly NotesFolderTreeNode[], trail: readonly string[]) => {
      for (const node of nodes) {
        const parentHint = trail.length > 0 ? trail.join(' / ') : undefined;
        rows.push({
          id: node.folder.id,
          testID: `notes-bulk-move-folder-${node.folder.id}`,
          label: node.folder.name,
          accessibilityLabel: `Move to ${node.folder.name}`,
          icon: Folder,
          detail: parentHint,
          onPress: () => {
            void onMove(node.folder);
          },
        });
        walk(node.children, [...trail, node.folder.name]);
      }
    };
    const root = folders[0];
    if (root) {
      rows.push({
        id: root.id,
        testID: `notes-bulk-move-folder-${root.id}`,
        label: root.name,
        accessibilityLabel: `Move to ${root.name}`,
        icon: Folder,
        onPress: () => {
          void onMove(root);
        },
      });
    }
    walk(tree, []);
    return rows;
  }, [folders, onMove, tree]);

  const shareChoices = useMemo<readonly ActionSheetAction[]>(
    () => [
      ...(shareLinksAvailable
        ? [
            {
              id: 'share-link',
              testID: 'notes-bulk-share-link',
              label: 'Share Link',
              icon: Link2,
              disabled: isOffline,
              detail: isOffline ? NEEDS_CONNECTION_LABEL : undefined,
              onPress: () => setShareLinkOpen(true),
            },
          ]
        : []),
      {
        id: 'share-text',
        testID: 'notes-bulk-share-text',
        label: 'Share as text',
        icon: MessageSquareText,
        onPress: () => void runSingleShare('text'),
      },
      {
        id: 'share-md',
        testID: 'notes-bulk-share-md',
        label: 'Share .md file',
        icon: FileDown,
        onPress: () => void runSingleShare('md'),
      },
    ],
    [isOffline, runSingleShare, shareLinksAvailable],
  );

  const submitRename = async () => {
    if (!renameTarget || !onRename || renameBusy) return;
    const trimmed = renameDraft.trim();
    if (!trimmed) {
      setRenameError('Enter a note title.');
      return;
    }
    setRenameBusy(true);
    setRenameError(null);
    try {
      await onRename(renameTarget, trimmed);
      setRenameTarget(null);
    } catch (error) {
      setRenameError(
        error instanceof Error && error.message.trim()
          ? error.message.trim()
          : 'Could not rename the note.',
      );
    } finally {
      setRenameBusy(false);
    }
  };

  if (count === 0) {
    return null;
  }

  const inputRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  return (
    <>
      <BulkActionBar
        testID="notes-bulk-bar"
        selectedCount={count}
        totalCount={totalCount}
        actions={actions}
        maxPrimaryActions={3}
        busy={busy}
        itemLabel={{ singular: 'note', plural: 'notes' }}
        subtitle={isOffline ? `Move: ${NEEDS_CONNECTION_LABEL}` : undefined}
        onSelectAll={onSelectAll}
        onClear={onClear}
        overflowTitle={singleNote ? singleTitle : 'More actions'}
        overflowAccessibilityLabel="More actions"
      />

      <ActionSheet
        visible={activeSheet === 'move'}
        title="Move to folder"
        subtitle={singleNote ? singleTitle : `${count} notes`}
        actions={moveActions}
        onDismiss={() => setActiveSheet(null)}
        testID="notes-bulk-move-sheet"
      />

      <ActionSheet
        visible={activeSheet === 'share' && singleNote !== null}
        title="Share"
        subtitle={singleTitle}
        actions={shareChoices}
        onDismiss={() => setActiveSheet(null)}
        testID="notes-bulk-share-sheet"
      />

      <ShareLinkSheet
        visible={shareLinkOpen && singleNote !== null && singleOnServer}
        target={
          singleNote && singleOnServer
            ? { id: singleNote.id, name: singleNote.name || `${singleTitle}.md` }
            : null
        }
        apiClient={apiClient}
        onDismiss={() => setShareLinkOpen(false)}
        testID="notes-bulk-share-link-sheet"
      />

      <AddToTasksSheet
        visible={addToTasksOpen && singleNote !== null && singleOnServer}
        target={
          singleNote && singleOnServer
            ? { kind: 'note', id: singleNote.id, title: singleTitle }
            : null
        }
        apiClient={apiClient}
        cacheStore={cacheStore}
        isOffline={isOffline}
        onNotice={(notice) => onNotify?.(notice.message, notice.tone === 'error')}
        onClose={() => setAddToTasksOpen(false)}
        testID="notes-bulk-add-to-tasks"
      />

      <SwipeDismissSheet
        visible={renameTarget !== null}
        onDismiss={() => {
          if (!renameBusy) {
            setRenameTarget(null);
            setRenameError(null);
          }
        }}
        confirmDismiss={() => !renameBusy}
        swipeEnabled={!renameBusy}
        dismissOnBackdropPress={!renameBusy}
        tabletMaxWidth={400}
        backdropAccessibilityLabel="Close rename note"
        testID="notes-bulk-rename-sheet"
      >
        <View style={[styles.renameBody, { paddingHorizontal: spacing.lg, paddingBottom: spacing.md, gap: spacing.sm }]}>
          <Text accessibilityRole="header" style={[typography.heading, { color: colors.textPrimary }]}>
            Rename note
          </Text>
          <TextInput
            testID="notes-bulk-rename-input"
            autoFocus
            value={renameDraft}
            onChangeText={(text) => {
              setRenameDraft(text);
              if (renameError) setRenameError(null);
            }}
            onSubmitEditing={() => void submitRename()}
            placeholder="Note title"
            placeholderTextColor={colors.textMuted}
            returnKeyType="done"
            editable={!renameBusy}
            accessibilityLabel="Note title"
            style={[
              typography.body,
              styles.renameInput,
              {
                color: colors.textPrimary,
                borderColor: renameError ? colors.statusErr : colors.borderStrong,
                borderRadius: inputRadius,
                backgroundColor: colors.bgSubtle,
              },
            ]}
          />
          {renameError ? (
            <Text testID="notes-bulk-rename-error" accessibilityRole="alert" style={[typography.caption, { color: colors.statusErr }]}>
              {renameError}
            </Text>
          ) : null}
          <View style={[styles.renameActions, { gap: spacing.sm }]}>
            <Pressable
              testID="notes-bulk-rename-cancel"
              disabled={renameBusy}
              onPress={() => setRenameTarget(null)}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              style={({ pressed }) => [
                styles.renameButton,
                {
                  borderRadius: inputRadius,
                  borderWidth: 1,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: renameBusy ? 0.5 : 1,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Cancel</Text>
            </Pressable>
            <Pressable
              testID="notes-bulk-rename-save"
              disabled={renameBusy}
              onPress={() => void submitRename()}
              accessibilityRole="button"
              accessibilityLabel="Rename"
              style={({ pressed }) => [
                styles.renameButton,
                {
                  borderRadius: inputRadius,
                  backgroundColor: colors.accent,
                  opacity: renameBusy ? 0.55 : pressed ? 0.85 : 1,
                },
              ]}
            >
              {renameBusy ? <ActivityIndicator size="small" color={colors.accentFg} /> : null}
              <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>Rename</Text>
            </Pressable>
          </View>
        </View>
      </SwipeDismissSheet>

      <TagPicker
        testID="notes-bulk-tag-picker"
        visible={tagging}
        title={`Tag ${count} ${count === 1 ? 'note' : 'notes'}`}
        selectedTags={pickerTags ?? shared}
        apiClient={apiClient}
        suggestions={tagSuggestions}
        isOffline={isOffline}
        onChange={(next) => setPickerTags(next)}
        onToggleTag={(tag, selected) => {
          // One tag edit at a time: each reads the note after the last one saved,
          // so quick taps never race on the same version.
          tagChain.current = tagChain.current.then(async () => {
            const applied = await onTag(selected ? [tag] : [], selected ? [] : [tag]);
            if (applied === false) {
              const same = (t: string) => t.toLowerCase() === tag.toLowerCase();
              setPickerTags((prev) => {
                const base = prev ?? shared;
                return selected ? base.filter((t) => !same(t)) : base.some(same) ? base : [...base, tag];
              });
            }
          });
        }}
        onClose={() => {
          setTagging(false);
          setPickerTags(null);
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  renameBody: {
    width: '100%',
    paddingTop: 4,
  },
  renameInput: {
    minHeight: designChromeMetrics.touchTargetMin,
    borderWidth: 1,
    paddingHorizontal: 12,
  },
  renameActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    alignItems: 'center',
    marginTop: 4,
  },
  renameButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
  },
});

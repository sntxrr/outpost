import {
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  FolderPlus,
  Hash,
  Notebook,
  NotebookPen,
  Pencil,
  Pin,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput, View } from 'react-native';

import { HairlineDivider } from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  ALL_NOTES_SCOPE,
  NEEDS_CONNECTION_LABEL,
  PINNED_NOTES_SCOPE,
  RECENT_NOTES_SCOPE,
  RECENTLY_DELETED_SCOPE,
  SCRATCHPAD_SCOPE,
  buildNotesFolderTree,
  type NoteCounts,
  type NoteFolder,
  type NotesFolderTreeNode,
  type NotesTagCount,
} from './notes-queries';

export interface NotesDrawerContentProps {
  /** `folders[0]` is the Workspace Notes folder; the rest are listed inside it. */
  readonly folders: readonly NoteFolder[];
  readonly counts: NoteCounts;
  readonly activeScopeId: string;
  readonly tags: readonly NotesTagCount[];
  readonly activeTags: readonly string[];
  /** Folder management and Recently deleted need a connection. */
  readonly isOffline?: boolean;
  readonly onSelectScope: (scopeId: string) => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags?: () => void;
  readonly onCreateFolder?: (name: string, parent: NoteFolder) => void | Promise<unknown>;
  readonly onRenameFolder?: (folder: NoteFolder, name: string) => void | Promise<unknown>;
  readonly onDeleteFolder?: (folder: NoteFolder) => void | Promise<unknown>;
  readonly testID?: string;
}

type FolderEdit =
  | { readonly kind: 'create'; readonly parent: NoteFolder }
  | { readonly kind: 'rename'; readonly folder: NoteFolder }
  | { readonly kind: 'actions'; readonly folder: NoteFolder };

/**
 * Notes App Drawer (opened from the header title caret), matching web's folders pane:
 * All notes, Pinned (live count badge), Scratchpad, the folders inside the Notes
 * folder with note counts, New folder, `#tag`s (multi-select, OR), and Recently
 * deleted. Long-press a folder to rename or delete it.
 */
export function NotesDrawerContent({
  folders,
  counts,
  activeScopeId,
  tags,
  activeTags,
  isOffline = false,
  onSelectScope,
  onToggleTag,
  onClearTags,
  onCreateFolder,
  onRenameFolder,
  onDeleteFolder,
  testID = 'notes-drawer-content',
}: NotesDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [collapsed, setCollapsed] = useState<Readonly<Record<string, boolean>>>({});
  const [tagsExpanded, setTagsExpanded] = useState(true);
  const [edit, setEdit] = useState<FolderEdit | null>(null);
  const [draftName, setDraftName] = useState('');

  const tree = useMemo(() => buildNotesFolderTree(folders), [folders]);
  const notesFolder = folders[0] ?? null;

  const beginEdit = (next: FolderEdit) => {
    setEdit(next);
    setDraftName(next.kind === 'rename' ? next.folder.name : '');
  };

  const submitEdit = () => {
    const name = draftName.trim();
    if (!edit || !name) {
      setEdit(null);
      return;
    }
    if (edit.kind === 'create') {
      void onCreateFolder?.(name, edit.parent);
    } else if (edit.kind === 'rename' && name !== edit.folder.name) {
      void onRenameFolder?.(edit.folder, name);
    }
    setEdit(null);
  };

  const renderRow = ({
    id,
    label,
    count,
    badge = false,
    icon: Icon,
    rowTestID,
    depth = 0,
    chevron,
    onLongPress,
  }: {
    readonly id: string;
    readonly label: string;
    readonly count?: number;
    /** Shows the count as an accent badge (Pinned) rather than a muted number. */
    readonly badge?: boolean;
    readonly icon: React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
    readonly rowTestID: string;
    readonly depth?: number;
    readonly chevron?: { readonly expanded: boolean; readonly onPress: () => void };
    readonly onLongPress?: () => void;
  }) => {
    const selected = activeScopeId === id;
    return (
      <View key={id} style={[styles.rowWrap, { paddingLeft: depth * 16 }]}>
        {chevron ? (
          <Pressable
            onPress={chevron.onPress}
            accessibilityRole="button"
            accessibilityLabel={chevron.expanded ? `Collapse ${label}` : `Expand ${label}`}
            style={styles.chevron}
          >
            {chevron.expanded ? (
              <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
            ) : (
              <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
            )}
          </Pressable>
        ) : depth > 0 ? (
          <View style={styles.chevron} />
        ) : null}
        <Pressable
          testID={rowTestID}
          onPress={() => onSelectScope(id)}
          onLongPress={onLongPress}
          accessibilityRole="button"
          accessibilityLabel={count !== undefined && count > 0 ? `${label}, ${count}` : label}
          accessibilityState={{ selected }}
          style={({ pressed }) => [
            styles.navRow,
            {
              borderRadius: radii.sm,
              backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <Icon size={16} color={selected ? colors.accentText : colors.textSecondary} strokeWidth={1.85} />
          <Text
            numberOfLines={1}
            style={[
              selected ? typography.bodySemibold : typography.bodyMedium,
              styles.navLabel,
              { color: selected ? colors.accentText : colors.textPrimary },
            ]}
          >
            {label}
          </Text>
          {count !== undefined && count > 0 ? (
            badge ? (
              <View
                testID={`${rowTestID}-badge`}
                style={[styles.badge, { backgroundColor: colors.accent, borderRadius: radii.pill }]}
              >
                <Text style={[typography.micro, styles.tabular, { color: colors.accentFg }]}>
                  {count > 999 ? '999+' : count}
                </Text>
              </View>
            ) : (
              <Text
                testID={`${rowTestID}-count`}
                style={[
                  typography.monoSmall,
                  styles.tabular,
                  { color: selected ? colors.accentText : colors.textMuted },
                ]}
              >
                {count}
              </Text>
            )
          ) : null}
        </Pressable>
      </View>
    );
  };

  const renderNameField = (fieldTestID: string, depth: number, placeholder: string) => (
    <View style={[styles.editRow, { paddingLeft: depth * 16 + 24 }]}>
      <TextInput
        testID={fieldTestID}
        autoFocus
        value={draftName}
        onChangeText={setDraftName}
        onSubmitEditing={submitEdit}
        onBlur={() => setEdit(null)}
        placeholder={placeholder}
        placeholderTextColor={colors.textMuted}
        returnKeyType="done"
        accessibilityLabel={placeholder}
        style={[
          typography.bodyMedium,
          styles.nameInput,
          {
            color: colors.textPrimary,
            borderColor: colors.selectionBorder,
            borderRadius: radii.sm,
            backgroundColor: colors.bgElevated,
          },
        ]}
      />
    </View>
  );

  const renderOfflineHint = (hintTestID: string, depth = 0) => (
    <Text
      testID={hintTestID}
      style={[typography.caption, styles.hint, { color: colors.textMuted, paddingLeft: depth * 16 + 34 }]}
    >
      {NEEDS_CONNECTION_LABEL}
    </Text>
  );

  const renderFolderActions = (folder: NoteFolder, depth: number) => {
    if (isOffline) {
      return renderOfflineHint(`notes-folder-actions-offline-${folder.id}`, depth);
    }
    return (
      <View style={[styles.folderActions, { paddingLeft: depth * 16 + 34 }]}>
        <Pressable
          testID={`notes-folder-rename-${folder.id}`}
          onPress={() => beginEdit({ kind: 'rename', folder })}
          accessibilityRole="button"
          accessibilityLabel={`Rename ${folder.name}`}
          style={({ pressed }) => [
            styles.actionChip,
            { borderRadius: radii.sm, borderColor: colors.borderHairline, backgroundColor: pressed ? colors.bgHover : colors.bgSubtle },
          ]}
        >
          <Pencil size={13} color={colors.textSecondary} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textPrimary }]}>Rename</Text>
        </Pressable>
        <Pressable
          testID={`notes-folder-delete-${folder.id}`}
          onPress={() => {
            setEdit(null);
            void onDeleteFolder?.(folder);
          }}
          accessibilityRole="button"
          accessibilityLabel={`Delete ${folder.name}`}
          style={({ pressed }) => [
            styles.actionChip,
            { borderRadius: radii.sm, borderColor: colors.borderHairline, backgroundColor: pressed ? colors.bgHover : colors.bgSubtle },
          ]}
        >
          <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.statusErr }]}>Delete</Text>
        </Pressable>
      </View>
    );
  };

  const renderFolders = (nodes: readonly NotesFolderTreeNode[]): React.ReactNode =>
    nodes.map((node) => {
      const { folder } = node;
      const hasChildren = node.children.length > 0;
      const expanded = !collapsed[folder.id];
      const selected = activeScopeId === folder.id;
      const editingThis =
        edit && edit.kind !== 'create' && edit.folder.id === folder.id ? edit : null;
      return (
        <React.Fragment key={folder.id}>
          {editingThis?.kind === 'rename'
            ? renderNameField(`notes-folder-rename-input-${folder.id}`, node.depth, 'Folder name')
            : renderRow({
                id: folder.id,
                label: folder.name,
                count: counts.byFolder[folder.id] ?? 0,
                icon: selected || (hasChildren && expanded) ? FolderOpen : Folder,
                rowTestID: `notes-folder-${folder.id}`,
                depth: node.depth,
                chevron: hasChildren
                  ? {
                      expanded,
                      onPress: () =>
                        setCollapsed((prev) => ({ ...prev, [folder.id]: !prev[folder.id] })),
                    }
                  : undefined,
                onLongPress:
                  onRenameFolder || onDeleteFolder
                    ? () =>
                        setEdit((prev) =>
                          prev?.kind === 'actions' && prev.folder.id === folder.id
                            ? null
                            : { kind: 'actions', folder },
                        )
                    : undefined,
              })}
          {editingThis?.kind === 'actions' ? renderFolderActions(folder, node.depth) : null}
          {hasChildren && expanded ? renderFolders(node.children) : null}
        </React.Fragment>
      );
    });

  return (
    <ScrollView
      testID={testID}
      keyboardShouldPersistTaps="handled"
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { padding: spacing.sm }]}
    >
      {renderRow({
        id: ALL_NOTES_SCOPE,
        label: 'All notes',
        count: counts.total,
        icon: Notebook,
        rowTestID: 'notes-view-all',
      })}
      {renderRow({
        id: RECENT_NOTES_SCOPE,
        label: 'Recent',
        icon: Clock,
        rowTestID: 'notes-view-recent',
      })}
      {renderRow({
        id: PINNED_NOTES_SCOPE,
        label: 'Pinned',
        count: counts.pinned,
        badge: true,
        icon: Pin,
        rowTestID: 'notes-view-pinned',
      })}
      {renderRow({
        id: SCRATCHPAD_SCOPE,
        label: 'Scratchpad',
        icon: NotebookPen,
        rowTestID: 'notes-view-scratchpad',
      })}

      {notesFolder ? (
        <View style={styles.section}>
          <HairlineDivider />
          <Text style={[typography.micro, styles.heading, { color: colors.textMuted }]}>FOLDERS</Text>
          {renderFolders(tree)}
          {edit?.kind === 'create'
            ? renderNameField('notes-folder-create-input', 0, 'New folder name')
            : onCreateFolder ? (
              <Pressable
                testID="notes-folder-create"
                disabled={isOffline}
                onPress={() => beginEdit({ kind: 'create', parent: notesFolder })}
                accessibilityRole="button"
                accessibilityLabel={isOffline ? `New folder, ${NEEDS_CONNECTION_LABEL}` : 'New folder'}
                accessibilityState={{ disabled: isOffline }}
                style={({ pressed }) => [
                  styles.navRow,
                  { borderRadius: radii.sm, backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <FolderPlus size={16} color={colors.textMuted} strokeWidth={1.85} />
                <Text style={[typography.bodyMedium, styles.navLabel, { color: colors.textSecondary }]}>
                  New folder
                </Text>
                {isOffline ? (
                  <Text testID="notes-folder-create-offline" style={[typography.caption, { color: colors.textMuted }]}>
                    {NEEDS_CONNECTION_LABEL}
                  </Text>
                ) : null}
              </Pressable>
            ) : null}
        </View>
      ) : null}

      <View testID="notes-drawer-tags-section" style={styles.section}>
        <HairlineDivider />
        <View style={styles.tagsHeaderRow}>
          <Pressable
            testID="notes-drawer-tags-toggle"
            onPress={() => setTagsExpanded((prev) => !prev)}
            accessibilityRole="button"
            accessibilityLabel="Tags"
            accessibilityState={{ expanded: tagsExpanded }}
            style={styles.tagsHeaderButton}
          >
            {tagsExpanded ? (
              <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
            ) : (
              <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
            )}
            <Text style={[typography.micro, styles.headingText, { color: colors.textMuted }]}>TAGS</Text>
            {activeTags.length > 0 ? (
              <Text style={[typography.monoSmall, styles.tabular, { color: colors.accentText }]}>
                {activeTags.length}
              </Text>
            ) : null}
          </Pressable>
          {activeTags.length > 0 && onClearTags ? (
            <Pressable
              testID="notes-drawer-tags-clear"
              onPress={onClearTags}
              accessibilityRole="button"
              accessibilityLabel="Clear selected tags"
              style={styles.clearButton}
            >
              <Text style={[typography.caption, { color: colors.accentText }]}>Clear</Text>
            </Pressable>
          ) : null}
        </View>
        {tagsExpanded ? (
          tags.length > 0 ? (
            <View testID="notes-drawer-tag-pills" style={styles.tagPills}>
              {tags.map((item) => {
                const selected = activeTags.some((tag) => tag.toLowerCase() === item.tag.toLowerCase());
                return (
                  <Pressable
                    key={item.tag}
                    testID={`notes-drawer-tag-${item.tag}`}
                    onPress={() => onToggleTag(item.tag)}
                    accessibilityRole="button"
                    accessibilityLabel={`Tag ${item.tag}, ${item.count}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.tagPill,
                      {
                        borderRadius: radii.sm,
                        borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                        backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : colors.bgElevated,
                      },
                    ]}
                  >
                    <Hash size={11} color={selected ? colors.accentText : colors.textMuted} strokeWidth={2} />
                    <Text style={[typography.caption, { color: selected ? colors.accentText : colors.textPrimary }]}>
                      {item.tag}
                    </Text>
                    <Text style={[typography.monoSmall, styles.tabular, { color: selected ? colors.accentText : colors.textMuted }]}>
                      {item.count}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Text style={[typography.caption, styles.emptyTags, { color: colors.textMuted }]}>No tags yet</Text>
          )
        ) : null}
      </View>

      <View style={styles.section}>
        <HairlineDivider />
        <View style={styles.deletedWrap}>
          {renderRow({
            id: RECENTLY_DELETED_SCOPE,
            label: 'Recently deleted',
            icon: Trash2,
            rowTestID: 'notes-view-deleted',
          })}
        </View>
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: 24,
  },
  section: {
    marginTop: 8,
  },
  heading: {
    letterSpacing: 0.6,
    paddingHorizontal: 10,
    paddingTop: 12,
    paddingBottom: 6,
  },
  headingText: {
    letterSpacing: 0.6,
  },
  rowWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  chevron: {
    width: 24,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  navRow: {
    flex: 1,
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 10,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  navLabel: {
    flex: 1,
    minWidth: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  badge: {
    minWidth: 20,
    height: 20,
    paddingHorizontal: 6,
    alignItems: 'center',
    justifyContent: 'center',
  },
  editRow: {
    paddingRight: 6,
    paddingVertical: 4,
  },
  nameInput: {
    minHeight: designChromeMetrics.touchTargetMin,
    borderWidth: 1,
    paddingHorizontal: 10,
  },
  hint: {
    paddingVertical: 6,
  },
  folderActions: {
    flexDirection: 'row',
    gap: 8,
    paddingVertical: 6,
  },
  actionChip: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  tagsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    marginTop: 4,
    paddingRight: 6,
  },
  tagsHeaderButton: {
    minHeight: 36,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  clearButton: {
    minHeight: 32,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
  tagPills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 8,
    paddingTop: 4,
    paddingBottom: 6,
  },
  tagPill: {
    minHeight: 32,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  emptyTags: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  deletedWrap: {
    marginTop: 6,
  },
});

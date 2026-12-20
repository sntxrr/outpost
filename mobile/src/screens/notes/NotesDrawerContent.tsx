import {
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  Hash,
  Notebook,
  NotebookPen,
  Pin,
  Trash2,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { HairlineDivider } from '@/surfaces';
import type { SyntheticNoteFolder } from '@/synthetic';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  ALL_FOLDERS_ID,
  PINNED_NOTES_ID,
  RECENT_NOTES_ID,
} from './NotesListPane';

export const SCRATCHPAD_NOTES_ID = 'scratchpad';
export const RECENTLY_DELETED_NOTES_ID = 'deleted';

export interface NotesTagCount {
  readonly tag: string;
  readonly count: number;
}

export interface NotesFolderTreeNode {
  readonly folder: SyntheticNoteFolder;
  readonly depth: number;
  readonly children: readonly NotesFolderTreeNode[];
}

/**
 * Builds a hierarchical folder tree from folder `path` segments (matching
 * Outpost web's `NoteFolderTree` in `web/src/notes/folder-pane.tsx`).
 */
export function buildNotesFolderTree(
  folders: readonly SyntheticNoteFolder[],
): readonly NotesFolderTreeNode[] {
  const byPath = new Map<string, SyntheticNoteFolder>();
  for (const folder of folders) {
    byPath.set(folder.path.replace(/\/+$/, ''), folder);
  }

  const childrenByParent = new Map<string | null, SyntheticNoteFolder[]>();
  for (const folder of folders) {
    const normalized = folder.path.replace(/\/+$/, '');
    const lastSlash = normalized.lastIndexOf('/');
    const parentPath = lastSlash > 0 ? normalized.slice(0, lastSlash) : null;
    const parentFolder = parentPath ? byPath.get(parentPath) : undefined;
    const key = parentFolder ? parentFolder.id : null;
    const list = childrenByParent.get(key) ?? [];
    list.push(folder);
    childrenByParent.set(key, list);
  }

  const buildNodes = (parentId: string | null, depth: number): NotesFolderTreeNode[] => {
    const list = childrenByParent.get(parentId) ?? [];
    return list.map((folder) => ({
      folder,
      depth,
      children: buildNodes(folder.id, depth + 1),
    }));
  };

  return buildNodes(null, 0);
}

export interface NotesDrawerContentProps {
  readonly folders: readonly SyntheticNoteFolder[];
  readonly folderCounts: Readonly<Record<string, number>>;
  readonly totalCount: number;
  readonly pinnedCount: number;
  readonly deletedCount?: number;
  readonly activeScopeId: string;
  readonly tags: readonly NotesTagCount[];
  readonly activeTags: readonly string[];
  readonly onSelectScope: (scopeId: string) => void;
  readonly onToggleTag: (tag: string) => void;
  readonly onClearTags?: () => void;
  readonly testID?: string;
}

/**
 * Notes App Drawer content matching Outpost web's `NotesFolderPane` + `TagBrowser`
 * (`web/src/notes/folder-pane.tsx`, `web/src/notes/tag-browser.tsx`):
 * - Filter views: All Notes, Pinned, Recent, Scratchpad
 * - Hierarchical Folder tree with counts
 * - Interactive Tags browser with per-tag counts and Clear action
 * - Recently deleted entry at the bottom
 */
export function NotesDrawerContent({
  folders,
  folderCounts,
  totalCount,
  pinnedCount,
  deletedCount = 0,
  activeScopeId,
  tags,
  activeTags,
  onSelectScope,
  onToggleTag,
  onClearTags,
  testID = 'notes-drawer-content',
}: NotesDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const [collapsedFolders, setCollapsedFolders] = useState<Readonly<Record<string, boolean>>>({});
  const [tagsExpanded, setTagsExpanded] = useState(true);

  const folderTree = useMemo(() => buildNotesFolderTree(folders), [folders]);

  const toggleFolderExpanded = (folderId: string) => {
    setCollapsedFolders((prev) => ({
      ...prev,
      [folderId]: !prev[folderId],
    }));
  };

  const renderNavRow = ({
    id,
    label,
    count,
    icon: Icon,
    rowTestID,
    depth = 0,
    hasChildren = false,
    isExpanded = true,
    onToggleExpand,
  }: {
    readonly id: string;
    readonly label: string;
    readonly count?: number;
    readonly icon: React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;
    readonly rowTestID: string;
    readonly depth?: number;
    readonly hasChildren?: boolean;
    readonly isExpanded?: boolean;
    readonly onToggleExpand?: () => void;
  }) => {
    const selected = activeScopeId === id;
    const iconColor = selected ? colors.accentText : colors.textSecondary;
    return (
      <View
        key={id}
        style={[
          styles.treeRowWrap,
          { paddingLeft: depth * 16 },
        ]}
      >
        {hasChildren && onToggleExpand ? (
          <Pressable
            onPress={onToggleExpand}
            accessibilityRole="button"
            accessibilityLabel={isExpanded ? `Collapse ${label}` : `Expand ${label}`}
            style={styles.chevronBtn}
          >
            {isExpanded ? (
              <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
            ) : (
              <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
            )}
          </Pressable>
        ) : null}
        <Pressable
          testID={rowTestID}
          onPress={() => onSelectScope(id)}
          accessibilityRole="button"
          accessibilityLabel={
            count !== undefined ? `${label}, ${count}` : label
          }
          accessibilityState={{ selected }}
          style={({ pressed }) => [
            styles.navRow,
            {
              borderRadius: radii.sm,
              backgroundColor: selected
                ? colors.selectionBg
                : pressed
                  ? colors.bgHover
                  : 'transparent',
            },
          ]}
        >
          <Icon size={16} color={iconColor} strokeWidth={1.85} />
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
            <Text
              style={[
                typography.monoSmall,
                styles.tabular,
                { color: selected ? colors.accentText : colors.textMuted },
              ]}
            >
              {count}
            </Text>
          ) : null}
        </Pressable>
      </View>
    );
  };

  const renderFolderNodes = (nodes: readonly NotesFolderTreeNode[]): React.ReactNode =>
    nodes.map((node) => {
      const hasChildren = node.children.length > 0;
      const isExpanded = !collapsedFolders[node.folder.id];
      const selected = activeScopeId === node.folder.id;
      return (
        <React.Fragment key={node.folder.id}>
          {renderNavRow({
            id: node.folder.id,
            label: node.folder.name,
            count: folderCounts[node.folder.id] ?? 0,
            icon: selected || (hasChildren && isExpanded) ? FolderOpen : Folder,
            rowTestID: `notes-folder-${node.folder.id}`,
            depth: node.depth,
            hasChildren,
            isExpanded,
            onToggleExpand: () => toggleFolderExpanded(node.folder.id),
          })}
          {hasChildren && isExpanded ? renderFolderNodes(node.children) : null}
        </React.Fragment>
      );
    });

  return (
    <ScrollView
      testID={testID}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { padding: spacing.sm }]}
    >
      {/* Filter Views */}
      <Text
        style={[
          typography.micro,
          styles.sectionHeading,
          { color: colors.textMuted },
        ]}
      >
        VIEWS
      </Text>
      {renderNavRow({
        id: ALL_FOLDERS_ID,
        label: 'All Notes',
        count: totalCount,
        icon: Notebook,
        rowTestID: 'notes-folder-all',
      })}
      {renderNavRow({
        id: PINNED_NOTES_ID,
        label: 'Pinned',
        count: pinnedCount,
        icon: Pin,
        rowTestID: 'notes-view-pinned',
      })}
      {renderNavRow({
        id: RECENT_NOTES_ID,
        label: 'Recent',
        count: totalCount,
        icon: Clock,
        rowTestID: 'notes-view-recent',
      })}
      {renderNavRow({
        id: SCRATCHPAD_NOTES_ID,
        label: 'Scratchpad',
        icon: NotebookPen,
        rowTestID: 'notes-view-scratchpad',
      })}

      {/* Folder Tree */}
      {folderTree.length > 0 ? (
        <View style={styles.section}>
          <HairlineDivider />
          <Text
            style={[
              typography.micro,
              styles.sectionHeading,
              styles.sectionHeadingSpaced,
              { color: colors.textMuted },
            ]}
          >
            FOLDERS
          </Text>
          {renderFolderNodes(folderTree)}
        </View>
      ) : null}

      {/* Tags Browser */}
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
            <Text style={[typography.micro, styles.sectionHeadingText, { color: colors.textMuted }]}>
              TAGS
            </Text>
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
            <View testID="notes-drawer-tag-pills" style={styles.tagPillsWrap}>
              {tags.map((item) => {
                const selected = activeTags.includes(item.tag);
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
                        backgroundColor: selected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : colors.bgElevated,
                      },
                    ]}
                  >
                    <Hash
                      size={11}
                      color={selected ? colors.accentText : colors.textMuted}
                      strokeWidth={2}
                    />
                    <Text
                      style={[
                        typography.caption,
                        { color: selected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {item.tag}
                    </Text>
                    <Text
                      style={[
                        typography.monoSmall,
                        styles.tabular,
                        { color: selected ? colors.accentText : colors.textMuted },
                      ]}
                    >
                      {item.count}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          ) : (
            <Text style={[typography.caption, styles.emptyTags, { color: colors.textMuted }]}>
              No tags yet
            </Text>
          )
        ) : null}
      </View>

      {/* Recently Deleted */}
      <View style={styles.section}>
        <HairlineDivider />
        <View style={styles.deletedWrap}>
          {renderNavRow({
            id: RECENTLY_DELETED_NOTES_ID,
            label: 'Recently deleted',
            count: deletedCount,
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
  sectionHeading: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  sectionHeadingSpaced: {
    marginTop: 6,
  },
  sectionHeadingText: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  treeRowWrap: {
    flexDirection: 'row',
    alignItems: 'center',
  },
  chevronBtn: {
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
  tagPillsWrap: {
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

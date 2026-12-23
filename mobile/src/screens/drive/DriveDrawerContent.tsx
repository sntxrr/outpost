import type { OutpostApiClient } from '@outpost/api-client';
import {
  ArrowDownToLine,
  ChevronDown,
  ChevronRight,
  Clock,
  Folder,
  FolderOpen,
  HardDrive,
  Link2,
  Star,
  Trash2,
} from 'lucide-react-native';
import React, { useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import type { CacheStore } from '@/storage';
import { HairlineDivider } from '@/surfaces';
import { chromeMetrics, useTheme } from '@/theme';

import { driveScopeKey, normalizeDriveTags, type DriveScope, type DriveTag } from './drive-logic';
import { useDriveFolderChildrenQuery } from './drive-queries';

export const INITIAL_VISIBLE_DRIVE_TAGS = 10;

export interface DriveDrawerContentProps {
  readonly scope: DriveScope;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly showHidden: boolean;
  readonly tags: readonly DriveTag[];
  readonly offlineCount: number;
  readonly onSelectScope: (scope: DriveScope) => void;
  readonly testID?: string;
}

type IconComponent = React.ComponentType<{ size?: number; color?: string; strokeWidth?: number }>;

const VIEWS: readonly { scope: DriveScope; label: string; icon: IconComponent }[] = [
  { scope: { kind: 'folder', folderId: null }, label: 'All files', icon: HardDrive },
  { scope: { kind: 'recent' }, label: 'Recent', icon: Clock },
  { scope: { kind: 'starred' }, label: 'Starred', icon: Star },
  { scope: { kind: 'offline' }, label: 'Offline', icon: ArrowDownToLine },
  { scope: { kind: 'shared' }, label: 'Shared', icon: Link2 },
  { scope: { kind: 'trash' }, label: 'Trash', icon: Trash2 },
];

function useNavRowRadius(): number {
  const { theme, effectiveSurface } = useTheme();
  return effectiveSurface === 'flat' ? theme.radii.xs : theme.radii.sm;
}

function FolderTreeLevel({
  parentId,
  depth,
  apiClient,
  cacheStore,
  isOffline,
  showHidden,
  activeKey,
  onSelectScope,
}: {
  readonly parentId: string | null;
  readonly depth: number;
  readonly apiClient: OutpostApiClient | null;
  readonly cacheStore?: CacheStore | null;
  readonly isOffline?: boolean;
  readonly showHidden: boolean;
  readonly activeKey: string;
  readonly onSelectScope: (scope: DriveScope) => void;
}) {
  const { theme } = useTheme();
  const { colors, typography } = theme;
  const radius = useNavRowRadius();
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const query = useDriveFolderChildrenQuery({
    apiClient,
    parentId,
    showHidden,
    cacheStore,
    isOffline,
  });

  if (query.isLoading) {
    return (
      <Text style={[typography.caption, styles.status, { color: colors.textMuted, paddingLeft: 10 + depth * 14 }]}>
        Loading…
      </Text>
    );
  }
  if (query.isError && !query.data) {
    return (
      <Text style={[typography.caption, styles.status, { color: colors.textMuted, paddingLeft: 10 + depth * 14 }]}>
        Couldn’t load folders.
      </Text>
    );
  }
  const folders = query.data ?? [];
  if (folders.length === 0 && depth === 0) {
    return (
      <Text style={[typography.caption, styles.status, { color: colors.textMuted }]}>No folders yet.</Text>
    );
  }
  return (
    <View>
      {folders.map((folder) => {
        const key = driveScopeKey({ kind: 'folder', folderId: folder.id });
        const selected = key === activeKey;
        const isOpen = expanded.has(folder.id);
        const Chevron = isOpen ? ChevronDown : ChevronRight;
        const FolderIcon = selected || isOpen ? FolderOpen : Folder;
        return (
          <View key={folder.id}>
            <View
              style={[
                styles.navRow,
                {
                  paddingLeft: 2 + depth * 14,
                  borderRadius: radius,
                  backgroundColor: selected ? colors.selectionBg : 'transparent',
                },
              ]}
            >
              {folder.has_subfolders !== false ? (
                <Pressable
                  testID={`drive-drawer-folder-${folder.id}-toggle`}
                  onPress={() =>
                    setExpanded((prev) => {
                      const next = new Set(prev);
                      if (next.has(folder.id)) {
                        next.delete(folder.id);
                      } else {
                        next.add(folder.id);
                      }
                      return next;
                    })
                  }
                  hitSlop={4}
                  accessibilityRole="button"
                  accessibilityLabel={`${isOpen ? 'Collapse' : 'Expand'} ${folder.name}`}
                  accessibilityState={{ expanded: isOpen }}
                  style={styles.chevron}
                >
                  <Chevron size={14} color={colors.textMuted} />
                </Pressable>
              ) : (
                <View style={styles.chevron} />
              )}
              <Pressable
                testID={`drive-drawer-folder-${folder.id}`}
                onPress={() => onSelectScope({ kind: 'folder', folderId: folder.id })}
                accessibilityRole="button"
                accessibilityLabel={folder.name}
                accessibilityState={{ selected }}
                style={styles.folderPress}
              >
                <FolderIcon size={16} color={selected ? colors.accentText : colors.textSecondary} strokeWidth={1.85} />
                <Text
                  numberOfLines={1}
                  style={[
                    selected ? typography.bodySemibold : typography.bodyMedium,
                    styles.flex,
                    { color: selected ? colors.accentText : folder.hidden ? colors.textMuted : colors.textPrimary },
                  ]}
                >
                  {folder.name}
                </Text>
              </Pressable>
            </View>
            {isOpen ? (
              <FolderTreeLevel
                parentId={folder.id}
                depth={depth + 1}
                apiClient={apiClient}
                cacheStore={cacheStore}
                isOffline={isOffline}
                showHidden={showHidden}
                activeKey={activeKey}
                onSelectScope={onSelectScope}
              />
            ) : null}
          </View>
        );
      })}
    </View>
  );
}

/** Drive's App Drawer: views, the folder tree, and a collapsible `#tag` list. */
export function DriveDrawerContent({
  scope,
  apiClient,
  cacheStore,
  isOffline,
  showHidden,
  tags,
  offlineCount,
  onSelectScope,
  testID = 'drive-drawer-content',
}: DriveDrawerContentProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;
  const radius = useNavRowRadius();
  const activeKey = driveScopeKey(scope);
  const [foldersExpanded, setFoldersExpanded] = useState(true);
  const [tagsExpanded, setTagsExpanded] = useState(true);
  const [showAllTags, setShowAllTags] = useState(false);
  const sortedTags = normalizeDriveTags(tags);
  const visibleTags = showAllTags ? sortedTags : sortedTags.slice(0, INITIAL_VISIBLE_DRIVE_TAGS);

  const sectionToggle = (
    key: string,
    label: string,
    open: boolean,
    onPress: () => void,
  ) => (
    <Pressable
      testID={`drive-drawer-${key}-toggle`}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ expanded: open }}
      style={styles.sectionToggle}
    >
      {open ? (
        <ChevronDown size={14} color={colors.textMuted} strokeWidth={2} />
      ) : (
        <ChevronRight size={14} color={colors.textMuted} strokeWidth={2} />
      )}
      <Text style={[typography.micro, styles.heading, { color: colors.textMuted }]}>{label}</Text>
    </Pressable>
  );

  return (
    <ScrollView
      testID={testID}
      showsVerticalScrollIndicator={false}
      contentContainerStyle={[styles.content, { padding: spacing.sm }]}
    >
      {VIEWS.map((view) => {
        const key = driveScopeKey(view.scope);
        const selected = key === activeKey;
        const Icon = view.icon;
        return (
          <Pressable
            key={key}
            testID={`drive-drawer-view-${view.scope.kind === 'folder' ? 'all' : view.scope.kind}`}
            onPress={() => onSelectScope(view.scope)}
            accessibilityRole="button"
            accessibilityLabel={view.label}
            accessibilityState={{ selected }}
            style={({ pressed }) => [
              styles.navRow,
              styles.viewRow,
              {
                borderRadius: radius,
                backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
              },
            ]}
          >
            <Icon size={16} color={selected ? colors.accentText : colors.textSecondary} strokeWidth={1.85} />
            <Text
              numberOfLines={1}
              style={[selected ? typography.bodySemibold : typography.bodyMedium, styles.flex, { color: selected ? colors.accentText : colors.textPrimary }]}
            >
              {view.label}
            </Text>
            {view.scope.kind === 'offline' && offlineCount > 0 ? (
              <Text testID="drive-drawer-offline-count" style={[typography.monoSmall, { color: colors.textMuted }]}>
                {offlineCount}
              </Text>
            ) : null}
          </Pressable>
        );
      })}

      <View style={styles.section}>
        <HairlineDivider />
        {sectionToggle('folders', 'Folders', foldersExpanded, () => setFoldersExpanded((prev) => !prev))}
        {foldersExpanded ? (
          <FolderTreeLevel
            parentId={null}
            depth={0}
            apiClient={apiClient}
            cacheStore={cacheStore}
            isOffline={isOffline}
            showHidden={showHidden}
            activeKey={activeKey}
            onSelectScope={onSelectScope}
          />
        ) : null}
      </View>

      <View testID="drive-drawer-tags-section" style={styles.section}>
        <HairlineDivider />
        {sectionToggle('tags', 'Tags', tagsExpanded, () => setTagsExpanded((prev) => !prev))}
        {tagsExpanded ? (
          sortedTags.length === 0 ? (
            <Text style={[typography.caption, styles.status, { color: colors.textMuted }]}>No tags yet.</Text>
          ) : (
            <View style={styles.tagWrap}>
              {visibleTags.map((tag) => {
                const selected = activeKey === driveScopeKey({ kind: 'tag', tag: tag.path });
                return (
                  <Pressable
                    key={tag.path}
                    testID={`drive-drawer-tag-${tag.path}`}
                    onPress={() => onSelectScope({ kind: 'tag', tag: tag.path })}
                    accessibilityRole="button"
                    accessibilityLabel={`#${tag.path}, ${tag.count}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.tagPill,
                      {
                        borderRadius: radii.pill,
                        borderColor: selected ? colors.selectionBorder : colors.borderHairline,
                        backgroundColor: selected ? colors.selectionBg : pressed ? colors.bgHover : 'transparent',
                      },
                    ]}
                  >
                    <Text numberOfLines={1} style={[typography.caption, { color: selected ? colors.accentText : colors.textPrimary }]}>
                      {`#${tag.path}`}
                    </Text>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>{tag.count}</Text>
                  </Pressable>
                );
              })}
              {sortedTags.length > INITIAL_VISIBLE_DRIVE_TAGS ? (
                <Pressable
                  testID="drive-drawer-tags-more"
                  onPress={() => setShowAllTags((prev) => !prev)}
                  accessibilityRole="button"
                  accessibilityLabel={showAllTags ? 'Show fewer tags' : 'Show all tags'}
                  style={styles.moreButton}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    {showAllTags ? 'Show fewer' : `Show all ${sortedTags.length}`}
                  </Text>
                </Pressable>
              ) : null}
            </View>
          )
        ) : null}
      </View>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  content: {
    paddingBottom: 24,
  },
  flex: {
    flex: 1,
    minWidth: 0,
  },
  section: {
    marginTop: 8,
  },
  navRow: {
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  viewRow: {
    paddingHorizontal: 10,
    gap: 10,
  },
  chevron: {
    width: 24,
    height: chromeMetrics.touchTargetMin,
    alignItems: 'center',
    justifyContent: 'center',
  },
  folderPress: {
    flex: 1,
    minWidth: 0,
    minHeight: chromeMetrics.touchTargetMin,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingRight: 8,
  },
  sectionToggle: {
    minHeight: chromeMetrics.touchTargetMin,
    paddingHorizontal: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  heading: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  status: {
    paddingHorizontal: 10,
    paddingVertical: 6,
  },
  tagWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
    paddingHorizontal: 8,
    paddingBottom: 6,
  },
  tagPill: {
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    maxWidth: 200,
  },
  moreButton: {
    minHeight: 32,
    paddingHorizontal: 8,
    justifyContent: 'center',
  },
});

import type { OutpostApiClient } from '@outpost/api-client';
import { FolderInput, MoreHorizontal, Pin, PinOff, Tag, Trash2, X } from 'lucide-react-native';
import React, { useMemo, useRef, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import { TagPicker, type SharedTag } from '@/tags';
import { chromeMetrics as designChromeMetrics, overlayScrim, useTheme } from '@/theme';

import {
  NEEDS_CONNECTION_LABEL,
  buildNotesFolderTree,
  type NoteFolder,
  type NoteListItem,
  type NotesFolderTreeNode,
} from './notes-queries';

export interface NotesBulkBarProps {
  readonly selectedNotes: readonly NoteListItem[];
  /** `folders[0]` is the Workspace Notes folder. */
  readonly folders: readonly NoteFolder[];
  readonly isOffline: boolean;
  readonly busy?: boolean;
  readonly apiClient?: OutpostApiClient | null;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly onPin: (pinned: boolean) => void | Promise<unknown>;
  readonly onMove: (folder: NoteFolder) => void | Promise<unknown>;
  /** Resolves `false` when the tag edit did not apply, so the picker un-does the tap. */
  readonly onTag: (add: readonly string[], remove: readonly string[]) => void | Promise<boolean | void>;
  readonly onDelete: () => void | Promise<unknown>;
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

type Sheet = 'move' | 'more' | null;

/**
 * Multi-select bulk bar: Pin/Unpin, Move, Delete + `⋯` (Tag). Move needs a
 * connection; Pin/Unpin, Delete and Tag queue offline.
 */
export function NotesBulkBar({
  selectedNotes,
  folders,
  isOffline,
  busy = false,
  apiClient = null,
  tagSuggestions,
  onPin,
  onMove,
  onTag,
  onDelete,
  onClear,
}: NotesBulkBarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const [sheet, setSheet] = useState<Sheet>(null);
  const [tagging, setTagging] = useState(false);
  const [pickerTags, setPickerTags] = useState<string[] | null>(null);
  const tagChain = useRef<Promise<void>>(Promise.resolve());

  const count = selectedNotes.length;
  const allPinned = count > 0 && selectedNotes.every((note) => note.pinned);
  const disabled = busy || count === 0;
  const moveDisabled = disabled || isOffline;
  const tree = useMemo(() => buildNotesFolderTree(folders), [folders]);
  const shared = useMemo(() => commonTags(selectedNotes), [selectedNotes]);

  if (count === 0) {
    return null;
  }

  const floating = effectiveSurface !== 'phone';
  const barShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;
  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;
  const sheetRadius = effectiveSurface === 'flat' ? radii.xs : radii.sheet;

  const iconButton = (
    key: string,
    label: string,
    icon: React.ReactNode,
    onPress: () => void,
    isDisabled: boolean,
  ) => (
    <Pressable
      key={key}
      testID={`notes-bulk-${key}`}
      disabled={isDisabled}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: isDisabled }}
      style={({ pressed }) => [
        styles.iconAction,
        {
          borderRadius: buttonRadius,
          borderColor: colors.borderHairline,
          backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
          opacity: isDisabled ? 0.45 : 1,
        },
      ]}
    >
      {icon}
    </Pressable>
  );

  const renderMoveTargets = (nodes: readonly NotesFolderTreeNode[]): React.ReactNode =>
    nodes.map((node) => (
      <React.Fragment key={node.folder.id}>
        <Pressable
          testID={`notes-bulk-move-folder-${node.folder.id}`}
          onPress={() => {
            setSheet(null);
            void onMove(node.folder);
          }}
          accessibilityRole="button"
          accessibilityLabel={`Move to ${node.folder.name}`}
          style={({ pressed }) => [
            styles.sheetRow,
            { paddingLeft: 16 + (node.depth + 1) * 16, backgroundColor: pressed ? colors.bgHover : 'transparent' },
          ]}
        >
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{node.folder.name}</Text>
        </Pressable>
        {renderMoveTargets(node.children)}
      </React.Fragment>
    ));

  const root = folders[0];

  return (
    <>
      <View
        testID="notes-bulk-bar"
        accessibilityRole="toolbar"
        accessibilityLabel={`${count} notes selected`}
        style={[
          styles.bar,
          floating
            ? {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderWidth: 1,
                borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                margin: effectiveSurface === 'flat' ? spacing.sm : spacing.md,
              }
            : {
                backgroundColor: colors.bgElevated,
                borderTopColor: colors.borderStrong,
                borderTopWidth: 1,
                paddingBottom: Math.max(spacing.xs, insets.bottom),
              },
          barShadow,
        ]}
      >
        <Pressable
          testID="notes-bulk-clear"
          onPress={onClear}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Clear selection"
          style={styles.clearBtn}
        >
          <X size={16} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>
        <View style={styles.countWrap}>
          <Text numberOfLines={1} style={[typography.bodySemibold, styles.tabular, { color: colors.textPrimary }]}>
            {`${count} selected`}
          </Text>
          {isOffline ? (
            <Text testID="notes-bulk-move-offline" style={[typography.micro, { color: colors.textMuted }]}>
              {`Move: ${NEEDS_CONNECTION_LABEL}`}
            </Text>
          ) : null}
        </View>
        <View style={styles.iconGroup}>
          {iconButton(
            'pin',
            allPinned ? 'Unpin selected notes' : 'Pin selected notes',
            allPinned ? (
              <PinOff size={16} color={colors.textPrimary} strokeWidth={2} />
            ) : (
              <Pin size={16} color={colors.textPrimary} strokeWidth={2} />
            ),
            () => void onPin(!allPinned),
            disabled,
          )}
          {iconButton(
            'move',
            isOffline ? `Move, ${NEEDS_CONNECTION_LABEL}` : 'Move selected notes',
            <FolderInput size={16} color={colors.textPrimary} strokeWidth={2} />,
            () => setSheet('move'),
            moveDisabled,
          )}
          {iconButton(
            'delete',
            `Delete ${count} ${count === 1 ? 'note' : 'notes'}`,
            <Trash2 size={16} color={colors.statusErr} strokeWidth={2} />,
            () => void onDelete(),
            disabled,
          )}
          {iconButton(
            'more',
            'More bulk actions',
            <MoreHorizontal size={16} color={colors.textPrimary} strokeWidth={2} />,
            () => setSheet('more'),
            disabled,
          )}
        </View>
      </View>

      <Modal
        visible={sheet !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setSheet(null)}
      >
        <Pressable
          testID="notes-bulk-sheet-backdrop"
          onPress={() => setSheet(null)}
          style={[styles.backdrop, { backgroundColor: overlayScrim[colorMode] }]}
        >
          <Pressable
            testID="notes-bulk-sheet"
            onPress={(event) => event.stopPropagation()}
            style={[
              styles.sheet,
              { backgroundColor: colors.bgElevated, borderColor: colors.borderStrong, borderRadius: sheetRadius },
              barShadow,
            ]}
          >
            <View style={[styles.sheetHeader, { borderBottomColor: colors.borderHairline }]}>
              <Text accessibilityRole="header" style={[typography.bodySemibold, styles.flex, { color: colors.textPrimary }]}>
                {sheet === 'move' ? 'Move to folder' : 'More actions'}
              </Text>
              <Pressable
                testID="notes-bulk-sheet-close"
                onPress={() => setSheet(null)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close"
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>
            {sheet === 'move' ? (
              <ScrollView style={styles.sheetList}>
                {root ? (
                  <Pressable
                    testID={`notes-bulk-move-folder-${root.id}`}
                    onPress={() => {
                      setSheet(null);
                      void onMove(root);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Move to ${root.name}`}
                    style={({ pressed }) => [styles.sheetRow, { backgroundColor: pressed ? colors.bgHover : 'transparent' }]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{root.name}</Text>
                  </Pressable>
                ) : null}
                {renderMoveTargets(tree)}
              </ScrollView>
            ) : (
              <Pressable
                testID="notes-bulk-more-tag"
                onPress={() => {
                  setSheet(null);
                  setPickerTags(null);
                  setTagging(true);
                }}
                accessibilityRole="button"
                accessibilityLabel="Tag selected notes"
                style={({ pressed }) => [styles.sheetRow, { backgroundColor: pressed ? colors.bgHover : 'transparent' }]}
              >
                <Tag size={16} color={colors.textSecondary} strokeWidth={2} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Tag…</Text>
              </Pressable>
            )}
          </Pressable>
        </Pressable>
      </Modal>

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
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 52,
  },
  clearBtn: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  countWrap: {
    flex: 1,
    minWidth: 0,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  iconGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  iconAction: {
    width: 40,
    height: 40,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  sheet: {
    width: '100%',
    maxWidth: 340,
    borderWidth: 1,
    overflow: 'hidden',
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  flex: {
    flex: 1,
  },
  sheetList: {
    maxHeight: 320,
  },
  sheetRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});

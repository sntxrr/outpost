import { ArrowUpDown, Check, ChevronDown, Columns3, Layers, List, X } from 'lucide-react-native';
import React, { memo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  TASK_LIST_GROUP_BY_OPTIONS,
  TASK_LIST_SORT_BY_OPTIONS,
  type TaskListGroupBy,
  type TaskListSortBy,
  type TasksViewMode,
} from './types';

export interface TasksToolbarProps {
  readonly groupBy: TaskListGroupBy;
  readonly sortBy: TaskListSortBy;
  readonly activeTags?: readonly string[];
  readonly showListControls?: boolean;
  readonly viewMode?: TasksViewMode;
  readonly canShowBoard?: boolean;
  readonly onChangeGroupBy: (next: TaskListGroupBy) => void;
  readonly onChangeSortBy: (next: TaskListSortBy) => void;
  readonly onRemoveTag?: (tag: string) => void;
  readonly onClearTags?: () => void;
  readonly onSelectViewMode?: (mode: TasksViewMode) => void;
  readonly testID?: string;
}

type ActivePicker = 'group' | 'sort' | null;

/**
 * Compact Tasks List toolbar (#1121):
 * - Group by: `Stage` (default), Due date, Priority, `Tag`, or None (never "Column")
 * - Sort by: Manual, Due date, Priority, or Newest (persisted per device by parent)
 * - Active `#tag` OR-filter chips with one-tap removal and Clear
 * - Optional standalone `List | Board` switcher when not hosted inside `ShellHeader`
 * - Concrete 3 tablet Surface styles (`inset`, `hybrid`, `flat`) and single `Phone look`
 */
export const TasksToolbar = memo(function TasksToolbar({
  groupBy,
  sortBy,
  activeTags = [],
  showListControls = true,
  viewMode = 'list',
  canShowBoard = false,
  onChangeGroupBy,
  onChangeSortBy,
  onRemoveTag,
  onClearTags,
  onSelectViewMode,
  testID = 'tasks-list-controls',
}: TasksToolbarProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];

  const [openPicker, setOpenPicker] = useState<ActivePicker>(null);

  if (!showListControls && activeTags.length === 0 && !canShowBoard) {
    return null;
  }

  const groupLabel =
    TASK_LIST_GROUP_BY_OPTIONS.find((o) => o.id === groupBy)?.label ?? 'Stage';
  const sortLabel =
    TASK_LIST_SORT_BY_OPTIONS.find((o) => o.id === sortBy)?.label ?? 'Manual';

  const chipRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;

  const barBackground =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? colors.bgChrome
      : colors.bgCanvas;

  const pickerCardShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  return (
    <View
      testID={testID}
      style={[
        styles.wrapper,
        {
          backgroundColor: barBackground,
          borderBottomColor: colors.borderHairline,
          paddingHorizontal: metrics.contentPaddingHorizontal,
          paddingVertical: spacing.xs + 2,
        },
      ]}
    >
      {showListControls || (canShowBoard && onSelectViewMode) ? (
        <View style={styles.controlsRow}>
          {showListControls ? (
            <ScrollView
              horizontal
              showsHorizontalScrollIndicator={false}
              style={styles.controlsScroll}
              contentContainerStyle={styles.controlsScrollContent}
            >
              <Pressable
                testID="tasks-toolbar-group-trigger"
                onPress={() => setOpenPicker('group')}
                accessibilityRole="button"
                accessibilityLabel={`Group by ${groupLabel}`}
                style={({ pressed }) => [
                  styles.controlPill,
                  {
                    borderRadius: chipRadius,
                    borderColor:
                      effectiveSurface === 'flat'
                        ? colors.borderStrong
                        : colors.borderHairline,
                    backgroundColor: pressed
                      ? colors.bgHover
                      : effectiveSurface === 'inset'
                        ? colors.bgElevated
                        : colors.bgSubtle,
                  },
                ]}
              >
                <Layers size={13} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  Group:
                </Text>
                <Text style={[typography.caption, styles.controlValue, { color: colors.textPrimary }]}>
                  {groupLabel}
                </Text>
                <ChevronDown size={13} color={colors.textMuted} strokeWidth={2} />
              </Pressable>

              <Pressable
                testID="tasks-toolbar-sort-trigger"
                onPress={() => setOpenPicker('sort')}
                accessibilityRole="button"
                accessibilityLabel={`Sort by ${sortLabel}`}
                style={({ pressed }) => [
                  styles.controlPill,
                  {
                    borderRadius: chipRadius,
                    borderColor:
                      effectiveSurface === 'flat'
                        ? colors.borderStrong
                        : colors.borderHairline,
                    backgroundColor: pressed
                      ? colors.bgHover
                      : effectiveSurface === 'inset'
                        ? colors.bgElevated
                        : colors.bgSubtle,
                  },
                ]}
              >
                <ArrowUpDown size={13} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  Sort:
                </Text>
                <Text style={[typography.caption, styles.controlValue, { color: colors.textPrimary }]}>
                  {sortLabel}
                </Text>
                <ChevronDown size={13} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </ScrollView>
          ) : (
            <View style={styles.controlsScroll} />
          )}

          {canShowBoard && onSelectViewMode ? (
            <View
              testID="tasks-toolbar-view-switcher"
              accessibilityRole="tablist"
              style={[
                styles.viewSwitch,
                {
                  borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Pressable
                testID="tasks-toolbar-switch-list"
                onPress={() => onSelectViewMode('list')}
                accessibilityRole="tab"
                accessibilityLabel="List view"
                accessibilityState={{ selected: viewMode === 'list' }}
                style={[
                  styles.viewSwitchBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    backgroundColor:
                      viewMode === 'list' ? colors.bgElevated : 'transparent',
                  },
                ]}
              >
                <List
                  size={13}
                  color={viewMode === 'list' ? colors.accentText : colors.textSecondary}
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.caption,
                    { color: viewMode === 'list' ? colors.accentText : colors.textSecondary },
                  ]}
                >
                  List
                </Text>
              </Pressable>
              <Pressable
                testID="tasks-toolbar-switch-board"
                onPress={() => onSelectViewMode('board')}
                accessibilityRole="tab"
                accessibilityLabel="Board view"
                accessibilityState={{ selected: viewMode === 'board' }}
                style={[
                  styles.viewSwitchBtn,
                  {
                    borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                    backgroundColor:
                      viewMode === 'board' ? colors.bgElevated : 'transparent',
                  },
                ]}
              >
                <Columns3
                  size={13}
                  color={viewMode === 'board' ? colors.accentText : colors.textSecondary}
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.caption,
                    { color: viewMode === 'board' ? colors.accentText : colors.textSecondary },
                  ]}
                >
                  Board
                </Text>
              </Pressable>
            </View>
          ) : null}
        </View>
      ) : null}

      {activeTags.length > 0 ? (
        <ScrollView
          horizontal
          showsHorizontalScrollIndicator={false}
          testID="tasks-toolbar-active-tags"
          contentContainerStyle={styles.activeTagsRow}
        >
          {activeTags.map((tag) => (
            <Pressable
              key={tag}
              testID={`tasks-toolbar-active-tag-${tag}`}
              onPress={() => onRemoveTag?.(tag)}
              accessibilityRole="button"
              accessibilityLabel={`Remove #${tag} filter`}
              style={({ pressed }) => [
                styles.activeTagChip,
                {
                  borderRadius: chipRadius,
                  borderColor: colors.selectionBorder,
                  backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentText }]}>
                {`#${tag}`}
              </Text>
              <X size={11} color={colors.accentText} strokeWidth={2.2} />
            </Pressable>
          ))}
          {onClearTags ? (
            <Pressable
              testID="tasks-toolbar-clear-tags"
              onPress={onClearTags}
              accessibilityRole="button"
              accessibilityLabel="Clear all tag filters"
              style={styles.clearTagsButton}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Clear
              </Text>
            </Pressable>
          ) : null}
        </ScrollView>
      ) : null}

      <Modal
        visible={openPicker !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setOpenPicker(null)}
      >
        <Pressable
          testID="tasks-toolbar-picker-backdrop"
          onPress={() => setOpenPicker(null)}
          style={[
            styles.modalBackdrop,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: effectiveSurface === 'flat' ? radii.sm : radii.sheet,
              },
              pickerCardShadow,
            ]}
          >
            <View style={[styles.modalHeader, { borderBottomColor: colors.borderHairline }]}>
              <Text style={[typography.bodySemibold, { color: colors.textPrimary }]}>
                {openPicker === 'group' ? 'Group tasks by' : 'Sort tasks by'}
              </Text>
              <Pressable
                testID="tasks-toolbar-picker-close"
                onPress={() => setOpenPicker(null)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close picker"
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            {openPicker === 'group'
              ? TASK_LIST_GROUP_BY_OPTIONS.map((option) => {
                  const selected = groupBy === option.id;
                  return (
                    <Pressable
                      key={option.id}
                      testID={`tasks-toolbar-group-option-${option.id}`}
                      onPress={() => {
                        onChangeGroupBy(option.id);
                        setOpenPicker(null);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Group by ${option.label}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.optionRow,
                        {
                          backgroundColor: selected
                            ? colors.selectionBg
                            : pressed
                              ? colors.bgHover
                              : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          selected ? typography.bodySemibold : typography.bodyMedium,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {option.label}
                      </Text>
                      {selected ? (
                        <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                      ) : null}
                    </Pressable>
                  );
                })
              : TASK_LIST_SORT_BY_OPTIONS.map((option) => {
                  const selected = sortBy === option.id;
                  return (
                    <Pressable
                      key={option.id}
                      testID={`tasks-toolbar-sort-option-${option.id}`}
                      onPress={() => {
                        onChangeSortBy(option.id);
                        setOpenPicker(null);
                      }}
                      accessibilityRole="button"
                      accessibilityLabel={`Sort by ${option.label}`}
                      accessibilityState={{ selected }}
                      style={({ pressed }) => [
                        styles.optionRow,
                        {
                          backgroundColor: selected
                            ? colors.selectionBg
                            : pressed
                              ? colors.bgHover
                              : 'transparent',
                        },
                      ]}
                    >
                      <Text
                        style={[
                          selected ? typography.bodySemibold : typography.bodyMedium,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {option.label}
                      </Text>
                      {selected ? (
                        <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                      ) : null}
                    </Pressable>
                  );
                })}
          </Pressable>
        </Pressable>
      </Modal>
    </View>
  );
});

const styles = StyleSheet.create({
  wrapper: {
    borderBottomWidth: 1,
    gap: 6,
  },
  controlsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  controlsScroll: {
    flex: 1,
    minWidth: 0,
  },
  controlsScrollContent: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  controlPill: {
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 5,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  controlValue: {
    fontWeight: '600',
  },
  viewSwitch: {
    flexDirection: 'row',
    alignItems: 'center',
    borderWidth: 1,
    padding: 2,
    gap: 2,
    flexShrink: 0,
  },
  viewSwitchBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    paddingHorizontal: 8,
    minHeight: 28,
  },
  activeTagsRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  activeTagChip: {
    minHeight: 28,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  clearTagsButton: {
    minHeight: 28,
    paddingHorizontal: 6,
    justifyContent: 'center',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  modalSheet: {
    width: '100%',
    maxWidth: 340,
    borderWidth: 1,
    overflow: 'hidden',
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
});

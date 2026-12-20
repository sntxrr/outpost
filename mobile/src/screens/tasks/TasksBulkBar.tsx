import type { OutpostApiClient } from '@outpost/api-client';
import {
  Archive,
  ArrowRightLeft,
  Calendar,
  CalendarX2,
  Flag,
  MoreHorizontal,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { memo, useEffect, useMemo, useState } from 'react';
import { Modal, Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import { MODAL_SUPPORTED_ORIENTATIONS, shadowTokenToStyle } from '@/surfaces';
import { normalizeTagList, TagPicker, type SharedTag } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import type { TaskColumnResource, TaskPriority, TaskResource } from './types';

export interface TasksBulkBarProps {
  readonly selectedTasks: readonly TaskResource[];
  readonly stages: readonly TaskColumnResource[];
  readonly today: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly onMove: (stage: TaskColumnResource) => void | Promise<void>;
  readonly onTag: (
    addTags: readonly string[],
    removeTags: readonly string[],
  ) => void | Promise<void>;
  readonly onPriority: (priority: TaskPriority) => void | Promise<void>;
  readonly onDueDate: (dueDate: string) => void | Promise<void>;
  readonly onArchive: () => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
  readonly onClear: () => void;
  readonly testID?: string;
}

type BulkSubSheet = 'move' | 'more' | 'priority' | null;

const PRIORITY_OPTIONS: readonly { readonly value: TaskPriority; readonly label: string }[] = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
  { value: 'none', label: 'No priority' },
];

function computeCommonSelectedTags(tasks: readonly TaskResource[]): string[] {
  if (tasks.length === 0) {
    return [];
  }
  const first = new Set(normalizeTagList(tasks[0]?.tags));
  for (let i = 1; i < tasks.length; i += 1) {
    const current = new Set(normalizeTagList(tasks[i]?.tags));
    for (const tag of [...first]) {
      if (!current.has(tag)) {
        first.delete(tag);
      }
    }
  }
  return [...first].sort();
}

/**
 * Multi-select bulk bar (#1123):
 * - Compact 3-icon (`Move`, `Tag` via shared #1112 `TagPicker`, `Delete`) + `⋯`
 *   overflow (`Priority`, `Due date` + clear, `Archive`) toolbar.
 * - Uses `"Stage"` everywhere in UI (never `"Column"`).
 * - Honors 3 tablet `Surface style`s (`inset`, `hybrid`, `flat`) and `Phone look`.
 */
export const TasksBulkBar = memo(function TasksBulkBar({
  selectedTasks,
  stages,
  today,
  dateTimePrefs,
  apiClient = null,
  isOffline = false,
  busy = false,
  tagSuggestions,
  onMove,
  onTag,
  onPriority,
  onDueDate,
  onArchive,
  onDelete,
  onClear,
  testID = 'tasks-bulk-bar',
}: TasksBulkBarProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [subSheet, setSubSheet] = useState<BulkSubSheet>(null);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [duePickerOpen, setDuePickerOpen] = useState(false);
  const [confirmingDelete, setConfirmingDelete] = useState(false);

  const count = selectedTasks.length;

  // Reset inline delete confirmation whenever selection changes or clears.
  useEffect(() => {
    setConfirmingDelete(false);
  }, [count]);
  const overLimit = count > 100;
  const disabled = busy || overLimit || count === 0;
  const canMove =
    !disabled &&
    stages.length > 0 &&
    selectedTasks.every((task) => !task.parent_id);

  const commonTags = useMemo(
    () => computeCommonSelectedTags(selectedTasks),
    [selectedTasks],
  );
  const [optimisticTags, setOptimisticTags] = useState<string[] | null>(null);
  const displayedPickerTags = optimisticTags ?? commonTags;

  if (count === 0) {
    return null;
  }

  const barShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;
  const barRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'phone'
        ? 0
        : radii.sheet;

  const buttonRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  const barSurfaceStyle =
    effectiveSurface === 'inset'
      ? {
          backgroundColor: colors.bgElevated,
          borderColor: colors.borderStrong,
          borderWidth: 1,
          borderRadius: barRadius,
          margin: spacing.md,
        }
      : effectiveSurface === 'hybrid'
        ? {
            backgroundColor: colors.bgElevated,
            borderColor: colors.borderStrong,
            borderWidth: 1,
            borderRadius: barRadius,
            margin: spacing.md,
          }
        : effectiveSurface === 'flat'
          ? {
              backgroundColor: colors.bgElevated,
              borderColor: colors.borderStrong,
              borderWidth: 1,
              borderRadius: barRadius,
              margin: spacing.sm,
            }
          : {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderStrong,
              borderTopWidth: 1,
              borderRadius: 0,
              margin: 0,
              paddingBottom: Math.max(spacing.xs, insets.bottom),
            };

  const sheetRadius = effectiveSurface === 'flat' ? radii.xs : radii.sheet;

  return (
    <>
      <View
        testID={testID}
        accessibilityRole="toolbar"
        accessibilityLabel={`${count} tasks selected`}
        style={[styles.bar, barSurfaceStyle, barShadow]}
      >
        <Pressable
          testID="tasks-bulk-clear"
          onPress={onClear}
          hitSlop={8}
          accessibilityRole="button"
          accessibilityLabel="Clear selection"
          style={({ pressed }) => [
            styles.clearBtn,
            {
              borderRadius: buttonRadius,
              backgroundColor: pressed ? colors.bgHover : 'transparent',
            },
          ]}
        >
          <X size={16} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>

        <View style={styles.countWrap}>
          <Text
            numberOfLines={1}
            style={[typography.bodySemibold, styles.tabular, { color: colors.textPrimary }]}
          >
            {`${count} selected`}
          </Text>
          {overLimit ? (
            <Text style={[typography.micro, { color: colors.statusErr }]}>
              Max 100
            </Text>
          ) : null}
        </View>

        {/* 3 primary icon actions: Move, Tag, Delete (two-step inline confirm) + ⋯ overflow */}
        {confirmingDelete ? (
          <View style={styles.confirmGroup}>
            <Pressable
              testID="tasks-bulk-delete-cancel"
              disabled={busy}
              onPress={() => setConfirmingDelete(false)}
              accessibilityRole="button"
              accessibilityLabel="Cancel delete"
              style={({ pressed }) => [
                styles.confirmBtn,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Cancel
              </Text>
            </Pressable>
            <Pressable
              testID="tasks-bulk-delete-confirm"
              disabled={disabled}
              onPress={() => {
                setConfirmingDelete(false);
                void onDelete();
              }}
              accessibilityRole="button"
              accessibilityLabel={`Confirm delete ${count} ${count === 1 ? 'task' : 'tasks'}`}
              accessibilityState={{ disabled }}
              style={({ pressed }) => [
                styles.confirmBtn,
                {
                  borderRadius: buttonRadius,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.statusErr,
                  opacity: disabled ? 0.45 : pressed ? 0.85 : 1,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                {`Confirm delete (${count})`}
              </Text>
            </Pressable>
          </View>
        ) : (
          <View style={styles.iconGroup}>
            <Pressable
              testID="tasks-bulk-move"
              disabled={!canMove}
              onPress={() => setSubSheet('move')}
              accessibilityRole="button"
              accessibilityLabel="Move to Stage"
              accessibilityState={{ disabled: !canMove }}
              style={({ pressed }) => [
                styles.iconAction,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  opacity: canMove ? 1 : 0.45,
                },
              ]}
            >
              <ArrowRightLeft size={16} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="tasks-bulk-tag"
              disabled={disabled}
              onPress={() => {
                setOptimisticTags(null);
                setTagPickerOpen(true);
              }}
              accessibilityRole="button"
              accessibilityLabel="Tag selected tasks"
              accessibilityState={{ disabled }}
              style={({ pressed }) => [
                styles.iconAction,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  opacity: disabled ? 0.45 : 1,
                },
              ]}
            >
              <Tag size={16} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="tasks-bulk-delete"
              disabled={disabled}
              onPress={() => setConfirmingDelete(true)}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${count} ${count === 1 ? 'task' : 'tasks'}`}
              accessibilityState={{ disabled }}
              style={({ pressed }) => [
                styles.iconAction,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  opacity: disabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={16} color={colors.statusErr} strokeWidth={2} />
            </Pressable>

            <Pressable
              testID="tasks-bulk-more"
              disabled={disabled}
              onPress={() => setSubSheet('more')}
              accessibilityRole="button"
              accessibilityLabel="More bulk actions"
              accessibilityState={{ disabled }}
              style={({ pressed }) => [
                styles.iconAction,
                {
                  borderRadius: buttonRadius,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  borderColor: colors.borderHairline,
                  opacity: disabled ? 0.45 : 1,
                },
              ]}
            >
              <MoreHorizontal size={16} color={colors.textPrimary} strokeWidth={2} />
            </Pressable>
          </View>
        )}
      </View>

      {/* Move / Overflow / Priority modal sheet */}
      <Modal
        visible={subSheet !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setSubSheet(null)}
      >
        <Pressable
          testID="tasks-bulk-sheet-backdrop"
          onPress={() => setSubSheet(null)}
          style={[
            styles.modalBackdrop,
            { backgroundColor: overlayScrim[colorMode] },
          ]}
        >
          <Pressable
            testID="tasks-bulk-sheet"
            onPress={(e) => e.stopPropagation()}
            style={[
              styles.sheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: sheetRadius,
              },
              barShadow,
            ]}
          >
            <View
              style={[
                styles.sheetHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text
                accessibilityRole="header"
                style={[typography.bodySemibold, { color: colors.textPrimary, flex: 1 }]}
              >
                {subSheet === 'move'
                  ? 'Move to Stage'
                  : subSheet === 'priority'
                    ? 'Set priority'
                    : 'More actions'}
              </Text>
              <Pressable
                testID="tasks-bulk-sheet-close"
                onPress={() => setSubSheet(null)}
                hitSlop={10}
                accessibilityRole="button"
                accessibilityLabel="Close bulk actions menu"
              >
                <X size={18} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            </View>

            {subSheet === 'move' ? (
              <ScrollView style={styles.sheetList}>
                {stages.map((stage) => (
                  <Pressable
                    key={stage.id}
                    testID={`tasks-bulk-move-stage-${stage.id}`}
                    onPress={() => {
                      setSubSheet(null);
                      void onMove(stage);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Move to ${stage.name} Stage`}
                    style={({ pressed }) => [
                      styles.sheetRow,
                      { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {stage.name}
                    </Text>
                  </Pressable>
                ))}
              </ScrollView>
            ) : subSheet === 'priority' ? (
              <View>
                {PRIORITY_OPTIONS.map((opt) => (
                  <Pressable
                    key={opt.value}
                    testID={`tasks-bulk-priority-${opt.value}`}
                    onPress={() => {
                      setSubSheet(null);
                      void onPriority(opt.value);
                    }}
                    accessibilityRole="button"
                    accessibilityLabel={`Set priority ${opt.label}`}
                    style={({ pressed }) => [
                      styles.sheetRow,
                      { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {opt.label}
                    </Text>
                  </Pressable>
                ))}
              </View>
            ) : (
              <View>
                <Pressable
                  testID="tasks-bulk-more-priority"
                  onPress={() => setSubSheet('priority')}
                  accessibilityRole="button"
                  accessibilityLabel="Set priority"
                  style={({ pressed }) => [
                    styles.sheetRow,
                    { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                  ]}
                >
                  <Flag size={16} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Priority…
                  </Text>
                </Pressable>

                <Pressable
                  testID="tasks-bulk-more-due"
                  onPress={() => {
                    setSubSheet(null);
                    setDuePickerOpen(true);
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Set due date"
                  style={({ pressed }) => [
                    styles.sheetRow,
                    { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                  ]}
                >
                  <Calendar size={16} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Due date…
                  </Text>
                </Pressable>

                <Pressable
                  testID="tasks-bulk-more-due-clear"
                  onPress={() => {
                    setSubSheet(null);
                    void onDueDate('');
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Clear due date"
                  style={({ pressed }) => [
                    styles.sheetRow,
                    { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                  ]}
                >
                  <CalendarX2 size={16} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Clear due date
                  </Text>
                </Pressable>

                <Pressable
                  testID="tasks-bulk-more-archive"
                  onPress={() => {
                    setSubSheet(null);
                    void onArchive();
                  }}
                  accessibilityRole="button"
                  accessibilityLabel="Archive selected tasks"
                  style={({ pressed }) => [
                    styles.sheetRow,
                    { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                  ]}
                >
                  <Archive size={16} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    Archive
                  </Text>
                </Pressable>
              </View>
            )}
          </Pressable>
        </Pressable>
      </Modal>

      {/* Shared #1112 TagPicker */}
      <TagPicker
        testID="tasks-bulk-tag-picker"
        visible={tagPickerOpen}
        title={`Tag ${count} ${count === 1 ? 'task' : 'tasks'}`}
        selectedTags={displayedPickerTags}
        apiClient={apiClient}
        suggestions={tagSuggestions}
        isOffline={isOffline}
        onChange={(nextTags) => {
          setOptimisticTags(nextTags);
        }}
        onToggleTag={(tag, nextSelected) => {
          void onTag(nextSelected ? [tag] : [], nextSelected ? [] : [tag]);
        }}
        onClose={() => {
          setTagPickerOpen(false);
          setOptimisticTags(null);
        }}
      />

      {/* Bulk Due Date Picker */}
      <CalendarDatePickerModal
        visible={duePickerOpen}
        value={today}
        title="Set due date"
        weekStart={dateTimePrefs?.weekStart}
        onSelect={(date) => {
          setDuePickerOpen(false);
          void onDueDate(date);
        }}
        onClose={() => setDuePickerOpen(false)}
      />
    </>
  );
});

const styles = StyleSheet.create({
  bar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 10,
    paddingVertical: 8,
    minHeight: 52,
    zIndex: 12,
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
  confirmGroup: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  confirmBtn: {
    minHeight: 36,
    paddingHorizontal: 10,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  iconAction: {
    width: 40,
    height: 40,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  modalBackdrop: {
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
  sheetList: {
    maxHeight: 280,
  },
  sheetRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});

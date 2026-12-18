import * as Haptics from 'expo-haptics';
import { Calendar, Check, Clock, Tag } from 'lucide-react-native';
import React from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { HairlineDivider } from '@/surfaces';
import type {
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
} from '@/synthetic';
import { useTheme } from '@/theme';

import { getSubtaskProgress, getTaskPriorityMeta } from './types';

export interface TaskDetailPaneProps {
  readonly task: SyntheticTask;
  readonly columns: readonly SyntheticTaskColumn[];
  readonly onToggleComplete: (taskId: string) => void;
  readonly onMoveToColumn: (taskId: string, columnId: SyntheticTaskColumnId) => void;
  readonly onToggleSubtask: (taskId: string, subtaskId: string) => void;
}

/**
 * Task detail inspector shown in the right pane on 2-pane tablets (List view)
 * and as a full detail view on 1-pane phones and narrow tablets.
 */
export function TaskDetailPane({
  task,
  columns,
  onToggleComplete,
  onMoveToColumn,
  onToggleSubtask,
}: TaskDetailPaneProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, spacing, surfaceMetrics, typography } = theme;

  const isDone = task.column_id === 'done';
  const priorityMeta = getTaskPriorityMeta(task.priority);
  const subtaskProgress = getSubtaskProgress(task);
  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const chipRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  const priorityColor =
    priorityMeta?.tone === 'err'
      ? colors.statusErr
      : priorityMeta?.tone === 'warn'
        ? colors.statusWarn
        : colors.textMuted;

  return (
    <ScrollView
      testID="task-detail-pane"
      style={{ flex: 1, backgroundColor: colors.bgCanvas }}
      contentContainerStyle={{
        padding: surfaceMetrics.contentPaddingHorizontal,
        paddingBottom: spacing.xxxl,
        gap: spacing.lg,
      }}
      showsVerticalScrollIndicator={false}
    >
      {/* Top status bar: complete toggle, ref, priority */}
      <View style={styles.topRow}>
        <Pressable
          testID="task-detail-complete-button"
          onPress={() => {
            void Haptics.selectionAsync().catch(() => undefined);
            onToggleComplete(task.id);
          }}
          accessibilityRole="checkbox"
          accessibilityLabel={isDone ? 'Mark incomplete' : 'Mark complete'}
          accessibilityState={{ checked: isDone }}
          style={({ pressed }) => [
            styles.completeBtn,
            {
              borderRadius: controlRadius,
              borderColor: isDone ? colors.accent : colors.borderStrong,
              backgroundColor: isDone
                ? colors.accent
                : pressed
                  ? colors.bgHover
                  : colors.bgElevated,
            },
          ]}
        >
          <Check
            size={14}
            color={isDone ? colors.accentFg : colors.textSecondary}
            strokeWidth={2.4}
          />
          <Text
            style={[
              typography.caption,
              { color: isDone ? colors.accentFg : colors.textPrimary },
            ]}
          >
            {isDone ? 'Completed' : 'Mark done'}
          </Text>
        </Pressable>

        <View style={styles.refCluster}>
          {priorityMeta ? (
            <View
              style={[
                styles.metaPill,
                {
                  borderRadius: chipRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.micro, { color: priorityColor }]}>
                {priorityMeta.label}
              </Text>
            </View>
          ) : null}
          <Text style={[typography.monoSmall, styles.tabular, { color: colors.textMuted }]}>
            {task.ref}
          </Text>
        </View>
      </View>

      {/* Title & description */}
      <View style={{ gap: spacing.sm }}>
        <Text
          testID="task-detail-title"
          accessibilityRole="header"
          style={[
            typography.title,
            {
              color: isDone ? colors.textMuted : colors.textPrimary,
              textDecorationLine: isDone ? 'line-through' : 'none',
            },
          ]}
        >
          {task.title}
        </Text>
        <Text style={[typography.body, { color: colors.textSecondary }]}>
          {task.description}
        </Text>
      </View>

      {/* Blocked / waiting surface callout */}
      {task.is_blocked && task.waiting_on ? (
        <View
          testID="task-detail-waiting"
          style={[
            styles.waitingBox,
            {
              backgroundColor: colors.waitingSurface,
              borderColor: colors.borderHairline,
              borderRadius: controlRadius,
              padding: spacing.md,
            },
          ]}
        >
          <Clock size={15} color={colors.statusWarn} strokeWidth={2} />
          <View style={styles.waitingCopy}>
            <Text style={[typography.caption, { color: colors.statusWarn }]}>
              Waiting on
            </Text>
            <Text style={[typography.secondary, { color: colors.textPrimary }]}>
              {task.waiting_on}
            </Text>
          </View>
        </View>
      ) : null}

      <HairlineDivider />

      {/* Column / status mover */}
      <View style={{ gap: spacing.sm }}>
        <Text style={[typography.caption, { color: colors.textMuted }]}>STATUS</Text>
        <View style={styles.columnSwitcher}>
          {columns.map((col) => {
            const isCurrent = task.column_id === col.id;
            return (
              <Pressable
                key={col.id}
                testID={`task-detail-column-${col.id}`}
                onPress={() => {
                  if (!isCurrent) {
                    void Haptics.selectionAsync().catch(() => undefined);
                    onMoveToColumn(task.id, col.id);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={`Move to ${col.title}`}
                accessibilityState={{ selected: isCurrent }}
                style={({ pressed }) => [
                  styles.columnChip,
                  {
                    borderRadius: controlRadius,
                    borderColor: isCurrent ? colors.selectionBorder : colors.borderHairline,
                    backgroundColor: isCurrent
                      ? colors.selectionBg
                      : pressed
                        ? colors.bgHover
                        : colors.bgElevated,
                  },
                ]}
              >
                <Text
                  style={[
                    typography.caption,
                    { color: isCurrent ? colors.accentText : colors.textSecondary },
                  ]}
                >
                  {col.title}
                </Text>
              </Pressable>
            );
          })}
        </View>
      </View>

      {/* Metadata strip: list, due date, tags */}
      <View style={styles.metadataGrid}>
        <View style={styles.metaField}>
          <Text style={[typography.micro, { color: colors.textMuted }]}>LIST</Text>
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            {task.list_name}
          </Text>
        </View>

        <View style={styles.metaField}>
          <Text style={[typography.micro, { color: colors.textMuted }]}>DUE</Text>
          <View style={styles.dueInline}>
            <Calendar size={13} color={colors.textMuted} strokeWidth={1.9} />
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {task.due_label ?? 'No due date'}
            </Text>
          </View>
        </View>
      </View>

      {task.tags.length > 0 ? (
        <View style={{ gap: spacing.xs + 2 }}>
          <Text style={[typography.micro, { color: colors.textMuted }]}>TAGS</Text>
          <View style={styles.tagsWrap}>
            {task.tags.map((tag) => (
              <View
                key={tag}
                style={[
                  styles.tagChip,
                  {
                    borderRadius: chipRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.badgeBg,
                  },
                ]}
              >
                <Tag size={11} color={colors.textMuted} strokeWidth={1.9} />
                <Text style={[typography.micro, { color: colors.badgeText }]}>{tag}</Text>
              </View>
            ))}
          </View>
        </View>
      ) : null}

      {/* Interactive subtasks */}
      {task.subtasks.length > 0 ? (
        <>
          <HairlineDivider />
          <View style={{ gap: spacing.sm }}>
            <View style={styles.subtaskHeader}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                SUBTASKS
              </Text>
              {subtaskProgress ? (
                <Text
                  testID="task-detail-subtask-count"
                  style={[
                    typography.monoSmall,
                    styles.tabular,
                    { color: colors.textMuted },
                  ]}
                >
                  {subtaskProgress.label}
                </Text>
              ) : null}
            </View>

            <View style={{ gap: spacing.xs }}>
              {task.subtasks.map((subtask) => (
                <Pressable
                  key={subtask.id}
                  testID={`task-subtask-${subtask.id}`}
                  onPress={() => {
                    void Haptics.selectionAsync().catch(() => undefined);
                    onToggleSubtask(task.id, subtask.id);
                  }}
                  accessibilityRole="checkbox"
                  accessibilityLabel={subtask.title}
                  accessibilityState={{ checked: subtask.completed }}
                  style={({ pressed }) => [
                    styles.subtaskRow,
                    {
                      borderRadius: chipRadius,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      borderColor: colors.borderHairline,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.subtaskCheck,
                      {
                        borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sm,
                        borderColor: subtask.completed
                          ? colors.accent
                          : colors.borderStrong,
                        backgroundColor: subtask.completed
                          ? colors.accent
                          : 'transparent',
                      },
                    ]}
                  >
                    {subtask.completed ? (
                      <Check size={11} color={colors.accentFg} strokeWidth={2.5} />
                    ) : null}
                  </View>
                  <Text
                    style={[
                      typography.secondary,
                      styles.subtaskLabel,
                      {
                        color: subtask.completed
                          ? colors.textMuted
                          : colors.textPrimary,
                        textDecorationLine: subtask.completed ? 'line-through' : 'none',
                      },
                    ]}
                  >
                    {subtask.title}
                  </Text>
                </Pressable>
              ))}
            </View>
          </View>
        </>
      ) : null}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  topRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 10,
  },
  completeBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    minHeight: 36,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
  },
  refCluster: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  metaPill: {
    borderWidth: 1,
    paddingHorizontal: 7,
    paddingVertical: 2,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  waitingBox: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    borderWidth: 1,
  },
  waitingCopy: {
    flex: 1,
    gap: 2,
  },
  columnSwitcher: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  columnChip: {
    minHeight: 34,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  metadataGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 20,
  },
  metaField: {
    gap: 3,
    minWidth: 120,
  },
  dueInline: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
  tagsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  tagChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 8,
    paddingVertical: 3,
  },
  subtaskHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  subtaskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 9,
  },
  subtaskCheck: {
    width: 18,
    height: 18,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  subtaskLabel: {
    flex: 1,
  },
});

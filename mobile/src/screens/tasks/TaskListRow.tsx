import * as Haptics from 'expo-haptics';
import { Calendar, Check, CheckSquare, Clock } from 'lucide-react-native';
import React from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { SurfaceRow } from '@/surfaces';
import type { SyntheticTask } from '@/synthetic';
import { useTheme } from '@/theme';

import { getSubtaskProgress, getTaskPriorityMeta } from './types';

export interface TaskListRowProps {
  readonly task: SyntheticTask;
  readonly selected: boolean;
  readonly isLast: boolean;
  readonly onSelect: (taskId: string) => void;
  readonly onToggleComplete: (taskId: string) => void;
}

/**
 * Interactive task list row with checkbox completion toggle, priority badge,
 * due date, list/tag pills, blocked state, and subtask progress.
 */
export function TaskListRow({
  task,
  selected,
  isLast,
  onSelect,
  onToggleComplete,
}: TaskListRowProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const isDone = task.column_id === 'done';
  const priorityMeta = getTaskPriorityMeta(task.priority);
  const subtaskProgress = getSubtaskProgress(task);
  const pillRadius = effectiveSurface === 'flat' ? radii.xs : radii.sm;

  const priorityColor =
    priorityMeta?.tone === 'err'
      ? colors.statusErr
      : priorityMeta?.tone === 'warn'
        ? colors.statusWarn
        : colors.textMuted;

  const isDueToday = Boolean(task.due_label?.startsWith('Today'));

  const rowBackgroundOverride =
    !selected && task.is_blocked
      ? { backgroundColor: colors.waitingSurface }
      : !selected && effectiveSurface === 'flat'
        ? { backgroundColor: colors.bgSidebar }
        : undefined;

  return (
    <SurfaceRow
      testID={`task-list-row-${task.id}`}
      selected={selected}
      isLast={isLast}
      accessibilityLabel={`${task.title}, ${isDone ? 'Completed' : 'Open'}`}
      onPress={() => onSelect(task.id)}
      style={rowBackgroundOverride}
    >
      <View style={styles.rowLayout}>
        <Pressable
          testID={`task-checkbox-${task.id}`}
          onPress={(event) => {
            event.stopPropagation();
            void Haptics.selectionAsync().catch(() => undefined);
            onToggleComplete(task.id);
          }}
          hitSlop={10}
          accessibilityRole="checkbox"
          accessibilityLabel={
            isDone ? `Mark ${task.title} incomplete` : `Complete ${task.title}`
          }
          accessibilityState={{ checked: isDone }}
          style={[
            styles.checkbox,
            {
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.pill,
              borderColor: isDone ? colors.accent : colors.borderStrong,
              backgroundColor: isDone ? colors.accent : 'transparent',
            },
          ]}
        >
          {isDone ? <Check size={12} color={colors.accentFg} strokeWidth={2.6} /> : null}
        </Pressable>

        <View style={styles.content}>
          <View style={styles.titleRow}>
            <Text
              numberOfLines={2}
              style={[
                typography.bodyMedium,
                styles.titleText,
                {
                  color: isDone ? colors.textMuted : colors.textPrimary,
                  textDecorationLine: isDone ? 'line-through' : 'none',
                },
              ]}
            >
              {task.title}
            </Text>
            <Text
              style={[
                typography.monoSmall,
                styles.tabular,
                { color: colors.textMuted },
              ]}
            >
              {task.ref}
            </Text>
          </View>

          <View style={styles.metaRow}>
            {priorityMeta ? (
              <View
                testID={`task-priority-${task.id}`}
                style={[
                  styles.pill,
                  {
                    borderRadius: pillRadius,
                    borderColor: colors.borderHairline,
                    backgroundColor: colors.bgSubtle,
                  },
                ]}
              >
                <Text style={[typography.micro, { color: priorityColor }]}>
                  {priorityMeta.shortLabel}
                </Text>
              </View>
            ) : null}

            {task.due_label ? (
              <View style={styles.inlineMeta}>
                <Calendar
                  size={11}
                  color={isDueToday && !isDone ? colors.accentText : colors.textMuted}
                  strokeWidth={2}
                />
                <Text
                  style={[
                    typography.micro,
                    styles.tabular,
                    {
                      color: isDueToday && !isDone ? colors.accentText : colors.textMuted,
                    },
                  ]}
                >
                  {task.due_label}
                </Text>
              </View>
            ) : null}

            <View
              style={[
                styles.pill,
                {
                  borderRadius: pillRadius,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.badgeBg,
                },
              ]}
            >
              <Text style={[typography.micro, { color: colors.badgeText }]}>
                {task.list_name}
              </Text>
            </View>

            {task.tags.slice(0, 2).map((tag) => (
              <Text
                key={tag}
                style={[typography.micro, { color: colors.textMuted }]}
              >
                {`#${tag}`}
              </Text>
            ))}

            {subtaskProgress ? (
              <View
                testID={`task-subtask-progress-${task.id}`}
                style={styles.inlineMeta}
              >
                <CheckSquare size={11} color={colors.textMuted} strokeWidth={2} />
                <Text
                  style={[
                    typography.monoSmall,
                    styles.tabular,
                    { color: colors.textMuted },
                  ]}
                >
                  {subtaskProgress.label}
                </Text>
              </View>
            ) : null}

            {task.is_blocked ? (
              <View style={styles.inlineMeta}>
                <Clock size={11} color={colors.statusWarn} strokeWidth={2} />
                <Text style={[typography.micro, { color: colors.statusWarn }]}>
                  Waiting
                </Text>
              </View>
            ) : null}
          </View>
        </View>
      </View>
    </SurfaceRow>
  );
}

const styles = StyleSheet.create({
  rowLayout: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  checkbox: {
    width: 20,
    height: 20,
    marginTop: 1,
    borderWidth: 1.75,
    alignItems: 'center',
    justifyContent: 'center',
    flexShrink: 0,
  },
  content: {
    flex: 1,
    minWidth: 0,
    gap: 5,
  },
  titleRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    justifyContent: 'space-between',
    gap: 8,
  },
  titleText: {
    flex: 1,
  },
  tabular: {
    fontVariant: ['tabular-nums'],
  },
  metaRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: 6,
  },
  pill: {
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 1,
  },
  inlineMeta: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 3,
  },
});

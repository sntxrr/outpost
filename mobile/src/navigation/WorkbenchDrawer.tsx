import { Check, Clock, X } from 'lucide-react-native';
import React, { useState } from 'react';
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from 'react-native';

import { shadowTokenToStyle } from '../surfaces';
import { syntheticWorkbench } from '../synthetic';
import { useTheme } from '../theme';

export interface WorkbenchDrawerProps {
  readonly onClose: () => void;
}

/**
 * Tablet-only Workbench side drawer (available from 768pt per ADR-0035).
 * Houses a live prototype Scratchpad, focus tasks, and upcoming events beside the active App.
 */
export function WorkbenchDrawer({ onClose }: WorkbenchDrawerProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, shadows, spacing, radii, typography, surfaceMetrics } = theme;

  const [scratchpad, setScratchpad] = useState(syntheticWorkbench.scratchpad);
  const [completedIds, setCompletedIds] = useState<ReadonlySet<string>>(() => new Set());

  const toggleTask = (taskId: string) => {
    setCompletedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) {
        next.delete(taskId);
      } else {
        next.add(taskId);
      }
      return next;
    });
  };

  const isInsetDrawer = effectiveSurface === 'inset' || effectiveSurface === 'hybrid';

  return (
    <View
      testID="workbench-drawer"
      accessibilityLabel="Workbench"
      style={[
        styles.drawer,
        isInsetDrawer
          ? [
              {
                backgroundColor: colors.bgCanvas,
                top: surfaceMetrics.workSurfaceMargin,
                right: surfaceMetrics.workSurfaceMargin,
                bottom: surfaceMetrics.workSurfaceMargin,
                borderRadius: surfaceMetrics.workSurfaceRadius,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ]
          : [
              {
                backgroundColor: colors.bgSidebar,
                top: 0,
                right: 0,
                bottom: 0,
                borderLeftWidth: 1,
                borderLeftColor: colors.borderStrong,
              },
              shadowTokenToStyle(shadows.shadowOverlay),
            ],
      ]}
    >
      <View
        style={[
          styles.drawerInner,
          isInsetDrawer && {
            borderRadius: surfaceMetrics.workSurfaceRadius,
            overflow: 'hidden',
          },
        ]}
      >
        <View
        style={[
          styles.header,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: spacing.lg,
          },
        ]}
      >
        <Text style={[typography.heading, { color: colors.textPrimary }]}>
          Workbench
        </Text>
        <Pressable
          testID="workbench-close-button"
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel="Close Workbench"
          style={({ pressed }) => [
            styles.closeButton,
            { borderRadius: radii.sm },
            pressed && { backgroundColor: colors.bgHover },
          ]}
        >
          <X size={18} color={colors.textSecondary} />
        </Pressable>
      </View>

      <ScrollView
        contentContainerStyle={[styles.content, { padding: spacing.lg, gap: spacing.lg }]}
        showsVerticalScrollIndicator={false}
      >
        <View style={styles.block}>
          <Text style={[typography.caption, styles.sectionHeading, { color: colors.textMuted }]}>
            SCRATCHPAD
          </Text>
          <TextInput
            testID="workbench-scratchpad-input"
            value={scratchpad}
            onChangeText={setScratchpad}
            multiline
            textAlignVertical="top"
            accessibilityLabel="Scratchpad"
            placeholder="Jot down quick notes..."
            placeholderTextColor={colors.textMuted}
            style={[
              typography.body,
              styles.scratchpadInput,
              {
                color: colors.textPrimary,
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.md,
                padding: spacing.md,
              },
            ]}
          />
        </View>

        <View style={styles.block}>
          <Text style={[typography.caption, styles.sectionHeading, { color: colors.textMuted }]}>
            IN PROGRESS
          </Text>
          <View style={styles.listGap}>
            {syntheticWorkbench.focus_tasks.map((task) => {
              const checked = completedIds.has(task.id);
              return (
                <Pressable
                  key={task.id}
                  onPress={() => toggleTask(task.id)}
                  accessibilityRole="checkbox"
                  accessibilityLabel={task.title}
                  accessibilityState={{ checked }}
                  style={({ pressed }) => [
                    styles.taskItem,
                    {
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.md,
                    },
                  ]}
                >
                  <View
                    style={[
                      styles.checkbox,
                      {
                        borderColor: checked ? colors.accent : colors.borderStrong,
                        backgroundColor: checked ? colors.accent : 'transparent',
                      },
                    ]}
                  >
                    {checked ? <Check size={12} color={colors.accentFg} strokeWidth={2.5} /> : null}
                  </View>
                  <View style={styles.taskTextWrap}>
                    <Text
                      numberOfLines={2}
                      style={[
                        typography.secondary,
                        {
                          color: checked ? colors.textMuted : colors.textPrimary,
                          textDecorationLine: checked ? 'line-through' : 'none',
                        },
                      ]}
                    >
                      {task.title}
                    </Text>
                    {task.due_label ? (
                      <Text style={[typography.micro, { color: colors.textMuted }]}>
                        {task.due_label}
                      </Text>
                    ) : null}
                  </View>
                </Pressable>
              );
            })}
          </View>
        </View>

        <View style={styles.block}>
          <Text style={[typography.caption, styles.sectionHeading, { color: colors.textMuted }]}>
            UP NEXT
          </Text>
          <View style={styles.listGap}>
            {syntheticWorkbench.upcoming_events.map((event) => (
              <View
                key={event.id}
                style={[
                  styles.eventItem,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.md,
                  },
                ]}
              >
                <View style={styles.eventTimeRow}>
                  <Clock size={12} color={colors.accentText} />
                  <Text style={[typography.monoSmall, { color: colors.accentText }]}>
                    {event.display_time}
                  </Text>
                </View>
                <Text
                  numberOfLines={2}
                  style={[typography.bodyMedium, { color: colors.textPrimary }]}
                >
                  {event.summary}
                </Text>
                {event.location ? (
                  <Text
                    numberOfLines={1}
                    style={[typography.micro, { color: colors.textMuted }]}
                  >
                    {event.location}
                  </Text>
                ) : null}
              </View>
            ))}
          </View>
        </View>
      </ScrollView>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  drawer: {
    position: 'absolute',
    width: 288,
    minHeight: 0,
    zIndex: 25,
  },
  drawerInner: {
    flex: 1,
    minHeight: 0,
  },
  header: {
    height: 48,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    borderBottomWidth: 1,
  },
  closeButton: {
    width: 36,
    height: 36,
    alignItems: 'center',
    justifyContent: 'center',
  },
  content: {
    flexGrow: 1,
  },
  block: {
    gap: 8,
  },
  sectionHeading: {
    letterSpacing: 0.6,
  },
  scratchpadInput: {
    minHeight: 96,
    borderWidth: 1,
  },
  listGap: {
    gap: 8,
  },
  taskItem: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    padding: 10,
    borderWidth: 1,
  },
  checkbox: {
    width: 18,
    height: 18,
    borderRadius: 4,
    borderWidth: 1.5,
    alignItems: 'center',
    justifyContent: 'center',
    marginTop: 1,
  },
  taskTextWrap: {
    flex: 1,
    gap: 2,
  },
  eventItem: {
    padding: 10,
    borderWidth: 1,
    gap: 3,
  },
  eventTimeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
  },
});

import React from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { useResponsiveLayout } from '../../src/layout';
import { SurfaceRow, SurfaceSection, WorkSurface } from '../../src/surfaces';
import { syntheticTaskColumns, syntheticTasks } from '../../src/synthetic';
import { useTheme } from '../../src/theme';

/**
 * Starter Tasks shell on synthetic data (replaced with full Tasks list + tablet Board in #1030).
 */
export default function TasksTabScreen() {
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, spacing, typography } = theme;

  return (
    <WorkSurface testID="tasks-screen">
      <ScrollView
        contentContainerStyle={{ paddingBottom: spacing.xxl }}
        showsVerticalScrollIndicator={false}
      >
        <View
          style={[
            styles.metaBar,
            {
              paddingHorizontal: theme.surfaceMetrics.contentPaddingHorizontal,
              borderBottomColor: colors.borderHairline,
            },
          ]}
        >
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            {layout.canShowTasksBoard
              ? 'Tablet Board available (>= 768pt) · Synthetic data'
              : 'Task list view · Synthetic data'}
          </Text>
        </View>

        {syntheticTaskColumns.map((column) => {
          const items = syntheticTasks.filter((t) => t.column_id === column.id);
          return (
            <SurfaceSection key={column.id} title={`${column.title} (${items.length})`}>
              {items.map((task, idx) => (
                <SurfaceRow
                  key={task.id}
                  isLast={idx === items.length - 1}
                  accessibilityLabel={task.title}
                >
                  <View style={styles.taskRow}>
                    <Text
                      numberOfLines={2}
                      style={[
                        typography.bodyMedium,
                        styles.taskTitle,
                        {
                          color:
                            task.column_id === 'done'
                              ? colors.textMuted
                              : colors.textPrimary,
                          textDecorationLine:
                            task.column_id === 'done' ? 'line-through' : 'none',
                        },
                      ]}
                    >
                      {task.title}
                    </Text>
                    <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
                      {task.due_label ?? task.ref}
                    </Text>
                  </View>
                </SurfaceRow>
              ))}
            </SurfaceSection>
          );
        })}
      </ScrollView>
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  metaBar: {
    minHeight: 40,
    justifyContent: 'center',
    borderBottomWidth: 1,
  },
  taskRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  taskTitle: {
    flex: 1,
  },
});

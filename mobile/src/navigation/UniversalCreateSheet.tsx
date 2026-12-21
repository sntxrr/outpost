import type { OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import {
  CalendarPlus,
  LayoutTemplate,
  Mail,
  NotebookPen,
  SquareCheck,
  SquarePen,
  Upload,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useContext } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import { useOptionalCoreRuntime } from '@/core';
import { requestNotesCreate } from '@/screens/notes/notes-create-actions';
import { useTaskPreferencesQuery } from '@/screens/tasks/tasks-queries';
import { SwipeDismissSheet, SwipeDismissSheetScrollView } from '@/surfaces/SwipeDismissSheet';
import { useTheme } from '@/theme';

import type { ShellRouteId } from './apps';
import { openComposer } from './composer-bus';
import { requestAppCreate } from './universal-create';
import type { WorkbenchTab } from './workbench-helpers';

export type UniversalCreateActionId =
  | 'email'
  | 'event'
  | 'task'
  | 'note'
  | 'note-template'
  | 'scratchpad'
  | 'drive-upload';

interface UniversalCreateAction {
  readonly id: UniversalCreateActionId;
  readonly label: string;
  readonly icon: LucideIcon;
}

/** The Universal Create list, in web order. "New from template" needs a templates folder. */
export function buildUniversalCreateActions(options: {
  readonly templatesConfigured: boolean;
}): readonly UniversalCreateAction[] {
  return [
    { id: 'email', label: 'New Email', icon: Mail },
    { id: 'event', label: 'New Event', icon: CalendarPlus },
    { id: 'task', label: 'New Task', icon: SquareCheck },
    { id: 'note', label: 'New Note', icon: SquarePen },
    ...(options.templatesConfigured
      ? [{ id: 'note-template' as const, label: 'New from template', icon: LayoutTemplate }]
      : []),
    { id: 'scratchpad', label: 'Scratchpad', icon: NotebookPen },
    { id: 'drive-upload', label: 'Upload to Drive', icon: Upload },
  ];
}

export interface UniversalCreateRoutes {
  readonly navigateTo: (route: ShellRouteId) => void;
  /** Present on tablets that can show `Workbench`; opens it on a tab over the current App. */
  readonly openWorkbench: ((tab: WorkbenchTab) => void) | null;
}

/**
 * Starts a Universal Create action: Mail opens the composer over the current App, the
 * `Scratchpad` opens in tablet `Workbench` (or Notes on phones), and everything else
 * switches to its App and asks it to start creating.
 */
export function runUniversalCreateAction(id: UniversalCreateActionId, routes: UniversalCreateRoutes): void {
  switch (id) {
    case 'email':
      openComposer({ mode: 'new', source: 'other' });
      return;
    case 'event':
      routes.navigateTo('calendar');
      requestAppCreate('calendar');
      return;
    case 'task':
      routes.navigateTo('tasks');
      requestAppCreate('tasks');
      return;
    case 'note':
      routes.navigateTo('notes');
      requestNotesCreate({ kind: 'new-note' });
      return;
    case 'note-template':
      routes.navigateTo('notes');
      requestNotesCreate({ kind: 'new-from-template' });
      return;
    case 'scratchpad':
      if (routes.openWorkbench) {
        routes.openWorkbench('scratchpad');
        return;
      }
      routes.navigateTo('notes');
      requestNotesCreate({ kind: 'open-scratchpad' });
      return;
    case 'drive-upload':
      routes.navigateTo('drive');
      requestAppCreate('drive');
      return;
  }
}

export interface UniversalCreateSheetProps {
  readonly visible: boolean;
  readonly onDismiss: () => void;
  readonly routes: UniversalCreateRoutes;
  readonly testID?: string;
}

/** Long-press `+ New` sheet listing every create action across the six Apps. */
export function UniversalCreateSheet(props: UniversalCreateSheetProps) {
  const queryClient = useContext(QueryClientContext);
  if (!props.visible) {
    return null;
  }
  // Templates come from synced preferences, which need React Query.
  return queryClient ? <SheetWithPreferences {...props} /> : <SheetBody {...props} templatesConfigured={false} />;
}

function SheetWithPreferences(props: UniversalCreateSheetProps) {
  const core = useOptionalCoreRuntime();
  const apiClient: OutpostApiClient | null = core?.apiClient ?? null;
  const isOffline = core?.reachability.status === 'offline';
  // Offline, the last synced preferences (persisted with the query cache) still apply.
  const preferences = useTaskPreferencesQuery(apiClient, !isOffline);
  const templatesConfigured = Boolean(preferences.data?.notes_templates_folder_id);
  return <SheetBody {...props} templatesConfigured={templatesConfigured} />;
}

function SheetBody({
  visible,
  onDismiss,
  routes,
  templatesConfigured,
  testID = 'universal-create-sheet',
}: UniversalCreateSheetProps & { readonly templatesConfigured: boolean }) {
  const { theme } = useTheme();
  const { colors, spacing, typography, chromeMetrics } = theme;
  const actions = buildUniversalCreateActions({ templatesConfigured });

  const handlePress = (id: UniversalCreateActionId) => {
    void Haptics.selectionAsync().catch(() => undefined);
    // Close first so the next screen or sheet presents over a settled shell.
    onDismiss();
    runUniversalCreateAction(id, routes);
  };

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onDismiss}
      testID={testID}
      backdropAccessibilityLabel="Close create menu"
      tabletMaxWidth={420}
    >
      <Text
        accessibilityRole="header"
        style={[
          typography.micro,
          styles.title,
          { color: colors.textMuted, paddingHorizontal: spacing.md, paddingBottom: spacing.xs },
        ]}
      >
        Create
      </Text>
      {/* Scrolls when the sheet is shorter than the list (sideways phones, large text). */}
      <View accessibilityRole="menu" style={styles.menu}>
        <SwipeDismissSheetScrollView bounces={false} showsVerticalScrollIndicator={false}>
          {actions.map((action, index) => {
            const Icon = action.icon;
            return (
              <Pressable
                key={action.id}
                testID={`universal-create-${action.id}`}
                onPress={() => handlePress(action.id)}
                accessibilityRole="menuitem"
                accessibilityLabel={action.label}
                style={({ pressed }) => [
                  styles.row,
                  {
                    minHeight: chromeMetrics.touchTargetMin + 4,
                    paddingHorizontal: spacing.md,
                    backgroundColor: pressed ? colors.bgHover : 'transparent',
                    borderTopWidth: index === 0 ? 0 : chromeMetrics.hairlineWidth,
                    borderTopColor: colors.borderHairline,
                  },
                ]}
              >
                <Icon size={18} color={colors.textSecondary} strokeWidth={1.85} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>{action.label}</Text>
              </Pressable>
            );
          })}
        </SwipeDismissSheetScrollView>
      </View>
    </SwipeDismissSheet>
  );
}

const styles = StyleSheet.create({
  menu: {
    flexShrink: 1,
    minHeight: 0,
  },
  title: {
    textTransform: 'uppercase',
    letterSpacing: 0.6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});

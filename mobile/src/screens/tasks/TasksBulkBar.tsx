import type { OutpostApiClient } from '@outpost/api-client';
import * as Clipboard from 'expo-clipboard';
import {
  Archive,
  ArrowRightLeft,
  Calendar,
  CalendarX2,
  Check,
  Clock,
  Copy,
  CornerDownRight,
  CornerLeftUp,
  Flag,
  Hourglass,
  RotateCcw,
  Search,
  Sun,
  Tag,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { memo, useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';

import {
  CalendarDatePickerModal,
  getDeviceTimeZone,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import type { TaskWaitingOnInputPayload } from '@/queue';
import {
  ActionSheet,
  BulkActionBar,
  SingleLineSearchInput,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  showToast,
  type ActionSheetAction,
  type BulkActionItem,
} from '@/surfaces';
import { normalizeTagList, TagPicker, type SharedTag } from '@/tags';
import {
  chromeMetrics as designChromeMetrics,
  useTheme,
} from '@/theme';

import {
  TaskWaitingOnPicker,
  type TaskWaitingContactCandidate,
} from './TaskWaitingOnPicker';
import {
  buildTaskSnoozePresets,
  canNestTaskAsSubtask,
  isTaskEffectivelyDone,
  type TaskColumnResource,
  type TaskPriority,
  type TaskResource,
  type TaskWaitingOnResource,
} from './types';

export interface TasksBulkBarProps {
  readonly selectedTasks: readonly TaskResource[];
  /** Total selectable tasks in the active view (enables `Select all` while `selectedCount < totalCount`). */
  readonly totalCount?: number;
  /** All known tasks in the active workspace/view (for `Convert to subtask…` & `Waiting On` cycle guard). */
  readonly allTasks?: readonly TaskResource[];
  /** Known contacts for `Waiting On` `@Contact` suggestions & avatars. */
  readonly knownContacts?: readonly TaskWaitingContactCandidate[];
  readonly stages: readonly TaskColumnResource[];
  readonly today: string;
  readonly timezone?: string;
  readonly now?: () => Date;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly tagSuggestions?: readonly SharedTag[];
  readonly onSelectAll?: () => void;
  readonly onComplete?: () => void | Promise<void>;
  readonly onReopen?: () => void | Promise<void>;
  readonly onSnooze?: (dueDate: string, dueTime?: string) => void | Promise<void>;
  readonly onMove: (stage: TaskColumnResource) => void | Promise<void>;
  readonly onTag: (
    addTags: readonly string[],
    removeTags: readonly string[],
  ) => void | Promise<void>;
  readonly onPriority: (priority: TaskPriority) => void | Promise<void>;
  readonly onDueDate: (dueDate: string) => void | Promise<void>;
  readonly onArchive: () => void | Promise<void>;
  readonly onDelete: () => void | Promise<void>;
  readonly onAddWaitingOn?: (
    task: TaskResource,
    item: TaskWaitingOnInputPayload,
    optimisticMeta?: Partial<TaskWaitingOnResource>,
  ) => void | Promise<string | null | void>;
  readonly onRemoveWaitingOn?: (
    task: TaskResource,
    existing: TaskWaitingOnResource,
  ) => void | Promise<void>;
  readonly onCopyRef?: (task: TaskResource) => void | Promise<void>;
  readonly onConvertToSubtask?: (
    task: TaskResource,
    targetParent: TaskResource,
  ) => void | Promise<void>;
  readonly onPromoteToTask?: (task: TaskResource) => void | Promise<void>;
  readonly onShowNow?: (task: TaskResource) => void | Promise<void>;
  readonly onClear: () => void;
  readonly testID?: string;
}

type BulkSubSheet = 'move' | 'priority' | 'snooze' | 'convert-subtask' | null;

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

function getConvertSubtaskDisabledReason(
  task: TaskResource,
  eligibleParentCount: number,
  allTasks: readonly TaskResource[],
): string | null {
  if (task.has_recurrence || task.follow) {
    return "Repeating tasks can't be nested";
  }
  const hasEmbeddedSubtasks = (task.subtasks ?? []).some(
    (sub) => !sub.deleted_at && !sub.archived_at,
  );
  const hasChildInList = allTasks.some(
    (candidate) =>
      candidate.parent_id === task.id && !candidate.deleted_at && !candidate.archived_at,
  );
  if (hasEmbeddedSubtasks || hasChildInList) {
    return "Tasks with subtasks can't be nested";
  }
  if (eligibleParentCount === 0) {
    return 'No eligible parent tasks';
  }
  return null;
}

/**
 * Multi-select & single-select action tray for Tasks (#1214, ADR-0038):
 * - Built on shared `BulkActionBar` (respects `BottomChromeInsetProvider` with zero
 *   double `insets.bottom`, exposes `Select all`, and registers its height for `ToastHost`).
 * - Declarative `scope: 'single' | 'batch' | 'both'` action parity:
 *   - Primary: `Complete/Reopen`, `Move to Stage`, `Delete`
 *   - Overflow (`both`): `Snooze…`, `Tag…`, `Priority…`, `Due date…`, `Clear due date`, `Archive`
 *   - Single-select detail parity (`single`): `Waiting On…`, `Copy ref`, `Convert to subtask…` /
 *     `Promote to task`, and `Show now` (when provided).
 */
export const TasksBulkBar = memo(function TasksBulkBar({
  selectedTasks,
  totalCount,
  allTasks = EMPTY_TASKS,
  knownContacts = EMPTY_CONTACTS,
  stages,
  today,
  timezone: explicitTimezone,
  now,
  dateTimePrefs,
  apiClient = null,
  isOffline = false,
  busy = false,
  tagSuggestions,
  onSelectAll,
  onComplete,
  onReopen,
  onSnooze,
  onMove,
  onTag,
  onPriority,
  onDueDate,
  onArchive,
  onDelete,
  onAddWaitingOn,
  onRemoveWaitingOn,
  onCopyRef,
  onConvertToSubtask,
  onPromoteToTask,
  onShowNow,
  onClear,
  testID = 'tasks-bulk-bar',
}: TasksBulkBarProps) {
  const { theme, effectiveSurface } = useTheme();
  const { colors, radii, typography } = theme;

  const [subSheet, setSubSheet] = useState<BulkSubSheet>(null);
  const [tagPickerOpen, setTagPickerOpen] = useState(false);
  const [duePickerOpen, setDuePickerOpen] = useState(false);
  const [customSnoozePickerOpen, setCustomSnoozePickerOpen] = useState(false);
  const [waitingPickerOpen, setWaitingPickerOpen] = useState(false);
  const [subtaskSearch, setSubtaskSearch] = useState('');

  const count = selectedTasks.length;
  const singleTask = count === 1 ? selectedTasks[0]! : null;
  const timezone = explicitTimezone ?? dateTimePrefs?.timezone ?? getDeviceTimeZone();

  // Close single-only pickers if selection leaves single mode or changes task.
  useEffect(() => {
    if (!singleTask) {
      setWaitingPickerOpen(false);
      setSubSheet((prev) => (prev === 'convert-subtask' ? null : prev));
    }
  }, [singleTask?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const overLimit = count > 100;
  const canMove =
    !overLimit &&
    stages.length > 0 &&
    selectedTasks.every((task) => !task.parent_id);
  const allSelectedDone =
    count > 0 && selectedTasks.every((task) => isTaskEffectivelyDone(task, today));

  const commonTags = useMemo(
    () => computeCommonSelectedTags(selectedTasks),
    [selectedTasks],
  );
  const [optimisticTags, setOptimisticTags] = useState<string[] | null>(null);
  const displayedPickerTags = optimisticTags ?? commonTags;

  const eligibleParentTasks = useMemo(() => {
    if (!singleTask || singleTask.parent_id) {
      return EMPTY_TASKS;
    }
    return allTasks.filter((candidate) =>
      canNestTaskAsSubtask(singleTask, candidate, allTasks),
    );
  }, [allTasks, singleTask]);

  const filteredParentTasks = useMemo(() => {
    const q = subtaskSearch.trim().toLowerCase();
    if (!q) {
      return eligibleParentTasks;
    }
    return eligibleParentTasks.filter(
      (candidate) =>
        candidate.title.toLowerCase().includes(q) ||
        candidate.ref.toLowerCase().includes(q),
    );
  }, [eligibleParentTasks, subtaskSearch]);

  const convertSubtaskDisabledReason = useMemo(() => {
    if (!singleTask || singleTask.parent_id) {
      return null;
    }
    return getConvertSubtaskDisabledReason(
      singleTask,
      eligibleParentTasks.length,
      allTasks,
    );
  }, [allTasks, eligibleParentTasks.length, singleTask]);

  const handleCopyRef = useCallback(async () => {
    if (!singleTask?.ref) {
      return;
    }
    if (onCopyRef) {
      await onCopyRef(singleTask);
      return;
    }
    try {
      await Clipboard.setStringAsync(singleTask.ref);
      showToast({ message: `Copied ${singleTask.ref}` });
    } catch {
      showToast({ message: 'Could not copy task ref.', tone: 'error' });
    }
  }, [onCopyRef, singleTask]);

  const actions = useMemo<readonly BulkActionItem[]>(() => {
    const items: BulkActionItem[] = [];

    if (allSelectedDone ? onReopen : onComplete) {
      items.push({
        id: allSelectedDone ? 'reopen' : 'complete',
        scope: 'both',
        placement: 'primary',
        label: allSelectedDone ? 'Reopen' : 'Complete',
        accessibilityLabel: allSelectedDone
          ? `Reopen ${count} ${count === 1 ? 'task' : 'tasks'}`
          : `Complete ${count} ${count === 1 ? 'task' : 'tasks'}`,
        icon: allSelectedDone ? RotateCcw : Check,
        disabled: overLimit,
        testID: 'tasks-bulk-complete',
        onPress: () => (allSelectedDone ? onReopen?.() : onComplete?.()),
      });
    }

    items.push(
      {
        id: 'move',
        scope: 'both',
        placement: 'primary',
        label: 'Move to Stage',
        accessibilityLabel: 'Move to Stage',
        icon: ArrowRightLeft,
        disabled: !canMove,
        testID: 'tasks-bulk-move',
        onPress: () => setSubSheet('move'),
      },
      {
        id: 'delete',
        scope: 'both',
        placement: 'primary',
        label: count === 1 ? 'Delete task' : `Delete ${count} tasks`,
        accessibilityLabel: `Delete ${count} ${count === 1 ? 'task' : 'tasks'}`,
        icon: Trash2,
        tone: 'danger',
        disabled: overLimit,
        testID: 'tasks-bulk-delete',
        onPress: onDelete,
      },
    );

    if (onSnooze) {
      items.push({
        id: 'snooze',
        scope: 'both',
        placement: 'overflow',
        label: 'Snooze…',
        accessibilityLabel: 'Snooze selected tasks',
        icon: Clock,
        disabled: overLimit,
        testID: 'tasks-bulk-snooze',
        onPress: () => setSubSheet('snooze'),
      });
    }

    items.push(
      {
        id: 'tag',
        scope: 'both',
        placement: 'overflow',
        label: 'Tag…',
        accessibilityLabel: 'Tag selected tasks',
        icon: Tag,
        disabled: overLimit,
        testID: 'tasks-bulk-tag',
        onPress: () => {
          setOptimisticTags(null);
          setTagPickerOpen(true);
        },
      },
      {
        id: 'priority',
        scope: 'both',
        placement: 'overflow',
        label: 'Priority…',
        accessibilityLabel: 'Set priority',
        icon: Flag,
        disabled: overLimit,
        testID: 'tasks-bulk-more-priority',
        onPress: () => setSubSheet('priority'),
      },
      {
        id: 'due-date',
        scope: 'both',
        placement: 'overflow',
        label: 'Due date…',
        accessibilityLabel: 'Set due date',
        icon: Calendar,
        disabled: overLimit,
        testID: 'tasks-bulk-more-due',
        onPress: () => setDuePickerOpen(true),
      },
      {
        id: 'due-clear',
        scope: 'both',
        placement: 'overflow',
        label: 'Clear due date',
        accessibilityLabel: 'Clear due date',
        icon: CalendarX2,
        disabled: overLimit,
        testID: 'tasks-bulk-more-due-clear',
        onPress: () => onDueDate(''),
      },
      {
        id: 'archive',
        scope: 'both',
        placement: 'overflow',
        label: 'Archive',
        accessibilityLabel: 'Archive selected tasks',
        icon: Archive,
        disabled: overLimit,
        testID: 'tasks-bulk-more-archive',
        onPress: onArchive,
      },
    );

    // Single-select detail parity actions (ADR-0038 §3)
    if (singleTask) {
      if (onAddWaitingOn && onRemoveWaitingOn) {
        items.push({
          id: 'waiting-on',
          scope: 'single',
          placement: 'overflow',
          label: 'Waiting On…',
          accessibilityLabel: 'Edit Waiting On blockers',
          icon: Hourglass,
          testID: 'tasks-bulk-waiting-on',
          onPress: () => setWaitingPickerOpen(true),
        });
      }

      if (singleTask.ref) {
        items.push({
          id: 'copy-ref',
          scope: 'single',
          placement: 'overflow',
          label: 'Copy ref',
          detail: singleTask.ref,
          accessibilityLabel: `Copy task ref ${singleTask.ref}`,
          icon: Copy,
          testID: 'tasks-bulk-copy-ref',
          onPress: handleCopyRef,
        });
      }

      if (singleTask.parent_id && onPromoteToTask) {
        items.push({
          id: 'promote-task',
          scope: 'single',
          placement: 'overflow',
          label: 'Promote to task',
          accessibilityLabel: 'Promote subtask to top-level task',
          icon: CornerLeftUp,
          testID: 'tasks-bulk-promote-task',
          onPress: () => onPromoteToTask(singleTask),
        });
      } else if (!singleTask.parent_id && onConvertToSubtask) {
        items.push({
          id: 'convert-subtask',
          scope: 'single',
          placement: 'overflow',
          label: 'Convert to subtask…',
          detail: convertSubtaskDisabledReason ?? undefined,
          accessibilityLabel: 'Convert to subtask',
          icon: CornerDownRight,
          disabled: convertSubtaskDisabledReason !== null,
          testID: 'tasks-bulk-convert-subtask',
          onPress: () => {
            setSubtaskSearch('');
            setSubSheet('convert-subtask');
          },
        });
      }

      if (onShowNow) {
        items.push({
          id: 'show-now',
          scope: 'single',
          placement: 'overflow',
          label: 'Show now',
          accessibilityLabel: `Show ${singleTask.title} now`,
          icon: Sun,
          testID: 'tasks-bulk-show-now',
          onPress: () => onShowNow(singleTask),
        });
      }
    }

    return items;
  }, [
    allSelectedDone,
    canMove,
    convertSubtaskDisabledReason,
    count,
    handleCopyRef,
    onAddWaitingOn,
    onArchive,
    onComplete,
    onConvertToSubtask,
    onDelete,
    onDueDate,
    onPromoteToTask,
    onRemoveWaitingOn,
    onReopen,
    onShowNow,
    onSnooze,
    overLimit,
    singleTask,
  ]);

  const snoozePresets = useMemo(
    () =>
      subSheet === 'snooze'
        ? buildTaskSnoozePresets({
            today,
            now: now ? now() : new Date(),
            timezone,
            timeFormat: dateTimePrefs?.timeFormat ?? '12h',
            dateFormat: dateTimePrefs?.dateFormat,
            taskDueDate: singleTask?.due_date,
            taskDueTime: singleTask?.due_time,
          })
        : [],
    [
      dateTimePrefs?.dateFormat,
      dateTimePrefs?.timeFormat,
      now,
      singleTask?.due_date,
      singleTask?.due_time,
      subSheet,
      timezone,
      today,
    ],
  );

  const moveStageActions = useMemo<readonly ActionSheetAction[]>(
    () =>
      stages.map((stage) => ({
        id: stage.id,
        label: stage.name,
        accessibilityLabel: `Move to ${stage.name} Stage`,
        testID: `tasks-bulk-move-stage-${stage.id}`,
        onPress: () => onMove(stage),
      })),
    [onMove, stages],
  );

  const priorityActions = useMemo<readonly ActionSheetAction[]>(
    () =>
      PRIORITY_OPTIONS.map((opt) => ({
        id: opt.value,
        label: opt.label,
        accessibilityLabel: `Set priority ${opt.label}`,
        testID: `tasks-bulk-priority-${opt.value}`,
        onPress: () => onPriority(opt.value),
      })),
    [onPriority],
  );

  const snoozeActions = useMemo<readonly ActionSheetAction[]>(() => {
    const items: ActionSheetAction[] = snoozePresets.map((preset) => ({
      id: preset.id,
      label: preset.label,
      detail: preset.hint,
      disabled: Boolean(preset.disabled || !preset.dueDate),
      accessibilityLabel: `${preset.label}, ${preset.hint}`,
      testID: `tasks-bulk-snooze-preset-${preset.id}`,
      onPress: () => {
        if (preset.dueDate) {
          return onSnooze?.(preset.dueDate, preset.dueTime);
        }
        return undefined;
      },
    }));
    items.push({
      id: 'custom',
      label: 'Custom…',
      detail: 'Pick a date',
      accessibilityLabel: 'Custom snooze date',
      testID: 'tasks-bulk-snooze-preset-custom',
      onPress: () => setCustomSnoozePickerOpen(true),
    });
    return items;
  }, [onSnooze, snoozePresets]);

  if (count === 0) {
    return null;
  }

  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;

  return (
    <>
      <BulkActionBar
        testID={testID}
        selectedCount={count}
        totalCount={totalCount}
        actions={actions}
        onClear={onClear}
        onSelectAll={onSelectAll}
        maxPrimaryActions={3}
        busy={busy}
        itemLabel={{ singular: 'task', plural: 'tasks' }}
        subtitle={overLimit ? 'Max 100' : null}
        subtitleTone="danger"
        overflowTitle="More actions"
        overflowAccessibilityLabel="More bulk actions"
      />

      {/* Move to Stage ActionSheet */}
      <ActionSheet
        visible={subSheet === 'move'}
        title="Move to Stage"
        actions={moveStageActions}
        onDismiss={() => setSubSheet(null)}
        tabletMaxWidth={360}
        backdropAccessibilityLabel="Close Move to Stage"
        testID="tasks-bulk-move-sheet"
      />

      {/* Priority ActionSheet */}
      <ActionSheet
        visible={subSheet === 'priority'}
        title="Set priority"
        actions={priorityActions}
        onDismiss={() => setSubSheet(null)}
        tabletMaxWidth={360}
        backdropAccessibilityLabel="Close Set priority"
        testID="tasks-bulk-priority-sheet"
      />

      {/* Bulk / Single Snooze ActionSheet */}
      <ActionSheet
        visible={subSheet === 'snooze' && !customSnoozePickerOpen}
        title={singleTask ? `Snooze · ${singleTask.title}` : `Snooze ${count} tasks`}
        actions={snoozeActions}
        onDismiss={() => setSubSheet(null)}
        tabletMaxWidth={380}
        backdropAccessibilityLabel="Close Snooze"
        testID="tasks-bulk-snooze-sheet"
      />

      {/* Convert to Subtask parent picker SwipeDismissSheet */}
      <SwipeDismissSheet
        visible={subSheet === 'convert-subtask' && singleTask !== null}
        onDismiss={() => setSubSheet(null)}
        tabletMaxWidth={400}
        backdropAccessibilityLabel="Close Convert to subtask"
        testID="tasks-bulk-convert-subtask-sheet"
        sheetTestID="tasks-bulk-convert-subtask-surface"
      >
        <View
          style={[
            styles.sheetHeader,
            { borderBottomColor: colors.borderHairline },
          ]}
        >
          <CornerDownRight size={16} color={colors.textSecondary} strokeWidth={2} />
          <Text
            accessibilityRole="header"
            numberOfLines={1}
            style={[typography.bodySemibold, styles.flexOne, { color: colors.textPrimary }]}
          >
            Convert to subtask of…
          </Text>
          <Pressable
            testID="tasks-bulk-convert-subtask-close"
            onPress={() => setSubSheet(null)}
            hitSlop={10}
            accessibilityRole="button"
            accessibilityLabel="Close Convert to subtask"
          >
            <X size={18} color={colors.textMuted} strokeWidth={2} />
          </Pressable>
        </View>

        <View
          style={[
            styles.searchBox,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: controlRadius,
            },
          ]}
        >
          <Search size={15} color={colors.textMuted} strokeWidth={2} />
          <SingleLineSearchInput
            testID="tasks-bulk-subtask-parent-search"
            value={subtaskSearch}
            onChangeText={setSubtaskSearch}
            placeholder="Filter parent tasks…"
            placeholderTextColor={colors.textMuted}
            style={[typography.body, { color: colors.textPrimary }]}
          />
        </View>

        <SwipeDismissSheetScrollView
          style={styles.sheetList}
          keyboardShouldPersistTaps="handled"
        >
          {filteredParentTasks.length === 0 ? (
            <View style={styles.emptyWrap}>
              <Text style={[typography.caption, { color: colors.textMuted }]}>
                No matching parent tasks.
              </Text>
            </View>
          ) : (
            filteredParentTasks.map((parent) => (
              <Pressable
                key={parent.id}
                testID={`tasks-bulk-subtask-parent-${parent.id}`}
                onPress={() => {
                  const target = singleTask;
                  setSubSheet(null);
                  if (target) {
                    void onConvertToSubtask?.(target, parent);
                  }
                }}
                accessibilityRole="button"
                accessibilityLabel={`Make subtask of ${parent.ref} ${parent.title}`}
                style={({ pressed }) => [
                  styles.sheetRow,
                  { backgroundColor: pressed ? colors.bgHover : 'transparent' },
                ]}
              >
                <Text style={[typography.monoSmall, { color: colors.textMuted }]}>
                  {parent.ref}
                </Text>
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, styles.flexOne, { color: colors.textPrimary }]}
                >
                  {parent.title}
                </Text>
              </Pressable>
            ))
          )}
        </SwipeDismissSheetScrollView>
      </SwipeDismissSheet>

      {/* Single-select Waiting On Picker sheet */}
      {waitingPickerOpen && singleTask && onAddWaitingOn && onRemoveWaitingOn ? (
        <TaskWaitingOnPicker
          task={singleTask}
          knownTasks={allTasks}
          knownContacts={knownContacts}
          apiClient={apiClient}
          isOffline={isOffline}
          timezone={timezone}
          pickerOpen={waitingPickerOpen}
          onPickerOpenChange={setWaitingPickerOpen}
          renderInlineSection={false}
          onAddWaitingOn={(item, meta) => onAddWaitingOn(singleTask, item, meta)}
          onRemoveWaitingOn={(existing) => onRemoveWaitingOn(singleTask, existing)}
        />
      ) : null}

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

      {/* Bulk Custom Snooze Date Picker */}
      <CalendarDatePickerModal
        visible={customSnoozePickerOpen}
        value={singleTask?.due_date ?? today}
        title="Snooze until"
        weekStart={dateTimePrefs?.weekStart}
        onSelect={(date) => {
          setCustomSnoozePickerOpen(false);
          setSubSheet(null);
          void onSnooze?.(date);
        }}
        onClose={() => {
          setCustomSnoozePickerOpen(false);
          setSubSheet(null);
        }}
      />
    </>
  );
});

const EMPTY_TASKS: readonly TaskResource[] = [];
const EMPTY_CONTACTS: readonly TaskWaitingContactCandidate[] = [];

const styles = StyleSheet.create({
  flexOne: {
    flex: 1,
    minWidth: 0,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 10,
    borderWidth: 1,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  sheetList: {
    maxHeight: 300,
    marginTop: 6,
  },
  sheetRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  emptyWrap: {
    paddingVertical: 20,
    alignItems: 'center',
  },
});

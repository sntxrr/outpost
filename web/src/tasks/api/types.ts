import type { ReactNode } from 'react';
import type { components } from '../../api/schema';

type SchemaTask = components['schemas']['TaskResource'];
type SchemaTaskWaitingOn = components['schemas']['TaskWaitingOnResource'];
type SchemaTasksPage = components['schemas']['PageTaskResource'];
type SchemaCompleteTask = components['schemas']['CompleteTaskResource'];

// TaskWaitingOnResource.kind keeps the v1.0.0 OpenAPI enum for oasdiff
// compatibility; servers advertising task_waiting_on_email also emit 'email'.
export type TaskWaitingOnKind = SchemaTaskWaitingOn['kind'] | 'email';
export type TaskWaitingOn = Omit<SchemaTaskWaitingOn, 'kind'> & {
  kind: TaskWaitingOnKind;
};
export type Task = Omit<SchemaTask, 'waiting_on' | 'subtasks'> & {
  waiting_on?: TaskWaitingOn[] | null;
  subtasks?: Task[] | null;
};
export type CreateTaskInput = components['schemas']['CreateTaskInputBody'];
export type TaskPatch = components['schemas']['UpdateTaskInputBody'];
export type TaskLink = components['schemas']['TaskLinkResource'];
export type TaskLinkInput = components['schemas']['TaskLinkInput'];
export type TaskLinkKind = TaskLink['kind'];
export type TaskWaitingOnInput = components['schemas']['TaskWaitingOnInput'];
export type ResolveTaskLinkResult = components['schemas']['ResolveTaskLinkResult'];
export type WorkspaceSearchResults = components['schemas']['WorkspaceSearchResults'];
export type TaskSearchHit = components['schemas']['TaskSearchHit'];
export type TaskSearchResults = components['schemas']['TaskSearchResults'];
export type TaskRecurrence = components['schemas']['TaskRecurrence'];
export type TaskRecurrenceInput = components['schemas']['TaskRecurrenceInput'];
export type TaskFollow = components['schemas']['TaskFollow'];
export type TaskFollowInput = components['schemas']['TaskFollowInput'];
export type TaskReminder = components['schemas']['TaskReminder'];
export type TaskReminderInput = components['schemas']['TaskReminderInput'];
export type TaskReminderItem = components['schemas']['TaskReminderItem'];
export type TasksPageResult = Omit<SchemaTasksPage, 'items'> & {
  items?: Task[] | null;
};
export type CompleteTaskResult = Omit<SchemaCompleteTask, 'waiting_on' | 'subtasks'> & {
  waiting_on?: TaskWaitingOn[] | null;
  subtasks?: Task[] | null;
};
export type ArchiveDoneResult = components['schemas']['ArchiveDoneResult'];
export type EmptyTrashResult = components['schemas']['EmptyTrashResult'];
export type BulkTasksInput = components['schemas']['BulkTasksInputBody'];
export type BulkTasksResult = components['schemas']['BulkTasksResult'];
export type TaskColumn = components['schemas']['ColumnResource'];
export type TaskTagCount = components['schemas']['TaskTagCount'];
export type TaskCounts = components['schemas']['CountsResource'];

export interface TaskCardSlotContext {
  task: Task;
  today: string;
}

/**
 * Extension slots so later Tasks tickets (Subtasks, Tags, Waiting On, Links,
 * Menus, Drag-and-Drop) plug into Board Cards without rewriting card.tsx.
 */
export interface TaskCardSlots {
  metaChips?: (ctx: TaskCardSlotContext) => ReactNode;
  tags?: (ctx: TaskCardSlotContext) => ReactNode;
  subtasks?: (ctx: TaskCardSlotContext) => ReactNode;
  footer?: (ctx: TaskCardSlotContext) => ReactNode;
  menu?: (ctx: TaskCardSlotContext) => ReactNode;
}

/** Extension slot descriptor for sections inside the Task dialog (T4+). */
export interface TaskDialogSectionSlot {
  id: string;
  column: 'main' | 'fields';
  render: (task: Task) => ReactNode;
}

/** Named extension slots inside the Task dialog for Schedule, Tags, Waiting On, and Links. */
export interface TaskDialogSlots {
  schedule?: (task: Task) => ReactNode;
  tags?: (task: Task) => ReactNode;
  waitingOn?: (task: Task) => ReactNode;
  links?: (task: Task) => ReactNode;
  recurrenceHistory?: (task: Task) => ReactNode;
  sections?: readonly TaskDialogSectionSlot[];
  menuItems?: readonly TaskMenuItemSlot[];
}

/** Extension slot descriptor for task context/dialog menu actions (T4+). */
export interface TaskMenuItemSlot {
  id: string;
  label: string;
  danger?: boolean;
  onSelect: (task: Task) => void;
}

/**
 * Structured extension hooks for later Tasks slices (Archive/Trash #585,
 * Snooze #586, Tags #589, Waiting On #590, Make subtask #591) so they plug into
 * the shared right-click menu, dialog menu, bulk bar, and keyboard shortcuts
 * without rewriting them.
 */
export interface TaskActionExtensions {
  onWaitingOn?: (task: Task) => void;
  renderSnoozeSubmenu?: (ctx: { task: Task; portalContainer?: HTMLElement | null }) => ReactNode;
  onSnooze?: (task: Task) => void;
  onAddTag?: (tasks: readonly Task[]) => void;
  onMakeSubtaskOf?: (task: Task) => void;
  onArchive?: (tasks: readonly Task[]) => void | Promise<boolean>;
  onUnarchive?: (task: Task) => void | Promise<boolean>;
  onDelete?: (tasks: readonly Task[]) => void | Promise<boolean>;
  renderBulkBarExtra?: (ctx: {
    selectedTasks: readonly Task[];
    busy: boolean;
    clearSelection: () => void;
  }) => ReactNode;
}

import type {
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
  SyntheticTaskList,
  SyntheticTaskPriority,
} from '@/synthetic';

export type TasksViewMode = 'list' | 'board';
export type TasksStatusFilter = 'all' | 'active' | 'high' | 'done';

export interface PriorityMeta {
  readonly label: string;
  readonly shortLabel: string;
  readonly tone: 'err' | 'warn' | 'muted';
}

export function resolvePriorityToneColor(
  tone: PriorityMeta['tone'] | undefined,
  colors: { readonly statusErr: string; readonly statusWarn: string; readonly textMuted: string },
): string {
  switch (tone) {
    case 'err':
      return colors.statusErr;
    case 'warn':
      return colors.statusWarn;
    default:
      return colors.textMuted;
  }
}

export function getTaskPriorityMeta(
  priority: SyntheticTaskPriority,
): PriorityMeta | null {
  switch (priority) {
    case 'high':
      return { label: 'High priority', shortLabel: 'High', tone: 'err' };
    case 'medium':
      return { label: 'Medium priority', shortLabel: 'Med', tone: 'warn' };
    case 'low':
      return { label: 'Low priority', shortLabel: 'Low', tone: 'muted' };
    case 'none':
      return null;
  }
}

export interface SubtaskProgress {
  readonly completed: number;
  readonly total: number;
  readonly label: string;
}

export function getSubtaskProgress(task: SyntheticTask): SubtaskProgress | null {
  if (task.subtasks.length === 0) {
    return null;
  }
  const completed = task.subtasks.filter((sub) => sub.completed).length;
  const total = task.subtasks.length;
  return {
    completed,
    total,
    label: `${completed}/${total}`,
  };
}

export function filterTasks(
  tasks: readonly SyntheticTask[],
  listFilter: string,
  statusFilter: TasksStatusFilter,
): readonly SyntheticTask[] {
  return tasks.filter((task) => {
    if (listFilter !== 'all' && task.list_id !== listFilter) {
      return false;
    }
    switch (statusFilter) {
      case 'all':
        return true;
      case 'active':
        return task.column_id !== 'done';
      case 'high':
        return task.priority === 'high' && task.column_id !== 'done';
      case 'done':
        return task.column_id === 'done';
    }
  });
}

export function getTaskListCounts(
  tasks: readonly SyntheticTask[],
  lists: readonly SyntheticTaskList[],
): Readonly<Record<string, number>> {
  const counts: Record<string, number> = {
    all: tasks.length,
  };
  for (const list of lists) {
    counts[list.id] = 0;
  }
  for (const task of tasks) {
    counts[task.list_id] = (counts[task.list_id] ?? 0) + 1;
  }
  return counts;
}

export function getOtherColumns(
  currentColumnId: SyntheticTaskColumnId,
  columns: readonly SyntheticTaskColumn[],
): readonly SyntheticTaskColumn[] {
  return columns.filter((col) => col.id !== currentColumnId);
}

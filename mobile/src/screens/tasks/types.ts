import type { components } from '@outpost/api-client';

import {
  addCivilDays,
  addCivilMonths,
  combineWallDateTime,
  diffCivilDays,
  formatWallDate,
  formatWallTime,
  instantToWallClock,
  isValidCivilDate,
  parseClockTime,
  resolveTimeZone,
  weekdayOfCivilDate,
  type CalendarDateTimePreferences,
  type CalendarTimeFormat,
} from '@/calendar-primitives';
import type {
  SyntheticTask,
  SyntheticTaskColumn,
  SyntheticTaskColumnId,
  SyntheticTaskList,
} from '@/synthetic';
import { normalizeTag } from '@/tags';

type SchemaTaskResource = components['schemas']['TaskResource'];
type SchemaTaskWaitingOnResource = components['schemas']['TaskWaitingOnResource'];
type SchemaTasksPageResource = components['schemas']['PageTaskResource'];
type SchemaCompleteTaskResource = components['schemas']['CompleteTaskResource'];

// TaskWaitingOnResource.kind keeps the v1.0.0 OpenAPI enum for oasdiff
// compatibility; servers advertising task_waiting_on_email also emit 'email'.
export type TaskWaitingOnKind = SchemaTaskWaitingOnResource['kind'] | 'email';
export type TaskWaitingOnResource = Omit<SchemaTaskWaitingOnResource, 'kind'> & {
  readonly kind: TaskWaitingOnKind;
};
export type TaskResource = Omit<SchemaTaskResource, 'waiting_on' | 'subtasks'> & {
  readonly waiting_on?: TaskWaitingOnResource[] | null;
  readonly subtasks?: TaskResource[] | null;
};
export type TaskColumnResource = components['schemas']['ColumnResource'];
export type TaskCountsResource = components['schemas']['CountsResource'];
export type TaskTagCountResource = components['schemas']['TaskTagCount'];
export type TasksPageResource = Omit<SchemaTasksPageResource, 'items'> & {
  readonly items?: TaskResource[] | null;
};
export type CompleteTaskResource = Omit<SchemaCompleteTaskResource, 'waiting_on' | 'subtasks'> & {
  readonly waiting_on?: TaskWaitingOnResource[] | null;
  readonly subtasks?: TaskResource[] | null;
};
export type BulkTasksResultResource = components['schemas']['BulkTasksResult'];
export type ArchiveDoneResultResource = components['schemas']['ArchiveDoneResult'];
export type TaskLinkResource = components['schemas']['TaskLinkResource'];
export type TaskFollowResource = components['schemas']['TaskFollow'];
export type TaskRecurrenceResource = components['schemas']['TaskRecurrence'];
export type TaskReminderResource = components['schemas']['TaskReminder'];
export type TaskReminderInputResource = components['schemas']['TaskReminderInput'];
export type ResolveTaskLinkResultResource = components['schemas']['ResolveTaskLinkResult'];
export type TaskPriority = TaskResource['priority'];
export type BulkTaskAction = 'move' | 'priority' | 'due_date' | 'tag' | 'archive' | 'delete';

export type TasksNavView = 'all' | 'today' | 'upcoming' | 'archive' | 'trash';
export type TasksViewMode = 'list' | 'board';
export type TaskListGroupBy = 'stage' | 'due' | 'priority' | 'tag' | 'none';
export type TaskListSortBy = 'manual' | 'due' | 'priority' | 'newest';

export interface TaskListPreferences {
  readonly groupBy: TaskListGroupBy;
  readonly sortBy: TaskListSortBy;
}

export const DEFAULT_TASK_LIST_PREFERENCES: TaskListPreferences = {
  groupBy: 'stage',
  sortBy: 'manual',
};

export const TASK_LIST_GROUP_BY_OPTIONS: readonly {
  readonly id: TaskListGroupBy;
  readonly label: string;
}[] = [
  { id: 'stage', label: 'Stage' },
  { id: 'due', label: 'Due date' },
  { id: 'priority', label: 'Priority' },
  { id: 'tag', label: 'Tag' },
  { id: 'none', label: 'None' },
];

export const TASK_LIST_SORT_BY_OPTIONS: readonly {
  readonly id: TaskListSortBy;
  readonly label: string;
}[] = [
  { id: 'manual', label: 'Manual' },
  { id: 'due', label: 'Due date' },
  { id: 'priority', label: 'Priority' },
  { id: 'newest', label: 'Newest' },
];

export function isTaskListGroupBy(value: unknown): value is TaskListGroupBy {
  return (
    value === 'stage' ||
    value === 'due' ||
    value === 'priority' ||
    value === 'tag' ||
    value === 'none'
  );
}

export function isTaskListSortBy(value: unknown): value is TaskListSortBy {
  return (
    value === 'manual' ||
    value === 'due' ||
    value === 'priority' ||
    value === 'newest'
  );
}

export interface TaskListSection {
  readonly key: string;
  readonly title: string;
  readonly stage?: TaskColumnResource;
  readonly collapsible?: boolean;
  readonly tone?: 'overdue';
  readonly hideHeader?: boolean;
  readonly data: readonly TaskResource[];
}

export interface ArchiveMonthGroup {
  readonly key: string;
  readonly label: string;
  readonly data: readonly TaskResource[];
}

export type TaskSnoozePresetId =
  | 'later_today'
  | 'tomorrow'
  | 'in_3_days'
  | 'next_week'
  | 'in_2_weeks'
  | 'next_month';

export interface TaskSnoozePreset {
  readonly id: TaskSnoozePresetId;
  readonly label: string;
  readonly dueDate: string | null;
  /** Defined only when this preset explicitly sets or updates `due_time` (e.g. Later today). */
  readonly dueTime?: string;
  readonly hint: string;
  readonly disabled?: boolean;
}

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

export function getTaskPriorityMeta(priority: TaskPriority): PriorityMeta | null {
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

type SubtaskProgressSource =
  | Pick<TaskResource, 'subtasks'>
  | Pick<SyntheticTask, 'subtasks'>;

export function getSubtaskProgress(
  task: SubtaskProgressSource,
  today?: string,
): SubtaskProgress | null {
  const subtasks = task.subtasks;
  if (!subtasks || subtasks.length === 0) {
    return null;
  }
  let completed = 0;
  for (const sub of subtasks) {
    if ('completed' in sub && typeof sub.completed === 'boolean') {
      if (sub.completed) {
        completed += 1;
      }
    } else if ('completed_at' in sub) {
      if (isTaskEffectivelyDone(sub as TaskResource, today ?? '')) {
        completed += 1;
      }
    }
  }
  const total = subtasks.length;
  return {
    completed,
    total,
    label: `${completed}/${total}`,
  };
}

export function isTaskEffectivelyDone(
  task: Pick<TaskResource, 'completed_at' | 'return_date'>,
  today: string,
): boolean {
  if (!task.completed_at) {
    return false;
  }
  if (task.return_date && today && task.return_date <= today) {
    return false;
  }
  return true;
}

export function isTaskBlocked(
  task: Pick<TaskResource, 'is_blocked' | 'waiting_on'>,
): boolean {
  if (task.is_blocked) {
    return true;
  }
  return Boolean(task.waiting_on && task.waiting_on.length > 0);
}

export function formatWaitingOnSummary(
  task: Pick<TaskResource, 'is_blocked' | 'waiting_on'>,
): string | null {
  if (!isTaskBlocked(task)) {
    return null;
  }
  const first = task.waiting_on?.[0];
  if (!first) {
    return 'Waiting';
  }
  const extraCount = (task.waiting_on?.length ?? 1) - 1;
  const suffix = extraCount > 0 ? ` +${extraCount}` : '';
  const rawLabel =
    first.label?.trim() ||
    first.task_ref?.trim() ||
    first.target_id?.trim() ||
    '';
  if (!rawLabel) {
    return `Waiting${suffix}`;
  }
  if (first.kind === 'contact') {
    const prefixed = rawLabel.startsWith('@') ? rawLabel : `@${rawLabel}`;
    return `Waiting on ${prefixed}${suffix}`;
  }
  if (first.kind === 'tag') {
    const prefixed = rawLabel.startsWith('#') ? rawLabel : `#${rawLabel}`;
    return `Waiting on ${prefixed}${suffix}`;
  }
  return `Waiting on ${rawLabel}${suffix}`;
}

export function effectiveShowDate(
  task: Pick<TaskResource, 'completed_at' | 'return_date' | 'start_date'>,
): string | null {
  if (task.completed_at && task.return_date) {
    return task.return_date;
  }
  return task.start_date ?? null;
}

export function todayDateKeyInTimeZone(timeZone: string, now: Date = new Date()): string {
  const zone = resolveTimeZone(timeZone);
  const wall = instantToWallClock(now.getTime(), zone);
  const day = wall.slice(0, 10);
  if (isValidCivilDate(day)) {
    return day;
  }
  return Number.isNaN(now.getTime()) ? '1970-01-01' : now.toISOString().slice(0, 10);
}

function wallClockDateParts(
  ms: number,
  timeZone: string,
): { readonly date: string; readonly hour: number; readonly minute: number; readonly second: number } | null {
  const wall = instantToWallClock(ms, timeZone);
  const date = wall.slice(0, 10);
  if (!isValidCivilDate(date)) {
    return null;
  }
  const hour = Number(wall.slice(11, 13));
  const minute = Number(wall.slice(14, 16));
  const second = Number(wall.slice(17, 19));
  if (Number.isNaN(hour) || Number.isNaN(minute) || Number.isNaN(second)) {
    return null;
  }
  return { date, hour, minute, second };
}

/**
 * Milliseconds until 00:00:01 on the next calendar day in `timeZone` (min 1s).
 * Handles DST transitions cleanly.
 */
export function msUntilNextMidnightInTimeZone(
  timeZone: string,
  now: Date = new Date(),
): number {
  const zone = resolveTimeZone(timeZone);
  const cur = wallClockDateParts(now.getTime(), zone);
  if (!cur) {
    return 60_000;
  }
  const today = cur.date;
  let target =
    now.getTime() + ((24 - cur.hour) * 3600 - cur.minute * 60 - cur.second + 1) * 1000;

  for (let i = 0; i < 3; i += 1) {
    const cand = wallClockDateParts(target, zone);
    if (!cand) {
      break;
    }
    if (cand.date <= today) {
      target += ((24 - cand.hour) * 3600 - cand.minute * 60 - cand.second + 1) * 1000;
    } else {
      const secsIntoDay = cand.hour * 3600 + cand.minute * 60 + cand.second;
      if (secsIntoDay > 5) {
        const earlier = target - (secsIntoDay - 1) * 1000;
        const earlierParts = wallClockDateParts(earlier, zone);
        if (earlierParts && earlierParts.date > today) {
          target = earlier;
        } else {
          break;
        }
      } else {
        break;
      }
    }
  }
  return Math.max(1000, target - now.getTime());
}

export function formatTaskShortDate(
  isoDate: string,
  today: string,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string {
  if (!isValidCivilDate(isoDate)) {
    return isoDate;
  }
  if (isoDate === today) {
    return 'Today';
  }
  if (isValidCivilDate(today)) {
    const delta = diffCivilDays(today, isoDate);
    if (delta === 1) {
      return 'Tomorrow';
    }
    if (delta === -1) {
      return 'Yesterday';
    }
    const sameYear = isoDate.slice(0, 4) === today.slice(0, 4);
    return formatWallDate(isoDate, dateTimePrefs, sameYear ? 'short' : 'medium');
  }
  return formatWallDate(isoDate, dateTimePrefs, 'medium');
}

/**
 * Formats a Task clock time (`"14:30"` / `"09:00:00"` or a full ISO wall/instant
 * string) cleanly according to the user's `12h`/`24h` preference. Returns `""`
 * when the input is empty or unparseable.
 */
export function formatTaskClockTime(
  rawTime: string | undefined,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string {
  const trimmed = rawTime?.trim();
  if (!trimmed) {
    return '';
  }
  const direct = formatWallTime(trimmed, dateTimePrefs);
  if (direct) {
    return direct;
  }
  const combined = combineWallDateTime('2026-01-01', trimmed, '');
  if (!combined) {
    return '';
  }
  return formatWallTime(combined, dateTimePrefs);
}

export function formatTaskDueLabel(
  dueDate: string | undefined,
  dueTime: string | undefined,
  today: string,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string | null {
  if (!dueDate) {
    return null;
  }
  const datePart = formatTaskShortDate(dueDate, today, dateTimePrefs);
  if (!dueTime) {
    return datePart;
  }
  const timePart = formatTaskClockTime(dueTime, dateTimePrefs);
  return timePart ? `${datePart}, ${timePart}` : datePart;
}

export function formatIsoTimestampDay(
  isoTimestamp: string | undefined,
  today: string,
  timeZone: string,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string | null {
  if (!isoTimestamp) {
    return null;
  }
  const ms = Date.parse(isoTimestamp);
  if (Number.isNaN(ms)) {
    return null;
  }
  const day = instantToWallClock(ms, resolveTimeZone(timeZone)).slice(0, 10);
  if (!isValidCivilDate(day)) {
    return null;
  }
  return formatTaskShortDate(day, today, dateTimePrefs);
}

function tagsMatchAnySelected(
  tags: readonly string[] | null | undefined,
  normalizedSelected: readonly string[],
): boolean {
  if (!tags || tags.length === 0) {
    return false;
  }
  for (const rawTaskTag of tags) {
    const taskTag = normalizeTag(rawTaskTag);
    if (!taskTag) {
      continue;
    }
    for (const wanted of normalizedSelected) {
      if (taskTag === wanted || taskTag.startsWith(`${wanted}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Multi-select OR tag filter supporting nested descendants (`work` matches `work`
 * and `work/q4`) across both the task itself and any nested subtasks, matching
 * server `GET /api/v1/tasks?tag=...` semantics (`internal/tasks/list.go`).
 */
export function filterTasksByTagsOr(
  tasks: readonly TaskResource[],
  selectedTags: readonly string[],
): readonly TaskResource[] {
  const normalizedSelected: string[] = [];
  for (const raw of selectedTags) {
    const norm = normalizeTag(raw);
    if (norm && !normalizedSelected.includes(norm)) {
      normalizedSelected.push(norm);
    }
  }
  if (normalizedSelected.length === 0) {
    return tasks;
  }
  return tasks.filter((task) => {
    if (tagsMatchAnySelected(task.tags, normalizedSelected)) {
      return true;
    }
    for (const subtask of task.subtasks ?? []) {
      if (tagsMatchAnySelected(subtask.tags, normalizedSelected)) {
        return true;
      }
    }
    return false;
  });
}

const PRIORITY_RANK: Readonly<Record<TaskPriority, number>> = {
  high: 0,
  medium: 1,
  low: 2,
  none: 3,
};

export function sortTaskList(
  tasks: readonly TaskResource[],
  sortBy: TaskListSortBy,
): TaskResource[] {
  if (sortBy === 'manual') {
    return [...tasks];
  }
  const indexed = tasks.map((task, idx) => ({ task, idx }));
  indexed.sort((a, b) => {
    if (sortBy === 'due') {
      const ad = a.task.due_date ?? '';
      const bd = b.task.due_date ?? '';
      if (ad !== bd) {
        if (!ad) return 1;
        if (!bd) return -1;
        const cmp = ad.localeCompare(bd);
        if (cmp !== 0) return cmp;
      }
      const at = a.task.due_time ?? '';
      const bt = b.task.due_time ?? '';
      if (at !== bt) {
        if (!at) return 1;
        if (!bt) return -1;
        const cmp = at.localeCompare(bt);
        if (cmp !== 0) return cmp;
      }
      return a.idx - b.idx;
    }
    if (sortBy === 'priority') {
      const diff = PRIORITY_RANK[a.task.priority] - PRIORITY_RANK[b.task.priority];
      if (diff !== 0) return diff;
      return a.idx - b.idx;
    }
    // newest
    const createdCmp = b.task.created_at.localeCompare(a.task.created_at);
    if (createdCmp !== 0) return createdCmp;
    return b.task.task_number - a.task.task_number;
  });
  return indexed.map((entry) => entry.task);
}

/**
 * Builds virtualized `SectionList` sections for the All Tasks List view,
 * grouping by `Stage` (default, Done collapsed), due date, priority, `Tag`,
 * or none, and sorting within each group by manual, due date, priority, or newest.
 */
export function buildTaskListSections(
  tasks: readonly TaskResource[],
  stages: readonly TaskColumnResource[],
  options: {
    readonly groupBy: TaskListGroupBy;
    readonly sortBy: TaskListSortBy;
    readonly today: string;
  },
): TaskListSection[] {
  const { groupBy, sortBy, today } = options;
  const topLevel = tasks.filter((t) => !t.parent_id && !t.deleted_at && !t.archived_at);

  if (groupBy === 'stage') {
    const byStage = new Map<string, TaskResource[]>();
    for (const stage of stages) {
      byStage.set(stage.id, []);
    }
    const orphanTasks: TaskResource[] = [];
    for (const task of topLevel) {
      const bucket = byStage.get(task.column_id);
      if (bucket) {
        bucket.push(task);
      } else {
        orphanTasks.push(task);
      }
    }
    const sections: TaskListSection[] = stages.map((stage) => ({
      key: stage.id,
      title: stage.name,
      stage,
      collapsible: stage.role === 'done',
      data: sortTaskList(byStage.get(stage.id) ?? [], sortBy),
    }));
    if (orphanTasks.length > 0) {
      sections.push({
        key: 'stage:other',
        title: 'Other',
        data: sortTaskList(orphanTasks, sortBy),
      });
    }
    return sections;
  }

  if (groupBy === 'none') {
    if (topLevel.length === 0) {
      return [];
    }
    return [
      {
        key: 'all',
        title: 'All tasks',
        hideHeader: true,
        data: sortTaskList(topLevel, sortBy),
      },
    ];
  }

  const open: TaskResource[] = [];
  const done: TaskResource[] = [];
  for (const task of topLevel) {
    if (isTaskEffectivelyDone(task, today)) {
      done.push(task);
    } else {
      open.push(task);
    }
  }

  const sections: TaskListSection[] = [];

  if (groupBy === 'due') {
    const tomorrow = addCivilDays(today, 1);
    const weekEnd = addCivilDays(today, 7);
    const buckets: Record<'overdue' | 'today' | 'tomorrow' | 'week' | 'later' | 'none', TaskResource[]> = {
      overdue: [],
      today: [],
      tomorrow: [],
      week: [],
      later: [],
      none: [],
    };
    for (const task of open) {
      if (!task.due_date) {
        buckets.none.push(task);
      } else if (task.due_date < today) {
        buckets.overdue.push(task);
      } else if (task.due_date === today) {
        buckets.today.push(task);
      } else if (task.due_date === tomorrow) {
        buckets.tomorrow.push(task);
      } else if (task.due_date <= weekEnd) {
        buckets.week.push(task);
      } else {
        buckets.later.push(task);
      }
    }
    const defs: readonly {
      readonly key: string;
      readonly title: string;
      readonly bucket: TaskResource[];
      readonly tone?: 'overdue';
    }[] = [
      { key: 'due:overdue', title: 'Overdue', bucket: buckets.overdue, tone: 'overdue' },
      { key: 'due:today', title: 'Today', bucket: buckets.today },
      { key: 'due:tomorrow', title: 'Tomorrow', bucket: buckets.tomorrow },
      { key: 'due:week', title: 'This week', bucket: buckets.week },
      { key: 'due:later', title: 'Later', bucket: buckets.later },
      { key: 'due:none', title: 'No due date', bucket: buckets.none },
    ];
    for (const def of defs) {
      if (def.bucket.length > 0) {
        sections.push({
          key: def.key,
          title: def.title,
          tone: def.tone,
          data: sortTaskList(def.bucket, sortBy),
        });
      }
    }
  } else if (groupBy === 'priority') {
    const defs: readonly { readonly value: TaskPriority; readonly title: string }[] = [
      { value: 'high', title: 'High' },
      { value: 'medium', title: 'Medium' },
      { value: 'low', title: 'Low' },
      { value: 'none', title: 'No priority' },
    ];
    for (const def of defs) {
      const bucket = open.filter((t) => t.priority === def.value);
      if (bucket.length > 0) {
        sections.push({
          key: `priority:${def.value}`,
          title: def.title,
          data: sortTaskList(bucket, sortBy),
        });
      }
    }
  } else if (groupBy === 'tag') {
    const byTag = new Map<string, TaskResource[]>();
    const untagged: TaskResource[] = [];
    for (const task of open) {
      const sortedTags = [...(task.tags ?? [])].sort((a, b) => a.localeCompare(b));
      const primary = sortedTags[0];
      if (!primary) {
        untagged.push(task);
      } else {
        const bucket = byTag.get(primary);
        if (bucket) {
          bucket.push(task);
        } else {
          byTag.set(primary, [task]);
        }
      }
    }
    for (const tag of [...byTag.keys()].sort((a, b) => a.localeCompare(b))) {
      sections.push({
        key: `tag:${tag}`,
        title: `#${tag}`,
        data: sortTaskList(byTag.get(tag) ?? [], sortBy),
      });
    }
    if (untagged.length > 0) {
      sections.push({
        key: 'tag:untagged',
        title: 'Untagged',
        data: sortTaskList(untagged, sortBy),
      });
    }
  }

  if (done.length > 0) {
    sections.push({
      key: 'done',
      title: 'Done',
      collapsible: true,
      data: sortTaskList(done, sortBy),
    });
  }

  return sections;
}

/**
 * Builds Today view sections: Overdue open tasks first, then Today tasks
 * (including tasks completed today so they stay visible and crossed out until tomorrow).
 */
export function buildTodaySections(
  tasks: readonly TaskResource[],
  today: string,
): TaskListSection[] {
  const overdue: TaskResource[] = [];
  const todayOpen: TaskResource[] = [];
  const todayDone: TaskResource[] = [];

  for (const task of tasks) {
    if (task.deleted_at || task.archived_at) {
      continue;
    }
    const done = isTaskEffectivelyDone(task, today);
    if (!done && task.due_date && task.due_date < today) {
      overdue.push(task);
    } else if (done) {
      todayDone.push(task);
    } else if (task.due_date === today) {
      todayOpen.push(task);
    }
  }

  const dueToday = [...todayOpen, ...todayDone];

  const sections: TaskListSection[] = [];
  if (overdue.length > 0) {
    sections.push({
      key: 'overdue',
      title: 'Overdue',
      tone: 'overdue',
      data: overdue,
    });
  }
  if (dueToday.length > 0) {
    sections.push({
      key: 'today',
      title: 'Today',
      data: dueToday,
    });
  }
  return sections;
}

/**
 * Builds `Upcoming` sections grouped by show date ascending (both future Start
 * dates and returning recurring tasks).
 */
export function buildUpcomingSections(
  tasks: readonly TaskResource[],
  today: string,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): TaskListSection[] {
  const buckets = new Map<string, TaskResource[]>();
  for (const task of tasks) {
    if (task.deleted_at || task.archived_at) {
      continue;
    }
    const showDate = effectiveShowDate(task);
    if (!showDate) {
      continue;
    }
    const list = buckets.get(showDate);
    if (list) {
      list.push(task);
    } else {
      buckets.set(showDate, [task]);
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([dateKey, list]) => ({
      key: dateKey,
      title: `Shows ${formatTaskShortDate(dateKey, today, dateTimePrefs)}`,
      data: list,
    }));
}

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

export function archiveMonthKey(task: TaskResource, timeZone: string): string {
  const raw = task.completed_at ?? task.archived_at ?? task.updated_at;
  const ms = Date.parse(raw);
  if (Number.isNaN(ms)) {
    return 'unknown';
  }
  const day = instantToWallClock(ms, resolveTimeZone(timeZone)).slice(0, 10);
  return isValidCivilDate(day) ? day.slice(0, 7) : 'unknown';
}

export function formatArchiveMonthLabel(monthKey: string): string {
  const match = /^(\d{4})-(\d{2})$/.exec(monthKey);
  if (!match) {
    return monthKey;
  }
  const year = Number(match[1]);
  const monthIdx = Number(match[2]) - 1;
  const monthName = MONTH_NAMES[monthIdx];
  if (!year || !monthName) {
    return monthKey;
  }
  return `${monthName} ${year}`;
}

/**
 * Groups archived tasks by month finished (falling back to archive month),
 * ordered newest month first while preserving server ordering within each month.
 */
export function groupArchivedTasksByMonth(
  tasks: readonly TaskResource[],
  timeZone: string,
): ArchiveMonthGroup[] {
  const buckets = new Map<string, TaskResource[]>();
  for (const task of tasks) {
    const key = archiveMonthKey(task, timeZone);
    const existing = buckets.get(key);
    if (existing) {
      existing.push(task);
    } else {
      buckets.set(key, [task]);
    }
  }
  return [...buckets.entries()]
    .sort(([a], [b]) => {
      if (a === 'unknown' && b !== 'unknown') return 1;
      if (b === 'unknown' && a !== 'unknown') return -1;
      return b.localeCompare(a);
    })
    .map(([key, grouped]) => ({
      key,
      label: formatArchiveMonthLabel(key),
      data: grouped,
    }));
}

const LATER_TODAY_LAST_HOUR = 21;

function minutesToHHMM(minutes: number): string {
  const clamped = Math.max(0, Math.min(23 * 60 + 59, Math.floor(minutes)));
  const hh = String(Math.floor(clamped / 60)).padStart(2, '0');
  const mm = String(clamped % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function nextMondayCivilDate(todayISO: string): string {
  if (!isValidCivilDate(todayISO)) {
    return addCivilDays(todayISO, 7);
  }
  const weekday = weekdayOfCivilDate(todayISO); // 0 = Sun, 1 = Mon, ...
  const toMonday = (8 - weekday) % 7 || 7;
  return addCivilDays(todayISO, toMonday);
}

function formatSnoozeHint(
  isoDate: string,
  dueTime: string | undefined,
  dateTimePrefs: Partial<CalendarDateTimePreferences>,
): string {
  const datePart = formatWallDate(isoDate, dateTimePrefs, 'weekday');
  if (!dueTime) {
    return datePart;
  }
  const timePart = formatTaskClockTime(dueTime, dateTimePrefs);
  return timePart ? `${datePart}, ${timePart}` : datePart;
}

/**
 * Builds Snooze preset options matching web (`web/src/tasks/snooze-menu.tsx`):
 * Later today, Tomorrow, In 3 days, Next week (Monday), In 2 weeks, and Next month.
 */
export function buildTaskSnoozePresets({
  today,
  now = new Date(),
  timezone,
  timeFormat = '12h',
  dateFormat,
  taskDueDate,
  taskDueTime,
}: {
  readonly today: string;
  readonly now?: Date;
  readonly timezone: string;
  readonly timeFormat?: CalendarTimeFormat;
  readonly dateFormat?: CalendarDateTimePreferences['dateFormat'];
  readonly taskDueDate?: string;
  readonly taskDueTime?: string;
}): TaskSnoozePreset[] {
  const zone = resolveTimeZone(timezone);
  const dateTimePrefs: Partial<CalendarDateTimePreferences> = {
    timeFormat,
    ...(dateFormat ? { dateFormat } : {}),
  };
  const presets: TaskSnoozePreset[] = [];

  const localNow = wallClockDateParts(now.getTime(), zone);
  const localLater = wallClockDateParts(now.getTime() + 3 * 60 * 60 * 1000, zone);

  if (localNow && localLater) {
    const roundUp = localLater.minute > 0 || localLater.second > 0 ? 1 : 0;
    const baseHour = localLater.hour + roundUp;
    const sameDay = localLater.date === localNow.date && localNow.date === today;
    const pastEveningCutoff = !sameDay || baseHour > LATER_TODAY_LAST_HOUR;

    let targetHour = baseHour;
    if (!pastEveningCutoff && taskDueDate === today && taskDueTime) {
      const parsedTime = parseClockTime(taskDueTime);
      if (parsedTime) {
        const taskMins = parsedTime.hour * 60 + parsedTime.minute;
        if (targetHour * 60 <= taskMins) {
          targetHour = Math.floor(taskMins / 60) + 1;
        }
      }
    }

    if (!pastEveningCutoff && targetHour <= LATER_TODAY_LAST_HOUR) {
      const hhmm = minutesToHHMM(targetHour * 60);
      presets.push({
        id: 'later_today',
        label: 'Later today',
        dueDate: today,
        dueTime: hhmm,
        hint: formatTaskClockTime(hhmm, dateTimePrefs),
      });
    } else {
      presets.push({
        id: 'later_today',
        label: 'Later today',
        dueDate: null,
        hint: pastEveningCutoff
          ? `Not offered after ${formatTaskClockTime('18:00', dateTimePrefs)}`
          : 'Due late today',
        disabled: true,
      });
    }
  }

  const tomorrow = addCivilDays(today, 1);
  const in3Days = addCivilDays(today, 3);
  const nextWeek = nextMondayCivilDate(today);
  const in2Weeks = addCivilDays(today, 14);
  const nextMonth = addCivilMonths(today, 1);

  presets.push(
    {
      id: 'tomorrow',
      label: 'Tomorrow',
      dueDate: tomorrow,
      hint: formatSnoozeHint(tomorrow, taskDueTime, dateTimePrefs),
    },
    {
      id: 'in_3_days',
      label: 'In 3 days',
      dueDate: in3Days,
      hint: formatSnoozeHint(in3Days, taskDueTime, dateTimePrefs),
    },
    {
      id: 'next_week',
      label: 'Next week',
      dueDate: nextWeek,
      hint: formatSnoozeHint(nextWeek, taskDueTime, dateTimePrefs),
    },
    {
      id: 'in_2_weeks',
      label: 'In 2 weeks',
      dueDate: in2Weeks,
      hint: formatSnoozeHint(in2Weeks, taskDueTime, dateTimePrefs),
    },
    {
      id: 'next_month',
      label: 'Next month',
      dueDate: nextMonth,
      hint: formatSnoozeHint(nextMonth, taskDueTime, dateTimePrefs),
    },
  );

  return presets;
}

/* -------------------------------------------------------------------------- */
/* Backward-compatible Wave 0 exports kept until #1123/#1124 replace Board/Detail */
/* -------------------------------------------------------------------------- */

export type TasksStatusFilter = 'all' | 'active' | 'high' | 'done';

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

/* -------------------------------------------------------------------------- */
/* #1123 Board / Drag / Subtask / Stage Reorder Pure Helpers                  */
/* -------------------------------------------------------------------------- */

/**
 * Checks whether `source` can be nested as a 1-level Subtask under `target`
 * when holding a dragged Card over another Card on the tablet Board:
 * - Guards against self-nesting
 * - Guards against subtasks-of-subtasks (`target.parent_id` or `source.parent_id`)
 * - Guards against tasks that already have subtasks (either embedded or in `allTasks`)
 * - Guards against recurring / schedule-following tasks (server forbids recurring subtasks)
 * - Guards against direct/transitive parent or `waiting_on` blocker cycles
 */
export function canNestTaskAsSubtask(
  source: TaskResource,
  target: TaskResource,
  allTasks: readonly TaskResource[] = [],
): boolean {
  if (!source || !target) {
    return false;
  }
  if (source.id === target.id) {
    return false;
  }
  if (source.parent_id || target.parent_id) {
    return false;
  }
  if (source.has_recurrence || Boolean(source.follow)) {
    return false;
  }
  if (source.deleted_at || source.archived_at || target.deleted_at || target.archived_at) {
    return false;
  }
  const embeddedActiveSubtasks = (source.subtasks ?? []).filter(
    (sub) => !sub.deleted_at && !sub.archived_at,
  );
  if (embeddedActiveSubtasks.length > 0) {
    return false;
  }
  for (const candidate of allTasks) {
    if (candidate.parent_id === source.id && !candidate.deleted_at && !candidate.archived_at) {
      return false;
    }
  }
  // Cycle guard on waiting_on task links between source and target.
  const sourceWaitsOnTarget = (source.waiting_on ?? []).some(
    (w) => w.kind === 'task' && (w.target_id === target.id || w.task_ref === target.ref),
  );
  if (sourceWaitsOnTarget) {
    return false;
  }
  const targetWaitsOnSource = (target.waiting_on ?? []).some(
    (w) => w.kind === 'task' && (w.target_id === source.id || w.task_ref === source.ref),
  );
  if (targetWaitsOnSource) {
    return false;
  }
  return true;
}

/**
 * Resolves a Stage drag reorder (`edge: 'left' | 'right'` of `targetStageId`)
 * into `{ before_id }` or `{ after_id }`, or `null` when it is a no-op.
 */
export function resolveStageReorderTarget(
  stages: readonly Pick<TaskColumnResource, 'id'>[],
  sourceStageId: string,
  targetStageId: string,
  edge: 'left' | 'right',
): { readonly before_id?: string; readonly after_id?: string } | null {
  if (!sourceStageId || !targetStageId || sourceStageId === targetStageId) {
    return null;
  }
  const targetIdx = stages.findIndex((s) => s.id === targetStageId);
  if (targetIdx < 0) {
    return null;
  }
  if (edge === 'left') {
    if (stages[targetIdx - 1]?.id === sourceStageId) {
      return null;
    }
    return { before_id: targetStageId };
  }
  if (stages[targetIdx + 1]?.id === sourceStageId) {
    return null;
  }
  return { after_id: targetStageId };
}

/**
 * Computes `{ before_id }` or `{ after_id }` to shift `stageId` by `-1` (up/left)
 * or `+1` (down/right) in the ordered Stage list, or `null` at the boundary.
 */
export function moveStageByDelta(
  stages: readonly Pick<TaskColumnResource, 'id'>[],
  stageId: string,
  delta: -1 | 1,
): { readonly before_id?: string; readonly after_id?: string } | null {
  const idx = stages.findIndex((s) => s.id === stageId);
  if (idx < 0) {
    return null;
  }
  const neighborIdx = idx + delta;
  const neighbor = stages[neighborIdx];
  if (!neighbor) {
    return null;
  }
  return delta < 0 ? { before_id: neighbor.id } : { after_id: neighbor.id };
}

/**
 * Optimistically moves a top-level Task within a cached task array (reorder within
 * Stage, move across Stages with Done check-off/uncheck, or nest under a parent).
 */
export function optimisticallyMoveTaskInList(
  tasks: readonly TaskResource[],
  input: {
    readonly taskId: string;
    readonly columnId?: string;
    readonly beforeId?: string;
    readonly afterId?: string;
    readonly parentId?: string;
    readonly movesIntoDone?: boolean;
    readonly movesOutOfDone?: boolean;
    readonly nowIso?: string;
  },
): TaskResource[] {
  const source = tasks.find((t) => t.id === input.taskId);
  if (!source) {
    return [...tasks];
  }

  // Nest as 1-level Subtask under parentId.
  if (input.parentId && input.parentId.length > 0) {
    const parent = tasks.find((t) => t.id === input.parentId);
    if (!parent) {
      return [...tasks];
    }
    const nestedChild: TaskResource = {
      ...source,
      parent_id: parent.id,
      parent_title: parent.title,
      column_id: parent.column_id,
    };
    return tasks
      .filter((t) => t.id !== source.id)
      .map((t) =>
        t.id === parent.id
          ? {
              ...t,
              subtasks: [...(t.subtasks ?? []), nestedChild],
            }
          : t,
      );
  }

  const targetColumnId = input.columnId ?? source.column_id;
  const crossStage = targetColumnId !== source.column_id;
  const updated: TaskResource = {
    ...source,
    column_id: targetColumnId,
    ...(input.movesIntoDone && !source.completed_at
      ? {
          previous_column_id: source.column_id,
          completed_at: input.nowIso ?? new Date().toISOString(),
        }
      : input.movesOutOfDone && source.completed_at
        ? {
            previous_column_id: undefined,
            completed_at: undefined,
            return_date: undefined,
          }
        : {}),
  };

  const remaining = tasks.filter((t) => t.id !== source.id);

  if (input.beforeId) {
    const idx = remaining.findIndex((t) => t.id === input.beforeId);
    if (idx >= 0) {
      return [...remaining.slice(0, idx), updated, ...remaining.slice(idx)];
    }
  }
  if (input.afterId) {
    const idx = remaining.findIndex((t) => t.id === input.afterId);
    if (idx >= 0) {
      return [...remaining.slice(0, idx + 1), updated, ...remaining.slice(idx + 1)];
    }
  }
  if (crossStage) {
    const firstInStage = remaining.findIndex(
      (t) => !t.parent_id && t.column_id === targetColumnId,
    );
    if (firstInStage >= 0) {
      return [
        ...remaining.slice(0, firstInStage),
        updated,
        ...remaining.slice(firstInStage),
      ];
    }
    return [updated, ...remaining];
  }
  return [...remaining, updated];
}

/* -------------------------------------------------------------------------- */
/* #1124 Task Detail Helpers: Follow, Reminders, Recurrence History & Cycles  */
/* -------------------------------------------------------------------------- */

export const FOLLOW_DIALOG_LEAD_OPTIONS: readonly {
  readonly days: number;
  readonly label: string;
}[] = [
  { days: 0, label: 'On the day' },
  { days: 1, label: '1 day before' },
  { days: 3, label: '3 days before' },
  { days: 7, label: '1 week before' },
  { days: 14, label: '2 weeks before' },
];

export function formatFollowLead(days?: number): string {
  if (!days || days <= 0) return 'On the day';
  if (days === 1) return '1 day before';
  if (days === 3) return '3 days before';
  if (days === 7) return '1 week before';
  if (days === 14) return '2 weeks before';
  return `${days} days before`;
}

export function formatFollowSummary(follow: TaskFollowResource): string {
  const target =
    follow.target_title?.trim() || (follow.kind === 'birthday' ? 'birthday' : 'event');
  return `With ${target} · ${formatFollowLead(follow.show_days_before)}`;
}

export function followDetachPrompt(follow: TaskFollowResource): string {
  return follow.kind === 'birthday'
    ? 'Stop following the birthday and set your own date?'
    : 'Stop following the event and set your own date?';
}

export function eventDeletedBannerText(task: Pick<TaskResource, 'links'>): string {
  const links = task.links ?? [];
  const hasEventLink = links.some((link) => link.kind === 'event');
  const hasContactLink = links.some((link) => link.kind === 'contact');
  if (hasContactLink && !hasEventLink) {
    return 'Its birthday was deleted';
  }
  return 'Its event was deleted';
}

export function formatRecurrenceHistory(
  completionCount: number | undefined,
  lastCompletedAt: string | undefined,
  formatDate: (isoTimestamp: string) => string,
): string {
  const count = Math.max(0, Math.floor(completionCount ?? 0));
  const times = count === 1 ? '1 time' : `${count} times`;
  if (count > 0 && lastCompletedAt) {
    return `Done ${times} · last on ${formatDate(lastCompletedAt)}`;
  }
  return `Done ${times}`;
}

export type TimedReminderPreset = 'at_time' | '5m' | '15m' | '30m' | '60m' | '1d' | 'none';
export type DateReminderPreset = 'none' | 'on_day' | 'day_before';
export type ReminderSelectValue = TimedReminderPreset | DateReminderPreset | 'custom';

export interface TaskReminderDefaults {
  readonly timed: TimedReminderPreset;
  readonly date: DateReminderPreset;
  readonly dateTime: string;
}

export const TIMED_REMINDER_PRESETS: readonly {
  readonly value: TimedReminderPreset;
  readonly label: string;
}[] = [
  { value: 'at_time', label: 'At the due time' },
  { value: '5m', label: '5 minutes before' },
  { value: '15m', label: '15 minutes before' },
  { value: '30m', label: '30 minutes before' },
  { value: '60m', label: '60 minutes before' },
  { value: '1d', label: '1 day before' },
  { value: 'none', label: 'No reminder' },
];

export function reminderToSelectValue(
  reminder: TaskReminderResource | undefined,
  hasDueTime: boolean,
  defaultDateTime = '09:00',
): ReminderSelectValue {
  if (!reminder || reminder.kind === 'none') return 'none';
  if (hasDueTime) {
    switch (reminder.kind) {
      case 'at_time':
        return 'at_time';
      case 'minutes_before':
        switch (reminder.offset_minutes) {
          case 5:
            return '5m';
          case 15:
            return '15m';
          case 30:
            return '30m';
          case 60:
            return '60m';
          default:
            return 'custom';
        }
      case 'days_before':
        return !reminder.offset_minutes || reminder.offset_minutes === 1440 ? '1d' : 'custom';
      default:
        return 'none';
    }
  }
  switch (reminder.kind) {
    case 'on_day':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'on_day';
    case 'day_before':
      return reminder.time && reminder.time !== defaultDateTime ? 'custom' : 'day_before';
    default:
      return 'none';
  }
}

export function selectValueToReminderInput(
  value: ReminderSelectValue,
  customReminder?: TaskReminderResource,
): TaskReminderInputResource {
  switch (value) {
    case 'at_time':
      return { kind: 'at_time' };
    case '5m':
      return { kind: 'minutes_before', offset_minutes: 5 };
    case '15m':
      return { kind: 'minutes_before', offset_minutes: 15 };
    case '30m':
      return { kind: 'minutes_before', offset_minutes: 30 };
    case '60m':
      return { kind: 'minutes_before', offset_minutes: 60 };
    case '1d':
      return { kind: 'days_before', offset_minutes: 1440 };
    case 'on_day':
      return { kind: 'on_day' };
    case 'day_before':
      return { kind: 'day_before' };
    case 'custom':
      if (customReminder && customReminder.kind !== 'none') {
        return {
          kind: customReminder.kind,
          ...(customReminder.offset_minutes !== undefined
            ? { offset_minutes: customReminder.offset_minutes }
            : {}),
          ...(customReminder.time !== undefined ? { time: customReminder.time } : {}),
        };
      }
      return { kind: 'none' };
    case 'none':
    default:
      return { kind: 'none' };
  }
}

export function formatCustomReminderLabel(
  reminder: TaskReminderResource,
  dateTimePrefs?: Partial<CalendarDateTimePreferences>,
): string {
  if (reminder.kind === 'on_day' || reminder.kind === 'day_before') {
    const formatted = formatTaskClockTime(reminder.time || '09:00', dateTimePrefs);
    return reminder.kind === 'on_day'
      ? `On the day at ${formatted}`
      : `The day before at ${formatted}`;
  }
  if (reminder.kind === 'days_before') {
    const days = Math.max(1, Math.round((reminder.offset_minutes ?? 1440) / 1440));
    return days === 1 ? '1 day before' : `${days} days before`;
  }
  const mins = reminder.offset_minutes ?? 0;
  return mins === 1 ? '1 minute before' : `${mins} minutes before`;
}

/**
 * Client-side Waiting On cycle guard:
 * Refuses self, parent/child ancestor/descendant relationships, and any direct
 * or transitive `waiting_on` loop (if `candidateTaskId` already waits on `task`
 * directly or indirectly).
 */
export function wouldCreateWaitingCycle(
  task: Pick<TaskResource, 'id' | 'parent_id' | 'subtasks'>,
  candidateTaskId: string,
  knownTasks: readonly TaskResource[],
): boolean {
  const cleanCandidateId = candidateTaskId.trim();
  if (!cleanCandidateId) {
    return true;
  }
  if (cleanCandidateId === task.id) {
    return true;
  }

  // Flatten top-level tasks and subtasks into an ID index for graph traversal.
  const byId = new Map<string, TaskResource>();
  for (const item of knownTasks) {
    byId.set(item.id, item);
    for (const sub of item.subtasks ?? []) {
      byId.set(sub.id, sub);
    }
  }

  // Direct parent/child relationship checks (both directions).
  if (task.parent_id && task.parent_id === cleanCandidateId) {
    return true;
  }
  if ((task.subtasks ?? []).some((s) => s.id === cleanCandidateId)) {
    return true;
  }
  const candidateNode = byId.get(cleanCandidateId);
  if (candidateNode?.parent_id && candidateNode.parent_id === task.id) {
    return true;
  }
  if ((candidateNode?.subtasks ?? []).some((s) => s.id === task.id)) {
    return true;
  }

  // Traverse ancestor chain from task & candidate to catch any deeper hierarchy.
  const ancestorsOf = (startId: string): Set<string> => {
    const set = new Set<string>();
    let cur = byId.get(startId)?.parent_id;
    let guard = 0;
    while (cur && !set.has(cur) && guard < 16) {
      set.add(cur);
      cur = byId.get(cur)?.parent_id;
      guard += 1;
    }
    return set;
  };
  if (ancestorsOf(task.id).has(cleanCandidateId) || ancestorsOf(cleanCandidateId).has(task.id)) {
    return true;
  }

  // BFS/DFS from candidateTaskId along `waiting_on` task edges: if we can reach `task.id`,
  // adding `task -> candidateTaskId` closes a cycle!
  const visited = new Set<string>([cleanCandidateId]);
  const stack: string[] = [cleanCandidateId];
  while (stack.length > 0) {
    const currentId = stack.pop()!;
    const current = byId.get(currentId);
    if (!current) {
      continue;
    }
    for (const blocker of current.waiting_on ?? []) {
      if (blocker.kind !== 'task' || !blocker.target_id) {
        continue;
      }
      if (blocker.target_id === task.id) {
        return true;
      }
      if (!visited.has(blocker.target_id)) {
        visited.add(blocker.target_id);
        stack.push(blocker.target_id);
      }
    }
  }

  return false;
}

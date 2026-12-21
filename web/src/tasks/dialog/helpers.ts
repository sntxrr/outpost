import { addDays } from '../../calendar/dates';
import { formatShortDate, toDayKey, type DateTimePrefsInput } from '../../lib/date-time';
import { isTaskEffectivelyDone } from '../api/format';
import type { Task, TaskColumn } from '../api/types';
import type { TasksView } from '../search-params';

export const AUTOSAVE_DELAY_MS = 350;

export const isTypingTarget = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement &&
  Boolean(
    target.closest(
      'input, textarea, select, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="combobox"], .cm-editor',
    ),
  );

export const isOverlayPopupTarget = (target: EventTarget | null): boolean =>
  target !== null &&
  typeof target === 'object' &&
  'closest' in target &&
  typeof (target as Element).closest === 'function' &&
  Boolean((target as Element).closest('[role="menu"], .menu-popup, .popover'));

export function orderedBoardTasks(tasks: readonly Task[], columns: readonly TaskColumn[]): Task[] {
  const byCol = new Map<string, Task[]>();
  for (const col of columns) byCol.set(col.id, []);
  for (const t of tasks) {
    if (t.parent_id || t.deleted_at || t.archived_at) continue;
    byCol.get(t.column_id)?.push(t);
  }
  const ordered: Task[] = [];
  for (const col of columns) {
    const bucket = byCol.get(col.id);
    if (bucket) ordered.push(...bucket);
  }
  return ordered;
}

export function dialogSiblings(
  task: Task,
  contextTasks: readonly Task[],
  columns: readonly TaskColumn[],
  view: TasksView,
  today: string,
  parentTask?: Task | null,
  listDoneOpen = false,
): Task[] {
  if (task.parent_id) {
    const parent = parentTask ?? contextTasks.find((t) => t.id === task.parent_id);
    const includeArchived = Boolean(parent?.archived_at || task.archived_at);
    const subs = (parent?.subtasks ?? []).filter(
      (s) => !s.deleted_at && (includeArchived || !s.archived_at),
    );
    return subs.length > 0 ? subs : [task];
  }
  if (view === 'today') {
    const overdue = contextTasks.filter((t) => !isTaskEffectivelyDone(t, today) && t.due_date && t.due_date < today);
    const dueToday = contextTasks.filter((t) => isTaskEffectivelyDone(t, today) || t.due_date === today);
    return [...overdue, ...dueToday];
  }
  if (view === 'upcoming') {
    return [...contextTasks];
  }
  if (view === 'list') {
    const visibleCols = listDoneOpen ? columns : columns.filter((c) => c.role !== 'done');
    return orderedBoardTasks(contextTasks, visibleCols);
  }
  if (view === 'board') {
    return orderedBoardTasks(contextTasks, columns);
  }
  return contextTasks.filter((t) => !t.parent_id);
}

export function resolveTitleForSave(
  draftTitle: string,
  savedTitle: string,
): { action: 'restore' | 'noop' | 'save'; title: string } {
  const trimmed = draftTitle.trim();
  if (!trimmed) return { action: 'restore', title: savedTitle };
  if (trimmed === savedTitle.trim()) return { action: 'noop', title: savedTitle };
  return { action: 'save', title: trimmed };
}

export function shouldDropNewTaskDraft(draftTitle: string, draftDescription: string): boolean {
  return draftTitle.trim() === '' && draftDescription.trim() === '';
}

export function formatFooterDate(
  isoTimestamp: string,
  timeZone: string,
  prefs?: DateTimePrefsInput,
  now: Date = new Date(),
): string {
  const resolvedPrefs: DateTimePrefsInput = { ...prefs, timezone: timeZone };
  const inputDay = toDayKey(isoTimestamp, resolvedPrefs);
  if (!inputDay) return isoTimestamp;
  const currentDay = toDayKey(now, resolvedPrefs);
  const sameYear = currentDay !== '' && inputDay.slice(0, 4) === currentDay.slice(0, 4);
  return formatShortDate(isoTimestamp, resolvedPrefs, { includeYear: !sameYear }) || isoTimestamp;
}

export function nextMondayISO(todayISO: string): string {
  const [y, m, d] = todayISO.split('-').map(Number);
  if (!y || !m || !d) return addDays(todayISO, 7);
  const weekday = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  const toMonday = ((8 - weekday) % 7) || 7;
  return addDays(todayISO, toMonday);
}

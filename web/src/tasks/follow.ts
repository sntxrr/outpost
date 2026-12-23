import type { TaskNotificationNotice } from '../shell/notifications';
import type { Task, TaskFollow } from './api/types';
import type { AddToTasksQuickAddExtra } from './add-to-tasks';
import type { TaskQuickAddExtraChipOption } from './quick-add';

export interface FollowLeadOption {
  days: number;
  label: string;
  chipLabel: string;
}

export const FOLLOW_QUICK_ADD_LEAD_OPTIONS: readonly FollowLeadOption[] = [
  { days: 1, label: '1 day before', chipLabel: 'Shows 1 day before' },
  { days: 3, label: '3 days before', chipLabel: 'Shows 3 days before' },
  { days: 7, label: '1 week before', chipLabel: 'Shows 1 week before' },
  { days: 14, label: '2 weeks before', chipLabel: 'Shows 2 weeks before' },
];

export const FOLLOW_DIALOG_LEAD_OPTIONS: readonly { days: number; label: string }[] = [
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

export function formatFollowSummary(follow: TaskFollow): string {
  const target =
    follow.target_title?.trim() || (follow.kind === 'birthday' ? 'birthday' : 'event');
  return `With ${target} · ${formatFollowLead(follow.show_days_before)}`;
}

export function followDetachPrompt(follow: TaskFollow): string {
  return follow.kind === 'birthday'
    ? 'Stop following the birthday and set your own date?'
    : 'Stop following the event and set your own date?';
}

export function buildEventFollowQuickAddExtra({
  eventID,
  dueDate,
  dueTime,
  defaultDays = 1,
}: {
  eventID: string;
  dueDate?: string;
  dueTime?: string;
  defaultDays?: number;
}): AddToTasksQuickAddExtra {
  const options: TaskQuickAddExtraChipOption[] = FOLLOW_QUICK_ADD_LEAD_OPTIONS.map((opt) => ({
    value: String(opt.days),
    label: opt.chipLabel,
    createExtras: {
      follow: {
        kind: 'event',
        event_id: eventID,
        show_days_before: opt.days,
      },
    },
  }));
  const defaultOpt =
    FOLLOW_QUICK_ADD_LEAD_OPTIONS.find((opt) => opt.days === defaultDays) ??
    FOLLOW_QUICK_ADD_LEAD_OPTIONS[0]!;

  return {
    ...(dueDate ? { dueDate } : {}),
    ...(dueDate && dueTime ? { dueTime } : {}),
    createExtras: {
      follow: {
        kind: 'event',
        event_id: eventID,
        show_days_before: defaultOpt.days,
      },
    },
    extraChips: [
      {
        id: 'shows',
        label: defaultOpt.chipLabel,
        ariaLabel: 'Show on Board before event',
        removable: true,
        defaultOptionValue: String(defaultOpt.days),
        options,
        omitCreateExtras: ['follow'],
      },
    ],
  };
}

export function buildBirthdayFollowQuickAddExtra({
  contactID,
  dueDate,
  defaultDays = 7,
}: {
  contactID: string;
  dueDate?: string;
  defaultDays?: number;
}): AddToTasksQuickAddExtra {
  const options: TaskQuickAddExtraChipOption[] = FOLLOW_QUICK_ADD_LEAD_OPTIONS.map((opt) => ({
    value: String(opt.days),
    label: opt.chipLabel,
    createExtras: {
      follow: {
        kind: 'birthday',
        contact_id: contactID,
        show_days_before: opt.days,
      },
    },
  }));
  const defaultOpt =
    FOLLOW_QUICK_ADD_LEAD_OPTIONS.find((opt) => opt.days === defaultDays) ??
    FOLLOW_QUICK_ADD_LEAD_OPTIONS[2]!;

  return {
    ...(dueDate ? { dueDate } : {}),
    createExtras: {
      follow: {
        kind: 'birthday',
        contact_id: contactID,
        show_days_before: defaultOpt.days,
      },
    },
    extraChips: [
      {
        id: 'shows',
        label: defaultOpt.chipLabel,
        ariaLabel: 'Show on Board before birthday',
        removable: true,
        defaultOptionValue: String(defaultOpt.days),
        options,
        omitCreateExtras: ['follow'],
      },
    ],
  };
}

export function deleteEventWithFollowingTasksLabel(count: number): string {
  return count === 1 ? 'Move event and task to Trash' : `Move event and ${count} tasks to Trash`;
}

export function deleteContactWithFollowingTasksLabel(count: number): string {
  return count === 1 ? 'Move contact and task to Trash' : `Move contact and ${count} tasks to Trash`;
}

export function eventDeletedBannerText(task: Pick<Task, 'links'>): string {
  const links = task.links ?? [];
  const hasEventLink = links.some((link) => link.kind === 'event');
  const hasContactLink = links.some((link) => link.kind === 'contact');
  if (hasContactLink && !hasEventLink) {
    return 'Its birthday was deleted';
  }
  return 'Its event was deleted';
}

export function buildEventDeletedTaskNotices(tasks: readonly Task[]): TaskNotificationNotice[] {
  const notices: TaskNotificationNotice[] = [];
  const seen = new Set<string>();
  const visit = (task: Task) => {
    if (seen.has(task.id)) return;
    seen.add(task.id);
    if (task.follow_event_deleted && !task.deleted_at && !task.archived_at) {
      notices.push({
        id: task.id,
        revision: 'event-deleted',
        taskID: task.id,
        taskRef: task.ref,
        title: task.title.trim() || 'Untitled task',
        detail: eventDeletedBannerText(task),
        tone: 'warn',
        actionLabel: 'Open task',
        testID: `notification-task-event-deleted-${task.ref}`,
      });
    }
    for (const sub of task.subtasks ?? []) {
      visit(sub);
    }
  };
  for (const task of tasks) {
    visit(task);
  }
  return notices;
}

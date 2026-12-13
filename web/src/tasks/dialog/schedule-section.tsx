import { useId } from 'react';
import type { TimeFormat, WeekStart } from '../../lib/date-time';
import { TimeCombobox } from '../../components/ui/time-combobox';
import { formatDueDate, normalizeTaskClockTime } from '../api/format';
import type { Task, TaskDialogSlots, TaskFollow } from '../api/types';
import { formatFollowSummary } from '../follow';
import { RecurrencePicker, RecurringShowFromField } from '../recurrence-picker';
import {
  FollowLeadField,
  selectValueToReminderInput,
  TaskDatePickerField,
  TaskReminderField,
  type TaskReminderDefaults,
} from './fields';
import type { TaskDialogAutosave } from './use-task-dialog-autosave';
import './dialog.css';

export interface PendingDetach {
  follow: TaskFollow;
  apply: () => void;
}

export function TaskDialogScheduleSection({
  task,
  today,
  weekStart,
  timeFormat,
  reminderDefaults,
  dialogEl,
  detachCancelSeq,
  showingTaskNow,
  stoppingRepeating,
  autosave,
  slots,
  onRequestDetach,
  onShowNow,
  onStopRepeating,
}: {
  task: Task;
  today: string;
  weekStart: WeekStart;
  timeFormat: TimeFormat;
  reminderDefaults: TaskReminderDefaults;
  dialogEl: HTMLDialogElement | null;
  detachCancelSeq: number;
  showingTaskNow: boolean;
  stoppingRepeating: boolean;
  autosave: TaskDialogAutosave;
  slots?: TaskDialogSlots;
  onRequestDetach: (pending: PendingDetach) => void;
  onShowNow: () => void;
  onStopRepeating: () => void;
}) {
  const dueTimeID = useId();
  const dueTimeLabelID = useId();

  if (slots?.schedule) {
    return <div data-testid="task-dialog-schedule-slot">{slots.schedule(task)}</div>;
  }

  const {
    scheduleDraft,
    setScheduleDraft,
    conflict,
    pendingPatchRef,
    queuePatch,
  } = autosave;

  const effectiveDueDate = scheduleDraft?.dueDate !== undefined ? scheduleDraft.dueDate : (task.due_date ?? '');
  const effectiveDueTime = scheduleDraft?.dueTime !== undefined ? scheduleDraft.dueTime : (task.due_time ?? '');
  const effectiveReminder = scheduleDraft?.reminder !== undefined
    ? (scheduleDraft.reminder ?? undefined)
    : task.reminder;

  const renderShowNowNote = (label: string) => (
    <div className="task-dialog-upcoming-note" data-testid="task-dialog-upcoming-hint">
      <span>{label}</span>
      <button
        type="button"
        className="task-dialog-show-now"
        data-testid="task-dialog-show-now"
        disabled={showingTaskNow || conflict}
        onClick={onShowNow}
      >
        Show now
      </button>
    </div>
  );

  const followShowNowFooter =
    task.completed_at && task.return_date && task.return_date > today
      ? renderShowNowNote(`Back ${formatDueDate(task.return_date, today)}`)
      : task.start_date && task.start_date > today && !task.completed_at
        ? renderShowNowNote(`In Upcoming until ${formatDueDate(task.start_date, today)}`)
        : undefined;

  const recurringShowNowFooter =
    task.completed_at && task.return_date && task.return_date > today
      ? renderShowNowNote(`Back ${formatDueDate(task.return_date, today)}`)
      : undefined;

  const startDateFooter =
    task.start_date && task.start_date > today && !task.completed_at
      ? renderShowNowNote(`In Upcoming until ${formatDueDate(task.start_date, today)}`)
      : undefined;

  return (
    <>
      <TaskDatePickerField
        label="Due date"
        value={effectiveDueDate}
        today={today}
        weekStart={weekStart}
        placeholder="No due date"
        disabled={conflict}
        allowClear={!task.has_recurrence || Boolean(task.follow)}
        testID="task-dialog-due-date"
        clearTestID="task-dialog-due-date-clear"
        onChange={(nextDate) => {
          const applyDueDateChange = (detachFollow: boolean) => {
            const followPatch = detachFollow ? { follow: { kind: 'none' as const } } : {};
            if (!nextDate) {
              delete pendingPatchRef.current.reminder;
              setScheduleDraft({ dueDate: '', dueTime: '', reminder: null });
              queuePatch({ ...followPatch, due_date: '', due_time: '' }, true);
            } else {
              if (!effectiveDueDate) {
                delete pendingPatchRef.current.reminder;
                const def = selectValueToReminderInput(reminderDefaults.date);
                setScheduleDraft({
                  dueDate: nextDate,
                  dueTime: '',
                  reminder: def.kind === 'none' ? null : def,
                });
              } else {
                setScheduleDraft((prev) => ({ ...prev, dueDate: nextDate }));
              }
              queuePatch({ ...followPatch, due_date: nextDate }, true);
            }
          };
          if (task.follow) {
            onRequestDetach({
              follow: task.follow,
              apply: () => applyDueDateChange(true),
            });
            return;
          }
          applyDueDateChange(false);
        }}
        footer={
          <>
            {task.follow && (
              <span className="task-dialog-follow-summary" data-testid="task-dialog-follow-summary">
                {formatFollowSummary(task.follow)}
              </span>
            )}
            {task.scheduled_due_date && task.due_date && task.scheduled_due_date !== task.due_date && (
              <span className="task-dialog-schedule-note" data-testid="task-dialog-scheduled-hint">
                Scheduled {formatDueDate(task.scheduled_due_date, today)}
              </span>
            )}
          </>
        }
      />
      <div className="task-field">
        <label id={dueTimeLabelID} className="task-field-label" htmlFor={dueTimeID}>
          Due time
        </label>
        <TimeCombobox
          key={`due-time-${detachCancelSeq}-${Boolean(effectiveDueDate)}`}
          id={dueTimeID}
          label="Due time"
          labelledBy={dueTimeLabelID}
          value={effectiveDueTime}
          timeFormat={timeFormat}
          disabled={!effectiveDueDate || conflict}
          allowClear
          clearTestID="task-dialog-due-time-clear"
          testID="task-dialog-due-time"
          size="compact"
          align="end"
          placeholder={!effectiveDueDate ? 'Set a due date first' : timeFormat === '24h' ? 'Add time (e.g. 17:00)' : 'Add time (e.g. 5pm)'}
          portalContainer={dialogEl}
          onChange={(nextTime) => {
            const hhmm = normalizeTaskClockTime(nextTime);
            const applyDueTimeChange = (detachFollow: boolean) => {
              const followPatch = detachFollow ? { follow: { kind: 'none' as const } } : {};
              const hadTime = Boolean(effectiveDueTime);
              const willHaveTime = Boolean(hhmm);
              if (hadTime !== willHaveTime) {
                delete pendingPatchRef.current.reminder;
                const def = selectValueToReminderInput(
                  willHaveTime ? reminderDefaults.timed : reminderDefaults.date,
                );
                setScheduleDraft((prev) => ({
                  ...prev,
                  dueDate: effectiveDueDate,
                  dueTime: hhmm,
                  reminder: def.kind === 'none' ? null : def,
                }));
              } else {
                setScheduleDraft((prev) => ({ ...prev, dueTime: hhmm }));
              }
              queuePatch({ ...followPatch, due_time: hhmm }, true);
            };
            if (task.follow) {
              onRequestDetach({
                follow: task.follow,
                apply: () => applyDueTimeChange(true),
              });
              return;
            }
            applyDueTimeChange(false);
          }}
        />
      </div>
      <TaskReminderField
        hasDueDate={Boolean(effectiveDueDate)}
        hasDueTime={Boolean(effectiveDueDate && effectiveDueTime)}
        reminder={effectiveReminder}
        defaults={reminderDefaults}
        timeFormat={timeFormat}
        disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
        onChange={(nextReminder) => {
          setScheduleDraft((prev) => ({
            ...prev,
            reminder: nextReminder.kind === 'none' ? null : nextReminder,
          }));
          queuePatch({ reminder: nextReminder }, true);
        }}
      />
      {task.follow ? (
        <FollowLeadField
          follow={task.follow}
          disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
          onChange={(nextDays) => {
            if (!task.follow) return;
            const followInput =
              task.follow.kind === 'birthday'
                ? {
                    kind: 'birthday' as const,
                    contact_id: task.follow.contact_id,
                    show_days_before: nextDays,
                  }
                : {
                    kind: 'event' as const,
                    event_id: task.follow.event_id,
                    show_days_before: nextDays,
                  };
            queuePatch({ follow: followInput }, true);
          }}
          footer={followShowNowFooter}
        />
      ) : !task.parent_id && task.has_recurrence && task.recurrence ? (
        <RecurringShowFromField
          recurrence={task.recurrence}
          disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
          onChange={(nextRecurrence) => queuePatch({ recurrence: nextRecurrence }, true)}
          footer={recurringShowNowFooter}
        />
      ) : (
        <TaskDatePickerField
          label="Show on Board from"
          value={task.start_date ?? ''}
          today={today}
          weekStart={weekStart}
          placeholder="Immediately"
          disabled={conflict}
          testID="task-dialog-start-date"
          clearTestID="task-dialog-start-date-clear"
          onChange={(nextStart) => queuePatch({ start_date: nextStart }, true)}
          footer={startDateFooter}
        />
      )}
      {!task.parent_id && (
        <>
          <RecurrencePicker
            key={`recurrence-${detachCancelSeq}`}
            recurrence={task.recurrence}
            hasDueDate={Boolean(task.due_date)}
            weekStart={weekStart}
            disabled={conflict || Boolean(task.archived_at || task.deleted_at)}
            stopping={stoppingRepeating}
            onChange={(nextRecurrence) => {
              if (task.follow) {
                onRequestDetach({
                  follow: task.follow,
                  apply: () =>
                    queuePatch(
                      { follow: { kind: 'none' }, recurrence: nextRecurrence },
                      true,
                    ),
                });
                return;
              }
              queuePatch({ recurrence: nextRecurrence }, true);
            }}
            onStopRepeating={onStopRepeating}
          />
          {task.follow?.repeating && (
            <span className="task-dialog-schedule-note" data-testid="task-dialog-follow-repeat-note">
              {task.follow.kind === 'birthday'
                ? 'Repeats yearly with birthday'
                : 'Repeats with event schedule'}
            </span>
          )}
        </>
      )}
    </>
  );
}

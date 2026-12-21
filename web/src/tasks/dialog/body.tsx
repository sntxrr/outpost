import { useQuery } from '@tanstack/react-query';
import { useNavigate } from '@tanstack/react-router';
import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type MutableRefObject,
} from 'react';
import { preferencesQuery } from '../../api/queries';
import { useReportOpenNotificationTarget } from '../../notifications/web-push';
import { recordRecentItem } from '../../shell/recent-items';
import { useTasksCalendarPrefs } from '../api/queries';
import type { Task, TaskActionExtensions, TaskColumn, TaskDialogSlots } from '../api/types';
import type { TasksView } from '../search-params';
import { TaskCheck } from '../card';
import { formatRecurrenceHistory } from '../recurrence-picker';
import { TaskTagEditor } from '../tag-picker';
import { Field, FollowDetachConfirmDialog, type TaskReminderDefaults } from './fields';
import { TaskDialogBanners, TaskDialogHeader } from './header';
import { dialogSiblings, formatFooterDate } from './helpers';
import { DialogMarkdownEditor } from './lazy-markdown-editor';
import { TaskDialogLinksSection, TaskDialogWaitingSection } from './links-waiting-section';
import { TaskDialogScheduleSection, type PendingDetach } from './schedule-section';
import { TaskDialogSubtasksSection } from './subtasks-section';
import { useTaskDialogActions } from './use-task-dialog-actions';
import { useTaskDialogAutosave } from './use-task-dialog-autosave';
import { useTaskDialogKeyboard } from './use-task-dialog-keyboard';
import './dialog.css';

export interface TaskDialogBodyProps {
  userID: string;
  task: Task;
  parentTask: Task | null;
  view: TasksView;
  listDoneOpen: boolean;
  today: string;
  columns: readonly TaskColumn[];
  contextTasks: readonly Task[];
  pendingToggle: boolean;
  paused: boolean;
  dialogEl: HTMLDialogElement | null;
  flushRef: MutableRefObject<() => void>;
  stepFocusRef: MutableRefObject<'prev' | 'next' | null>;
  onNavigateTask: (nextRef: string) => void;
  onBack: () => void;
  onClose: (overrideTask?: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
  actionExtensions?: TaskActionExtensions;
}

export function TaskDialogBody({
  userID,
  task,
  parentTask,
  view,
  listDoneOpen,
  today,
  columns,
  contextTasks,
  pendingToggle,
  paused,
  dialogEl,
  flushRef,
  stepFocusRef,
  onNavigateTask,
  onBack,
  onClose,
  onToggleDone,
  slots,
  actionExtensions,
}: TaskDialogBodyProps) {
  const navigate = useNavigate();
  const { timezone, weekStart, timeFormat } = useTasksCalendarPrefs(userID);
  const { data: prefs } = useQuery(preferencesQuery(userID));
  const reminderDefaults: TaskReminderDefaults = {
    timed: prefs?.tasks_default_timed_reminder ?? 'at_time',
    date: prefs?.tasks_default_date_reminder ?? 'none',
    dateTime: prefs?.tasks_date_reminder_time || '09:00',
  };
  useReportOpenNotificationTarget(task.id);

  const [pendingDetach, setPendingDetach] = useState<PendingDetach | null>(null);
  const [detachCancelSeq, setDetachCancelSeq] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const waitingInputRef = useRef<HTMLInputElement | null>(null);

  const autosave = useTaskDialogAutosave({ userID, task, timezone, flushRef });

  const focusWaitingInput = useCallback(() => {
    requestAnimationFrame(() => {
      const el = waitingInputRef.current;
      if (!el) return;
      el.scrollIntoView({ block: 'nearest' });
      el.focus();
    });
  }, []);

  const actions = useTaskDialogActions({
    userID,
    task,
    autosave,
    onClose,
    onToggleDone,
    actionExtensions,
    focusWaitingInput,
  });

  const siblings = useMemo(
    () => dialogSiblings(task, contextTasks, columns, view, today, parentTask, listDoneOpen),
    [columns, contextTasks, listDoneOpen, parentTask, task, today, view],
  );
  const currentIndex = siblings.findIndex((s) => s.id === task.id);
  const prev = currentIndex > 0 ? siblings[currentIndex - 1] : undefined;
  const next = currentIndex >= 0 && currentIndex < siblings.length - 1 ? siblings[currentIndex + 1] : undefined;

  useTaskDialogKeyboard({
    paused,
    menuOpen,
    hasPendingDetach: Boolean(pendingDetach),
    dialogEl,
    prev,
    next,
    autosave,
    actionExtensions,
    onNavigateTask,
    onToggleCurrentDone: actions.handleToggleCurrentDone,
    onFocusWaitingInput: focusWaitingInput,
    onArchive: actions.handleArchiveFromDialog,
    onDelete: actions.handleDelete,
  });

  const column = columns.find((c) => c.id === task.column_id);

  useEffect(() => {
    if (task.deleted_at) return;
    recordRecentItem(userID, {
      kind: 'task',
      id: task.id,
      title: task.title,
      taskRef: task.ref,
      subtitle: column?.name,
    });
  }, [column?.name, task.deleted_at, task.id, task.ref, task.title, userID]);

  const mainSections = slots?.sections?.filter((s) => s.column === 'main') ?? [];
  const fieldSections = slots?.sections?.filter((s) => s.column === 'fields') ?? [];

  return (
    <div className="task-dialog-body">
      <TaskDialogHeader
        task={task}
        parentTask={parentTask}
        column={column}
        title={autosave.title}
        columns={columns}
        prev={prev}
        next={next}
        menuOpen={menuOpen}
        setMenuOpen={setMenuOpen}
        dialogEl={dialogEl}
        stepFocusRef={stepFocusRef}
        slots={slots}
        dialogActionExtensions={actions.dialogActionExtensions}
        onSettleTitleAndFlush={autosave.settleTitleAndFlush}
        onNavigateTask={onNavigateTask}
        onBack={onBack}
        onClose={() => onClose()}
        onToggleCurrentDone={actions.handleToggleCurrentDone}
        onColumnChange={actions.handleColumnChange}
        onSetPriority={(priority) => autosave.queuePatch({ priority }, true)}
        onMakeTask={actions.handleMakeTask}
        onDelete={actions.handleDelete}
      />

      <TaskDialogBanners
        task={task}
        conflict={autosave.conflict}
        reloading={autosave.reloading}
        keepingAfterEventDeleted={actions.keepingAfterEventDeleted}
        deletingTask={actions.deletingTask}
        hasUnarchiveAction={Boolean(actionExtensions?.onUnarchive)}
        onUnarchive={actions.handleUnarchiveFromDialog}
        onKeepAfterEventDeleted={actions.handleKeepAfterEventDeleted}
        onDelete={actions.handleDelete}
        onReloadLatest={() => void autosave.handleReloadLatest()}
      />

      <div className="task-dialog-columns">
        <div className="task-dialog-main" data-testid="task-dialog-main">
          <div className="task-dialog-title-row">
            <TaskCheck
              task={task}
              today={today}
              disabled={pendingToggle || autosave.conflict || Boolean(task.archived_at || task.deleted_at)}
              onToggle={actions.handleToggleCurrentDone}
            />
            <input
              type="text"
              className="task-dialog-title"
              data-testid="task-dialog-title"
              aria-label="Title"
              value={autosave.title}
              disabled={autosave.conflict}
              onChange={(event) => autosave.handleTitleChange(event.target.value)}
              onBlur={autosave.settleTitleAndFlush}
              onKeyDown={(event) => {
                if (event.key === 'Enter') {
                  event.preventDefault();
                  autosave.settleTitleAndFlush();
                  event.currentTarget.blur();
                }
              }}
            />
          </div>

          <div className="task-dialog-description">
            <Suspense fallback={<div className="task-dialog-description-loading" aria-busy="true" />}>
              <DialogMarkdownEditor
                standalone
                surface="task"
                showFormatBar
                readOnly={autosave.conflict}
                docKey={`${task.id}:${autosave.reloadSeq}`}
                userID={userID}
                initialContent={task.description}
                placeholder="Add a description (Markdown)…"
                ariaLabel="Description"
                enableTaskLinks
                testID="task-dialog-description"
                onChange={(nextDesc) => autosave.queuePatch({ description: nextDesc })}
                onBlur={autosave.flushPending}
                onOpenTask={(ref) => {
                  autosave.settleTitleAndFlush();
                  onNavigateTask(ref);
                }}
                onOpenNote={(noteID, line) => {
                  autosave.settleTitleAndFlush();
                  void navigate({ to: '/notes/$noteId', params: { noteId: noteID }, search: line ? { line } : {} });
                }}
              />
            </Suspense>
          </div>

          <TaskDialogSubtasksSection
            userID={userID}
            task={task}
            today={today}
            timeFormat={timeFormat}
            pendingToggle={pendingToggle}
            movingTask={actions.movingTask}
            conflict={autosave.conflict}
            onSettleTitleAndFlush={autosave.settleTitleAndFlush}
            onNavigateTask={onNavigateTask}
            onToggleDone={onToggleDone}
            onMakeTask={actions.handleMakeTask}
          />

          <TaskDialogLinksSection
            userID={userID}
            task={task}
            timezone={timezone}
            autosave={autosave}
            slots={slots}
            onNavigateTask={onNavigateTask}
            onClose={onClose}
          />

          {mainSections.map((section) => (
            <div key={section.id} data-slot-id={section.id}>
              {section.render(task)}
            </div>
          ))}
        </div>

        <aside className="task-dialog-fields" data-testid="task-dialog-fields">
          <Field label="Stage">
            <select
              aria-label="Stage"
              data-testid="task-dialog-column"
              value={task.column_id}
              disabled={Boolean(task.parent_id) || actions.movingTask || autosave.conflict}
              onChange={(event) => actions.handleColumnChange(event.target.value)}
            >
              {columns.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </Field>

          <TaskDialogScheduleSection
            task={task}
            today={today}
            weekStart={weekStart}
            timeFormat={timeFormat}
            reminderDefaults={reminderDefaults}
            dialogEl={dialogEl}
            detachCancelSeq={detachCancelSeq}
            showingTaskNow={actions.showingTaskNow}
            stoppingRepeating={actions.stoppingRepeating}
            autosave={autosave}
            slots={slots}
            onRequestDetach={setPendingDetach}
            onShowNow={actions.handleShowNow}
            onStopRepeating={actions.handleStopRepeating}
          />

          <Field label="Priority">
            <select
              aria-label="Priority"
              data-testid="task-dialog-priority"
              value={task.priority}
              disabled={autosave.conflict}
              onChange={(event) =>
                autosave.queuePatch({ priority: event.target.value as Task['priority'] }, true)
              }
            >
              <option value="none">None</option>
              <option value="low">Low</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>

          <Field label="Tags">
            <div data-testid="task-dialog-tags-slot">
              {slots?.tags ? (
                slots.tags(task)
              ) : (
                <TaskTagEditor
                  userID={userID}
                  tags={task.tags ?? []}
                  disabled={autosave.conflict || Boolean(task.archived_at || task.deleted_at)}
                  onChange={(nextTags) => autosave.queuePatch({ tags: nextTags }, true)}
                />
              )}
            </div>
          </Field>

          <TaskDialogWaitingSection
            userID={userID}
            task={task}
            timezone={timezone}
            autosave={autosave}
            waitingInputRef={waitingInputRef}
            slots={slots}
            onClose={onClose}
          />

          {fieldSections.map((section) => (
            <div key={section.id} data-slot-id={section.id}>
              {section.render(task)}
            </div>
          ))}
        </aside>
      </div>

      <footer className="task-dialog-footer" data-testid="task-dialog-footer">
        <span>
          Created {formatFooterDate(task.created_at, timezone)} · Updated {formatFooterDate(task.updated_at, timezone)}
        </span>
        {task.has_recurrence &&
          (slots?.recurrenceHistory ? (
            slots.recurrenceHistory(task)
          ) : (
            <span data-testid="task-dialog-recurrence-history">
              {formatRecurrenceHistory(task.completion_count ?? 0, task.last_completed_at, (iso) =>
                formatFooterDate(iso, timezone),
              )}
            </span>
          ))}
      </footer>

      {pendingDetach && (
        <FollowDetachConfirmDialog
          follow={pendingDetach.follow}
          onCancel={() => {
            setPendingDetach(null);
            setDetachCancelSeq((n) => n + 1);
          }}
          onProceed={() => {
            const action = pendingDetach.apply;
            setPendingDetach(null);
            action();
          }}
        />
      )}
    </div>
  );
}

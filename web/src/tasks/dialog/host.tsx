import { ArrowLeft, X } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { APIError } from '../../api/result';
import '../../components/ui/dialog.css';
import { PHONE_OVERLAY_CLASSES, useOverlayHistory } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import { useTask } from '../api/queries';
import type { Task, TaskActionExtensions, TaskColumn, TaskDialogSlots } from '../api/types';
import type { TasksView } from '../search-params';
import './dialog.css';
import { TaskDialogBody } from './body';
import { NewTaskDialogBody } from './new-task-dialog';

export interface TaskDialogHostProps {
  userID: string;
  taskRef: string | null;
  draftColumnID?: string | null;
  /** True when the open task is already backed by a `/tasks/$taskRef` route entry. */
  routeBacked?: boolean;
  view: TasksView;
  listDoneOpen?: boolean;
  today: string;
  columns: readonly TaskColumn[];
  contextTasks: readonly Task[];
  pendingToggle: boolean;
  paused?: boolean;
  onNavigateTask: (nextRef: string) => void;
  onClose: (closedTask: Task | null) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  slots?: TaskDialogSlots;
  actionExtensions?: TaskActionExtensions;
}

export function TaskDialogHost({
  userID,
  taskRef,
  draftColumnID = null,
  routeBacked = false,
  view,
  listDoneOpen = false,
  today,
  columns,
  contextTasks,
  pendingToggle,
  paused = false,
  onNavigateTask,
  onClose,
  onToggleDone,
  slots,
  actionExtensions,
}: TaskDialogHostProps) {
  const isPhone = useIsPhone();
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [dialogEl, setDialogEl] = useState<HTMLDialogElement | null>(null);
  const flushRef = useRef<() => void>(() => {});
  const pressedOutsideRef = useRef(false);
  const pendingSubtaskEscapeRef = useRef(false);
  const stepFocusRef = useRef<'prev' | 'next' | null>(null);

  const isOpen = Boolean(taskRef) || Boolean(draftColumnID);
  const isOpenRef = useRef(isOpen);
  isOpenRef.current = isOpen;

  const { data: fetchedTask, isLoading, error } = useTask(userID, taskRef);

  // Use cached task from contextTasks for instant initial render when available.
  const cachedTask = useMemo(() => {
    if (!taskRef) return undefined;
    const norm = taskRef.trim().toLowerCase();
    for (const t of contextTasks) {
      if (t.id === taskRef || t.ref.toLowerCase() === norm) return t;
      for (const sub of t.subtasks ?? []) {
        if (sub.id === taskRef || sub.ref.toLowerCase() === norm) return sub;
      }
    }
    return undefined;
  }, [contextTasks, taskRef]);

  const task = fetchedTask ?? cachedTask ?? null;
  const { data: fetchedParent } = useTask(userID, task?.parent_id ?? null);
  const parentTask = useMemo(() => {
    if (!task?.parent_id) return null;
    return fetchedParent ?? contextTasks.find((t) => t.id === task.parent_id) ?? null;
  }, [contextTasks, fetchedParent, task?.parent_id]);

  const setRef = useCallback((node: HTMLDialogElement | null) => {
    dialogRef.current = node;
    setDialogEl(node);
  }, []);

  useLayoutEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (isOpen && !dialog.open) {
      dialog.showModal();
    } else if (!isOpen && dialog.open) {
      dialog.close();
    }
  }, [isOpen, taskRef, draftColumnID]);

  // Clear pendingSubtaskEscapeRef once navigation to the parent task settles so
  // a later close event on the parent task never mistakenly reopens the dialog.
  useEffect(() => {
    pendingSubtaskEscapeRef.current = false;
  }, [taskRef]);

  const handleClose = useCallback(
    (overrideTask?: Task | null) => {
      pendingSubtaskEscapeRef.current = false;
      stepFocusRef.current = null;
      flushRef.current();
      onClose(overrideTask === undefined ? task : overrideTask);
    },
    [onClose, task],
  );

  const handleEscape = useCallback((): boolean => {
    flushRef.current();
    if (task?.parent_id) {
      pendingSubtaskEscapeRef.current = true;
      const parentTarget = parentTask?.ref ?? task.parent_id;
      onNavigateTask(parentTarget);
      return true;
    }
    pendingSubtaskEscapeRef.current = false;
    stepFocusRef.current = null;
    onClose(task);
    return false;
  }, [onClose, onNavigateTask, parentTask?.ref, task]);

  const handleEscapeRef = useRef(handleEscape);
  handleEscapeRef.current = handleEscape;

  // Non-route-backed Task pages (new-task drafts on phone, Calendar, Workbench)
  // push a router-safe phone overlay history entry; route-backed `/tasks/$taskRef`
  // pages already own a route history entry and pop cleanly via router history.
  useOverlayHistory({
    open: isOpen,
    enabled: !routeBacked,
    nativeDialog: true,
    onClose: () => {
      const stayedOnParent = handleEscapeRef.current();
      if (stayedOnParent) return false;
    },
  });

  const isOutsideDialog = (event: React.PointerEvent<HTMLDialogElement>, dialog: HTMLDialogElement) => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left
      || event.clientX > rect.right
      || event.clientY < rect.top
      || event.clientY > rect.bottom
    );
  };

  const label = task ? `${task.ref} ${task.title}` : draftColumnID ? 'New task' : 'Task';

  return (
    <dialog
      ref={setRef}
      className={`task-dialog ${PHONE_OVERLAY_CLASSES.page}`}
      data-phone-form={isPhone ? 'page' : undefined}
      data-testid={isOpen ? 'task-dialog' : undefined}
      aria-label={label}
      onCancel={(event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        handleEscape();
      }}
      onClose={(event) => {
        if (event.target !== event.currentTarget) return;
        const dialog = event.currentTarget;
        if (pendingSubtaskEscapeRef.current) {
          pendingSubtaskEscapeRef.current = false;
          // Chromium can bypass cancel.preventDefault() when Esc is pressed
          // with no prior user activation (e.g. immediately after a deep link).
          // Keep the dialog open while stepping back to the parent task.
          if (isOpenRef.current && !dialog.open) {
            dialog.showModal();
          }
          return;
        }
        if (isOpenRef.current) {
          // If the browser closed the modal itself on a top-level task, sync
          // router/selection state so the app never thinks the dialog is open.
          handleClose();
        }
      }}
      onPointerDown={(event) => {
        if (isPhone) {
          pressedOutsideRef.current = false;
          return;
        }
        pressedOutsideRef.current = event.target === event.currentTarget && isOutsideDialog(event, event.currentTarget);
      }}
      onPointerUp={(event) => {
        if (isPhone) {
          pressedOutsideRef.current = false;
          return;
        }
        const wasOutside = pressedOutsideRef.current;
        pressedOutsideRef.current = false;
        if (wasOutside && event.target === event.currentTarget && isOutsideDialog(event, event.currentTarget)) {
          handleClose();
        }
      }}
    >
      {isOpen && task && (
        <TaskDialogBody
          key={task.id}
          userID={userID}
          task={task}
          parentTask={parentTask}
          view={view}
          listDoneOpen={listDoneOpen}
          today={today}
          columns={columns}
          contextTasks={contextTasks}
          pendingToggle={pendingToggle}
          paused={paused}
          dialogEl={dialogEl}
          flushRef={flushRef}
          stepFocusRef={stepFocusRef}
          onNavigateTask={onNavigateTask}
          onBack={handleEscape}
          onClose={handleClose}
          onToggleDone={onToggleDone}
          slots={slots}
          actionExtensions={actionExtensions}
        />
      )}
      {isOpen && !task && draftColumnID && (
        <NewTaskDialogBody
          key={`draft-${draftColumnID}`}
          userID={userID}
          columnID={draftColumnID}
          columns={columns}
          today={today}
          dialogEl={dialogEl}
          flushRef={flushRef}
          onCreated={onNavigateTask}
          onClose={() => onClose(null)}
        />
      )}
      {isOpen && !task && !draftColumnID && (
        <div className="task-dialog-body">
          {isPhone ? (
            <header className={`task-dialog-header ${PHONE_OVERLAY_CLASSES.pageBar}`}>
              <button
                type="button"
                className="icon-button phone-page-back"
                aria-label="Back"
                data-testid="task-dialog-close"
                onClick={() => handleClose()}
              >
                <ArrowLeft size={18} aria-hidden="true" />
              </button>
              <h2 className="task-dialog-phone-title">{taskRef ?? 'Task'}</h2>
              <span aria-hidden="true" />
            </header>
          ) : (
            <header className="task-dialog-header">
              <span className="task-dialog-crumbs">{taskRef ?? 'Task'}</span>
              <div className="task-dialog-nav">
                <button
                  type="button"
                  className="icon-button"
                  aria-label="Close"
                  data-testid="task-dialog-close"
                  onClick={() => handleClose()}
                >
                  <X size={16} aria-hidden="true" />
                </button>
              </div>
            </header>
          )}
          <div className="task-dialog-status" role="status">
            {isLoading
              ? 'Loading task…'
              : error instanceof APIError && error.status === 404
                ? `Task ${taskRef} could not be found.`
                : 'Could not load this task.'}
          </div>
        </div>
      )}
    </dialog>
  );
}

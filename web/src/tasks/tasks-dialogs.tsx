import { useId, useMemo, useRef, useState } from 'react';
import type { TimeFormat, WeekStart } from '../calendar/dates';
import { Dialog } from '../components/ui/dialog';
import type { Task, TaskColumn } from './api/types';
import { TaskSnoozeDialog } from './snooze-menu';
import { TaskTagActionDialog } from './tag-picker';
import { orderedBoardTasks } from './task-dialog';
import { WaitingOnDialog } from './waiting-picker';
import './dialog/dialog.css';

export function MakeSubtaskDialog({
  task,
  tasks,
  columns,
  pending,
  onPick,
  close,
}: {
  task: Task;
  tasks: readonly Task[];
  columns: readonly TaskColumn[];
  pending: boolean;
  onPick: (parent: Task) => void;
  close: () => void;
}) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listboxID = useId();
  const optionPrefix = useId();

  const columnNameByID = useMemo(() => {
    const map = new Map<string, string>();
    for (const col of columns) map.set(col.id, col.name);
    return map;
  }, [columns]);

  const candidates = useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderedBoardTasks(tasks, columns).filter((t) => {
      if (t.id === task.id || t.parent_id || t.deleted_at || t.archived_at) return false;
      if (!q) return true;
      const colName = (columnNameByID.get(t.column_id) ?? '').toLowerCase();
      return (
        t.title.toLowerCase().includes(q) ||
        t.ref.toLowerCase().includes(q) ||
        colName.includes(q)
      );
    });
  }, [columnNameByID, columns, query, task.id, tasks]);

  const clampedIdx = candidates.length > 0 ? Math.min(activeIdx, candidates.length - 1) : 0;
  const activeOptionID = candidates[clampedIdx] ? `${optionPrefix}-${candidates[clampedIdx]!.id}` : undefined;
  const subCount = (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at).length;

  return (
    <Dialog
      title={`Make ${task.ref} a subtask of…`}
      testID="tasks-make-subtask-dialog"
      close={() => {
        if (!pending) close();
      }}
      initialFocus={inputRef}
    >
      <div className="tasks-nest-dialog">
        {subCount > 0 && (
          <p className="tasks-nest-note">
            Its {subCount} {subCount === 1 ? 'subtask' : 'subtasks'} will move alongside it under the new parent.
          </p>
        )}
        <input
          ref={inputRef}
          type="search"
          role="combobox"
          aria-expanded={candidates.length > 0}
          aria-controls={listboxID}
          aria-autocomplete="list"
          aria-activedescendant={activeOptionID}
          className="tasks-nest-search"
          placeholder="Search tasks by title or T- number…"
          aria-label="Choose parent task"
          data-testid="tasks-make-subtask-search"
          value={query}
          disabled={pending}
          onChange={(event) => {
            setQuery(event.target.value);
            setActiveIdx(0);
          }}
          onKeyDown={(event) => {
            if (event.key === 'ArrowDown') {
              event.preventDefault();
              setActiveIdx((i) => Math.min(i + 1, Math.max(0, candidates.length - 1)));
            } else if (event.key === 'ArrowUp') {
              event.preventDefault();
              setActiveIdx((i) => Math.max(i - 1, 0));
            } else if (event.key === 'Enter') {
              const chosen = candidates[clampedIdx];
              if (chosen && !pending) {
                event.preventDefault();
                onPick(chosen);
              }
            }
          }}
        />
        {candidates.length === 0 ? (
          <p className="tasks-nest-empty">No matching parent tasks.</p>
        ) : (
          <ul
            id={listboxID}
            className="tasks-nest-list"
            role="listbox"
            aria-label="Parent task candidates"
          >
            {candidates.map((candidate, idx) => (
              <li
                key={candidate.id}
                id={`${optionPrefix}-${candidate.id}`}
                role="option"
                aria-selected={idx === clampedIdx}
                aria-disabled={pending || undefined}
                className="tasks-nest-option"
                data-active={idx === clampedIdx ? 'true' : undefined}
                data-testid={`tasks-make-subtask-option-${candidate.ref}`}
                onMouseEnter={() => setActiveIdx(idx)}
                onClick={() => {
                  if (!pending) onPick(candidate);
                }}
              >
                <span className="tasks-nest-option-ref">{candidate.ref}</span>
                <span className="tasks-nest-option-title">{candidate.title}</span>
                <span className="tasks-nest-option-col">
                  {columnNameByID.get(candidate.column_id) ?? ''}
                </span>
              </li>
            ))}
          </ul>
        )}
      </div>
    </Dialog>
  );
}

export function DeleteColumnDialog({
  column,
  cardCount,
  columns,
  defaultTargetID,
  pending,
  onConfirm,
  close,
}: {
  column: TaskColumn;
  cardCount: number;
  columns: readonly TaskColumn[];
  defaultTargetID: string;
  pending: boolean;
  onConfirm: (transferToColumnID: string) => Promise<void>;
  close: () => void;
}) {
  const destinations = useMemo(
    () => columns.filter((c) => c.id !== column.id),
    [column.id, columns],
  );
  const [transferToID, setTransferToID] = useState(
    destinations.find((c) => c.id === defaultTargetID)?.id ?? destinations[0]?.id ?? '',
  );
  const [error, setError] = useState<string>();
  const cancelRef = useRef<HTMLButtonElement>(null);
  const selectID = useId();

  return (
    <Dialog
      title={`Delete “${column.name}” permanently?`}
      testID="tasks-delete-column-dialog"
      dirty={pending ? true : undefined}
      close={() => {
        if (!pending) close();
      }}
      initialFocus={cancelRef}
    >
      <form
        className="tasks-delete-column-form"
        onSubmit={async (event) => {
          event.preventDefault();
          if (pending || !transferToID) return;
          setError(undefined);
          try {
            await onConfirm(transferToID);
          } catch (err) {
            setError(err instanceof Error ? err.message : 'Could not delete stage.');
          }
        }}
      >
        <p className="tasks-delete-column-copy">
          {cardCount > 0
            ? `Move ${cardCount} ${cardCount === 1 ? 'card' : 'cards'} from “${column.name}” to:`
            : `Choose where any cards belonging to “${column.name}” should move:`}
        </p>
        <div className="tasks-delete-column-field">
          <label htmlFor={selectID}>Destination stage</label>
          <select
            id={selectID}
            data-testid="tasks-delete-column-transfer"
            value={transferToID}
            disabled={pending}
            onChange={(event) => setTransferToID(event.target.value)}
          >
            {destinations.map((dest) => (
              <option key={dest.id} value={dest.id}>
                {dest.name}
              </option>
            ))}
          </select>
        </div>
        {error && (
          <p className="inline-error" role="alert">
            {error}
          </p>
        )}
        <div className="confirm-dialog-actions">
          <button
            ref={cancelRef}
            type="button"
            className="secondary-button"
            disabled={pending}
            onClick={close}
          >
            Cancel
          </button>
          <button
            type="submit"
            className="primary-button"
            data-tone="danger"
            disabled={pending || !transferToID}
            aria-busy={pending || undefined}
          >
            Delete stage permanently
          </button>
        </div>
      </form>
    </Dialog>
  );
}

export function TasksPageDialogs({
  userID,
  today,
  timezone,
  weekStart,
  timeFormat,
  tasks,
  columns,
  defaultDeleteTargetID,
  waitingDialogTask,
  nestDialogTask,
  tagDialog,
  snoozeDialog,
  deletingColumn,
  movePending,
  bulkPending,
  snoozePending,
  deleteColumnPending,
  onCloseWaiting,
  onCloseNest,
  onMakeSubtask,
  onCloseTag,
  onApplyTags,
  onCloseSnooze,
  onSnoozeTask,
  onCloseDeleteColumn,
  onConfirmDeleteColumn,
}: {
  userID: string;
  today: string;
  timezone: string;
  weekStart: WeekStart;
  timeFormat: TimeFormat;
  tasks: readonly Task[];
  columns: readonly TaskColumn[];
  defaultDeleteTargetID: string;
  waitingDialogTask: Task | null;
  nestDialogTask: Task | null;
  tagDialog: { targets: readonly Task[] } | null;
  snoozeDialog: { task: Task; mode: 'presets' | 'custom' } | null;
  deletingColumn: { column: TaskColumn; cardCount: number } | null;
  movePending: boolean;
  bulkPending: boolean;
  snoozePending: boolean;
  deleteColumnPending: boolean;
  onCloseWaiting: () => void;
  onCloseNest: () => void;
  onMakeSubtask: (source: Task, targetParent: Task) => void;
  onCloseTag: () => void;
  onApplyTags: (targets: readonly Task[], addTags: string[], removeTags: string[]) => Promise<void>;
  onCloseSnooze: () => void;
  onSnoozeTask: (task: Task, dueDate: string, dueTime?: string) => void;
  onCloseDeleteColumn: () => void;
  onConfirmDeleteColumn: (column: TaskColumn, transferToColumnID: string) => Promise<void>;
}) {
  return (
    <>
      {waitingDialogTask && (
        <WaitingOnDialog
          userID={userID}
          task={waitingDialogTask}
          close={onCloseWaiting}
        />
      )}
      {nestDialogTask && (
        <MakeSubtaskDialog
          task={nestDialogTask}
          tasks={tasks}
          columns={columns}
          pending={movePending}
          onPick={(parent) => {
            onMakeSubtask(nestDialogTask, parent);
            onCloseNest();
          }}
          close={onCloseNest}
        />
      )}
      {tagDialog && (
        <TaskTagActionDialog
          userID={userID}
          targets={tagDialog.targets}
          pending={bulkPending}
          onApply={(addTags, removeTags) => onApplyTags(tagDialog.targets, addTags, removeTags)}
          onClose={onCloseTag}
        />
      )}
      {snoozeDialog && (
        <TaskSnoozeDialog
          task={snoozeDialog.task}
          initialMode={snoozeDialog.mode}
          today={today}
          timezone={timezone}
          weekStart={weekStart}
          timeFormat={timeFormat}
          pending={snoozePending}
          onSnooze={(dueDate, dueTime) => onSnoozeTask(snoozeDialog.task, dueDate, dueTime)}
          onClose={onCloseSnooze}
        />
      )}
      {deletingColumn && (
        <DeleteColumnDialog
          column={deletingColumn.column}
          cardCount={deletingColumn.cardCount}
          columns={columns}
          defaultTargetID={defaultDeleteTargetID}
          pending={deleteColumnPending}
          onConfirm={(targetID) => onConfirmDeleteColumn(deletingColumn.column, targetID)}
          close={onCloseDeleteColumn}
        />
      )}
    </>
  );
}

import { Plus } from 'lucide-react';
import { useMemo, useRef, useState, type ReactNode } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import type { Task, TaskCardSlots, TaskColumn, TaskWaitingOn } from './api/types';
import { BoardColumn } from './board-column';
import { dropLines } from './drag';
import type { QuickAddSubmitPayload } from './quick-add';
import { useBoardDrag } from './use-board-drag';
import './board.css';

export { BoardColumn };

export function Board({
  userID,
  columns,
  tasks,
  today,
  timeFormat,
  activeID,
  selection,
  addingColumnID,
  quickAddSeed,
  quickAddInputRef,
  pendingToggle,
  onOpen,
  onToggleAdd,
  onCloseAdd,
  onSubmitAdd,
  onToggleDone,
  onDropMoveTask,
  onMakeSubtask,
  onPromoteSubtask,
  onCreateColumn,
  onRenameColumn,
  onReorderColumn,
  onDragReorderColumn,
  onRequestDeleteColumn,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  cardSlots,
  columnMenuExtra,
}: {
  userID: string;
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  today: string;
  timeFormat: TimeFormat;
  activeID: string | null;
  selection: SelectionController<Task>;
  addingColumnID: string | null;
  quickAddSeed: string;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  pendingToggle: boolean;
  onOpen: (task: Task) => void;
  onToggleAdd: (columnID: string, trigger?: HTMLElement | null) => void;
  onCloseAdd: () => void;
  onSubmitAdd: (columnID: string, payload: QuickAddSubmitPayload) => Promise<boolean>;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDropMoveTask: (
    task: Task,
    destColumn: TaskColumn,
    neighbor: { before_id?: string; after_id?: string },
  ) => void;
  onMakeSubtask: (source: Task, targetParent: Task) => void;
  onPromoteSubtask: (
    subtask: Task,
    destColumn?: TaskColumn,
    neighbor?: { before_id?: string; after_id?: string },
  ) => void;
  onCreateColumn: (name: string) => Promise<boolean>;
  onRenameColumn: (column: TaskColumn, name: string) => Promise<boolean>;
  onReorderColumn: (column: TaskColumn, direction: 'left' | 'right') => void;
  onDragReorderColumn: (column: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => void;
  onRequestDeleteColumn: (column: TaskColumn, cardCount: number) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  cardSlots?: TaskCardSlots;
  columnMenuExtra?: (column: TaskColumn) => ReactNode;
}) {
  const [renamingColumnID, setRenamingColumnID] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const renameSettledRef = useRef(false);
  const renamingColumnRef = useRef<string | null>(null);
  const renameInputRef = useRef<HTMLInputElement | null>(null);

  const [addingColumn, setAddingColumn] = useState(false);
  const [newColumnName, setNewColumnName] = useState('');
  const [creatingColumn, setCreatingColumn] = useState(false);

  const tasksByColumn = useMemo(() => {
    const map = new Map<string, Task[]>();
    for (const col of columns) map.set(col.id, []);
    for (const task of tasks) {
      if (task.parent_id) continue;
      const bucket = map.get(task.column_id);
      if (bucket) bucket.push(task);
    }
    return map;
  }, [columns, tasks]);

  const taskByID = useMemo(() => {
    const map = new Map<string, Task>();
    for (const t of tasks) {
      map.set(t.id, t);
      for (const sub of t.subtasks ?? []) {
        map.set(sub.id, sub);
      }
    }
    return map;
  }, [tasks]);

  const {
    draggingCardID,
    draggingSubtaskID,
    draggingColumnID,
    drop,
    armedID,
    armedRef,
    colDrop,
    setDropSynced,
    armCandidate,
    disarmNest,
    setColDropSynced,
  } = useBoardDrag({
    columns,
    tasksByColumn,
    taskByID,
    onDropMoveTask,
    onMakeSubtask,
    onPromoteSubtask,
    onDragReorderColumn,
  });

  const firstID = useMemo(() => {
    for (const col of columns) {
      const first = tasksByColumn.get(col.id)?.[0];
      if (first) return first.id;
    }
    return null;
  }, [columns, tasksByColumn]);

  const anySelected = activeID !== null && tasks.some((t) => t.id === activeID);

  const startRename = (column: TaskColumn) => {
    renameSettledRef.current = false;
    renamingColumnRef.current = column.id;
    setRenamingColumnID(column.id);
    setRenameValue(column.name);
  };

  const cancelRename = () => {
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    setRenamingColumnID(null);
    setRenameValue('');
  };

  const commitRename = async (column: TaskColumn) => {
    if (renameSettledRef.current) return;
    renameSettledRef.current = true;
    renamingColumnRef.current = null;
    const next = renameValue.trim();
    setRenamingColumnID(null);
    setRenameValue('');
    if (!next || next === column.name) return;
    await onRenameColumn(column, next);
  };

  const activeDraggingItemID = draggingCardID ?? draggingSubtaskID;

  return (
    <div className="tasks-board" data-testid="tasks-board">
      {columns.map((column, index) => {
        const cards = tasksByColumn.get(column.id) ?? [];
        const { lines, end } = dropLines(cards, drop, column.id, activeDraggingItemID);
        return (
          <BoardColumn
            key={column.id}
            userID={userID}
            column={column}
            columns={columns}
            index={index}
            cards={cards}
            taskByID={taskByID}
            today={today}
            timeFormat={timeFormat}
            activeID={activeID}
            anySelected={anySelected}
            firstID={firstID}
            selection={selection}
            renaming={renamingColumnID === column.id}
            renameValue={renameValue}
            renamingColumnRef={renamingColumnRef}
            renameInputRef={renameInputRef}
            adding={addingColumnID === column.id}
            quickAddSeed={quickAddSeed}
            quickAddInputRef={quickAddInputRef}
            pendingToggle={pendingToggle}
            draggingCardID={draggingCardID}
            draggingSubtaskID={draggingSubtaskID}
            draggingColumn={draggingColumnID === column.id}
            armedID={armedID}
            armedRef={armedRef}
            dropLinesMap={lines}
            dropEnd={end}
            colDropEdge={colDrop?.columnID === column.id ? colDrop.edge : null}
            onUpdateDrop={setDropSynced}
            onArmCandidate={armCandidate}
            onDisarmNest={disarmNest}
            onUpdateColDrop={setColDropSynced}
            onStartRename={startRename}
            onChangeRename={setRenameValue}
            onCommitRename={commitRename}
            onCancelRename={cancelRename}
            onToggleAdd={onToggleAdd}
            onCloseAdd={onCloseAdd}
            onSubmitAdd={onSubmitAdd}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onReorderColumn={onReorderColumn}
            onRequestDeleteColumn={onRequestDeleteColumn}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
            cardSlots={cardSlots}
            columnMenuExtra={columnMenuExtra}
          />
        );
      })}
      {addingColumn ? (
        <form
          className="tasks-new-column"
          data-testid="tasks-add-column-form"
          onSubmit={async (event) => {
            event.preventDefault();
            if (creatingColumn || !newColumnName.trim()) return;
            setCreatingColumn(true);
            try {
              const ok = await onCreateColumn(newColumnName);
              if (ok) {
                setNewColumnName('');
                setAddingColumn(false);
              }
            } finally {
              setCreatingColumn(false);
            }
          }}
        >
          <input
            type="text"
            autoFocus
            maxLength={120}
            disabled={creatingColumn}
            placeholder="Column name…"
            aria-label="New column name"
            data-testid="tasks-add-column-input"
            value={newColumnName}
            onChange={(event) => setNewColumnName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === 'Escape') {
                event.preventDefault();
                event.stopPropagation();
                setNewColumnName('');
                setAddingColumn(false);
              }
            }}
          />
          <div className="tasks-new-column-actions">
            <button
              type="submit"
              className="primary-button"
              disabled={creatingColumn || !newColumnName.trim()}
            >
              Add
            </button>
            <button
              type="button"
              className="secondary-button"
              disabled={creatingColumn}
              onClick={() => {
                setNewColumnName('');
                setAddingColumn(false);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      ) : (
        <button
          type="button"
          className="tasks-add-column"
          data-testid="tasks-add-column"
          onClick={() => setAddingColumn(true)}
        >
          <Plus size={14} aria-hidden="true" /> Column
        </button>
      )}
    </div>
  );
}

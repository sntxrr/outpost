import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { ChevronDown, ChevronRight, Repeat } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionController } from '../components/selection';
import { formatDueDate, isTaskEffectivelyDone } from './api/format';
import type { Task, TaskColumn, TaskWaitingOn } from './api/types';
import { DueChip, EventDeletedBanner, TaskCheck } from './card';
import { isTaskBlocked, WaitingLine } from './waiting-picker';
import {
  dropLines,
  dropPoint,
  isNoOpDrop,
  isTaskCardDrag,
  resolveMoveNeighbor,
  sameDrop,
  type DropSpot,
  type TaskCardDragData,
} from './drag';
import './list.css';
import './tasks.css';

export type ListGroupBy = 'column' | 'due' | 'priority' | 'tag' | 'none';
export type ListSortBy = 'manual' | 'due' | 'priority' | 'newest';

export interface ListPrefs {
  groupBy: ListGroupBy;
  sortBy: ListSortBy;
}

export interface ListGroup {
  key: string;
  label: string;
  column?: TaskColumn;
  collapsible?: boolean;
  tone?: 'overdue';
  hideHeading?: boolean;
  tasks: Task[];
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const VALID_GROUP_BY: readonly ListGroupBy[] = ['column', 'due', 'priority', 'tag', 'none'];
const VALID_SORT_BY: readonly ListSortBy[] = ['manual', 'due', 'priority', 'newest'];

const DEFAULT_LIST_PREFS: ListPrefs = { groupBy: 'column', sortBy: 'manual' };

const PRIORITY_RANK: Record<Task['priority'], number> = {
  high: 0,
  medium: 1,
  low: 2,
  none: 3,
};

function listPrefsStorageKey(userID: string): string {
  return `outpost.tasks.listPrefs:${userID}`;
}

export function loadListPrefs(userID: string, storage?: StorageLike | null): ListPrefs {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return DEFAULT_LIST_PREFS;
  try {
    const raw = target.getItem(listPrefsStorageKey(userID));
    if (!raw) return DEFAULT_LIST_PREFS;
    const parsed = JSON.parse(raw) as Partial<ListPrefs>;
    const groupBy = VALID_GROUP_BY.includes(parsed.groupBy as ListGroupBy)
      ? (parsed.groupBy as ListGroupBy)
      : DEFAULT_LIST_PREFS.groupBy;
    const sortBy = VALID_SORT_BY.includes(parsed.sortBy as ListSortBy)
      ? (parsed.sortBy as ListSortBy)
      : DEFAULT_LIST_PREFS.sortBy;
    return { groupBy, sortBy };
  } catch {
    return DEFAULT_LIST_PREFS;
  }
}

export function saveListPrefs(userID: string, prefs: ListPrefs, storage?: StorageLike | null): void {
  const target = storage ?? (typeof window !== 'undefined' ? window.localStorage : null);
  if (!target) return;
  try {
    target.setItem(listPrefsStorageKey(userID), JSON.stringify(prefs));
  } catch {
    // Ignore storage quota or private-mode errors.
  }
}

function addDaysISO(isoDate: string, days: number): string {
  const [y, m, d] = isoDate.split('-').map(Number);
  if (!y || !m || !d) return isoDate;
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

export function sortListTasks(tasks: readonly Task[], sortBy: ListSortBy): Task[] {
  if (sortBy === 'manual') return [...tasks];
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

export function buildListGroups(
  tasks: readonly Task[],
  columns: readonly TaskColumn[],
  options: {
    groupBy: ListGroupBy;
    sortBy: ListSortBy;
    today: string;
  },
): ListGroup[] {
  const { groupBy, sortBy, today } = options;
  const topLevel = tasks.filter((t) => !t.parent_id && !t.deleted_at && !t.archived_at);

  if (groupBy === 'column') {
    const byCol = new Map<string, Task[]>();
    for (const col of columns) byCol.set(col.id, []);
    for (const task of topLevel) {
      byCol.get(task.column_id)?.push(task);
    }
    return columns.map((column) => ({
      key: column.id,
      label: column.name,
      column,
      collapsible: column.role === 'done',
      tasks: sortListTasks(byCol.get(column.id) ?? [], sortBy),
    }));
  }

  if (groupBy === 'none') {
    return [
      {
        key: 'all',
        label: 'All tasks',
        hideHeading: true,
        tasks: sortListTasks(topLevel, sortBy),
      },
    ];
  }

  const open: Task[] = [];
  const done: Task[] = [];
  for (const task of topLevel) {
    if (isTaskEffectivelyDone(task, today)) {
      done.push(task);
    } else {
      open.push(task);
    }
  }

  const groups: ListGroup[] = [];

  if (groupBy === 'due') {
    const tomorrow = addDaysISO(today, 1);
    const weekEnd = addDaysISO(today, 7);
    const buckets: Record<string, Task[]> = {
      overdue: [],
      today: [],
      tomorrow: [],
      week: [],
      later: [],
      none: [],
    };
    for (const task of open) {
      if (!task.due_date) {
        buckets.none!.push(task);
      } else if (task.due_date < today) {
        buckets.overdue!.push(task);
      } else if (task.due_date === today) {
        buckets.today!.push(task);
      } else if (task.due_date === tomorrow) {
        buckets.tomorrow!.push(task);
      } else if (task.due_date <= weekEnd) {
        buckets.week!.push(task);
      } else {
        buckets.later!.push(task);
      }
    }
    const defs: { key: string; label: string; bucket: Task[]; tone?: 'overdue' }[] = [
      { key: 'due:overdue', label: 'Overdue', bucket: buckets.overdue!, tone: 'overdue' },
      { key: 'due:today', label: 'Today', bucket: buckets.today! },
      { key: 'due:tomorrow', label: 'Tomorrow', bucket: buckets.tomorrow! },
      { key: 'due:week', label: 'This week', bucket: buckets.week! },
      { key: 'due:later', label: 'Later', bucket: buckets.later! },
      { key: 'due:none', label: 'No due date', bucket: buckets.none! },
    ];
    for (const def of defs) {
      if (def.bucket.length > 0) {
        groups.push({
          key: def.key,
          label: def.label,
          tone: def.tone,
          tasks: sortListTasks(def.bucket, sortBy),
        });
      }
    }
  } else if (groupBy === 'priority') {
    const defs: { value: Task['priority']; label: string }[] = [
      { value: 'high', label: 'High' },
      { value: 'medium', label: 'Medium' },
      { value: 'low', label: 'Low' },
      { value: 'none', label: 'No priority' },
    ];
    for (const def of defs) {
      const bucket = open.filter((t) => t.priority === def.value);
      if (bucket.length > 0) {
        groups.push({
          key: `priority:${def.value}`,
          label: def.label,
          tasks: sortListTasks(bucket, sortBy),
        });
      }
    }
  } else if (groupBy === 'tag') {
    const byTag = new Map<string, Task[]>();
    const untagged: Task[] = [];
    for (const task of open) {
      const sortedTags = [...(task.tags ?? [])].sort((a, b) => a.localeCompare(b));
      const primary = sortedTags[0];
      if (!primary) {
        untagged.push(task);
      } else {
        const bucket = byTag.get(primary);
        if (bucket) bucket.push(task);
        else byTag.set(primary, [task]);
      }
    }
    for (const tag of [...byTag.keys()].sort((a, b) => a.localeCompare(b))) {
      groups.push({
        key: `tag:${tag}`,
        label: `#${tag}`,
        tasks: sortListTasks(byTag.get(tag) ?? [], sortBy),
      });
    }
    if (untagged.length > 0) {
      groups.push({
        key: 'tag:untagged',
        label: 'Untagged',
        tasks: sortListTasks(untagged, sortBy),
      });
    }
  }

  if (done.length > 0) {
    groups.push({
      key: 'done',
      label: 'Done',
      collapsible: true,
      tasks: sortListTasks(done, sortBy),
    });
  }

  return groups;
}

export function visibleListTasks(groups: readonly ListGroup[], doneOpen: boolean): Task[] {
  const out: Task[] = [];
  for (const group of groups) {
    if (group.collapsible && !doneOpen) continue;
    out.push(...group.tasks);
  }
  return out;
}

export function ListView({
  columns,
  groups,
  prefs,
  onChangePrefs,
  today,
  timeFormat,
  isPhone,
  doneOpen,
  onToggleDoneOpen,
  activeID,
  selection,
  pendingToggle,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  onDropMove,
}: {
  columns: readonly TaskColumn[];
  groups: readonly ListGroup[];
  prefs: ListPrefs;
  onChangePrefs: (next: ListPrefs) => void;
  today: string;
  timeFormat: TimeFormat;
  isPhone: boolean;
  doneOpen: boolean;
  onToggleDoneOpen: () => void;
  activeID: string | null;
  selection: SelectionController<Task>;
  pendingToggle: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  onDropMove: (task: Task, destColumn: TaskColumn, neighbor: { before_id?: string; after_id?: string }) => void;
}) {
  const groupSelectID = useId();
  const sortSelectID = useId();

  const [draggingID, setDraggingID] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropSpot | null>(null);
  const dropRef = useRef<DropSpot | null>(null);
  const groupsRef = useRef(groups);
  const columnsRef = useRef(columns);
  const prefsRef = useRef(prefs);
  const doneOpenRef = useRef(doneOpen);
  const onDropMoveRef = useRef(onDropMove);
  groupsRef.current = groups;
  columnsRef.current = columns;
  prefsRef.current = prefs;
  doneOpenRef.current = doneOpen;
  onDropMoveRef.current = onDropMove;

  const canDragRows = !isPhone && prefs.groupBy === 'column';

  const updateDrop = (next: DropSpot | null) => {
    if (sameDrop(dropRef.current, next)) return;
    dropRef.current = next;
    setDrop(next);
  };

  useEffect(() => {
    if (!canDragRows) return;
    return monitorForElements({
      canMonitor: ({ source }) => isTaskCardDrag(source.data) && source.data.surface === 'list',
      onDragStart: ({ source }) => {
        if (!isTaskCardDrag(source.data)) return;
        setDraggingID(source.data.taskID);
      },
      onDropTargetChange: ({ location }) => {
        if (location.current.dropTargets.length === 0) {
          updateDrop(null);
        }
      },
      onDrop: ({ source, location }) => {
        const currentDrop = dropRef.current;
        dropRef.current = null;
        setDrop(null);
        setDraggingID(null);

        if (!isTaskCardDrag(source.data) || location.current.dropTargets.length === 0) {
          return;
        }
        const draggedID = source.data.taskID;
        let resolvedDrop = currentDrop;
        const groupTarget = location.current.dropTargets.find(
          (t) => t.data.kind === 'tasks-list-group' && typeof t.data.groupKey === 'string',
        );
        if (groupTarget && groupTarget.element instanceof HTMLElement) {
          const groupKey = groupTarget.data.groupKey as string;
          const targetGrp = groupsRef.current.find((g) => g.key === groupKey);
          const isCollapsed = Boolean(targetGrp?.collapsible && !doneOpenRef.current);
          const before =
            isCollapsed || prefsRef.current.sortBy !== 'manual'
              ? null
              : dropPoint(groupTarget.element, location.current.input.clientY, draggedID, '.tasks-row');
          resolvedDrop = { group: groupKey, before };
        }
        if (!resolvedDrop) return;
        const targetColumn = columnsRef.current.find((c) => c.id === resolvedDrop.group);
        if (!targetColumn) return;

        let draggedTask: Task | undefined;
        for (const grp of groupsRef.current) {
          const found = grp.tasks.find((t) => t.id === draggedID);
          if (found) {
            draggedTask = found;
            break;
          }
        }
        if (!draggedTask) return;

        const targetGroup = groupsRef.current.find((g) => g.key === resolvedDrop.group);
        const isCollapsedDone = Boolean(targetGroup?.collapsible && !doneOpenRef.current);
        const visibleRows = isCollapsedDone ? [] : (targetGroup?.tasks ?? []);

        if (prefsRef.current.sortBy !== 'manual') {
          if (draggedTask.column_id === targetColumn.id) return;
          onDropMoveRef.current(draggedTask, targetColumn, {});
          return;
        }

        if (isNoOpDrop(visibleRows, resolvedDrop, resolvedDrop.group, draggedID)) return;
        const neighbor = isCollapsedDone
          ? {}
          : resolveMoveNeighbor(visibleRows, resolvedDrop.before, draggedID);
        onDropMoveRef.current(draggedTask, targetColumn, neighbor);
      },
    });
  }, [canDragRows]);

  const columnNameByID = useMemo(() => {
    const map = new Map<string, string>();
    for (const col of columns) map.set(col.id, col.name);
    return map;
  }, [columns]);

  const flatVisible = useMemo(() => visibleListTasks(groups, doneOpen), [doneOpen, groups]);
  const firstID = flatVisible[0]?.id ?? null;
  const anySelected = activeID !== null && flatVisible.some((t) => t.id === activeID);

  return (
    <div className="tasks-list" data-testid="tasks-list">
      <div className="tasks-list-controls" data-testid="tasks-list-controls">
        <label className="tasks-list-control" htmlFor={groupSelectID}>
          <span>Group by</span>
          <select
            id={groupSelectID}
            data-testid="tasks-list-group-by"
            value={prefs.groupBy}
            onChange={(event) => onChangePrefs({ ...prefs, groupBy: event.target.value as ListGroupBy })}
          >
            <option value="column">Column</option>
            <option value="due">Due date</option>
            <option value="priority">Priority</option>
            <option value="tag">Tag</option>
            <option value="none">None</option>
          </select>
        </label>
        <label className="tasks-list-control" htmlFor={sortSelectID}>
          <span>Sort by</span>
          <select
            id={sortSelectID}
            data-testid="tasks-list-sort-by"
            value={prefs.sortBy}
            onChange={(event) => onChangePrefs({ ...prefs, sortBy: event.target.value as ListSortBy })}
          >
            <option value="manual">Manual order</option>
            <option value="due">Due date</option>
            <option value="priority">Priority</option>
            <option value="newest">Newest</option>
          </select>
        </label>
      </div>

      {groups.length === 0 || (groups.length === 1 && groups[0]!.hideHeading && groups[0]!.tasks.length === 0) ? (
        <p className="tasks-empty" data-testid="tasks-list-empty">No tasks yet.</p>
      ) : (
        groups.map((group) => (
          <ListGroupSection
            key={group.key}
            group={group}
            columnNameByID={columnNameByID}
            showColumnPill={prefs.groupBy !== 'column'}
            manualSort={prefs.sortBy === 'manual'}
            canDrag={canDragRows && Boolean(group.column)}
            today={today}
            timeFormat={timeFormat}
            isPhone={isPhone}
            doneOpen={doneOpen}
            onToggleDoneOpen={onToggleDoneOpen}
            activeID={activeID}
            anySelected={anySelected}
            firstID={firstID}
            selection={selection}
            pendingToggle={pendingToggle}
            draggingID={draggingID}
            drop={drop}
            onUpdateDrop={updateDrop}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
          />
        ))
      )}
    </div>
  );
}

function ListGroupSection({
  group,
  columnNameByID,
  showColumnPill,
  manualSort,
  canDrag,
  today,
  timeFormat,
  isPhone,
  doneOpen,
  onToggleDoneOpen,
  activeID,
  anySelected,
  firstID,
  selection,
  pendingToggle,
  draggingID,
  drop,
  onUpdateDrop,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
}: {
  group: ListGroup;
  columnNameByID: ReadonlyMap<string, string>;
  showColumnPill: boolean;
  manualSort: boolean;
  canDrag: boolean;
  today: string;
  timeFormat: TimeFormat;
  isPhone: boolean;
  doneOpen: boolean;
  onToggleDoneOpen: () => void;
  activeID: string | null;
  anySelected: boolean;
  firstID: string | null;
  selection: SelectionController<Task>;
  pendingToggle: boolean;
  draggingID: string | null;
  drop: DropSpot | null;
  onUpdateDrop: (next: DropSpot | null) => void;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
}) {
  const sectionRef = useRef<HTMLElement | null>(null);
  const collapsed = Boolean(group.collapsible && !doneOpen);
  const visibleRows = collapsed ? [] : group.tasks;

  const latestRef = useRef({ group, manualSort, collapsed, onUpdateDrop });
  latestRef.current = { group, manualSort, collapsed, onUpdateDrop };

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || !canDrag) return;
    return dropTargetForElements({
      element: el,
      canDrop: ({ source }) => isTaskCardDrag(source.data) && source.data.surface === 'list',
      getData: () => ({ kind: 'tasks-list-group', groupKey: latestRef.current.group.key }),
      onDragEnter: ({ source, location }) => {
        if (!isTaskCardDrag(source.data)) return;
        const { group: cur, manualSort: isManual, collapsed: isCollapsed, onUpdateDrop: setNext } = latestRef.current;
        if (!isManual) {
          if (source.data.columnID === cur.key) {
            setNext(null);
            return;
          }
          setNext({ group: cur.key, before: null });
          return;
        }
        const before = isCollapsed
          ? null
          : dropPoint(el, location.current.input.clientY, source.data.taskID, '.tasks-row');
        setNext({ group: cur.key, before });
      },
      onDrag: ({ source, location }) => {
        if (!isTaskCardDrag(source.data)) return;
        const { group: cur, manualSort: isManual, collapsed: isCollapsed, onUpdateDrop: setNext } = latestRef.current;
        if (!isManual) {
          if (source.data.columnID === cur.key) {
            setNext(null);
            return;
          }
          setNext({ group: cur.key, before: null });
          return;
        }
        const before = isCollapsed
          ? null
          : dropPoint(el, location.current.input.clientY, source.data.taskID, '.tasks-row');
        setNext({ group: cur.key, before });
      },
    });
  }, [canDrag]);

  const { lines, end } = useMemo(() => {
    if (!canDrag) return { lines: new Map<string, 'before' | 'after'>(), end: false };
    if (!manualSort && drop?.group === group.key && draggingID) {
      const inSameGroup = group.tasks.some((t) => t.id === draggingID);
      if (inSameGroup) return { lines: new Map<string, 'before' | 'after'>(), end: false };
      if (visibleRows.length === 0) return { lines: new Map<string, 'before' | 'after'>(), end: true };
      const map = new Map<string, 'before' | 'after'>();
      map.set(visibleRows[visibleRows.length - 1]!.id, 'after');
      return { lines: map, end: false };
    }
    return dropLines(visibleRows, drop, group.key, draggingID);
  }, [canDrag, draggingID, drop, group.key, group.tasks, manualSort, visibleRows]);

  const slug = group.column
    ? (group.column.role || group.column.name.toLowerCase().replace(/\s+/g, '-'))
    : group.key;

  return (
    <section
      ref={sectionRef}
      aria-label={group.label}
      data-list-group={group.key}
      data-testid={`tasks-list-group-${slug}`}
      data-drop-end={end ? 'true' : undefined}
    >
      {!group.hideHeading && (
        <h2 className="tasks-group-heading" data-tone={group.tone}>
          {group.collapsible ? (
            <button
              type="button"
              className="tasks-group-toggle"
              aria-expanded={doneOpen}
              data-testid="tasks-list-done-toggle"
              onClick={onToggleDoneOpen}
            >
              {doneOpen ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
              <span>{group.label} · {group.tasks.length}</span>
            </button>
          ) : (
            <>
              {group.label} · {group.tasks.length}
            </>
          )}
        </h2>
      )}
      <ul>
        {visibleRows.map((task) => (
          <DraggableListRow
            key={task.id}
            task={task}
            today={today}
            timeFormat={timeFormat}
            isPhone={isPhone}
            canDrag={canDrag}
            dragging={draggingID === task.id}
            dropLine={lines.get(task.id) ?? null}
            columnName={showColumnPill ? columnNameByID.get(task.column_id) : undefined}
            selected={selection.isSelected(task.id)}
            tabbable={anySelected ? activeID === task.id : task.id === firstID}
            pending={pendingToggle}
            selectionProps={isPhone ? undefined : selection.getItemProps(task)}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
            onKeepAfterEventDeleted={onKeepAfterEventDeleted}
            onDeleteTask={onDeleteTask}
          />
        ))}
      </ul>
    </section>
  );
}

function DraggableListRow({
  task,
  today,
  timeFormat,
  isPhone,
  canDrag,
  dragging,
  dropLine,
  columnName,
  selected,
  tabbable,
  pending,
  selectionProps,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
}: {
  task: Task;
  today: string;
  timeFormat: TimeFormat;
  isPhone: boolean;
  canDrag: boolean;
  dragging: boolean;
  dropLine: 'before' | 'after' | null;
  columnName?: string;
  selected: boolean;
  tabbable: boolean;
  pending: boolean;
  selectionProps?: ReturnType<SelectionController<Task>['getItemProps']>;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const done = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);

  useEffect(() => {
    const el = rowRef.current;
    if (!el || !canDrag) return;
    return draggable({
      element: el,
      getInitialData: (): TaskCardDragData => ({
        kind: 'task-card',
        taskID: task.id,
        taskRef: task.ref,
        title: task.title,
        columnID: task.column_id,
        hasRecurrence: Boolean(task.has_recurrence),
        surface: 'list',
      }),
    });
  }, [canDrag, task.column_id, task.has_recurrence, task.id, task.ref, task.title]);

  return (
    <li
      ref={rowRef}
      className="tasks-row"
      data-task-id={task.id}
      data-task-ref={task.ref}
      data-testid={`tasks-row-${task.ref}`}
      data-blocked={blocked || undefined}
      data-done={done || undefined}
      data-selected={selected ? 'true' : undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-line={dropLine ?? undefined}
      tabIndex={tabbable ? 0 : -1}
      {...(selectionProps ?? {
        onClick: () => {
          if (isPhone) onOpen(task);
        },
        onDoubleClick: () => onOpen(task),
      })}
    >
      <TaskCheck task={task} today={today} disabled={pending} onToggle={onToggleDone} />
      <span className="tasks-row-title">
        {task.title}
        {task.parent_title && <span className="tasks-row-parent"> · {task.parent_title}</span>}
      </span>
      {blocked && (
        <WaitingLine
          task={task}
          variant="row"
          pendingDismiss={pending}
          onDismissDeletedBlocker={onDismissDeletedBlocker}
        />
      )}
      {task.follow_event_deleted && (
        <EventDeletedBanner
          task={task}
          variant="row"
          pending={pending}
          onKeep={onKeepAfterEventDeleted}
          onDelete={onDeleteTask}
        />
      )}
      {columnName && <span className="tasks-row-column">{columnName}</span>}
      {(task.tags?.length ?? 0) > 0 && (
        <span className="tasks-row-tags">
          {task.tags!.slice(0, 2).map((tag) => (
            <span key={tag} className="tag-pill task-tag" data-size="compact">#{tag}</span>
          ))}
        </span>
      )}
      {(task.priority === 'high' || task.priority === 'medium') && (
        <span
          className="task-priority"
          data-priority={task.priority}
          aria-label={`${task.priority} priority`}
        >
          {task.priority === 'high' ? '!!' : '!'}
        </span>
      )}
      {task.has_recurrence && <Repeat size={12} aria-label="Repeats" data-testid={`task-repeat-${task.ref}`} />}
      {task.return_date && done && (
        <span className="task-back" data-testid={`task-back-${task.ref}`}>
          Back {formatDueDate(task.return_date, today)}
        </span>
      )}
      <DueChip task={task} today={today} timeFormat={timeFormat} />
      <span className="task-number">{task.ref}</span>
    </li>
  );
}

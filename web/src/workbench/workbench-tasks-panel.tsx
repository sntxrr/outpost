/*
 * Full Workbench Tasks panel:
 * - Columns scope (default): Microsoft To Do-style single vertical list with
 *   collapsible active Column headers (Done excluded), pragmatic-drag-and-drop
 *   across sections & within sections, and inline per-section `+ Add task`.
 * - Today & Upcoming scopes: scheduled Today (Overdue + Today) and Upcoming
 *   (grouped by show date with "Show now") lists.
 * - Filter icon popover: account-synced scope, multi-select Column checkboxes,
 *   multi-select #tag OR pills, active-filter dot, and Reset.
 * - External quick-add triggers (+ New -> New task, create:task, Add to Tasks)
 *   open Workbench on Tasks with Inbox quick-add focused and prefilled.
 */
import {
  draggable,
  dropTargetForElements,
  monitorForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import {
  CalendarDays,
  ChevronDown,
  ChevronRight,
  Hourglass,
  Plus,
  Repeat,
  X,
} from 'lucide-react';
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { showToast } from '../components/ui/toast';
import { formatDueDate, isTaskEffectivelyDone } from '../tasks/api/format';
import {
  useCreateTask,
  useMoveTask,
  useShowTaskNow,
  type useToggleTaskDone,
} from '../tasks/api/mutations';
import type { Task, TaskColumn, TaskTagCount } from '../tasks/api/types';
import { DueChip, TaskCheck } from '../tasks/card-primitives';
import {
  dropLines,
  dropPoint,
  isNoOpDrop,
  isTaskCardDrag,
  resolveMoveNeighbor,
  sameDrop,
  type DropSpot,
  type TaskCardDragData,
} from '../tasks/drag';
import {
  TaskQuickAdd,
  type QuickAddSubmitPayload,
  type TaskQuickAddPrefill,
} from '../tasks/quick-add';
import { useTasksMoveMutations } from '../tasks/use-tasks-move-mutations';
import { useWorkbenchStore } from './workbench-store';
import {
  activeTaskColumns,
  buildWorkbenchColumnGroups,
  buildWorkbenchTodayGroups,
  buildWorkbenchUpcomingGroups,
  hasActiveWorkbenchTaskFilter,
  resolveSelectedColumnIDs,
  toggleColumnFilter,
  toggleTagFilter,
  WorkbenchTasksFilterPopover,
  type WorkbenchColumnGroup,
  type WorkbenchTaskFilterPatch,
  type WorkbenchTaskFilterState,
  type WorkbenchTaskScope,
} from './workbench-tasks-filter';
import './workbench-tasks.css';

function isTaskBlocked(task: Task): boolean {
  return Boolean(task.is_blocked) || (task.waiting_on?.length ?? 0) > 0;
}

function taskMatchesAnyTagFilter(taskTags: readonly string[] | null | undefined, activeFilters: readonly string[]): boolean {
  if (activeFilters.length === 0) return true;
  if (!taskTags || taskTags.length === 0) return false;
  return taskTags.some((rawTag) => {
    const tag = rawTag.toLowerCase();
    return activeFilters.some((f) => tag === f || tag.startsWith(`${f}/`));
  });
}

type QuickAddTarget = { kind: 'section'; columnID: string } | { kind: 'banner' } | null;

export interface WorkbenchTasksPanelProps {
  userID: string;
  today: string;
  timezone: string;
  timeFormat: '12h' | '24h';
  columns: readonly TaskColumn[];
  tasks: readonly Task[];
  taskTags: readonly TaskTagCount[];
  filter: WorkbenchTaskFilterState;
  onUpdateFilter: (patch: WorkbenchTaskFilterPatch) => void;
  onResetFilters: () => void;
  isLoading: boolean;
  toggleDone: ReturnType<typeof useToggleTaskDone>;
  pendingToggle: boolean;
  onOpenTask: (ref: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}

export function WorkbenchTasksPanel({
  userID,
  today,
  timezone,
  timeFormat,
  columns,
  tasks,
  taskTags,
  filter,
  onUpdateFilter,
  onResetFilters,
  isLoading,
  toggleDone,
  pendingToggle,
  onOpenTask,
  onToggleDone,
}: WorkbenchTasksPanelProps) {
  const createTask = useCreateTask(userID);
  const moveTask = useMoveTask(userID);
  const showTaskNow = useShowTaskNow(userID);
  const { handleDropMoveTask } = useTasksMoveMutations({
    userID,
    timezone,
    today,
    tasks,
    moveTask,
    toggleDone,
  });

  const quickAddRequest = useWorkbenchStore((s) => s.quickAddRequest);
  const clearQuickAddRequest = useWorkbenchStore((s) => s.clearQuickAddRequest);

  const activeColumns = useMemo(() => activeTaskColumns(columns), [columns]);
  const inboxColumn = useMemo(
    () => activeColumns.find((col) => col.role === 'inbox'),
    [activeColumns],
  );
  const selectedColumnIDs = useMemo(
    () => resolveSelectedColumnIDs(filter.columns, activeColumns),
    [activeColumns, filter.columns],
  );
  const selectedColumns = useMemo(() => {
    const set = new Set(selectedColumnIDs);
    return activeColumns.filter((col) => set.has(col.id));
  }, [activeColumns, selectedColumnIDs]);

  const hasActiveFilter = useMemo(
    () => hasActiveWorkbenchTaskFilter(filter, activeColumns),
    [activeColumns, filter],
  );

  const columnGroups = useMemo(
    () => (filter.scope === 'columns' ? buildWorkbenchColumnGroups(tasks, selectedColumns) : []),
    [filter.scope, selectedColumns, tasks],
  );
  const todayGroups = useMemo(
    () => (filter.scope === 'today' ? buildWorkbenchTodayGroups(tasks, today) : null),
    [filter.scope, tasks, today],
  );
  const upcomingGroups = useMemo(
    () => (filter.scope === 'upcoming' ? buildWorkbenchUpcomingGroups(tasks) : []),
    [filter.scope, tasks],
  );

  const [collapsedSections, setCollapsedSections] = useState<ReadonlySet<string>>(() => new Set());
  const [addingTarget, setAddingTarget] = useState<QuickAddTarget>(null);
  const [quickAddSeed, setQuickAddSeed] = useState('');
  const [quickAddPrefill, setQuickAddPrefill] = useState<TaskQuickAddPrefill | null>(null);
  const [quickAddKey, setQuickAddKey] = useState(0);
  const [focusTick, setFocusTick] = useState(0);

  const quickAddInputRef = useRef<HTMLInputElement>(null);
  const addButtonRefs = useRef<Map<string, HTMLButtonElement | null>>(new Map());

  // Consume external quick-add triggers (+ New -> New task, create:task, Add to Tasks -> New task).
  // Placement is locked per trigger so a cold Workbench never unmounts and drops typed text when
  // taskColumnsQuery resolves mid-input.
  useEffect(() => {
    if (!quickAddRequest) return;
    const req = quickAddRequest;
    clearQuickAddRequest(req.id);
    if (req.prefill) {
      setQuickAddPrefill(req.prefill);
      setQuickAddSeed(req.prefill.title ?? '');
    } else {
      setQuickAddPrefill(null);
      setQuickAddSeed(req.seed ?? '');
    }
    const inboxReadyInColumns =
      filter.scope === 'columns'
      && inboxColumn !== undefined
      && selectedColumns.some((col) => col.id === inboxColumn.id);
    if (inboxReadyInColumns && inboxColumn) {
      setAddingTarget({ kind: 'section', columnID: inboxColumn.id });
      setCollapsedSections((prev) => {
        if (!prev.has(inboxColumn.id)) return prev;
        const next = new Set(prev);
        next.delete(inboxColumn.id);
        return next;
      });
    } else {
      setAddingTarget({ kind: 'banner' });
    }
    setQuickAddKey((k) => k + 1);
    setFocusTick((t) => t + 1);
  }, [clearQuickAddRequest, filter.scope, inboxColumn, quickAddRequest, selectedColumns]);

  // Focus the freshly mounted quick-add input after React commits the keyed remount.
  useEffect(() => {
    if (focusTick === 0 || addingTarget === null) return;
    const focusNow = () => {
      const input = quickAddInputRef.current;
      if (input && input.isConnected) {
        input.focus();
        return true;
      }
      return false;
    };
    if (focusNow()) return;
    const frame = requestAnimationFrame(() => {
      focusNow();
    });
    return () => cancelAnimationFrame(frame);
  }, [addingTarget, focusTick, quickAddKey]);

  const toggleSection = useCallback(
    (sectionKey: string) => {
      const willCollapse = !collapsedSections.has(sectionKey);
      setCollapsedSections((prev) => {
        const next = new Set(prev);
        if (next.has(sectionKey)) {
          next.delete(sectionKey);
        } else {
          next.add(sectionKey);
        }
        return next;
      });
      if (willCollapse) {
        setAddingTarget((cur) =>
          cur?.kind === 'section' && cur.columnID === sectionKey ? null : cur,
        );
      }
    },
    [collapsedSections],
  );

  const openSectionQuickAdd = useCallback((columnID: string) => {
    setQuickAddPrefill(null);
    setQuickAddSeed('');
    setAddingTarget({ kind: 'section', columnID });
    setCollapsedSections((prev) => {
      if (!prev.has(columnID)) return prev;
      const next = new Set(prev);
      next.delete(columnID);
      return next;
    });
    setQuickAddKey((k) => k + 1);
    setFocusTick((t) => t + 1);
  }, []);

  const closeInlineQuickAdd = useCallback(() => {
    const closingColumnID = addingTarget?.kind === 'section' ? addingTarget.columnID : null;
    setAddingTarget(null);
    setQuickAddSeed('');
    setQuickAddPrefill(null);
    if (closingColumnID) {
      requestAnimationFrame(() => {
        addButtonRefs.current.get(closingColumnID)?.focus();
      });
    }
  }, [addingTarget]);

  const handleQuickAddSubmit = useCallback(
    async (targetColumn: TaskColumn | undefined, payload: QuickAddSubmitPayload): Promise<boolean> => {
      const columnName = targetColumn?.name ?? 'Inbox';
      try {
        const created = await createTask.mutateAsync({
          ...payload.createExtras,
          title: payload.title,
          ...(targetColumn ? { column_id: targetColumn.id } : {}),
          ...(payload.tags.length > 0 ? { tags: payload.tags } : {}),
          ...(payload.resolvedLinks.length > 0 ? { links: payload.resolvedLinks } : {}),
          ...(payload.waitingOn.length > 0 ? { waiting_on: payload.waitingOn } : {}),
          ...(payload.dueDate ? { due_date: payload.dueDate } : {}),
          ...(payload.dueTime ? { due_time: payload.dueTime } : {}),
        });
        setQuickAddSeed('');
        setQuickAddPrefill(null);
        const hiddenByTagFilter =
          filter.tags.length > 0 && !taskMatchesAnyTagFilter(created.tags, filter.tags);
        const detailParts = [
          created.title,
          ...(hiddenByTagFilter ? ['Hidden by active tag filter'] : []),
        ].filter(Boolean);
        showToast({
          id: 'workbench-quick-add',
          message: `Added to ${columnName} · ${created.ref}`,
          detail: detailParts.join(' · '),
          action: {
            label: 'Open',
            run: () => onOpenTask(created.ref),
          },
        });
        return true;
      } catch (err) {
        showToast({
          message: 'Could not add task',
          detail: err instanceof Error ? err.message : undefined,
          tone: 'error',
        });
        return false;
      }
    },
    [createTask, filter.tags, onOpenTask],
  );

  const handleShowNow = useCallback(
    (task: Task) => {
      showTaskNow.mutate(
        { task },
        {
          onSuccess: () => {
            showToast({
              id: 'workbench-show-now',
              message: `Moved ${task.ref} to active tasks`,
            });
          },
          onError: (err) => {
            showToast({
              message: 'Could not show task now',
              detail: err instanceof Error ? err.message : undefined,
              tone: 'error',
            });
          },
        },
      );
    },
    [showTaskNow],
  );

  const handleChangeScope = useCallback(
    (nextScope: WorkbenchTaskScope) => {
      if (nextScope === filter.scope) return;
      if (nextScope !== 'columns') {
        setAddingTarget((cur) => (cur?.kind === 'section' ? null : cur));
      }
      onUpdateFilter({ workbench_task_scope: nextScope });
    },
    [filter.scope, onUpdateFilter],
  );

  const handleToggleColumn = useCallback(
    (columnID: string) => {
      const next = toggleColumnFilter(filter.columns, columnID, activeColumns);
      if (next === null) return;
      if (next.length > 0 && !next.includes(columnID)) {
        setAddingTarget((cur) =>
          cur?.kind === 'section' && cur.columnID === columnID ? null : cur,
        );
      }
      onUpdateFilter({ workbench_task_columns: next });
    },
    [activeColumns, filter.columns, onUpdateFilter],
  );

  const handleToggleTag = useCallback(
    (tagPath: string) => {
      const next = toggleTagFilter(filter.tags, tagPath);
      if (next === null) return;
      onUpdateFilter({ workbench_task_tags: next });
    },
    [filter.tags, onUpdateFilter],
  );

  // Drag-and-drop (strictly inside lazy Workbench chunk, active in Columns scope).
  const canDrag = filter.scope === 'columns';
  const [draggingID, setDraggingID] = useState<string | null>(null);
  const [drop, setDrop] = useState<DropSpot | null>(null);
  const dropRef = useRef<DropSpot | null>(null);

  const latestDragRef = useRef({
    columnGroups,
    selectedColumns,
    collapsedSections,
    handleDropMoveTask,
  });
  latestDragRef.current = {
    columnGroups,
    selectedColumns,
    collapsedSections,
    handleDropMoveTask,
  };

  const updateDrop = useCallback((next: DropSpot | null) => {
    if (sameDrop(dropRef.current, next)) return;
    dropRef.current = next;
    setDrop(next);
  }, []);

  useEffect(() => {
    if (!canDrag) {
      dropRef.current = null;
      setDrop(null);
      setDraggingID(null);
      return;
    }
    return monitorForElements({
      canMonitor: ({ source }) => isTaskCardDrag(source.data) && source.data.surface === 'workbench',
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
        const {
          columnGroups: curGroups,
          selectedColumns: curColumns,
          collapsedSections: curCollapsed,
          handleDropMoveTask: moveCard,
        } = latestDragRef.current;

        let resolvedDrop = currentDrop;
        const colTarget = location.current.dropTargets.find(
          (t) => t.data.kind === 'workbench-column' && typeof t.data.columnID === 'string',
        );
        if (colTarget && colTarget.element instanceof HTMLElement) {
          const targetColID = colTarget.data.columnID as string;
          const isCollapsed = curCollapsed.has(targetColID);
          const before = isCollapsed
            ? null
            : dropPoint(colTarget.element, location.current.input.clientY, draggedID, '.workbench-task-row');
          resolvedDrop = { group: targetColID, before };
        }
        if (!resolvedDrop) return;

        const destColumn = curColumns.find((c) => c.id === resolvedDrop.group);
        if (!destColumn) return;

        let draggedTask: Task | undefined;
        for (const grp of curGroups) {
          const found = grp.tasks.find((t) => t.id === draggedID);
          if (found) {
            draggedTask = found;
            break;
          }
        }
        if (!draggedTask) return;

        const targetGroup = curGroups.find((g) => g.column.id === destColumn.id);
        const isCollapsed = curCollapsed.has(destColumn.id);
        if (isCollapsed) {
          if (draggedTask.column_id === destColumn.id) return;
          moveCard(draggedTask, destColumn, {});
          return;
        }

        const visibleRows = targetGroup?.tasks ?? [];
        if (isNoOpDrop(visibleRows, resolvedDrop, destColumn.id, draggedID)) return;
        const neighbor = resolveMoveNeighbor(visibleRows, resolvedDrop.before, draggedID);
        moveCard(draggedTask, destColumn, neighbor);
      },
    });
  }, [canDrag, updateDrop]);

  const scopeSummary =
    filter.scope === 'today'
      ? 'Today'
      : filter.scope === 'upcoming'
        ? 'Upcoming'
        : 'All tasks';
  const showColumnSubsetMeta =
    filter.scope === 'columns'
    && activeColumns.length > 0
    && selectedColumns.length < activeColumns.length;

  const showFloatingInboxBanner = addingTarget?.kind === 'banner';

  return (
    <div className="workbench-tasks-panel" data-testid="workbench-tasks-panel" data-scope={filter.scope}>
      <div className="workbench-tasks-toolbar">
        <div className="workbench-tasks-scope-summary" data-testid="workbench-tasks-scope-label">
          <span>{scopeSummary}</span>
          {showColumnSubsetMeta && (
            <span className="workbench-tasks-scope-meta">
              {selectedColumns.length} of {activeColumns.length} stages
            </span>
          )}
        </div>
        <WorkbenchTasksFilterPopover
          filter={filter}
          activeColumns={activeColumns}
          selectedColumnIDs={selectedColumnIDs}
          taskTags={taskTags}
          hasActiveFilter={hasActiveFilter}
          onChangeScope={handleChangeScope}
          onToggleColumn={handleToggleColumn}
          onToggleTag={handleToggleTag}
          onReset={onResetFilters}
        />
      </div>

      {filter.tags.length > 0 && (
        <div className="workbench-tasks-active-tags" data-testid="workbench-active-tags">
          {filter.tags.map((tag) => (
            <span key={tag} className="workbench-tasks-active-tag" data-testid={`workbench-active-tag-${tag}`}>
              <bdi>#{tag}</bdi>
              <button
                type="button"
                className="workbench-tasks-active-tag-remove"
                aria-label={`Remove tag filter #${tag}`}
                data-testid={`workbench-active-tag-remove-${tag}`}
                onClick={() => handleToggleTag(tag)}
              >
                <X size={11} aria-hidden="true" />
              </button>
            </span>
          ))}
        </div>
      )}

      {showFloatingInboxBanner && (
        <div className="workbench-inbox-quick-add-banner" data-testid="workbench-inbox-quick-add-banner">
          <TaskQuickAdd
            key={quickAddKey}
            userID={userID}
            today={today}
            timeFormat={timeFormat}
            placeholder="Add to Inbox… try fri or #home"
            ariaLabel="Add a task to Inbox"
            initialValue={quickAddSeed}
            prefill={quickAddPrefill}
            autoFocus={false}
            inputRef={quickAddInputRef}
            testID="workbench-quick-add"
            className="workbench-quick-add"
            onSubmit={(payload) => handleQuickAddSubmit(inboxColumn, payload)}
            onPrefillConsumed={() => setQuickAddPrefill(null)}
            onClose={closeInlineQuickAdd}
          />
        </div>
      )}

      {filter.scope === 'columns' && (
        <div className="workbench-task-sections" data-testid="workbench-task-rows">
          {isLoading && columnGroups.length === 0 ? (
            <p className="workbench-task-empty" role="status">Loading tasks…</p>
          ) : (
            <>
              {columnGroups.map((group) => (
                <WorkbenchColumnSection
                  key={group.column.id}
                  group={group}
                  collapsed={collapsedSections.has(group.column.id)}
                  canDrag={canDrag}
                  draggingID={draggingID}
                  drop={drop}
                  isAdding={addingTarget?.kind === 'section' && addingTarget.columnID === group.column.id}
                  userID={userID}
                  today={today}
                  timeFormat={timeFormat}
                  pendingToggle={pendingToggle}
                  quickAddKey={quickAddKey}
                  quickAddSeed={quickAddSeed}
                  quickAddPrefill={quickAddPrefill}
                  quickAddInputRef={quickAddInputRef}
                  registerAddButton={(el) => {
                    if (el) addButtonRefs.current.set(group.column.id, el);
                    else addButtonRefs.current.delete(group.column.id);
                  }}
                  onToggleCollapse={() => toggleSection(group.column.id)}
                  onUpdateDrop={updateDrop}
                  onOpenQuickAdd={() => openSectionQuickAdd(group.column.id)}
                  onCloseQuickAdd={closeInlineQuickAdd}
                  onSubmitQuickAdd={(payload) => handleQuickAddSubmit(group.column, payload)}
                  onPrefillConsumed={() => setQuickAddPrefill(null)}
                  onOpenTask={onOpenTask}
                  onToggleDone={onToggleDone}
                />
              ))}
              {!isLoading && columnGroups.length === 0 && (
                <p className="workbench-task-empty" data-testid="workbench-task-empty">
                  No active stages available.
                </p>
              )}
            </>
          )}
        </div>
      )}

      {filter.scope === 'today' && todayGroups && (
        <div className="workbench-task-sections" data-testid="workbench-task-rows">
          {isLoading ? (
            <p className="workbench-task-empty" role="status">Loading Today…</p>
          ) : todayGroups.overdue.length === 0 && todayGroups.dueToday.length === 0 ? (
            <p className="workbench-task-empty" data-testid="workbench-task-empty">
              {filter.tags.length > 0 ? 'No matching tasks due today.' : 'Nothing due today.'}
            </p>
          ) : (
            <>
              {todayGroups.overdue.length > 0 && (
                <WorkbenchStaticSection
                  label="Overdue"
                  count={todayGroups.overdue.length}
                  tone="overdue"
                  testID="workbench-today-overdue"
                  toggleTestID="workbench-section-toggle-overdue"
                  collapsed={collapsedSections.has('today:overdue')}
                  onToggleCollapse={() => toggleSection('today:overdue')}
                >
                  {todayGroups.overdue.map((task) => (
                    <WorkbenchTaskRow
                      key={task.id}
                      task={task}
                      today={today}
                      timeFormat={timeFormat}
                      canDrag={false}
                      dragging={false}
                      dropLine={null}
                      pendingToggle={pendingToggle}
                      onOpenTask={onOpenTask}
                      onToggleDone={onToggleDone}
                    />
                  ))}
                </WorkbenchStaticSection>
              )}
              <WorkbenchStaticSection
                label="Today"
                count={todayGroups.dueToday.length}
                testID="workbench-today-due"
                toggleTestID="workbench-section-toggle-today"
                collapsed={collapsedSections.has('today:due')}
                onToggleCollapse={() => toggleSection('today:due')}
              >
                {todayGroups.dueToday.map((task) => (
                  <WorkbenchTaskRow
                    key={task.id}
                    task={task}
                    today={today}
                    timeFormat={timeFormat}
                    canDrag={false}
                    dragging={false}
                    dropLine={null}
                    pendingToggle={pendingToggle}
                    onOpenTask={onOpenTask}
                    onToggleDone={onToggleDone}
                  />
                ))}
              </WorkbenchStaticSection>
            </>
          )}
        </div>
      )}

      {filter.scope === 'upcoming' && (
        <div className="workbench-task-sections" data-testid="workbench-task-rows">
          {isLoading ? (
            <p className="workbench-task-empty" role="status">Loading Upcoming…</p>
          ) : upcomingGroups.length === 0 ? (
            <p className="workbench-task-empty" data-testid="workbench-task-empty">
              {filter.tags.length > 0 ? 'No matching upcoming tasks.' : 'No upcoming tasks.'}
            </p>
          ) : (
            upcomingGroups.map((group) => {
              const key = `upcoming:${group.date}`;
              return (
                <WorkbenchStaticSection
                  key={group.date}
                  label={`Shows ${formatDueDate(group.date, today)}`}
                  icon={<CalendarDays size={12} aria-hidden="true" />}
                  count={group.tasks.length}
                  testID={`workbench-upcoming-group-${group.date}`}
                  toggleTestID={`workbench-section-toggle-upcoming-${group.date}`}
                  collapsed={collapsedSections.has(key)}
                  onToggleCollapse={() => toggleSection(key)}
                >
                  {group.tasks.map((task) => (
                    <WorkbenchTaskRow
                      key={task.id}
                      task={task}
                      today={today}
                      timeFormat={timeFormat}
                      canDrag={false}
                      dragging={false}
                      dropLine={null}
                      pendingToggle={pendingToggle}
                      onOpenTask={onOpenTask}
                      onToggleDone={onToggleDone}
                      extra={
                        <button
                          type="button"
                          className="workbench-task-show-now"
                          data-testid={`workbench-show-now-${task.ref}`}
                          disabled={showTaskNow.isPending}
                          onClick={(event) => {
                            event.stopPropagation();
                            handleShowNow(task);
                          }}
                        >
                          Show now
                        </button>
                      }
                    />
                  ))}
                </WorkbenchStaticSection>
              );
            })
          )}
        </div>
      )}
    </div>
  );
}

function WorkbenchStaticSection({
  label,
  icon,
  count,
  tone,
  testID,
  toggleTestID,
  collapsed,
  onToggleCollapse,
  children,
}: {
  label: string;
  icon?: ReactNode;
  count: number;
  tone?: 'overdue';
  testID: string;
  toggleTestID: string;
  collapsed: boolean;
  onToggleCollapse: () => void;
  children: ReactNode;
}) {
  const headingId = useId();
  const bodyId = useId();

  return (
    <section
      className="workbench-task-section"
      aria-labelledby={headingId}
      data-testid={testID}
      data-collapsed={collapsed ? 'true' : undefined}
    >
      <h3 id={headingId} className="workbench-task-section-heading" data-tone={tone}>
        <button
          type="button"
          className="workbench-task-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          data-testid={toggleTestID}
          onClick={onToggleCollapse}
        >
          {collapsed ? (
            <ChevronRight size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
          {icon}
          <span className="workbench-task-section-name">{label}</span>
          <span className="workbench-task-section-count">{count}</span>
        </button>
      </h3>
      {!collapsed && (
        <div id={bodyId} className="workbench-task-section-body">
          <ul className="workbench-task-rows">{children}</ul>
        </div>
      )}
    </section>
  );
}

function WorkbenchColumnSection({
  group,
  collapsed,
  canDrag,
  draggingID,
  drop,
  isAdding,
  userID,
  today,
  timeFormat,
  pendingToggle,
  quickAddKey,
  quickAddSeed,
  quickAddPrefill,
  quickAddInputRef,
  registerAddButton,
  onToggleCollapse,
  onUpdateDrop,
  onOpenQuickAdd,
  onCloseQuickAdd,
  onSubmitQuickAdd,
  onPrefillConsumed,
  onOpenTask,
  onToggleDone,
}: {
  group: WorkbenchColumnGroup;
  collapsed: boolean;
  canDrag: boolean;
  draggingID: string | null;
  drop: DropSpot | null;
  isAdding: boolean;
  userID: string;
  today: string;
  timeFormat: '12h' | '24h';
  pendingToggle: boolean;
  quickAddKey: number;
  quickAddSeed: string;
  quickAddPrefill: TaskQuickAddPrefill | null;
  quickAddInputRef: React.RefObject<HTMLInputElement | null>;
  registerAddButton: (el: HTMLButtonElement | null) => void;
  onToggleCollapse: () => void;
  onUpdateDrop: (next: DropSpot | null) => void;
  onOpenQuickAdd: () => void;
  onCloseQuickAdd: () => void;
  onSubmitQuickAdd: (payload: QuickAddSubmitPayload) => Promise<boolean>;
  onPrefillConsumed: () => void;
  onOpenTask: (ref: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  const headingId = useId();
  const bodyId = useId();
  const sectionRef = useRef<HTMLElement | null>(null);
  const latestRef = useRef({ columnID: group.column.id, collapsed, onUpdateDrop });
  latestRef.current = { columnID: group.column.id, collapsed, onUpdateDrop };

  useEffect(() => {
    const el = sectionRef.current;
    if (!el || !canDrag) return;
    return dropTargetForElements({
      element: el,
      canDrop: ({ source }) => isTaskCardDrag(source.data) && source.data.surface === 'workbench',
      getData: () => ({ kind: 'workbench-column', columnID: latestRef.current.columnID }),
      onDragEnter: ({ source, location }) => {
        if (!isTaskCardDrag(source.data)) return;
        const { columnID, collapsed: isCollapsed, onUpdateDrop: setNext } = latestRef.current;
        if (isCollapsed) {
          if (source.data.columnID === columnID) {
            setNext(null);
            return;
          }
          setNext({ group: columnID, before: null });
          return;
        }
        const before = dropPoint(el, location.current.input.clientY, source.data.taskID, '.workbench-task-row');
        setNext({ group: columnID, before });
      },
      onDrag: ({ source, location }) => {
        if (!isTaskCardDrag(source.data)) return;
        const { columnID, collapsed: isCollapsed, onUpdateDrop: setNext } = latestRef.current;
        if (isCollapsed) {
          if (source.data.columnID === columnID) {
            setNext(null);
            return;
          }
          setNext({ group: columnID, before: null });
          return;
        }
        const before = dropPoint(el, location.current.input.clientY, source.data.taskID, '.workbench-task-row');
        setNext({ group: columnID, before });
      },
    });
  }, [canDrag]);

  const { lines, end, dropTarget } = useMemo(() => {
    if (!canDrag) {
      return { lines: new Map<string, 'before' | 'after'>(), end: false, dropTarget: false };
    }
    if (collapsed) {
      const sameCol = draggingID !== null && group.tasks.some((t) => t.id === draggingID);
      return {
        lines: new Map<string, 'before' | 'after'>(),
        end: false,
        dropTarget: !sameCol && drop?.group === group.column.id && draggingID !== null,
      };
    }
    const result = dropLines(group.tasks, drop, group.column.id, draggingID);
    return { ...result, dropTarget: false };
  }, [canDrag, collapsed, draggingID, drop, group.column.id, group.tasks]);

  const isInbox = group.column.role === 'inbox';
  const quickAddTestID = isInbox ? 'workbench-quick-add' : `workbench-quick-add-${group.slug}`;

  return (
    <section
      ref={sectionRef}
      className="workbench-task-section"
      aria-labelledby={headingId}
      data-column-id={group.column.id}
      data-testid={`workbench-section-${group.slug}`}
      data-collapsed={collapsed ? 'true' : undefined}
      data-drop-end={end ? 'true' : undefined}
      data-drop-target={dropTarget ? 'true' : undefined}
    >
      <h3 id={headingId} className="workbench-task-section-heading">
        <button
          type="button"
          className="workbench-task-section-toggle"
          aria-expanded={!collapsed}
          aria-controls={bodyId}
          data-testid={`workbench-section-toggle-${group.slug}`}
          onClick={onToggleCollapse}
        >
          {collapsed ? (
            <ChevronRight size={13} aria-hidden="true" />
          ) : (
            <ChevronDown size={13} aria-hidden="true" />
          )}
          <span className="workbench-task-section-name">{group.column.name}</span>
          <span
            className="workbench-task-section-count"
            data-testid={`workbench-section-count-${group.slug}`}
          >
            {group.tasks.length}
          </span>
        </button>
      </h3>

      {!collapsed && (
        <div id={bodyId} className="workbench-task-section-body">
          <ul className="workbench-task-rows" data-testid={`workbench-section-list-${group.slug}`}>
            {group.tasks.map((task) => (
              <WorkbenchTaskRow
                key={task.id}
                task={task}
                today={today}
                timeFormat={timeFormat}
                canDrag={canDrag}
                dragging={draggingID === task.id}
                dropLine={lines.get(task.id) ?? null}
                pendingToggle={pendingToggle}
                onOpenTask={onOpenTask}
                onToggleDone={onToggleDone}
              />
            ))}
          </ul>

          {isAdding ? (
            <div className="workbench-section-quick-add">
              <TaskQuickAdd
                key={quickAddKey}
                userID={userID}
                today={today}
                timeFormat={timeFormat}
                placeholder={`Add to ${group.column.name}… try fri or #home`}
                ariaLabel={`Add a task to ${group.column.name}`}
                initialValue={quickAddSeed}
                prefill={quickAddPrefill}
                autoFocus={false}
                inputRef={quickAddInputRef}
                testID={quickAddTestID}
                className="workbench-quick-add"
                onSubmit={onSubmitQuickAdd}
                onPrefillConsumed={onPrefillConsumed}
                onClose={onCloseQuickAdd}
              />
            </div>
          ) : (
            <button
              ref={registerAddButton}
              type="button"
              className="workbench-section-add"
              data-testid={`workbench-section-add-${group.slug}`}
              onClick={onOpenQuickAdd}
            >
              <Plus size={13} aria-hidden="true" />
              <span>Add task</span>
            </button>
          )}
        </div>
      )}
    </section>
  );
}

function WorkbenchTaskRow({
  task,
  today,
  timeFormat,
  canDrag,
  dragging,
  dropLine,
  pendingToggle,
  onOpenTask,
  onToggleDone,
  extra,
}: {
  task: Task;
  today: string;
  timeFormat: '12h' | '24h';
  canDrag: boolean;
  dragging: boolean;
  dropLine: 'before' | 'after' | null;
  pendingToggle: boolean;
  onOpenTask: (ref: string) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  extra?: ReactNode;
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
        surface: 'workbench',
      }),
    });
  }, [canDrag, task.column_id, task.has_recurrence, task.id, task.ref, task.title]);

  return (
    <li
      ref={rowRef}
      className="workbench-task-row"
      data-task-id={task.id}
      data-task-ref={task.ref}
      data-testid={`workbench-task-row-${task.ref}`}
      data-done={done || undefined}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-line={dropLine ?? undefined}
    >
      <TaskCheck
        task={task}
        today={today}
        disabled={pendingToggle}
        onToggle={onToggleDone}
      />
      <button
        type="button"
        className="workbench-task-row-button"
        data-testid={`workbench-task-open-${task.ref}`}
        onClick={() => onOpenTask(task.ref)}
      >
        <span className="workbench-task-title">
          {task.title}
          {task.parent_title && (
            <span className="workbench-task-parent"> · {task.parent_title}</span>
          )}
        </span>
        {(task.priority === 'high' || task.priority === 'medium') && (
          <span
            className="workbench-task-priority"
            data-priority={task.priority}
            aria-label={`${task.priority} priority`}
          >
            {task.priority === 'high' ? '!!' : '!'}
          </span>
        )}
        {blocked && (
          <Hourglass
            size={12}
            className="workbench-task-meta-icon"
            aria-label="Blocked"
            data-testid={`workbench-task-blocked-${task.ref}`}
          />
        )}
        {task.has_recurrence && (
          <Repeat
            size={12}
            className="workbench-task-meta-icon"
            aria-label="Repeats"
            data-testid={`workbench-task-repeat-${task.ref}`}
          />
        )}
        <DueChip task={task} today={today} timeFormat={timeFormat} />
      </button>
      {extra}
    </li>
  );
}

/*
 * Lazy-loaded Workbench right-edge drawer and cross-pillar Task hosts.
 *
 * Non-modal overlay below WorkspaceHeader with zero backdrop and zero layout
 * shift, an accessible left-edge resize handle reusing split-pane-math.ts,
 * Mini Calendar at top, and a compact Tasks/Scratchpad tab switcher below.
 *
 * Cross-pillar Task hosts (TaskDialogHost, AddToTaskPickerHost,
 * TaskPhoneQuickAddDialog, TaskTagActionDialog, TaskSnoozeDialog) mount here
 * whenever triggered outside `/tasks`, even when the Workbench drawer itself
 * is closed or hidden on phones.
 */
import { useQuery } from '@tanstack/react-query';
import { useLocation } from '@tanstack/react-router';
import { Pin, PinOff, X } from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
} from 'react';
import { Tip } from '../components/ui/icon-button';
import { splitKeyAction } from '../components/ui/split-pane-math';
import { INNER_OVERLAY_SELECTOR } from '../lib/overlay-selectors';
import { ShellShortcuts } from '../shell/shortcut-actions';
import { shortcutBinding } from '../shortcuts/registry';
import { AddToTaskPickerHost, closeAddToExistingTaskPicker } from '../tasks/add-to-tasks';
import { taskColumnsQuery } from '../tasks/api/columns';
import { useTasksTimezone } from '../tasks/api/counts';
import { useLocalToday, useTasksList, useTaskTags } from '../tasks/api/queries';
import type { Task } from '../tasks/api/types';
import { TaskSnoozeDialog } from '../tasks/snooze-menu';
import { TaskTagActionDialog } from '../tasks/tag-picker';
import { TaskDialogHost } from '../tasks/task-dialog';
import { TaskPhoneQuickAddDialog } from './task-phone-quick-add';
import { useWorkbenchTaskActions } from './use-workbench-task-actions';
import { WorkbenchMiniCalendar } from './workbench-mini-calendar';
import {
  canDockWorkbench,
  clampWorkbenchWidth,
  effectiveWorkbenchTab,
  isTasksPath,
  isWorkbenchDocked,
  useWorkbenchStore,
  WORKBENCH_DRAWER_ID,
  workbenchWidthBounds,
  type WorkbenchTab,
} from './workbench-store';
import { useWorkbenchTaskFilterPrefs } from './workbench-tasks-filter';
import { WorkbenchScratchpadPanel } from './workbench-scratchpad-panel';
import { WorkbenchTasksPanel } from './workbench-tasks-panel';
import './workbench-drawer.css';

const GLOBAL_MODAL_OVERLAY_SELECTOR =
  '.dialog[data-open], dialog[open]:not([data-draft-editor]), [data-pillar-switcher], [data-testid="shortcut-guide"]';

interface EscapeTargetLike {
  type?: string;
  value?: string;
  tagName?: string;
  closest?: (selector: string) => unknown;
}

export type WorkbenchEscapeAction = 'close' | 'swallow' | 'passthrough';

export interface WorkbenchEscapeOptions {
  docked?: boolean;
  /**
   * True when evaluated from the window-level floating Escape listener
   * (handles Escape pressed immediately after clicking `workbench-toggle`,
   * while focus sits on the toggle button outside `<aside data-workbench>`).
   */
  fromWindow?: boolean;
  doc?: Pick<Document, 'querySelector'> | null;
}

export function workbenchEscapeAction(
  event: Pick<KeyboardEvent, 'key' | 'defaultPrevented' | 'isComposing' | 'altKey' | 'ctrlKey' | 'metaKey' | 'shiftKey'> & {
    target: EventTarget | null;
  },
  options?: WorkbenchEscapeOptions,
): WorkbenchEscapeAction {
  if (event.key !== 'Escape' || event.defaultPrevented || event.isComposing) return 'passthrough';
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return 'passthrough';
  if (options?.fromWindow && options?.docked) return 'passthrough';
  const target = event.target && typeof event.target === 'object' ? (event.target as EscapeTargetLike) : null;
  if (target?.tagName?.toUpperCase() === 'INPUT' && target.type === 'search' && typeof target.value === 'string' && target.value.length > 0) {
    return 'passthrough';
  }
  if (typeof target?.closest === 'function' && target.closest('[role="combobox"][aria-expanded="true"], [role="listbox"], [role="menu"]')) {
    return 'passthrough';
  }
  if (options?.fromWindow) {
    const onWorkbenchOrToggle = Boolean(
      typeof target?.closest === 'function'
      && target.closest('[data-workbench], [data-testid="workbench-toggle"]'),
    );
    if (!onWorkbenchOrToggle) return 'passthrough';
  }
  const doc = options && 'doc' in options ? options.doc : (typeof document !== 'undefined' ? document : null);
  if (options?.fromWindow && doc?.querySelector(GLOBAL_MODAL_OVERLAY_SELECTOR)) {
    return 'passthrough';
  }
  if (doc?.querySelector(INNER_OVERLAY_SELECTOR)) {
    return 'passthrough';
  }
  if (options?.docked && doc?.querySelector('.ui-tooltip[data-open]')) {
    return 'passthrough';
  }
  return options?.docked ? 'swallow' : 'close';
}

export interface WorkbenchDrawerProps {
  userID: string;
  viewportWidth: number;
  isPhone: boolean;
}

export function WorkbenchDrawer({ userID, viewportWidth, isPhone }: WorkbenchDrawerProps) {
  const pathname = useLocation({ select: (location) => location.pathname });
  const shortcuts = useContext(ShellShortcuts);
  const open = useWorkbenchStore((s) => s.open);
  const pinned = useWorkbenchStore((s) => s.pinned);
  const activeTab = useWorkbenchStore((s) => s.activeTab);
  const width = useWorkbenchStore((s) => s.width);
  const openTaskRef = useWorkbenchStore((s) => s.openTaskRef);
  const quickAddRequest = useWorkbenchStore((s) => s.quickAddRequest);
  const phoneQuickAddOpen = useWorkbenchStore((s) => s.phoneQuickAddOpen);
  const phoneQuickAddSeed = useWorkbenchStore((s) => s.phoneQuickAddSeed);
  const phoneQuickAddPrefill = useWorkbenchStore((s) => s.phoneQuickAddPrefill);
  const closeWorkbench = useWorkbenchStore((s) => s.closeWorkbench);
  const togglePinned = useWorkbenchStore((s) => s.togglePinned);
  const setActiveTab = useWorkbenchStore((s) => s.setActiveTab);
  const setWidth = useWorkbenchStore((s) => s.setWidth);
  const resetWidth = useWorkbenchStore((s) => s.resetWidth);
  const setOpenTaskRef = useWorkbenchStore((s) => s.setOpenTaskRef);
  const clearQuickAddRequest = useWorkbenchStore((s) => s.clearQuickAddRequest);
  const closePhoneQuickAdd = useWorkbenchStore((s) => s.closePhoneQuickAdd);

  const headingId = useId();
  const tasksTabId = useId();
  const scratchpadTabId = useId();
  const tasksPanelId = useId();
  const scratchpadPanelId = useId();

  const drawerRef = useRef<HTMLElement>(null);
  const pinHadFocusRef = useRef(false);
  const closeButtonRef = useRef<HTMLButtonElement>(null);
  const tasksTabRef = useRef<HTMLButtonElement>(null);
  const scratchpadTabRef = useRef<HTMLButtonElement>(null);
  const taskDialogReturnFocusRef = useRef<{
    opener: HTMLElement | null;
    fromWorkbench: boolean;
    taskRef: string;
  } | null>(null);
  const closedTaskRef = useRef<Task | null>(null);
  const prevOpenTaskRef = useRef<string | null>(openTaskRef);

  const captureTaskDialogOpener = useCallback((ref: string) => {
    const active = typeof document !== 'undefined' && document.activeElement instanceof HTMLElement
      ? document.activeElement
      : null;
    taskDialogReturnFocusRef.current = {
      opener: active && active !== document.body ? active : null,
      fromWorkbench: Boolean(active?.closest('[data-workbench]')),
      taskRef: ref,
    };
  }, []);

  // Capture opener before TaskDialogHost's child useLayoutEffect calls showModal(),
  // even when openTaskRef is triggered externally (e.g. from Scratchpad or a linked chip).
  if (prevOpenTaskRef.current === null && openTaskRef !== null && taskDialogReturnFocusRef.current === null) {
    captureTaskDialogOpener(openTaskRef);
  }

  const handleOpenTask = useCallback(
    (ref: string) => {
      if (openTaskRef === null) {
        captureTaskDialogOpener(ref);
      }
      setOpenTaskRef(ref);
    },
    [captureTaskDialogOpener, openTaskRef, setOpenTaskRef],
  );

  const handleCloseTaskDialog = useCallback(
    (closedTask: Task | null) => {
      closedTaskRef.current = closedTask;
      setOpenTaskRef(null);
    },
    [setOpenTaskRef],
  );

  const dragStartXRef = useRef(0);
  const dragStartWidthRef = useRef(width);
  const dragRtlRef = useRef(false);
  const dragMovedRef = useRef(false);
  const draggingRef = useRef(false);
  const latestWidthRef = useRef(width);
  const [dragging, setDragging] = useState(false);

  const bounds = workbenchWidthBounds(viewportWidth);
  const effectiveWidth = clampWorkbenchWidth(width, viewportWidth);
  const inTasks = isTasksPath(pathname);
  const shownTab: WorkbenchTab = effectiveWorkbenchTab(activeTab, pathname);
  const showDrawer = open && !isPhone;
  const canDock = canDockWorkbench(viewportWidth);
  const isDocked = isWorkbenchDocked({ open, isPhone, pinned, viewportWidth });
  const showTasksPanel = showDrawer && !inTasks && shownTab === 'tasks';
  const toggleBinding = shortcutBinding('shell.toggleWorkbench', shortcuts);

  // If the Pin button holds focus when the viewport narrows below 1440px and
  // the button unmounts, move focus to the close button so focus never drops to <body>.
  useLayoutEffect(() => {
    if (!canDock && showDrawer && pinHadFocusRef.current) {
      pinHadFocusRef.current = false;
      const active = typeof document !== 'undefined' ? document.activeElement : null;
      if (active === null || active === document.body) {
        closeButtonRef.current?.focus({ preventScroll: true });
      }
    }
  }, [canDock, showDrawer]);

  const tasksTimezone = useTasksTimezone(userID);
  const today = useLocalToday(userID, tasksTimezone);
  const {
    toggleDone,
    snoozeTask,
    bulkTasks,
    handleToggleDone,
    handleSnoozeTask,
    handleApplyTags,
    snoozeDialog,
    setSnoozeDialog,
    tagDialog,
    setTagDialog,
    actionExtensions,
    timezone,
    weekStart,
    timeFormat,
  } = useWorkbenchTaskActions(userID, today);

  const columnsQuery = useQuery({
    ...taskColumnsQuery(userID, tasksTimezone),
    enabled: !inTasks,
  });
  const columns = useMemo(() => columnsQuery.data ?? [], [columnsQuery.data]);
  const inboxColumn = useMemo(() => columns.find((col) => col.role === 'inbox'), [columns]);
  const doneColumnIDs = useMemo(
    () => new Set(columns.filter((col) => col.role === 'done').map((col) => col.id)),
    [columns],
  );

  const {
    filter: taskFilter,
    updateFilter: updateTaskFilter,
    resetFilters: resetTaskFilters,
  } = useWorkbenchTaskFilterPrefs(userID);

  const taskListView =
    taskFilter.scope === 'today'
      ? 'today'
      : taskFilter.scope === 'upcoming'
        ? 'upcoming'
        : 'board';

  const tasksQuery = useTasksList(userID, taskListView, {
    enabled: showTasksPanel,
    tags: taskFilter.tags,
    keepPreviousDataSameView: true,
  });
  const taskTagsQuery = useTaskTags(userID, {
    enabled: showTasksPanel,
  });
  const taskTags = useMemo(() => taskTagsQuery.data ?? [], [taskTagsQuery.data]);

  const activeTasks = useMemo(() => {
    const items = tasksQuery.data ?? [];
    if (taskFilter.scope !== 'columns') return items;
    if (!columnsQuery.data) return [];
    return items.filter(
      (task) => !task.parent_id && !task.deleted_at && !task.archived_at && !doneColumnIDs.has(task.column_id),
    );
  }, [columnsQuery.data, doneColumnIDs, taskFilter.scope, tasksQuery.data]);

  // Clear surface-local task overlays on route changes (WorkbenchStub clears store-level overlays).
  const prevPathnameRef = useRef(pathname);
  useEffect(() => {
    if (prevPathnameRef.current === pathname) return;
    prevPathnameRef.current = pathname;
    closeAddToExistingTaskPicker();
    setSnoozeDialog(null);
    setTagDialog(null);
  }, [pathname, setSnoozeDialog, setTagDialog]);

  // On `/tasks`, the Tasks pillar handles quick-add directly; clear any stale request.
  useEffect(() => {
    if (inTasks && quickAddRequest) {
      clearQuickAddRequest(quickAddRequest.id);
    }
  }, [clearQuickAddRequest, inTasks, quickAddRequest]);

  // Restore focus after TaskDialogHost closes (runs immediately after the child
  // dialog's useLayoutEffect calls dialog.close()).
  useLayoutEffect(() => {
    const wasOpen = prevOpenTaskRef.current !== null;
    prevOpenTaskRef.current = openTaskRef;
    if (!wasOpen || openTaskRef !== null) return;
    const returnInfo = taskDialogReturnFocusRef.current;
    taskDialogReturnFocusRef.current = null;
    const closedTask = closedTaskRef.current;
    closedTaskRef.current = null;
    if (!returnInfo) return;

    if (returnInfo.opener?.isConnected) {
      returnInfo.opener.focus({ preventScroll: true });
      return;
    }
    const drawer = drawerRef.current;
    if (returnInfo.fromWorkbench && drawer && drawer.isConnected) {
      const refToFind = closedTask?.ref ?? returnInfo.taskRef;
      const escapedRef = typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(refToFind)
        : refToFind.replace(/"/g, '\\"');
      const rowButton = refToFind
        ? drawer.querySelector<HTMLElement>(`[data-testid="workbench-task-open-${escapedRef}"]`)
        : null;
      const fallback =
        rowButton
        ?? drawer.querySelector<HTMLElement>('.workbench-task-row-button')
        ?? tasksTabRef.current
        ?? closeButtonRef.current
        ?? drawer;
      fallback.focus({ preventScroll: true });
    }
  }, [openTaskRef]);

  // Listen at window level while floating Workbench is open so pressing Escape
  // immediately after clicking workbench-toggle closes the drawer cleanly.
  useEffect(() => {
    if (!showDrawer || isDocked) return;
    const onWindowKeyDown = (event: KeyboardEvent) => {
      const action = workbenchEscapeAction(event, { docked: false, fromWindow: true });
      if (action !== 'close') return;
      event.preventDefault();
      event.stopPropagation();
      closeWorkbench({ restoreFocus: true });
    };
    window.addEventListener('keydown', onWindowKeyDown);
    return () => window.removeEventListener('keydown', onWindowKeyDown);
  }, [closeWorkbench, isDocked, showDrawer]);

  const handleDrawerKeyDown = useCallback(
    (event: ReactKeyboardEvent<HTMLElement>) => {
      const action = workbenchEscapeAction(
        {
          key: event.key,
          defaultPrevented: event.defaultPrevented,
          isComposing: event.nativeEvent.isComposing,
          altKey: event.altKey,
          ctrlKey: event.ctrlKey,
          metaKey: event.metaKey,
          shiftKey: event.shiftKey,
          target: event.target,
        },
        { docked: isDocked },
      );
      if (action === 'passthrough') {
        // Any inner Workbench overlay/search/tooltip relying on passthrough must
        // consume Escape itself (preventDefault) so it does not leak to window listeners.
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (action === 'close') {
        closeWorkbench({ restoreFocus: true });
      }
    },
    [closeWorkbench, isDocked],
  );

  function handleSeparatorPointerDown(event: ReactPointerEvent<HTMLDivElement>) {
    if (event.button !== 0) return;
    event.preventDefault();
    const drawer = drawerRef.current;
    dragRtlRef.current = drawer !== null && getComputedStyle(drawer).direction === 'rtl';
    dragStartXRef.current = event.clientX;
    dragStartWidthRef.current = effectiveWidth;
    latestWidthRef.current = effectiveWidth;
    dragMovedRef.current = false;
    draggingRef.current = true;
    setDragging(true);
    try {
      event.currentTarget.setPointerCapture(event.pointerId);
    } catch {
      // Synthetic pointer events in unit tests may not have an active pointer ID.
    }
    event.currentTarget.focus({ preventScroll: true });
  }

  function handleSeparatorPointerMove(event: ReactPointerEvent<HTMLDivElement>) {
    if (!draggingRef.current) return;
    const delta = dragRtlRef.current
      ? event.clientX - dragStartXRef.current
      : dragStartXRef.current - event.clientX;
    const nextWidth = clampWorkbenchWidth(dragStartWidthRef.current + delta, window.innerWidth || viewportWidth);
    dragMovedRef.current = true;
    latestWidthRef.current = nextWidth;
    setWidth(nextWidth, { persist: false, viewportWidth: window.innerWidth || viewportWidth, userID });
  }

  function finishDrag() {
    if (!draggingRef.current) return;
    draggingRef.current = false;
    setDragging(false);
    if (dragMovedRef.current) {
      dragMovedRef.current = false;
      setWidth(latestWidthRef.current, { persist: true, viewportWidth: window.innerWidth || viewportWidth, userID });
    }
  }

  function handleSeparatorKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const drawer = drawerRef.current;
    const isRtl = drawer !== null && getComputedStyle(drawer).direction === 'rtl';
    // Invert rtl for splitKeyAction because Workbench is anchored to the inline-end edge:
    // in LTR, ArrowLeft grows the drawer and ArrowRight shrinks it.
    const result = splitKeyAction(event.key, {
      orientation: 'vertical',
      rtl: !isRtl,
      shiftKey: event.shiftKey,
      current: effectiveWidth,
    });
    if (!result.handled) return;
    event.preventDefault();
    event.stopPropagation();
    if (result.next === null) {
      resetWidth({ userID });
      return;
    }
    setWidth(result.next, { persist: true, viewportWidth, userID });
  }

  function handleTabListKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    let next: WorkbenchTab | null = null;
    if (event.key === 'ArrowRight' || event.key === 'ArrowLeft') {
      next = shownTab === 'tasks' ? 'scratchpad' : 'tasks';
    } else if (event.key === 'Home') {
      next = 'tasks';
    } else if (event.key === 'End') {
      next = 'scratchpad';
    }
    if (!next) return;
    event.preventDefault();
    setActiveTab(next);
    (next === 'tasks' ? tasksTabRef : scratchpadTabRef).current?.focus();
  }

  const style: CSSProperties = {
    '--workbench-width': `${effectiveWidth}px`,
  } as CSSProperties;

  return (
    <>
      {showDrawer && (
        <aside
          ref={drawerRef}
          id={WORKBENCH_DRAWER_ID}
          className="workbench-drawer"
          data-workbench="true"
          data-testid="workbench-drawer"
          data-docked={isDocked ? 'true' : undefined}
          data-dragging={dragging ? 'true' : undefined}
          aria-labelledby={headingId}
          tabIndex={-1}
          style={style}
          onKeyDown={handleDrawerKeyDown}
        >
          <div
            className="workbench-resize-handle"
            role="separator"
            tabIndex={0}
            aria-label="Resize Workbench"
            aria-controls={WORKBENCH_DRAWER_ID}
            aria-orientation="vertical"
            aria-valuemin={bounds.min}
            aria-valuemax={bounds.max}
            aria-valuenow={effectiveWidth}
            aria-valuetext={`${effectiveWidth} pixels`}
            title="Drag to resize. Double-click to reset."
            data-testid="workbench-resize-handle"
            onPointerDown={handleSeparatorPointerDown}
            onPointerMove={handleSeparatorPointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onLostPointerCapture={finishDrag}
            onDoubleClick={() => resetWidth({ userID })}
            onKeyDown={handleSeparatorKeyDown}
          />

          <header className="workbench-header">
            <h2 id={headingId} className="workbench-title">
              Workbench
            </h2>
            <div className="workbench-header-actions">
              {canDock && (
                <Tip
                  side="bottom"
                  label={pinned ? 'Unpin Workbench (float over page)' : 'Pin Workbench (dock beside page)'}
                >
                  <button
                    type="button"
                    className="icon-button workbench-pin"
                    data-testid="workbench-pin"
                    aria-label="Pin Workbench"
                    aria-pressed={pinned}
                    onFocus={() => {
                      pinHadFocusRef.current = true;
                    }}
                    onBlur={(event) => {
                      if (event.currentTarget.isConnected) {
                        pinHadFocusRef.current = false;
                      }
                    }}
                    onClick={() => togglePinned()}
                  >
                    {pinned ? (
                      <PinOff size={15} strokeWidth={1.75} aria-hidden="true" />
                    ) : (
                      <Pin size={15} strokeWidth={1.75} aria-hidden="true" />
                    )}
                  </button>
                </Tip>
              )}
              <Tip side="bottom" label="Close Workbench" shortcut={toggleBinding}>
                <button
                  ref={closeButtonRef}
                  type="button"
                  className="icon-button workbench-close"
                  data-testid="workbench-close"
                  aria-label="Close Workbench"
                  onClick={() => closeWorkbench({ restoreFocus: true })}
                >
                  <X size={15} strokeWidth={1.75} aria-hidden="true" />
                </button>
              </Tip>
            </div>
          </header>

          <div className="workbench-content">
            <WorkbenchMiniCalendar userID={userID} />

            {inTasks ? (
              <div className="workbench-section-header" data-testid="workbench-scratchpad-heading">
                <span>Scratchpad</span>
              </div>
            ) : (
              <div
                className="workbench-tabs"
                role="tablist"
                aria-label="Workbench panels"
                data-testid="workbench-tabs"
                onKeyDown={handleTabListKeyDown}
              >
                <button
                  ref={tasksTabRef}
                  id={tasksTabId}
                  type="button"
                  role="tab"
                  className="workbench-tab"
                  data-testid="workbench-tab-tasks"
                  aria-selected={shownTab === 'tasks'}
                  aria-controls={shownTab === 'tasks' ? tasksPanelId : undefined}
                  tabIndex={shownTab === 'tasks' ? 0 : -1}
                  onClick={() => setActiveTab('tasks')}
                >
                  Tasks
                </button>
                <button
                  ref={scratchpadTabRef}
                  id={scratchpadTabId}
                  type="button"
                  role="tab"
                  className="workbench-tab"
                  data-testid="workbench-tab-scratchpad"
                  aria-selected={shownTab === 'scratchpad'}
                  aria-controls={shownTab === 'scratchpad' ? scratchpadPanelId : undefined}
                  tabIndex={shownTab === 'scratchpad' ? 0 : -1}
                  onClick={() => setActiveTab('scratchpad')}
                >
                  Scratchpad
                </button>
              </div>
            )}

            <div className="workbench-body">
              {shownTab === 'tasks' ? (
                <div
                  id={tasksPanelId}
                  role="tabpanel"
                  aria-labelledby={tasksTabId}
                  className="workbench-panel"
                  data-testid="workbench-panel-tasks"
                >
                  <WorkbenchTasksPanel
                    userID={userID}
                    today={today}
                    timezone={timezone}
                    timeFormat={timeFormat}
                    columns={columns}
                    tasks={activeTasks}
                    taskTags={taskTags}
                    filter={taskFilter}
                    onUpdateFilter={updateTaskFilter}
                    onResetFilters={resetTaskFilters}
                    isLoading={tasksQuery.isLoading || (taskFilter.scope === 'columns' && columnsQuery.isPending)}
                    toggleDone={toggleDone}
                    pendingToggle={toggleDone.isPending}
                    onOpenTask={handleOpenTask}
                    onToggleDone={handleToggleDone}
                  />
                </div>
              ) : (
                <div
                  id={scratchpadPanelId}
                  role={inTasks ? 'region' : 'tabpanel'}
                  aria-labelledby={inTasks ? undefined : scratchpadTabId}
                  aria-label={inTasks ? 'Scratchpad' : undefined}
                  className="workbench-panel"
                  data-testid="workbench-panel-scratchpad"
                >
                  <WorkbenchScratchpadPanel userID={userID} />
                </div>
              )}
            </div>
          </div>
        </aside>
      )}

      {!inTasks && (
        <>
          <TaskPhoneQuickAddDialog
            userID={userID}
            open={phoneQuickAddOpen}
            seed={phoneQuickAddSeed}
            prefill={phoneQuickAddPrefill}
            today={today}
            timeFormat={timeFormat}
            inboxColumnID={inboxColumn?.id}
            onClose={closePhoneQuickAdd}
            onOpenTask={handleOpenTask}
          />
          <AddToTaskPickerHost userID={userID} />
          <TaskDialogHost
            userID={userID}
            taskRef={openTaskRef}
            view={taskListView}
            today={today}
            columns={columns}
            contextTasks={activeTasks}
            pendingToggle={toggleDone.isPending}
            paused={Boolean(snoozeDialog) || Boolean(tagDialog)}
            onNavigateTask={(nextRef) => setOpenTaskRef(nextRef)}
            onClose={handleCloseTaskDialog}
            onToggleDone={handleToggleDone}
            actionExtensions={actionExtensions}
          />
          {tagDialog && (
            <TaskTagActionDialog
              userID={userID}
              targets={tagDialog.targets}
              pending={bulkTasks.isPending}
              onApply={(addTags, removeTags) => handleApplyTags(tagDialog.targets, addTags, removeTags)}
              onClose={() => setTagDialog(null)}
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
              pending={snoozeTask.isPending}
              onSnooze={(dueDate, dueTime) => handleSnoozeTask(snoozeDialog.task, dueDate, dueTime)}
              onClose={() => setSnoozeDialog(null)}
            />
          )}
        </>
      )}
    </>
  );
}

export default WorkbenchDrawer;

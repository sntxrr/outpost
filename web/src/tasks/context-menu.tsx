import { Menu as BaseMenu } from '@base-ui/react/menu';
import { Check, ChevronLeft, ChevronRight } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { addDays } from '../calendar/dates';
import { ContextMenu, type ContextMenuSelection } from '../components/ui/context-menu';
import { MenuItem, MenuSeparator } from '../components/ui/menu';
import { useOverlayPortalTopLayer } from '../components/ui/overlay-top-layer';
import { showToast } from '../components/ui/toast';
import { useIsPhone } from '../lib/phone';
import type { Task, TaskActionExtensions, TaskColumn, TaskMenuItemSlot } from './api/types';
import { nextMondayISO } from './dialog/helpers';
import './tasks.css';

/**
 * Desktop cascade submenu wrapper that promotes its portal into the top layer
 * above an open parent `<Menu>` when rendered inside a modal `<dialog>`.
 */
export function DesktopSubmenu({
  trigger,
  label,
  popupClassName = 'menu-popup',
  popupTestID,
  portalContainer,
  children,
}: {
  trigger: ReactNode;
  label: string;
  popupClassName?: string;
  popupTestID?: string;
  portalContainer?: HTMLElement | null;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const { portalRef, portalContainer: resolvedContainer, inTopLayer } = useOverlayPortalTopLayer({
    open,
    resolveAnchor: () => portalContainer,
    anchorKey: portalContainer,
  });

  return (
    <BaseMenu.SubmenuRoot open={open} onOpenChange={setOpen}>
      {trigger}
      <BaseMenu.Portal ref={portalRef} container={resolvedContainer ?? portalContainer ?? undefined}>
        <BaseMenu.Positioner
          side="right"
          align="start"
          sideOffset={4}
          positionMethod={inTopLayer ? 'fixed' : undefined}
          className="menu-positioner"
        >
          <BaseMenu.Popup className={popupClassName} aria-label={label} data-testid={popupTestID}>
            {children}
          </BaseMenu.Popup>
        </BaseMenu.Positioner>
      </BaseMenu.Portal>
    </BaseMenu.SubmenuRoot>
  );
}

export const TASK_PRIORITY_OPTIONS: readonly { value: Task['priority']; label: string }[] = [
  { value: 'high', label: 'High' },
  { value: 'medium', label: 'Medium' },
  { value: 'low', label: 'Low' },
  { value: 'none', label: 'None' },
];

export function copyTaskText(text: string, successMessage: string): void {
  if (!navigator.clipboard?.writeText) {
    showToast({ message: 'Could not copy to clipboard', tone: 'error' });
    return;
  }
  void navigator.clipboard.writeText(text).then(
    () => showToast({ message: successMessage }),
    () => showToast({ message: 'Could not copy to clipboard', tone: 'error' }),
  );
}

export interface TaskActionMenuContentProps {
  /** Primary task (right-clicked Card/row or open dialog task). */
  task: Task;
  /** All tasks targeted by the menu (length 1 for single item, 2+ for multi-selection). */
  targets: readonly Task[];
  columns: readonly TaskColumn[];
  /** Local YYYY-MM-DD today date, used for Due date quick presets. */
  today?: string;
  /** True when rendered inside the Task dialog's `⋯` menu (omits "Open"). */
  inDialog?: boolean;
  /** Optional portal container (pass the `<dialog>` element so submenus render in its top layer). */
  portalContainer?: HTMLElement | null;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMoveToColumn: (targets: readonly Task[], column: TaskColumn) => void;
  onSetPriority: (targets: readonly Task[], priority: Task['priority']) => void;
  onSetDueDate?: (targets: readonly Task[], dueDate: string) => void;
  onMakeTask?: (task: Task) => void;
  onDelete?: (task: Task) => void;
  menuItems?: readonly TaskMenuItemSlot[];
  extensions?: TaskActionExtensions;
}

/**
 * Shared action menu body used by both the Board/List right-click `<ContextMenu>`
 * and the Task dialog's `⋯` `<Menu>` so both surfaces never diverge.
 */
export function TaskActionMenuContent({
  task,
  targets,
  columns,
  today,
  inDialog = false,
  portalContainer,
  onOpen,
  onToggleDone,
  onMoveToColumn,
  onSetPriority,
  onSetDueDate,
  onMakeTask,
  onDelete,
  menuItems,
  extensions,
}: TaskActionMenuContentProps) {
  const isPhone = useIsPhone();
  type PhoneSubmenuKind = 'move' | 'due' | 'priority';
  const [phoneSubmenu, setPhoneSubmenu] = useState<PhoneSubmenuKind | null>(null);
  const previousSubmenuRef = useRef<PhoneSubmenuKind | null>(null);
  const submenuBackRef = useRef<HTMLElement | null>(null);
  const submenuTriggerRefs = useRef<Record<PhoneSubmenuKind, HTMLElement | null>>({
    move: null,
    due: null,
    priority: null,
  });

  useEffect(() => {
    previousSubmenuRef.current = null;
    setPhoneSubmenu(null);
  }, [task.id, isPhone]);

  useEffect(() => {
    if (!isPhone) return;
    if (phoneSubmenu) {
      previousSubmenuRef.current = phoneSubmenu;
      submenuBackRef.current?.focus();
    } else if (previousSubmenuRef.current) {
      const returningFrom = previousSubmenuRef.current;
      previousSubmenuRef.current = null;
      submenuTriggerRefs.current[returningFrom]?.focus();
    }
  }, [isPhone, phoneSubmenu]);
  const effectiveTargets = targets.length > 0 ? targets : [task];
  const isMulti = effectiveTargets.length > 1;
  const overBulkLimit = effectiveTargets.length > 100;
  const done = Boolean(task.completed_at);
  const isArchived = !isMulti && Boolean(task.archived_at);
  const isTrashed = !isMulti && Boolean(task.deleted_at);
  const isActive = !isArchived && !isTrashed;
  const canMove = isActive && effectiveTargets.every((t) => !t.parent_id) && columns.length > 0;
  const hasWaitingOn = !isMulti && isActive && Boolean(extensions?.onWaitingOn);
  const hasSnooze = !isMulti && isActive && Boolean(extensions?.renderSnoozeSubmenu || extensions?.onSnooze);
  const hasAddTag = isActive && Boolean(extensions?.onAddTag);
  const hasMakeSubtaskOf = !isMulti && isActive && !task.parent_id && !task.has_recurrence && Boolean(extensions?.onMakeSubtaskOf);
  const hasArchive = isActive && Boolean(extensions?.onArchive);
  const hasUnarchive = isArchived && !isTrashed && Boolean(extensions?.onUnarchive);
  const canDelete = !isTrashed && (isMulti ? Boolean(extensions?.onDelete) : Boolean(extensions?.onDelete || onDelete));
  const portalTarget = portalContainer ?? undefined;

  if (isPhone && phoneSubmenu === 'move' && canMove) {
    return (
      <>
        <MenuItem
          ref={submenuBackRef}
          closeOnClick={false}
          className="menu-item tasks-submenu-back"
          onClick={() => setPhoneSubmenu(null)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
          <span>Move to</span>
        </MenuItem>
        <MenuSeparator className="menu-separator" />
        {columns.map((col) => {
          const isCurrent = !isMulti && col.id === task.column_id;
          return (
            <MenuItem
              key={col.id}
              className="menu-item"
              disabled={isCurrent}
              onClick={() => onMoveToColumn(effectiveTargets, col)}
            >
              <span className="menu-check" aria-hidden="true">
                {isCurrent && <Check size={13} />}
              </span>
              <span>{col.name}</span>
            </MenuItem>
          );
        })}
      </>
    );
  }

  if (isPhone && phoneSubmenu === 'due' && isActive && onSetDueDate && today) {
    return (
      <>
        <MenuItem
          ref={submenuBackRef}
          closeOnClick={false}
          className="menu-item tasks-submenu-back"
          onClick={() => setPhoneSubmenu(null)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
          <span>Due date</span>
        </MenuItem>
        <MenuSeparator className="menu-separator" />
        {[
          { label: 'Today', value: today },
          { label: 'Tomorrow', value: addDays(today, 1) },
          { label: 'Next week', value: nextMondayISO(today) },
        ].map((opt) => {
          const isCurrent = !isMulti && task.due_date === opt.value;
          return (
            <MenuItem
              key={opt.label}
              className="menu-item"
              onClick={() => onSetDueDate(effectiveTargets, opt.value)}
            >
              <span className="menu-check" aria-hidden="true">
                {isCurrent && <Check size={13} />}
              </span>
              <span>{opt.label}</span>
            </MenuItem>
          );
        })}
        {(isMulti || Boolean(task.due_date)) && (
          <>
            <MenuSeparator className="menu-separator" />
            <MenuItem
              className="menu-item"
              onClick={() => onSetDueDate(effectiveTargets, '')}
            >
              <span className="menu-check" aria-hidden="true" />
              <span>Clear due date</span>
            </MenuItem>
          </>
        )}
      </>
    );
  }

  if (isPhone && phoneSubmenu === 'priority' && isActive) {
    return (
      <>
        <MenuItem
          ref={submenuBackRef}
          closeOnClick={false}
          className="menu-item tasks-submenu-back"
          onClick={() => setPhoneSubmenu(null)}
        >
          <ChevronLeft size={16} aria-hidden="true" />
          <span>Priority</span>
        </MenuItem>
        <MenuSeparator className="menu-separator" />
        {TASK_PRIORITY_OPTIONS.map((opt) => {
          const isCurrent = !isMulti && task.priority === opt.value;
          return (
            <MenuItem
              key={opt.value}
              className="menu-item"
              onClick={() => onSetPriority(effectiveTargets, opt.value)}
            >
              <span className="menu-check" aria-hidden="true">
                {isCurrent && <Check size={13} />}
              </span>
              <span>{opt.label}</span>
            </MenuItem>
          );
        })}
      </>
    );
  }

  return (
    <>
      {isMulti && (
        <>
          <div className="tasks-menu-header" data-testid="tasks-context-menu-count">
            {effectiveTargets.length} selected
          </div>
          <MenuSeparator className="menu-separator" />
        </>
      )}

      {!inDialog && !isMulti && onOpen && (
        <MenuItem className="menu-item" onClick={() => onOpen(task)}>
          Open
        </MenuItem>
      )}

      {!isMulti && isActive && (
        <MenuItem className="menu-item" onClick={() => onToggleDone(task, !done)}>
          {done ? 'Mark not done' : 'Check off'}
        </MenuItem>
      )}

      {!isMulti && isActive && task.parent_id && onMakeTask && (
        <MenuItem className="menu-item" onClick={() => onMakeTask(task)}>
          Make task
        </MenuItem>
      )}

      {canMove && (
        isPhone ? (
          <MenuItem
            ref={(el) => {
              submenuTriggerRefs.current.move = el;
            }}
            closeOnClick={false}
            className="menu-item tasks-submenu-trigger"
            disabled={overBulkLimit}
            onClick={() => setPhoneSubmenu('move')}
          >
            <span>Move to</span>
            <ChevronRight size={14} aria-hidden="true" />
          </MenuItem>
        ) : (
          <DesktopSubmenu
            label="Move to stage"
            portalContainer={portalTarget}
            trigger={
              <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
                <span>Move to</span>
                <ChevronRight size={14} aria-hidden="true" />
              </BaseMenu.SubmenuTrigger>
            }
          >
            {columns.map((col) => {
              const isCurrent = !isMulti && col.id === task.column_id;
              return (
                <MenuItem
                  key={col.id}
                  className="menu-item"
                  disabled={isCurrent}
                  onClick={() => onMoveToColumn(effectiveTargets, col)}
                >
                  <span className="menu-check" aria-hidden="true">
                    {isCurrent && <Check size={13} />}
                  </span>
                  <span>{col.name}</span>
                </MenuItem>
              );
            })}
          </DesktopSubmenu>
        )
      )}

      {hasWaitingOn && (
        <MenuItem className="menu-item" onClick={() => extensions!.onWaitingOn!(task)}>
          Waiting on…
        </MenuItem>
      )}

      {hasSnooze && (
        isPhone && extensions?.onSnooze ? (
          <MenuItem
            className="menu-item"
            data-testid="tasks-snooze-action"
            onClick={() => extensions.onSnooze!(task)}
          >
            Snooze…
          </MenuItem>
        ) : extensions?.renderSnoozeSubmenu ? (
          extensions.renderSnoozeSubmenu({ task, portalContainer })
        ) : (
          <MenuItem className="menu-item" onClick={() => extensions!.onSnooze!(task)}>
            Snooze…
          </MenuItem>
        )
      )}

      {isActive && onSetDueDate && today && (
        isPhone ? (
          <MenuItem
            ref={(el) => {
              submenuTriggerRefs.current.due = el;
            }}
            closeOnClick={false}
            className="menu-item tasks-submenu-trigger"
            disabled={overBulkLimit}
            onClick={() => setPhoneSubmenu('due')}
          >
            <span>Due date</span>
            <ChevronRight size={14} aria-hidden="true" />
          </MenuItem>
        ) : (
          <DesktopSubmenu
            label="Set due date"
            portalContainer={portalTarget}
            trigger={
              <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
                <span>Due date</span>
                <ChevronRight size={14} aria-hidden="true" />
              </BaseMenu.SubmenuTrigger>
            }
          >
            {[
              { label: 'Today', value: today },
              { label: 'Tomorrow', value: addDays(today, 1) },
              { label: 'Next week', value: nextMondayISO(today) },
            ].map((opt) => {
              const isCurrent = !isMulti && task.due_date === opt.value;
              return (
                <MenuItem
                  key={opt.label}
                  className="menu-item"
                  onClick={() => onSetDueDate(effectiveTargets, opt.value)}
                >
                  <span className="menu-check" aria-hidden="true">
                    {isCurrent && <Check size={13} />}
                  </span>
                  <span>{opt.label}</span>
                </MenuItem>
              );
            })}
            {(isMulti || Boolean(task.due_date)) && (
              <>
                <MenuSeparator className="menu-separator" />
                <MenuItem
                  className="menu-item"
                  onClick={() => onSetDueDate(effectiveTargets, '')}
                >
                  <span className="menu-check" aria-hidden="true" />
                  <span>Clear due date</span>
                </MenuItem>
              </>
            )}
          </DesktopSubmenu>
        )
      )}

      {isActive && (
        isPhone ? (
          <MenuItem
            ref={(el) => {
              submenuTriggerRefs.current.priority = el;
            }}
            closeOnClick={false}
            className="menu-item tasks-submenu-trigger"
            disabled={overBulkLimit}
            onClick={() => setPhoneSubmenu('priority')}
          >
            <span>Priority</span>
            <ChevronRight size={14} aria-hidden="true" />
          </MenuItem>
        ) : (
          <DesktopSubmenu
            label="Set priority"
            portalContainer={portalTarget}
            trigger={
              <BaseMenu.SubmenuTrigger className="menu-item tasks-submenu-trigger" disabled={overBulkLimit}>
                <span>Priority</span>
                <ChevronRight size={14} aria-hidden="true" />
              </BaseMenu.SubmenuTrigger>
            }
          >
            {TASK_PRIORITY_OPTIONS.map((opt) => {
              const isCurrent = !isMulti && task.priority === opt.value;
              return (
                <MenuItem
                  key={opt.value}
                  className="menu-item"
                  onClick={() => onSetPriority(effectiveTargets, opt.value)}
                >
                  <span className="menu-check" aria-hidden="true">
                    {isCurrent && <Check size={13} />}
                  </span>
                  <span>{opt.label}</span>
                </MenuItem>
              );
            })}
          </DesktopSubmenu>
        )
      )}

      {hasAddTag && (
        <MenuItem className="menu-item" disabled={overBulkLimit} onClick={() => extensions!.onAddTag!(effectiveTargets)}>
          Add tag…
        </MenuItem>
      )}

      {hasMakeSubtaskOf && (
        <MenuItem className="menu-item" onClick={() => extensions!.onMakeSubtaskOf!(task)}>
          Make subtask of…
        </MenuItem>
      )}

      {!isMulti && (
        <>
          <MenuSeparator className="menu-separator" />
          <MenuItem
            className="menu-item"
            onClick={() => copyTaskText(`${window.location.origin}/tasks/${task.ref}`, `Copied link to ${task.ref}`)}
          >
            Copy link
          </MenuItem>
          <MenuItem
            className="menu-item"
            onClick={() => copyTaskText(task.ref, `Copied ${task.ref}`)}
          >
            Copy {task.ref}
          </MenuItem>
        </>
      )}

      {!isMulti && menuItems && menuItems.length > 0 && (
        <>
          <MenuSeparator className="menu-separator" />
          {menuItems.map((item) => (
            <MenuItem
              key={item.id}
              className="menu-item"
              data-tone={item.danger ? 'danger' : undefined}
              onClick={() => item.onSelect(task)}
            >
              {item.label}
            </MenuItem>
          ))}
        </>
      )}

      {(hasArchive || hasUnarchive || canDelete) && <MenuSeparator className="menu-separator" />}

      {hasArchive && (
        <MenuItem
          className="menu-item"
          disabled={overBulkLimit}
          onClick={() => extensions!.onArchive!(effectiveTargets)}
        >
          Archive
        </MenuItem>
      )}

      {hasUnarchive && (
        <MenuItem
          className="menu-item"
          onClick={() => extensions!.onUnarchive!(task)}
        >
          Unarchive
        </MenuItem>
      )}

      {canDelete && (
        <MenuItem
          className="menu-item"
          data-tone="danger"
          disabled={overBulkLimit}
          onClick={() => {
            if (extensions?.onDelete) {
              extensions.onDelete(effectiveTargets);
            } else {
              onDelete?.(task);
            }
          }}
        >
          Move to Trash
        </MenuItem>
      )}
    </>
  );
}

export interface TasksContextMenuProps {
  tasks: readonly Task[];
  columns: readonly TaskColumn[];
  today: string;
  selectedTasks: readonly Task[];
  selection: ContextMenuSelection;
  disabled?: boolean;
  onOpen: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onMoveToColumn: (targets: readonly Task[], column: TaskColumn) => void;
  onSetPriority: (targets: readonly Task[], priority: Task['priority']) => void;
  onSetDueDate: (targets: readonly Task[], dueDate: string) => void;
  onMakeTask: (task: Task) => void;
  onDelete: (task: Task) => void;
  menuItems?: readonly TaskMenuItemSlot[];
  extensions?: TaskActionExtensions;
  onOpenChange?: (open: boolean) => void;
  children: ReactNode;
}

/**
 * Selection-aware right-click context menu for Tasks Board Cards, Subtasks,
 * and List/Today rows, built on Outpost's shared `<ContextMenu>` wrapper.
 */
export function TasksContextMenu({
  tasks,
  columns,
  today,
  selectedTasks,
  selection,
  disabled = false,
  onOpen,
  onToggleDone,
  onMoveToColumn,
  onSetPriority,
  onSetDueDate,
  onMakeTask,
  onDelete,
  menuItems,
  extensions,
  onOpenChange,
  children,
}: TasksContextMenuProps) {
  const findTaskByID = (id: string): Task | undefined => {
    for (const t of tasks) {
      if (t.id === id) return t;
      for (const sub of t.subtasks ?? []) {
        if (sub.id === id) return sub;
      }
    }
    return undefined;
  };

  // Subtasks are not in top-level selection items, so right-clicking an inline
  // Subtask keeps its parent Card selected instead of stranding selection on an
  // untracked ID.
  const menuSelection: ContextMenuSelection = {
    selectedIds: selection.selectedIds,
    setSingle: (id) => {
      const target = findTaskByID(id);
      selection.setSingle(target?.parent_id ?? id);
    },
  };

  return (
    <ContextMenu<Task>
      disabled={disabled}
      selection={menuSelection}
      markTarget
      popupClassName="tasks-context-menu"
      label={(state) =>
        state
          ? state.count > 1
            ? `Actions for ${state.count} selected tasks`
            : `Actions for ${state.target.ref}`
          : 'Task actions'
      }
      resolveTarget={(event) => {
        const node = event.target;
        const el = node instanceof HTMLElement ? node : node instanceof Node ? node.parentElement : null;
        if (!el) return null;
        // Prefer an inline Subtask row if right-clicked directly so "Make task" works from the Board.
        const subEl = el.closest<HTMLElement>('[data-subtask-id]');
        if (subEl?.dataset.subtaskId) {
          const subTask = findTaskByID(subEl.dataset.subtaskId);
          if (subTask) return { id: subTask.id, element: subEl, target: subTask };
        }
        const taskEl = el.closest<HTMLElement>('[data-task-id]');
        if (!taskEl?.dataset.taskId) return null;
        const task = findTaskByID(taskEl.dataset.taskId);
        if (!task) return null;
        return { id: task.id, element: taskEl, target: task };
      }}
      onOpenChange={(open) => onOpenChange?.(open)}
      renderMenu={(state) => {
        const targets =
          state.count > 1 && selection.selectedIds.has(state.id)
            ? selectedTasks
            : [state.target];
        return (
          <TaskActionMenuContent
            task={state.target}
            targets={targets}
            columns={columns}
            today={today}
            onOpen={onOpen}
            onToggleDone={onToggleDone}
            onMoveToColumn={onMoveToColumn}
            onSetPriority={onSetPriority}
            onSetDueDate={onSetDueDate}
            onMakeTask={onMakeTask}
            onDelete={onDelete}
            menuItems={menuItems}
            extensions={extensions}
          />
        );
      }}
    >
      {children}
    </ContextMenu>
  );
}

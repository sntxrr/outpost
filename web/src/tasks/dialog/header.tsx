import { ArrowLeft, ChevronDown, ChevronRight, ChevronUp, MoreHorizontal, X } from 'lucide-react';
import { useLayoutEffect, useRef, type MutableRefObject } from 'react';
import { Menu, MenuTrigger } from '../../components/ui/menu';
import { PHONE_OVERLAY_CLASSES } from '../../lib/overlay-history';
import { useIsPhone } from '../../lib/phone';
import type { Task, TaskActionExtensions, TaskColumn, TaskDialogSlots } from '../api/types';
import { TaskActionMenuContent } from '../context-menu';
import { eventDeletedBannerText } from '../follow';
import '../tasks.css';
import './dialog.css';

export function TaskDialogHeader({
  task,
  parentTask,
  column,
  title,
  columns,
  prev,
  next,
  menuOpen,
  setMenuOpen,
  dialogEl,
  stepFocusRef,
  slots,
  dialogActionExtensions,
  onSettleTitleAndFlush,
  onNavigateTask,
  onBack,
  onClose,
  onToggleCurrentDone,
  onColumnChange,
  onSetPriority,
  onMakeTask,
  onDelete,
}: {
  task: Task;
  parentTask: Task | null;
  column: TaskColumn | undefined;
  title: string;
  columns: readonly TaskColumn[];
  prev: Task | undefined;
  next: Task | undefined;
  menuOpen: boolean;
  setMenuOpen: (open: boolean) => void;
  dialogEl: HTMLDialogElement | null;
  stepFocusRef: MutableRefObject<'prev' | 'next' | null>;
  slots?: TaskDialogSlots;
  dialogActionExtensions: TaskActionExtensions;
  onSettleTitleAndFlush: () => void;
  onNavigateTask: (nextRef: string) => void;
  onBack: () => void;
  onClose: () => void;
  onToggleCurrentDone: (task: Task, nextDone: boolean) => void;
  onColumnChange: (nextColumnID: string) => void;
  onSetPriority: (priority: Task['priority']) => void;
  onMakeTask: () => void;
  onDelete: () => void;
}) {
  const isPhone = useIsPhone();
  const prevBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);

  // Preserve keyboard focus on the header Previous/Next button across steps.
  useLayoutEffect(() => {
    const dir = stepFocusRef.current;
    if (!dir) return;
    stepFocusRef.current = null;
    const primary = dir === 'prev' ? prevBtnRef.current : nextBtnRef.current;
    const fallback = dir === 'prev' ? nextBtnRef.current : prevBtnRef.current;
    if (primary && !primary.disabled) {
      primary.focus();
    } else if (fallback && !fallback.disabled) {
      fallback.focus();
    }
  }, [stepFocusRef]);

  const actionsMenu = (
    <Menu
      open={menuOpen}
      onOpenChange={(open) => {
        if (open) onSettleTitleAndFlush();
        setMenuOpen(open);
      }}
      side="bottom"
      align="end"
      sideOffset={4}
      label={`Actions for ${task.ref}`}
      popupProps={{ 'data-testid': 'task-dialog-actions-menu' }}
      trigger={
        <MenuTrigger
          className="icon-button"
          aria-label="Task actions"
          data-testid="task-dialog-menu"
        >
          <MoreHorizontal size={16} aria-hidden="true" />
        </MenuTrigger>
      }
    >
      {menuOpen && (
        <TaskActionMenuContent
          task={task}
          targets={[task]}
          columns={columns}
          inDialog
          portalContainer={dialogEl}
          onToggleDone={onToggleCurrentDone}
          onMoveToColumn={(_targets, col) => onColumnChange(col.id)}
          onSetPriority={(_targets, priority) => onSetPriority(priority)}
          onMakeTask={onMakeTask}
          onDelete={onDelete}
          menuItems={slots?.menuItems}
          extensions={dialogActionExtensions}
        />
      )}
    </Menu>
  );

  if (isPhone) {
    return (
      <>
        <header className={`task-dialog-header ${PHONE_OVERLAY_CLASSES.pageBar}`}>
          <button
            type="button"
            className="icon-button phone-page-back"
            aria-label="Back"
            data-testid="task-dialog-close"
            onClick={onBack}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <div className="task-dialog-phone-heading" data-testid="task-dialog-crumbs">
            <h2 className="task-dialog-phone-title">{title.trim() || task.title || task.ref}</h2>
            <span className="task-dialog-phone-sub">
              <span className="task-dialog-column">{column?.name ?? 'Inbox'}</span>
              <span aria-hidden="true"> · </span>
              <span className="task-dialog-crumb-current" data-testid="task-dialog-ref">
                {task.ref}
              </span>
            </span>
          </div>
          <div className="task-dialog-phone-actions">
            {actionsMenu}
            <button
              type="button"
              className="primary-button task-dialog-phone-primary"
              data-testid="task-dialog-primary-action"
              onClick={onClose}
            >
              Done
            </button>
          </div>
        </header>
        {task.parent_id && (
          <div className="task-dialog-phone-parent-bar">
            <button
              type="button"
              className="task-dialog-crumb-parent"
              data-testid="task-dialog-parent-crumb"
              onClick={() => {
                onSettleTitleAndFlush();
                onNavigateTask(parentTask?.ref ?? task.parent_id!);
              }}
            >
              ↑ {parentTask ? `${parentTask.ref} ${parentTask.title}` : task.parent_title ?? 'Parent task'}
            </button>
          </div>
        )}
      </>
    );
  }

  return (
    <header className="task-dialog-header">
      <nav className="task-dialog-crumbs" aria-label="Breadcrumb" data-testid="task-dialog-crumbs">
        <span className="task-dialog-column">{column?.name ?? 'Inbox'}</span>
        <ChevronRight size={12} aria-hidden="true" />
        {task.parent_id && (
          <>
            <button
              type="button"
              className="task-dialog-crumb-parent"
              data-testid="task-dialog-parent-crumb"
              onClick={() => {
                onSettleTitleAndFlush();
                onNavigateTask(parentTask?.ref ?? task.parent_id!);
              }}
            >
              {parentTask ? `${parentTask.ref} ${parentTask.title}` : task.parent_title ?? 'Parent task'}
            </button>
            <ChevronRight size={12} aria-hidden="true" />
          </>
        )}
        <span className="task-dialog-crumb-current" data-testid="task-dialog-ref">
          {task.parent_id ? `${task.ref} ${title || task.title}` : task.ref}
        </span>
      </nav>

      <div className="task-dialog-nav">
        <button
          ref={prevBtnRef}
          type="button"
          className="icon-button"
          aria-label="Previous task (k)"
          data-testid="task-dialog-prev"
          disabled={!prev}
          onClick={() => {
            if (!prev) return;
            stepFocusRef.current = 'prev';
            onSettleTitleAndFlush();
            onNavigateTask(prev.ref);
          }}
        >
          <ChevronUp size={16} aria-hidden="true" />
        </button>
        <button
          ref={nextBtnRef}
          type="button"
          className="icon-button"
          aria-label="Next task (j)"
          data-testid="task-dialog-next"
          disabled={!next}
          onClick={() => {
            if (!next) return;
            stepFocusRef.current = 'next';
            onSettleTitleAndFlush();
            onNavigateTask(next.ref);
          }}
        >
          <ChevronDown size={16} aria-hidden="true" />
        </button>
        {actionsMenu}
        <button
          type="button"
          className="icon-button"
          aria-label="Close"
          data-testid="task-dialog-close"
          onClick={onClose}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
    </header>
  );
}

export function TaskDialogBanners({
  task,
  conflict,
  reloading,
  keepingAfterEventDeleted,
  deletingTask,
  hasUnarchiveAction,
  onUnarchive,
  onKeepAfterEventDeleted,
  onDelete,
  onReloadLatest,
}: {
  task: Task;
  conflict: boolean;
  reloading: boolean;
  keepingAfterEventDeleted: boolean;
  deletingTask: boolean;
  hasUnarchiveAction: boolean;
  onUnarchive: () => void;
  onKeepAfterEventDeleted: () => void;
  onDelete: () => void;
  onReloadLatest: () => void;
}) {
  return (
    <>
      {task.archived_at && !task.deleted_at && (
        <div className="task-dialog-banner" data-testid="task-dialog-archived-banner">
          <span>This task is archived.</span>
          {hasUnarchiveAction && (
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-testid="task-dialog-unarchive"
              onClick={onUnarchive}
            >
              Unarchive
            </button>
          )}
        </div>
      )}

      {task.follow_event_deleted && !task.deleted_at && !task.archived_at && (
        <div
          className="task-dialog-event-deleted"
          role="status"
          data-testid="task-dialog-event-deleted-banner"
        >
          <span>{eventDeletedBannerText(task)}</span>
          <div className="task-dialog-event-deleted-actions">
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-testid="task-dialog-event-deleted-keep"
              disabled={keepingAfterEventDeleted || conflict}
              onClick={onKeepAfterEventDeleted}
            >
              Keep
            </button>
            <button
              type="button"
              className="secondary-button tasks-row-action"
              data-tone="danger"
              data-testid="task-dialog-event-deleted-delete"
              disabled={deletingTask || conflict}
              onClick={onDelete}
            >
              Move to Trash
            </button>
          </div>
        </div>
      )}

      {conflict && (
        <div className="task-dialog-conflict" role="alert" data-testid="task-dialog-conflict">
          <span>This task changed elsewhere. Reload the latest version before editing.</span>
          <button
            type="button"
            className="secondary-button"
            data-testid="task-dialog-reload"
            disabled={reloading}
            onClick={onReloadLatest}
          >
            {reloading ? 'Reloading…' : 'Reload latest'}
          </button>
        </div>
      )}
    </>
  );
}

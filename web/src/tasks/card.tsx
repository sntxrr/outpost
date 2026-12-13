import { draggable } from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { AlignLeft, Link2, Repeat } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import type { TimeFormat } from '../calendar/dates';
import type { SelectionItemProps } from '../components/selection';
import { formatDueDate, isTaskEffectivelyDone } from './api/format';
import type { Task, TaskCardSlots, TaskWaitingOn } from './api/types';
import { DueChip, TaskCheck } from './card-primitives';
import type { TaskCardDragData, TaskSubtaskDragData } from './drag';
import { eventDeletedBannerText } from './follow';
import { isTaskBlocked, WaitingLine } from './waiting-picker';
import './board.css';
import './tasks.css';

export { DueChip, TaskCheck };

const MAX_INLINE_OPEN_SUBTASKS = 5;

export function EventDeletedBanner({
  task,
  variant = 'card',
  pending = false,
  onKeep,
  onDelete,
}: {
  task: Task;
  variant?: 'card' | 'row';
  pending?: boolean;
  onKeep?: (task: Task) => void;
  onDelete?: (task: Task) => void;
}) {
  if (!task.follow_event_deleted || task.deleted_at || task.archived_at) return null;
  const text = eventDeletedBannerText(task);

  return (
    <div
      className={variant === 'row' ? 'task-row-event-deleted' : 'task-card-event-deleted'}
      role="status"
      data-selection-ignore=""
      data-testid={`task-event-deleted-banner-${task.ref}`}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
    >
      <span className="task-card-event-deleted-text">{text}</span>
      <span className="task-card-event-deleted-actions">
        {onKeep && (
          <button
            type="button"
            className="task-card-event-deleted-btn"
            data-testid={`task-event-deleted-keep-${task.ref}`}
            disabled={pending}
            onClick={() => onKeep(task)}
          >
            Keep
          </button>
        )}
        {onDelete && (
          <button
            type="button"
            className="task-card-event-deleted-btn"
            data-tone="danger"
            data-testid={`task-event-deleted-delete-${task.ref}`}
            disabled={pending}
            onClick={() => onDelete(task)}
          >
            Delete
          </button>
        )}
      </span>
    </div>
  );
}

export function Card({
  task,
  today,
  timeFormat = '12h',
  selected,
  tabbable,
  pending,
  draggableEnabled = false,
  showNestSlot = false,
  armed = false,
  dragging = false,
  dropLine = null,
  draggingSubtaskID = null,
  selectionProps,
  onSelect,
  onOpen,
  onToggleDone,
  onDismissDeletedBlocker,
  onKeepAfterEventDeleted,
  onDeleteTask,
  slots,
}: {
  task: Task;
  today: string;
  timeFormat?: TimeFormat;
  selected: boolean;
  tabbable: boolean;
  pending?: boolean;
  draggableEnabled?: boolean;
  showNestSlot?: boolean;
  armed?: boolean;
  dragging?: boolean;
  dropLine?: 'before' | 'after' | null;
  draggingSubtaskID?: string | null;
  selectionProps?: SelectionItemProps;
  onSelect?: (id: string) => void;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
  onDismissDeletedBlocker?: (task: Task, blocker: TaskWaitingOn) => void;
  onKeepAfterEventDeleted?: (task: Task) => void;
  onDeleteTask?: (task: Task) => void;
  slots?: TaskCardSlots;
}) {
  const cardRef = useRef<HTMLElement | null>(null);
  const done = isTaskEffectivelyDone(task, today);
  const blocked = isTaskBlocked(task);
  const [expanded, setExpanded] = useState(false);
  const [showDone, setShowDone] = useState(false);

  useEffect(() => {
    const el = cardRef.current;
    if (!el || !draggableEnabled) return;
    return draggable({
      element: el,
      getInitialData: (): TaskCardDragData => ({
        kind: 'task-card',
        taskID: task.id,
        taskRef: task.ref,
        title: task.title,
        columnID: task.column_id,
        hasRecurrence: Boolean(task.has_recurrence),
        surface: 'board',
      }),
    });
  }, [draggableEnabled, task.column_id, task.has_recurrence, task.id, task.ref, task.title]);

  const subtasks = (task.subtasks ?? []).filter((s) => !s.deleted_at && !s.archived_at);
  const openSubs = subtasks.filter((s) => !s.completed_at);
  const doneSubs = subtasks.filter((s) => Boolean(s.completed_at));
  const visibleOpen = expanded ? openSubs : openSubs.slice(0, MAX_INLINE_OPEN_SUBTASKS);

  const slotCtx = { task, today };
  const hasMetaChips = slots?.metaChips?.(slotCtx);
  const tagsSlot = slots?.tags?.(slotCtx);
  const customSubtasksSlot = slots?.subtasks?.(slotCtx);
  const footerSlot = slots?.footer?.(slotCtx);

  return (
    <div className="task-card-wrap" data-drop-line={dropLine ?? undefined}>
      <article
        ref={cardRef}
        className="task-card"
        data-task-id={task.id}
        data-task-ref={task.ref}
        data-testid={`task-card-${task.ref}`}
        data-blocked={blocked || undefined}
        data-done={done || undefined}
        data-selected={selected ? 'true' : undefined}
        data-armed={armed ? 'true' : undefined}
        data-dragging={dragging ? 'true' : undefined}
        tabIndex={tabbable ? 0 : -1}
        {...(selectionProps ?? {
          onClick: () => onSelect?.(task.id),
          onDoubleClick: () => onOpen?.(task),
        })}
        aria-label={`${task.ref} ${task.title}`}
      >
        <div className="task-card-title-row">
          <TaskCheck task={task} today={today} disabled={pending} onToggle={onToggleDone} />
          <h3 className="task-card-title">{task.title}</h3>
          {slots?.menu?.(slotCtx)}
        </div>
        <div className="task-card-meta">
          <DueChip task={task} today={today} timeFormat={timeFormat} />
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
          {task.description && <AlignLeft size={12} aria-label="Has a description" />}
          {(task.links?.length ?? 0) > 0 && (
            <span
              className="task-links-indicator"
              data-testid={`task-links-indicator-${task.ref}`}
              aria-label={task.links!.length === 1 ? '1 link' : `${task.links!.length} links`}
              title={task.links!.map((l) => l.title).filter(Boolean).join(', ') || undefined}
            >
              <Link2 size={12} aria-hidden="true" />
              {task.links!.length > 1 && <span>{task.links!.length}</span>}
            </span>
          )}
          {hasMetaChips}
          {task.return_date && done && (
            <span className="task-back" data-testid={`task-back-${task.ref}`}>
              Back {formatDueDate(task.return_date, today)}
            </span>
          )}
          <span className="task-number">{task.ref}</span>
        </div>
        {tagsSlot ??
          ((task.tags?.length ?? 0) > 0 && (
            <div className="task-tags" data-testid={`task-tags-${task.ref}`}>
              {task.tags!.slice(0, 2).map((tag) => (
                <span key={tag} className="tag-pill task-tag" data-size="compact">
                  #{tag}
                </span>
              ))}
              {task.tags!.length > 2 && (
                <span className="tag-pill task-tag-more" data-size="compact">+{task.tags!.length - 2}</span>
              )}
            </div>
          ))}
        {customSubtasksSlot ??
          (subtasks.length > 0 && (
            <ul
              className="task-subtasks"
              data-selection-ignore=""
              data-testid={`task-subtasks-${task.ref}`}
              onClick={(event) => event.stopPropagation()}
              onDoubleClick={(event) => event.stopPropagation()}
            >
              {visibleOpen.map((subtask) => (
                <SubtaskLine
                  key={subtask.id}
                  task={subtask}
                  parentID={task.id}
                  today={today}
                  timeFormat={timeFormat}
                  pending={pending}
                  draggableEnabled={draggableEnabled}
                  dragging={draggingSubtaskID === subtask.id}
                  onOpen={onOpen}
                  onToggleDone={onToggleDone}
                />
              ))}
              {!expanded && openSubs.length > MAX_INLINE_OPEN_SUBTASKS && (
                <li>
                  <button
                    type="button"
                    className="task-more"
                    data-testid={`task-subtasks-more-${task.ref}`}
                    onClick={() => setExpanded(true)}
                  >
                    +{openSubs.length - MAX_INLINE_OPEN_SUBTASKS} more
                  </button>
                </li>
              )}
              {showDone &&
                doneSubs.map((subtask) => (
                  <SubtaskLine
                    key={subtask.id}
                    task={subtask}
                    parentID={task.id}
                    today={today}
                    timeFormat={timeFormat}
                    pending={pending}
                    draggableEnabled={draggableEnabled}
                    dragging={draggingSubtaskID === subtask.id}
                    onOpen={onOpen}
                    onToggleDone={onToggleDone}
                  />
                ))}
              {doneSubs.length > 0 && (
                <li>
                  <button
                    type="button"
                    className="task-more"
                    data-testid={`task-subtasks-done-${task.ref}`}
                    aria-expanded={showDone}
                    onClick={() => setShowDone((open) => !open)}
                  >
                    {doneSubs.length}/{subtasks.length} done
                  </button>
                </li>
              )}
            </ul>
          ))}
        {showNestSlot && (
          <div className="task-slot" aria-hidden={!armed} data-testid={`task-nest-slot-${task.ref}`}>
            <div className="task-slot-inner">Drop to make a subtask</div>
          </div>
        )}
        {blocked && (
          <WaitingLine
            task={task}
            variant="card"
            pendingDismiss={pending}
            onDismissDeletedBlocker={onDismissDeletedBlocker}
          />
        )}
        {task.follow_event_deleted && (
          <EventDeletedBanner
            task={task}
            variant="card"
            pending={pending}
            onKeep={onKeepAfterEventDeleted}
            onDelete={onDeleteTask}
          />
        )}
        {footerSlot}
      </article>
    </div>
  );
}

function SubtaskLine({
  task,
  parentID,
  today,
  timeFormat,
  pending,
  draggableEnabled,
  dragging,
  onOpen,
  onToggleDone,
}: {
  task: Task;
  parentID: string;
  today: string;
  timeFormat: TimeFormat;
  pending?: boolean;
  draggableEnabled: boolean;
  dragging: boolean;
  onOpen?: (task: Task) => void;
  onToggleDone: (task: Task, nextDone: boolean) => void;
}) {
  const rowRef = useRef<HTMLLIElement | null>(null);
  const done = Boolean(task.completed_at);

  useEffect(() => {
    const el = rowRef.current;
    if (!el || !draggableEnabled) return;
    return draggable({
      element: el,
      getInitialData: (): TaskSubtaskDragData => ({
        kind: 'task-subtask',
        taskID: task.id,
        taskRef: task.ref,
        title: task.title,
        parentID: task.parent_id ?? parentID,
        columnID: task.column_id,
      }),
    });
  }, [draggableEnabled, parentID, task.column_id, task.id, task.parent_id, task.ref, task.title]);

  return (
    <li
      ref={rowRef}
      className="task-subtask"
      data-subtask-id={task.id}
      data-subtask-ref={task.ref}
      data-testid={`task-subtask-${task.ref}`}
      data-done={done || undefined}
      data-dragging={dragging ? 'true' : undefined}
    >
      <TaskCheck task={task} size="sm" disabled={pending} onToggle={onToggleDone} />
      <span className="task-subtask-title" onDoubleClick={() => onOpen?.(task)}>
        {task.title}
      </span>
      {task.due_date && <DueChip task={task} today={today} timeFormat={timeFormat} />}
    </li>
  );
}

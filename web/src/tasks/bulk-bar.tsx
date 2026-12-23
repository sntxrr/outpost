import { Archive, ArrowRightLeft, Calendar, Flag, Tag, Trash2 } from 'lucide-react';
import { useId, useRef, useSyncExternalStore } from 'react';
import { DatePickerPanel } from '../components/ui/date-picker';
import { Menu, MenuItem, MenuTrigger } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { getDateTimePreferences, subscribeDateTimePreferences } from '../lib/date-time';
import { PillarSelectionBar } from '../shell/pillar-frame';
import type { Task, TaskActionExtensions, TaskColumn } from './api/types';
import { TASK_PRIORITY_OPTIONS } from './context-menu';
import './tasks.css';

/** Returns the common due date if every selected task shares the same due date, else `''`. */
export function resolveBulkSharedDueDate(selectedTasks: readonly Task[]): string {
  if (selectedTasks.length === 0) return '';
  const first = selectedTasks[0]?.due_date;
  if (!first) return '';
  return selectedTasks.every((task) => task.due_date === first) ? first : '';
}

export function TasksBulkBar({
  columns,
  today,
  selectedTasks,
  busy,
  onMove,
  onSetPriority,
  onSetDueDate,
  onClear,
  actionExtensions,
}: {
  columns: readonly TaskColumn[];
  today: string;
  selectedTasks: readonly Task[];
  busy: boolean;
  onMove: (column: TaskColumn) => void;
  onSetPriority: (priority: Task['priority']) => void;
  onSetDueDate: (dueDate: string) => void;
  onClear: () => void;
  actionExtensions?: TaskActionExtensions;
}) {
  const dateTimePrefs = useSyncExternalStore(
    subscribeDateTimePreferences,
    getDateTimePreferences,
    getDateTimePreferences,
  );
  const duePickerID = useId();
  const activeDayRef = useRef<HTMLButtonElement>(null);
  const sharedDueDate = resolveBulkSharedDueDate(selectedTasks);
  const count = selectedTasks.length;
  const overLimit = count > 100;
  const disabled = busy || overLimit || count === 0;
  const canMove = !disabled && selectedTasks.every((t) => !t.parent_id) && columns.length > 0;

  return (
    <PillarSelectionBar count={count} onClear={onClear} testID="tasks-bulk-bar">
      <div className="tasks-bulk-actions" role="toolbar" aria-label="Bulk task actions">
        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Move selected tasks to stage"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={!canMove}
              data-testid="tasks-bulk-move"
            >
              <ArrowRightLeft size={14} aria-hidden="true" />
              <span>Move</span>
            </MenuTrigger>
          }
        >
          {columns.map((col) => (
            <MenuItem
              key={col.id}
              className="menu-item"
              onClick={() => onMove(col)}
            >
              {col.name}
            </MenuItem>
          ))}
        </Menu>

        {actionExtensions?.onAddTag && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-tag"
            onClick={() => actionExtensions.onAddTag?.(selectedTasks)}
          >
            <Tag size={14} aria-hidden="true" />
            <span>Tag</span>
          </button>
        )}

        <Menu
          side="bottom"
          align="start"
          sideOffset={4}
          label="Set priority for selected tasks"
          trigger={
            <MenuTrigger
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-priority"
            >
              <Flag size={14} aria-hidden="true" />
              <span>Priority</span>
            </MenuTrigger>
          }
        >
          {TASK_PRIORITY_OPTIONS.map((opt) => (
            <MenuItem
              key={opt.value}
              className="menu-item"
              onClick={() => onSetPriority(opt.value)}
            >
              {opt.label}
            </MenuItem>
          ))}
        </Menu>

        <Popover
          label="Set due date for selected tasks"
          testID="tasks-bulk-due-popover"
          className="date-picker-popover"
          initialFocus={activeDayRef}
          popupProps={{
            'data-date-picker-popover': 'true',
            'data-date-picker-id': duePickerID,
          }}
          trigger={
            <button
              type="button"
              className="secondary-button tasks-bulk-btn"
              disabled={disabled}
              data-testid="tasks-bulk-due"
              data-date-picker-id={duePickerID}
            >
              <Calendar size={14} aria-hidden="true" />
              <span>Due date</span>
            </button>
          }
        >
          {(close) => (
            <div className="tasks-due-popover-body">
              <DatePickerPanel
                value={sharedDueDate}
                today={today}
                weekStart={dateTimePrefs.weekStart}
                dateFormat={dateTimePrefs.dateFormat}
                presets
                tabbableRef={activeDayRef}
                onSelect={(date) => {
                  onSetDueDate(date);
                  close();
                }}
              />
              <button
                type="button"
                className="menu-item date-picker-popover-clear"
                data-testid="tasks-bulk-due-clear"
                onClick={() => {
                  onSetDueDate('');
                  close();
                }}
              >
                Clear due date
              </button>
            </div>
          )}
        </Popover>

        {actionExtensions?.renderBulkBarExtra?.({
          selectedTasks,
          busy,
          clearSelection: onClear,
        })}

        {actionExtensions?.onArchive && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            disabled={disabled}
            data-testid="tasks-bulk-archive"
            onClick={() => void actionExtensions.onArchive?.(selectedTasks)}
          >
            <Archive size={14} aria-hidden="true" />
            <span>Archive</span>
          </button>
        )}

        {actionExtensions?.onDelete && (
          <button
            type="button"
            className="secondary-button tasks-bulk-btn"
            data-tone="danger"
            disabled={disabled}
            data-testid="tasks-bulk-delete"
            onClick={() => void actionExtensions.onDelete?.(selectedTasks)}
          >
            <Trash2 size={14} aria-hidden="true" />
            <span>Move to Trash</span>
          </button>
        )}

        {overLimit && (
          <span className="tasks-bulk-limit" role="status">
            Select up to 100 tasks
          </span>
        )}
      </div>
    </PillarSelectionBar>
  );
}

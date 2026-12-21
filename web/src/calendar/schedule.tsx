import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { Repeat } from 'lucide-react';
import { useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode, type RefObject } from 'react';
import { ContextMenu, ContextMenuActionList, resolveContextMenuEntries } from '../components/ui/context-menu';
import { MenuItem, MenuLinkItem, MenuSeparator } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { AddToTasksMenu, useAddToTasksController, type AddToTasksQuickAddExtra } from '../tasks/add-to-tasks';
import { buildBirthdayFollowQuickAddExtra, buildEventFollowQuickAddExtra } from '../tasks/follow';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { openTaskDialog } from '../workbench/workbench-store';
import { calendarColor } from './color';
import {
  addDays, compactTimeRange, eventCardTime, eventRange, eventDayLabel, eventTimeLabel, formatDate, formatMinutes,
  isScheduledEvent, isScheduledTask, wallMinutes,
  type CalendarEvent, type CalendarResource, type CalendarTask, type ScheduledEvent, type ScheduleItem, type TimeFormat,
} from './dates';
import { layoutDayStrips, layoutMonthWeeks, layoutTimedEvents, scheduleItemKey } from './span-layout';
import { calendarEventContextActions, calendarSlotContextActions, getCalendarEventActionRules } from './event-actions';
import { getCalendarEvent } from './event-mutation';
import type { GridCreateTime, GridTimeChange } from './event-timing';
import { formatNextDayMidnight, wallTime } from './quick-time';
import { timeSlotAtPointer, useMonthTaskDrag, useTimeGridDrag } from './time-grid-drag';
import { viewerWall } from './time-zones';

/** A new event on the grid: minutes after midnight on its day, and its calendar's colour. */
export type GridDraft = { day: string; start: number; end: number; allDay: boolean; summary: string; color?: string };

export type ScheduleEventActionOptions = {
  edit?: boolean;
  duplicate?: boolean;
  remove?: boolean;
  anchor?: HTMLElement | null;
};

type ScheduleProps = {
  userID?: string;
  /** Optional extension hook for #602's birthday-following "Shows" chip & follow payload. */
  birthdayAddToTasksExtra?: (contactID: string, day: string) => AddToTasksQuickAddExtra | undefined;
  days: string[];
  events: ScheduleItem[];
  today: string;
  format: TimeFormat;
  busy: boolean;
  /** Opens an event; options jump straight to edit, duplicate, or delete. */
  onEvent: (event: CalendarEvent, options?: ScheduleEventActionOptions) => void;
  /** Opens a task in the Task dialog over the Calendar. */
  onTask?: (task: CalendarTask) => void;
  /** Checks off or unchecks a task in place on the Calendar. */
  onToggleTask?: (task: CalendarTask, nextDone: boolean) => void;
  /** Snoozes a task to a new due date (and optional due time) on drag. */
  onSnoozeTask?: (task: CalendarTask, dueDate: string, dueTime?: string) => void;
  /** Task IDs with an in-flight check-off or snooze request, disabled until settled. */
  pendingTaskIDs?: ReadonlySet<string>;
  /** The event last opened or created, shown highlighted: an event ID, or ID/recurrence ID for one occurrence. */
  selected?: string;
};

export function occurrenceKey(item: ScheduleItem) {
  return scheduleItemKey(item);
}

export { calendarColor } from './color';

function BirthdayPopoverButton({
  userID,
  birthdayAddToTasksExtra,
  item,
  name,
  description,
  format,
  busy,
  buttonProps,
  content,
}: {
  userID?: string;
  birthdayAddToTasksExtra?: ScheduleProps['birthdayAddToTasksExtra'];
  item: Extract<ScheduleItem, { contactID: string }>;
  name: string;
  description: string;
  format: TimeFormat;
  busy: boolean;
  buttonProps: {
    className: string;
    'data-nested'?: true;
    'data-short'?: true;
    'data-selected'?: true;
    'data-occurrence'?: string;
    style: CSSProperties;
    title: string;
  };
  content: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  return (
    <Popover
      label={name}
      title={name}
      side="right"
      open={open}
      onOpenChange={setOpen}
      className="calendar-event-popover"
      testID="calendar-birthday-popover"
      trigger={
        <button {...buttonProps} type="button" disabled={busy} aria-label={name} aria-description={description}>
          {content}
        </button>
      }
    >
      <p className="calendar-event-when">
        <span>{eventRange(item.firstDay, addDays(item.lastDay, 1), format).day}</span>
      </p>
      <p className="calendar-event-line">
        <span className="calendar-swatch" style={calendarColor(item.calendar.color)} aria-hidden="true" />
        <span>{item.calendar.name} · Read only</span>
      </p>
      {userID && (
        <LinkedTasksList
          userID={userID}
          kind="contact"
          targetID={item.contactID}
          contactName={name}
          compact
          testID="calendar-birthday-linked-tasks"
          onOpenTask={(task) => {
            setOpen(false);
            openTaskDialog(task.ref);
          }}
        />
      )}
      <div className="calendar-event-actions">
        <Link className="primary-button" to="/contacts" search={{ contact: item.contactID }}>
          View contact
        </Link>
        {userID && (
          <AddToTasksMenu
            userID={userID}
            target={{ kind: 'contact', id: item.contactID, title: name, isBirthday: true }}
            variant="button"
            testID="calendar-birthday-add-to-tasks"
            extraQuickAdd={
              birthdayAddToTasksExtra
                ? () => birthdayAddToTasksExtra(item.contactID, item.firstDay)
                : () =>
                    buildBirthdayFollowQuickAddExtra({
                      contactID: item.contactID,
                      dueDate: item.firstDay,
                    })
            }
            onBeforeNewTask={() => setOpen(false)}
            onBeforeExistingPicker={() => setOpen(false)}
          />
        )}
      </div>
    </Popover>
  );
}

function EventButton({ userID, birthdayAddToTasksExtra, item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected, style, showTime = false, showRepeats = true, nested = false, short = false, onDrag }: {
  userID?: string;
  birthdayAddToTasksExtra?: ScheduleProps['birthdayAddToTasksExtra'];
  item: ScheduleItem;
  format: TimeFormat;
  busy: boolean;
  onEvent: ScheduleProps['onEvent'];
  onTask?: ScheduleProps['onTask'];
  onToggleTask?: ScheduleProps['onToggleTask'];
  pendingTaskIDs?: ScheduleProps['pendingTaskIDs'];
  selected?: string;
  style?: CSSProperties;
  showTime?: boolean;
  showRepeats?: boolean;
  nested?: boolean;
  /** Under 45 minutes on the time grid: one line, the title only. */
  short?: boolean;
  onDrag?: (event: PointerEvent<HTMLButtonElement>) => void;
}) {
  if (isScheduledTask(item)) {
    const { task, done, overdue } = item;
    const taskBusy = busy || Boolean(pendingTaskIDs?.has(task.id));
    const name = task.title || 'Untitled task';
    const time = eventTimeLabel(item, format);
    const description = [
      item.calendar.name,
      task.parent_title,
      eventDayLabel(item),
      time,
      overdue && 'Overdue',
      done && 'Done',
      task.has_recurrence && 'Repeats',
      'Read only',
    ].filter(Boolean).join(', ');
    const color = overdue ? 'var(--status-err)' : item.calendar.color;
    return (
      <div
        className="calendar-event calendar-task"
        data-task-id={task.id}
        data-task-ref={task.ref}
        data-testid={`calendar-task-${task.ref}`}
        data-overdue={overdue || undefined}
        data-done={done || undefined}
        data-nested={nested || undefined}
        data-draggable={(!taskBusy && !!onDrag) || undefined}
        style={{ ...calendarColor(color), ...style }}
        title={[name, description].join(' · ')}
      >
        <input
          type="checkbox"
          className="calendar-task-check"
          data-testid={`calendar-task-check-${task.ref}`}
          checked={done}
          disabled={taskBusy}
          aria-label={done ? `Mark ${name} not done` : `Check off ${name}`}
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
          onChange={() => onToggleTask?.(task, !done)}
        />
        <button
          type="button"
          className="calendar-task-open"
          disabled={taskBusy}
          aria-label={name}
          aria-description={description}
          onPointerDown={taskBusy ? undefined : onDrag}
          onClick={() => onTask?.(task)}
        >
          <span className="calendar-event-title">{name}</span>
          {showTime && !item.allDay && <span className="calendar-event-time">{eventCardTime(item, format)}</span>}
          {task.has_recurrence && <Repeat size={11} className="calendar-task-repeat" aria-hidden="true" />}
        </button>
      </div>
    );
  }
  const name = item.event.summary || 'Untitled event';
  const time = eventTimeLabel(item, format);
  const sourceZone = item.event.start_zone || item.event.end_zone;
  const recurring = !('contactID' in item) && item.event.recurring;
  const readOnly = 'contactID' in item || item.calendar.read_only;
  const description = [item.calendar.name, eventDayLabel(item), time, sourceZone, recurring && 'Repeats', readOnly && 'Read only'].filter(Boolean).join(', ');
  const content = <><span className="calendar-event-title">{name}</span>
    {showTime && <span className="calendar-event-time">{eventCardTime(item, format)}</span>}
    {recurring && showRepeats && <span className="calendar-event-time">Repeats</span>}</>;
  const props = {
    className: 'calendar-event',
    'data-nested': nested || undefined,
    'data-short': short || undefined,
    'data-selected': !('contactID' in item) && (item.event.id === selected || occurrenceKey(item) === selected) || undefined,
    'data-occurrence': !('contactID' in item) && item.event.recurrence_id || undefined,
    style: { ...calendarColor(item.calendar.color), ...style },
    title: [name, description].join(' · '),
  };
  if ('contactID' in item) return (
    <BirthdayPopoverButton
      userID={userID}
      birthdayAddToTasksExtra={birthdayAddToTasksExtra}
      item={item}
      name={name}
      description={description}
      format={format}
      busy={busy}
      buttonProps={props}
      content={content}
    />
  );
  return <button {...props} type="button" disabled={busy} aria-label={name} aria-description={description}
    data-event-key={occurrenceKey(item)}
    data-draggable={!!onDrag || undefined} onPointerDown={onDrag}
    onClick={() => onEvent(item.event)}
    onDoubleClick={readOnly ? undefined : () => onEvent(item.event, { edit: true })}>{content}
    {onDrag && <span className="calendar-resize-handle" aria-hidden="true" />}
  </button>;
}

// "9 AM" on a 12-hour clock, "09:00" on a 24-hour one.
function hourLabel(hour: number, format: TimeFormat) {
  return format === '12h' ? compactTimeRange(hour * 60, hour * 60, format) : formatMinutes(hour * 60, format);
}

// The grid opens an hour before now, kept between 7 AM and 6 PM.
function openingHour(now: string) {
  return Math.min(18, Math.max(7, Math.floor(wallMinutes(now) / 60) - 1));
}

export function TimeGrid({ userID, birthdayAddToTasksExtra, days, events, today, format, busy, onEvent, onTask, onToggleTask, onSnoozeTask, pendingTaskIDs, selected, now, scroll, onDay, canCreate, onCreate, onChange, draft }: ScheduleProps & {
  now: string;
  /** Where the grid was scrolled, kept by the page so paging keeps the visible hours. */
  scroll: RefObject<number | undefined>;
  onDay: (date: string) => void;
  canCreate: boolean;
  onCreate: (timing: GridCreateTime) => void;
  /** A new event being placed, before it is saved. */
  draft?: GridDraft;
  onChange: (item: ScheduledEvent, change: GridTimeChange) => void;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const grid = useRef<HTMLDivElement>(null);
  const header = useRef<HTMLDivElement>(null);
  const dayCount = days.length;
  // Scrolling an event or a focused card into view keeps it clear of the sticky day headings.
  useLayoutEffect(() => {
    const target = header.current;
    if (!target || !scroller.current) return;
    const observer = new ResizeObserver(() => {
      scroller.current?.style.setProperty('scroll-padding-block-start', target.offsetHeight + 'px');
    });
    observer.observe(target);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    if (!scroller.current || !grid.current) return;
    scroller.current.scrollTop = scroll.current ?? grid.current.offsetHeight * openingHour(now) / 24;
    // Only the first layout picks the opening hour; later ones keep the user's place.
  }, []);
  // Keep an active timed draft visible inside the time grid when its start/end moves
  // (e.g. moving QuickCreate Start near midnight) so its anchored popover stays in view.
  useLayoutEffect(() => {
    if (!draft || draft.allDay || !days.includes(draft.day) || !scroller.current || !grid.current) return;
    const container = scroller.current;
    const headerHeight = header.current?.offsetHeight ?? 0;
    const gridTop = grid.current.offsetTop;
    const gridHeight = grid.current.offsetHeight;
    if (!gridHeight) return;
    const draftTop = gridTop + (draft.start / 1440) * gridHeight;
    const draftBottom = gridTop + (Math.max(draft.start + 15, draft.end) / 1440) * gridHeight;
    const pad = 16;
    const visibleTop = container.scrollTop + headerHeight + pad;
    const visibleBottom = container.scrollTop + container.clientHeight - pad;
    if (draftTop < visibleTop) {
      container.scrollTop = Math.max(0, draftTop - headerHeight - pad);
      scroll.current = container.scrollTop;
    } else if (draftBottom > visibleBottom) {
      const target = Math.max(0, draftBottom - container.clientHeight + pad);
      container.scrollTop = Math.min(target, Math.max(0, draftTop - headerHeight - pad));
      scroll.current = container.scrollTop;
    }
  }, [draft?.day, draft?.start, draft?.end, draft?.allDay, days]);

  const strips = layoutDayStrips(events, days);
  const maxStripRow = strips.reduce((max, { row }) => Math.max(max, row), -1);
  const { handlers, start: startDrag, preview } = useTimeGridDrag({ enabled: !busy, canCreate, onCreate, onChange, onSnoozeTask });
  function handleFor(item: ScheduleItem) {
    if (isScheduledTask(item)) {
      if (item.done || !onSnoozeTask || pendingTaskIDs?.has(item.task.id)) return;
      return (event: PointerEvent<HTMLButtonElement>) => {
        startDrag(event, { kind: 'snooze', item });
      };
    }
    if ('contactID' in item || item.calendar.read_only || item.event.start_zone || item.event.end_zone ||
      (item.event.recurring && !item.event.recurrence_id)) return;
    return (event: PointerEvent<HTMLButtonElement>) => {
      const resize = event.target instanceof Element && event.target.closest('.calendar-resize-handle');
      startDrag(event, { kind: resize ? 'resize' : 'move', item });
    };
  }
  return (
    <div className="calendar-time-scroll" ref={scroller} style={{ '--day-count': dayCount } as CSSProperties}
      onScroll={(event) => { scroll.current = event.currentTarget.scrollTop; }} {...handlers}>
      <div className="calendar-time-header" ref={header}>
        <div className="calendar-grid-tracks calendar-day-headings">
          {days.map((day, index) => <button key={day} type="button" style={{ gridColumn: index + 2 }}
            aria-label={formatDate(day, { dateStyle: 'full' })} aria-current={day === today ? 'date' : undefined}
            onClick={() => onDay(day)}>
            <span className="calendar-day-weekday">{formatDate(day, { weekday: 'short' })}</span>
            <span className="calendar-day-number">{formatDate(day, { day: 'numeric' })}</span>
          </button>)}
        </div>
        <section className="calendar-grid-tracks calendar-day-strips" aria-label="All-day and multi-day events">
          <span className="calendar-hour-label" style={{ gridArea: '1 / 1' }}>All day</span>
          {strips.map(({ item, row, start, end }) => <EventButton key={occurrenceKey(item)}
            {...{ userID, birthdayAddToTasksExtra, item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected }}
            onDrag={isScheduledTask(item) ? handleFor(item) : undefined}
            style={{ gridColumn: `${start + 2} / ${end + 3}`, gridRow: row + 1 }} />)}
          {preview?.kind === 'allDay' && days.includes(preview.day) && <div className="calendar-drag-preview calendar-task-drag-preview" aria-hidden="true" style={{
            ...(preview.color ? calendarColor(preview.color) : {}),
            gridColumn: days.indexOf(preview.day) + 2, gridRow: maxStripRow + 2,
          }}>All day</div>}
          {draft?.allDay && days.includes(draft.day) && <div className="calendar-draft" style={{
            ...calendarColor(draft.color ?? 'var(--accent)'),
            gridColumn: days.indexOf(draft.day) + 2, gridRow: Math.max(0, maxStripRow) + 2,
          }}><span className="calendar-event-title">{draft.summary || 'New event'}</span></div>}
        </section>
      </div>
      <section className="calendar-grid-tracks calendar-timed" aria-label="Timed events" ref={grid}>
        <div aria-hidden="true" className="calendar-hours">
          {Array.from({ length: 24 }, (_, hour) => <div key={hour} className="calendar-hour-label">{hourLabel(hour, format)}</div>)}
        </div>
        {days.map((day) => {
          const blocks = layoutTimedEvents(events.filter((item) => item.firstDay === day && item.lastDay === day && !item.allDay));
          return (
            <div key={day} className="calendar-time-column" role="group" aria-label={formatDate(day, { dateStyle: 'full' })}
              data-calendar-day={day} data-can-create={canCreate && !busy || undefined} data-today={day === today || undefined}
              onPointerDown={(event) => {
                if (canCreate && event.target === event.currentTarget) startDrag(event, { kind: 'create' });
              }}>
              {blocks.map(({ item, start, end, column, columns, indent }) => {
                const isTask = isScheduledTask(item);
                return <EventButton key={occurrenceKey(item)}
                  {...{ userID, birthdayAddToTasksExtra, item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected }} onDrag={handleFor(item)}
                  showTime={isTask ? true : end - start >= 45}
                  short={!isTask && end - start < 45} showRepeats={!isTask && end - start >= 75} style={{
                    '--indent': indent,
                    insetBlockStart: isTask
                      ? `min(${start / 14.4}%, calc(100% - var(--calendar-task-chip-height)))`
                      : `${start / 14.4}%`,
                    ...(isTask ? {} : { blockSize: `${(end - start) / 14.4}%` }),
                    insetInlineStart: `calc(var(--indent) * 0.75rem + (100% - var(--indent) * 0.75rem) * ${column / columns} + 2px)`,
                    inlineSize: `calc((100% - var(--indent) * 0.75rem) / ${columns} - 4px)`,
                    zIndex: indent || undefined,
                  } as CSSProperties} nested={indent > 0} />;
              })}
              {draft && !draft.allDay && draft.day === day && <div className="calendar-draft" style={{
                ...calendarColor(draft.color ?? 'var(--accent)'),
                insetBlockStart: `${draft.start / 14.4}%`,
                blockSize: `${Math.max(15, draft.end - draft.start) / 14.4}%`,
              }}>
                <span className="calendar-event-title">{draft.summary || 'New event'}</span>
                <span className="calendar-event-time">
                  {formatMinutes(draft.start, format)} – {draft.end === 1440 ? formatNextDayMidnight(format) : formatMinutes(draft.end % 1440, format)}
                </span>
              </div>}
              {preview?.kind === 'timed' && preview.day === day && <div
                className={preview.isTask ? 'calendar-drag-preview calendar-task-drag-preview' : 'calendar-drag-preview'}
                aria-hidden="true" style={{
                  ...(preview.color ? calendarColor(preview.color) : {}),
                  insetBlockStart: preview.isTask
                    ? `min(${preview.start / 14.4}%, calc(100% - var(--calendar-task-chip-height)))`
                    : `${preview.start / 14.4}%`,
                  ...(preview.isTask ? {} : { blockSize: `${Math.max(15, preview.end - preview.start) / 14.4}%` }),
                }}>
                {preview.isTask ? formatMinutes(preview.start, format) : `${formatMinutes(preview.start, format)} – ${formatMinutes(preview.end, format)}`}
              </div>}
              {day === today && <time className="calendar-now" dateTime={now}
                style={{ insetBlockStart: `${wallMinutes(now) / 14.4}%` }} title={formatMinutes(wallMinutes(now), format)}>
                <span className="sr-only">Current time</span>
              </time>}
            </div>
          );
        })}
      </section>
    </div>
  );
}

function eventCount(count: number) {
  return count === 0 ? 'No events' : count === 1 ? '1 event' : count + ' events';
}

// On a phone a month day is too narrow for titles: a coloured bar per event,
// up to three, then "+N". The picked day's events show in full below.
function DayMarks({ items }: { items: ScheduleItem[] }) {
  if (!items.length) return null;
  const shown = items.length > 3 ? 2 : 3;
  return (
    <span className="calendar-month-marks" aria-hidden="true">
      {items.slice(0, shown).map((item) => (
        <span
          key={occurrenceKey(item)}
          className="calendar-month-mark"
          style={calendarColor(isScheduledTask(item) && item.overdue ? 'var(--status-err)' : item.calendar.color)}
        />
      ))}
      {items.length > shown && <span className="calendar-month-more">+{items.length - shown}</span>}
    </span>
  );
}

function DayOverflowPopover({
  day,
  overflowCount,
  allItems,
  userID,
  birthdayAddToTasksExtra,
  format,
  busy,
  onDay,
  onEvent,
  onTask,
  onToggleTask,
  pendingTaskIDs,
  selected,
}: {
  day: string;
  overflowCount: number;
  allItems: ScheduleItem[];
  userID?: string;
  birthdayAddToTasksExtra?: ScheduleProps['birthdayAddToTasksExtra'];
  format: TimeFormat;
  busy: boolean;
  onDay: (date: string) => void;
  onEvent: ScheduleProps['onEvent'];
  onTask?: ScheduleProps['onTask'];
  onToggleTask?: ScheduleProps['onToggleTask'];
  pendingTaskIDs?: ScheduleProps['pendingTaskIDs'];
  selected?: string;
}) {
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const fullDate = formatDate(day, { dateStyle: 'full' });
  const heading = formatDate(day, { weekday: 'short', month: 'short', day: 'numeric' });
  return (
    <Popover
      label={`More events on ${fullDate}`}
      title={heading}
      side="bottom"
      open={open}
      onOpenChange={setOpen}
      className="calendar-month-overflow-popover"
      testID={`calendar-month-overflow-${day}`}
      trigger={
        <button
          ref={triggerRef}
          type="button"
          className="calendar-month-more-button"
          data-testid={`calendar-month-more-${day}`}
          aria-label={`Show ${overflowCount} more on ${fullDate}`}
        >
          +{overflowCount} more
        </button>
      }
    >
      <div className="calendar-month-overflow-list">
        {allItems.map((item) => (
          <EventButton
            key={occurrenceKey(item)}
            userID={userID}
            birthdayAddToTasksExtra={birthdayAddToTasksExtra}
            item={item}
            format={format}
            busy={busy}
            onEvent={(event, options) => {
              setOpen(false);
              onEvent(event, { ...options, anchor: options?.anchor ?? triggerRef.current });
            }}
            onTask={onTask ? (task) => {
              setOpen(false);
              onTask(task);
            } : undefined}
            onToggleTask={onToggleTask}
            pendingTaskIDs={pendingTaskIDs}
            selected={selected}
            showTime={!item.allDay}
            showRepeats={false}
          />
        ))}
      </div>
      <button
        type="button"
        className="calendar-month-overflow-day-link"
        onClick={() => {
          setOpen(false);
          onDay(day);
        }}
      >
        Open day view
      </button>
    </Popover>
  );
}

export function MonthGrid({ userID, birthdayAddToTasksExtra, days, events, today, format, busy, onEvent, onTask, onToggleTask, onSnoozeTask, pendingTaskIDs, selected, date, onDay, picked }: ScheduleProps & {
  date: string;
  onDay: (date: string) => void;
  /** On a phone, the day whose events show under the month. */
  picked?: string;
}) {
  const { dropDay, start: startMonthDrag, handlers: monthDragHandlers } = useMonthTaskDrag({
    enabled: !busy && picked === undefined && !!onSnoozeTask,
    onSnoozeTask,
  });
  const weeks = useMemo(() => layoutMonthWeeks(events, days), [events, days]);

  return (
    <div className="calendar-month-grid" {...monthDragHandlers}>
      <div className="calendar-month-weekdays" role="presentation">
        {days.slice(0, 7).map((day) => (
          <div key={day} className="calendar-month-weekday">{formatDate(day, { weekday: 'short' })}</div>
        ))}
      </div>
      {weeks.map((week) => {
        const weekKey = week.days[0]!;
        return (
          <div className="calendar-month-week" key={weekKey} data-week-start={weekKey}>
            <div className="calendar-month-week-days">
              {week.dayCells.map((cell) => {
                const { day, reservedLanes, visibleSingleDay, overflowCount, allItems } = cell;
                return (
                  <div
                    className="calendar-month-day"
                    key={day}
                    role="group"
                    aria-label={formatDate(day, { dateStyle: 'full' })}
                    data-calendar-day={day}
                    data-drop-target={dropDay === day || undefined}
                    data-outside={day.slice(0, 7) !== date.slice(0, 7) || undefined}
                    data-picked={day === picked || undefined}
                    onClick={picked === undefined ? undefined : (event) => {
                      // On a phone a tap anywhere in the day picks it, as its date button does.
                      if (!(event.target instanceof Element && event.target.closest('button, input'))) onDay(day);
                    }}
                  >
                    <button
                      className="calendar-date-button"
                      type="button"
                      aria-label={formatDate(day, { dateStyle: 'full' })}
                      aria-current={day === today ? 'date' : undefined}
                      aria-pressed={picked === undefined ? undefined : day === picked}
                      aria-description={picked === undefined ? undefined : eventCount(allItems.length)}
                      onClick={() => onDay(day)}
                    >
                      {Number(day.slice(-2))}
                    </button>
                    {picked === undefined ? (
                      <>
                        {reservedLanes > 0 && (
                          <div
                            className="calendar-month-span-spacer"
                            aria-hidden="true"
                            style={{ '--span-lanes': reservedLanes } as CSSProperties}
                          />
                        )}
                        {visibleSingleDay.map((item) => (
                          <EventButton
                            key={occurrenceKey(item)}
                            {...{ userID, birthdayAddToTasksExtra, item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected }}
                            showTime={isScheduledTask(item)}
                            showRepeats={false}
                            onDrag={isScheduledTask(item) && !item.done && onSnoozeTask && !pendingTaskIDs?.has(item.task.id)
                              ? (event) => startMonthDrag(event, item)
                              : undefined}
                          />
                        ))}
                        {overflowCount > 0 && (
                          <DayOverflowPopover
                            day={day}
                            overflowCount={overflowCount}
                            allItems={allItems}
                            userID={userID}
                            birthdayAddToTasksExtra={birthdayAddToTasksExtra}
                            format={format}
                            busy={busy}
                            onDay={onDay}
                            onEvent={onEvent}
                            onTask={onTask}
                            onToggleTask={onToggleTask}
                            pendingTaskIDs={pendingTaskIDs}
                            selected={selected}
                          />
                        )}
                      </>
                    ) : (
                      <DayMarks items={allItems} />
                    )}
                  </div>
                );
              })}
            </div>
            {picked === undefined && week.visibleSegments.length > 0 && (
              <div className="calendar-month-spans">
                {week.visibleSegments.map((seg) => (
                  <div
                    key={`${occurrenceKey(seg.item)}:${weekKey}`}
                    className="calendar-month-span-slot"
                    data-continues-start={seg.continuesStart || undefined}
                    data-continues-end={seg.continuesEnd || undefined}
                    style={{
                      gridColumn: `${seg.start + 1} / ${seg.end + 2}`,
                      gridRow: seg.row + 1,
                    }}
                  >
                    <EventButton
                      {...{ userID, birthdayAddToTasksExtra, item: seg.item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected }}
                      showTime={false}
                      showRepeats={false}
                    />
                  </div>
                ))}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// An agenda day heading: "Thursday, December 3", with the year only when it
// is not this year's.
function agendaDay(day: string, today: string) {
  return formatDate(day, { weekday: 'long', month: 'long', day: 'numeric', ...(day.slice(0, 4) !== today.slice(0, 4) && { year: 'numeric' }) });
}

export function AgendaList({ userID, birthdayAddToTasksExtra, days, events, today, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected, loading, empty = 'No events in this period.' }: ScheduleProps & {
  loading?: boolean;
  /** What shows when the period has no events. */
  empty?: string;
}) {
  const from = days[0]!;
  const to = days.at(-1)!;
  const entries = new Map<string, ScheduleItem[]>();
  for (const item of events) {
    if (item.firstDay > to || item.lastDay < from) continue;
    const day = item.firstDay < from ? from : item.firstDay;
    const group = entries.get(day);
    if (group) group.push(item);
    else entries.set(day, [item]);
  }
  if (!entries.size) return loading ? null : <p className="calendar-empty">{empty}</p>;
  return (
    <div className="calendar-agenda">
      {[...entries].map(([day, items]) => (
        <div key={day}>
          <h3 aria-current={day === today ? 'date' : undefined}>
            {day === today && <span className="calendar-agenda-today">Today</span>}
            <time dateTime={day}>{agendaDay(day, today)}</time>
          </h3>
          <ul className="agenda-events">
            {items.map((item) => (
              <li
                key={occurrenceKey(item)}
                data-event-key={isScheduledEvent(item) ? occurrenceKey(item) : undefined}
                style={calendarColor(isScheduledTask(item) && item.overdue ? 'var(--status-err)' : item.calendar.color)}
              >
                {!item.allDay && <time dateTime={item.event.start}>{eventCardTime(item, format)}</time>}
                <EventButton {...{ userID, birthdayAddToTasksExtra, item, format, busy, onEvent, onTask, onToggleTask, pendingTaskIDs, selected }} />
                <span>
                  {item.allDay ? 'All day · ' : ''}
                  {item.calendar.name}
                  {isScheduledTask(item) && item.task.parent_title ? ` · ${item.task.parent_title}` : ''}
                </span>
                {(item.event.start_zone || item.event.end_zone) && <span>{item.event.start_zone || item.event.end_zone}</span>}
                {item.allDay && item.firstDay !== item.lastDay && <span>{eventDayLabel(item)}</span>}
              </li>
            ))}
          </ul>
        </div>
      ))}
    </div>
  );
}

type ScheduleContextTarget =
  | { kind: 'event'; item: ScheduledEvent }
  | { kind: 'slot'; day: string; minute?: number; start: string };

function EventContextMenuContent({
  userID,
  item,
  anchor,
  calendars,
  timezone,
  busy,
  onEvent,
  onMove,
  opensForm,
}: {
  userID: string;
  item: ScheduledEvent;
  anchor: HTMLElement;
  calendars: CalendarResource[];
  timezone: string;
  busy: boolean;
  onEvent: ScheduleProps['onEvent'];
  onMove: (event: CalendarEvent, calendarID: string) => void;
  opensForm: (run: () => void) => void;
}) {
  const joinHostID = useId();
  const details = useQuery({
    queryKey: ['calendar', userID, 'event', item.event.id],
    enabled: !item.event.occurrence_details,
    queryFn: ({ signal }) => getCalendarEvent(item.event.id, signal),
  });
  const linkSources = item.event.occurrence_details ?? details.data;
  const rules = getCalendarEventActionRules({
    event: item.event,
    calendars,
    pending: busy,
    linkSources,
  });
  const startWall = viewerWall(item.event.start, timezone);
  const tasksController = useAddToTasksController(
    userID,
    {
      kind: 'event',
      id: item.event.id,
      title: item.event.summary || 'Untitled event',
    },
    {
      extraQuickAdd: () =>
        buildEventFollowQuickAddExtra({
          eventID: item.event.id,
          dueDate: startWall ? startWall.slice(0, 10) : undefined,
          dueTime: startWall && startWall.length >= 16 ? startWall.slice(11, 16) : undefined,
        }),
    },
  );
  const target = {
    rules,
    busy,
    onOpen: () => opensForm(() => onEvent(item.event, { anchor })),
    onEdit: () => opensForm(() => onEvent(item.event, { edit: true, anchor })),
    onDuplicate: () => opensForm(() => onEvent(item.event, { duplicate: true, anchor })),
    onAddToTasksNew: () => opensForm(() => tasksController.startNewTask()),
    onAddToTasksExisting: () => opensForm(() => tasksController.openExistingPicker()),
    onDelete: () => opensForm(() => onEvent(item.event, { remove: true, anchor })),
  };
  const resolved = resolveContextMenuEntries(calendarEventContextActions, { target, count: 1 });
  const joinItem = rules.meetingLink ? (
    <MenuLinkItem
      key="join-meeting"
      className="menu-item calendar-context-join"
      href={rules.meetingLink.href}
      target="_blank"
      rel="noopener noreferrer"
      aria-label="Join meeting"
      aria-describedby={rules.joinHost ? joinHostID : undefined}
    >
      <span>Join meeting</span>
      {rules.joinHost && (
        <span id={joinHostID} className="calendar-context-join-host" aria-hidden="true">
          {rules.joinHost}
        </span>
      )}
    </MenuLinkItem>
  ) : null;
  const exportItem = (
    <MenuLinkItem
      key="export-event"
      className="menu-item"
      href={`/api/v1/calendar/events/${item.event.id}/export`}
      download
    >
      {rules.exportLabel}
    </MenuLinkItem>
  );
  const moveSection = rules.canMove && rules.moveTargets.length > 0 ? (
    <>
      <MenuSeparator key="sep-move" className="menu-separator" />
      {rules.moveTargets.map((dest) => (
        <MenuItem
          key={`move-${dest.id}`}
          className="menu-item"
          disabled={busy}
          onClick={() => onMove(details.data ?? item.event, dest.id)}
        >
          <span className="calendar-swatch" style={calendarColor(dest.color)} aria-hidden="true" />
          Move to {dest.name}{rules.recurring && ' (series)'}
        </MenuItem>
      ))}
    </>
  ) : null;

  const firstSep = resolved.findIndex((entry) => entry.kind === 'separator');
  const deleteIndex = resolved.findIndex((entry) => entry.kind === 'item' && entry.id === 'delete');
  const deleteSep = deleteIndex > 0 && resolved[deleteIndex - 1]?.kind === 'separator' ? deleteIndex - 1 : deleteIndex;

  const primaryEntries = firstSep === -1 ? resolved : resolved.slice(0, firstSep);
  const middleEntries = firstSep === -1
    ? []
    : deleteSep === -1
      ? resolved.slice(firstSep)
      : resolved.slice(firstSep, deleteSep);
  const trailingEntries = deleteSep === -1 ? [] : resolved.slice(deleteSep);

  const renderEntry = (entry: (typeof resolved)[number]) =>
    entry.kind === 'separator' ? (
      <MenuSeparator key={entry.id} className="menu-separator" />
    ) : (
      <MenuItem
        key={entry.id}
        className="menu-item"
        disabled={entry.disabled}
        data-tone={entry.tone === 'danger' ? 'danger' : undefined}
        onClick={() => entry.onSelect({ target, count: 1 })}
      >
        {entry.label}
      </MenuItem>
    );

  return (
    <>
      {primaryEntries.map(renderEntry)}
      {joinItem}
      {middleEntries.map(renderEntry)}
      {exportItem}
      {moveSection}
      {trailingEntries.map(renderEntry)}
    </>
  );
}

/**
 * Shared right-click ContextMenu covering events across Month, Week, Day, and
 * Agenda views as well as empty time slots in the Week/Day/Month grids.
 */
export function CalendarScheduleContextMenu({
  userID,
  calendars,
  events,
  timezone,
  format,
  busy,
  canCreate,
  onEvent,
  onMove,
  onCreate,
  children,
}: {
  userID: string;
  calendars: CalendarResource[];
  events: ScheduleItem[];
  timezone: string;
  format: TimeFormat;
  busy: boolean;
  canCreate: boolean;
  onEvent: ScheduleProps['onEvent'];
  onMove: (event: CalendarEvent, calendarID: string) => void;
  onCreate: (timing: GridCreateTime, anchor?: HTMLElement | null) => void;
  children: ReactNode;
}) {
  const formFromMenu = useRef(false);
  const opensForm = (run: () => void) => {
    formFromMenu.current = true;
    run();
  };

  const eventsByKey = useMemo(() => {
    const map = new Map<string, ScheduledEvent>();
    for (const item of events) {
      if (!isScheduledEvent(item)) continue;
      map.set(occurrenceKey(item), item);
    }
    return map;
  }, [events]);

  return (
    <ContextMenu<ScheduleContextTarget>
      triggerClassName="calendar-schedule-context"
      disabled={busy}
      markTarget
      ignoreTouchEvents
      label={(state) => {
        if (!state) return 'Calendar actions';
        if (state.target.kind === 'event') {
          return 'Actions for ' + (state.target.item.event.summary || 'Untitled event');
        }
        const dayLabel = formatDate(state.target.day, { dateStyle: 'medium' });
        return state.target.minute !== undefined
          ? `Actions for ${dayLabel}, ${formatMinutes(state.target.minute, format)}`
          : `Actions for ${dayLabel}`;
      }}
      resolveTarget={(event) => {
        const el = event.target instanceof Element
          ? event.target
          : event.target instanceof Node
            ? event.target.parentElement
            : null;
        if (!el) return null;

        const eventButton = el.closest<HTMLElement>('.calendar-event');
        if (eventButton) {
          const key = eventButton.dataset.eventKey;
          if (!key) return null;
          const item = eventsByKey.get(key);
          return item ? { id: key, element: eventButton, target: { kind: 'event', item } } : null;
        }

        const agendaRow = el.closest<HTMLElement>('[data-event-key]');
        if (agendaRow) {
          const key = agendaRow.dataset.eventKey;
          const item = key ? eventsByKey.get(key) : undefined;
          if (!key || !item) return null;
          const button = agendaRow.querySelector<HTMLElement>('.calendar-event') ?? agendaRow;
          return { id: key, element: button, target: { kind: 'event', item } };
        }

        if (!canCreate || busy) return null;

        const timeColumn = el.closest<HTMLElement>('.calendar-time-column[data-calendar-day]');
        if (timeColumn && !el.closest('.calendar-draft, button, a') && 'clientY' in event) {
          const slot = timeSlotAtPointer(el, (event as MouseEvent).clientY);
          if (!slot) return null;
          return {
            id: `slot:${slot.start}`,
            element: timeColumn,
            target: { kind: 'slot', day: slot.day, minute: slot.minute, start: slot.start },
          };
        }

        const monthDay = el.closest<HTMLElement>('.calendar-month-day[data-calendar-day]');
        if (monthDay && monthDay.dataset.calendarDay) {
          const day = monthDay.dataset.calendarDay;
          return {
            id: `day:${day}`,
            element: monthDay,
            target: { kind: 'slot', day, start: wallTime(day, 9 * 60) },
          };
        }

        return null;
      }}
      finalFocus={(state) => {
        if (formFromMenu.current) {
          formFromMenu.current = false;
          return false;
        }
        if (state?.target.kind === 'event' && state.element.isConnected) {
          return state.element;
        }
        return true;
      }}
      renderMenu={(state) => {
        if (state.target.kind === 'event') {
          return (
            <EventContextMenuContent
              userID={userID}
              item={state.target.item}
              anchor={state.element}
              calendars={calendars}
              timezone={timezone}
              busy={busy}
              onEvent={onEvent}
              onMove={onMove}
              opensForm={opensForm}
            />
          );
        }
        const slot = state.target;
        const heading = slot.minute !== undefined
          ? `${formatDate(slot.day, { weekday: 'short', month: 'short', day: 'numeric' })} · ${formatMinutes(slot.minute, format)}`
          : formatDate(slot.day, { weekday: 'short', month: 'short', day: 'numeric' });
        return (
          <>
            <div className="calendar-menu-heading" aria-hidden="true">{heading}</div>
            <ContextMenuActionList
              entries={calendarSlotContextActions}
              context={{
                target: {
                  canCreate,
                  busy,
                  onCreate: () => opensForm(() => onCreate(
                    { start: slot.start },
                    slot.minute === undefined ? state.element : undefined,
                  )),
                },
                count: 1,
              }}
            />
          </>
        );
      }}
    >
      {children}
    </ContextMenu>
  );
}

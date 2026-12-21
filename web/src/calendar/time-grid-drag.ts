import { useEffect, useRef, useState, type MouseEvent, type PointerEvent } from 'react';
import { wallMinutes, type CalendarTask, type ScheduledEvent, type ScheduledTask } from './dates';
import { wallTime } from './quick-time';
import type { GridCreateTime, GridTimeChange } from './event-timing';

const dayMinutes = 1440;
const slotMinutes = 15;
const clamp = (minutes: number, min: number, max: number) => Math.max(min, Math.min(max, minutes));
const snap = (minutes: number) => Math.round(minutes / slotMinutes) * slotMinutes;
const floorSlot = (minutes: number) => clamp(Math.floor(minutes / slotMinutes) * slotMinutes, 0, dayMinutes - slotMinutes);
// On a touch screen a tap on an empty slot does nothing, so scrolling and
// stray taps never create; holding a finger still on it does.
const longPressDelay = 500;
const longPressSlop = 8;

function formatHHMM(minutes: number): string {
  const clamped = clamp(Math.floor(minutes), 0, dayMinutes - 1);
  return `${String(Math.floor(clamped / 60)).padStart(2, '0')}:${String(clamped % 60).padStart(2, '0')}`;
}

type Position = { day: string; minute: number };
export type DragPosition =
  | { kind: 'timed'; day: string; minute: number }
  | { kind: 'allDay'; day: string; minute: 0 };

type ItemDrag = { kind: GridTimeChange['kind']; item: ScheduledEvent };
type TaskSnoozeDrag = { kind: 'snooze'; item: ScheduledTask };
type Drag = {
  pointer: number;
  x: number;
  y: number;
  origin: DragPosition;
  action: ItemDrag | TaskSnoozeDrag | { kind: 'create' };
  moved: boolean;
};

export type TimeGridPreview =
  | { kind: 'timed'; day: string; start: number; end: number; color?: string; isTask?: boolean }
  | { kind: 'allDay'; day: string; color?: string; isTask: true };

function gridPosition(target: Element, clientY: number): Position | undefined {
  const column = target.closest<HTMLElement>('.calendar-time-column[data-calendar-day]');
  const day = column?.dataset.calendarDay;
  if (!column || !day) return;
  const { top, height } = column.getBoundingClientRect();
  return { day, minute: clamp((clientY - top) / height * dayMinutes, 0, dayMinutes) };
}

function headerDayAtPointer(container: Element, target: Element, clientX: number): string | undefined {
  if (!target.closest('.calendar-time-header')) return;
  const columns = Array.from(container.querySelectorAll<HTMLElement>('.calendar-time-column[data-calendar-day]'));
  for (let index = 0; index < columns.length; index++) {
    const column = columns[index]!;
    const rect = column.getBoundingClientRect();
    const isLast = index === columns.length - 1;
    if (clientX >= rect.left && (isLast ? clientX <= rect.right : clientX < rect.right)) {
      return column.dataset.calendarDay;
    }
  }
  return undefined;
}

/** Resolves a pointer position on a time-grid column to its snapped 15-minute slot. */
export function timeSlotAtPointer(
  target: Element,
  clientY: number,
): { day: string; minute: number; start: string } | undefined {
  const position = gridPosition(target, clientY);
  if (!position) return;
  const minute = floorSlot(position.minute);
  return { day: position.day, minute, start: wallTime(position.day, minute) };
}

export function proposedTaskSnooze(
  item: ScheduledTask,
  origin: DragPosition,
  target: DragPosition,
): { dueDate: string; dueTime?: string; preview: TimeGridPreview; changed: boolean } {
  const color = item.overdue ? 'var(--status-err)' : item.calendar.color;
  if (target.kind === 'allDay') {
    const hadTime = Boolean(item.task.due_time);
    const dueTime = hadTime ? '' : undefined;
    const changed = target.day !== item.task.due_date || hadTime;
    return {
      dueDate: target.day,
      dueTime,
      preview: { kind: 'allDay', day: target.day, color, isTask: true },
      changed,
    };
  }
  const nextMinute = origin.kind === 'timed' && !item.allDay
    ? clamp(snap(wallMinutes(item.start) + (target.minute - origin.minute)), 0, dayMinutes - slotMinutes)
    : clamp(snap(target.minute), 0, dayMinutes - slotMinutes);
  const dueTime = formatHHMM(nextMinute);
  const changed = target.day !== item.task.due_date || dueTime !== (item.task.due_time ?? '');
  return {
    dueDate: target.day,
    dueTime,
    preview: {
      kind: 'timed',
      day: target.day,
      start: nextMinute,
      end: Math.min(dayMinutes, nextMinute + slotMinutes),
      color,
      isTask: true,
    },
    changed,
  };
}

function proposedEventTime(action: ItemDrag | { kind: 'create' }, origin: Position, position: Position): TimeGridPreview {
  if (action.kind === 'create') {
    // An empty-slot selection belongs to its starting day.
    const from = floorSlot(origin.minute);
    const to = floorSlot(position.minute);
    return { kind: 'timed', day: origin.day, start: Math.min(from, to), end: Math.max(from, to) + slotMinutes };
  }
  const { item } = action;
  const start = wallMinutes(item.start);
  const end = item.end.slice(0, 10) === item.firstDay ? wallMinutes(item.end) : dayMinutes;
  const offset = position.minute - origin.minute;
  const color = item.calendar.color;
  if (action.kind === 'resize') {
    const minimum = Math.min(dayMinutes, (Math.floor(start / slotMinutes) + 1) * slotMinutes);
    return { kind: 'timed', day: origin.day, start, end: clamp(snap(end + offset), minimum, dayMinutes), color };
  }
  const next = clamp(snap(start + offset), 0, dayMinutes - slotMinutes);
  return { kind: 'timed', day: position.day, start: next, end: Math.min(dayMinutes, next + Math.max(slotMinutes, end - start)), color };
}

export function useTimeGridDrag({ enabled, canCreate, onCreate, onChange, onSnoozeTask }: {
  enabled: boolean;
  canCreate: boolean;
  onCreate: (timing: GridCreateTime) => void;
  onChange: (item: ScheduledEvent, change: GridTimeChange) => void;
  onSnoozeTask?: (task: CalendarTask, dueDate: string, dueTime?: string) => void;
}) {
  const active = useRef<Drag | null>(null);
  const suppressClick = useRef(false);
  const suppressTouchContext = useRef(false);
  const press = useRef<{ pointer: number; x: number; y: number; timer: number } | null>(null);
  const [preview, setPreview] = useState<TimeGridPreview>();

  function endPress() {
    if (press.current) window.clearTimeout(press.current.timer);
    press.current = null;
  }

  useEffect(() => endPress, []);

  function finish(suppress: boolean) {
    active.current = null;
    suppressClick.current = suppress;
    setPreview(undefined);
  }

  useEffect(() => {
    function cancel(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !active.current) return;
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    }
    // When the element holding the pointer leaves the page mid-drag (a view
    // change or a live update), Chromium sends lostpointercapture to the
    // document instead of the grid, so watch for it there.
    function lost(event: globalThis.PointerEvent) {
      if (active.current?.pointer === event.pointerId) finish(true);
    }
    document.addEventListener('keydown', cancel, true);
    document.addEventListener('lostpointercapture', lost, true);
    return () => {
      document.removeEventListener('keydown', cancel, true);
      document.removeEventListener('lostpointercapture', lost, true);
    };
  }, []);

  function start(event: PointerEvent<HTMLElement>, action: Drag['action']) {
    if (!enabled || active.current || !event.isPrimary || event.button !== 0 || event.ctrlKey) return;
    if (event.pointerType === 'touch') {
      if (action.kind !== 'create' || !canCreate || event.target !== event.currentTarget) return;
      const slot = gridPosition(event.currentTarget, event.clientY);
      if (!slot) return;
      endPress();
      const timer = window.setTimeout(() => {
        press.current = null;
        suppressClick.current = true;
        suppressTouchContext.current = true;
        onCreate({ start: wallTime(slot.day, floorSlot(slot.minute)) });
      }, longPressDelay);
      press.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, timer };
      return;
    }
    let origin: DragPosition | undefined;
    if (action.kind === 'snooze') {
      if (action.item.allDay) {
        origin = { kind: 'allDay', day: action.item.firstDay, minute: 0 };
      } else {
        const slot = gridPosition(event.currentTarget, event.clientY);
        origin = slot
          ? { kind: 'timed', day: slot.day, minute: slot.minute }
          : { kind: 'timed', day: action.item.firstDay, minute: wallMinutes(action.item.start) };
      }
    } else {
      const slot = gridPosition(event.currentTarget, event.clientY);
      if (slot) origin = { kind: 'timed', day: slot.day, minute: slot.minute };
    }
    if (!origin) return;
    active.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, origin, action, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function update(event: PointerEvent<HTMLElement>) {
    const drag = active.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 4;
    const target = document.elementFromPoint(event.clientX, event.clientY);
    if (!enabled || !target || !event.currentTarget.contains(target)) {
      return { drag, position: undefined };
    }
    const timed = gridPosition(target, event.clientY);
    if (timed) {
      return { drag, position: { kind: 'timed', day: timed.day, minute: timed.minute } as DragPosition };
    }
    if (drag.action.kind === 'snooze') {
      const day = headerDayAtPointer(event.currentTarget, target, event.clientX);
      if (day) {
        return { drag, position: { kind: 'allDay', day, minute: 0 } as DragPosition };
      }
    }
    return { drag, position: undefined };
  }

  return {
    preview, start,
    handlers: {
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (event.isPrimary && event.button === 0 && !active.current) {
          suppressClick.current = false;
          suppressTouchContext.current = false;
        }
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const held = press.current;
        if (held?.pointer === event.pointerId && Math.hypot(event.clientX - held.x, event.clientY - held.y) > longPressSlop) endPress();
        const current = update(event);
        if (!current?.drag.moved) return;
        const { drag, position } = current;
        if (!position) {
          setPreview(undefined);
          return;
        }
        if (drag.action.kind === 'snooze') {
          setPreview(proposedTaskSnooze(drag.action.item, drag.origin, position).preview);
        } else if (position.kind === 'timed') {
          setPreview(proposedEventTime(drag.action, drag.origin, position));
        } else {
          setPreview(undefined);
        }
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        if (press.current?.pointer === event.pointerId) endPress();
        const current = update(event);
        if (!current) return;
        const { drag, position } = current;
        const { action } = drag;
        finish(drag.moved || !position || action.kind === 'create');
        if (!position) return;
        if (!drag.moved) {
          if (action.kind === 'create' && canCreate) onCreate({ start: wallTime(drag.origin.day, floorSlot(drag.origin.minute)) });
          return;
        }
        if (action.kind === 'snooze') {
          const proposal = proposedTaskSnooze(action.item, drag.origin, position);
          if (proposal.changed) onSnoozeTask?.(action.item.task, proposal.dueDate, proposal.dueTime);
          return;
        }
        if (position.kind !== 'timed') return;
        const nextPreview = proposedEventTime(action, drag.origin, position);
        if (nextPreview.kind !== 'timed') return;
        const { day, start: nextStart, end: nextEnd } = nextPreview;
        if (action.kind === 'create') {
          if (canCreate) onCreate({ start: wallTime(day, nextStart), end: wallTime(day, nextEnd) });
        } else if (action.kind === 'move') {
          const target = wallTime(day, nextStart);
          if (target !== action.item.start) onChange(action.item, { kind: 'move', start: target, newDay: day !== action.item.firstDay });
        } else {
          const target = wallTime(day, nextEnd);
          if (target !== action.item.end) onChange(action.item, { kind: 'resize', end: target });
        }
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        if (press.current?.pointer === event.pointerId) endPress();
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      // A held finger would otherwise open the browser's own menu. Mouse right-click
      // and Shift+right-click pass through so the Calendar ContextMenu (or browser) owns them.
      onContextMenu(event: MouseEvent<HTMLElement>) {
        if (active.current) finish(true);
        if (event.shiftKey) {
          suppressTouchContext.current = false;
          return;
        }
        if (press.current || suppressTouchContext.current) {
          suppressTouchContext.current = false;
          event.preventDefault();
        }
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (event.detail === 0 || !suppressClick.current) return;
        suppressClick.current = false;
        event.stopPropagation();
        event.preventDefault();
      },
    },
  };
}

type MonthTaskDrag = {
  pointer: number;
  x: number;
  y: number;
  item: ScheduledTask;
  moved: boolean;
};

/**
 * Resolves the Month day cell underneath a hit stack (from `document.elementsFromPoint`),
 * looking through spanning overlay bars to find the `.calendar-month-day[data-calendar-day]` target.
 */
export function findMonthDropDay(container: Element, elements: readonly Element[]): string | undefined {
  for (const target of elements) {
    if (!container.contains(target)) continue;
    const cell = target.closest<HTMLElement>('.calendar-month-day[data-calendar-day]');
    if (cell?.dataset.calendarDay) return cell.dataset.calendarDay;
  }
  return undefined;
}

/** Pointer drag controller for snoozing Task chips between day cells in Month view. */
export function useMonthTaskDrag({ enabled, onSnoozeTask }: {
  enabled: boolean;
  onSnoozeTask?: (task: CalendarTask, dueDate: string, dueTime?: string) => void;
}) {
  const active = useRef<MonthTaskDrag | null>(null);
  const suppressClick = useRef(false);
  const [dropDay, setDropDay] = useState<string>();

  function finish(suppress: boolean) {
    active.current = null;
    suppressClick.current = suppress;
    setDropDay(undefined);
  }

  useEffect(() => {
    function cancel(event: KeyboardEvent) {
      if (event.key !== 'Escape' || !active.current) return;
      event.preventDefault();
      event.stopPropagation();
      finish(true);
    }
    function lost(event: globalThis.PointerEvent) {
      if (active.current?.pointer === event.pointerId) finish(true);
    }
    document.addEventListener('keydown', cancel, true);
    document.addEventListener('lostpointercapture', lost, true);
    return () => {
      document.removeEventListener('keydown', cancel, true);
      document.removeEventListener('lostpointercapture', lost, true);
    };
  }, []);

  function start(event: PointerEvent<HTMLElement>, item: ScheduledTask) {
    if (!enabled || active.current || !event.isPrimary || event.button !== 0 || event.ctrlKey || event.pointerType === 'touch') return;
    active.current = { pointer: event.pointerId, x: event.clientX, y: event.clientY, item, moved: false };
    event.currentTarget.setPointerCapture(event.pointerId);
  }

  function resolveDay(event: PointerEvent<HTMLElement>) {
    const drag = active.current;
    if (!drag || event.pointerId !== drag.pointer) return;
    drag.moved ||= Math.hypot(event.clientX - drag.x, event.clientY - drag.y) >= 4;
    if (!enabled) return { drag, day: undefined };
    const hitElements = typeof document.elementsFromPoint === 'function'
      ? document.elementsFromPoint(event.clientX, event.clientY)
      : [document.elementFromPoint(event.clientX, event.clientY)].filter((el): el is Element => el !== null);
    return { drag, day: findMonthDropDay(event.currentTarget, hitElements) };
  }

  return {
    dropDay,
    start,
    handlers: {
      onPointerDownCapture(event: PointerEvent<HTMLElement>) {
        if (event.isPrimary && event.button === 0 && !active.current) {
          suppressClick.current = false;
        }
      },
      onPointerMove(event: PointerEvent<HTMLElement>) {
        const current = resolveDay(event);
        if (!current?.drag.moved) return;
        setDropDay(current.day && current.day !== current.drag.item.task.due_date ? current.day : undefined);
      },
      onPointerUp(event: PointerEvent<HTMLElement>) {
        const current = resolveDay(event);
        if (!current) return;
        const { drag, day } = current;
        finish(drag.moved || !day);
        if (!drag.moved || !day || day === drag.item.task.due_date) return;
        // Omitting dueTime preserves any existing due_time on timed tasks and keeps date-only tasks date-only.
        onSnoozeTask?.(drag.item.task, day);
      },
      onPointerCancel(event: PointerEvent<HTMLElement>) {
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      onLostPointerCapture(event: PointerEvent<HTMLElement>) {
        if (active.current?.pointer === event.pointerId) finish(true);
      },
      onContextMenu() {
        if (active.current) finish(true);
      },
      onClickCapture(event: MouseEvent<HTMLElement>) {
        if (event.detail === 0 || !suppressClick.current) return;
        suppressClick.current = false;
        event.stopPropagation();
        event.preventDefault();
      },
    },
  };
}

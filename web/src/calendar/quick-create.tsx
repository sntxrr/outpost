import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type RefObject } from 'react';
import { X } from 'lucide-react';
import { DatePicker } from '../components/ui/date-picker';
import { IconButton } from '../components/ui/icon-button';
import { Popover } from '../components/ui/popover';
import { TimeCombobox } from '../components/ui/time-combobox';
import { clockTimeToMinutes, minutesToClockTime } from '../lib/clock-time';
import { useNarrowScreen } from './narrow';
import { formatDate, type CalendarResource, type TimeFormat } from './dates';
import { isShellNavigationEvent } from '../shell/chrome';
import {
  applyQuickStartChange,
  resolveQuickEndChange,
  validateQuickTiming,
  type QuickTimingValidationError,
} from './quick-time';
import { calendarColor } from './schedule';

/** A new event being placed on the time grid, before it is saved. */
export type CreateDraft = {
  day: string;
  /** Minutes after midnight. The end can be 1440, midnight after the day. */
  start: number;
  end: number;
  allDay: boolean;
  summary: string;
  calendar_id: string;
};

/**
 * The short event form shared by creating on the grid and editing in the
 * event popover: title, start and end, calendar and All day.
 */
export function QuickEventForm({ draft, calendars, format, pending, error, label, titleRef, pickDay = false, untouchedTiming, validateRef, onChange, onSubmit, onMore, onCancel }: {
  draft: CreateDraft;
  calendars: CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  label: string;
  titleRef: RefObject<HTMLInputElement | null>;
  /** Shows the day as a date field, for a new event that did not start on the grid. */
  pickDay?: boolean;
  /** Original timing when quick-editing an existing event so untouched zero-duration events can still save title/calendar edits. */
  untouchedTiming?: Pick<CreateDraft, 'day' | 'start' | 'end' | 'allDay'>;
  /** Optional ref populated with a pre-submit validation callback (used by click-away auto-save). */
  validateRef?: RefObject<(() => boolean) | null>;
  onChange: (draft: CreateDraft) => void;
  onSubmit: () => void;
  onMore: () => void;
  /** Shown as a Cancel button when given. */
  onCancel?: () => void;
}) {
  const fieldId = useId();
  const dateId = `${fieldId}-date`;
  const dateLabelId = `${fieldId}-date-label`;
  const startId = `${fieldId}-start`;
  const endId = `${fieldId}-end`;
  const timingErrorId = `${fieldId}-timing-error`;
  const startTimeWrapRef = useRef<HTMLDivElement>(null);
  const endTimeWrapRef = useRef<HTMLDivElement>(null);
  const startValidRef = useRef(true);
  const endValidRef = useRef(true);
  const [timingError, setTimingError] = useState<QuickTimingValidationError | undefined>();
  // Track desired duration independently from midnight clamping so moving Start
  // near midnight (e.g. 10:00 PM -> 11:30 PM -> 11:45 PM -> 8:00 PM) restores
  // the user's intended length instead of shrinking to 15 minutes.
  const desiredDurationRef = useRef<number>(draft.end > draft.start ? draft.end - draft.start : 60);
  const lastOwnRangeRef = useRef<{ start: number; end: number }>({ start: draft.start, end: draft.end });
  const calendar = calendars.find(({ id }) => id === draft.calendar_id);
  const update = (change: Partial<CreateDraft>) => onChange({ ...draft, ...change });

  useEffect(() => {
    if (draft.start !== lastOwnRangeRef.current.start || draft.end !== lastOwnRangeRef.current.end) {
      lastOwnRangeRef.current = { start: draft.start, end: draft.end };
      if (draft.end > draft.start) {
        desiredDurationRef.current = draft.end - draft.start;
      }
    }
  }, [draft.start, draft.end]);

  useEffect(() => {
    if (draft.allDay) {
      startValidRef.current = true;
      endValidRef.current = true;
      setTimingError(undefined);
    } else if (timingError && !validateQuickTiming(draft)) {
      setTimingError(undefined);
    }
  }, [draft.allDay, draft.start, draft.end, timingError]);

  function setStart(start: number) {
    const next = applyQuickStartChange(start, desiredDurationRef.current);
    if (!next) return;
    lastOwnRangeRef.current = next;
    update(next);
  }

  function setEnd(end: number) {
    const next = resolveQuickEndChange(end, draft.start);
    if (next > draft.start) {
      desiredDurationRef.current = next - draft.start;
    }
    lastOwnRangeRef.current = { start: draft.start, end: next };
    update({ end: next });
  }

  const timingUnchanged = Boolean(
    untouchedTiming
    && draft.day === untouchedTiming.day
    && draft.allDay === untouchedTiming.allDay
    && draft.start === untouchedTiming.start
    && draft.end === untouchedTiming.end,
  );

  function validateBeforeSubmit(): boolean {
    if (!draft.allDay && !startValidRef.current) {
      startTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      return false;
    }
    if (!draft.allDay && !endValidRef.current) {
      endTimeWrapRef.current?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
      return false;
    }
    if (!timingUnchanged) {
      const issue = validateQuickTiming(draft);
      if (issue) {
        setTimingError(issue);
        const wrap = issue.field === 'start' ? startTimeWrapRef.current : endTimeWrapRef.current;
        wrap?.querySelector<HTMLInputElement>('input.time-combobox-input')?.focus();
        return false;
      }
    }
    setTimingError(undefined);
    return true;
  }

  useLayoutEffect(() => {
    if (!validateRef) return;
    validateRef.current = validateBeforeSubmit;
    return () => {
      if (validateRef.current === validateBeforeSubmit) validateRef.current = null;
    };
  });

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    if (!validateBeforeSubmit()) return;
    onSubmit();
  }

  const startClock = minutesToClockTime(draft.start);
  const endClock = minutesToClockTime(draft.end, { allowMidnightEnd: true });

  return (
    <form onSubmit={submit} aria-busy={pending}>
      <fieldset disabled={pending} className="calendar-event-fields" aria-label={label}>
        <label>Event title
          <input ref={titleRef} required value={draft.summary} maxLength={255} placeholder="New event" enterKeyHint="done"
            onChange={(event) => update({ summary: event.currentTarget.value })} />
        </label>
        {pickDay ? (
          <div className="calendar-field">
            <label id={dateLabelId} htmlFor={dateId}>Date</label>
            <DatePicker
              id={dateId}
              labelledBy={dateLabelId}
              popoverLabel="Choose date"
              value={draft.day}
              disabled={pending}
              size="compact"
              testID="calendar-quick-date"
              onChange={(nextDay) => {
                if (nextDay) update({ day: nextDay });
              }}
            />
          </div>
        ) : <p className="calendar-quick-day">{formatDate(draft.day, { weekday: 'long', month: 'long', day: 'numeric' })}</p>}
        {!draft.allDay && <div className="calendar-quick-times">
          <div ref={startTimeWrapRef} className="calendar-field">
            <label htmlFor={startId}>Start</label>
            <TimeCombobox
              id={startId}
              popupLabel="Start time options"
              value={startClock}
              timeFormat={format}
              stepMinutes={30}
              required
              disabled={pending}
              invalid={timingError?.field === 'start'}
              describedBy={timingError?.field === 'start' ? timingErrorId : undefined}
              size="compact"
              testID="calendar-quick-start"
              onValidityChange={(valid) => { startValidRef.current = valid; }}
              onChange={(next) => {
                const parsed = clockTimeToMinutes(next);
                if (parsed !== undefined) setStart(parsed);
              }}
            />
          </div>
          <span className="calendar-quick-times-sep" aria-hidden="true">–</span>
          <div ref={endTimeWrapRef} className="calendar-field">
            <label htmlFor={endId}>End</label>
            <TimeCombobox
              id={endId}
              popupLabel="End time options"
              value={endClock}
              timeFormat={format}
              stepMinutes={15}
              referenceMinutes={draft.start}
              showDuration
              allowMidnightEnd
              required
              disabled={pending}
              invalid={timingError?.field === 'end'}
              describedBy={timingError?.field === 'end' ? timingErrorId : undefined}
              size="compact"
              testID="calendar-quick-end"
              onValidityChange={(valid) => { endValidRef.current = valid; }}
              onChange={(next) => {
                const parsed = clockTimeToMinutes(next, { allowMidnightEnd: true });
                if (parsed !== undefined) setEnd(parsed);
              }}
            />
          </div>
        </div>}
        {timingError && (
          <p id={timingErrorId} className="calendar-event-error" role="alert" data-testid="calendar-quick-timing-error">
            {timingError.message}
          </p>
        )}
        <div className="calendar-quick-row">
          <label className="calendar-quick-calendar">
            <span className="calendar-swatch" style={calendarColor(calendar?.color ?? 'transparent')} aria-hidden="true" />
            <span className="sr-only">Calendar</span>
            <select value={draft.calendar_id} onChange={(event) => update({ calendar_id: event.currentTarget.value })}>
              {calendars.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
            </select>
          </label>
          <label className="calendar-event-all-day">
            <input type="checkbox" checked={draft.allDay} onChange={(event) => update({ allDay: event.currentTarget.checked })} /> All day
          </label>
        </div>
        {error && <p role="alert">{error}</p>}
        <div className="calendar-event-actions">
          <button className="secondary-button" type="button" onClick={onMore}>More options</button>
          {onCancel && <button className="secondary-button" type="button" onClick={onCancel}>Cancel</button>}
          <button className="primary-button" type="submit">Save</button>
        </div>
      </fieldset>
    </form>
  );
}

/**
 * The popover beside a draft on the time grid, or a bottom sheet on a phone.
 * Enter saves, Escape cancels, and clicking away keeps a titled draft as an
 * event and drops an untitled one.
 */
export function QuickCreate({ draft, calendars, format, pending, error, showDay = false, anchor, onChange, onSave, onCancel, onMore }: {
  draft: CreateDraft;
  calendars: CalendarResource[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  showDay?: boolean;
  anchor?: HTMLElement | null;
  onChange: (draft: CreateDraft) => void;
  onSave: () => void;
  onCancel: () => void;
  onMore: () => void;
}) {
  const title = useRef<HTMLInputElement>(null);
  const validateRef = useRef<(() => boolean) | null>(null);
  const headingId = useId();
  // A saved draft hands focus to its new event; the page focuses it once it shows.
  const saved = useRef(false);
  const save = () => { saved.current = true; onSave(); };
  const narrow = useNarrowScreen();

  useLayoutEffect(() => {
    if (narrow) title.current?.focus();
  }, [narrow]);

  const resolveAnchor = useCallback(() => {
    const pad = 8;
    const target = document.querySelector<HTMLElement>('.calendar-draft')
      ?? (anchor?.isConnected ? anchor : null);
    if (!target) {
      return new DOMRect(window.innerWidth / 2 - 176, 96, 352, 0);
    }
    const rect = target.getBoundingClientRect();
    const scroller = target.closest<HTMLElement>('.calendar-time-scroll');
    const scrollerRect = scroller?.getBoundingClientRect();
    const headerHeight = scroller?.querySelector<HTMLElement>('.calendar-time-header')?.offsetHeight ?? 0;
    const minY = Math.max(pad, scrollerRect ? scrollerRect.top + headerHeight : pad);
    const maxY = Math.min(window.innerHeight - pad, scrollerRect ? scrollerRect.bottom : window.innerHeight - pad);
    const clampedTop = Math.min(Math.max(rect.top, minY), Math.max(minY, maxY - 1));
    const clampedBottom = Math.min(Math.max(rect.bottom, clampedTop + 1), maxY);
    const clampedLeft = Math.min(Math.max(rect.left, pad), Math.max(pad, window.innerWidth - pad - 1));
    const clampedRight = Math.min(Math.max(rect.right, clampedLeft + 1), window.innerWidth - pad);
    return new DOMRect(clampedLeft, clampedTop, clampedRight - clampedLeft, clampedBottom - clampedTop);
  }, [anchor, draft.day, draft.start, draft.end, draft.allDay]);

  function closed(open: boolean, reason?: string, event?: Event) {
    if (open || pending) return;
    // Clicking or focusing the Workspace Header or Navigation Rail preserves the
    // draft for cross-Pillar navigation rather than auto-saving or dropping it.
    if (isShellNavigationEvent(reason, event)) return;
    if (reason !== 'escape-key' && draft.summary.trim()) {
      if (validateRef.current && !validateRef.current()) return;
      save();
    } else {
      saved.current = false;
      onCancel();
    }
  }

  const form = <QuickEventForm label="New event" titleRef={title} validateRef={validateRef} onSubmit={save} pickDay={narrow || showDay}
    {...{ draft, calendars, format, pending, error, onChange, onMore }} />;
  if (narrow) return (
    <div
      className="calendar-event-dialog-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) closed(false, 'outside-press', event.nativeEvent);
      }}
    >
      <dialog
        open
        data-draft-editor="true"
        data-testid="calendar-quick-create"
        className="calendar-event-dialog calendar-quick-sheet"
        aria-labelledby={headingId}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && !event.defaultPrevented && !event.nativeEvent.isComposing) {
            event.preventDefault();
            closed(false, 'escape-key');
          }
        }}
      >
        <div className="calendar-quick-sheet-head">
          <h2 id={headingId}>New event</h2>
          <IconButton icon={X} label="Close" onClick={() => closed(false, 'close-press')} />
        </div>
        {form}
      </dialog>
    </div>
  );
  return (
    <Popover label="New event" open
      anchor={resolveAnchor}
      side="right" align="start" sticky collisionAvoidance={{ side: 'flip', align: 'shift' }}
      initialFocus={title} finalFocus={() => !saved.current} onOpenChange={closed} className="calendar-quick-create" testID="calendar-quick-create">
      {form}
    </Popover>
  );
}

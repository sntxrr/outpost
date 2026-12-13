import { addDays } from './dates';
import { shiftEndForStartChange, validEventDuration } from './event-timing';
import { viewerWall } from './time-zones';

export type CounterOriginalStatus = 'tentative' | 'declined';
export type CounterScope = 'occurrence' | 'series';

export interface CounterProposalSource {
  start: string;
  end?: string;
  allDay?: boolean;
}

export interface CounterProposalDraft {
  start: string;
  end: string;
  allDay: boolean;
  timezone: string;
  status: CounterOriginalStatus;
  comment: string;
  scope: CounterScope;
}

export interface CounterProposalPayload {
  start: string;
  end: string;
  all_day: boolean;
  timezone?: string;
  status: CounterOriginalStatus;
  comment?: string;
  calendar_id?: string;
  recurrence_id?: string;
}

export interface CounterProposalValidationError {
  field: 'start' | 'end';
  message: string;
}

const DEFAULT_TIMED_DURATION_MS = 3_600_000;

export function normalizeCounterWall(value: string): string {
  return value.length === 16 ? value + ':00' : value;
}

/**
 * Seeds a "Propose new time" draft from an invitation or Calendar occurrence in
 * the viewer's clock time zone, defaulting original-slot availability to Maybe.
 */
export function createCounterProposalDraft(
  source: CounterProposalSource,
  viewerZone: string,
  defaultScope: CounterScope = 'occurrence',
): CounterProposalDraft {
  const allDay = source.allDay ?? source.start.length === 10;
  if (allDay) {
    const start = source.start.slice(0, 10);
    const rawEnd = source.end ? source.end.slice(0, 10) : '';
    const end = start && rawEnd > start ? rawEnd : start ? addDays(start, 1) : '';
    return {
      start,
      end,
      allDay: true,
      timezone: viewerZone,
      status: 'tentative',
      comment: '',
      scope: defaultScope,
    };
  }
  const start = source.start ? normalizeCounterWall(viewerWall(source.start, viewerZone)) : '';
  const candidateEnd = source.end ? normalizeCounterWall(viewerWall(source.end, viewerZone)) : '';
  const end =
    start && candidateEnd && validEventDuration(start, candidateEnd, false) !== undefined
      ? candidateEnd
      : start
        ? shiftEndForStartChange('', start, start, false, DEFAULT_TIMED_DURATION_MS)
        : '';
  return {
    start,
    end,
    allDay: false,
    timezone: viewerZone,
    status: 'tentative',
    comment: '',
    scope: defaultScope,
  };
}

/** Shifts End alongside Start while preserving the proposal's duration. */
export function updateCounterDraftStart(
  current: CounterProposalDraft,
  rawStart: string,
  preservedDuration?: number,
): CounterProposalDraft {
  const nextStart = current.allDay ? rawStart : normalizeCounterWall(rawStart);
  const nextEnd = shiftEndForStartChange(
    current.start,
    current.end,
    nextStart,
    current.allDay,
    preservedDuration,
  );
  return { ...current, start: nextStart, end: nextEnd };
}

/** Updates End without mutating Start. */
export function updateCounterDraftEnd(
  current: CounterProposalDraft,
  rawEnd: string,
): CounterProposalDraft {
  return { ...current, end: current.allDay ? rawEnd : normalizeCounterWall(rawEnd) };
}

/**
 * Switches a recurring proposal between a single occurrence and the whole
 * series, resetting Start/End/All-day from the matching source while keeping
 * the user's original-slot status and note intact.
 */
export function switchCounterDraftScope(
  current: CounterProposalDraft,
  scope: CounterScope,
  source: CounterProposalSource,
  viewerZone: string,
): CounterProposalDraft {
  if (current.scope === scope) return current;
  const seeded = createCounterProposalDraft(source, viewerZone, scope);
  return {
    ...seeded,
    status: current.status,
    comment: current.comment,
  };
}

/** Converts Start and End cleanly between all-day dates and timed wall-clock values. */
export function toggleCounterDraftAllDay(
  current: CounterProposalDraft,
  allDay: boolean,
): CounterProposalDraft {
  if (current.allDay === allDay) return current;
  const startDay = current.start.slice(0, 10);
  const endDay = current.end.slice(0, 10);
  if (allDay) {
    const end = !startDay
      ? ''
      : endDay && current.end.endsWith('T00:00:00') && endDay > startDay
        ? endDay
        : addDays(endDay && endDay >= startDay ? endDay : startDay, 1);
    return { ...current, allDay: true, start: startDay, end };
  }
  const start = startDay ? startDay + 'T09:00:00' : '';
  const endDate = endDay && startDay && endDay > startDay ? addDays(endDay, -1) : startDay;
  const end = endDate ? endDate + 'T10:00:00' : '';
  return { ...current, allDay: false, start, end };
}

/** Validates the proposed start/end range before submitting. */
export function validateCounterProposal(
  draft: CounterProposalDraft,
): CounterProposalValidationError | undefined {
  if (!draft.start.trim()) {
    return {
      field: 'start',
      message: draft.allDay ? 'Choose a proposed start date.' : 'Choose a proposed start time.',
    };
  }
  if (!draft.end.trim()) {
    return {
      field: 'end',
      message: draft.allDay ? 'Choose a proposed end date.' : 'Choose a proposed end time.',
    };
  }
  if (validEventDuration(draft.start, draft.end, draft.allDay) === undefined) {
    return {
      field: 'end',
      message: draft.allDay
        ? 'The end date must be after the start date.'
        : 'The end time must be after the start time.',
    };
  }
  return undefined;
}

/** Formats the API request body for Mail and Calendar counter endpoints. */
export function buildCounterProposalPayload(
  draft: CounterProposalDraft,
  options: { calendarID?: string; recurrenceID?: string } = {},
): CounterProposalPayload {
  const comment = draft.comment.trim();
  const recurrenceID =
    options.recurrenceID && draft.scope === 'occurrence' ? options.recurrenceID : undefined;
  return {
    start: draft.allDay ? draft.start.slice(0, 10) : normalizeCounterWall(draft.start),
    end: draft.allDay ? draft.end.slice(0, 10) : normalizeCounterWall(draft.end),
    all_day: draft.allDay,
    ...(draft.allDay || !draft.timezone ? {} : { timezone: draft.timezone }),
    status: draft.status,
    ...(comment ? { comment } : {}),
    ...(options.calendarID ? { calendar_id: options.calendarID } : {}),
    ...(recurrenceID ? { recurrence_id: recurrenceID } : {}),
  };
}

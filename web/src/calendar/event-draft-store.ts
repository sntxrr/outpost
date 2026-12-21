/*
 * Shell-level in-session draft store for Calendar event creation and editing.
 *
 * Mirrors Email's docked composer store (`mail/compose/store.ts`): unsaved
 * event edits stay in memory when the User jumps to another Pillar via + New,
 * Unified Search, the Notification Bell, or the Navigation Rail, and restore
 * when returning to `/calendar` in the same session.
 *
 * Scoped by `userID` and cleared automatically on save, explicit cancel/discard,
 * sign-out, or user switch.
 */
import { create } from 'zustand';
import type { components } from '../api/schema';
import { minutesToAlarmValue, type AlarmDraft } from './alarm-units';
import { splitEditableAttendees } from './event-guests';
import type { CalendarEvent } from './dates';
import type { RecurrenceScope } from './event-mutation';
import type { GridCreateTime } from './event-timing';
import type { CreateDraft } from './quick-create';
import type { RecurrenceRule } from './recurrence-editor';

export type CalendarEventDocument = components['schemas']['CalendarEventDocument'];
export type CalendarEventLinkedEmail = components['schemas']['LinkedEmailResource'];
export type CalendarEventEditSource = Pick<CalendarEvent, 'start' | 'summary' | 'calendar_id'> &
  components['schemas']['Details'] & {
    attendee_statuses?: components['schemas']['AttendeeStatus'][] | null;
    linked_email?: CalendarEventLinkedEmail;
  };

/** Private Outpost-only Linked Email carried in an event create/edit draft. */
export type CalendarEventLinkedEmailDraft = {
  message_id: string;
  subject: string;
  sender?: string;
  sent_at?: string;
  status?: CalendarEventLinkedEmail['status'];
};

/** What the grid's quick create carries into the full editor. */
export type CalendarCreateDetails = { summary: string; calendar_id: string; allDay: boolean };

export type CalendarDraftMode = 'quick' | 'create' | 'edit' | 'quickEdit' | 'quickCreate';

export type CalendarEventDraftFields = {
  summary: string;
  calendar_id: string;
  allDay: boolean;
  start: string;
  end: string;
  timezone: string;
  location: string;
  conference_url: string;
  url: string;
  description: string;
  availability: 'busy' | 'free';
  attendees: string[];
  hiddenSelfAttendees: string[];
  attendeeText: string;
  recurrence?: RecurrenceRule;
  alarms: AlarmDraft[];
  linkedEmail?: CalendarEventLinkedEmailDraft;
};

export interface CalendarQuickEditState {
  draft: CreateDraft;
  before: CreateDraft;
}

export interface CalendarEventDraftSession {
  /** Signed-in User that owns this draft. */
  userID: string;
  /** `'new'` when creating an event, or the existing CalendarEvent being edited. */
  selection: CalendarEvent | 'new';
  /** Active editor mode to restore when returning to Calendar. */
  mode: CalendarDraftMode;
  /** Current form values. */
  fields: CalendarEventDraftFields;
  /** Clean baseline values used for dirty detection (and PATCH diffing on edit). */
  baseline: CalendarEventDraftFields;
  /** Loaded event snapshot when editing an existing event. */
  snapshot?: CalendarEventDocument;
  /** Recurrence edit scope for recurring events. */
  scope: RecurrenceScope;
  /** Short popover edit state when `mode === 'quickEdit'`. */
  quick?: CalendarQuickEditState;
  /** Grid / phone quick-create state when `mode === 'quickCreate'`. */
  quickCreate?: CalendarQuickEditState;
  /** Original grid time range if started from the time grid. */
  createTime?: GridCreateTime;
  /** Original quick-create details if expanded from the time grid. */
  createDetails?: CalendarCreateDetails;
  /** True when the User has unsaved edits differing from `baseline`. */
  dirty: boolean;
}

export function createCalendarDraftFields(
  date: string,
  calendarID: string,
  timezone: string,
  event?: CalendarEventEditSource,
  alarmSource = event,
  linkedEmailSource?: CalendarEventLinkedEmail,
  attendeeStatuses = event?.attendee_statuses,
): CalendarEventDraftFields {
  const allDay = event?.start.length === 10;
  const linked = linkedEmailSource ?? event?.linked_email ?? alarmSource?.linked_email;
  const { guests, hiddenSelf } = splitEditableAttendees(event?.attendees, attendeeStatuses);
  return {
    summary: event?.summary ?? '',
    calendar_id: event?.calendar_id ?? calendarID,
    allDay,
    start: event?.wall_start || date + 'T09:00:00',
    end: event?.wall_end ?? '',
    timezone: !event || allDay ? timezone : event.timezone ?? '',
    location: event?.location ?? '',
    conference_url: event?.conference_url ?? '',
    url: event?.url ?? '',
    description: event?.description ?? '',
    availability: event?.availability ?? 'busy',
    attendees: guests,
    hiddenSelfAttendees: hiddenSelf,
    attendeeText: '',
    alarms: (alarmSource?.alarm_offsets ?? []).map((alarm, index) => ({
      key: index + 1,
      position: alarm.position,
      ...minutesToAlarmValue(alarm.minutes_before),
    })),
    ...(linked ? {
      linkedEmail: {
        message_id: linked.message_id,
        subject: linked.subject,
        ...(linked.sender ? { sender: linked.sender } : {}),
        ...(linked.sent_at ? { sent_at: linked.sent_at } : {}),
        status: linked.status,
      },
    } : {}),
  };
}

export function isCalendarDraftDirty(
  fields: CalendarEventDraftFields,
  baseline: CalendarEventDraftFields,
  mode: CalendarDraftMode = 'quick',
  quick?: CalendarQuickEditState,
  quickCreate?: CalendarQuickEditState,
): boolean {
  if (mode === 'quickCreate' && quickCreate) {
    const { draft, before } = quickCreate;
    return (
      draft.summary.trim() !== '' ||
      draft.calendar_id !== before.calendar_id ||
      draft.day !== before.day ||
      draft.allDay !== before.allDay ||
      draft.start !== before.start ||
      draft.end !== before.end
    );
  }
  if (mode === 'quickEdit' && quick) {
    const { draft, before } = quick;
    return (
      draft.summary !== before.summary ||
      draft.calendar_id !== before.calendar_id ||
      draft.day !== before.day ||
      draft.allDay !== before.allDay ||
      draft.start !== before.start ||
      draft.end !== before.end
    );
  }
  return (
    fields.summary !== baseline.summary ||
    fields.calendar_id !== baseline.calendar_id ||
    fields.allDay !== baseline.allDay ||
    fields.start !== baseline.start ||
    fields.end !== baseline.end ||
    fields.timezone !== baseline.timezone ||
    fields.location !== baseline.location ||
    fields.conference_url !== baseline.conference_url ||
    fields.url !== baseline.url ||
    fields.description !== baseline.description ||
    fields.availability !== baseline.availability ||
    fields.attendeeText.trim() !== baseline.attendeeText.trim() ||
    fields.attendees.join('\n') !== baseline.attendees.join('\n') ||
    JSON.stringify(fields.recurrence ?? null) !== JSON.stringify(baseline.recurrence ?? null) ||
    JSON.stringify(fields.alarms) !== JSON.stringify(baseline.alarms) ||
    (fields.linkedEmail?.message_id ?? '') !== (baseline.linkedEmail?.message_id ?? '')
  );
}

export function createCalendarEventDraftSession(
  input: Omit<CalendarEventDraftSession, 'dirty'>,
): CalendarEventDraftSession {
  return {
    ...input,
    dirty: isCalendarDraftDirty(input.fields, input.baseline, input.mode, input.quick, input.quickCreate),
  };
}

export function isSameCalendarDraftTarget(
  a: CalendarEvent | 'new',
  b: CalendarEvent | 'new',
): boolean {
  if (a === 'new' || b === 'new') return a === b;
  return a.id === b.id && (a.recurrence_id ?? '') === (b.recurrence_id ?? '');
}

export function hasCalendarDraftForUser(
  session: CalendarEventDraftSession | null,
  userID: string,
): boolean {
  return Boolean(session && session.userID === userID && session.dirty);
}

interface CalendarEventDraftState {
  session: CalendarEventDraftSession | null;
  setSession: (session: CalendarEventDraftSession) => void;
  updateSession: (
    userID: string,
    updater: (current: CalendarEventDraftSession) => CalendarEventDraftSession,
  ) => void;
  clear: (userID?: string) => void;
  clearIfClean: (userID: string) => void;
}

export const useCalendarEventDraft = create<CalendarEventDraftState>((set) => ({
  session: null,
  setSession: (session) => set({
    session: {
      ...session,
      dirty: isCalendarDraftDirty(session.fields, session.baseline, session.mode, session.quick, session.quickCreate),
    },
  }),
  updateSession: (userID, updater) => set((state) => {
    if (!state.session || state.session.userID !== userID) return state;
    const next = updater(state.session);
    return {
      session: {
        ...next,
        dirty: isCalendarDraftDirty(next.fields, next.baseline, next.mode, next.quick, next.quickCreate),
      },
    };
  }),
  clear: (userID) => set((state) => {
    if (!state.session) return state;
    if (userID !== undefined && state.session.userID !== userID) return state;
    return { session: null };
  }),
  clearIfClean: (userID) => set((state) => {
    if (!state.session || state.session.userID !== userID || state.session.dirty) return state;
    return { session: null };
  }),
}));

import {
  defineContextMenuActions,
  type ContextMenuEntry,
} from '../components/ui/context-menu-rules';
import { isSoloCalendarEvent, type EventGuestSummary } from './event-guests';
import type { CalendarEvent, CalendarResource } from './dates';
import { findMeetingLink, linkHost, type EventLinkSources, type MeetingLink } from './links';

/** Initial action triggered when opening EventDialog directly (double-click, Delete key, or right-click). */
export type EventStartAction = 'edit' | 'duplicate' | 'delete';

export type AttendeeParticipation = 'accepted' | 'tentative' | 'declined' | 'needs_action';
export type EventResponseStatus = Exclude<AttendeeParticipation, 'needs_action'>;
export type EventResponseScope = 'occurrence' | 'series';

export interface EventResponseBody {
  status: EventResponseStatus;
  scope?: EventResponseScope;
  recurrence_id?: string;
}

/**
 * True when answering an invitation must ask whether to answer
 * "This event only" or "All events" (never "This and following").
 */
export function needsRecurringResponseScope(
  event: { recurring: boolean },
  recurrenceID?: string,
): boolean {
  return Boolean(event.recurring && recurrenceID);
}

/**
 * Builds the POST /api/v1/calendar/events/{id}/response request body.
 * Series and non-recurring answers omit recurrence_id because the backend
 * rejects recurrence_id unless scope is 'occurrence'.
 */
export function buildEventResponseBody(
  status: EventResponseStatus,
  scope?: EventResponseScope,
  recurrenceID?: string,
): EventResponseBody {
  if (scope === 'occurrence' && recurrenceID) {
    return { status, scope: 'occurrence', recurrence_id: recurrenceID };
  }
  if (scope === 'series') {
    return { status, scope: 'series' };
  }
  return { status };
}

/** Human-readable badge label for an attendee's participation status. */
export function attendeeStatusLabel(status: AttendeeParticipation): string {
  switch (status) {
    case 'accepted':
      return 'Accepted';
    case 'tentative':
      return 'Maybe';
    case 'declined':
      return 'Declined';
    case 'needs_action':
      return 'Pending';
  }
}

export interface CalendarEventActionRules {
  readOnly: boolean;
  recurring: boolean;
  hasWritableCalendar: boolean;
  canOpen: boolean;
  canEdit: boolean;
  canDuplicate: boolean;
  canDelete: boolean;
  canMove: boolean;
  moveTargets: CalendarResource[];
  /** Label used inside EventDialog and its ⋯ menu (e.g. "Duplicate event", "Duplicate series", "Copy to Calendar"). */
  duplicateLabel: string;
  /** Compact label used inside the right-click context menu ("Duplicate", "Duplicate series", "Copy to Calendar"). */
  duplicateShortLabel: string;
  exportLabel: string;
  meetingLink?: MeetingLink;
  joinHost?: string;
}

export interface CalendarEventMenuTarget {
  rules: CalendarEventActionRules;
  busy: boolean;
  onOpen: () => void;
  onEdit: () => void;
  onDuplicate: () => void;
  onAddToTasksNew: () => void;
  onAddToTasksExisting: () => void;
  onDelete: () => void;
}

export interface CalendarSlotMenuTarget {
  canCreate: boolean;
  busy: boolean;
  onCreate: () => void;
}

/** Returns calendars the current user can create or edit events in. */
export function getWritableCalendars(calendars: readonly CalendarResource[]): CalendarResource[] {
  return calendars.filter((calendar) => !calendar.read_only);
}

/**
 * Picks the User's Default Calendar when it is writable, otherwise falls back
 * to the first visible writable calendar, then any writable calendar.
 */
export function getDefaultCalendarID(
  calendars: readonly CalendarResource[],
  preferredID?: string,
): string {
  const writable = getWritableCalendars(calendars);
  if (preferredID) {
    const preferred = writable.find((calendar) => calendar.id === preferredID);
    if (preferred) return preferred.id;
  }
  return writable.find((calendar) => !calendar.hidden)?.id ?? writable[0]?.id ?? '';
}

/** Returns local, writable calendars that can save emailed invitations. */
export function getInvitationCalendars(calendars: readonly CalendarResource[]): CalendarResource[] {
  return calendars.filter((calendar) => !calendar.read_only && !calendar.sync_connection_id);
}

/**
 * Resolves the calendar for answering an emailed invitation:
 * 1. Explicit pick for this message (if eligible)
 * 2. User's Default Calendar (if writable and local)
 * 3. Last picked invitation calendar (if writable and local)
 * 4. First local writable calendar
 */
export function resolveInvitationCalendarID(
  calendars: readonly CalendarResource[],
  options: { picked?: string; defaultID?: string; lastPickedID?: string } = {},
): string {
  const choices = getInvitationCalendars(calendars);
  for (const candidate of [options.picked, options.defaultID, options.lastPickedID]) {
    if (candidate && choices.some((calendar) => calendar.id === candidate)) {
      return candidate;
    }
  }
  return choices[0]?.id ?? '';
}

/** True when the calendar holding this event is read-only or not among writable calendars. */
export function isCalendarEventReadOnly(
  calendarID: string,
  calendars: readonly CalendarResource[],
): boolean {
  return !calendars.some((calendar) => calendar.id === calendarID && !calendar.read_only);
}

/** Shared duplicate / copy wording for writable, read-only, and recurring events. */
export function duplicateActionLabel(
  { readOnly, recurring }: { readOnly: boolean; recurring: boolean },
  style: 'dialog' | 'short' = 'dialog',
): string {
  if (readOnly) {
    return recurring ? 'Copy series to Calendar' : 'Copy to Calendar';
  }
  if (recurring) {
    return 'Duplicate series';
  }
  return style === 'short' ? 'Duplicate' : 'Duplicate event';
}

/** Shared export wording for plain and recurring events. */
export function exportActionLabel(recurring: boolean): string {
  return recurring ? 'Export series' : 'Export event';
}

/**
 * Solo events with no external guests, no received-invitation participation,
 * and no following tasks delete immediately with an Undo toast; recurring
 * events ask for scope, invitations confirm first, and events with following
 * tasks ask whether to keep or delete them.
 */
export function canDeleteEventImmediately(
  event: EventGuestSummary & {
    recurring: boolean;
    following_task_count?: number;
  },
  extraSelfEmails?: readonly string[],
): boolean {
  return !event.recurring && isSoloCalendarEvent(event, extraSelfEmails) && !(event.following_task_count && event.following_task_count > 0);
}

/** Whether EventDialog may enter `action` given the event's read-only and calendar-availability rules. */
export function canStartEventAction(
  action: EventStartAction,
  rules: Pick<CalendarEventActionRules, 'readOnly' | 'hasWritableCalendar'>,
): boolean {
  if (action === 'duplicate') return rules.hasWritableCalendar;
  return !rules.readOnly;
}

/**
 * Computes the complete set of action rules, labels, and meeting-link metadata
 * for a Calendar event so EventDialog and the right-click ContextMenu never diverge.
 */
export function getCalendarEventActionRules({
  event,
  calendars,
  stale = false,
  pending = false,
  linkSources,
}: {
  event: Pick<CalendarEvent, 'calendar_id' | 'recurring'>;
  calendars: readonly CalendarResource[];
  stale?: boolean;
  pending?: boolean;
  linkSources?: EventLinkSources;
}): CalendarEventActionRules {
  const writable = getWritableCalendars(calendars);
  const readOnly = isCalendarEventReadOnly(event.calendar_id, calendars);
  const recurring = event.recurring;
  const hasWritableCalendar = writable.length > 0;
  const moveTargets = writable.filter((calendar) => calendar.id !== event.calendar_id);
  const meetingLink = linkSources ? findMeetingLink(linkSources) : undefined;
  const joinHost = meetingLink ? linkHost(meetingLink.href) : undefined;

  return {
    readOnly,
    recurring,
    hasWritableCalendar,
    canOpen: !pending,
    canEdit: !readOnly && !stale && !pending,
    canDuplicate: hasWritableCalendar && !pending,
    canDelete: !readOnly && !stale && !pending,
    canMove: !readOnly && !stale && !pending && moveTargets.length > 0,
    moveTargets,
    duplicateLabel: duplicateActionLabel({ readOnly, recurring }, 'dialog'),
    duplicateShortLabel: duplicateActionLabel({ readOnly, recurring }, 'short'),
    exportLabel: exportActionLabel(recurring),
    meetingLink,
    joinHost,
  };
}

/**
 * Shared declarative action table for right-clicking a Calendar event.
 * Join meeting is rendered alongside this list as a safe external MenuLinkItem
 * so it retains native link semantics (`href`, `target="_blank"`, `rel="noopener noreferrer"`).
 */
export const calendarEventContextActions: readonly ContextMenuEntry<CalendarEventMenuTarget>[] =
  defineContextMenuActions<CalendarEventMenuTarget>([
    {
      id: 'open',
      label: 'Open',
      scope: 'single',
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onOpen(),
    },
    {
      id: 'edit',
      label: 'Edit',
      scope: 'single',
      visible: ({ target }) => !target.rules.readOnly,
      disabled: ({ target }) => target.busy || !target.rules.canEdit,
      onSelect: ({ target }) => target.onEdit(),
    },
    {
      id: 'duplicate',
      label: ({ target }) => target.rules.duplicateShortLabel,
      scope: 'single',
      visible: ({ target }) => target.rules.hasWritableCalendar,
      disabled: ({ target }) => target.busy || !target.rules.canDuplicate,
      onSelect: ({ target }) => target.onDuplicate(),
    },
    {
      id: 'add-to-tasks-new',
      label: 'Add to Tasks: New task',
      scope: 'single',
      separatorBefore: true,
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onAddToTasksNew(),
    },
    {
      id: 'add-to-tasks-existing',
      label: 'Add to a task…',
      scope: 'single',
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onAddToTasksExisting(),
    },
    {
      id: 'delete',
      label: 'Move to Trash',
      scope: 'single',
      tone: 'danger',
      separatorBefore: true,
      visible: ({ target }) => !target.rules.readOnly,
      disabled: ({ target }) => target.busy || !target.rules.canDelete,
      onSelect: ({ target }) => target.onDelete(),
    },
  ]);

/** Shared declarative action table for right-clicking an empty Calendar time slot or month day. */
export const calendarSlotContextActions: readonly ContextMenuEntry<CalendarSlotMenuTarget>[] =
  defineContextMenuActions<CalendarSlotMenuTarget>([
    {
      id: 'new-event',
      label: 'New event',
      scope: 'any',
      visible: ({ target }) => target.canCreate,
      disabled: ({ target }) => target.busy,
      onSelect: ({ target }) => target.onCreate(),
    },
  ]);

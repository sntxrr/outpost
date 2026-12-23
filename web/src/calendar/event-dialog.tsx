import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { ArrowLeft, Ellipsis, Link2, Mail, MapPin, Pencil, Trash2, X } from 'lucide-react';
import { useQuery } from '@tanstack/react-query';
import { Link } from '@tanstack/react-router';
import { apiClient } from '../api/client';
import { requireData } from '../api/result';
import type { components } from '../api/schema';
import { addDays, eventRange, formatDate, formatMinutes, wallMinutes, type CalendarEvent, type CalendarResource, type TimeFormat } from './dates';
import { ConfirmDialog } from '../components/ui/confirm-dialog';
import { DatePicker } from '../components/ui/date-picker';
import { IconButton } from '../components/ui/icon-button';
import { Menu, MenuItem, MenuLinkItem, MenuSeparator, MenuTrigger } from '../components/ui/menu';
import { Popover } from '../components/ui/popover';
import { Sheet } from '../components/ui/sheet';
import { TimeCombobox } from '../components/ui/time-combobox';
import { clockTimeToMinutes } from '../lib/clock-time';
import { PHONE_OVERLAY_CLASSES, usePhoneNativeDialog } from '../components/ui/use-phone-native-dialog';
import { useIsPhone } from '../lib/phone';
import { createPhoneCreateBaseline, resolveEventDialogBackAction } from './event-back-action';
import { QuickEventForm, type CreateDraft } from './quick-create';
import { wallTime } from './quick-time';
import { calendarColor } from './schedule';
import { TimeZoneField } from './time-zone-field';
import { convertWall, viewerWall, zoneLabel } from './time-zones';
import { changeEventTiming, getCalendarEvent, patchCalendarEvent, type RecurrenceScope } from './event-mutation';
import {
  allDayEndToExclusive,
  allDayEndToInclusive,
  shiftEndForStartChange,
  toggleEventAllDay,
  validEventDuration,
  validateEventDraftTiming,
  type EventTimingValidationError,
  type GridCreateTime,
  type GridTimeChange,
  type RememberedTimedClock,
} from './event-timing';
import {
  splitWallDateTime,
  updateTimedEndDate,
  updateTimedEndTime,
  updateTimedStartDate,
  updateTimedStartTime,
} from './wall-fields';
import type { PendingDelete } from './pending-deletes';
import type { LinkedEmailSeed } from '../shell/create-actions';

import { AlarmEditor, alarmDraftToMinutes, formatAlarmOffset } from './alarm-editor';
import { AttendeeField } from './attendee-field';
import {
  addAttendees,
  filterExternalAttendees,
  isReceivedInvitation,
  mergeAttendeesForPatch,
  resolveReadOnlyGuestList,
  selfEmailSet,
  splitAddresses,
} from './attendees';
import { CounterProposalForm } from './counter-proposal-form';
import type { CounterProposalPayload, CounterProposalSource } from './counter-proposal';
import { EventUrlText, JoinMeetingButton, LinkedText } from './event-links';
import { safeHttpURL } from './links';
import {
  attendeeStatusLabel,
  buildEventResponseBody,
  canDeleteEventImmediately,
  canStartEventAction,
  duplicateActionLabel,
  getCalendarEventActionRules,
  getDefaultCalendarID,
  getWritableCalendars,
  needsRecurringResponseScope,
  type EventResponseScope,
  type EventResponseStatus,
  type EventStartAction,
} from './event-actions';
import { RecurrenceEditor, type RecurrenceRule } from './recurrence-editor';
import { ComposeLink, ComposeLinks } from '../mail/people/compose-link';
import { calendarNotificationTarget, useReportOpenNotificationTarget } from '../notifications/web-push';
import { defaultSender, invitationPlan, InvitationStep, NoSenderNotice, planIsEmpty, planRecipients, useInvitationSenders, type InvitationPlan } from './invitation-step';
import { isShellNavigationEvent } from '../shell/chrome';
import { AddToTasksMenu, type AddToTasksQuickAddExtra } from '../tasks/add-to-tasks';
import { buildEventFollowQuickAddExtra, deleteEventWithFollowingTasksLabel } from '../tasks/follow';
import { LinkedTasksList } from '../tasks/linked-tasks';
import { openTaskDialog } from '../workbench/workbench-store';
import {
  createCalendarDraftFields,
  createCalendarEventDraftSession,
  hasCalendarDraftForUser,
  isCalendarDraftDirty,
  isSameCalendarDraftTarget,
  useCalendarEventDraft,
  type CalendarCreateDetails,
  type CalendarDraftMode,
  type CalendarEventDraftFields,
  type CalendarEventDraftSession,
  type CalendarEventEditSource,
} from './event-draft-store';

type EventDocument = components['schemas']['CalendarEventDocument'];
const editorTitles = {
  quick: 'New event', create: 'Event options', edit: 'Edit event', quickEdit: 'Edit event', duplicate: 'Duplicate event', delete: 'Move event to Trash?',
};
type Mode = keyof typeof editorTitles | 'details' | 'editScope' | 'respondScope' | 'invite';

/** What the grid's quick create carries into the full editor. */
export type CreateDetails = CalendarCreateDetails;
type SavingMode = 'quick' | 'create' | 'edit' | 'delete';
// Changes attendees are told about: when, where, what, and who.
const noticedChanges = ['summary', 'start', 'end', 'timezone', 'location', 'conference_url', 'url', 'recurrence', 'attendees'];
const scopeOptions: [RecurrenceScope, string][] = [
  ['occurrence', 'This occurrence'],
  ['following', 'This and following occurrences'],
  ['series', 'Entire series'],
];

function RecurrenceScopeField({ scope, onChange, seriesLocked }: {
  scope: RecurrenceScope;
  onChange: (scope: RecurrenceScope) => void;
  seriesLocked?: boolean;
}) {
  return (
    <fieldset className="calendar-recurrence-scope">
      <legend>Apply to</legend>
      {scopeOptions.map(([value, label]) => (
        <label className="calendar-event-all-day" key={value}>
          <input type="radio" name="recurrence-scope" value={value} checked={scope === value}
            disabled={value === 'series' && seriesLocked} onChange={() => onChange(value)} />
          {label}
        </label>
      ))}
    </fieldset>
  );
}
type Draft = CalendarEventDraftFields;
type EventEditSource = CalendarEventEditSource;

function initialDraft(
  date: string,
  calendar: string,
  timezone: string,
  event?: EventEditSource,
  alarmSource = event,
  linkedEmailSource?: EventDocument['linked_email'],
  attendeeStatuses = event?.attendee_statuses,
): Draft {
  return createCalendarDraftFields(date, calendar, timezone, event, alarmSource, linkedEmailSource, attendeeStatuses);
}

function isCalendarDraftMode(mode: Mode): mode is Exclude<CalendarDraftMode, 'quickCreate'> {
  return mode === 'quick' || mode === 'create' || mode === 'edit' || mode === 'quickEdit';
}

function payload(draft: Draft, original?: Draft, originalAttendeeOrder?: readonly string[] | null) {
  const visibleGuests = addAttendees(draft.attendees, splitAddresses(draft.attendeeText), draft.hiddenSelfAttendees);
  const attendees = mergeAttendeesForPatch(visibleGuests, draft.hiddenSelfAttendees, originalAttendeeOrder);
  const originalAttendees = original
    ? mergeAttendeesForPatch(original.attendees, original.hiddenSelfAttendees, originalAttendeeOrder)
    : undefined;
  const alarmOffsets = draft.alarms.map(({ position, value, unit }) => ({
    position,
    minutes_before: alarmDraftToMinutes({ value, unit }),
  }));
  const originalAlarmOffsets = original?.alarms.map(({ position, value, unit }) => ({
    position,
    minutes_before: alarmDraftToMinutes({ value, unit }),
  }));
  const alarmsChanged = !original
    ? alarmOffsets.length > 0
    : JSON.stringify(alarmOffsets) !== JSON.stringify(originalAlarmOffsets);
  return {
    ...(alarmsChanged ? { alarm_offsets: alarmOffsets } : {}),
    ...(!original || original.calendar_id !== draft.calendar_id ? { calendar_id: draft.calendar_id } : {}),
    ...(!original || original.summary !== draft.summary ? { summary: draft.summary.trim() } : {}),
    ...(!original || original.start !== draft.start ? { start: draft.start } : {}),
    ...(!original || original.end !== draft.end ? { end: draft.end } : {}),
    ...(!original || original.timezone !== draft.timezone || original.allDay !== draft.allDay
      ? { timezone: draft.allDay ? '' : draft.timezone } : {}),
    ...(!original || original.location !== draft.location ? { location: draft.location } : {}),
    ...(!original || original.conference_url !== draft.conference_url ? { conference_url: draft.conference_url } : {}),
    ...(!original || original.url !== draft.url ? { url: draft.url } : {}),
    ...(!original || original.description !== draft.description ? { description: draft.description } : {}),
    ...(!original || original.availability !== draft.availability ? { availability: draft.availability } : {}),
    ...(!original || originalAttendees!.join('\n') !== attendees.join('\n') ? { attendees } : {}),
    ...(draft.recurrence ? { recurrence: draft.recurrence } : {}),
  };
}

function linkedEmailPatch(draft: Draft, original?: Draft): { linked_email_id?: string | null } {
  const origID = original?.linkedEmail?.message_id ?? '';
  const nextID = draft.linkedEmail?.message_id ?? '';
  if (!original) {
    return nextID ? { linked_email_id: nextID } : {};
  }
  if (origID === nextID) return {};
  return { linked_email_id: nextID || null };
}

function normalizeWall(value: string) {
  return value.length === 16 ? value + ':00' : value;
}

function detailTime(value: string, format: TimeFormat, zone?: string) {
  const day = formatDate(value.slice(0, 10), { dateStyle: 'medium' });
  if (value.length === 10) return day;
  return [day, formatMinutes(wallMinutes(value), format), zone].filter(Boolean).join(' · ');
}

type Answer = EventResponseStatus;

const answers: { status: Answer; label: string }[] = [
  { status: 'accepted', label: 'Accept' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'Decline' },
];

function respondScopeTitle(status?: Answer) {
  switch (status) {
    case 'accepted':
      return 'Accept recurring event';
    case 'tentative':
      return 'Answer Maybe to recurring event';
    case 'declined':
      return 'Decline recurring event';
    default:
      return 'Answer recurring event';
  }
}

/**
 * The synced account's or email recipient's answer to an invitation.
 */
function InvitationResponse({
  event,
  source,
  seriesSource,
  timezone,
  recurrenceID,
  pending,
  proposing,
  onProposingChange,
  statusMessage,
  respond,
  counter,
  buttonRef,
  proposeButtonRef,
}: {
  event: EventDocument;
  source: CounterProposalSource;
  seriesSource?: CounterProposalSource;
  timezone: string;
  recurrenceID?: string;
  pending: boolean;
  proposing: boolean;
  onProposingChange: (open: boolean) => void;
  statusMessage?: string;
  respond: (status: Answer) => void;
  counter: (payload: CounterProposalPayload) => void;
  buttonRef?: (status: Answer, element: HTMLButtonElement | null) => void;
  proposeButtonRef?: (element: HTMLButtonElement | null) => void;
}) {
  const id = useId();
  const isPhone = useIsPhone();
  const [counterDirty, setCounterDirty] = useState(false);
  const counterFormID = `${id}-counter-form`;
  const counterBlockedID = `${id}-counter-blocked`;
  const localProposeButtonRef = useRef<HTMLButtonElement | null>(null);
  const asksScope = needsRecurringResponseScope(event, recurrenceID);
  const showCounterButton = event.can_counter || Boolean(event.counter_blocked_reason);
  const showCounterForm = proposing && event.can_counter;
  const blockedNote = !event.can_counter ? event.counter_blocked_reason : undefined;

  useEffect(() => {
    if (!showCounterForm) setCounterDirty(false);
  }, [showCounterForm]);

  const counterForm = (
    <CounterProposalForm
      key={`${event.etag}:${recurrenceID ?? ''}`}
      id={counterFormID}
      hideHeading={isPhone}
      onDirtyChange={isPhone ? setCounterDirty : undefined}
      source={source}
      seriesSource={seriesSource}
      timezone={timezone}
      recurrenceID={asksScope ? recurrenceID : undefined}
      allowScopeChoice={asksScope}
      pending={pending}
      onSubmit={counter}
      onCancel={() => {
        onProposingChange(false);
        localProposeButtonRef.current?.focus();
      }}
    />
  );

  return <div className="calendar-event-response">
    <p id={id} className="calendar-event-response-label">
      {event.participation === 'needs_action' ? 'You have not answered this invitation.' : 'Your answer'}
      {event.recurring && !asksScope && ' · applies to every occurrence'}
    </p>
    <div role="group" aria-labelledby={id} className="calendar-event-response-actions">
      {answers.map(({ status, label }) => <button key={status} ref={(element) => buttonRef?.(status, element)} type="button" className="secondary-button"
        aria-pressed={event.participation === status} aria-disabled={pending || undefined}
        onClick={() => { if (!pending && (asksScope || event.participation !== status)) respond(status); }}>{label}</button>)}
      {showCounterButton && (
        <button
          ref={(element) => {
            localProposeButtonRef.current = element;
            proposeButtonRef?.(element);
          }}
          type="button"
          className="secondary-button"
          aria-expanded={showCounterForm}
          aria-controls={showCounterForm ? counterFormID : undefined}
          aria-disabled={pending || !event.can_counter || undefined}
          aria-describedby={blockedNote ? counterBlockedID : undefined}
          data-blocked={!pending && !event.can_counter ? 'true' : undefined}
          onClick={() => {
            if (!pending && event.can_counter) {
              onProposingChange(!proposing);
            }
          }}
        >
          Propose new time
        </button>
      )}
    </div>
    {showCounterForm && (
      isPhone ? (
        <Sheet
          title="Propose new time"
          testID="calendar-counter-proposal-sheet"
          phoneForm="sheet"
          dirty={pending || counterDirty ? true : undefined}
          close={() => {
            if (pending) return false;
            onProposingChange(false);
            localProposeButtonRef.current?.focus();
          }}
        >
          {counterForm}
        </Sheet>
      ) : counterForm
    )}
    {blockedNote && (
      <p id={counterBlockedID} className="calendar-event-counter-note" data-testid="calendar-event-counter-blocked">
        {blockedNote}
      </p>
    )}
    {statusMessage && (
      <p className="calendar-event-counter-status" role="status" data-testid="calendar-event-counter-status">
        {statusMessage}
      </p>
    )}
  </div>;
}

export function EventDialog({ selection, createTime, createDetails, timeChange, anchor, startAction, restoredDraft, seedTitle, seedDescription, seedLinkedEmail, seedAllDay, seedTimezone, seedUrl, seedLocation, seedInferred, confirmingReplace, addToTasksExtra, userID, calendars, defaultCalendarID, preferencesSettled = true, date, timezone, timeZones,
  format, pending, error, onClose, onDraftEditorOpenChange, onSaved, onResponded, onDelete, save, retryKey }: {
  selection: CalendarEvent | 'new';
  /** The event card or row it opened from; its popover sits beside it. */
  anchor?: HTMLElement | null;
  /** Opens straight into editing (a double-click), duplicating, or deleting (the Delete key or context menu). */
  startAction?: EventStartAction;
  createTime?: GridCreateTime;
  createDetails?: CreateDetails;
  timeChange?: GridTimeChange;
  /** Restored in-session draft when returning to Calendar from another Pillar. */
  restoredDraft?: CalendarEventDraftSession;
  /** Optional initial title seeded from `create:event <title>` (#485) or cross-Pillar triggers. */
  seedTitle?: string;
  /** Optional initial description seeded from cross-Pillar triggers. */
  seedDescription?: string;
  /** Optional private Outpost-only Linked Email seeded from Mail "Add to calendar". */
  seedLinkedEmail?: LinkedEmailSeed;
  /** Optional inferred all-day flag seeded from Mail "Add to calendar". */
  seedAllDay?: boolean;
  /** Optional inferred IANA timezone seeded from Mail "Add to calendar". */
  seedTimezone?: string;
  /** Optional inferred meeting/body URL seeded from Mail "Add to calendar". */
  seedUrl?: string;
  /** Optional inferred location seeded from Mail "Add to calendar". */
  seedLocation?: string;
  /** True when one or more fields were automatically inferred from an email. */
  seedInferred?: boolean;
  /** True while the parent page is confirming whether to replace the current draft. */
  confirmingReplace?: boolean;
  /** Optional extension slot for #602's event-following "Shows" lead-time chip & follow payload. */
  addToTasksExtra?: AddToTasksQuickAddExtra;
  userID: string;
  calendars: CalendarResource[];
  /** Saved User preference (`calendar_default_id`) for new events and read-only copies. */
  defaultCalendarID?: string;
  /** True once User preferences have resolved or errored, so late preference arrival can sync an untouched new draft. */
  preferencesSettled?: boolean;
  date: string;
  timezone: string;
  timeZones: string[];
  format: TimeFormat;
  pending: boolean;
  error: string;
  onClose: () => void;
  onDraftEditorOpenChange?: (open: boolean) => void;
  onSaved: (event: EventDocument) => void;
  /** Syncs the open occurrence's ETag/participation after an in-place RSVP. */
  onResponded?: (event: EventDocument) => void;
  /** Takes the event off the Calendar with an Undo toast; the page sends the delete. */
  onDelete: (item: PendingDelete) => void;
  save: (action: () => Promise<void>, scope?: 'response') => Promise<void>;
  retryKey: (body: object) => string;
}) {
  const id = useId();
  const formId = `${id}-form`;
  const titleErrorId = `${id}-title-error`;
  const dialog = useRef<HTMLDialogElement | null>(null);
  const formRef = useRef<HTMLFormElement | null>(null);
  const keepModalOpenRef = useRef(false);
  const cancelHandledRef = useRef(false);
  const programmaticCloseCountRef = useRef(0);
  const heading = useRef<HTMLHeadingElement>(null);
  const titleInput = useRef<HTMLInputElement>(null);
  const calendarInput = useRef<HTMLSelectElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const thisEventOnlyButton = useRef<HTMLButtonElement>(null);
  const editButton = useRef<HTMLButtonElement>(null);
  const deleteButton = useRef<HTMLButtonElement>(null);
  const responseButtons = useRef<Partial<Record<Answer, HTMLButtonElement | null>>>({});
  const proposeCounterButton = useRef<HTMLButtonElement | null>(null);
  const lastRespondedStatus = useRef<Answer | null>(null);
  const cancelledAction = useRef<'edit' | 'delete' | 'respond' | null>(null);
  const errorMessage = useRef<HTMLParagraphElement>(null);
  const writable = getWritableCalendars(calendars);
  const defaultCalendar = getDefaultCalendarID(calendars, defaultCalendarID);
  const [newBaseline, setNewBaseline] = useState<Draft>(() => (
    restoredDraft?.baseline ?? {
      ...initialDraft(date, defaultCalendar, timezone),
      ...createTime,
      ...(seedAllDay ? { allDay: true } : {}),
      ...(seedTimezone && !seedAllDay ? { timezone: seedTimezone } : {}),
      ...(createDetails ? { calendar_id: createDetails.calendar_id || defaultCalendar, allDay: createDetails.allDay } : {}),
    }
  ));
  const [phoneCreateBaseline, setPhoneCreateBaseline] = useState<Draft>(() => (
    restoredDraft?.baseline ?? createPhoneCreateBaseline(newBaseline, {
      seedTitle,
      seedDescription,
      seedLinkedEmail,
      seedUrl,
      seedLocation,
    })
  ));
  const userPickedCalendar = useRef(false);
  const appliedDefaultOnSettle = useRef(preferencesSettled);
  const [mode, setMode] = useState<Mode>(() => (
    restoredDraft && restoredDraft.mode !== 'quickCreate'
      ? restoredDraft.mode
      : selection === 'new'
        ? (createDetails || seedDescription || seedLinkedEmail || seedUrl || seedLocation || seedInferred ? 'create' : 'quick')
        : timeChange ? 'editScope' : 'details'
  ));
  const [confirmReplaceDraft, setConfirmReplaceDraft] = useState(false);
  const [draft, setDraft] = useState<Draft>(() => (
    restoredDraft ? restoredDraft.fields : {
      ...newBaseline,
      ...(createDetails ? { summary: createDetails.summary } : {}),
      ...(seedTitle ? { summary: seedTitle } : {}),
      ...(seedDescription ? { description: seedDescription } : {}),
      ...(seedLinkedEmail ? { linkedEmail: seedLinkedEmail } : {}),
      ...(seedUrl ? { url: seedUrl } : {}),
      ...(seedLocation ? { location: seedLocation } : {}),
    }
  ));
  const [snapshot, setSnapshot] = useState<EventDocument | undefined>(() => restoredDraft?.snapshot);
  // The popover's short edit form, in the viewer's clock times like the grid.
  const [quick, setQuick] = useState<{ draft: CreateDraft; before: CreateDraft } | undefined>(() => restoredDraft?.quick);
  const [original, setOriginal] = useState<Draft | undefined>(() => (
    restoredDraft && (restoredDraft.mode === 'edit' || restoredDraft.mode === 'quickEdit') ? restoredDraft.baseline : undefined
  ));
  const [scope, setScope] = useState<RecurrenceScope>(() => restoredDraft?.scope ?? 'occurrence');
  const [pendingResponse, setPendingResponse] = useState<Answer>();
  const [proposingCounter, setProposingCounter] = useState(false);
  const [counterStatus, setCounterStatus] = useState('');
  const startTimeValidRef = useRef(true);
  const endTimeValidRef = useRef(true);
  const rememberedTimedRef = useRef<RememberedTimedClock | undefined>(undefined);
  const quickValidateRef = useRef<(() => boolean) | null>(null);
  const [titleError, setTitleError] = useState('');
  const [timingError, setTimingError] = useState<EventTimingValidationError | undefined>();
  const returnFocusAfterCounterRef = useRef(false);
  const [sendStep, setSendStep] = useState<{
    from: SavingMode;
    plan: InvitationPlan;
    followingTasksAction?: 'keep' | 'delete';
  }>();
  const [senderID, setSenderID] = useState('');
  const sendButton = useRef<HTMLButtonElement>(null);
  const eventID = selection === 'new' ? '' : selection.id;
  const recurrenceID = selection === 'new' ? undefined : selection.recurrence_id;
  const detailsQueryKey = recurrenceID
    ? (['calendar', userID, 'event', eventID, recurrenceID] as const)
    : (['calendar', userID, 'event', eventID] as const);
  useReportOpenNotificationTarget(
    selection === 'new' ? null : calendarNotificationTarget(selection.id, selection.recurrence_id),
  );
  useEffect(() => {
    setProposingCounter(false);
    setCounterStatus('');
  }, [eventID, recurrenceID]);

  useLayoutEffect(() => {
    if (!proposingCounter && returnFocusAfterCounterRef.current) {
      returnFocusAfterCounterRef.current = false;
      proposeCounterButton.current?.focus();
    }
  }, [proposingCounter]);

  const details = useQuery({
    queryKey: detailsQueryKey,
    enabled: !!eventID,
    refetchOnMount: 'always',
    queryFn: ({ signal }) => getCalendarEvent(eventID, signal, recurrenceID),
  });
  const event = details.data;
  const recurring = event?.recurring ?? false;
  const followingTaskCount = snapshot?.following_task_count ?? event?.following_task_count ?? 0;
  const occurrence = selection === 'new' ? undefined : selection.occurrence_details;
  const shown = occurrence && selection !== 'new' ? { ...selection, ...occurrence } : event;
  const scoped = !!snapshot?.recurring && !!recurrenceID;
  const wholeSeries = !!snapshot?.recurring && (!scoped || scope === 'series');
  const askFollowingTasks = mode === 'delete' && followingTaskCount > 0 && (!snapshot?.recurring || wholeSeries);
  const alarmEditSource = wholeSeries || scope === 'following' ? snapshot : shown;
  const advancedSummary = wholeSeries && !snapshot?.recurrence ? snapshot?.recurrence_summary : undefined;
  const timingLocked = !!advancedSummary && !draft.recurrence;
  const full = mode === 'create' || mode === 'edit';
  const staleSelection = !!recurrenceID && selection !== 'new' && !!event && selection.etag !== event.etag;
  // Edits to a synced Calendar go to the provider account too.
  const eventCalendarID = selection === 'new' ? '' : event?.calendar_id ?? selection.calendar_id;
  const actionRules = selection === 'new'
    ? undefined
    : getCalendarEventActionRules({
      event: { calendar_id: eventCalendarID, recurring },
      calendars,
      stale: staleSelection,
      pending,
      linkSources: shown,
    });
  const readOnly = actionRules?.readOnly ?? false;
  const targetCalendarID = full || mode === 'duplicate' ? draft.calendar_id : eventCalendarID;
  const providerSynced = !!writable.find(({ id }) => id === targetCalendarID)?.sync_connection_id;
  // A grid change can apply to the series only when shifting the master is
  // valid: the rule is a plain one without detached occurrences, and a move
  // to another day does not leave the rule's fixed weekdays.
  const seriesLocked = !!timeChange && !!event && (!event.recurrence ||
    (timeChange.kind === 'move' && !!timeChange.newDay && !!event.recurrence.weekdays?.length));
  // Only the organizer emails attendees, and only from a local Calendar: a
  // synced Calendar's provider sends its own invitations, and a received
  // invitation belongs to its external organizer.
  // Until the sending addresses load, an event that names its organizer
  // may be the User's own, so the save still asks.
  const organizer = mode === 'create' || mode === 'quick' ? undefined : snapshot?.organizer;
  const { senders, ownEmails, failed: sendersFailed } = useInvitationSenders(userID, organizer);
  const snapshotIsReceived = snapshot ? isReceivedInvitation(snapshot, ownEmails) : false;
  const organizes = !providerSynced && !snapshotIsReceived && (!organizer || senders?.length !== 0);
  const selfKeys = selfEmailSet(snapshot?.attendee_statuses ?? event?.attendee_statuses, [
    ...draft.hiddenSelfAttendees,
    ...(ownEmails ?? []),
  ]);
  const draftExternalGuests = filterExternalAttendees(
    addAttendees(draft.attendees, splitAddresses(draft.attendeeText), draft.hiddenSelfAttendees),
    selfKeys,
  );
  const noSender = full && organizes && senders?.length === 0 && draftExternalGuests.length > 0;
  const chosenSender = senders?.some(({ id }) => id === senderID) ? senderID : senders && defaultSender(senders)?.id || '';
  const title = mode === 'invite' ? 'Email the attendees?' : mode === 'details'
    ? (shown ?? (selection === 'new' ? undefined : selection))?.summary || 'Untitled event'
    : mode === 'editScope' ? 'Edit recurring event'
      : mode === 'respondScope' ? respondScopeTitle(pendingResponse)
        : mode === 'duplicate' ? duplicateActionLabel({ readOnly, recurring: !!snapshot?.recurring }, 'dialog')
          : mode === 'delete' && scoped ? 'Move recurring event to Trash?'
            : mode === 'edit' && wholeSeries ? 'Edit series' : editorTitles[mode];

  // Reading and quick edits sit in a popover beside the event on desktop, or
  // in a bottom sheet on phone. Editing modes stay workspace-scoped on desktop
  // so the Workspace Header (+ New, Search, Bell) and Navigation Rail remain
  // reachable for cross-Pillar switches, and open as a full-screen phone page
  // on phones. Confirmations (delete, duplicate, editScope, respondScope,
  // invite) remain modal dialogs on desktop and bottom sheets on phone.
  const inPopover = mode === 'details' || mode === 'quickEdit';
  const draftEditor = mode === 'quick' || mode === 'create' || mode === 'edit';
  const isPhone = useIsPhone();
  const isPhonePage = isPhone && draftEditor;
  const isPhoneSheet = isPhone && !inPopover && !draftEditor;
  const useModalDialog = !inPopover && (!draftEditor || isPhone);
  const inPopoverRef = useRef(inPopover);
  inPopoverRef.current = inPopover;
  const useModalDialogRef = useRef(useModalDialog);
  useModalDialogRef.current = useModalDialog;

  useEffect(() => {
    onDraftEditorOpenChange?.(!isPhone && draftEditor);
    return () => onDraftEditorOpenChange?.(false);
  }, [draftEditor, isPhone, onDraftEditorOpenChange]);

  useEffect(() => {
    if (!isCalendarDraftMode(mode) || pending) return;
    useCalendarEventDraft.getState().setSession(createCalendarEventDraftSession({
      userID,
      selection,
      mode,
      fields: draft,
      baseline: original ?? newBaseline,
      snapshot,
      scope,
      quick,
      createTime,
      createDetails,
    }));
  }, [userID, selection, mode, pending, draft, original, newBaseline, snapshot, scope, quick, createTime, createDetails]);

  const closeProgrammatically = useCallback((element: HTMLDialogElement) => {
    if (!element.open) return;
    if (element.isConnected) {
      programmaticCloseCountRef.current += 1;
    }
    element.close();
  }, []);

  useLayoutEffect(() => {
    const element = dialog.current;
    if (!element || !element.isConnected) return;
    if (useModalDialog) {
      if (element.open && !element.matches(':modal')) {
        closeProgrammatically(element);
      }
      if (!element.open) {
        element.showModal();
      }
    } else {
      if (element.matches(':modal')) {
        closeProgrammatically(element);
      }
      if (!element.open) {
        element.show();
      }
    }
    return () => {
      if (element.open) {
        closeProgrammatically(element);
      }
    };
  }, [inPopover, useModalDialog, draftEditor, isPhone, closeProgrammatically]);
  useLayoutEffect(() => {
    const action = cancelledAction.current === 'delete' ? deleteButton.current
      : cancelledAction.current === 'edit' ? editButton.current
        : cancelledAction.current === 'respond' && lastRespondedStatus.current
          ? responseButtons.current[lastRespondedStatus.current] ?? null
          : null;
    const target = mode === 'details' ? (action ?? heading.current)
      : mode === 'editScope' ? heading.current
        : mode === 'respondScope' ? thisEventOnlyButton.current
          : mode === 'delete' ? cancelButton.current
          : mode === 'invite' ? sendButton.current
          : mode === 'duplicate' ? calendarInput.current : titleInput.current;
    target?.focus();
    cancelledAction.current = null;
  }, [mode]);
  useLayoutEffect(() => {
    if (error) errorMessage.current?.focus();
  }, [error]);

  useEffect(() => {
    if (selection !== 'new' || !defaultCalendar) return;
    const calendarValid = writable.some(({ id: candidateID }) => candidateID === draft.calendar_id);
    const shouldApplySettledDefault =
      !restoredDraft && !createDetails && preferencesSettled && !appliedDefaultOnSettle.current && !userPickedCalendar.current;
    if (shouldApplySettledDefault) {
      appliedDefaultOnSettle.current = true;
    }
    if ((shouldApplySettledDefault || !calendarValid) && draft.calendar_id !== defaultCalendar) {
      setNewBaseline((current) => ({ ...current, calendar_id: defaultCalendar }));
      setPhoneCreateBaseline((current) => ({ ...current, calendar_id: defaultCalendar }));
      setDraft((current) => ({ ...current, calendar_id: defaultCalendar }));
    }
  }, [selection, restoredDraft, createDetails, preferencesSettled, writable, draft.calendar_id, defaultCalendar]);

  const lastValidDurationRef = useRef<{ allDay: boolean; duration: number } | undefined>(undefined);
  const currentDuration = validEventDuration(draft.start, draft.end, draft.allDay);
  if (currentDuration !== undefined) {
    lastValidDurationRef.current = { allDay: draft.allDay, duration: currentDuration };
  }

  useEffect(() => {
    if (draft.allDay || (mode !== 'quick' && mode !== 'create' && mode !== 'edit')) {
      startTimeValidRef.current = true;
      endTimeValidRef.current = true;
    }
    if (mode !== 'quick' && mode !== 'create' && mode !== 'edit') {
      setTitleError('');
      setTimingError(undefined);
    } else {
      if (titleError && draft.summary.trim() !== '') {
        setTitleError('');
      }
      if (timingError && !validateEventDraftTiming(draft)) {
        setTimingError(undefined);
      }
    }
  }, [draft.allDay, draft.start, draft.end, draft.summary, mode, timingError, titleError]);

  function update<K extends keyof Draft>(key: K, value: Draft[K]) {
    if (key === 'calendar_id') userPickedCalendar.current = true;
    setDraft((current) => ({ ...current, [key]: value }));
  }

  function updateStart(rawValue: string) {
    const nextStart = normalizeWall(rawValue);
    setDraft((current) => {
      const preserved = lastValidDurationRef.current?.allDay === current.allDay
        ? lastValidDurationRef.current.duration
        : undefined;
      const nextEnd = shiftEndForStartChange(
        current.start,
        current.end,
        nextStart,
        current.allDay,
        preserved,
      );
      return { ...current, start: nextStart, end: nextEnd };
    });
  }

  function updateRecurrence(recurrence?: RecurrenceRule) {
    if (recurrence || !advancedSummary || !snapshot) {
      update('recurrence', recurrence);
      return;
    }
    const original = initialDraft(date, snapshot.calendar_id, timezone, snapshot);
    setDraft((current) => ({
      ...current, recurrence, start: original.start, allDay: original.allDay, timezone: original.timezone,
      end: current.allDay === original.allDay ? current.end : original.end,
    }));
  }

  function toggleAllDay(allDay: boolean) {
    const next = toggleEventAllDay(draft, allDay, rememberedTimedRef.current);
    rememberedTimedRef.current = next.remembered;
    setDraft((current) => ({
      ...current,
      allDay: next.allDay,
      start: next.start,
      end: next.end,
    }));
  }

  function prepareEdit(source?: EventEditSource, alarmSource = source) {
    const next = initialDraft(
      date,
      defaultCalendar,
      timezone,
      source,
      alarmSource,
      snapshot?.linked_email ?? event?.linked_email,
      snapshot?.attendee_statuses ?? event?.attendee_statuses,
    );
    rememberedTimedRef.current = undefined;
    setTimingError(undefined);
    setOriginal(next);
    setDraft(next);
    setMode('edit');
  }

  function enterEditMode() {
    if (!event) return;
    if (recurrenceID) setMode('editScope');
    else if (!event.recurring && quickFits()) startQuickEdit(event);
    else prepareEdit(event);
  }

  function openAction(next: EventStartAction) {
    if (!event || !actionRules || !canStartEventAction(next, actionRules)) return;
    setSnapshot(event);
    setScope(recurrenceID ? 'occurrence' : 'series');
    // A plain event with nobody to tell goes at once; Undo brings it back.
    if (next === 'delete' && canDeleteEventImmediately(event, ownEmails)) {
      onDelete({ id: event.id, etag: event.etag, title: event.summary });
      return;
    }
    if (next === 'edit') {
      const existing = useCalendarEventDraft.getState().session;
      if (hasCalendarDraftForUser(existing, userID) && !isSameCalendarDraftTarget(existing!.selection, selection)) {
        setConfirmReplaceDraft(true);
        return;
      }
      enterEditMode();
      return;
    }
    const draft = initialDraft(date, event.calendar_id, timezone, event);
    // A read-only source can only be copied, so start in a writable Calendar.
    if (readOnly) draft.calendar_id = defaultCalendar;
    rememberedTimedRef.current = undefined;
    setTimingError(undefined);
    setDraft(draft);
    setMode(next);
  }

  // The grid's range for this event, as clock times in the viewer's zone.
  function viewerRange() {
    if (selection === 'new') return undefined;
    return { start: viewerWall(selection.start, timezone), end: selection.end ? viewerWall(selection.end, timezone) : '' };
  }

  // The short form handles an event within one day; longer ones use the full editor.
  function quickFits() {
    const range = viewerRange();
    if (!range?.end) return false;
    const day = range.start.slice(0, 10);
    if (range.start.length === 10) return range.end === addDays(day, 1);
    return range.end.slice(0, 10) === day || range.end === addDays(day, 1) + 'T00:00:00';
  }

  function startQuickEdit(source: EventDocument) {
    const range = viewerRange()!;
    const day = range.start.slice(0, 10);
    const allDay = range.start.length === 10;
    const draft: CreateDraft = {
      day, allDay, summary: source.summary, calendar_id: source.calendar_id,
      start: allDay ? 9 * 60 : Math.round(wallMinutes(range.start)),
      end: allDay ? 10 * 60 : range.end.slice(0, 10) > day ? 1440 : Math.round(wallMinutes(range.end)),
    };
    const editing = initialDraft(date, defaultCalendar, timezone, source);
    setOriginal(editing);
    setDraft(editing);
    setQuick({ draft, before: draft });
    setMode('quickEdit');
  }

  // The full draft a quick edit stands for. Times move back into the event's
  // own zone, so a meeting set in Tokyo stays a Tokyo meeting.
  function quickDraft() {
    if (!quick || !original) return draft;
    const { draft: next, before } = quick;
    const result = { ...original, summary: next.summary, calendar_id: next.calendar_id };
    const timing = next.day !== before.day || next.allDay !== before.allDay || next.start !== before.start || next.end !== before.end;
    if (!timing) return result;
    if (next.allDay) return { ...result, allDay: true, start: next.day, end: addDays(next.day, 1) };
    const zone = original.allDay ? timezone : original.timezone;
    return {
      ...result, allDay: false, timezone: zone,
      start: convertWall(wallTime(next.day, next.start), timezone, zone),
      end: convertWall(wallTime(next.day, next.end), timezone, zone),
    };
  }

  function saveQuick() {
    if (pending || !quick?.draft.summary.trim()) return;
    const next = quickDraft();
    if (Object.keys(payload(next, original, snapshot?.attendees)).length === 0) {
      onClose();
      return;
    }
    const plan = invitationAsk('edit', next);
    setDraft(next);
    if (plan && senders?.length !== 0) {
      setSendStep({ from: 'edit', plan });
      setMode('invite');
      return;
    }
    commit('edit', undefined, next);
  }

  function popoverClosed(open: boolean, reason?: string, triggerEvent?: Event) {
    if (open || pending) return;
    if (confirmReplaceDraft || confirmingReplace) return;
    if (mode === 'details' && proposingCounter && reason === 'escape-key') {
      setProposingCounter(false);
      proposeCounterButton.current?.focus();
      return;
    }
    if (mode === 'quickEdit') {
      // Clicking or focusing the Workspace Header or Navigation Rail preserves the draft.
      if (isShellNavigationEvent(reason, triggerEvent)) return;
      // Escape steps back to reading; focus goes to the title so the next
      // Escape closes the popover instead of the Edit button's tooltip.
      if (reason === 'escape-key') {
        useCalendarEventDraft.getState().clear(userID);
        setMode('details');
        return;
      }
      // A click away keeps a valid edit, as it keeps a titled new event.
      if (quick?.draft.summary.trim()) {
        if (quickValidateRef.current && !quickValidateRef.current()) return;
        saveQuick();
        return;
      }
      useCalendarEventDraft.getState().clear(userID);
    }
    onClose();
  }

  function moveTo(calendarID: string) {
    if (!event || readOnly) return;
    void save(async () => {
      const moved = await patchCalendarEvent(event, { calendar_id: calendarID }, event.recurring ? { scope: 'series' } : {});
      if (!event.recurring) onSaved(moved);
    });
  }

  // A double-click or the Delete key acts once the event has loaded.
  const actionStarted = useRef(false);
  // A Delete key pressed while the event loads waits for it.
  const deleteQueued = useRef(false);
  useEffect(() => {
    const action = startAction ?? (deleteQueued.current ? 'delete' : undefined);
    if (!action || actionStarted.current || !event || staleSelection || mode !== 'details') return;
    if (action === 'delete' && details.isFetching) return;
    actionStarted.current = true;
    deleteQueued.current = false;
    openAction(action);
  });
  // The Delete and Backspace keys delete the event being read.
  function deleteKey(key: KeyboardEvent<HTMLElement>) {
    if ((key.key !== 'Delete' && key.key !== 'Backspace') || key.defaultPrevented || key.altKey || key.ctrlKey || key.metaKey) return;
    if (mode !== 'details' || readOnly || staleSelection || pending) return;
    if (key.target instanceof HTMLElement && key.target.closest('input, textarea, select, [contenteditable="true"]')) return;
    key.preventDefault();
    if (event) openAction('delete');
    else {
      deleteQueued.current = true;
      actionStarted.current = false;
    }
  }

  function dismiss() {
    if (pending) return;
    if (mode === 'invite' && sendStep) {
      setMode(sendStep.from);
      return;
    }
    if (isCalendarDraftMode(mode)) {
      useCalendarEventDraft.getState().clear(userID);
    }
    if (mode === 'respondScope') {
      cancelledAction.current = 'respond';
      setPendingResponse(undefined);
      setMode('details');
      return;
    }
    // A Delete key press never showed the event, so Cancel closes it.
    if (mode === 'delete' && startAction === 'delete') onClose();
    else if ((mode === 'delete' || mode === 'editScope') && !error && !timeChange) {
      cancelledAction.current = mode === 'delete' ? 'delete' : 'edit';
      setMode('details');
    } else onClose();
  }

  function submitResponse(status: Answer, responseScope?: EventResponseScope) {
    if (!event || pending) return;
    const returnToButton = mode === 'respondScope';
    let succeeded = false;
    void save(async () => {
      const responded = requireData(await apiClient.POST('/api/v1/calendar/events/{id}/response', {
        params: { path: { id: event.id }, header: { 'If-Match': event.etag } },
        body: buildEventResponseBody(status, responseScope, recurrenceID),
      }));
      onResponded?.(responded);
      succeeded = true;
    }, 'response').then(() => {
      if (succeeded) {
        if (returnToButton) cancelledAction.current = 'respond';
        setPendingResponse(undefined);
        setMode('details');
      }
    });
  }

  function handleRespondClick(status: Answer) {
    if (!event || pending) return;
    setProposingCounter(false);
    setCounterStatus('');
    lastRespondedStatus.current = status;
    if (needsRecurringResponseScope(event, recurrenceID)) {
      setPendingResponse(status);
      setMode('respondScope');
      return;
    }
    submitResponse(status);
  }

  function submitCounter(payload: CounterProposalPayload) {
    if (!event || pending) return;
    let succeeded = false;
    setCounterStatus('');
    const { calendar_id: _calendarID, ...body } = payload;
    void save(async () => {
      const countered = requireData(await apiClient.POST('/api/v1/calendar/events/{id}/counter', {
        params: { path: { id: event.id }, header: { 'If-Match': event.etag } },
        body,
      }));
      onResponded?.(countered);
      succeeded = true;
    }, 'response').then(() => {
      if (succeeded) {
        returnFocusAfterCounterRef.current = true;
        setProposingCounter(false);
        setCounterStatus('Time proposal sent.');
      }
    });
  }

  function submit(formEvent: FormEvent<HTMLFormElement>) {
    formEvent.preventDefault();
    if (readOnly && mode !== 'duplicate') return;
    if (mode === 'editScope') {
      if (timeChange) {
        if (selection !== 'new' && event && !staleSelection && (!seriesLocked || scope !== 'series')) {
          void save(async () => { await changeEventTiming(selection, event, timeChange, timezone, scope); });
        }
        return;
      }
      prepareEdit(scope === 'series' ? snapshot : shown, alarmEditSource);
      return;
    }
    if (mode === 'invite') {
      if (sendStep && chosenSender) {
        commit(
          sendStep.from,
          { from: chosenSender, to: planRecipients(sendStep.plan) },
          draft,
          sendStep.followingTasksAction,
        );
      }
      return;
    }
    if (mode === 'duplicate') {
      commit(mode);
      return;
    }
    if (mode === 'details' || mode === 'quickEdit' || mode === 'respondScope') return;
    if (mode === 'delete' && askFollowingTasks) return;
    if (mode === 'quick' || mode === 'create' || mode === 'edit') {
      if (!draft.summary.trim()) {
        setTitleError('Enter an event title.');
        titleInput.current?.focus();
        return;
      }
      setTitleError('');
      if (!draft.allDay && !startTimeValidRef.current) {
        dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-start-time"]')?.focus();
        return;
      }
      if (!draft.allDay && !endTimeValidRef.current) {
        dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-end-time"]')?.focus();
        return;
      }
      const timingUntouched = mode === 'edit' && Boolean(
        original && draft.allDay === original.allDay && draft.start === original.start && draft.end === original.end,
      );
      const timingIssue = timingUntouched ? undefined : validateEventDraftTiming(draft);
      if (timingIssue) {
        setTimingError(timingIssue);
        if (timingIssue.field === 'start') {
          dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-event-start-date"]')?.focus();
        } else if (sameTimedDay) {
          dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-end-time"]')?.focus();
        } else {
          dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-event-end-date"]')?.focus();
        }
        return;
      }
      setTimingError(undefined);
      if (draft.recurrence?.until && draft.start && draft.recurrence.until < draft.start.slice(0, 10)) {
        dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-recurrence-until"]')?.focus();
        return;
      }
    }
    const plan = invitationAsk(mode);
    // Without a sending address the event saves quietly, as the editor's
    // notice says. While the addresses load, the question waits for them.
    if (plan && senders?.length !== 0) {
      setSendStep({ from: mode, plan });
      setMode('invite');
      return;
    }
    commit(mode);
  }

  function triggerFollowingDelete(followingTasksAction: 'keep' | 'delete') {
    if (pending || readOnly) return;
    const plan = invitationAsk('delete');
    if (plan && senders?.length !== 0) {
      setSendStep({ from: 'delete', plan, followingTasksAction });
      setMode('invite');
      return;
    }
    commit('delete', undefined, draft, followingTasksAction);
  }

  // Who this save would email, or undefined when it emails nobody.
  function invitationAsk(action: SavingMode, using = draft): InvitationPlan | undefined {
    if (!organizes) return undefined;
    const knownSelf = selfEmailSet(snapshot?.attendee_statuses, [
      ...using.hiddenSelfAttendees,
      ...(ownEmails ?? []),
    ]);
    const beforeSource = action === 'edit' || action === 'delete'
      ? ((!scoped || !wholeSeries) && snapshot?.has_guests === false ? [] : (snapshot?.attendees ?? []))
      : [];
    const before = filterExternalAttendees(beforeSource, knownSelf);
    const after = filterExternalAttendees(
      addAttendees(using.attendees, splitAddresses(using.attendeeText), using.hiddenSelfAttendees),
      knownSelf,
    );
    const body: Record<string, unknown> = action === 'delete' ? {} : payload(using, action === 'edit' ? original : undefined, snapshot?.attendees);
    const plan = invitationPlan(before, after, {
      changed: noticedChanges.some((key) => key in body) || (action === 'delete' && !wholeSeries),
      deleting: action === 'delete' && (!snapshot?.recurring || wholeSeries),
    });
    return planIsEmpty(plan) ? undefined : plan;
  }

  // sending names the Sending Identity that emails the attendees, and the
  // attendees the User was shown, or is undefined to email nobody.
  function commit(
    action: SavingMode | 'duplicate',
    sending?: { from: string; to: string[] },
    using = draft,
    followingTasksAction?: 'keep' | 'delete',
  ) {
    const invitations = sending ? { send_invitations_from: sending.from, send_invitations_to: sending.to } : {};
    const query = { ...(!snapshot?.recurring ? {} : wholeSeries
      ? { scope: 'series' as const } : { scope, recurrence_id: recurrenceID }), ...invitations };
    if (action === 'delete' && snapshot) {
      onDelete({
        id: snapshot.id, etag: snapshot.etag, title: snapshot.summary,
        ...(!snapshot.recurring ? {} : wholeSeries ? { scope: 'series' as const } : { scope, recurrenceID }),
        ...(sending ? { sendFrom: sending.from, sendTo: sending.to } : {}),
        ...(followingTasksAction && (!snapshot.recurring || wholeSeries) ? { followingTasksAction } : {}),
      });
      return;
    }
    void save(async () => {
      if (action === 'duplicate' && snapshot) {
        const body = { calendar_id: draft.calendar_id };
        onSaved(requireData(await apiClient.POST('/api/v1/calendar/events/{id}/duplicate', {
          body, params: { path: { id: snapshot.id }, header: {
            'If-Match': snapshot.etag,
            'Idempotency-Key': retryKey({ ...body, id: snapshot.id, etag: snapshot.etag }),
          } },
        })));
        return;
      }
      if (action === 'edit' && snapshot) {
        const body = {
          ...payload(using, original, snapshot.attendees),
          ...(!scoped || wholeSeries ? linkedEmailPatch(using, original) : {}),
        };
        if (Object.keys(body).length === 0) return;
        const edited = await patchCalendarEvent(snapshot, body, query);
        if (!snapshot.recurring) onSaved(edited);
        return;
      }
      const body = {
        ...payload(draft),
        ...(draft.linkedEmail?.message_id ? { linked_email_id: draft.linkedEmail.message_id } : {}),
        calendar_id: draft.calendar_id,
      };
      onSaved(requireData(await apiClient.POST('/api/v1/calendar/events', {
        body, params: { query: invitations, header: { 'Idempotency-Key': retryKey({ ...body, ...invitations }) } },
      })));
    });
  }

  const calendarField = (
    <label>Calendar<select ref={calendarInput} required value={draft.calendar_id} onChange={(change) => update('calendar_id', change.currentTarget.value)}>
      {writable.map(({ id: value, name }) => <option key={value} value={value}>{name}</option>)}
    </select></label>
  );
  const startParts = splitWallDateTime(draft.start);
  const endParts = splitWallDateTime(draft.end);
  const startMinutes = !draft.allDay && startParts.time ? clockTimeToMinutes(startParts.time) : undefined;
  const sameTimedDay = !draft.allDay && Boolean(startParts.date && (!endParts.date || endParts.date === startParts.date));
  const startDateId = `${id}-start-date`;
  const startDateLabelId = `${id}-start-date-label`;
  const startTimeId = `${id}-start-time`;
  const endDateId = `${id}-end-date`;
  const endDateLabelId = `${id}-end-date-label`;
  const endTimeId = `${id}-end-time`;
  const timingErrorId = `${id}-timing-error`;
  const startDescribedBy = timingError?.field === 'start' ? timingErrorId : undefined;
  const endDescribedBy = timingError?.field === 'end' ? timingErrorId : undefined;

  function handlePhoneBack(): boolean | void {
    if (inPopover) return;
    const isEdit = mode === 'quick' || mode === 'create' || mode === 'edit';
    const dirty = isEdit
      ? isCalendarDraftDirty(draft, mode === 'edit' ? (original ?? newBaseline) : phoneCreateBaseline, mode)
      : false;
    const timingUntouched = mode === 'edit' && Boolean(
      original && draft.allDay === original.allDay && draft.start === original.start && draft.end === original.end,
    );
    const plan = isEdit ? invitationAsk(mode) : undefined;
    const decision = resolveEventDialogBackAction({
      mode,
      pending,
      readOnly,
      dirty,
      summary: draft.summary,
      allDay: draft.allDay,
      start: draft.start,
      end: draft.end,
      startTimeValid: startTimeValidRef.current,
      endTimeValid: endTimeValidRef.current,
      timingUntouched,
      recurrenceUntil: draft.recurrence?.until,
      calendarRequired: !scoped || scope !== 'occurrence',
      calendarID: draft.calendar_id,
      needsInviteConfirm: Boolean(plan && senders?.length !== 0),
      hasSendStep: Boolean(sendStep),
      hasTimeChange: Boolean(timeChange),
      hasError: Boolean(error),
      startAction,
    });

    switch (decision.kind) {
      case 'stay':
        return false;
      case 'return-from-invite':
        if (sendStep) setMode(sendStep.from);
        return false;
      case 'return-to-details':
        cancelledAction.current = decision.cancelledAction;
        if (decision.cancelledAction === 'respond') setPendingResponse(undefined);
        setMode('details');
        return;
      case 'close-clean':
        if (decision.clearDraft) useCalendarEventDraft.getState().clear(userID);
        onClose();
        return;
      case 'validation-error':
        if (decision.field === 'summary') {
          setTitleError(decision.message ?? 'Enter an event title.');
          titleInput.current?.focus();
        } else if (decision.field === 'calendar') {
          calendarInput.current?.focus();
        } else if (decision.field === 'start-time') {
          dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-start-time"]')?.focus();
        } else if (decision.field === 'end-time') {
          dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-end-time"]')?.focus();
        } else if (decision.field === 'start') {
          if (decision.timingError) setTimingError(decision.timingError);
          dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-event-start-date"]')?.focus();
        } else if (decision.field === 'end') {
          if (decision.timingError) setTimingError(decision.timingError);
          if (sameTimedDay) {
            dialog.current?.querySelector<HTMLInputElement>('[data-testid="calendar-event-end-time"]')?.focus();
          } else {
            dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-event-end-date"]')?.focus();
          }
        } else if (decision.field === 'recurrence-until') {
          dialog.current?.querySelector<HTMLButtonElement>('[data-testid="calendar-recurrence-until"]')?.focus();
        }
        return false;
      case 'confirm-invite':
        if (formRef.current && !formRef.current.checkValidity()) {
          formRef.current.reportValidity();
          return false;
        }
        if (plan) {
          setSendStep({ from: decision.from, plan });
          setMode('invite');
        }
        return false;
      case 'auto-save':
        if (formRef.current && !formRef.current.checkValidity()) {
          formRef.current.reportValidity();
          return false;
        }
        setTitleError('');
        setTimingError(undefined);
        commit(decision.from);
        return false;
    }
  }

  const phoneOverlay = usePhoneNativeDialog({
    open: !inPopover,
    dialogRef: dialog,
    phoneForm: draftEditor ? 'page' : 'sheet',
    busy: pending,
    dirty: mode === 'invite' ? true : undefined,
    autoCloseOnDismiss: false,
    onClose: dismiss,
    onBack: handlePhoneBack,
    onSwipeDismiss: () => {
      if (pending) return false;
      dismiss();
    },
  });

  const setDialogNode = useCallback(
    (node: HTMLDialogElement | null) => {
      phoneOverlay.setDialogRef(node);
      if (!node) {
        programmaticCloseCountRef.current = 0;
        keepModalOpenRef.current = false;
        cancelHandledRef.current = false;
      }
    },
    [phoneOverlay.setDialogRef],
  );
  const join = actionRules?.meetingLink;
  const urlHref = safeHttpURL(shown?.url);
  const showUrl = Boolean(shown?.url) && (!join || urlHref !== join.href);
  const extraZone = snapshot?.timezone || (selection === 'new' ? draft.timezone : undefined);
  const zoneOptions = extraZone && !timeZones.includes(extraZone) ? [extraZone, ...timeZones] : timeZones;

  const range = viewerRange();
  const when = range ? eventRange(range.start, range.end, format) : undefined;
  const sourceZone = shown && shown.start.length !== 10 ? shown.timezone ?? '' : '';
  // UTC is how many imported events are stored, not a zone anyone chose, so it gets no note.
  const otherZone = !!sourceZone && sourceZone !== timezone && !['UTC', 'Etc/UTC'].includes(sourceZone) && !!shown?.wall_start;
  const zoneRange = otherZone && shown ? eventRange(shown.wall_start, shown.wall_end ?? '', format) : undefined;
  const calendar = calendars.find((item) => item.id === (shown?.calendar_id ?? (selection === 'new' ? '' : selection.calendar_id)));
  const moveTargets = actionRules?.moveTargets ?? [];
  const duplicateLabel = actionRules?.duplicateLabel ?? duplicateActionLabel({ readOnly, recurring }, 'dialog');
  const exportLabel = actionRules?.exportLabel ?? (recurring ? 'Export series' : 'Export event');

  // A Delete key press or right-click Delete/Duplicate waits unseen for the event, then acts or asks.
  if ((startAction === 'delete' || startAction === 'duplicate') && mode === 'details' && !details.isError && !staleSelection) return null;

  const quickForm = mode === 'quickEdit' && quick ? (
    <QuickEventForm label={title} titleRef={titleInput} untouchedTiming={quick.before} validateRef={quickValidateRef} draft={quick.draft} calendars={writable} format={format}
      pending={pending} error={error} onChange={(next) => setQuick((current) => current && { ...current, draft: next })}
      onSubmit={saveQuick} onCancel={() => {
        useCalendarEventDraft.getState().clear(userID);
        cancelledAction.current = 'edit';
        setMode('details');
      }}
      onMore={() => {
        rememberedTimedRef.current = undefined;
        setTimingError(undefined);
        setDraft(quickDraft());
        setMode('edit');
      }} />
  ) : undefined;
  const readActions = (
    <div className="calendar-event-popover-actions">
      {selection !== 'new' && eventID && (
        <AddToTasksMenu
          userID={userID}
          target={{
            kind: 'event',
            id: eventID,
            title: shown?.summary || selection.summary || 'Untitled event',
          }}
          variant="icon"
          testID="calendar-event-add-to-tasks"
          extraQuickAdd={
            addToTasksExtra ??
            (() =>
              buildEventFollowQuickAddExtra({
                eventID,
                dueDate: range?.start ? range.start.slice(0, 10) : undefined,
                dueTime:
                  range?.start && range.start.length >= 16
                    ? range.start.slice(11, 16)
                    : undefined,
              }))
          }
          onBeforeNewTask={onClose}
          onBeforeExistingPicker={onClose}
        />
      )}
      {event && !readOnly && <IconButton icon={Pencil} label="Edit event" ref={editButton} disabled={!actionRules?.canEdit}
        onClick={() => openAction('edit')} />}
      {event && !readOnly && <IconButton icon={Trash2} label="Move to Trash" tone="danger" ref={deleteButton} disabled={!actionRules?.canDelete}
        onClick={() => openAction('delete')} />}
      {event && <Menu side="bottom" finalFocus={isPhone ? undefined : heading} trigger={<MenuTrigger render={<IconButton icon={Ellipsis} label="More event actions" disabled={pending} />} />}>
        {actionRules?.hasWritableCalendar && <MenuItem className="menu-item" onClick={() => openAction('duplicate')}>{duplicateLabel}</MenuItem>}
        <MenuLinkItem className="menu-item" href={`/api/v1/calendar/events/${event.id}/export`} download>
          {exportLabel}
        </MenuLinkItem>
        {!readOnly && !staleSelection && moveTargets.length > 0 && <>
          <MenuSeparator className="menu-separator" />
          {moveTargets.map((target) => <MenuItem key={target.id} className="menu-item" onClick={() => moveTo(target.id)}>
            <span className="calendar-swatch" style={calendarColor(target.color)} aria-hidden="true" />
            Move to {target.name}{recurring && ' (series)'}
          </MenuItem>)}
        </>}
      </Menu>}
      <IconButton icon={X} label="Close" onClick={onClose} />
    </div>
  );
  const guestList = resolveReadOnlyGuestList(
    event ?? (selection === 'new' ? undefined : selection),
    shown?.attendees,
    ownEmails,
  );
  const showInvitationResponse = Boolean(event && isReceivedInvitation(event, ownEmails) && !readOnly && !staleSelection);
  const readBody = <>
    {error && <p role="alert" tabIndex={-1} ref={errorMessage}>{error}</p>}
    {details.isPending && <p role="status">Loading event…</p>}
    {details.isError && <p role="alert">Could not load event details.</p>}
    {staleSelection && <p role="status">This series changed. Close these details and select the occurrence again.</p>}
    {when && <p className="calendar-event-when">
      {shown ? <time dateTime={shown.start}>{when.day}</time> : <span>{when.day}</span>}
      {when.time && <span>{when.time}</span>}
      {zoneRange && <small>{[zoneRange.time || zoneRange.day, zoneLabel(sourceZone)].join(' · ')}</small>}
    </p>}
    {calendar && <p className="calendar-event-line">
      <span className="calendar-swatch" style={calendarColor(calendar.color)} aria-hidden="true" />
      <span>{calendar.name}{readOnly && ' · Read only'}</span>
    </p>}
    {shown?.location && <p className="calendar-event-line"><MapPin size={16} strokeWidth={1.5} aria-hidden="true" /><span><LinkedText text={shown.location} /></span></p>}
    {join && <p className="calendar-event-join"><JoinMeetingButton href={join.href} /></p>}
    {showUrl && shown?.url && <p className="calendar-event-line"><Link2 size={16} strokeWidth={1.5} aria-hidden="true" /><span><EventUrlText value={shown.url} /></span></p>}
    {shown?.description && <p className="calendar-event-description"><LinkedText text={shown.description} /></p>}
    {shown && <dl className="calendar-event-details">
      {shown.availability === 'free' && <><dt>Availability</dt><dd>Free</dd></>}
      {shown.organizer && <><dt>Organizer</dt><dd><ComposeLink address={shown.organizer} onOpen={onClose} /></dd></>}
      {guestList.kind === 'statuses' ? (
        <>
          <dt>Attendees</dt>
          <dd>
            <ul className="calendar-attendee-statuses" aria-label="Attendees" data-testid="calendar-attendee-statuses">
              {guestList.items.map((attendee, index) => (
                <li key={`${attendee.email.toLowerCase()}-${index}`} className="calendar-attendee-status-row" data-status={attendee.status}>
                  <span className="calendar-attendee-person">
                    {attendee.name && attendee.name.toLowerCase() !== attendee.email.toLowerCase() && (
                      <span className="calendar-attendee-name">{attendee.name}</span>
                    )}
                    <ComposeLink address={attendee.email} name={attendee.name} onOpen={onClose} />
                  </span>
                  <span className="calendar-attendee-badge" data-status={attendee.status}>
                    {attendeeStatusLabel(attendee.status)}
                  </span>
                </li>
              ))}
            </ul>
          </dd>
        </>
      ) : guestList.kind === 'addresses' && <><dt>Attendees</dt><dd><ComposeLinks addresses={guestList.items} onOpen={onClose} /></dd></>}
      {!!shown.alarm_offsets?.length && <><dt>Reminders</dt><dd>{shown.alarm_offsets
        .map(({ minutes_before }) => formatAlarmOffset(minutes_before)).join(', ')}</dd></>}
      {recurring && <><dt>Repeats</dt><dd>{event?.recurrence_summary || 'Recurring series'}</dd></>}
      {event?.sync_state && <><dt>Sync</dt><dd role="status">{event.sync_state === 'failed'
        ? 'Not sent to the provider yet. Outpost will retry' + (event.sync_detail ? ': ' + event.sync_detail : '.')
        : 'Waiting to send to the provider'}</dd></>}
    </dl>}
    {shown && providerSynced && <p className="text-xs">Edits and deletes here also change this event on the provider.</p>}
    {showInvitationResponse && event && (
      <InvitationResponse
        event={event}
        source={{
          start: shown?.start ?? (selection === 'new' ? '' : selection.start),
          end: shown?.end ?? (selection === 'new' ? '' : selection.end),
          allDay: (shown?.start ?? (selection === 'new' ? '' : selection.start)).length === 10,
        }}
        seriesSource={{
          start: event.start,
          end: event.end,
          allDay: event.start.length === 10,
        }}
        timezone={timezone}
        recurrenceID={recurrenceID}
        pending={pending}
        proposing={proposingCounter}
        onProposingChange={(open) => {
          setCounterStatus('');
          setProposingCounter(open);
        }}
        statusMessage={counterStatus || undefined}
        respond={handleRespondClick}
        counter={submitCounter}
        buttonRef={(status, element) => { responseButtons.current[status] = element; }}
        proposeButtonRef={(element) => { proposeCounterButton.current = element; }}
      />
    )}
    {event?.linked_email && (
      <div className="calendar-event-linked-email" data-testid="calendar-event-linked-email">
        <span className="calendar-event-linked-email-heading">Linked email</span>
        {event.linked_email.status === 'deleted' ? (
          <div className="calendar-linked-email-row" data-status="deleted">
            <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="calendar-linked-email-text">
              <span className="calendar-linked-email-subject" title={event.linked_email.subject || '(No subject)'}>
                {event.linked_email.subject || '(No subject)'}
              </span>
              {event.linked_email.sender && (
                <span className="calendar-linked-email-sender">{event.linked_email.sender}</span>
              )}
            </span>
            <span className="calendar-linked-email-status" data-status="deleted">Deleted</span>
          </div>
        ) : (
          <Link
            to="/mail"
            search={{ message: event.linked_email.message_id }}
            className="calendar-linked-email-row calendar-linked-email-link"
            data-status={event.linked_email.status}
            onClick={onClose}
          >
            <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
            <span className="calendar-linked-email-text">
              <span className="calendar-linked-email-subject" title={event.linked_email.subject || '(No subject)'}>
                {event.linked_email.subject || '(No subject)'}
              </span>
              {event.linked_email.sender && (
                <span className="calendar-linked-email-sender">{event.linked_email.sender}</span>
              )}
            </span>
            {event.linked_email.status === 'in_trash' && (
              <span className="calendar-linked-email-status" data-status="in_trash">In Trash</span>
            )}
          </Link>
        )}
      </div>
    )}
    {selection !== 'new' && eventID && (
      <LinkedTasksList
        userID={userID}
        kind="event"
        targetID={eventID}
        compact
        testID="calendar-event-linked-tasks"
        onOpenTask={(task) => {
          onClose();
          openTaskDialog(task.ref);
        }}
      />
    )}
  </>;

  const replaceDraftDialog = confirmReplaceDraft && (
    <ConfirmDialog
      title="Discard your unsaved event draft?"
      message="You have unsaved edits to another event. Discard them to edit this event, or resume your draft."
      confirmLabel="Discard draft"
      cancelLabel="Resume draft"
      destructive
      testID="discard-calendar-draft"
      onConfirm={() => {
        setConfirmReplaceDraft(false);
        useCalendarEventDraft.getState().clear(userID);
        enterEditMode();
      }}
      close={() => {
        setConfirmReplaceDraft(false);
        onClose();
      }}
    />
  );

  const quickEditDirty = Boolean(
    quick &&
      (quick.draft.summary !== quick.before.summary ||
        quick.draft.calendar_id !== quick.before.calendar_id ||
        quick.draft.day !== quick.before.day ||
        quick.draft.allDay !== quick.before.allDay ||
        quick.draft.start !== quick.before.start ||
        quick.draft.end !== quick.before.end),
  );

  // On a phone, quick-editing uses the shared bottom sheet with dirty-guard
  // protection and Back history; reading stays in a bottom Sheet.
  if (inPopover && isPhone && mode === 'quickEdit' && quickForm) return (
    <>
      <Sheet
        title={title}
        testID="calendar-event-popover"
        phoneForm="sheet"
        dirty={pending || quickEditDirty}
        initialFocus={titleInput}
        finalFocus={() => false}
        close={(reason) => {
          if (pending) return false;
          useCalendarEventDraft.getState().clear(userID);
          if (reason === 'outside-press' || reason === 'swipe-down') {
            onClose();
          } else {
            cancelledAction.current = 'edit';
            setMode('details');
          }
        }}
      >
        {quickForm}
      </Sheet>
      {replaceDraftDialog}
    </>
  );

  // On a phone the event opens in a bottom sheet with the same contents.
  if (inPopover && isPhone) return (
    <>
      <Sheet title={title} testID="calendar-event-popover" phoneForm="sheet" close={(reason) => popoverClosed(false, reason)}
        initialFocus={undefined} finalFocus={() => false} trailing={readActions}>
        <div className="calendar-event-read" onKeyDown={deleteKey}>{readBody}</div>
      </Sheet>
      {replaceDraftDialog}
    </>
  );

  if (inPopover) return (
    <>
      <Popover label={title} open side={anchor ? 'right' : 'bottom'} align="start"
        anchor={() => anchor?.isConnected ? anchor
          : document.querySelector<HTMLElement>('.calendar-event[data-selected]') ?? new DOMRect(window.innerWidth / 2 - 176, 96, 352, 0)}
        initialFocus={mode === 'quickEdit' ? titleInput : heading} finalFocus={() => false}
        onOpenChange={popoverClosed} className="calendar-event-popover" testID="calendar-event-popover">
        {quickForm ? <>
          <h2 id={id} ref={heading} tabIndex={-1} className="sr-only">{title}</h2>
          {quickForm}
        </> : <div className="calendar-event-read" onKeyDown={deleteKey}>
          <div className="calendar-event-popover-head">
            <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
            {readActions}
          </div>
          {readBody}
        </div>}
      </Popover>
      {replaceDraftDialog}
    </>
  );

  const dialogClasses = [
    'calendar-event-dialog',
    full ? 'calendar-event-dialog-full' : '',
    isPhonePage ? PHONE_OVERLAY_CLASSES.page : isPhoneSheet ? PHONE_OVERLAY_CLASSES.sheet : '',
  ].filter(Boolean).join(' ');

  const dialogElement = (
    <dialog
      ref={setDialogNode}
      open={draftEditor && !isPhone ? true : undefined}
      data-draft-editor={draftEditor ? 'true' : undefined}
      data-phone-form={isPhonePage ? 'page' : isPhoneSheet ? 'sheet' : undefined}
      className={dialogClasses}
      aria-labelledby={id}
      aria-describedby={mode === 'respondScope' ? id + '-respond-desc' : undefined}
      onCancel={(cancelEvent) => {
        if (cancelEvent.target !== cancelEvent.currentTarget) return;
        cancelEvent.preventDefault();
        if (isPhone) {
          const el = cancelEvent.currentTarget;
          cancelHandledRef.current = true;
          const keptOpen = handlePhoneBack() === false;
          keepModalOpenRef.current = keptOpen;
          // If the browser honored preventDefault(), el.open stays true and no
          // `close` event is queued; clear the single-shot flags so later close
          // events aren't ignored. If CloseWatcher still closed the dialog,
          // el.open is already false before this microtask runs and onClose
          // consumes the flags below.
          queueMicrotask(() => {
            if (el.open) {
              cancelHandledRef.current = false;
              keepModalOpenRef.current = false;
            }
          });
        } else {
          dismiss();
        }
      }}
      onClose={(closeEvent) => {
        if (closeEvent.target !== closeEvent.currentTarget) return;
        if (programmaticCloseCountRef.current > 0) {
          programmaticCloseCountRef.current -= 1;
          return;
        }
        const el = closeEvent.currentTarget;
        const alreadyHandled = cancelHandledRef.current;
        cancelHandledRef.current = false;
        if (keepModalOpenRef.current) {
          keepModalOpenRef.current = false;
          if (!inPopoverRef.current && useModalDialogRef.current && !el.open) {
            el.showModal();
          }
          return;
        }
        if (alreadyHandled) return;
        if (isPhone && useModalDialogRef.current) {
          const keptOpen = handlePhoneBack() === false;
          if (keptOpen && !el.open) {
            el.showModal();
          }
        }
      }}
      onPointerDown={phoneOverlay.dialogProps.onPointerDown}
      onPointerUp={phoneOverlay.dialogProps.onPointerUp}
      onKeyDown={draftEditor && !isPhone ? (keyEvent) => {
        if (keyEvent.key === 'Escape' && !keyEvent.defaultPrevented && !keyEvent.nativeEvent.isComposing) {
          keyEvent.preventDefault();
          dismiss();
        }
      } : undefined}
    >
      {isPhoneSheet && (
        <div className={PHONE_OVERLAY_CLASSES.handle} aria-hidden="true" data-testid="calendar-event-sheet-handle" />
      )}
      {isPhonePage ? (
        <header className={PHONE_OVERLAY_CLASSES.pageBar}>
          <button
            type="button"
            className="icon-button phone-page-back"
            aria-label="Back"
            data-testid="calendar-event-back"
            disabled={pending}
            onClick={() => { handlePhoneBack(); }}
          >
            <ArrowLeft size={18} aria-hidden="true" />
          </button>
          <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
          <button
            type="submit"
            form={formId}
            className="primary-button"
            data-testid="calendar-event-save"
            disabled={pending || readOnly}
          >
            {wholeSeries ? 'Save series' : 'Save'}
          </button>
        </header>
      ) : null}
      <div className={isPhonePage ? 'calendar-event-page-body' : isPhoneSheet ? 'calendar-event-sheet-body' : 'calendar-event-dialog-inner'}>
        {!isPhonePage ? (
          <div className="calendar-event-dialog-head">
            <h2 id={id} ref={heading} tabIndex={-1}>{title}</h2>
            {selection === 'new' && seedInferred && (mode === 'create' || mode === 'quick') && (
              <p className="calendar-event-inferred-hint" data-testid="calendar-inferred-hint">
                <Mail size={13} strokeWidth={1.75} aria-hidden="true" />
                <span>Suggested from email</span>
              </p>
            )}
          </div>
        ) : (
          selection === 'new' && seedInferred && (mode === 'create' || mode === 'quick') && (
            <p className="calendar-event-inferred-hint" data-testid="calendar-inferred-hint">
              <Mail size={13} strokeWidth={1.75} aria-hidden="true" />
              <span>Suggested from email</span>
            </p>
          )
        )}
        {error && <p role="alert" tabIndex={-1} ref={errorMessage}>{error}</p>}
        {(
          <form id={formId} ref={formRef} onSubmit={submit} aria-busy={pending}>
          <fieldset disabled={pending} className="calendar-event-fields" aria-label={title}>
            {timeChange && <>
              <p>{timeChange.kind === 'move' ? 'New start' : 'New end'} · {detailTime(
                timeChange.kind === 'move' ? timeChange.start : timeChange.end, format, timezone,
              )}</p>
              {details.isPending && <p role="status">Loading series…</p>}
              {details.isError && <p role="alert">Could not load the series.</p>}
              {staleSelection && <p role="status">This series changed. Close this dialog and try again.</p>}
              {readOnly && <p role="status">This Calendar is read only.</p>}
              {seriesLocked && <small>To change the entire series, use the event editor.</small>}
            </>}
            {(mode === 'editScope' || (mode === 'delete' && scoped)) &&
              <RecurrenceScopeField scope={scope} onChange={setScope} seriesLocked={seriesLocked} />}
            {mode === 'respondScope' ? (
              <>
                <p>{shown?.summary || 'Untitled event'}{when ? ` · ${when.day}` : ''}</p>
                <p id={id + '-respond-desc'}>
                  Apply your answer to this event only, or to all events in the series?
                </p>
              </>
            ) : mode === 'invite' && sendStep ? <InvitationStep plan={sendStep.plan} senders={senders} failed={sendersFailed}
              senderID={chosenSender} onSender={setSenderID} />
              : mode === 'duplicate' ? calendarField : mode === 'delete' ? <>
              <p>{shown?.summary || 'Untitled event'}</p>
              {scoped && (
                <p data-testid="calendar-delete-trash-note">
                  {wholeSeries
                    ? 'This moves every occurrence in the series to Trash for 30 days.'
                    : scope === 'following'
                      ? 'This moves this and all following occurrences to Trash for 30 days.'
                      : 'This moves this occurrence to Trash for 30 days.'}
                </p>
              )}
              {askFollowingTasks && (
                <p data-testid="calendar-delete-following-note">
                  {followingTaskCount === 1
                    ? '1 task follows this event. Deleted tasks move to Trash.'
                    : `${followingTaskCount} tasks follow this event. Deleted tasks move to Trash.`}
                </p>
              )}
            </> : mode !== 'editScope' && (
              <>
                <label>Event title<input ref={titleInput} required maxLength={255} value={draft.summary}
                  aria-invalid={titleError ? true : undefined}
                  aria-describedby={titleError ? titleErrorId : undefined}
                  onChange={(change) => update('summary', change.currentTarget.value)} /></label>
                {titleError && (
                  <p id={titleErrorId} className="calendar-event-error" role="alert" data-testid="calendar-event-title-error">
                    {titleError}
                  </p>
                )}
                {(!scoped || scope !== 'occurrence') && calendarField}
                <label className="calendar-event-all-day"><input type="checkbox" checked={draft.allDay} disabled={timingLocked}
                  onChange={(change) => toggleAllDay(change.currentTarget.checked)} /> All day</label>
                {draft.allDay ? (
                  <div className="calendar-event-times">
                    <div className="calendar-field">
                      <label id={startDateLabelId} htmlFor={startDateId}>Start date</label>
                      <DatePicker
                        id={startDateId}
                        labelledBy={startDateLabelId}
                        popoverLabel="Choose start date"
                        value={draft.start}
                        disabled={pending || timingLocked}
                        invalid={timingError?.field === 'start'}
                        describedBy={startDescribedBy}
                        size="compact"
                        testID="calendar-event-start-date"
                        onChange={(nextDate) => {
                          if (nextDate) updateStart(nextDate);
                        }}
                      />
                    </div>
                    {(full || createTime?.end) && (
                      <div className="calendar-field">
                        <label id={endDateLabelId} htmlFor={endDateId}>End date</label>
                        <DatePicker
                          id={endDateId}
                          labelledBy={endDateLabelId}
                          popoverLabel="Choose end date"
                          placeholder="Optional"
                          value={allDayEndToInclusive(draft.end)}
                          allowClear
                          clearLabel="Clear end date"
                          disabled={pending}
                          invalid={timingError?.field === 'end'}
                          describedBy={endDescribedBy}
                          size="compact"
                          testID="calendar-event-end-date"
                          onChange={(nextDate) => update('end', allDayEndToExclusive(nextDate))}
                        />
                      </div>
                    )}
                  </div>
                ) : (
                  <div className="calendar-event-datetime-stack">
                    <div className="calendar-event-datetime-row">
                      <div className="calendar-field">
                        <label id={startDateLabelId} htmlFor={startDateId}>Start date</label>
                        <DatePicker
                          id={startDateId}
                          labelledBy={startDateLabelId}
                          popoverLabel="Choose start date"
                          value={startParts.date}
                          disabled={pending || timingLocked}
                          invalid={timingError?.field === 'start'}
                          describedBy={startDescribedBy}
                          size="compact"
                          testID="calendar-event-start-date"
                          onChange={(nextDate) => {
                            if (nextDate) updateStart(updateTimedStartDate(nextDate, draft.start));
                          }}
                        />
                      </div>
                      <div className="calendar-field">
                        <label htmlFor={startTimeId}>Start time</label>
                        <TimeCombobox
                          id={startTimeId}
                          popupLabel="Start time options"
                          value={startParts.time}
                          timeFormat={format}
                          stepMinutes={30}
                          required
                          disabled={pending || timingLocked}
                          invalid={timingError?.field === 'start'}
                          describedBy={startDescribedBy}
                          size="compact"
                          testID="calendar-event-start-time"
                          onValidityChange={(valid) => { startTimeValidRef.current = valid; }}
                          onChange={(nextTime) => {
                            if (nextTime) updateStart(updateTimedStartTime(nextTime, draft.start, date));
                          }}
                        />
                      </div>
                    </div>
                    {(full || createTime?.end) && (
                      <div className="calendar-event-datetime-row">
                        <div className="calendar-field">
                          <label id={endDateLabelId} htmlFor={endDateId}>End date</label>
                          <DatePicker
                            id={endDateId}
                            labelledBy={endDateLabelId}
                            popoverLabel="Choose end date"
                            placeholder="Optional"
                            value={endParts.date}
                            allowClear
                            clearLabel="Clear end date"
                            disabled={pending}
                            invalid={timingError?.field === 'end'}
                            describedBy={endDescribedBy}
                            size="compact"
                            testID="calendar-event-end-date"
                            onChange={(nextDate) => update('end', updateTimedEndDate(nextDate, draft.end, draft.start))}
                          />
                        </div>
                        <div className="calendar-field">
                          <label htmlFor={endTimeId}>End time</label>
                          <TimeCombobox
                            id={endTimeId}
                            popupLabel="End time options"
                            placeholder="Optional"
                            value={endParts.time}
                            timeFormat={format}
                            stepMinutes={sameTimedDay ? 15 : 30}
                            referenceMinutes={sameTimedDay ? startMinutes : undefined}
                            showDuration={sameTimedDay && startMinutes !== undefined}
                            allowMidnightEnd={sameTimedDay}
                            allowClear
                            clearLabel="Clear end time"
                            disabled={pending}
                            invalid={timingError?.field === 'end'}
                            describedBy={endDescribedBy}
                            size="compact"
                            testID="calendar-event-end-time"
                            onValidityChange={(valid) => { endTimeValidRef.current = valid; }}
                            onChange={(nextTime) => update('end', updateTimedEndTime(nextTime, draft.end, draft.start, date))}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                )}
                {timingError && (
                  <p id={timingErrorId} className="calendar-event-error" role="alert" data-testid="calendar-event-timing-error">
                    {timingError.message}
                  </p>
                )}
                {full && !draft.allDay && <TimeZoneField label="Event time zone" value={draft.timezone} zones={zoneOptions}
                  popoverList showOptionsOnOpen disabled={timingLocked} onChange={(zone) => update('timezone', zone)} />}
                <label>Location<input value={draft.location} onChange={(change) => update('location', change.currentTarget.value)} /></label>
                {full && <>
                  {(!scoped || scope !== 'occurrence') && <RecurrenceEditor original={wholeSeries ? snapshot?.recurrence : undefined}
                    advancedSummary={scoped && scope === 'following' ? 'The remaining recurrence stays in effect.' : advancedSummary}
                    preserveLabel={scoped && scope === 'following' ? 'Keep remaining schedule' : undefined} start={draft.start}
                    onChange={updateRecurrence} />}
                  <AlarmEditor alarms={draft.alarms} otherAlarms={alarmEditSource?.other_alarms ?? 0}
                    onChange={(alarms) => update('alarms', alarms)} />
                  {mode === 'edit' && (wholeSeries || scope === 'following') && <p>Occurrences with their own reminders keep those reminders.</p>}
                  <label>Video meeting link<input inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="https://" value={draft.conference_url} onChange={(change) => update('conference_url', change.currentTarget.value)} /></label>
                  <label>URL<input inputMode="url" autoCapitalize="none" autoCorrect="off" spellCheck={false} placeholder="https://" value={draft.url} onChange={(change) => update('url', change.currentTarget.value)} /></label>
                  <label>Description<textarea rows={3} value={draft.description} onChange={(change) => update('description', change.currentTarget.value)} /></label>
                  {draft.linkedEmail && (
                    <div className="calendar-linked-email-field" data-testid="calendar-form-linked-email">
                      <span className="calendar-linked-email-label">Linked email</span>
                      <div className="calendar-linked-email-chip" data-status={draft.linkedEmail.status ?? 'live'}>
                        <Mail size={14} strokeWidth={1.75} aria-hidden="true" />
                        <span className="calendar-linked-email-text">
                          <span className="calendar-linked-email-subject" title={draft.linkedEmail.subject || '(No subject)'}>
                            {draft.linkedEmail.subject || '(No subject)'}
                          </span>
                          {draft.linkedEmail.sender && (
                            <span className="calendar-linked-email-sender">{draft.linkedEmail.sender}</span>
                          )}
                        </span>
                        {draft.linkedEmail.status === 'in_trash' && (
                          <span className="calendar-linked-email-status" data-status="in_trash">In Trash</span>
                        )}
                        {draft.linkedEmail.status === 'deleted' && (
                          <span className="calendar-linked-email-status" data-status="deleted">Deleted</span>
                        )}
                        {(!scoped || wholeSeries) && (
                          <button
                            type="button"
                            className="calendar-linked-email-remove"
                            aria-label="Remove linked email"
                            onClick={() => update('linkedEmail', undefined)}
                          >
                            <X size={14} strokeWidth={1.75} aria-hidden="true" />
                          </button>
                        )}
                      </div>
                      <small>
                        {scoped && !wholeSeries
                          ? 'Linked email applies to the entire series. Edit the entire series to remove it.'
                          : 'Private to you in Outpost. Never synced to external calendars or sent to attendees.'}
                      </small>
                    </div>
                  )}
                  <label>Availability<select value={draft.availability} onChange={(change) => update('availability', change.currentTarget.value === 'free' ? 'free' : 'busy')}>
                    <option value="busy">Busy</option><option value="free">Free</option>
                  </select></label>
                  <AttendeeField userID={userID} attendees={draft.attendees} excludedSelf={draft.hiddenSelfAttendees} text={draft.attendeeText}
                    setAttendees={(change) => setDraft((current) => ({ ...current, attendees: change(current.attendees) }))}
                    setText={(attendeeText) => update('attendeeText', attendeeText)} />
                  {noSender && <NoSenderNotice />}
                </>}
              </>
            )}
            {providerSynced && mode !== 'respondScope' && <small>Saving sends this change to the provider account.</small>}
            {providerSynced && mode === 'respondScope' && <small>Your answer goes to the organizer through the provider account.</small>}
            {mode === 'respondScope' ? <div className="calendar-event-actions">
              <button ref={cancelButton} className="secondary-button" type="button" onClick={dismiss}>Cancel</button>
              <button
                className="secondary-button"
                type="button"
                data-testid="calendar-rsvp-all-events"
                onClick={() => pendingResponse && submitResponse(pendingResponse, 'series')}
              >
                All events
              </button>
              <button
                ref={thisEventOnlyButton}
                className="primary-button"
                type="button"
                data-testid="calendar-rsvp-this-event"
                onClick={() => pendingResponse && submitResponse(pendingResponse, 'occurrence')}
              >
                This event only
              </button>
            </div> : mode === 'invite' && sendStep ? <div className="calendar-event-actions">
              <button className="secondary-button" type="button" onClick={dismiss}>Back</button>
              <button className="secondary-button" type="button" onClick={() => commit(sendStep.from, undefined, draft, sendStep.followingTasksAction)}>Don't send</button>
              <button ref={sendButton} className="primary-button" type="submit" disabled={!chosenSender}>Send</button>
            </div> : askFollowingTasks ? <div className="calendar-event-actions">
              <button ref={cancelButton} className="secondary-button" type="button" onClick={dismiss}>Cancel</button>
              <button
                className="secondary-button"
                type="button"
                data-testid="calendar-delete-event-only"
                disabled={readOnly}
                onClick={() => triggerFollowingDelete('keep')}
              >
                Move only the event to Trash
              </button>
              <button
                className="primary-button"
                type="button"
                data-tone="danger"
                data-testid="calendar-delete-event-and-tasks"
                disabled={readOnly}
                onClick={() => triggerFollowingDelete('delete')}
              >
                {deleteEventWithFollowingTasksLabel(followingTaskCount)}
              </button>
            </div> : <div className="calendar-event-actions">
              {mode === 'quick' && <button className="secondary-button" type="button" onClick={() => setMode('create')}>More options</button>}
              <button ref={cancelButton} className="secondary-button" type="button" onClick={dismiss}>Cancel</button>
              {!isPhonePage && (
                <button className="primary-button" type="submit" data-tone={mode === 'delete' ? 'danger' : undefined}
                  disabled={(readOnly && mode !== 'duplicate') || (!!timeChange && (!event || staleSelection || (seriesLocked && scope === 'series')))}>
                  {timeChange ? 'Save changes' : mode === 'editScope' ? 'Continue' : mode === 'delete' ? 'Move to Trash'
                  : mode === 'duplicate' ? title : wholeSeries ? 'Save series' : 'Save event'}</button>
              )}
            </div>}
          </fieldset>
        </form>
      )}
      </div>
    </dialog>
  );

  return draftEditor && !isPhone ? <div className="calendar-event-dialog-backdrop">{dialogElement}</div> : dialogElement;
}

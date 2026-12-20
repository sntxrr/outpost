import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import {
  Bell,
  Mail,
  Plus,
  Trash2,
  Users,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useMemo, useRef, useState } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  RecurrenceEditor,
  TimeZonePicker,
  allDayExclusiveEndToInclusive,
  allDayInclusiveEndToExclusive,
  combineWallDateTime,
  filterWritableCalendars,
  formatWallDate,
  formatWallTime,
  getDeviceTimeZone,
  instantToWallClock,
  isValidTimeZone,
  normalizeRecurrenceRule,
  parseApiRecurrenceRule,
  serializeRecurrenceRuleToApi,
  shiftEndForStartChange,
  splitWallDateTime,
  toggleAllDayWindow,
  validateAllDayRange,
  validateRecurrenceRule,
  validateTimedRange,
  type CalendarDateTimePreferences,
  type CalendarResource,
  type RecurrenceRule,
  type RememberedTimedWindow,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  enqueueCalendarEventCreate,
  enqueueCalendarEventPatch,
  type CalendarEventPatchFieldsPayload,
  type PendingChangesEngine,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import {
  HairlineDivider,
  MODAL_SUPPORTED_ORIENTATIONS,
  PersonAvatar,
  shadowTokenToStyle,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import { safeHttpsCalendarUrl } from './CalendarEventDetailPane';
import {
  AllWritableCalendarPicker,
  resolveDefaultWritableCalendarId,
  type CalendarEventEditorDraft,
} from './CalendarQuickCreateSheet';
import {
  CALENDAR_QUERY_KEYS,
  createCalendarEvent,
  editCalendarEvent,
  filterSendingIdentitiesForOrganizer,
  useCalendarSendingIdentitiesQuery,
  type CalendarCreateEventBody,
  type CalendarEditEventBody,
  type CalendarEventDocument,
  type CalendarEventEditScope,
  type CalendarSendingIdentity,
} from './calendar-queries';

const EMPTY_SENDING_IDENTITIES: readonly CalendarSendingIdentity[] = [];

export type { CalendarEventEditorDraft } from './CalendarQuickCreateSheet';

export interface CalendarReminderDraft {
  readonly key: number;
  readonly position?: number;
  readonly minutes: string;
}

export interface CalendarEditorFormState {
  readonly summary: string;
  readonly calendarId: string;
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
  readonly timezone: string;
  readonly recurrence?: RecurrenceRule;
  readonly location: string;
  readonly conferenceUrl: string;
  readonly url: string;
  readonly availability: 'busy' | 'free';
  readonly attendees: readonly string[];
  readonly reminders: readonly CalendarReminderDraft[];
  readonly description: string;
  readonly unlinkEmail: boolean;
}

export interface GuestInvitationPlan {
  readonly invite: readonly string[];
  readonly update: readonly string[];
  readonly cancel: readonly string[];
}

const EMAIL_CANDIDATE_RE = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

function attendeeKey(email: string): string {
  const trimmed = email.trim();
  const at = trimmed.lastIndexOf('@') + 1;
  return at > 0 ? trimmed.slice(0, at) + trimmed.slice(at).toLowerCase() : trimmed.toLowerCase();
}

function addUniqueAttendees(existing: readonly string[], rawInput: string): readonly string[] {
  const parts = rawInput
    .split(/[,;\n]+/)
    .map((p) => p.trim())
    .filter((p) => EMAIL_CANDIDATE_RE.test(p));
  if (parts.length === 0) return existing;
  const seen = new Set(existing.map(attendeeKey));
  const next = [...existing];
  for (const email of parts) {
    const key = attendeeKey(email);
    if (!seen.has(key)) {
      seen.add(key);
      next.push(email);
    }
  }
  return next;
}

function ensureWallSeconds(date: string, time: string): string {
  const wall = combineWallDateTime(date.trim(), time.trim().slice(0, 5));
  return wall.length === 16 ? `${wall}:00` : wall;
}

function buildGuestInvitationPlan(
  before: readonly string[],
  after: readonly string[],
  eventDetailsChanged: boolean,
): GuestInvitationPlan {
  const had = new Set(before.map(attendeeKey));
  const has = new Set(after.map(attendeeKey));
  return {
    invite: after.filter((e) => !had.has(attendeeKey(e))),
    update: eventDetailsChanged ? after.filter((e) => had.has(attendeeKey(e))) : [],
    cancel: before.filter((e) => !has.has(attendeeKey(e))),
  };
}

function isPlanNonEmpty(plan: GuestInvitationPlan): boolean {
  return plan.invite.length + plan.update.length + plan.cancel.length > 0;
}

function allPlanRecipients(plan: GuestInvitationPlan): readonly string[] {
  return [...plan.invite, ...plan.update, ...plan.cancel];
}

function serializeReminders(reminders: readonly CalendarReminderDraft[]) {
  return reminders
    .map((r) => {
      const parsed = Number.parseInt(r.minutes.trim(), 10);
      if (!Number.isFinite(parsed) || parsed < 0 || parsed > 43200) return null;
      return {
        minutes_before: parsed,
        ...(r.position !== undefined ? { position: r.position } : {}),
      };
    })
    .filter((x): x is { minutes_before: number; position?: number } => x !== null);
}

function normalizeStartEndFromDocument(
  doc: CalendarEventDocument,
  fallbackZone: string,
): {
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
  readonly timezone: string;
} {
  const isAllDay = doc.start.length === 10;
  const tz =
    doc.timezone && isValidTimeZone(doc.timezone)
      ? doc.timezone
      : doc.start_zone && isValidTimeZone(doc.start_zone)
        ? doc.start_zone
        : fallbackZone;

  if (isAllDay) {
    const startDate = doc.start.slice(0, 10);
    const inclusiveEnd = doc.end ? allDayExclusiveEndToInclusive(doc.end.slice(0, 10)) : startDate;
    return {
      allDay: true,
      startDate,
      startTime: '09:00',
      endDate: inclusiveEnd || startDate,
      endTime: '10:00',
      timezone: tz,
    };
  }

  const rawWallStart =
    doc.wall_start ||
    (/(Z|[+-]\d{2}:?\d{2})$/i.test(doc.start)
      ? instantToWallClock(Date.parse(doc.start), tz)
      : doc.start);
  const rawWallEnd =
    doc.wall_end ||
    (/(Z|[+-]\d{2}:?\d{2})$/i.test(doc.end)
      ? instantToWallClock(Date.parse(doc.end), tz)
      : doc.end);
  const startParts = splitWallDateTime(rawWallStart);
  const endParts = splitWallDateTime(rawWallEnd);
  return {
    allDay: false,
    startDate: startParts.date || '2026-12-09',
    startTime: (startParts.time || '09:00').slice(0, 5),
    endDate: endParts.date || startParts.date || '2026-12-09',
    endTime: (endParts.time || '10:00').slice(0, 5),
    timezone: tz,
  };
}

function buildInitialEditorState(options: {
  readonly mode: 'create' | 'edit';
  readonly eventDocument?: CalendarEventDocument | null;
  readonly initialDraft?: CalendarEventEditorDraft | null;
  readonly calendars: readonly CalendarResource[];
  readonly defaultCalendarId?: string | null;
  readonly fallbackZone: string;
}): CalendarEditorFormState {
  if (options.mode === 'edit' && options.eventDocument) {
    const doc = options.eventDocument;
    const timing = normalizeStartEndFromDocument(doc, options.fallbackZone);
    return {
      summary: doc.summary ?? '',
      calendarId: doc.calendar_id,
      allDay: timing.allDay,
      startDate: timing.startDate,
      startTime: timing.startTime,
      endDate: timing.endDate,
      endTime: timing.endTime,
      timezone: timing.timezone,
      recurrence: doc.recurrence ? (parseApiRecurrenceRule(doc.recurrence) ?? undefined) : undefined,
      location: doc.location ?? '',
      conferenceUrl: doc.conference_url ?? '',
      url: doc.url ?? '',
      availability: doc.availability ?? 'busy',
      attendees: doc.attendees ? [...doc.attendees] : [],
      reminders: (doc.alarm_offsets ?? []).map((alarm, idx) => ({
        key: idx,
        position: alarm.position,
        minutes: String(alarm.minutes_before),
      })),
      description: doc.description ?? '',
      unlinkEmail: false,
    };
  }

  const draft = options.initialDraft;
  const calId =
    draft?.calendarId ||
    resolveDefaultWritableCalendarId(options.calendars, options.defaultCalendarId);
  return {
    summary: draft?.summary ?? '',
    calendarId: calId,
    allDay: draft?.allDay ?? false,
    startDate: draft?.startDate ?? '2026-12-09',
    startTime: (draft?.startTime ?? '09:00').slice(0, 5),
    endDate: draft?.endDate ?? draft?.startDate ?? '2026-12-09',
    endTime: (draft?.endTime ?? '10:00').slice(0, 5),
    timezone: draft?.timezone ?? options.fallbackZone,
    recurrence: undefined,
    location: draft?.location ?? '',
    conferenceUrl: '',
    url: draft?.url ?? '',
    availability: 'busy',
    attendees: [],
    reminders: [],
    description: '',
    unlinkEmail: false,
  };
}

/**
 * Computes the recurrence field delta for an online `PATCH /api/v1/calendar/events/{id}`:
 * - Never sends `recurrence` for `'occurrence'` or `'following'` scopes (server rejects it).
 * - Omits `recurrence` when the rule is unchanged from `original.recurrence`.
 * - Sends `{ frequency: 'none' }` (`includeNone: true`) when removing repeat on a
 *   previously recurring series.
 */
export function buildCalendarRecurrencePatchField(
  original: CalendarEventDocument,
  nextRecurrence: RecurrenceRule | undefined,
  scope?: CalendarEventEditScope,
): RecurrenceRule | undefined {
  if (original.recurring && scope && scope !== 'series') {
    return undefined;
  }
  const origNormalized = normalizeRecurrenceRule(
    original.recurrence ? parseApiRecurrenceRule(original.recurrence) : null,
  );
  const nextNormalized = normalizeRecurrenceRule(nextRecurrence);
  if (JSON.stringify(origNormalized) === JSON.stringify(nextNormalized)) {
    return undefined;
  }
  if (nextNormalized.frequency === 'none') {
    return original.recurring
      ? serializeRecurrenceRuleToApi(nextNormalized, { includeNone: true })
      : undefined;
  }
  return serializeRecurrenceRuleToApi(nextNormalized);
}

/**
 * Pure field-delta builder comparing an existing `CalendarEventDocument` with edited
 * form state so both online `PATCH` and offline `#1113` `enqueueCalendarEventPatch`
 * transmit strictly changed fields (never whole-object overwrites).
 */
export function buildCalendarEventPatchDelta(
  original: CalendarEventDocument,
  next: CalendarEditorFormState,
): CalendarEventPatchFieldsPayload {
  const delta: Record<string, unknown> = {};
  const origTiming = normalizeStartEndFromDocument(original, next.timezone || 'UTC');

  const nextSummary = next.summary.trim();
  if (nextSummary !== (original.summary ?? '').trim()) {
    delta.summary = nextSummary;
  }
  if (next.calendarId && next.calendarId !== original.calendar_id) {
    delta.calendar_id = next.calendarId;
  }

  const origStart = origTiming.allDay
    ? origTiming.startDate
    : ensureWallSeconds(origTiming.startDate, origTiming.startTime);
  const origEnd = origTiming.allDay
    ? allDayInclusiveEndToExclusive(origTiming.endDate)
    : ensureWallSeconds(origTiming.endDate, origTiming.endTime);

  const nextStart = next.allDay
    ? next.startDate
    : ensureWallSeconds(next.startDate, next.startTime);
  const nextEnd = next.allDay
    ? allDayInclusiveEndToExclusive(next.endDate || next.startDate)
    : ensureWallSeconds(next.endDate || next.startDate, next.endTime);

  if (nextStart !== origStart || next.allDay !== origTiming.allDay) {
    delta.start = nextStart;
  }
  if (nextEnd !== origEnd || next.allDay !== origTiming.allDay) {
    delta.end = nextEnd;
  }
  if (!next.allDay && next.timezone !== (original.timezone ?? origTiming.timezone)) {
    delta.timezone = next.timezone;
  }
  if (next.location.trim() !== (original.location ?? '').trim()) {
    delta.location = next.location.trim();
  }
  if (next.conferenceUrl.trim() !== (original.conference_url ?? '').trim()) {
    delta.conference_url = next.conferenceUrl.trim();
  }
  if (next.url.trim() !== (original.url ?? '').trim()) {
    delta.url = next.url.trim();
  }
  if (next.description !== (original.description ?? '')) {
    delta.description = next.description;
  }
  if (next.availability !== (original.availability ?? 'busy')) {
    delta.availability = next.availability;
  }

  const origAttendees = (original.attendees ?? []).map(attendeeKey).sort().join('|');
  const nextAttendees = next.attendees.map(attendeeKey).sort().join('|');
  if (origAttendees !== nextAttendees) {
    delta.attendees = [...next.attendees];
  }

  const origAlarms = JSON.stringify(
    (original.alarm_offsets ?? []).map((a) => ({
      minutes_before: a.minutes_before,
      ...(a.position !== undefined ? { position: a.position } : {}),
    })),
  );
  const serializedAlarms = serializeReminders(next.reminders);
  if (origAlarms !== JSON.stringify(serializedAlarms)) {
    delta.alarm_offsets = serializedAlarms;
  }

  if (next.unlinkEmail && original.linked_email) {
    delta.linked_email_id = null;
  }

  return delta as CalendarEventPatchFieldsPayload;
}

export interface CalendarEventEditorSheetProps {
  readonly visible: boolean;
  readonly mode: 'create' | 'edit';
  /** Existing full event document when `mode === 'edit'`. */
  readonly eventDocument?: CalendarEventDocument | null;
  /** Optional occurrence identity when editing a recurring event instance. */
  readonly recurrenceId?: string | null;
  /** Initial fields handed off from `CalendarQuickCreateSheet` (`"More options"`). */
  readonly initialDraft?: CalendarEventEditorDraft | null;
  /** Workspace Calendars (filtered via `filterWritableCalendars` for local & synced writable). */
  readonly calendars: readonly CalendarResource[];
  readonly defaultCalendarId?: string | null;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly deviceTimeZone?: string;
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  /** Optional cross-app linked items slot inside the Linked Items section. */
  readonly linkedItemsSlot?: React.ReactNode;
  readonly onSaved?: (info: {
    readonly queuedOffline: boolean;
    readonly document?: CalendarEventDocument;
    readonly localEventId?: string;
  }) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

/**
 * Full web-parity Calendar Event Editor sheet (#1120):
 * - Explicit **Save** button (never auto-saves or silently emails guests)
 * - Title, start/end + all-day, repeat via `RecurrenceEditor`, writable local & synced
 *   calendar selector (`filterWritableCalendars`), guests/attendees with `PersonAvatar`,
 *   reminders, time zone via `TimeZonePicker`, availability, HTTPS-validated conference/event
 *   URLs, plain native notes `TextInput` (no WebView/CodeMirror), and linked items
 * - Explicit guest-email confirmation prompt online & offline `#1113` fail-closed foreground
 *   `waiting_user` hold (`isRecurring: false`, `isSyncedCalendar`, `hasExternalAttendees`,
 *   `notifyAttendees`)
 * - Full 3 tablet Surface styles (`inset`, `hybrid`, `flat`) + single `Phone look` (Light & Dark)
 */
export function CalendarEventEditorSheet({
  visible,
  mode,
  eventDocument,
  recurrenceId,
  initialDraft,
  calendars,
  defaultCalendarId,
  dateTimePrefs = {},
  deviceTimeZone,
  apiClient: explicitApiClient,
  queueEngine: explicitQueueEngine,
  wave2StagingStore: explicitStagingStore,
  isOffline: explicitIsOffline,
  linkedItemsSlot,
  onSaved,
  onClose,
  testID = 'calendar-event-editor-sheet',
}: CalendarEventEditorSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, radii, shadows, spacing, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const queueEngine =
    explicitQueueEngine !== undefined
      ? explicitQueueEngine
      : (mobileRuntime?.queueEngine ?? null);
  const wave2StagingStore =
    explicitStagingStore !== undefined
      ? explicitStagingStore
      : (mobileRuntime?.wave2StagingStore ?? null);
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';

  const fallbackZone = deviceTimeZone || dateTimePrefs.timezone || getDeviceTimeZone();
  const nextReminderKeyRef = useRef(-1);

  const [form, setForm] = useState<CalendarEditorFormState>(() =>
    buildInitialEditorState({
      mode,
      eventDocument,
      initialDraft,
      calendars,
      defaultCalendarId,
      fallbackZone,
    }),
  );
  const [rememberedTimedWindow, setRememberedTimedWindow] =
    useState<RememberedTimedWindow | null>(null);
  const [attendeeInput, setAttendeeInput] = useState('');
  const [editScope, setEditScope] = useState<CalendarEventEditScope>(() =>
    eventDocument?.recurring && recurrenceId ? 'occurrence' : 'series',
  );
  const [picker, setPicker] = useState<
    null | 'startDate' | 'endDate' | 'startTime' | 'endTime'
  >(null);
  const [guestConfirmOpen, setGuestConfirmOpen] = useState(false);
  const [selectedSenderId, setSelectedSenderId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // N2: Stable per-draft Idempotency-Key reused across retry attempts of the same create submit.
  const createIdempotencyKeyRef = useRef<{
    readonly fingerprint: string;
    readonly key: string;
  } | null>(null);

  const initSignature = visible
    ? `${mode}:${eventDocument?.id ?? ''}:${eventDocument?.etag ?? ''}:${initialDraft?.summary ?? ''}:${initialDraft?.startDate ?? ''}:${initialDraft?.calendarId ?? ''}:${initialDraft?.linkedEmail?.messageId ?? ''}`
    : '';
  const [appliedSig, setAppliedSig] = useState(initSignature);
  if (appliedSig !== initSignature) {
    setAppliedSig(initSignature);
    if (visible) {
      setForm(
        buildInitialEditorState({
          mode,
          eventDocument,
          initialDraft,
          calendars,
          defaultCalendarId,
          fallbackZone,
        }),
      );
      setAttendeeInput('');
      setEditScope(eventDocument?.recurring && recurrenceId ? 'occurrence' : 'series');
      setGuestConfirmOpen(false);
      setErrorMessage(null);
    }
  }

  const writableCalendars = useMemo(() => filterWritableCalendars(calendars), [calendars]);
  const selectedCalendar = useMemo(
    () =>
      writableCalendars.find((c) => c.id === form.calendarId) ??
      calendars.find((c) => c.id === form.calendarId) ??
      writableCalendars[0] ??
      null,
    [calendars, form.calendarId, writableCalendars],
  );
  const isSyncedCalendar = Boolean(selectedCalendar?.sync_connection_id);
  const isEditingRecurring = mode === 'edit' && Boolean(eventDocument?.recurring);
  const hasNewRecurrence = Boolean(form.recurrence && form.recurrence.frequency !== 'none');
  const eventOrganizer = mode === 'edit' ? eventDocument?.organizer : undefined;

  const sendingIdentitiesQuery = useCalendarSendingIdentitiesQuery(
    apiClient,
    Boolean(apiClient && visible && !isOffline && !isSyncedCalendar),
  );
  const rawSendingIdentities = sendingIdentitiesQuery.data ?? EMPTY_SENDING_IDENTITIES;
  const sendingIdentities = useMemo(
    () => filterSendingIdentitiesForOrganizer(rawSendingIdentities, eventOrganizer),
    [eventOrganizer, rawSendingIdentities],
  );
  // S1: Match web (`event-dialog.tsx:540`): on a local calendar, only the organizer emails
  // attendees; if an existing event names an organizer and none of the user's sendable
  // identities match that organizer (once loaded), skip the guest-email prompt.
  const userOrganizesLocalEvent = useMemo(() => {
    if (isSyncedCalendar) return false;
    if (!eventOrganizer?.trim()) return true;
    if (isOffline || !apiClient || sendingIdentitiesQuery.isLoading) {
      return true;
    }
    return sendingIdentities.length > 0;
  }, [
    apiClient,
    eventOrganizer,
    isOffline,
    isSyncedCalendar,
    sendingIdentities.length,
    sendingIdentitiesQuery.isLoading,
  ]);
  const effectiveSenderId = useMemo(() => {
    if (selectedSenderId && sendingIdentities.some((s) => s.id === selectedSenderId)) {
      return selectedSenderId;
    }
    return sendingIdentities.find((s) => s.isPrimary)?.id ?? sendingIdentities[0]?.id ?? null;
  }, [selectedSenderId, sendingIdentities]);
  const localSendBlocked =
    !isOffline && !isSyncedCalendar && (sendingIdentitiesQuery.isLoading || !effectiveSenderId);

  const guestPlan = useMemo<GuestInvitationPlan>(() => {
    const before = mode === 'edit' ? (eventDocument?.attendees ?? []) : [];
    const after = form.attendees;
    const detailsChanged =
      mode === 'create' ||
      !eventDocument ||
      Object.keys(buildCalendarEventPatchDelta(eventDocument, form)).some((k) =>
        ['summary', 'start', 'end', 'timezone', 'location', 'conference_url', 'description'].includes(
          k,
        ),
      );
    return buildGuestInvitationPlan(before, after, detailsChanged);
  }, [eventDocument, form, mode]);

  const hasExternalGuestsAffected =
    (isSyncedCalendar && form.attendees.length > 0) ||
    (!isSyncedCalendar && userOrganizesLocalEvent && isPlanNonEmpty(guestPlan));

  const handleToggleAllDay = useCallback(
    (nextAllDay: boolean) => {
      const currentStart = form.allDay
        ? form.startDate
        : combineWallDateTime(form.startDate, form.startTime);
      const currentEnd = form.allDay
        ? allDayInclusiveEndToExclusive(form.endDate || form.startDate)
        : combineWallDateTime(form.endDate || form.startDate, form.endTime);
      const toggled = toggleAllDayWindow(
        {
          start: currentStart,
          end: currentEnd,
          allDay: form.allDay,
          timezone: form.timezone,
        },
        nextAllDay,
        fallbackZone,
        rememberedTimedWindow,
      );
      if (toggled.remembered) {
        setRememberedTimedWindow(toggled.remembered);
      }
      if (nextAllDay) {
        setForm((prev) => ({
          ...prev,
          allDay: true,
          startDate: toggled.start.slice(0, 10),
          endDate: allDayExclusiveEndToInclusive(toggled.end.slice(0, 10)) || toggled.start.slice(0, 10),
        }));
      } else {
        const sp = splitWallDateTime(toggled.start);
        const ep = splitWallDateTime(toggled.end);
        setForm((prev) => ({
          ...prev,
          allDay: false,
          startDate: sp.date || prev.startDate,
          startTime: (sp.time || '09:00').slice(0, 5),
          endDate: ep.date || sp.date || prev.endDate,
          endTime: (ep.time || '10:00').slice(0, 5),
        }));
      }
    },
    [fallbackZone, form, rememberedTimedWindow],
  );

  const handleStartTimeSelect = useCallback((nextStartTime: string) => {
    setForm((prev) => {
      const prevStartWall = combineWallDateTime(prev.startDate, prev.startTime);
      const prevEndWall = combineWallDateTime(prev.endDate, prev.endTime);
      const nextStartWall = combineWallDateTime(prev.startDate, nextStartTime);
      const shiftedEnd = shiftEndForStartChange(
        prevStartWall,
        prevEndWall,
        nextStartWall,
        false,
      );
      const ep = splitWallDateTime(shiftedEnd);
      return {
        ...prev,
        startTime: nextStartTime,
        endDate: ep.date || prev.endDate,
        endTime: (ep.time || prev.endTime).slice(0, 5),
      };
    });
  }, []);

  const handleAddAttendee = useCallback(() => {
    const trimmed = attendeeInput.trim();
    if (!trimmed) return;
    const next = addUniqueAttendees(form.attendees, trimmed);
    if (next.length === form.attendees.length) {
      setErrorMessage('Enter a valid email address for the guest.');
      return;
    }
    setErrorMessage(null);
    setForm((prev) => ({ ...prev, attendees: next }));
    setAttendeeInput('');
  }, [attendeeInput, form.attendees]);

  const validateForm = useCallback((): string | null => {
    if (!form.summary.trim()) {
      return 'Enter an event title.';
    }
    if (!selectedCalendar) {
      return 'Choose a writable calendar.';
    }
    if (form.allDay) {
      const res = validateAllDayRange(
        form.startDate,
        allDayInclusiveEndToExclusive(form.endDate || form.startDate),
      );
      if (!res.valid) return res.error;
    } else {
      const res = validateTimedRange(
        combineWallDateTime(form.startDate, form.startTime),
        combineWallDateTime(form.endDate || form.startDate, form.endTime),
      );
      if (!res.valid) return res.error;
    }
    if (form.conferenceUrl.trim() && !safeHttpsCalendarUrl(form.conferenceUrl)) {
      return 'Video meeting link must be a valid HTTPS URL.';
    }
    if (form.url.trim() && !safeHttpsCalendarUrl(form.url)) {
      return 'Event link must be a valid HTTPS URL.';
    }
    if (form.recurrence && form.recurrence.frequency !== 'none') {
      const recRes = validateRecurrenceRule(form.recurrence, form.startDate);
      if (!recRes.valid) return recRes.error;
    }
    if (isOffline && (isEditingRecurring || hasNewRecurrence)) {
      return 'Connect to create or edit recurring events.';
    }
    return null;
  }, [form, hasNewRecurrence, isEditingRecurring, isOffline, selectedCalendar]);

  const createDraftFingerprint = useMemo(
    () =>
      JSON.stringify({
        sig: initSignature,
        form,
      }),
    [form, initSignature],
  );

  const commitSave = useCallback(
    async (options: { readonly notifyAttendees: boolean; readonly sendFrom?: string }) => {
      if (busy || !selectedCalendar) return;
      setBusy(true);
      setErrorMessage(null);
      try {
        const start = form.allDay
          ? form.startDate
          : ensureWallSeconds(form.startDate, form.startTime);
        const end = form.allDay
          ? allDayInclusiveEndToExclusive(form.endDate || form.startDate)
          : ensureWallSeconds(form.endDate || form.startDate, form.endTime);
        const alarms = serializeReminders(form.reminders);
        const recipients = allPlanRecipients(guestPlan);

        let createIdempotencyKey: string | undefined;
        if (mode === 'create') {
          if (
            !createIdempotencyKeyRef.current ||
            createIdempotencyKeyRef.current.fingerprint !== createDraftFingerprint
          ) {
            createIdempotencyKeyRef.current = {
              fingerprint: createDraftFingerprint,
              key: newIdempotencyKey(),
            };
          }
          createIdempotencyKey = createIdempotencyKeyRef.current.key;
        }

        if (isOffline) {
          if (!queueEngine || !wave2StagingStore) {
            setErrorMessage('Pending Changes unavailable.');
            return;
          }
          if (mode === 'create') {
            const createLinkedEmailId =
              !form.unlinkEmail && initialDraft?.linkedEmail?.messageId
                ? initialDraft.linkedEmail.messageId
                : undefined;
            const queued = await enqueueCalendarEventCreate(queueEngine, wave2StagingStore, {
              idempotencyKey: createIdempotencyKey,
              event: {
                calendar_id: selectedCalendar.id,
                summary: form.summary.trim(),
                start,
                end,
                ...(!form.allDay ? { timezone: form.timezone } : {}),
                ...(form.location.trim() ? { location: form.location.trim() } : {}),
                ...(form.conferenceUrl.trim()
                  ? { conference_url: form.conferenceUrl.trim() }
                  : {}),
                ...(form.url.trim() ? { url: form.url.trim() } : {}),
                ...(form.description ? { description: form.description } : {}),
                ...(createLinkedEmailId ? { linked_email_id: createLinkedEmailId } : {}),
                availability: form.availability,
                ...(form.attendees.length > 0 ? { attendees: [...form.attendees] } : {}),
                ...(alarms.length > 0 ? { alarm_offsets: alarms } : {}),
              },
              isRecurring: false,
              isSyncedCalendar,
              hasExternalAttendees: form.attendees.length > 0,
              notifyAttendees: options.notifyAttendees,
              sendInvitationsFrom: options.notifyAttendees ? options.sendFrom : undefined,
              sendInvitationsTo:
                options.notifyAttendees && recipients.length > 0 ? recipients : undefined,
              displayLabel: `Create "${form.summary.trim()}"`,
            });
            createIdempotencyKeyRef.current = null;
            setGuestConfirmOpen(false);
            onSaved?.({ queuedOffline: true, localEventId: queued.localEventId });
            onClose();
            return;
          }

          if (!eventDocument) {
            setErrorMessage('Event details missing.');
            return;
          }
          const delta = buildCalendarEventPatchDelta(eventDocument, form);
          if (Object.keys(delta).length === 0) {
            setGuestConfirmOpen(false);
            onClose();
            return;
          }
          await enqueueCalendarEventPatch(queueEngine, wave2StagingStore, {
            serverEventId: eventDocument.id,
            ifMatch: eventDocument.etag,
            patch: delta,
            isRecurring: false,
            isSyncedCalendar,
            hasExternalAttendees:
              form.attendees.length > 0 || (eventDocument.attendees?.length ?? 0) > 0,
            notifyAttendees: options.notifyAttendees,
            sendInvitationsFrom: options.notifyAttendees ? options.sendFrom : undefined,
            sendInvitationsTo:
              options.notifyAttendees && recipients.length > 0 ? recipients : undefined,
            displayLabel: `Update "${form.summary.trim()}"`,
          });
          setGuestConfirmOpen(false);
          onSaved?.({ queuedOffline: true });
          onClose();
          return;
        }

        if (!apiClient) {
          setErrorMessage('Calendar service unavailable.');
          return;
        }

        if (mode === 'create') {
          const createRecurrence =
            form.recurrence && form.recurrence.frequency !== 'none'
              ? serializeRecurrenceRuleToApi(form.recurrence)
              : undefined;
          const createLinkedEmailId =
            !form.unlinkEmail && initialDraft?.linkedEmail?.messageId
              ? initialDraft.linkedEmail.messageId
              : undefined;
          const createBody: CalendarCreateEventBody = {
            calendar_id: selectedCalendar.id,
            summary: form.summary.trim(),
            start,
            end,
            ...(!form.allDay ? { timezone: form.timezone } : {}),
            ...(form.location.trim() ? { location: form.location.trim() } : {}),
            ...(form.conferenceUrl.trim() ? { conference_url: form.conferenceUrl.trim() } : {}),
            ...(form.url.trim() ? { url: form.url.trim() } : {}),
            ...(form.description ? { description: form.description } : {}),
            ...(createLinkedEmailId ? { linked_email_id: createLinkedEmailId } : {}),
            availability: form.availability,
            ...(form.attendees.length > 0 ? { attendees: [...form.attendees] } : {}),
            ...(alarms.length > 0 ? { alarm_offsets: alarms } : {}),
            ...(createRecurrence ? { recurrence: createRecurrence } : {}),
          };
          const created = await createCalendarEvent(apiClient, createBody, {
            idempotencyKey: createIdempotencyKey,
            sendInvitationsFrom:
              options.notifyAttendees && !isSyncedCalendar ? options.sendFrom : undefined,
            sendInvitationsTo:
              options.notifyAttendees && !isSyncedCalendar && recipients.length > 0
                ? recipients
                : undefined,
          });
          createIdempotencyKeyRef.current = null;
          if (queryClient) {
            await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
          }
          setGuestConfirmOpen(false);
          onSaved?.({ queuedOffline: false, document: created });
          onClose();
          return;
        }

        if (!eventDocument) {
          setErrorMessage('Event details missing.');
          return;
        }
        const effectiveEditScope = isEditingRecurring ? editScope : undefined;
        const patchDelta = buildCalendarEventPatchDelta(eventDocument, form);
        const recurrencePatch = buildCalendarRecurrencePatchField(
          eventDocument,
          form.recurrence,
          effectiveEditScope,
        );
        const editBody: CalendarEditEventBody = {
          ...(patchDelta as CalendarEditEventBody),
          ...(recurrencePatch ? { recurrence: recurrencePatch } : {}),
        };
        if (Object.keys(editBody).length === 0) {
          setGuestConfirmOpen(false);
          onClose();
          return;
        }
        const updated = await editCalendarEvent(apiClient, eventDocument.id, editBody, {
          ifMatch: eventDocument.etag,
          scope: effectiveEditScope,
          recurrenceId,
          sendInvitationsFrom:
            options.notifyAttendees && !isSyncedCalendar ? options.sendFrom : undefined,
          sendInvitationsTo:
            options.notifyAttendees && !isSyncedCalendar && recipients.length > 0
              ? recipients
              : undefined,
        });
        if (queryClient) {
          queryClient.setQueryData(
            CALENDAR_QUERY_KEYS.eventDetail(eventDocument.id, recurrenceId),
            updated,
          );
          await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
        }
        setGuestConfirmOpen(false);
        onSaved?.({ queuedOffline: false, document: updated });
        onClose();
      } catch (err) {
        setErrorMessage(
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not save event.',
        );
      } finally {
        setBusy(false);
      }
    },
    [
      apiClient,
      busy,
      createDraftFingerprint,
      editScope,
      eventDocument,
      form,
      guestPlan,
      initialDraft,
      isEditingRecurring,
      isOffline,
      isSyncedCalendar,
      mode,
      onClose,
      onSaved,
      queryClient,
      queueEngine,
      recurrenceId,
      selectedCalendar,
      wave2StagingStore,
    ],
  );

  const handlePressSave = useCallback(() => {
    const validationError = validateForm();
    if (validationError) {
      setErrorMessage(validationError);
      return;
    }
    setErrorMessage(null);
    if (hasExternalGuestsAffected) {
      setGuestConfirmOpen(true);
      return;
    }
    void commitSave({ notifyAttendees: false });
  }, [commitSave, hasExternalGuestsAffected, validateForm]);

  // Surface-style framing (3 tablet Surface styles + single Phone look with safe-area insets)
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isInset = !layout.isPhone && effectiveSurface === 'inset';
  const isHybrid = !layout.isPhone && effectiveSurface === 'hybrid';
  const sheetRadius = layout.isPhone ? 0 : isInset || isHybrid ? radii.lg : radii.none;
  const sectionRadius = isInset ? radii.md : isHybrid ? radii.sm : radii.none;
  const sectionBg = isInset ? colors.bgElevated : isHybrid ? colors.bgSubtle : colors.bgCanvas;
  const sheetShadow = isInset ? shadowTokenToStyle(shadows.shadowOverlay) : undefined;
  const sectionShadow = isInset ? shadowTokenToStyle(shadows.shadowSheet) : undefined;

  if (!visible) return null;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onClose}
    >
      <KeyboardAvoidingView
        behavior="padding"
        style={[
          styles.backdrop,
          layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
        ]}
      >
        {!layout.isPhone ? (
          <Pressable
            onPress={onClose}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
        ) : null}

        <View
          testID={testID}
          style={[
            styles.sheet,
            layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
            {
              backgroundColor: colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: sheetRadius,
              borderWidth: layout.isPhone ? 0 : 1,
              paddingTop: layout.isPhone ? insets.top : 0,
              paddingBottom: Math.max(insets.bottom, spacing.sm),
              paddingLeft: layout.isPhone ? insets.left : 0,
              paddingRight: layout.isPhone ? insets.right : 0,
            },
            sheetShadow,
          ]}
        >
          {/* Header with Cancel and explicit Save button */}
          <View
            testID="calendar-editor-header"
            style={[
              styles.header,
              {
                borderBottomColor: colors.borderHairline,
                paddingHorizontal: metrics.contentPaddingHorizontal,
              },
            ]}
          >
            <Pressable
              testID="calendar-editor-cancel"
              onPress={onClose}
              accessibilityRole="button"
              accessibilityLabel="Cancel editing"
              style={styles.headerSideBtn}
            >
              <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>Cancel</Text>
            </Pressable>
            <Text style={[typography.heading, { color: colors.textPrimary }]}>
              {mode === 'edit' ? 'Edit event' : 'New event'}
            </Text>
            <Pressable
              testID="calendar-editor-save"
              disabled={busy}
              onPress={handlePressSave}
              accessibilityRole="button"
              accessibilityLabel="Save event"
              style={({ pressed }) => [
                styles.savePill,
                {
                  backgroundColor: colors.accent,
                  borderRadius: radii.sm,
                  opacity: busy || pressed ? 0.8 : 1,
                },
              ]}
            >
              <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>Save</Text>
            </Pressable>
          </View>

          <ScrollView
            keyboardShouldPersistTaps="handled"
            contentContainerStyle={[
              styles.body,
              {
                paddingHorizontal: metrics.contentPaddingHorizontal,
                paddingVertical: spacing.md,
                gap: isInset ? spacing.md : spacing.sm,
              },
            ]}
          >
            {/* Error alert */}
            {errorMessage ? (
              <Text
                testID="calendar-editor-error"
                accessibilityRole="alert"
                style={[typography.caption, { color: colors.statusErr }]}
              >
                {errorMessage}
              </Text>
            ) : null}

            {/* Title & Calendar */}
            <View
              testID="calendar-editor-primary-section"
              style={[
                styles.section,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInset ? 1 : 0,
                  padding: isInset ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Title</Text>
                <TextInput
                  testID="calendar-editor-title"
                  value={form.summary}
                  onChangeText={(summary) => {
                    setErrorMessage(null);
                    setForm((prev) => ({ ...prev, summary }));
                  }}
                  placeholder="Event title"
                  placeholderTextColor={colors.textMuted}
                  maxLength={255}
                  style={[
                    typography.bodyMedium,
                    styles.input,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>

              <AllWritableCalendarPicker
                testID="calendar-editor-calendar"
                value={selectedCalendar?.id ?? ''}
                calendars={calendars}
                onChange={(calendarId) => setForm((prev) => ({ ...prev, calendarId }))}
              />
            </View>

            {!isInset ? <HairlineDivider /> : null}

            {/* Schedule, All-day, TimeZonePicker, RecurrenceEditor */}
            <View
              testID="calendar-editor-schedule-section"
              style={[
                styles.section,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInset ? 1 : 0,
                  padding: isInset ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              <View style={styles.switchRow}>
                <Text style={[typography.body, { color: colors.textPrimary }]}>All day</Text>
                <Switch
                  testID="calendar-editor-all-day"
                  value={form.allDay}
                  onValueChange={handleToggleAllDay}
                />
              </View>

              <View style={styles.row}>
                <Pressable
                  testID="calendar-editor-start-date"
                  onPress={() => setPicker('startDate')}
                  style={[
                    styles.pickerBtn,
                    {
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Starts</Text>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {formatWallDate(form.startDate, dateTimePrefs, 'medium') || form.startDate}
                  </Text>
                </Pressable>
                {!form.allDay ? (
                  <Pressable
                    testID="calendar-editor-start-time"
                    onPress={() => setPicker('startTime')}
                    style={[
                      styles.pickerBtn,
                      {
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textMuted }]}>Time</Text>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {formatWallTime(
                        combineWallDateTime(form.startDate, form.startTime),
                        dateTimePrefs,
                      )}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <View style={styles.row}>
                <Pressable
                  testID="calendar-editor-end-date"
                  onPress={() => setPicker('endDate')}
                  style={[
                    styles.pickerBtn,
                    {
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Ends</Text>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {formatWallDate(form.endDate, dateTimePrefs, 'medium') || form.endDate}
                  </Text>
                </Pressable>
                {!form.allDay ? (
                  <Pressable
                    testID="calendar-editor-end-time"
                    onPress={() => setPicker('endTime')}
                    style={[
                      styles.pickerBtn,
                      {
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textMuted }]}>Time</Text>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {formatWallTime(
                        combineWallDateTime(form.endDate, form.endTime),
                        dateTimePrefs,
                      )}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {!form.allDay ? (
                <TimeZonePicker
                  testID="calendar-editor-timezone"
                  value={form.timezone}
                  onChange={(timezone) => setForm((prev) => ({ ...prev, timezone }))}
                  deviceTimezone={fallbackZone}
                />
              ) : null}

              <RecurrenceEditor
                testID="calendar-editor-recurrence"
                value={form.recurrence}
                start={form.startDate}
                onChange={(recurrence) => setForm((prev) => ({ ...prev, recurrence }))}
                weekStart={dateTimePrefs.weekStart}
                dateFormat={dateTimePrefs.dateFormat}
                collapsible
                defaultExpanded={false}
                disabled={isOffline || (isEditingRecurring && editScope !== 'series')}
              />
              {isOffline ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  Recurring schedules require a connection.
                </Text>
              ) : isEditingRecurring && editScope !== 'series' ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  Repeat schedule can only be changed for All events.
                </Text>
              ) : null}

              {isEditingRecurring && !isOffline && recurrenceId ? (
                <View style={styles.field}>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Apply changes to
                  </Text>
                  <View style={styles.scopeRow}>
                    {(
                      [
                        { id: 'occurrence', label: 'This event' },
                        { id: 'following', label: 'This & following' },
                        { id: 'series', label: 'All events' },
                      ] as const
                    ).map((opt) => {
                      const active = editScope === opt.id;
                      return (
                        <Pressable
                          key={opt.id}
                          testID={`calendar-editor-scope-${opt.id}`}
                          onPress={() => setEditScope(opt.id)}
                          style={[
                            styles.scopeChip,
                            {
                              borderColor: active ? colors.accent : colors.borderStrong,
                              backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text
                            style={[
                              typography.caption,
                              { color: active ? colors.accentText : colors.textPrimary },
                            ]}
                          >
                            {opt.label}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                </View>
              ) : null}
            </View>

            {!isInset ? <HairlineDivider /> : null}

            {/* Guests / Attendees */}
            <View
              testID="calendar-editor-guests-section"
              style={[
                styles.section,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInset ? 1 : 0,
                  padding: isInset ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              <View style={styles.sectionLabelRow}>
                <Users size={15} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                  Guests
                </Text>
              </View>
              <View style={styles.addRow}>
                <TextInput
                  testID="calendar-editor-attendee-input"
                  value={attendeeInput}
                  onChangeText={setAttendeeInput}
                  onSubmitEditing={handleAddAttendee}
                  placeholder="Add guest email"
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="email-address"
                  returnKeyType="done"
                  style={[
                    typography.body,
                    styles.input,
                    styles.flexInput,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
                <Pressable
                  testID="calendar-editor-attendee-add"
                  onPress={handleAddAttendee}
                  accessibilityRole="button"
                  accessibilityLabel="Add guest"
                  style={[
                    styles.addBtn,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Plus size={16} color={colors.textPrimary} />
                </Pressable>
              </View>

              {form.attendees.length > 0 ? (
                <View style={styles.chipsWrap}>
                  {form.attendees.map((email) => (
                    <View
                      key={email}
                      testID={`calendar-editor-attendee-chip-${email}`}
                      style={[
                        styles.attendeeChip,
                        {
                          backgroundColor: colors.bgCanvas,
                          borderColor: colors.borderHairline,
                          borderRadius: radii.pill,
                        },
                      ]}
                    >
                      <PersonAvatar email={email} size={22} />
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.textPrimary, maxWidth: 180 }]}
                      >
                        {email}
                      </Text>
                      <Pressable
                        testID={`calendar-editor-attendee-remove-${email}`}
                        onPress={() =>
                          setForm((prev) => ({
                            ...prev,
                            attendees: prev.attendees.filter(
                              (e) => attendeeKey(e) !== attendeeKey(email),
                            ),
                          }))
                        }
                        accessibilityRole="button"
                        accessibilityLabel={`Remove ${email}`}
                        hitSlop={6}
                      >
                        <X size={13} color={colors.textMuted} />
                      </Pressable>
                    </View>
                  ))}
                </View>
              ) : null}
            </View>

            {!isInset ? <HairlineDivider /> : null}

            {/* Reminders */}
            <View
              testID="calendar-editor-reminders-section"
              style={[
                styles.section,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInset ? 1 : 0,
                  padding: isInset ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              <View style={styles.sectionLabelRow}>
                <Bell size={15} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                  Reminders
                </Text>
              </View>

              {form.reminders.map((rem, idx) => (
                <View key={rem.key} style={styles.reminderRow}>
                  <TextInput
                    testID={`calendar-editor-reminder-input-${idx}`}
                    value={rem.minutes}
                    onChangeText={(minutes) =>
                      setForm((prev) => ({
                        ...prev,
                        reminders: prev.reminders.map((r) =>
                          r.key === rem.key ? { ...r, minutes } : r,
                        ),
                      }))
                    }
                    keyboardType="number-pad"
                    accessibilityLabel={`Reminder ${idx + 1} minutes before start`}
                    style={[
                      typography.body,
                      styles.reminderInput,
                      {
                        color: colors.textPrimary,
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                      },
                    ]}
                  />
                  <Text style={[typography.secondary, { color: colors.textSecondary, flex: 1 }]}>
                    minutes before start
                  </Text>
                  <Pressable
                    testID={`calendar-editor-reminder-remove-${idx}`}
                    onPress={() =>
                      setForm((prev) => ({
                        ...prev,
                        reminders: prev.reminders.filter((r) => r.key !== rem.key),
                      }))
                    }
                    accessibilityRole="button"
                    accessibilityLabel={`Remove reminder ${idx + 1}`}
                    style={styles.removeBtn}
                  >
                    <Trash2 size={15} color={colors.textMuted} />
                  </Pressable>
                </View>
              ))}

              {eventDocument && eventDocument.other_alarms > 0 ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {eventDocument.other_alarms === 1
                    ? '1 additional native reminder is preserved.'
                    : `${eventDocument.other_alarms} additional native reminders are preserved.`}
                </Text>
              ) : null}

              <Pressable
                testID="calendar-editor-add-reminder"
                onPress={() => {
                  const key = nextReminderKeyRef.current--;
                  setForm((prev) => ({
                    ...prev,
                    reminders: [...prev.reminders, { key, minutes: '15' }],
                  }));
                }}
                accessibilityRole="button"
                accessibilityLabel="Add reminder"
                style={[
                  styles.addReminderBtn,
                  {
                    borderColor: colors.borderStrong,
                    backgroundColor: colors.bgCanvas,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Plus size={14} color={colors.textSecondary} />
                <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                  Add reminder
                </Text>
              </Pressable>
            </View>

            {!isInset ? <HairlineDivider /> : null}

            {/* Location, Conference URL, Event URL, Availability, Plain Native Notes */}
            <View
              testID="calendar-editor-details-section"
              style={[
                styles.section,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInset ? 1 : 0,
                  padding: isInset ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Location</Text>
                <TextInput
                  testID="calendar-editor-location"
                  value={form.location}
                  onChangeText={(location) => setForm((prev) => ({ ...prev, location }))}
                  placeholder="Add location"
                  placeholderTextColor={colors.textMuted}
                  style={[
                    typography.body,
                    styles.input,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Video meeting link (HTTPS)
                </Text>
                <TextInput
                  testID="calendar-editor-conference-url"
                  value={form.conferenceUrl}
                  onChangeText={(conferenceUrl) => setForm((prev) => ({ ...prev, conferenceUrl }))}
                  placeholder="https://meet.example.com/..."
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    typography.body,
                    styles.input,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Event link (HTTPS)
                </Text>
                <TextInput
                  testID="calendar-editor-url"
                  value={form.url}
                  onChangeText={(url) => setForm((prev) => ({ ...prev, url }))}
                  placeholder="https://..."
                  placeholderTextColor={colors.textMuted}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={[
                    typography.body,
                    styles.input,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>

              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Availability
                </Text>
                <View style={styles.scopeRow}>
                  {(
                    [
                      { id: 'busy', label: 'Busy' },
                      { id: 'free', label: 'Free' },
                    ] as const
                  ).map((opt) => {
                    const active = form.availability === opt.id;
                    return (
                      <Pressable
                        key={opt.id}
                        testID={`calendar-editor-availability-${opt.id}`}
                        onPress={() => setForm((prev) => ({ ...prev, availability: opt.id }))}
                        style={[
                          styles.scopeChip,
                          {
                            borderColor: active ? colors.accent : colors.borderStrong,
                            backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            typography.caption,
                            { color: active ? colors.accentText : colors.textPrimary },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              </View>

              <View style={styles.field}>
                <Text style={[typography.caption, { color: colors.textSecondary }]}>Notes</Text>
                <TextInput
                  testID="calendar-editor-notes"
                  value={form.description}
                  onChangeText={(description) => setForm((prev) => ({ ...prev, description }))}
                  placeholder="Add notes"
                  placeholderTextColor={colors.textMuted}
                  multiline
                  textAlignVertical="top"
                  style={[
                    typography.body,
                    styles.notesInput,
                    {
                      color: colors.textPrimary,
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                />
              </View>
            </View>

            {/* Linked items */}
            {((eventDocument?.linked_email || initialDraft?.linkedEmail) && !form.unlinkEmail) ||
            linkedItemsSlot ? (
              <View
                testID="calendar-editor-linked-items-section"
                style={[
                  styles.section,
                  {
                    backgroundColor: sectionBg,
                    borderRadius: sectionRadius,
                    borderColor: colors.borderHairline,
                    borderWidth: isInset ? 1 : 0,
                    padding: isInset ? spacing.md : spacing.xs,
                  },
                  sectionShadow,
                ]}
              >
                <Text style={[typography.caption, { color: colors.textSecondary, fontWeight: '600' }]}>
                  Linked items
                </Text>
                {(eventDocument?.linked_email || initialDraft?.linkedEmail) && !form.unlinkEmail ? (
                  <View style={styles.linkedRow}>
                    <Mail size={14} color={colors.textSecondary} />
                    <Text
                      numberOfLines={1}
                      style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}
                    >
                      {eventDocument?.linked_email
                        ? eventDocument.linked_email.sender || eventDocument.linked_email.message_id
                        : initialDraft?.linkedEmail?.subject ||
                          initialDraft?.linkedEmail?.sender ||
                          initialDraft?.linkedEmail?.messageId}
                    </Text>
                    <Pressable
                      testID="calendar-editor-unlink-email"
                      onPress={() => setForm((prev) => ({ ...prev, unlinkEmail: true }))}
                      accessibilityRole="button"
                      accessibilityLabel="Remove linked email"
                    >
                      <Text style={[typography.caption, { color: colors.statusErr }]}>Remove</Text>
                    </Pressable>
                  </View>
                ) : null}
                {linkedItemsSlot}
              </View>
            ) : null}
          </ScrollView>
        </View>

        {/* Native Date & Time Picker Modals */}
        <CalendarDatePickerModal
          visible={picker === 'startDate'}
          title="Start date"
          value={form.startDate}
          weekStart={dateTimePrefs.weekStart}
          onSelect={(d) =>
            setForm((prev) => ({
              ...prev,
              startDate: d,
              endDate: prev.endDate < d ? d : prev.endDate,
            }))
          }
          onClose={() => setPicker(null)}
        />
        <CalendarDatePickerModal
          visible={picker === 'endDate'}
          title="End date"
          value={form.endDate}
          weekStart={dateTimePrefs.weekStart}
          onSelect={(d) => setForm((prev) => ({ ...prev, endDate: d }))}
          onClose={() => setPicker(null)}
        />
        <CalendarTimePickerModal
          visible={picker === 'startTime'}
          title="Start time"
          value={form.startTime}
          timeFormat={dateTimePrefs.timeFormat}
          onSelect={handleStartTimeSelect}
          onClose={() => setPicker(null)}
        />
        <CalendarTimePickerModal
          visible={picker === 'endTime'}
          title="End time"
          value={form.endTime}
          timeFormat={dateTimePrefs.timeFormat}
          onSelect={(endTime) => setForm((prev) => ({ ...prev, endTime }))}
          onClose={() => setPicker(null)}
        />

        {/* Explicit confirmation modal before emailing external guests (online & offline #1113 hold) */}
        <Modal
          visible={guestConfirmOpen}
          transparent
          animationType="fade"
          supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
          onRequestClose={() => setGuestConfirmOpen(false)}
        >
          <View testID="calendar-guest-confirm-modal" style={styles.confirmBackdrop}>
            <Pressable
              onPress={() => setGuestConfirmOpen(false)}
              style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
            />
            <View
              style={[
                styles.confirmCard,
                {
                  backgroundColor: colors.bgElevated,
                  borderColor: colors.borderStrong,
                  borderRadius: radii.md,
                  padding: spacing.lg,
                  gap: spacing.md,
                },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                {isOffline
                  ? 'Confirm offline guest notification'
                  : 'Email guests about this event?'}
              </Text>
              <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                {isOffline
                  ? 'Changes that email external guests are held in Pending Changes until you confirm them in the foreground when back online.'
                  : isSyncedCalendar
                    ? 'Saving to your synced calendar will email updates to the attendees.'
                    : 'Outpost can email attendees so this event appears in their calendars.'}
              </Text>

              {guestPlan.invite.length > 0 ? (
                <Text style={[typography.caption, { color: colors.textPrimary }]}>
                  Invite: {guestPlan.invite.join(', ')}
                </Text>
              ) : null}
              {guestPlan.update.length > 0 ? (
                <Text style={[typography.caption, { color: colors.textPrimary }]}>
                  Update: {guestPlan.update.join(', ')}
                </Text>
              ) : null}
              {guestPlan.cancel.length > 0 ? (
                <Text style={[typography.caption, { color: colors.textPrimary }]}>
                  Cancel: {guestPlan.cancel.join(', ')}
                </Text>
              ) : null}

              {!isOffline && !isSyncedCalendar && sendingIdentities.length > 1 ? (
                <View style={styles.senderGroup}>
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Send from
                  </Text>
                  {sendingIdentities.map((sender) => {
                    const active = sender.id === effectiveSenderId;
                    return (
                      <Pressable
                        key={sender.id}
                        testID={`calendar-guest-sender-${sender.id}`}
                        onPress={() => setSelectedSenderId(sender.id)}
                        style={[
                          styles.senderRow,
                          {
                            borderColor: active ? colors.accent : colors.borderHairline,
                            backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                            borderRadius: radii.sm,
                          },
                        ]}
                      >
                        <Text style={[typography.caption, { color: colors.textPrimary }]}>
                          {sender.displayName ? `${sender.displayName} <${sender.email}>` : sender.email}
                        </Text>
                      </Pressable>
                    );
                  })}
                </View>
              ) : null}

              {!isOffline && !isSyncedCalendar && sendingIdentitiesQuery.isLoading ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  Loading your sending addresses…
                </Text>
              ) : !isOffline && !isSyncedCalendar && sendingIdentities.length === 0 ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  No Mail Account can send mail, so save without emailing guests or add a Mail Account in Settings.
                </Text>
              ) : null}

              <View style={styles.confirmActions}>
                <Pressable
                  testID="calendar-guest-confirm-send"
                  disabled={busy || localSendBlocked}
                  accessibilityState={{ disabled: busy || localSendBlocked }}
                  onPress={() =>
                    void commitSave({
                      notifyAttendees: true,
                      sendFrom: effectiveSenderId ?? undefined,
                    })
                  }
                  style={[
                    styles.confirmBtn,
                    {
                      backgroundColor: colors.accent,
                      borderColor: colors.accent,
                      borderRadius: radii.sm,
                      opacity: busy || localSendBlocked ? 0.5 : 1,
                    },
                  ]}
                >
                  <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                    {isOffline
                      ? 'Queue & confirm when online'
                      : isSyncedCalendar
                        ? 'Save & notify guests'
                        : 'Send emails & save'}
                  </Text>
                </Pressable>

                {!isSyncedCalendar ? (
                  <Pressable
                    testID="calendar-guest-confirm-no-email"
                    disabled={busy}
                    onPress={() => void commitSave({ notifyAttendees: false })}
                    style={[
                      styles.confirmBtn,
                      {
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {isOffline ? 'Queue without emailing' : 'Save without emailing'}
                    </Text>
                  </Pressable>
                ) : null}

                <Pressable
                  testID="calendar-guest-confirm-back"
                  onPress={() => setGuestConfirmOpen(false)}
                  style={[
                    styles.confirmBtn,
                    {
                      backgroundColor: 'transparent',
                      borderColor: colors.borderHairline,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>Back</Text>
                </Pressable>
              </View>
            </View>
          </View>
        </Modal>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  backdrop: {
    flex: 1,
  },
  backdropPhone: {
    justifyContent: 'flex-start',
  },
  backdropTablet: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  sheet: {
    overflow: 'hidden',
  },
  sheetPhone: {
    flex: 1,
    width: '100%',
  },
  sheetTablet: {
    width: '100%',
    maxWidth: 560,
    maxHeight: '90%',
    minHeight: 480,
  },
  header: {
    minHeight: 52,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
  headerSideBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    justifyContent: 'center',
    paddingRight: 8,
  },
  savePill: {
    minHeight: 36,
    paddingHorizontal: 16,
    alignItems: 'center',
    justifyContent: 'center',
  },
  body: {
    flexGrow: 1,
  },
  section: {
    gap: 12,
  },
  sectionLabelRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  field: {
    gap: 6,
  },
  input: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
  },
  flexInput: {
    flex: 1,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  row: {
    flexDirection: 'row',
    gap: 10,
  },
  pickerBtn: {
    flex: 1,
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 6,
    borderWidth: 1,
    justifyContent: 'center',
    gap: 2,
  },
  scopeRow: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  scopeChip: {
    minHeight: 34,
    paddingHorizontal: 12,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addRow: {
    flexDirection: 'row',
    gap: 8,
  },
  addBtn: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  chipsWrap: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 8,
  },
  attendeeChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    borderWidth: 1,
    paddingLeft: 4,
    paddingRight: 8,
    paddingVertical: 4,
  },
  reminderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  reminderInput: {
    width: 72,
    minHeight: 40,
    paddingHorizontal: 10,
    borderWidth: 1,
    textAlign: 'center',
  },
  removeBtn: {
    minWidth: 34,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  addReminderBtn: {
    alignSelf: 'flex-start',
    minHeight: 36,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  notesInput: {
    minHeight: 96,
    padding: 12,
    borderWidth: 1,
  },
  linkedRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  confirmBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  confirmCard: {
    borderWidth: 1,
    overflow: 'hidden',
  },
  senderGroup: {
    gap: 6,
  },
  senderRow: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  confirmActions: {
    gap: 8,
  },
  confirmBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

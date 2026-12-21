import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import { Link2, Mail, MapPin, SlidersHorizontal, Users, X } from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';

import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  WritableCalendarPicker,
  addCivilDays,
  allDayInclusiveEndToExclusive,
  combineWallDateTime,
  filterWritableCalendars,
  formatCivilDateKey,
  formatWallDate,
  formatWallTime,
  getDeviceTimeZone,
  isValidCivilDate,
  nextWholeHourWallRange,
  parseClockTime,
  serializeAlarmDrafts,
  serializeRecurrenceRuleToApi,
  shiftEndForStartChange,
  splitWallDateTime,
  validateAlarmDrafts,
  validateAllDayRange,
  validateTimedRange,
  type AlarmDraft,
  type CalendarDateTimePreferences,
  type CalendarResource,
  type RecurrenceRule,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, useOptionalMobileRuntime } from '@/core';
import { useResponsiveLayout } from '@/layout';
import {
  enqueueCalendarEventCreate,
  type PendingChangesEngine,
} from '@/queue';
import type { DurableWave2StagingStore } from '@/storage';
import {
  HairlineDivider,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  confirmDiscardChanges,
  useSwipeDismissSheet,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  type SurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  CALENDAR_QUERY_KEYS,
  createCalendarEvent,
  type CalendarEventDocument,
} from './calendar-queries';

/** Optional private Outpost-only Linked Email seed from Mail "Add to calendar" (#1126). */
export interface CalendarLinkedEmailSeed {
  readonly messageId: string;
  readonly subject?: string;
  readonly sender?: string;
}

/** Shared draft shape handed off from Quick-Create (`"More options"`) into Full Event Editor. */
export interface CalendarEventEditorDraft {
  readonly summary: string;
  readonly calendarId: string;
  readonly allDay: boolean;
  readonly startDate: string;
  readonly startTime: string;
  readonly endDate: string;
  readonly endTime: string;
  readonly timezone: string;
  readonly location?: string;
  readonly url?: string;
  readonly description?: string;
  readonly attendees?: readonly string[];
  readonly linkedEmail?: CalendarLinkedEmailSeed | null;
}

/** Resolves the default writable calendar (local or synced) honoring `calendar_default_id`. */
export function resolveDefaultWritableCalendarId(
  calendars: readonly CalendarResource[],
  preferredId?: string | null,
): string {
  const writable = filterWritableCalendars(calendars);
  if (preferredId && writable.some((cal) => cal.id === preferredId)) {
    return preferredId;
  }
  return writable.find((cal) => !cal.hidden)?.id ?? writable[0]?.id ?? '';
}

export interface CalendarQuickCreateExtras {
  readonly recurrence?: RecurrenceRule;
  readonly conferenceUrl?: string;
  readonly availability?: 'busy' | 'free';
  readonly attendees?: readonly string[];
  readonly reminders?: readonly AlarmDraft[];
  readonly description?: string;
  readonly unlinkEmail?: boolean;
}

export interface CalendarQuickCreateSheetProps {
  readonly visible: boolean;
  /** Optional pre-filled event title (e.g. from Email "Add to calendar"). */
  readonly initialSummary?: string;
  /** Optional pre-filled all-day flag (e.g. from Email calendar suggestion). */
  readonly initialAllDay?: boolean;
  /** Anchor civil date (`YYYY-MM-DD`) used to seed the new event date. */
  readonly initialDate?: string;
  /** Optional pre-filled inclusive end civil date (`YYYY-MM-DD`). */
  readonly initialEndDate?: string;
  /** Optional pre-filled start time (`HH:MM`) from long-pressing a grid slot (#1122). */
  readonly initialStartTime?: string;
  /** Optional pre-filled end time (`HH:MM`) from long-pressing a grid slot (#1122). */
  readonly initialEndTime?: string;
  /** Optional pre-filled location from Email calendar suggestion (#1126). */
  readonly initialLocation?: string;
  /** Optional pre-filled URL from Email calendar suggestion (#1126). */
  readonly initialUrl?: string;
  /** Optional pre-filled plain-text notes/description (e.g. from Mail or Contacts). */
  readonly initialDescription?: string;
  /** Optional pre-filled guest emails (e.g. from Contacts or Mail). */
  readonly initialAttendees?: readonly string[];
  /** Optional private Outpost-only Linked Email seeded from Mail "Add to calendar" (#1126). */
  readonly initialLinkedEmail?: CalendarLinkedEmailSeed | null;
  /** Optional default calendar ID (`calendar_default_id`). */
  readonly defaultCalendarId?: string | null;
  /** Available Workspace Calendars (filtered via `filterWritableCalendars`). */
  readonly calendars: readonly CalendarResource[];
  /** User date/time formatting preferences. */
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  /** Optional device timezone override for deterministic defaults. */
  readonly deviceTimeZone?: string;
  /** Optional clock override for deterministic next-hour defaults. */
  readonly now?: Date;
  readonly apiClient?: OutpostApiClient | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  /** Optional pre-populated draft when collapsing back from Full Event Editor. */
  readonly initialDraftOverride?: CalendarEventEditorDraft | null;
  /** Optional Full Event Editor fields carried back when collapsing from Full -> Quick. */
  readonly fullExtras?: CalendarQuickCreateExtras | null;
  /** Marks the draft as already dirty (e.g. unsaved edits made in Full Event Editor before collapsing). */
  readonly externalDirty?: boolean;
  /** Notifies an enclosing hierarchical sheet whenever any field or dirty state changes. */
  readonly onDraftChange?: (draft: CalendarEventEditorDraft, dirty: boolean) => void;
  /** When true, renders directly inside an enclosing `SwipeDismissSheet` without nesting another sheet. */
  readonly embeddedInSheet?: boolean;
  /** Hands off ALL entered fields directly into `CalendarEventEditorSheet` without saving. */
  readonly onMoreOptions: (draft: CalendarEventEditorDraft) => void;
  /** Called after explicit Save succeeds online or queues offline via `#1113`. */
  readonly onSaved?: (info: {
    readonly queuedOffline: boolean;
    readonly createdDocument?: CalendarEventDocument;
    readonly localEventId?: string;
  }) => void;
  readonly onClose: () => void;
  readonly testID?: string;
}

function isValidHHMM(value?: string): value is string {
  return Boolean(value && /^\d{2}:\d{2}$/.test(value.trim()));
}

function defaultEndAfterStart(
  startDate: string,
  startTime: string,
): { readonly endDate: string; readonly endTime: string } {
  const parsed = parseClockTime(startTime);
  if (!parsed) {
    return { endDate: startDate, endTime: '10:00' };
  }
  const totalMinutes = parsed.hour * 60 + parsed.minute + 60;
  if (totalMinutes < 24 * 60) {
    const endHour = Math.floor(totalMinutes / 60);
    const endMinute = totalMinutes % 60;
    return {
      endDate: startDate,
      endTime: `${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}`,
    };
  }
  const overflowMinutes = totalMinutes - 24 * 60;
  const endHour = Math.floor(overflowMinutes / 60);
  const endMinute = overflowMinutes % 60;
  return {
    endDate: addCivilDays(startDate, 1),
    endTime: `${String(endHour).padStart(2, '0')}:${String(endMinute).padStart(2, '0')}`,
  };
}

export interface BuildInitialQuickDraftOptions {
  readonly initialSummary?: string;
  readonly initialAllDay?: boolean;
  readonly initialDate?: string;
  readonly initialEndDate?: string;
  readonly initialStartTime?: string;
  readonly initialEndTime?: string;
  readonly initialLocation?: string;
  readonly initialUrl?: string;
  readonly initialDescription?: string;
  readonly initialAttendees?: readonly string[];
  readonly initialLinkedEmail?: CalendarLinkedEmailSeed | null;
  readonly defaultCalendarId?: string | null;
  readonly calendars: readonly CalendarResource[];
  readonly timezone: string;
  readonly now?: Date;
}

/**
 * Builds the initial Calendar creation draft shared by `CalendarQuickCreateSheet`
 * and `CalendarCreateEventSheet`. Defaults missing `endTime` to `startTime + 1 hour`
 * (rolling past midnight into the next civil day when needed) so start never exceeds end.
 */
export function buildInitialQuickDraft(
  options: BuildInitialQuickDraftOptions,
): CalendarEventEditorDraft {
  const referenceNow = options.now ?? new Date();
  const defaultRange = nextWholeHourWallRange(referenceNow, options.timezone);
  const startParts = splitWallDateTime(defaultRange.start);
  const fallbackDate = formatCivilDateKey(
    referenceNow.getFullYear(),
    referenceNow.getMonth() + 1,
    referenceNow.getDate(),
  );
  const date =
    options.initialDate && isValidCivilDate(options.initialDate)
      ? options.initialDate
      : startParts.date || fallbackDate;
  const startTime = isValidHHMM(options.initialStartTime)
    ? options.initialStartTime.trim()
    : startParts.time || '09:00';
  const hasExplicitEndDate = Boolean(
    options.initialEndDate && isValidCivilDate(options.initialEndDate),
  );
  const hasExplicitEndTime = isValidHHMM(options.initialEndTime);
  const computedEnd = defaultEndAfterStart(date, startTime);
  const endDate = hasExplicitEndDate
    ? options.initialEndDate!
    : hasExplicitEndTime || options.initialAllDay
      ? date
      : computedEnd.endDate;
  const endTime = hasExplicitEndTime
    ? options.initialEndTime!.trim()
    : computedEnd.endTime;
  return {
    summary: options.initialSummary ?? '',
    calendarId: resolveDefaultWritableCalendarId(options.calendars, options.defaultCalendarId),
    allDay: Boolean(options.initialAllDay),
    startDate: date,
    startTime,
    endDate,
    endTime,
    timezone: options.timezone,
    ...(options.initialLocation ? { location: options.initialLocation } : {}),
    ...(options.initialUrl ? { url: options.initialUrl } : {}),
    ...(options.initialDescription ? { description: options.initialDescription } : {}),
    ...(options.initialAttendees && options.initialAttendees.length > 0
      ? { attendees: [...options.initialAttendees] }
      : {}),
    ...(options.initialLinkedEmail ? { linkedEmail: options.initialLinkedEmail } : {}),
  };
}

function quickDraftsEqual(
  a: CalendarEventEditorDraft,
  b: CalendarEventEditorDraft,
): boolean {
  return (
    a.summary === b.summary &&
    a.calendarId === b.calendarId &&
    a.allDay === b.allDay &&
    a.startDate === b.startDate &&
    a.startTime === b.startTime &&
    a.endDate === b.endDate &&
    a.endTime === b.endTime &&
    (a.location ?? '') === (b.location ?? '') &&
    (a.url ?? '') === (b.url ?? '') &&
    (a.description ?? '') === (b.description ?? '') &&
    (a.attendees ?? []).join('\n') === (b.attendees ?? []).join('\n') &&
    (a.linkedEmail?.messageId ?? '') === (b.linkedEmail?.messageId ?? '')
  );
}

/**
 * Fast `+ New` Quick-Create sheet for Calendar (#1120, #1148):
 * - Title, date, start/end time (or All day), and writable calendar picker (local & synced)
 * - Explicit Save button (never auto-saves on dismiss)
 * - `"More options"` or swipe-up hands off all entered fields into `CalendarEventEditorSheet`
 * - Presented inside `SwipeDismissSheet` with unsaved-changes confirmation when closing dirty edits
 * - Supports all 3 tablet Surface styles (`inset`, `hybrid`, `flat`) + single `Phone look`
 */
export function CalendarQuickCreateSheet({
  visible,
  initialSummary,
  initialAllDay,
  initialDate,
  initialEndDate,
  initialStartTime,
  initialEndTime,
  initialLocation,
  initialUrl,
  initialDescription,
  initialAttendees,
  initialLinkedEmail,
  defaultCalendarId,
  calendars,
  dateTimePrefs = {},
  deviceTimeZone,
  now,
  apiClient: explicitApiClient,
  queueEngine: explicitQueueEngine,
  wave2StagingStore: explicitStagingStore,
  isOffline: explicitIsOffline,
  initialDraftOverride,
  fullExtras = null,
  externalDirty = false,
  onDraftChange,
  embeddedInSheet = false,
  onMoreOptions,
  onSaved,
  onClose,
  testID = 'calendar-quick-create-sheet',
}: CalendarQuickCreateSheetProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii } = theme;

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

  const resolvedTz = deviceTimeZone || dateTimePrefs.timezone || getDeviceTimeZone();

  const buildSeedDraft = () =>
    buildInitialQuickDraft({
      initialSummary,
      initialAllDay,
      initialDate,
      initialEndDate,
      initialStartTime,
      initialEndTime,
      initialLocation,
      initialUrl,
      initialDescription,
      initialAttendees,
      initialLinkedEmail,
      defaultCalendarId,
      calendars,
      timezone: resolvedTz,
      now,
    });

  const [baselineDraft, setBaselineDraft] = useState<CalendarEventEditorDraft>(() =>
    buildSeedDraft(),
  );
  const [draft, setDraft] = useState<CalendarEventEditorDraft>(
    () => initialDraftOverride ?? baselineDraft,
  );
  const [openKey, setOpenKey] = useState('');
  const nextOpenKey = visible
    ? `${initialSummary ?? ''}:${initialAllDay ? '1' : '0'}:${initialDate ?? ''}:${initialEndDate ?? ''}:${initialStartTime ?? ''}:${initialEndTime ?? ''}:${initialDescription ?? ''}:${(initialAttendees ?? []).join(',')}:${initialLinkedEmail?.messageId ?? ''}:${defaultCalendarId ?? ''}`
    : '';
  if (visible && openKey !== nextOpenKey) {
    setOpenKey(nextOpenKey);
    const seed = buildSeedDraft();
    setBaselineDraft(seed);
    setDraft(initialDraftOverride ?? seed);
  } else if (!visible && openKey !== '') {
    setOpenKey('');
  }

  const hasUnsavedChanges = externalDirty || !quickDraftsEqual(draft, baselineDraft);
  const quickIsDirty = !quickDraftsEqual(draft, baselineDraft);

  const updateDraft = useCallback(
    (updater: (prev: CalendarEventEditorDraft) => CalendarEventEditorDraft) => {
      setDraft(updater);
    },
    [],
  );

  useEffect(() => {
    if (!visible) return;
    onDraftChange?.(draft, quickIsDirty);
  }, [draft, onDraftChange, quickIsDirty, visible]);

  const [picker, setPicker] = useState<null | 'date' | 'startTime' | 'endTime'>(null);
  const [busy, setBusy] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  // N2: Stable per-draft Idempotency-Key reused across retry attempts of the same submit,
  // reset whenever the sheet opens/re-opens or any draft field changes.
  const idempotencyKeyRef = useRef<{ readonly fingerprint: string; readonly key: string } | null>(
    null,
  );
  const draftFingerprint = `${openKey}|${draft.summary.trim()}|${draft.calendarId}|${draft.allDay}|${draft.startDate}|${draft.startTime}|${draft.endDate}|${draft.endTime}|${draft.timezone}|${draft.location ?? ''}|${draft.url ?? ''}|${draft.description ?? ''}|${(draft.attendees ?? []).join(',')}|${draft.linkedEmail?.messageId ?? ''}|${fullExtras?.description ?? ''}|${fullExtras?.conferenceUrl ?? ''}|${fullExtras?.availability ?? ''}|${fullExtras?.recurrence?.frequency ?? ''}|${fullExtras?.reminders?.map((r) => `${r.value}:${r.unit}`).join(',') ?? ''}`;

  const writableCalendars = useMemo(() => filterWritableCalendars(calendars), [calendars]);
  const effectiveCalendarId = useMemo(() => {
    if (draft.calendarId && writableCalendars.some((c) => c.id === draft.calendarId)) {
      return draft.calendarId;
    }
    return resolveDefaultWritableCalendarId(calendars, defaultCalendarId);
  }, [calendars, defaultCalendarId, draft.calendarId, writableCalendars]);

  const selectedCalendar = useMemo(
    () => writableCalendars.find((c) => c.id === effectiveCalendarId) ?? null,
    [effectiveCalendarId, writableCalendars],
  );

  const handleStartTimeChange = useCallback(
    (nextStartTime: string) => {
      updateDraft((prev) => {
        const prevStartWall = combineWallDateTime(prev.startDate, prev.startTime);
        const prevEndWall = combineWallDateTime(prev.endDate, prev.endTime);
        const nextStartWall = combineWallDateTime(prev.startDate, nextStartTime);
        const shiftedEnd = shiftEndForStartChange(
          prevStartWall,
          prevEndWall,
          nextStartWall,
          false,
        );
        const shiftedParts = splitWallDateTime(shiftedEnd);
        return {
          ...prev,
          startTime: nextStartTime,
          endDate: shiftedParts.date || prev.endDate,
          endTime: shiftedParts.time || prev.endTime,
        };
      });
    },
    [updateDraft],
  );

  const handleSave = useCallback(async () => {
    if (busy) return;
    const effectiveAttendees =
      fullExtras?.attendees !== undefined ? fullExtras.attendees : (draft.attendees ?? []);
    const effectiveDescription =
      fullExtras?.description !== undefined ? fullExtras.description : (draft.description ?? '');
    // If Full Editor extras require guest confirmation, reminder validation, or offline recurrence validation,
    // expand back to Full Editor so the user completes Save with full context.
    if (
      effectiveAttendees.length > 0 ||
      (isOffline && fullExtras?.recurrence && fullExtras.recurrence.frequency !== 'none') ||
      (fullExtras?.reminders &&
        fullExtras.reminders.length > 0 &&
        validateAlarmDrafts(fullExtras.reminders) !== null)
    ) {
      setErrorMessage(null);
      onMoreOptions({
        ...draft,
        calendarId: effectiveCalendarId,
      });
      return;
    }
    const summary = draft.summary.trim();
    if (!summary) {
      setErrorMessage('Enter an event title.');
      return;
    }
    if (!effectiveCalendarId) {
      setErrorMessage('Choose a writable calendar.');
      return;
    }

    let start: string;
    let end: string;
    if (draft.allDay) {
      start = draft.startDate;
      end = allDayInclusiveEndToExclusive(draft.endDate || draft.startDate);
      const allDayValidation = validateAllDayRange(start, end);
      if (!allDayValidation.valid) {
        setErrorMessage(allDayValidation.error);
        return;
      }
    } else {
      const startWall = combineWallDateTime(draft.startDate, draft.startTime);
      const endWall = combineWallDateTime(draft.endDate || draft.startDate, draft.endTime);
      const validation = validateTimedRange(startWall, endWall);
      if (!validation.valid) {
        setErrorMessage(validation.error);
        return;
      }
      start = startWall.length === 16 ? `${startWall}:00` : startWall;
      end = endWall.length === 16 ? `${endWall}:00` : endWall;
    }

    const extraAlarmOffsets = serializeAlarmDrafts(fullExtras?.reminders ?? []);
    const extraRecurrence =
      fullExtras?.recurrence && fullExtras.recurrence.frequency !== 'none'
        ? serializeRecurrenceRuleToApi(fullExtras.recurrence)
        : undefined;
    const createLinkedEmailId =
      !fullExtras?.unlinkEmail && draft.linkedEmail?.messageId
        ? draft.linkedEmail.messageId
        : undefined;

    if (
      !idempotencyKeyRef.current ||
      idempotencyKeyRef.current.fingerprint !== draftFingerprint
    ) {
      idempotencyKeyRef.current = {
        fingerprint: draftFingerprint,
        key: newIdempotencyKey(),
      };
    }
    const idempotencyKey = idempotencyKeyRef.current.key;

    setBusy(true);
    setErrorMessage(null);
    try {
      if (isOffline) {
        if (!queueEngine || !wave2StagingStore) {
          setErrorMessage('Pending Changes unavailable.');
          return;
        }
        const queued = await enqueueCalendarEventCreate(queueEngine, wave2StagingStore, {
          idempotencyKey,
          event: {
            calendar_id: effectiveCalendarId,
            summary,
            start,
            end,
            ...(!draft.allDay ? { timezone: draft.timezone } : {}),
            ...(draft.location?.trim() ? { location: draft.location.trim() } : {}),
            ...(fullExtras?.conferenceUrl?.trim()
              ? { conference_url: fullExtras.conferenceUrl.trim() }
              : {}),
            ...(draft.url?.trim() ? { url: draft.url.trim() } : {}),
            ...(effectiveDescription ? { description: effectiveDescription } : {}),
            ...(createLinkedEmailId ? { linked_email_id: createLinkedEmailId } : {}),
            ...(fullExtras?.availability ? { availability: fullExtras.availability } : {}),
            ...(extraAlarmOffsets.length > 0 ? { alarm_offsets: extraAlarmOffsets } : {}),
          },
          isRecurring: false,
          isSyncedCalendar: Boolean(selectedCalendar?.sync_connection_id),
          displayLabel: `Create "${summary}"`,
        });
        idempotencyKeyRef.current = null;
        onSaved?.({ queuedOffline: true, localEventId: queued.localEventId });
        onClose();
        return;
      }

      if (!apiClient) {
        setErrorMessage('Calendar service unavailable.');
        return;
      }
      const created = await createCalendarEvent(
        apiClient,
        {
          calendar_id: effectiveCalendarId,
          summary,
          start,
          end,
          ...(!draft.allDay ? { timezone: draft.timezone } : {}),
          ...(draft.location?.trim() ? { location: draft.location.trim() } : {}),
          ...(fullExtras?.conferenceUrl?.trim()
            ? { conference_url: fullExtras.conferenceUrl.trim() }
            : {}),
          ...(draft.url?.trim() ? { url: draft.url.trim() } : {}),
          ...(effectiveDescription ? { description: effectiveDescription } : {}),
          ...(createLinkedEmailId ? { linked_email_id: createLinkedEmailId } : {}),
          ...(fullExtras?.availability ? { availability: fullExtras.availability } : {}),
          ...(extraAlarmOffsets.length > 0 ? { alarm_offsets: extraAlarmOffsets } : {}),
          ...(extraRecurrence ? { recurrence: extraRecurrence } : {}),
        },
        { idempotencyKey },
      );
      idempotencyKeyRef.current = null;
      if (queryClient) {
        await queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root });
      }
      onSaved?.({ queuedOffline: false, createdDocument: created });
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
  }, [
    apiClient,
    busy,
    draft,
    draftFingerprint,
    effectiveCalendarId,
    fullExtras,
    isOffline,
    onClose,
    onMoreOptions,
    onSaved,
    queryClient,
    queueEngine,
    selectedCalendar,
    wave2StagingStore,
  ]);

  const handleMoreOptions = useCallback(() => {
    setErrorMessage(null);
    onMoreOptions({
      ...draft,
      calendarId: effectiveCalendarId,
    });
  }, [draft, effectiveCalendarId, onMoreOptions]);

  // Native mobile framing: single Phone look on phones, Flat Architectural on tablets.
  const metrics = theme.surfaceMetrics;
  const sheetRadius = layout.isPhone ? radii.xl : radii.none;
  const sheetBg = colors.bgCanvas;

  if (!visible) return null;

  const confirmDiscard = () => confirmDiscardChanges();

  const effectiveQuickAttendees =
    fullExtras?.attendees !== undefined ? fullExtras.attendees : (draft.attendees ?? []);

  const innerContent = (
    <QuickCreateSheetContent
      draft={draft}
      effectiveCalendarId={effectiveCalendarId}
      effectiveAttendees={effectiveQuickAttendees}
      calendars={calendars}
      dateTimePrefs={dateTimePrefs}
      metrics={metrics}
      busy={busy}
      errorMessage={errorMessage}
      picker={picker}
      setPicker={setPicker}
      setErrorMessage={setErrorMessage}
      updateDraft={updateDraft}
      handleStartTimeChange={handleStartTimeChange}
      handleMoreOptions={handleMoreOptions}
      handleSave={handleSave}
      onClose={onClose}
    />
  );

  if (embeddedInSheet) {
    return innerContent;
  }

  return (
    <SwipeDismissSheet
      visible={visible}
      onDismiss={onClose}
      confirmDismiss={hasUnsavedChanges ? confirmDiscard : undefined}
      onSwipeUp={handleMoreOptions}
      backdropAccessibilityLabel="Close quick create"
      tabletMaxWidth={460}
      testID="calendar-quick-create"
      sheetTestID={testID}
      sheetStyle={{
        backgroundColor: sheetBg,
        ...(layout.isPhone ? {} : { borderRadius: sheetRadius }),
      }}
    >
      {innerContent}
    </SwipeDismissSheet>
  );
}

interface QuickCreateSheetContentProps {
  readonly draft: CalendarEventEditorDraft;
  readonly effectiveCalendarId: string;
  readonly effectiveAttendees: readonly string[];
  readonly calendars: readonly CalendarResource[];
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly metrics: SurfaceMetrics;
  readonly busy: boolean;
  readonly errorMessage: string | null;
  readonly picker: null | 'date' | 'startTime' | 'endTime';
  readonly setPicker: (picker: null | 'date' | 'startTime' | 'endTime') => void;
  readonly setErrorMessage: (message: string | null) => void;
  readonly updateDraft: (
    updater: (prev: CalendarEventEditorDraft) => CalendarEventEditorDraft,
  ) => void;
  readonly handleStartTimeChange: (nextStartTime: string) => void;
  readonly handleMoreOptions: () => void;
  readonly handleSave: () => Promise<void>;
  readonly onClose: () => void;
}

function QuickCreateSheetContent({
  draft,
  effectiveCalendarId,
  effectiveAttendees,
  calendars,
  dateTimePrefs,
  metrics,
  busy,
  errorMessage,
  picker,
  setPicker,
  setErrorMessage,
  updateDraft,
  handleStartTimeChange,
  handleMoreOptions,
  handleSave,
  onClose,
}: QuickCreateSheetContentProps) {
  const hostSheet = useSwipeDismissSheet();
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const handleRequestClose = useCallback(() => {
    if (hostSheet) {
      hostSheet.dismiss();
      return;
    }
    onClose();
  }, [hostSheet, onClose]);

  return (
    <View style={styles.contentRoot}>
      <View
        style={[
          styles.header,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Text style={[typography.heading, { color: colors.textPrimary }]}>New event</Text>
        <Pressable
          testID="calendar-quick-create-cancel"
          onPress={handleRequestClose}
          accessibilityRole="button"
          accessibilityLabel="Cancel"
          style={styles.closeButton}
        >
          <X size={18} color={colors.textSecondary} strokeWidth={2} />
        </Pressable>
      </View>

      <SwipeDismissSheetScrollView
        testID="calendar-quick-create-scroll"
        gestureTestID="calendar-quick-create-scroll-native"
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.body,
          {
            paddingHorizontal: metrics.contentPaddingHorizontal,
            paddingVertical: spacing.md,
            gap: spacing.md,
          },
        ]}
      >
        <View style={styles.field}>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>Title</Text>
          <TextInput
            testID="calendar-quick-create-title"
            value={draft.summary}
            onChangeText={(text) => {
              setErrorMessage(null);
              updateDraft((prev) => ({ ...prev, summary: text }));
            }}
            placeholder="New event"
            placeholderTextColor={colors.textMuted}
            maxLength={255}
            returnKeyType="done"
            accessibilityLabel="Event title"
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

        <View style={styles.field}>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>Date</Text>
          <Pressable
            testID="calendar-quick-create-date"
            onPress={() => setPicker('date')}
            accessibilityRole="button"
            accessibilityLabel="Event date"
            style={[
              styles.pickerTrigger,
              {
                backgroundColor: colors.bgCanvas,
                borderColor: colors.borderStrong,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
              {draft.allDay && draft.endDate && draft.endDate !== draft.startDate
                ? `${formatWallDate(draft.startDate, dateTimePrefs, 'medium') || draft.startDate} – ${formatWallDate(draft.endDate, dateTimePrefs, 'medium') || draft.endDate}`
                : formatWallDate(draft.startDate, dateTimePrefs, 'medium') || draft.startDate}
            </Text>
          </Pressable>
        </View>

        <View style={styles.switchRow}>
          <Text style={[typography.body, { color: colors.textPrimary }]}>All day</Text>
          <Switch
            testID="calendar-quick-create-all-day"
            value={draft.allDay}
            onValueChange={(next) =>
              updateDraft((prev) => ({ ...prev, allDay: next, endDate: prev.startDate }))
            }
          />
        </View>

        {!draft.allDay ? (
          <View style={styles.timeRow}>
            <View style={[styles.field, styles.half]}>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>Start</Text>
              <Pressable
                testID="calendar-quick-create-start-time"
                onPress={() => setPicker('startTime')}
                accessibilityRole="button"
                accessibilityLabel="Start time"
                style={[
                  styles.pickerTrigger,
                  {
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  {formatWallTime(
                    combineWallDateTime(draft.startDate, draft.startTime),
                    dateTimePrefs,
                  )}
                </Text>
              </Pressable>
            </View>

            <View style={[styles.field, styles.half]}>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>End</Text>
              <Pressable
                testID="calendar-quick-create-end-time"
                onPress={() => setPicker('endTime')}
                accessibilityRole="button"
                accessibilityLabel="End time"
                style={[
                  styles.pickerTrigger,
                  {
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  {formatWallTime(
                    combineWallDateTime(draft.endDate || draft.startDate, draft.endTime),
                    dateTimePrefs,
                  )}
                </Text>
              </Pressable>
            </View>
          </View>
        ) : null}

        <WritableCalendarPicker
          testID="calendar-quick-create-calendar"
          scope="all"
          autoSelectDefault={false}
          value={effectiveCalendarId}
          calendars={calendars}
          onChange={(calId) => updateDraft((prev) => ({ ...prev, calendarId: calId }))}
        />

        {effectiveAttendees.length > 0 ? (
          <View
            testID="calendar-quick-attendees"
            style={[
              styles.linkedEmailRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Users size={14} color={colors.textSecondary} strokeWidth={1.9} />
            <View style={styles.linkedEmailTextCol}>
              <Text style={[typography.micro, { color: colors.textMuted }]}>
                {effectiveAttendees.length === 1 ? 'Guest' : `${effectiveAttendees.length} guests`}
              </Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {effectiveAttendees.join(', ')}
              </Text>
            </View>
          </View>
        ) : null}

        {draft.location?.trim() ? (
          <View
            testID="calendar-quick-location"
            style={[
              styles.linkedEmailRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <MapPin size={14} color={colors.textSecondary} strokeWidth={1.9} />
            <View style={styles.linkedEmailTextCol}>
              <Text style={[typography.micro, { color: colors.textMuted }]}>Location</Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {draft.location.trim()}
              </Text>
            </View>
            <Pressable
              testID="calendar-quick-remove-location"
              onPress={() => updateDraft((prev) => ({ ...prev, location: undefined }))}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Remove suggested location"
            >
              <X size={14} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>
        ) : null}

        {draft.url?.trim() ? (
          <View
            testID="calendar-quick-url"
            style={[
              styles.linkedEmailRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Link2 size={14} color={colors.textSecondary} strokeWidth={1.9} />
            <View style={styles.linkedEmailTextCol}>
              <Text style={[typography.micro, { color: colors.textMuted }]}>Link</Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {draft.url.trim()}
              </Text>
            </View>
            <Pressable
              testID="calendar-quick-remove-url"
              onPress={() => updateDraft((prev) => ({ ...prev, url: undefined }))}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Remove suggested link"
            >
              <X size={14} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>
        ) : null}

        {draft.linkedEmail ? (
          <View
            testID="calendar-quick-linked-email"
            style={[
              styles.linkedEmailRow,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Mail size={14} color={colors.textSecondary} strokeWidth={1.9} />
            <View style={styles.linkedEmailTextCol}>
              <Text style={[typography.micro, { color: colors.textMuted }]}>
                Linked email (private)
              </Text>
              <Text
                numberOfLines={1}
                style={[typography.caption, { color: colors.textPrimary }]}
              >
                {draft.linkedEmail.subject || draft.linkedEmail.sender || draft.linkedEmail.messageId}
              </Text>
            </View>
            <Pressable
              testID="calendar-quick-unlink-email"
              onPress={() => updateDraft((prev) => ({ ...prev, linkedEmail: null }))}
              hitSlop={6}
              accessibilityRole="button"
              accessibilityLabel="Remove linked email"
            >
              <X size={14} color={colors.textMuted} strokeWidth={2} />
            </Pressable>
          </View>
        ) : null}

        {errorMessage ? (
          <Text
            testID="calendar-quick-create-error"
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.statusErr }]}
          >
            {errorMessage}
          </Text>
        ) : null}
      </SwipeDismissSheetScrollView>

      <HairlineDivider />

      <View
        style={[
          styles.footer,
          {
            paddingHorizontal: metrics.contentPaddingHorizontal,
            paddingTop: spacing.sm,
          },
        ]}
      >
        <Pressable
          testID="calendar-quick-create-more-options"
          onPress={handleMoreOptions}
          accessibilityRole="button"
          accessibilityLabel="More options"
          style={({ pressed }) => [
            styles.secondaryBtn,
            {
              borderColor: colors.borderStrong,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              borderRadius: radii.sm,
            },
          ]}
        >
          <SlidersHorizontal size={14} color={colors.textSecondary} strokeWidth={1.9} />
          <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
            More options
          </Text>
        </Pressable>

        <Pressable
          testID="calendar-quick-create-save"
          disabled={busy}
          onPress={() => void handleSave()}
          accessibilityRole="button"
          accessibilityLabel="Save event"
          style={({ pressed }) => [
            styles.primaryBtn,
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

      <CalendarDatePickerModal
        visible={picker === 'date'}
        title="Event date"
        value={draft.startDate}
        weekStart={dateTimePrefs.weekStart}
        onSelect={(date) =>
          updateDraft((prev) => ({ ...prev, startDate: date, endDate: date }))
        }
        onClose={() => setPicker(null)}
      />
      <CalendarTimePickerModal
        visible={picker === 'startTime'}
        title="Start time"
        value={draft.startTime}
        timeFormat={dateTimePrefs.timeFormat}
        onSelect={handleStartTimeChange}
        onClose={() => setPicker(null)}
      />
      <CalendarTimePickerModal
        visible={picker === 'endTime'}
        title="End time"
        value={draft.endTime}
        timeFormat={dateTimePrefs.timeFormat}
        onSelect={(endTime) => updateDraft((prev) => ({ ...prev, endTime }))}
        onClose={() => setPicker(null)}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  contentRoot: {
    flexShrink: 1,
    flexGrow: 1,
  },
  header: {
    minHeight: 50,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeButton: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  body: {
    flexGrow: 1,
  },
  field: {
    gap: 6,
  },
  half: {
    flex: 1,
  },
  input: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
  },
  pickerTrigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
    justifyContent: 'center',
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  timeRow: {
    flexDirection: 'row',
    gap: 10,
  },
  linkedEmailRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  linkedEmailTextCol: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  footer: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  secondaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
  },
  primaryBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 20,
    alignItems: 'center',
    justifyContent: 'center',
  },
});

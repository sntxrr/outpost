import type { OutpostApiClient } from '@outpost/api-client';
import React, { useCallback, useMemo, useState } from 'react';

import {
  getDeviceTimeZone,
  isValidCivilDate,
  nextWholeHourWallRange,
  splitWallDateTime,
  type CalendarDateTimePreferences,
  type CalendarResource,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import type { PendingChangesEngine } from '@/queue';
import type { CacheStore, DurableWave2StagingStore } from '@/storage';
import { SwipeDismissSheet, confirmDiscardChanges } from '@/surfaces';
import { useTheme } from '@/theme';

import {
  CalendarEventEditorSheet,
  type CalendarEditorFormState,
} from './CalendarEventEditorSheet';
import {
  CalendarQuickCreateSheet,
  resolveDefaultWritableCalendarId,
  type CalendarEventEditorDraft,
  type CalendarLinkedEmailSeed,
  type CalendarQuickCreateExtras,
} from './CalendarQuickCreateSheet';
import type { CalendarEventDocument } from './calendar-queries';

const CREATE_SHEET_DETENTS = [460, 'max'] as const;

export interface CalendarCreateEventSheetProps {
  readonly visible: boolean;
  /** Initial sheet detent stage (default `'quick'`). */
  readonly initialStage?: 'quick' | 'full';
  /** Optional pre-filled event title (e.g. from Mail "Add to calendar" or Contacts). */
  readonly initialSummary?: string;
  /** Optional pre-filled plain-text notes/description. */
  readonly initialDescription?: string;
  /** Optional pre-filled guest email addresses (e.g. from Contacts or Mail). */
  readonly initialAttendees?: readonly string[];
  /** Optional pre-filled all-day flag (e.g. from Mail suggestion or Month multi-day drag). */
  readonly initialAllDay?: boolean;
  /** Anchor civil date (`YYYY-MM-DD`) used to seed the new event start date. */
  readonly initialDate?: string;
  /** Optional pre-filled inclusive end civil date (`YYYY-MM-DD`). */
  readonly initialEndDate?: string;
  /** Optional pre-filled start time (`HH:MM`). */
  readonly initialStartTime?: string;
  /** Optional pre-filled end time (`HH:MM`). */
  readonly initialEndTime?: string;
  /** Optional pre-filled location. */
  readonly initialLocation?: string;
  /** Optional pre-filled HTTPS event URL. */
  readonly initialUrl?: string;
  /** Optional private Outpost-only Linked Email seeded from Mail "Add to calendar". */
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
  readonly cacheStore?: CacheStore | null;
  readonly instanceUrl?: string | null;
  readonly queueEngine?: PendingChangesEngine | null;
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  readonly isOffline?: boolean;
  /** Optional known own email addresses for Event <-> Invitation classification. */
  readonly ownEmails?: readonly string[];
  /** Called after explicit Save succeeds online or queues offline. */
  readonly onSaved?: (info: {
    readonly queuedOffline: boolean;
    readonly document?: CalendarEventDocument;
    readonly createdDocument?: CalendarEventDocument;
    readonly localEventId?: string;
  }) => void;
  readonly onClose: () => void;
  /** Root `SwipeDismissSheet` testID (default `'calendar-create-sheet'`). */
  readonly testID?: string;
}

interface UnifiedCreateState {
  readonly stage: 'quick' | 'full';
  readonly draft: CalendarEventEditorDraft | null;
  readonly quickSeedDraft: CalendarEventEditorDraft | null;
  readonly fullSeedDraft: CalendarEventEditorDraft | null;
  readonly extras: CalendarQuickCreateExtras | null;
  readonly quickDirty: boolean;
  readonly fullDirty: boolean;
}

function isValidHHMM(value?: string): value is string {
  return Boolean(value && /^\d{2}:\d{2}$/.test(value.trim()));
}

/**
 * Unified multi-detent Quick Create <-> Full Editor Calendar creation sheet
 * (`detents={[460, 'max']}`), shared across Calendar, Mail (`EmailThreadView`),
 * and Contacts:
 * - Flick up or tap `"More options"` to expand smoothly in-place to Full Editor
 * - Swipe down to collapse Full Editor -> Quick Create -> Dismiss (preserving
 *   all fields and prompting `"Discard changes?"` only when dirty)
 * - Supports pre-filling title, description, attendees, dates/allDay, location,
 *   URL, and private `linkedEmail` metadata
 */
export function CalendarCreateEventSheet(props: CalendarCreateEventSheetProps) {
  if (!props.visible) {
    return null;
  }
  return <CalendarCreateEventSheetHost {...props} />;
}

function CalendarCreateEventSheetHost({
  initialStage = 'quick',
  initialSummary,
  initialDescription,
  initialAttendees,
  initialAllDay,
  initialDate,
  initialEndDate,
  initialStartTime,
  initialEndTime,
  initialLocation,
  initialUrl,
  initialLinkedEmail,
  defaultCalendarId,
  calendars,
  dateTimePrefs = {},
  deviceTimeZone,
  now,
  apiClient,
  cacheStore,
  instanceUrl,
  queueEngine,
  wave2StagingStore,
  isOffline,
  ownEmails,
  onSaved,
  onClose,
  testID = 'calendar-create-sheet',
}: CalendarCreateEventSheetProps) {
  const layout = useResponsiveLayout();
  const { theme } = useTheme();
  const { colors, radii } = theme;

  const resolvedTz = deviceTimeZone || dateTimePrefs.timezone || getDeviceTimeZone();

  const fallbackSeedDraft = useMemo<CalendarEventEditorDraft>(() => {
    const defaultRange = nextWholeHourWallRange(now ?? new Date(), resolvedTz);
    const startParts = splitWallDateTime(defaultRange.start);
    const endParts = splitWallDateTime(defaultRange.end);
    const startDate =
      initialDate && isValidCivilDate(initialDate)
        ? initialDate
        : startParts.date || '2026-12-09';
    const endDate =
      initialEndDate && isValidCivilDate(initialEndDate) ? initialEndDate : startDate;
    const startTime = isValidHHMM(initialStartTime)
      ? initialStartTime.trim()
      : startParts.time || '09:00';
    const endTime = isValidHHMM(initialEndTime)
      ? initialEndTime.trim()
      : endParts.time && endParts.time > startTime
        ? endParts.time
        : '10:00';
    return {
      summary: initialSummary ?? '',
      calendarId: resolveDefaultWritableCalendarId(calendars, defaultCalendarId),
      allDay: Boolean(initialAllDay),
      startDate,
      startTime,
      endDate,
      endTime,
      timezone: resolvedTz,
      ...(initialLocation ? { location: initialLocation } : {}),
      ...(initialUrl ? { url: initialUrl } : {}),
      ...(initialDescription ? { description: initialDescription } : {}),
      ...(initialAttendees && initialAttendees.length > 0
        ? { attendees: [...initialAttendees] }
        : {}),
      ...(initialLinkedEmail ? { linkedEmail: initialLinkedEmail } : {}),
    };
  }, [
    calendars,
    defaultCalendarId,
    initialAllDay,
    initialAttendees,
    initialDate,
    initialDescription,
    initialEndDate,
    initialEndTime,
    initialLinkedEmail,
    initialLocation,
    initialStartTime,
    initialSummary,
    initialUrl,
    now,
    resolvedTz,
  ]);

  const [state, setState] = useState<UnifiedCreateState>(() => ({
    stage: initialStage,
    draft: null,
    quickSeedDraft: null,
    fullSeedDraft: null,
    extras: null,
    quickDirty: false,
    fullDirty: false,
  }));

  const handleMoreOptions = useCallback((draft: CalendarEventEditorDraft) => {
    setState((prev) => ({
      ...prev,
      stage: 'full',
      draft,
      fullSeedDraft: draft,
    }));
  }, []);

  const handleQuickDraftChange = useCallback(
    (draft: CalendarEventEditorDraft, dirty: boolean) => {
      setState((prev) => ({
        ...prev,
        draft,
        quickDirty: dirty,
      }));
    },
    [],
  );

  const handleFullFormChange = useCallback(
    (form: CalendarEditorFormState, dirty: boolean) => {
      setState((prev) => {
        const activeLinkedEmail = prev.draft?.linkedEmail ?? initialLinkedEmail ?? null;
        const nextDraft: CalendarEventEditorDraft = {
          summary: form.summary,
          calendarId: form.calendarId,
          allDay: form.allDay,
          startDate: form.startDate,
          startTime: form.startTime,
          endDate: form.endDate,
          endTime: form.endTime,
          timezone: form.timezone,
          ...(form.location ? { location: form.location } : {}),
          ...(form.url ? { url: form.url } : {}),
          ...(form.description ? { description: form.description } : {}),
          ...(form.attendees.length > 0 ? { attendees: [...form.attendees] } : {}),
          ...(activeLinkedEmail && !form.unlinkEmail
            ? { linkedEmail: activeLinkedEmail }
            : {}),
        };
        const extras: CalendarQuickCreateExtras = {
          recurrence: form.recurrence,
          conferenceUrl: form.conferenceUrl,
          availability: form.availability,
          attendees: form.attendees,
          reminders: form.reminders,
          description: form.description,
          unlinkEmail: form.unlinkEmail,
        };
        return {
          ...prev,
          draft: nextDraft,
          extras,
          fullDirty: dirty,
        };
      });
    },
    [initialLinkedEmail],
  );

  const handleDetentIndexChange = useCallback((nextIdx: number) => {
    setState((prev) => {
      const nextStage = nextIdx === 1 ? 'full' : 'quick';
      if (nextStage === prev.stage) {
        return prev;
      }
      return {
        ...prev,
        stage: nextStage,
        ...(nextStage === 'full'
          ? { fullSeedDraft: prev.draft }
          : { quickSeedDraft: prev.draft }),
      };
    });
  }, []);

  const handleQuickSaved = useCallback(
    (info: {
      readonly queuedOffline: boolean;
      readonly createdDocument?: CalendarEventDocument;
      readonly localEventId?: string;
    }) => {
      onSaved?.({
        queuedOffline: info.queuedOffline,
        document: info.createdDocument,
        createdDocument: info.createdDocument,
        localEventId: info.localEventId,
      });
    },
    [onSaved],
  );

  const handleFullSaved = useCallback(
    (info: {
      readonly queuedOffline: boolean;
      readonly document?: CalendarEventDocument;
      readonly localEventId?: string;
    }) => {
      onSaved?.({
        queuedOffline: info.queuedOffline,
        document: info.document,
        createdDocument: info.document,
        localEventId: info.localEventId,
      });
    },
    [onSaved],
  );

  const isDirty = state.quickDirty || state.fullDirty;

  return (
    <SwipeDismissSheet
      visible
      detents={CREATE_SHEET_DETENTS}
      detentIndex={state.stage === 'full' ? 1 : 0}
      onDetentIndexChange={handleDetentIndexChange}
      confirmDismiss={isDirty ? () => confirmDiscardChanges() : undefined}
      onDismiss={onClose}
      maxHeightRatio={0.92}
      tabletMaxWidth={560}
      backdropAccessibilityLabel="Close new event"
      testID={testID}
      sheetTestID={
        state.stage === 'full'
          ? 'calendar-event-editor-sheet'
          : 'calendar-quick-create-sheet'
      }
      sheetStyle={
        !layout.isPhone
          ? {
              backgroundColor: colors.bgCanvas,
              borderRadius: radii.none,
            }
          : undefined
      }
    >
      {state.stage === 'full' ? (
        <CalendarEventEditorSheet
          visible
          embeddedInSheet
          mode="create"
          initialDraft={state.fullSeedDraft ?? fallbackSeedDraft}
          initialFormExtras={state.extras}
          externalDirty={isDirty}
          onFormChange={handleFullFormChange}
          calendars={calendars}
          defaultCalendarId={defaultCalendarId}
          dateTimePrefs={dateTimePrefs}
          deviceTimeZone={resolvedTz}
          apiClient={apiClient}
          cacheStore={cacheStore}
          instanceUrl={instanceUrl}
          queueEngine={queueEngine}
          wave2StagingStore={wave2StagingStore}
          isOffline={isOffline}
          ownEmails={ownEmails}
          onSaved={handleFullSaved}
          onClose={onClose}
        />
      ) : (
        <CalendarQuickCreateSheet
          visible
          embeddedInSheet
          initialSummary={initialSummary}
          initialDescription={initialDescription}
          initialAttendees={initialAttendees}
          initialAllDay={initialAllDay}
          initialDate={initialDate}
          initialEndDate={initialEndDate}
          initialStartTime={initialStartTime}
          initialEndTime={initialEndTime}
          initialLocation={initialLocation}
          initialUrl={initialUrl}
          initialLinkedEmail={initialLinkedEmail}
          initialDraftOverride={state.quickSeedDraft}
          fullExtras={state.extras}
          externalDirty={isDirty}
          onDraftChange={handleQuickDraftChange}
          defaultCalendarId={defaultCalendarId}
          calendars={calendars}
          dateTimePrefs={dateTimePrefs}
          deviceTimeZone={resolvedTz}
          now={now}
          apiClient={apiClient}
          queueEngine={queueEngine}
          wave2StagingStore={wave2StagingStore}
          isOffline={isOffline}
          onMoreOptions={handleMoreOptions}
          onSaved={handleQuickSaved}
          onClose={onClose}
        />
      )}
    </SwipeDismissSheet>
  );
}

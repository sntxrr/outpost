import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import { Check, ChevronDown, Link2, Mail, MapPin, SlidersHorizontal, X } from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  FlatList,
  Modal,
  Pressable,
  StyleSheet,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  allDayInclusiveEndToExclusive,
  combineWallDateTime,
  filterWritableCalendars,
  formatWallDate,
  formatWallTime,
  getDeviceTimeZone,
  isValidCivilDate,
  nextWholeHourWallRange,
  safeSwatchColor,
  serializeRecurrenceRuleToApi,
  shiftEndForStartChange,
  splitWallDateTime,
  validateAllDayRange,
  validateTimedRange,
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
  MODAL_SUPPORTED_ORIENTATIONS,
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
  confirmDiscardChanges,
  useSwipeDismissSheet,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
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

export interface AllWritableCalendarPickerProps {
  readonly value: string;
  readonly calendars: readonly CalendarResource[];
  readonly onChange: (calendarId: string, calendar: CalendarResource) => void;
  readonly label?: string;
  readonly disabled?: boolean;
  readonly testID?: string;
}

/**
 * Writable calendar selector supporting BOTH local Outpost calendars and synced
 * writable calendars via `filterWritableCalendars` (excluding read-only calendars).
 */
export function AllWritableCalendarPicker({
  value,
  calendars,
  onChange,
  label = 'Calendar',
  disabled = false,
  testID = 'calendar-writable-picker',
}: AllWritableCalendarPickerProps) {
  const { theme } = useTheme();
  const insets = useSafeAreaInsets();
  const { colors, chromeMetrics, radii, typography } = theme;
  const [open, setOpen] = useState(false);

  const writable = useMemo(() => filterWritableCalendars(calendars), [calendars]);
  const selected = useMemo(
    () => writable.find((cal) => cal.id === value) ?? writable[0] ?? null,
    [value, writable],
  );

  return (
    <View testID={testID} style={pickerStyles.container}>
      {label ? (
        <Text style={[typography.caption, { color: colors.textSecondary }]}>{label}</Text>
      ) : null}

      {writable.length === 0 ? (
        <View
          testID={`${testID}-empty`}
          style={[
            pickerStyles.trigger,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: radii.sm,
            },
          ]}
        >
          <Text style={[typography.secondary, { color: colors.textMuted }]}>
            No writable calendar available
          </Text>
        </View>
      ) : (
        <Pressable
          testID={`${testID}-trigger`}
          disabled={disabled}
          accessibilityRole="button"
          accessibilityLabel={
            selected ? `${label}: ${selected.name}` : `${label}: Choose calendar`
          }
          accessibilityState={{ disabled, expanded: open }}
          onPress={() => setOpen(true)}
          style={({ pressed }) => [
            pickerStyles.trigger,
            {
              backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
              borderColor: colors.borderStrong,
              borderRadius: radii.sm,
              opacity: disabled ? 0.55 : 1,
            },
          ]}
        >
          <View style={pickerStyles.triggerLeft}>
            {selected ? (
              <View
                style={[
                  pickerStyles.swatch,
                  { backgroundColor: safeSwatchColor(selected.color) },
                ]}
              />
            ) : null}
            <Text
              numberOfLines={1}
              style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
            >
              {selected?.name ?? 'Choose calendar'}
            </Text>
            {selected?.sync_connection_id ? (
              <Text style={[typography.micro, { color: colors.textMuted }]}>Synced</Text>
            ) : null}
          </View>
          <ChevronDown size={16} color={colors.textSecondary} />
        </Pressable>
      )}

      <Modal
        visible={open}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setOpen(false)}
      >
        <View style={pickerStyles.backdrop}>
          <Pressable
            onPress={() => setOpen(false)}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            testID={`${testID}-sheet`}
            style={[
              pickerStyles.sheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                paddingBottom: Math.max(insets.bottom, 12),
              },
            ]}
          >
            <View
              style={[
                pickerStyles.sheetHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                Choose calendar
              </Text>
              <Pressable
                testID={`${testID}-close`}
                onPress={() => setOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close calendar picker"
                style={pickerStyles.closeBtn}
              >
                <X size={18} color={colors.textSecondary} />
              </Pressable>
            </View>
            <FlatList
              data={writable}
              keyExtractor={(cal) => cal.id}
              bounces={false}
              removeClippedSubviews={false}
              renderItem={({ item, index }) => {
                const isSelected = item.id === selected?.id;
                const isLast = index === writable.length - 1;
                return (
                  <Pressable
                    testID={`${testID}-option-${item.id}`}
                    accessibilityRole="radio"
                    accessibilityLabel={item.name}
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => {
                      setOpen(false);
                      onChange(item.id, item);
                    }}
                    style={({ pressed }) => [
                      pickerStyles.optionRow,
                      !isLast && {
                        borderBottomWidth: chromeMetrics.hairlineWidth,
                        borderBottomColor: colors.borderHairline,
                      },
                      {
                        backgroundColor: isSelected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                      },
                    ]}
                  >
                    <View
                      style={[
                        pickerStyles.swatch,
                        { backgroundColor: safeSwatchColor(item.color) },
                      ]}
                    />
                    <View style={pickerStyles.optionCopy}>
                      <Text
                        numberOfLines={1}
                        style={[
                          isSelected ? typography.bodySemibold : typography.body,
                          { color: isSelected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {item.name}
                      </Text>
                      {item.sync_connection_id ? (
                        <Text style={[typography.micro, { color: colors.textMuted }]}>
                          Synced calendar
                        </Text>
                      ) : null}
                    </View>
                    {isSelected ? (
                      <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                    ) : null}
                  </Pressable>
                );
              }}
            />
          </View>
        </View>
      </Modal>
    </View>
  );
}

export interface CalendarQuickCreateExtras {
  readonly recurrence?: RecurrenceRule;
  readonly conferenceUrl?: string;
  readonly availability?: 'busy' | 'free';
  readonly attendees?: readonly string[];
  readonly reminders?: readonly { readonly minutes: string; readonly position?: number }[];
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

function buildInitialQuickDraft(options: {
  readonly initialSummary?: string;
  readonly initialAllDay?: boolean;
  readonly initialDate?: string;
  readonly initialEndDate?: string;
  readonly initialStartTime?: string;
  readonly initialEndTime?: string;
  readonly initialLocation?: string;
  readonly initialUrl?: string;
  readonly initialLinkedEmail?: CalendarLinkedEmailSeed | null;
  readonly defaultCalendarId?: string | null;
  readonly calendars: readonly CalendarResource[];
  readonly timezone: string;
  readonly now?: Date;
}): CalendarEventEditorDraft {
  const defaultRange = nextWholeHourWallRange(options.now ?? new Date(), options.timezone);
  const startParts = splitWallDateTime(defaultRange.start);
  const endParts = splitWallDateTime(defaultRange.end);
  const date =
    options.initialDate && isValidCivilDate(options.initialDate)
      ? options.initialDate
      : startParts.date || '2026-12-09';
  const endDate =
    options.initialEndDate && isValidCivilDate(options.initialEndDate)
      ? options.initialEndDate
      : date;
  const startTime = isValidHHMM(options.initialStartTime)
    ? options.initialStartTime.trim()
    : startParts.time || '09:00';
  const endTime = isValidHHMM(options.initialEndTime)
    ? options.initialEndTime.trim()
    : endParts.time && endParts.time > startTime
      ? endParts.time
      : '10:00';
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
  const { theme, surface } = useTheme();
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
    ? `${initialSummary ?? ''}:${initialAllDay ? '1' : '0'}:${initialDate ?? ''}:${initialEndDate ?? ''}:${initialStartTime ?? ''}:${initialEndTime ?? ''}:${initialLinkedEmail?.messageId ?? ''}:${defaultCalendarId ?? ''}`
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
  const draftFingerprint = `${openKey}|${draft.summary.trim()}|${draft.calendarId}|${draft.allDay}|${draft.startDate}|${draft.startTime}|${draft.endDate}|${draft.endTime}|${draft.timezone}|${draft.location ?? ''}|${draft.url ?? ''}|${draft.linkedEmail?.messageId ?? ''}|${fullExtras?.description ?? ''}|${fullExtras?.conferenceUrl ?? ''}|${fullExtras?.availability ?? ''}|${fullExtras?.recurrence?.frequency ?? ''}|${fullExtras?.reminders?.map((r) => r.minutes).join(',') ?? ''}`;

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
    // If Full Editor extras require guest confirmation or offline recurrence validation,
    // expand back to Full Editor so the user completes Save with full context.
    if (
      (fullExtras?.attendees && fullExtras.attendees.length > 0) ||
      (isOffline && fullExtras?.recurrence && fullExtras.recurrence.frequency !== 'none')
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

    const extraAlarmOffsets = (fullExtras?.reminders ?? []).flatMap((r) => {
      const n = Number(r.minutes.trim());
      if (!Number.isFinite(n) || n < 0 || Math.floor(n) !== n) {
        return [];
      }
      return [
        {
          minutes_before: n,
          ...(typeof r.position === 'number' ? { position: r.position } : {}),
        },
      ];
    });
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
            ...(fullExtras?.description ? { description: fullExtras.description } : {}),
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
          ...(fullExtras?.description ? { description: fullExtras.description } : {}),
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

  // Surface-style framing: 3 tablet Surface styles vs single Phone look
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isInset = !layout.isPhone && effectiveSurface === 'inset';
  const isHybrid = !layout.isPhone && effectiveSurface === 'hybrid';
  const sheetRadius = layout.isPhone ? radii.xl : isInset || isHybrid ? radii.lg : radii.none;
  const sheetBg = isInset ? colors.bgElevated : colors.bgCanvas;

  if (!visible) return null;

  const confirmDiscard = () => confirmDiscardChanges();

  const innerContent = (
    <QuickCreateSheetContent
      draft={draft}
      effectiveCalendarId={effectiveCalendarId}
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
  readonly calendars: readonly CalendarResource[];
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly metrics: (typeof allSurfaceMetrics)[keyof typeof allSurfaceMetrics];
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
              {formatWallDate(draft.startDate, dateTimePrefs, 'medium') || draft.startDate}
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

        <AllWritableCalendarPicker
          testID="calendar-quick-create-calendar"
          value={effectiveCalendarId}
          calendars={calendars}
          onChange={(calId) => updateDraft((prev) => ({ ...prev, calendarId: calId }))}
        />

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

const pickerStyles = StyleSheet.create({
  container: {
    gap: 6,
  },
  trigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  triggerLeft: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    flex: 1,
    minWidth: 0,
  },
  swatch: {
    width: 12,
    height: 12,
    borderRadius: 6,
    flexShrink: 0,
  },
  backdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  sheet: {
    borderWidth: 1,
    maxHeight: '70%',
    overflow: 'hidden',
  },
  sheetHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  closeBtn: {
    minWidth: designChromeMetrics.touchTargetMin,
    minHeight: designChromeMetrics.touchTargetMin,
    alignItems: 'flex-end',
    justifyContent: 'center',
  },
  optionRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
  },
});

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

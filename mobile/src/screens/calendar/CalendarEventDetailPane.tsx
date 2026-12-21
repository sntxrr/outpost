import { newIdempotencyKey, type OutpostApiClient } from '@outpost/api-client';
import { QueryClientContext } from '@tanstack/react-query';
import * as WebBrowser from 'expo-web-browser';
import {
  Bell,
  Cake,
  CalendarClock,
  Check,
  Clock,
  ExternalLink,
  FileText,
  Globe,
  Link2,
  ListPlus,
  Lock,
  Mail,
  MapPin,
  Pencil,
  Repeat,
  Trash2,
  Users,
  Video,
  X,
} from 'lucide-react-native';
import React, { useCallback, useContext, useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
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
  MOBILE_CAPABILITIES,
  hasCapability,
  type CapabilitySource,
} from '@/auth/capabilities';
import {
  CalendarDatePickerModal,
  CalendarTimePickerModal,
  TimeZonePicker,
  allDayExclusiveEndToInclusive,
  allDayInclusiveEndToExclusive,
  combineWallDateTime,
  formatRecurrenceSummary,
  formatWallDate,
  formatWallTime,
  getDeviceTimeZone,
  instantToWallClock,
  isValidTimeZone,
  normalizeMapsQuery,
  normalizeTimeZone,
  parseApiRecurrenceRule,
  splitWallDateTime,
  useMapsHandoff,
  zoneCity,
  type CalendarDateTimePreferences,
  type CalendarResource,
  type MapsHandoffDeps,
} from '@/calendar-primitives';
import {
  CapabilityGateNotice,
  useOptionalCoreRuntime,
  useOptionalMobileRuntime,
} from '@/core';
import { useResponsiveLayout } from '@/layout';
import { useOptionalShell } from '@/navigation';
import {
  enqueueCalendarEventDelete,
  enqueueCalendarEventResponse,
  type CalendarEventResponseStatus,
  type PendingChangesEngine,
} from '@/queue';
import {
  getSenderPhotoEntry,
  senderPhotoEmailKey,
  type SenderPhoto,
  type SenderPhotoRecord,
} from '@/screens/email';
import { AddToTasksSheet, LinkedTasksSection } from '@/screens/tasks';
import type { DurableWave2StagingStore } from '@/storage';
import {
  HairlineDivider,
  MODAL_SUPPORTED_ORIENTATIONS,
  PersonAvatar,
  SwipeDismissSheetScrollView,
  shadowTokenToStyle,
  useSwipeDismissSheet,
} from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  surfaceMetrics as allSurfaceMetrics,
  useTheme,
} from '@/theme';

import {
  DEFAULT_CALENDAR_COLOR,
  formatDualEventTime,
  resolveDualTimeZoneContext,
  type CalendarEventResource,
  type DualTimeZoneContext,
  type ProjectedBirthdayItem,
  type ProjectedEventItem,
} from './calendar-projection';
import {
  CALENDAR_QUERY_KEYS,
  counterCalendarEvent,
  deleteCalendarEvent,
  filterSendingIdentitiesForOrganizer,
  respondToCalendarEvent,
  useCalendarAttendeePhotosQuery,
  useCalendarEventDetailQuery,
  useCalendarSendingIdentitiesQuery,
  type CalendarAttendeeStatus,
  type CalendarEventDocument,
  type CalendarEventEditScope,
  type CalendarEventResponseScope,
  type CalendarFollowingTasksDeleteAction,
  type CalendarSendingIdentity,
} from './calendar-queries';

const EMPTY_SENDING_IDENTITIES: readonly CalendarSendingIdentity[] = [];

const HTTPS_URL_CANDIDATE_RE = /https:\/\/[^\s<>"'`]+/gi;
const TRAILING_PUNCT_RE = /[.,;:!?'"’”»›。，；：！？]/;

/**
 * Strictly validates that a Calendar conference, event, or location URL uses HTTPS
 * with no control characters, whitespace, or embedded credentials.
 */
export function safeHttpsCalendarUrl(raw?: string | null): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f\s]/.test(trimmed)) return null;
  if (!/^https:\/\/[^/\\]/i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    if (!parsed.hostname || parsed.hostname === '.' || parsed.hostname === '..') {
      return null;
    }
    return parsed.href;
  } catch {
    return null;
  }
}

export type LocationTextSegment =
  | { readonly kind: 'text'; readonly text: string }
  | { readonly kind: 'link'; readonly text: string; readonly href: string };

function trimTrailingDelimiters(raw: string): string {
  let candidate = raw;
  while (candidate.length > 0) {
    const last = candidate[candidate.length - 1]!;
    if (TRAILING_PUNCT_RE.test(last)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    if (last === ')' && (candidate.match(/\(/g)?.length ?? 0) < (candidate.match(/\)/g)?.length ?? 0)) {
      candidate = candidate.slice(0, -1);
      continue;
    }
    break;
  }
  return candidate;
}

/** Splits free text (e.g. location) into plain text and strictly HTTPS-validated link segments. */
export function splitHttpsLocationSegments(text: string): readonly LocationTextSegment[] {
  if (!text) return [];
  const out: LocationTextSegment[] = [];
  let cursor = 0;
  HTTPS_URL_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = HTTPS_URL_CANDIDATE_RE.exec(text)) !== null) {
    const idx = match.index;
    if (idx < cursor) continue;
    if (idx > 0 && /[A-Za-z0-9+.-]/.test(text[idx - 1]!)) continue;
    const candidate = trimTrailingDelimiters(match[0]);
    const href = safeHttpsCalendarUrl(candidate);
    if (!href) continue;
    if (idx > cursor) {
      out.push({ kind: 'text', text: text.slice(cursor, idx) });
    }
    out.push({ kind: 'link', text: candidate, href });
    cursor = idx + candidate.length;
  }
  if (cursor < text.length) {
    out.push({ kind: 'text', text: text.slice(cursor) });
  }
  return out;
}

/** Web-parity label for deleting an event together with its event-following Tasks. */
export function deleteEventWithFollowingTasksLabel(count: number): string {
  return count === 1 ? 'Delete event and task' : `Delete event and ${count} tasks`;
}

function attendeeStatusLabel(status: CalendarAttendeeStatus['status']): string {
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

function formatReminderMinutes(minutes: number): string {
  if (minutes <= 0) return 'At time of event';
  if (minutes < 60) return `${minutes} min before`;
  if (minutes % 1440 === 0) {
    const days = minutes / 1440;
    return days === 1 ? '1 day before' : `${days} days before`;
  }
  if (minutes % 60 === 0) {
    const hours = minutes / 60;
    return hours === 1 ? '1 hour before' : `${hours} hours before`;
  }
  return `${minutes} min before`;
}

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function getErrorMessage(error: unknown, fallback: string): string {
  if (error instanceof Error && error.message.trim()) {
    return error.message.trim();
  }
  return fallback;
}

export interface CalendarEventDetailPaneProps {
  /** Projected event item from CalendarScreen views (optional when rendered via overlay host by `eventId`). */
  readonly item?: ProjectedEventItem | null;
  /** Optional read-only Birthday item (renders Birthday detail + one-way birthday following Add to Tasks + linked Tasks). */
  readonly birthday?: ProjectedBirthdayItem | null;
  /** Direct event ID for overlay hosting (#1125) when `item` is not supplied. */
  readonly eventId?: string | null;
  /** Optional recurrence occurrence ID when opening a specific occurrence. */
  readonly recurrenceId?: string | null;
  /** Optional preloaded full event document (skips network fetch when provided). */
  readonly eventDocument?: CalendarEventDocument | null;
  /** Optional preloaded attendee Contact photos record (keyed by `senderPhotoEmailKey`). */
  readonly attendeePhotos?: SenderPhotoRecord;
  /** Workspace Calendars list for resolving calendar color, name, synced/read-only state. */
  readonly calendars?: readonly CalendarResource[];
  /** Dual time-zone display context (auto-derived if omitted). */
  readonly dualTimeZone?: DualTimeZoneContext;
  /** User date/time display preferences. */
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  /** Optional API client override (defaults to `CoreRuntime.apiClient`). */
  readonly apiClient?: OutpostApiClient | null;
  /** Optional Pending Changes engine override (defaults to `MobileRuntime.queueEngine`). */
  readonly queueEngine?: PendingChangesEngine | null;
  /** Optional Wave 2 durable staging store override (defaults to `MobileRuntime.wave2StagingStore`). */
  readonly wave2StagingStore?: DurableWave2StagingStore | null;
  /** Optional server capabilities override (defaults to signed-in `CoreRuntime` session capabilities). */
  readonly capabilities?: CapabilitySource;
  /** Optional offline state override (defaults to `CoreRuntime.reachability.status === 'offline'`). */
  readonly isOffline?: boolean;
  /** Optional Instance base URL for `PersonAvatar` Contact photo fetches. */
  readonly instanceUrl?: string | null;
  /** Injectable browser opener for HTTPS-validated conference/location/event links. */
  readonly openWebBrowser?: (url: string) => Promise<void>;
  /** Injectable Maps handoff dependencies for testing Location -> Maps behavior. */
  readonly mapsHandoffDeps?: MapsHandoffDeps;
  /** Clean slot ready for `#1126` inline-checkbox linked Tasks list & Add to Tasks actions. */
  readonly linkedTasksSlot?: React.ReactNode;
  /** Presentation framing (`panel` in tablet right pane, `sheet` in phone full-screen modal, `overlay` in #1125 host). */
  readonly presentation?: 'panel' | 'sheet' | 'overlay';
  /** Invoked when the user taps Edit. */
  readonly onEdit?: (doc: CalendarEventDocument, calendar?: CalendarResource | null) => void;
  /** Invoked after the event is deleted (online or queued offline). */
  readonly onDeleted?: (info: {
    readonly eventId: string;
    readonly queuedOffline: boolean;
    readonly followingTasksAction?: CalendarFollowingTasksDeleteAction;
    readonly movedToTrash?: boolean;
  }) => void;
  /** Invoked after RSVP or counter-proposal succeeds or queues offline. */
  readonly onResponded?: (info: {
    readonly eventId: string;
    readonly status?: CalendarEventResponseStatus;
    readonly queuedOffline: boolean;
    readonly updatedDocument?: CalendarEventDocument;
  }) => void;
  /** Invoked when closing the detail pane/sheet. */
  readonly onClose?: () => void;
  /** Optional testID for the close button (defaults to `'calendar-detail-panel-close'` for tablet parity). */
  readonly closeButtonTestID?: string;
  readonly testID?: string;
}

const RSVP_BUTTONS: readonly {
  readonly status: CalendarEventResponseStatus;
  readonly label: string;
}[] = [
  { status: 'accepted', label: 'Yes' },
  { status: 'tentative', label: 'Maybe' },
  { status: 'declined', label: 'No' },
] as const;

function buildFallbackDocumentFromItem(item: ProjectedEventItem): CalendarEventDocument {
  const ev: CalendarEventResource = item.event;
  return {
    id: ev.id,
    calendar_id: ev.calendar_id,
    summary: ev.summary || item.title,
    start: ev.start,
    end: ev.end,
    wall_start: item.start,
    wall_end: item.end,
    timezone: ev.start_zone ?? item.sourceZone ?? undefined,
    end_timezone: ev.end_zone ?? undefined,
    start_zone: ev.start_zone,
    end_zone: ev.end_zone,
    location: item.location ?? undefined,
    availability: 'busy',
    editable_start: ev.editable_start,
    recurring: ev.recurring,
    recurrence_id: ev.recurrence_id,
    etag: ev.etag,
    icalendar: '',
    alarm_offsets: null,
    other_alarms: 0,
    attendees: null,
    can_counter: false,
    participation: ev.participation ?? item.participation,
  };
}

/**
 * Overlay-ready Calendar Event Detail pane/sheet (#1120, reused by #1125):
 * - Displays full event metadata, dual time-zone second line & own-zone badge for
 *   events created in another time zone, HTTPS-validated conference/location/event
 *   links, attendees with Contact photos via `PersonAvatar`, and `linkedTasksSlot` (#1126).
 * - Pinned bottom RSVP (Yes / Maybe / No) and `"Propose new time"` controls reusing
 *   Wave 1 Calendar primitives, capability-gated offline single-event RSVP via `#1113`,
 *   and `"Needs Outpost server 1.1.0 or later"` fallback when `calendar_response_idempotency`
 *   is missing.
 * - Web-parity 3-way event-following delete prompt (`Cancel`, `"Delete event only"`,
 *   `"Delete event and task(s)"`) online or queued via `#1113`.
 */
export function CalendarEventDetailPane({
  item,
  birthday,
  eventId: explicitEventId,
  recurrenceId: explicitRecurrenceId,
  eventDocument: providedDocument,
  attendeePhotos: providedPhotos,
  calendars = [],
  dualTimeZone: providedDualTz,
  dateTimePrefs = {},
  apiClient: explicitApiClient,
  queueEngine: explicitQueueEngine,
  wave2StagingStore: explicitStagingStore,
  capabilities: explicitCapabilities,
  isOffline: explicitIsOffline,
  instanceUrl: explicitInstanceUrl,
  openWebBrowser = defaultOpenWebBrowser,
  mapsHandoffDeps,
  linkedTasksSlot,
  presentation = 'panel',
  onEdit,
  onDeleted,
  onResponded,
  onClose,
  closeButtonTestID = 'calendar-detail-panel-close',
  testID = 'calendar-event-detail-pane',
}: CalendarEventDetailPaneProps) {
  const coreRuntime = useOptionalCoreRuntime();
  const mobileRuntime = useOptionalMobileRuntime();
  const queryClient = useContext(QueryClientContext);
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const inAppShell = useOptionalShell() !== null;
  const hostSheet = useSwipeDismissSheet();
  const { theme, surface } = useTheme();
  const handleCloseAction = useCallback(() => {
    if (hostSheet) {
      hostSheet.dismiss();
      return;
    }
    onClose?.();
  }, [hostSheet, onClose]);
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
  const sessionCapabilities =
    coreRuntime?.authSession.state.status === 'signed_in'
      ? coreRuntime.authSession.state.capabilities
      : undefined;
  const capabilities =
    explicitCapabilities !== undefined ? explicitCapabilities : sessionCapabilities;
  const isOffline =
    explicitIsOffline !== undefined
      ? explicitIsOffline
      : coreRuntime?.reachability.status === 'offline';
  const sessionInstanceUrl =
    coreRuntime?.authSession.state.status === 'signed_in' ||
    coreRuntime?.authSession.state.status === 'app_too_old'
      ? coreRuntime.authSession.state.instanceUrl
      : null;
  const instanceUrl =
    explicitInstanceUrl !== undefined ? explicitInstanceUrl : sessionInstanceUrl;

  const resolvedEventId = explicitEventId ?? providedDocument?.id ?? item?.event.id ?? null;
  const resolvedRecurrenceId =
    explicitRecurrenceId ?? providedDocument?.recurrence_id ?? item?.event.recurrence_id ?? null;

  const detailQuery = useCalendarEventDetailQuery(apiClient, resolvedEventId, {
    recurrenceId: resolvedRecurrenceId,
    enabled: Boolean(apiClient && resolvedEventId && !providedDocument && !isOffline),
  });

  const [updatedDocOverride, setUpdatedDocOverride] = useState<{
    readonly key: string;
    readonly dataUpdatedAt: number;
    readonly doc: CalendarEventDocument;
  } | null>(null);
  const docScopeKey = `${resolvedEventId ?? ''}:${resolvedRecurrenceId ?? ''}`;

  // S4: Only prefer optimistic override while it is at least as fresh as detailQuery.data;
  // when a subsequent edit invalidates/refetches detailQuery, fresh server data wins immediately.
  const activeOverrideDoc =
    updatedDocOverride &&
    updatedDocOverride.key === docScopeKey &&
    detailQuery.dataUpdatedAt <= updatedDocOverride.dataUpdatedAt
      ? updatedDocOverride.doc
      : null;

  // B1/B2: Distinguish a full EventDocument (preloaded, freshly fetched, or cached in TanStack Query
  // offline) from the partial occurrence list fallback stand-in which lacks attendees/reminders/following_task_count.
  const hasFullEventDocument = Boolean(
    activeOverrideDoc || providedDocument || detailQuery.data,
  );

  const activeDoc = useMemo<CalendarEventDocument | null>(() => {
    if (activeOverrideDoc) return activeOverrideDoc;
    if (providedDocument) return providedDocument;
    if (detailQuery.data) return detailQuery.data;
    if (item) return buildFallbackDocumentFromItem(item);
    return null;
  }, [activeOverrideDoc, detailQuery.data, item, providedDocument]);

  const calendar = useMemo(() => {
    const calId = activeDoc?.calendar_id ?? item?.event.calendar_id;
    return (
      calendars.find((c) => c.id === calId) ??
      item?.calendar ??
      null
    );
  }, [activeDoc?.calendar_id, calendars, item?.calendar, item?.event.calendar_id]);

  const isReadOnly = Boolean(calendar?.read_only ?? item?.readOnly ?? false);
  const isSyncedCalendar = Boolean(calendar?.sync_connection_id);
  const accentColor = calendar?.color || item?.color || DEFAULT_CALENDAR_COLOR;
  const calendarName = calendar?.name || item?.calendarName || 'Calendar';

  const dualTimeZone = useMemo(
    () =>
      providedDualTz ??
      resolveDualTimeZoneContext({
        settingsTimeZone: dateTimePrefs.timezone,
      }),
    [dateTimePrefs.timezone, providedDualTz],
  );

  // Build effective attendee list (prefer structured `attendee_statuses`, fallback to `attendees`).
  const attendeeRows = useMemo<readonly CalendarAttendeeStatus[]>(() => {
    if (activeDoc?.attendee_statuses && activeDoc.attendee_statuses.length > 0) {
      return activeDoc.attendee_statuses;
    }
    if (activeDoc?.attendees && activeDoc.attendees.length > 0) {
      return activeDoc.attendees.map((email) => ({
        email,
        status: 'needs_action' as const,
      }));
    }
    return [];
  }, [activeDoc?.attendee_statuses, activeDoc?.attendees]);

  const photoLookupAddresses = useMemo(() => {
    const addrs: string[] = [];
    if (activeDoc?.organizer?.trim()) {
      addrs.push(activeDoc.organizer.trim());
    }
    for (const att of attendeeRows) {
      if (att.email.trim()) addrs.push(att.email.trim());
    }
    return addrs;
  }, [activeDoc?.organizer, attendeeRows]);

  const attendeePhotosQuery = useCalendarAttendeePhotosQuery(
    apiClient,
    photoLookupAddresses,
    Boolean(apiClient && !providedPhotos && !isOffline && photoLookupAddresses.length > 0),
  );
  const resolvedPhotos = providedPhotos ?? attendeePhotosQuery.data ?? null;

  const getPhotoForEmail = useCallback(
    (email: string): SenderPhoto | null => {
      if (!resolvedPhotos) return null;
      return (
        getSenderPhotoEntry(resolvedPhotos, senderPhotoEmailKey(email)) ??
        getSenderPhotoEntry(resolvedPhotos, email.trim().toLowerCase()) ??
        null
      );
    },
    [resolvedPhotos],
  );

  // Dual time-zone & foreign-zone badge computation
  const timeInfo = useMemo(() => {
    const rawStart = activeDoc?.start ?? item?.rawStart ?? '';
    const rawEnd = activeDoc?.end ?? item?.rawEnd ?? rawStart;
    const isAllDay = item ? item.allDay : rawStart.length === 10;
    const startWall = item
      ? item.start
      : isAllDay
        ? rawStart
        : rawStart && /(Z|[+-]\d{2}:?\d{2})$/i.test(rawStart)
          ? instantToWallClock(Date.parse(rawStart), dualTimeZone.deviceZone)
          : (activeDoc?.wall_start ?? rawStart);
    const endWall = item
      ? item.end
      : isAllDay
        ? rawEnd
        : rawEnd && /(Z|[+-]\d{2}:?\d{2})$/i.test(rawEnd)
          ? instantToWallClock(Date.parse(rawEnd), dualTimeZone.deviceZone)
          : (activeDoc?.wall_end ?? rawEnd);
    const firstDay = item?.firstDay ?? startWall.slice(0, 10);
    const lastDay = item?.lastDay ?? (isAllDay ? allDayExclusiveEndToInclusive(endWall.slice(0, 10)) : endWall.slice(0, 10));
    const sourceZone = activeDoc?.timezone ?? activeDoc?.start_zone ?? item?.sourceZone ?? null;

    const label = formatDualEventTime(
      {
        allDay: isAllDay,
        start: startWall,
        end: endWall,
        rawStart,
        rawEnd,
        firstDay,
        lastDay,
        sourceZone,
      },
      dualTimeZone,
      dateTimePrefs,
    );

    // Own-zone badge: show whenever the event was created in a valid IANA zone different from the device's local zone.
    let foreignZoneBadge: string | null = label.sourceZoneNote;
    if (!foreignZoneBadge && sourceZone && isValidTimeZone(sourceZone)) {
      const canonical = normalizeTimeZone(sourceZone);
      if (canonical !== dualTimeZone.deviceZone) {
        const refDate = /(Z|[+-]\d{2}:?\d{2})$/i.test(rawStart) ? new Date(rawStart) : new Date();
        const safeRef = Number.isNaN(refDate.getTime()) ? new Date() : refDate;
        let abbr = zoneCity(canonical);
        try {
          const parts = new Intl.DateTimeFormat('en-US', {
            timeZone: canonical,
            timeZoneName: 'short',
          }).formatToParts(safeRef);
          abbr = parts.find((p) => p.type === 'timeZoneName')?.value?.trim() || abbr;
        } catch {
          // fallback to city
        }
        foreignZoneBadge = `${zoneCity(canonical)} (${abbr})`;
      }
    }

    const dateLabel = firstDay ? formatWallDate(firstDay, dateTimePrefs, 'full') : '';
    return {
      isAllDay,
      firstDay,
      lastDay,
      startWall,
      endWall,
      dateLabel,
      primary: label.primary,
      secondary: label.secondary,
      foreignZoneBadge,
    };
  }, [activeDoc, dateTimePrefs, dualTimeZone, item]);

  // HTTPS-validated links & Location -> Maps handoff (#1148)
  const safeConferenceUrl = useMemo(
    () => safeHttpsCalendarUrl(activeDoc?.conference_url),
    [activeDoc?.conference_url],
  );
  const safeEventUrl = useMemo(() => safeHttpsCalendarUrl(activeDoc?.url), [activeDoc?.url]);
  const locationSegments = useMemo(
    () => splitHttpsLocationSegments(activeDoc?.location ?? ''),
    [activeDoc?.location],
  );
  const { enabled: mapsEnabled, openLocation: openLocationInMaps } = useMapsHandoff(
    mapsHandoffDeps,
    { apiClient, capabilities },
  );
  const locationMapsQuery = useMemo(() => {
    const plainText = locationSegments
      .filter((seg) => seg.kind === 'text')
      .map((seg) => seg.text)
      .join(' ')
      .replace(/^[·\-\s]+|[·\-\s]+$/g, '');
    return normalizeMapsQuery(plainText);
  }, [locationSegments]);

  // Recurrence summary
  const recurrenceLabel = useMemo(() => {
    if (!activeDoc?.recurring) return null;
    if (activeDoc.recurrence_summary?.trim()) return activeDoc.recurrence_summary.trim();
    if (activeDoc.recurrence) {
      const parsed = parseApiRecurrenceRule(activeDoc.recurrence);
      const formatted = formatRecurrenceSummary(parsed, {
        dateFormat: dateTimePrefs.dateFormat,
        locale: dateTimePrefs.locale,
      });
      if (formatted && formatted !== 'Does not repeat') return formatted;
    }
    return 'Repeating event';
  }, [activeDoc, dateTimePrefs.dateFormat, dateTimePrefs.locale]);

  // RSVP & Counter-proposal state
  const hasResponseIdempotency = hasCapability(
    capabilities,
    MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY,
  );
  const isRecurring = Boolean(activeDoc?.recurring);
  const hasInvitationControls = Boolean(activeDoc?.participation);
  const [queuedRsvp, setQueuedRsvp] = useState<{
    readonly key: string;
    readonly status: CalendarEventResponseStatus;
  } | null>(null);
  const activeParticipation =
    queuedRsvp && queuedRsvp.key === docScopeKey
      ? queuedRsvp.status
      : activeDoc?.participation;
  const [rsvpScopePending, setRsvpScopePending] = useState<CalendarEventResponseStatus | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [addToTasksOpen, setAddToTasksOpen] = useState(false);

  // Counter-proposal modal state
  const [counterOpen, setCounterOpen] = useState(false);
  const [counterAllDay, setCounterAllDay] = useState(false);
  const [counterStartDate, setCounterStartDate] = useState('');
  const [counterStartTime, setCounterStartTime] = useState('09:00');
  const [counterEndDate, setCounterEndDate] = useState('');
  const [counterEndTime, setCounterEndTime] = useState('10:00');
  const [counterTimezone, setCounterTimezone] = useState(dualTimeZone.deviceZone);
  const [counterAvailability, setCounterAvailability] = useState<'tentative' | 'declined'>('tentative');
  const [counterComment, setCounterComment] = useState('');
  const [counterPicker, setCounterPicker] = useState<
    null | 'startDate' | 'endDate' | 'startTime' | 'endTime'
  >(null);

  // Delete & 3-way event-following / guest cancellation confirmation state
  const [deletePromptMode, setDeletePromptMode] = useState<
    null | 'confirm' | 'following_tasks' | 'recurring_scope' | 'guest_cancel'
  >(null);
  const [pendingDeleteScope, setPendingDeleteScope] = useState<CalendarEventEditScope | undefined>(
    undefined,
  );
  const [pendingFollowingAction, setPendingFollowingAction] = useState<
    CalendarFollowingTasksDeleteAction | undefined
  >(undefined);
  const [selectedSenderId, setSelectedSenderId] = useState<string | null>(null);

  const hasExternalAttendees = attendeeRows.length > 0;
  const sendingIdentitiesQuery = useCalendarSendingIdentitiesQuery(
    apiClient,
    Boolean(
      apiClient &&
        !isOffline &&
        !isSyncedCalendar &&
        hasFullEventDocument &&
        hasExternalAttendees,
    ),
  );
  const rawSendingIdentities = sendingIdentitiesQuery.data ?? EMPTY_SENDING_IDENTITIES;
  const sendingIdentities = useMemo(
    () => filterSendingIdentitiesForOrganizer(rawSendingIdentities, activeDoc?.organizer),
    [activeDoc?.organizer, rawSendingIdentities],
  );
  // S1: Match web (`event-dialog.tsx`): on a local calendar, only the organizer emails
  // attendees; if an event names an organizer and none of the user's sendable identities
  // match that organizer (after identities load), skip the guest-email prompt.
  const userOrganizesLocalEvent = useMemo(() => {
    if (isSyncedCalendar) return false;
    if (!activeDoc?.organizer?.trim()) return true;
    if (isOffline || !apiClient || sendingIdentitiesQuery.isLoading) {
      return true;
    }
    return sendingIdentities.length > 0;
  }, [
    activeDoc?.organizer,
    apiClient,
    isOffline,
    isSyncedCalendar,
    sendingIdentities.length,
    sendingIdentitiesQuery.isLoading,
  ]);
  const shouldPromptGuestCancel =
    hasExternalAttendees && (isSyncedCalendar || userOrganizesLocalEvent);
  const effectiveSenderId = useMemo(() => {
    if (selectedSenderId && sendingIdentities.some((s) => s.id === selectedSenderId)) {
      return selectedSenderId;
    }
    return sendingIdentities.find((s) => s.isPrimary)?.id ?? sendingIdentities[0]?.id ?? null;
  }, [selectedSenderId, sendingIdentities]);
  const localDeleteSendBlocked =
    !isOffline && !isSyncedCalendar && (sendingIdentitiesQuery.isLoading || !effectiveSenderId);

  const invalidateCalendar = useCallback(async () => {
    if (!queryClient) return;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.root }),
      queryClient.invalidateQueries({ queryKey: CALENDAR_QUERY_KEYS.tasksRoot }),
    ]);
  }, [queryClient]);

  const executeRsvp = useCallback(
    async (status: CalendarEventResponseStatus, scope?: CalendarEventResponseScope) => {
      if (!activeDoc || busyAction) return;
      setErrorMessage(null);
      setStatusMessage(null);
      setRsvpScopePending(null);

      if (isOffline) {
        if (isRecurring) {
          setErrorMessage('Connect to answer recurring invitations.');
          return;
        }
        if (!hasResponseIdempotency) {
          return;
        }
        if (!queueEngine || !wave2StagingStore) {
          setErrorMessage('Pending Changes unavailable.');
          return;
        }
        setBusyAction(`rsvp:${status}`);
        try {
          await enqueueCalendarEventResponse(queueEngine, wave2StagingStore, {
            serverEventId: activeDoc.id,
            status,
            ifMatch: activeDoc.etag,
            isRecurring: false,
            capabilities,
            displayLabel: `RSVP ${status} to "${activeDoc.summary || 'event'}"`,
          });
          setQueuedRsvp({ key: docScopeKey, status });
          setStatusMessage('Response queued — will send when online.');
          onResponded?.({
            eventId: activeDoc.id,
            status,
            queuedOffline: true,
          });
        } catch (err) {
          setErrorMessage(getErrorMessage(err, 'Could not queue invitation response.'));
        } finally {
          setBusyAction(null);
        }
        return;
      }

      if (!apiClient) {
        setErrorMessage('Calendar service unavailable.');
        return;
      }
      setBusyAction(`rsvp:${status}`);
      try {
        const body =
          scope === 'occurrence' && resolvedRecurrenceId
            ? { status, scope: 'occurrence' as const, recurrence_id: resolvedRecurrenceId }
            : scope === 'series'
              ? { status, scope: 'series' as const }
              : { status };
        const updated = await respondToCalendarEvent(apiClient, activeDoc.id, body, {
          ifMatch: activeDoc.etag,
          ...(hasResponseIdempotency ? { idempotencyKey: newIdempotencyKey() } : {}),
        });
        setQueuedRsvp(null);
        if (queryClient) {
          queryClient.setQueryData(
            CALENDAR_QUERY_KEYS.eventDetail(activeDoc.id, resolvedRecurrenceId),
            updated,
          );
        }
        setUpdatedDocOverride({
          key: docScopeKey,
          dataUpdatedAt: detailQuery.dataUpdatedAt,
          doc: updated,
        });
        setStatusMessage(
          status === 'accepted'
            ? 'Responded Yes.'
            : status === 'tentative'
              ? 'Responded Maybe.'
              : 'Responded No.',
        );
        await invalidateCalendar();
        onResponded?.({
          eventId: activeDoc.id,
          status,
          queuedOffline: false,
          updatedDocument: updated,
        });
      } catch (err) {
        setErrorMessage(getErrorMessage(err, 'Could not send invitation response.'));
      } finally {
        setBusyAction(null);
      }
    },
    [
      activeDoc,
      apiClient,
      busyAction,
      capabilities,
      detailQuery.dataUpdatedAt,
      docScopeKey,
      hasResponseIdempotency,
      invalidateCalendar,
      isOffline,
      isRecurring,
      onResponded,
      queryClient,
      queueEngine,
      resolvedRecurrenceId,
      wave2StagingStore,
    ],
  );

  const handlePressRsvp = useCallback(
    (status: CalendarEventResponseStatus) => {
      if (!activeDoc || busyAction) return;
      if (isOffline) {
        void executeRsvp(status);
        return;
      }
      if (isRecurring && resolvedRecurrenceId) {
        setRsvpScopePending(status);
        return;
      }
      void executeRsvp(status, isRecurring ? 'series' : undefined);
    },
    [activeDoc, busyAction, executeRsvp, isOffline, isRecurring, resolvedRecurrenceId],
  );

  const handleOpenCounterModal = useCallback(() => {
    if (!activeDoc || isOffline) return;
    setErrorMessage(null);
    const startParts = splitWallDateTime(timeInfo.startWall);
    const endParts = splitWallDateTime(timeInfo.endWall);
    setCounterAllDay(timeInfo.isAllDay);
    setCounterStartDate(timeInfo.firstDay || startParts.date || '2026-12-09');
    setCounterStartTime(startParts.time || '09:00');
    setCounterEndDate(timeInfo.lastDay || endParts.date || timeInfo.firstDay || '2026-12-09');
    setCounterEndTime(endParts.time || '10:00');
    setCounterTimezone(
      activeDoc.timezone && isValidTimeZone(activeDoc.timezone)
        ? activeDoc.timezone
        : dualTimeZone.deviceZone || getDeviceTimeZone(),
    );
    setCounterAvailability('tentative');
    setCounterComment('');
    setCounterOpen(true);
  }, [activeDoc, dualTimeZone.deviceZone, isOffline, timeInfo]);

  const handleSubmitCounter = useCallback(async () => {
    if (!activeDoc || !apiClient || isOffline || busyAction) return;
    setBusyAction('counter');
    setErrorMessage(null);
    setStatusMessage(null);
    try {
      const startWall = combineWallDateTime(
        counterStartDate.trim(),
        counterStartTime.trim().slice(0, 5),
      );
      const endWall = combineWallDateTime(
        counterEndDate.trim(),
        counterEndTime.trim().slice(0, 5),
      );
      const start = counterAllDay
        ? counterStartDate.trim()
        : startWall.length === 16
          ? `${startWall}:00`
          : startWall;
      const end = counterAllDay
        ? allDayInclusiveEndToExclusive(counterEndDate.trim())
        : endWall.length === 16
          ? `${endWall}:00`
          : endWall;
      const updated = await counterCalendarEvent(
        apiClient,
        activeDoc.id,
        {
          start,
          end,
          all_day: counterAllDay,
          status: counterAvailability,
          ...(!counterAllDay ? { timezone: counterTimezone } : {}),
          ...(counterComment.trim() ? { comment: counterComment.trim() } : {}),
          ...(resolvedRecurrenceId ? { recurrence_id: resolvedRecurrenceId } : {}),
        },
        { ifMatch: activeDoc.etag },
      );
      setCounterOpen(false);
      if (queryClient) {
        queryClient.setQueryData(
          CALENDAR_QUERY_KEYS.eventDetail(activeDoc.id, resolvedRecurrenceId),
          updated,
        );
      }
      setUpdatedDocOverride({
        key: docScopeKey,
        dataUpdatedAt: detailQuery.dataUpdatedAt,
        doc: updated,
      });
      setStatusMessage('New time proposal sent to the organizer.');
      await invalidateCalendar();
      onResponded?.({
        eventId: activeDoc.id,
        queuedOffline: false,
        updatedDocument: updated,
      });
    } catch (err) {
      setErrorMessage(getErrorMessage(err, 'Could not send time proposal.'));
    } finally {
      setBusyAction(null);
    }
  }, [
    activeDoc,
    apiClient,
    busyAction,
    counterAllDay,
    counterAvailability,
    counterComment,
    counterEndDate,
    counterEndTime,
    counterStartDate,
    counterStartTime,
    counterTimezone,
    detailQuery.dataUpdatedAt,
    docScopeKey,
    invalidateCalendar,
    isOffline,
    onResponded,
    queryClient,
    resolvedRecurrenceId,
  ]);

  const performDelete = useCallback(
    async (options: {
      readonly scope?: CalendarEventEditScope;
      readonly followingTasksAction?: CalendarFollowingTasksDeleteAction;
      readonly notifyAttendees?: boolean;
      readonly sendInvitationsFrom?: string;
    }) => {
      if (!activeDoc || busyAction) return;
      setBusyAction('delete');
      setErrorMessage(null);
      setStatusMessage(null);
      try {
        if (isOffline) {
          if (isRecurring) {
            setErrorMessage('Connect to delete recurring events.');
            return;
          }
          if (!queueEngine || !wave2StagingStore) {
            setErrorMessage('Pending Changes unavailable.');
            return;
          }
          await enqueueCalendarEventDelete(queueEngine, wave2StagingStore, {
            serverEventId: activeDoc.id,
            ifMatch: activeDoc.etag,
            followingTasksAction: options.followingTasksAction,
            isRecurring: false,
            isSyncedCalendar,
            hasExternalAttendees,
            notifyAttendees: options.notifyAttendees,
            sendInvitationsFrom: options.sendInvitationsFrom,
            sendInvitationsTo:
              options.notifyAttendees && hasExternalAttendees
                ? attendeeRows.map((a) => a.email)
                : undefined,
            displayLabel: `Delete "${activeDoc.summary || 'event'}"`,
          });
          setDeletePromptMode(null);
          setStatusMessage(
            hasExternalAttendees && options.notifyAttendees !== false
              ? 'Delete queued — confirm guest cancellation when online.'
              : 'Delete queued — will sync when online.',
          );
          onDeleted?.({
            eventId: activeDoc.id,
            queuedOffline: true,
            followingTasksAction: options.followingTasksAction,
          });
          return;
        }

        if (!apiClient) {
          setErrorMessage('Calendar service unavailable.');
          return;
        }
        // N1: Deleting a recurring event without an explicit recurrenceId targets the series.
        const resolvedDeleteScope: CalendarEventEditScope | undefined =
          options.scope ?? (isRecurring ? 'series' : undefined);
        await deleteCalendarEvent(apiClient, activeDoc.id, {
          ifMatch: activeDoc.etag,
          scope: resolvedDeleteScope,
          recurrenceId: resolvedRecurrenceId,
          followingTasksAction: options.followingTasksAction,
          sendInvitationsFrom: options.sendInvitationsFrom,
          sendInvitationsTo:
            options.sendInvitationsFrom && hasExternalAttendees
              ? attendeeRows.map((a) => a.email)
              : undefined,
        });
        setDeletePromptMode(null);
        await invalidateCalendar();
        const movedToTrash =
          !options.notifyAttendees &&
          (!resolvedDeleteScope || resolvedDeleteScope === 'series') &&
          options.followingTasksAction !== 'delete';
        onDeleted?.({
          eventId: activeDoc.id,
          queuedOffline: false,
          followingTasksAction: options.followingTasksAction,
          ...(movedToTrash ? { movedToTrash: true } : {}),
        });
      } catch (err) {
        setErrorMessage(getErrorMessage(err, 'Could not delete event.'));
      } finally {
        setBusyAction(null);
      }
    },
    [
      activeDoc,
      apiClient,
      attendeeRows,
      busyAction,
      hasExternalAttendees,
      invalidateCalendar,
      isOffline,
      isRecurring,
      isSyncedCalendar,
      onDeleted,
      queueEngine,
      resolvedRecurrenceId,
      wave2StagingStore,
    ],
  );

  const followingTaskCount = activeDoc?.following_task_count ?? 0;

  const advanceDeleteFlow = useCallback(
    (scope?: CalendarEventEditScope, followingAction?: CalendarFollowingTasksDeleteAction) => {
      const effectiveScope = scope ?? (isRecurring ? 'series' : undefined);
      const deletingWholeEvent = !isRecurring || effectiveScope === 'series';
      if (deletingWholeEvent && followingTaskCount > 0 && !followingAction) {
        setPendingDeleteScope(effectiveScope);
        setDeletePromptMode('following_tasks');
        return;
      }
      if (shouldPromptGuestCancel) {
        setPendingDeleteScope(effectiveScope);
        setPendingFollowingAction(followingAction);
        setDeletePromptMode('guest_cancel');
        return;
      }
      void performDelete({ scope: effectiveScope, followingTasksAction: followingAction });
    },
    [followingTaskCount, isRecurring, performDelete, shouldPromptGuestCancel],
  );

  const handleRequestDelete = useCallback(() => {
    if (!activeDoc || !hasFullEventDocument || isReadOnly || busyAction) return;
    setErrorMessage(null);
    if (isOffline && isRecurring) {
      setErrorMessage('Connect to delete recurring events.');
      return;
    }
    if (isRecurring && resolvedRecurrenceId) {
      setDeletePromptMode('recurring_scope');
      return;
    }
    const defaultScope: CalendarEventEditScope | undefined = isRecurring ? 'series' : undefined;
    if (followingTaskCount > 0) {
      setPendingDeleteScope(defaultScope);
      setDeletePromptMode('following_tasks');
      return;
    }
    if (shouldPromptGuestCancel) {
      setPendingDeleteScope(defaultScope);
      setDeletePromptMode('guest_cancel');
      return;
    }
    // Plain single-event online delete moves directly to Calendar Trash with an Undo toast (#1148).
    if (!isOffline && !isRecurring) {
      void performDelete({ scope: undefined });
      return;
    }
    setPendingDeleteScope(defaultScope);
    setDeletePromptMode('confirm');
  }, [
    activeDoc,
    busyAction,
    followingTaskCount,
    hasFullEventDocument,
    isOffline,
    isReadOnly,
    isRecurring,
    performDelete,
    resolvedRecurrenceId,
    shouldPromptGuestCancel,
  ]);

  // Surface-style framing tokens (3 distinct tablet Surface styles + single Phone look)
  const effectiveSurface = layout.isPhone ? 'phone' : surface;
  const metrics = allSurfaceMetrics[effectiveSurface];
  const isInsetCardSurface = !layout.isPhone && effectiveSurface === 'inset';
  const isHybridSurface = !layout.isPhone && effectiveSurface === 'hybrid';
  const sectionRadius = isInsetCardSurface
    ? radii.md
    : isHybridSurface
      ? radii.sm
      : radii.none;
  const sectionBg = isInsetCardSurface
    ? colors.bgElevated
    : isHybridSurface
      ? colors.bgSubtle
      : colors.bgCanvas;
  const sectionShadow = isInsetCardSurface
    ? shadowTokenToStyle(shadows.shadowSheet)
    : undefined;

  // When presented as an in-shell phone detail view inside AppShell or inside SwipeDismissSheet,
  // avoid double-padding top/bottom insets that the host already accounts for.
  const sheetTopInset = presentation === 'sheet' && !inAppShell && !hostSheet ? insets.top : 0;
  const rootPaddingBottom =
    presentation === 'sheet' ? (inAppShell || hostSheet ? 12 : Math.max(insets.bottom, 12)) : 0;
  const applyHorizontalSafeArea =
    (layout.isPhone || presentation === 'sheet') &&
    !hostSheet &&
    !(inAppShell && layout.navigationMode === 'sideways-strip');

  if (!activeDoc && birthday) {
    const birthdayDate = birthday.birthday.date || birthday.firstDay;
    const birthdayDateLabel = formatWallDate(birthdayDate, dateTimePrefs) || birthdayDate;
    const birthdayContactName = (birthday.birthday.summary || birthday.title)
      .replace(/'s birthday$/i, '')
      .trim();
    const birthdayTarget = {
      kind: 'contact' as const,
      id: birthday.contactId,
      title: birthday.title,
      isBirthday: true,
      dueDate: birthdayDate,
    };
    return (
      <View
        testID={testID}
        style={[
          styles.root,
          {
            backgroundColor: colors.bgCanvas,
            paddingTop: sheetTopInset,
            paddingLeft: applyHorizontalSafeArea ? insets.left : 0,
            paddingRight: applyHorizontalSafeArea ? insets.right : 0,
          },
        ]}
      >
        <View
          testID="calendar-detail-header"
          style={[
            styles.header,
            {
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
              paddingVertical: spacing.md,
            },
          ]}
        >
          <Cake size={17} color={birthday.color || accentColor} strokeWidth={1.9} />
          <Text
            testID="calendar-detail-title"
            numberOfLines={2}
            style={[typography.bodySemibold, styles.title, { color: colors.textPrimary }]}
          >
            {birthday.title}
          </Text>
          <View style={styles.headerActions}>
            {queryClient ? (
              <Pressable
                testID="calendar-birthday-add-to-tasks"
                onPress={() => setAddToTasksOpen(true)}
                accessibilityRole="button"
                accessibilityLabel="Add to Tasks"
                hitSlop={6}
                style={({ pressed }) => [
                  styles.iconButton,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <ListPlus size={16} color={colors.accentText} strokeWidth={1.9} />
              </Pressable>
            ) : null}
            {onClose ? (
              <Pressable
                testID={closeButtonTestID}
                onPress={handleCloseAction}
                accessibilityRole="button"
                accessibilityLabel="Close details"
                hitSlop={8}
                style={({ pressed }) => [
                  styles.iconButton,
                  { borderRadius: radii.sm },
                  pressed && { backgroundColor: colors.bgHover },
                ]}
              >
                <X size={17} color={colors.textSecondary} strokeWidth={2} />
              </Pressable>
            ) : null}
          </View>
        </View>

        <SwipeDismissSheetScrollView
          testID="calendar-detail-scroll"
          gestureTestID="calendar-detail-scroll-native"
          contentContainerStyle={[
            styles.scrollBody,
            {
              paddingHorizontal: metrics.contentPaddingHorizontal,
              paddingVertical: spacing.md,
              gap: isInsetCardSurface ? spacing.md : spacing.sm,
            },
          ]}
        >
          <View
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            <View style={styles.metaRow}>
              <Clock size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
              <Text style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}>
                {birthdayDateLabel} · All day
              </Text>
            </View>
            <View style={styles.metaRow}>
              <Cake size={15} color={birthday.color || accentColor} strokeWidth={1.9} style={styles.metaIcon} />
              <Text style={[typography.secondary, { color: colors.textSecondary, flex: 1 }]}>
                Birthdays · Read only
              </Text>
              <Lock size={14} color={colors.textMuted} strokeWidth={1.85} />
            </View>
          </View>

          {linkedTasksSlot !== undefined ? (
            linkedTasksSlot ? (
              <View
                testID="calendar-detail-linked-tasks-slot"
                style={[
                  styles.sectionBox,
                  {
                    backgroundColor: sectionBg,
                    borderRadius: sectionRadius,
                    borderColor: colors.borderHairline,
                    borderWidth: isInsetCardSurface ? 1 : 0,
                    padding: isInsetCardSurface ? spacing.md : spacing.xs,
                  },
                  sectionShadow,
                ]}
              >
                {linkedTasksSlot}
              </View>
            ) : null
          ) : queryClient ? (
            <LinkedTasksSection
              testID="calendar-birthday-linked-tasks"
              kind="contact"
              targetId={birthday.contactId}
              contactName={birthdayContactName}
              dateTimePrefs={dateTimePrefs}
              apiClient={apiClient}
              cacheStore={mobileRuntime?.storage?.cache ?? null}
              queueEngine={queueEngine}
              stagingStore={wave2StagingStore}
              isOffline={isOffline}
            />
          ) : null}
        </SwipeDismissSheetScrollView>

        {queryClient ? (
          <AddToTasksSheet
            visible={addToTasksOpen}
            target={birthdayTarget}
            dateTimePrefs={dateTimePrefs}
            apiClient={apiClient}
            cacheStore={mobileRuntime?.storage?.cache ?? null}
            queueEngine={queueEngine}
            stagingStore={wave2StagingStore}
            isOffline={isOffline}
            onClose={() => setAddToTasksOpen(false)}
          />
        ) : null}
      </View>
    );
  }

  if (!activeDoc) {
    return (
      <View testID={testID} style={[styles.root, { backgroundColor: colors.bgCanvas }]}>
        <View style={styles.emptyState}>
          {detailQuery.isLoading ? (
            <ActivityIndicator size="small" color={colors.accent} />
          ) : (
            <Text style={[typography.secondary, { color: colors.textMuted }]}>
              Event unavailable.
            </Text>
          )}
        </View>
      </View>
    );
  }

  const eventWallStartParts = splitWallDateTime(
    activeDoc.wall_start ||
      (activeDoc.start.length === 10
        ? activeDoc.start
        : /(Z|[+-]\d{2}:?\d{2})$/i.test(activeDoc.start)
          ? instantToWallClock(
              Date.parse(activeDoc.start),
              activeDoc.timezone || dualTimeZone.deviceZone,
            )
          : activeDoc.start),
  );
  const eventFollowTarget = {
    kind: 'event' as const,
    id: activeDoc.id,
    title: activeDoc.summary || 'Untitled event',
    dueDate: eventWallStartParts.date || undefined,
    dueTime:
      activeDoc.start.length > 10 && eventWallStartParts.time
        ? eventWallStartParts.time.slice(0, 5)
        : undefined,
  };

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        {
          backgroundColor: colors.bgCanvas,
          paddingTop: sheetTopInset,
          paddingLeft: applyHorizontalSafeArea ? insets.left : 0,
          paddingRight: applyHorizontalSafeArea ? insets.right : 0,
        },
      ]}
    >
      {/* Header */}
      <View
        testID="calendar-detail-header"
        style={[
          styles.header,
          {
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
            paddingVertical: spacing.md,
          },
        ]}
      >
        <View style={[styles.colorDot, { backgroundColor: accentColor }]} />
        <Text
          testID="calendar-detail-title"
          numberOfLines={2}
          style={[typography.bodySemibold, styles.title, { color: colors.textPrimary }]}
        >
          {activeDoc.summary || '(Untitled event)'}
        </Text>
        <View style={styles.headerActions}>
          {queryClient ? (
            <Pressable
              testID="calendar-detail-add-to-tasks"
              onPress={() => setAddToTasksOpen(true)}
              accessibilityRole="button"
              accessibilityLabel="Add to Tasks"
              hitSlop={6}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <ListPlus size={16} color={colors.accentText} strokeWidth={1.9} />
            </Pressable>
          ) : null}
          {!isReadOnly && onEdit ? (
            <Pressable
              testID="calendar-detail-edit-button"
              disabled={!hasFullEventDocument}
              onPress={() => {
                if (hasFullEventDocument) {
                  onEdit(activeDoc, calendar);
                }
              }}
              accessibilityRole="button"
              accessibilityLabel="Edit event"
              accessibilityState={{ disabled: !hasFullEventDocument }}
              hitSlop={6}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm, opacity: hasFullEventDocument ? 1 : 0.4 },
                pressed && hasFullEventDocument && { backgroundColor: colors.bgHover },
              ]}
            >
              <Pencil size={16} color={colors.textSecondary} strokeWidth={1.9} />
            </Pressable>
          ) : null}
          {!isReadOnly ? (
            <Pressable
              testID="calendar-detail-delete-button"
              disabled={!hasFullEventDocument || Boolean(busyAction)}
              onPress={handleRequestDelete}
              accessibilityRole="button"
              accessibilityLabel="Delete event"
              accessibilityState={{ disabled: !hasFullEventDocument || Boolean(busyAction) }}
              hitSlop={6}
              style={({ pressed }) => [
                styles.iconButton,
                {
                  borderRadius: radii.sm,
                  opacity: !hasFullEventDocument || Boolean(busyAction) ? 0.4 : 1,
                },
                pressed && hasFullEventDocument && { backgroundColor: colors.bgHover },
              ]}
            >
              <Trash2 size={16} color={colors.statusErr} strokeWidth={1.9} />
            </Pressable>
          ) : null}
          {onClose ? (
            <Pressable
              testID={closeButtonTestID}
              onPress={handleCloseAction}
              accessibilityRole="button"
              accessibilityLabel="Close details"
              hitSlop={8}
              style={({ pressed }) => [
                styles.iconButton,
                { borderRadius: radii.sm },
                pressed && { backgroundColor: colors.bgHover },
              ]}
            >
              <X size={17} color={colors.textSecondary} strokeWidth={2} />
            </Pressable>
          ) : null}
        </View>
      </View>

      {/* Scrollable metadata body (scroll-at-top-then-swipe-down inside SwipeDismissSheet) */}
      <SwipeDismissSheetScrollView
        testID="calendar-detail-scroll"
        gestureTestID="calendar-detail-scroll-native"
        contentContainerStyle={[
          styles.scrollBody,
          {
            paddingHorizontal: metrics.contentPaddingHorizontal,
            paddingVertical: spacing.md,
            gap: isInsetCardSurface ? spacing.md : spacing.sm,
          },
        ]}
      >
        {!hasFullEventDocument && !isReadOnly ? (
          <View
            testID="calendar-detail-partial-notice"
            style={[
              styles.partialNotice,
              {
                backgroundColor: colors.bgSubtle,
                borderColor: colors.borderHairline,
                borderRadius: radii.sm,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              {isOffline
                ? 'Full event details required to edit or delete.'
                : 'Loading full event details…'}
            </Text>
          </View>
        ) : null}

        {/* Primary schedule card/section */}
        <View
          testID="calendar-detail-schedule-section"
          style={[
            styles.sectionBox,
            {
              backgroundColor: sectionBg,
              borderRadius: sectionRadius,
              borderColor: colors.borderHairline,
              borderWidth: isInsetCardSurface ? 1 : 0,
              padding: isInsetCardSurface ? spacing.md : spacing.xs,
            },
            sectionShadow,
          ]}
        >
          <View style={styles.metaRow}>
            <Clock size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
            <View style={styles.metaContent}>
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                {timeInfo.dateLabel}
              </Text>
              <Text
                testID="calendar-detail-primary-time"
                style={[typography.secondary, { color: colors.textSecondary }]}
              >
                {timeInfo.primary}
              </Text>
              {timeInfo.secondary ? (
                <Text
                  testID="calendar-detail-dual-tz-line"
                  style={[typography.caption, { color: colors.textMuted }]}
                >
                  {timeInfo.secondary}
                </Text>
              ) : null}
              {timeInfo.foreignZoneBadge ? (
                <View
                  testID="calendar-detail-foreign-zone-badge"
                  style={[
                    styles.zoneBadge,
                    {
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                      borderRadius: radii.pill,
                    },
                  ]}
                >
                  <Globe size={12} color={colors.textSecondary} strokeWidth={1.9} />
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    {timeInfo.foreignZoneBadge}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {recurrenceLabel ? (
            <View style={styles.metaRow}>
              <Repeat size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
              <Text style={[typography.secondary, { color: colors.textSecondary, flex: 1 }]}>
                {recurrenceLabel}
              </Text>
            </View>
          ) : null}

          <View style={styles.metaRow}>
            <View style={[styles.colorDotSmall, { backgroundColor: accentColor }]} />
            <Text style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}>
              {calendarName}
            </Text>
            {isReadOnly ? (
              <Lock size={14} color={colors.textMuted} strokeWidth={1.85} />
            ) : null}
          </View>

          {activeDoc.availability ? (
            <Text style={[typography.caption, { color: colors.textMuted, paddingLeft: 25 }]}>
              {activeDoc.availability === 'free' ? 'Shown as Free' : 'Shown as Busy'}
            </Text>
          ) : null}
        </View>

        {!isInsetCardSurface ? <HairlineDivider /> : null}

        {/* Conference, Location & Event URL links (strictly HTTPS-validated) */}
        {(safeConferenceUrl || activeDoc.location || safeEventUrl) ? (
          <View
            testID="calendar-detail-links-section"
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            {safeConferenceUrl ? (
              <Pressable
                testID="calendar-detail-conference-link"
                accessibilityRole="link"
                accessibilityLabel="Join meeting"
                onPress={() => void openWebBrowser(safeConferenceUrl)}
                style={({ pressed }) => [
                  styles.conferenceButton,
                  {
                    backgroundColor: pressed ? colors.bgHover : colors.selectionBg,
                    borderColor: colors.accent,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <Video size={15} color={colors.accentText} strokeWidth={2} />
                <Text
                  numberOfLines={1}
                  style={[typography.bodyMedium, { color: colors.accentText, flex: 1 }]}
                >
                  Join meeting
                </Text>
                <ExternalLink size={14} color={colors.accentText} strokeWidth={1.9} />
              </Pressable>
            ) : null}

            {activeDoc.location ? (
              <View style={styles.metaRow}>
                <MapPin
                  size={15}
                  color={mapsEnabled && locationMapsQuery ? colors.accentText : colors.textSecondary}
                  strokeWidth={1.9}
                  style={styles.metaIcon}
                />
                <View style={styles.locationWrap}>
                  {locationSegments.map((seg, idx) => {
                    if (seg.kind === 'link') {
                      const linkIdx = locationSegments
                        .slice(0, idx)
                        .filter((s) => s.kind === 'link').length;
                      return (
                        <Pressable
                          key={`loc-link-${idx}`}
                          testID={`calendar-detail-location-link-${linkIdx}`}
                          accessibilityRole="link"
                          accessibilityLabel={`Open link ${seg.href}`}
                          onPress={() => void openWebBrowser(seg.href)}
                        >
                          <Text
                            style={[
                              typography.secondary,
                              { color: colors.accentText, textDecorationLine: 'underline' },
                            ]}
                          >
                            {seg.text}
                          </Text>
                        </Pressable>
                      );
                    }
                    const isFirstTextSeg =
                      locationSegments.findIndex((s) => s.kind === 'text') === idx;
                    if (mapsEnabled && locationMapsQuery) {
                      return (
                        <Pressable
                          key={`loc-maps-${idx}`}
                          testID={isFirstTextSeg ? 'calendar-detail-location-maps' : undefined}
                          accessibilityRole="button"
                          accessibilityLabel={`Open ${locationMapsQuery} in Maps`}
                          onPress={() => void openLocationInMaps(locationMapsQuery)}
                        >
                          <Text
                            style={[
                              typography.secondary,
                              { color: colors.accentText, textDecorationLine: 'underline' },
                            ]}
                          >
                            {seg.text}
                          </Text>
                        </Pressable>
                      );
                    }
                    return (
                      <Text
                        key={`loc-txt-${idx}`}
                        testID={isFirstTextSeg ? 'calendar-detail-location-text' : undefined}
                        style={[typography.secondary, { color: colors.textPrimary }]}
                      >
                        {seg.text}
                      </Text>
                    );
                  })}
                </View>
              </View>
            ) : null}

            {safeEventUrl ? (
              <Pressable
                testID="calendar-detail-event-url-link"
                accessibilityRole="link"
                accessibilityLabel={`Open event link ${safeEventUrl}`}
                onPress={() => void openWebBrowser(safeEventUrl)}
                style={styles.metaRow}
              >
                <Link2 size={15} color={colors.accentText} strokeWidth={1.9} style={styles.metaIcon} />
                <Text
                  numberOfLines={1}
                  style={[
                    typography.secondary,
                    { color: colors.accentText, textDecorationLine: 'underline', flex: 1 },
                  ]}
                >
                  {safeEventUrl}
                </Text>
              </Pressable>
            ) : null}
          </View>
        ) : null}

        {/* Attendees & Organizer with Contact photos via PersonAvatar */}
        {(activeDoc.organizer || attendeeRows.length > 0) ? (
          <View
            testID="calendar-detail-attendees-section"
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            <View style={styles.sectionHeaderRow}>
              <Users size={15} color={colors.textSecondary} strokeWidth={1.9} />
              <Text style={[typography.caption, styles.sectionHeading, { color: colors.textSecondary }]}>
                Guests ({attendeeRows.length})
              </Text>
            </View>

            {activeDoc.organizer &&
            !attendeeRows.some(
              (a) => a.email.trim().toLowerCase() === activeDoc.organizer!.trim().toLowerCase(),
            ) ? (
              <View
                testID={`calendar-detail-organizer-${activeDoc.organizer}`}
                style={styles.attendeeRow}
              >
                <PersonAvatar
                  email={activeDoc.organizer}
                  photoUrl={getPhotoForEmail(activeDoc.organizer)?.photo_url}
                  photoSource={
                    getPhotoForEmail(activeDoc.organizer)?.source === 'bimi' ? 'bimi' : 'contact'
                  }
                  size={30}
                  instanceUrl={instanceUrl}
                  testID={`calendar-detail-organizer-avatar-${activeDoc.organizer}`}
                />
                <View style={styles.attendeeInfo}>
                  <Text
                    numberOfLines={1}
                    style={[typography.secondary, { color: colors.textPrimary }]}
                  >
                    {activeDoc.organizer}
                  </Text>
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Organizer</Text>
                </View>
              </View>
            ) : null}

            {attendeeRows.map((att) => {
              const photo = getPhotoForEmail(att.email);
              const isOrganizer =
                Boolean(activeDoc.organizer) &&
                activeDoc.organizer!.trim().toLowerCase() === att.email.trim().toLowerCase();
              return (
                <View
                  key={att.email}
                  testID={`calendar-detail-attendee-${att.email}`}
                  style={styles.attendeeRow}
                >
                  <PersonAvatar
                    name={att.name}
                    email={att.email}
                    photoUrl={photo?.photo_url}
                    photoSource={photo?.source === 'bimi' ? 'bimi' : 'contact'}
                    size={32}
                    instanceUrl={instanceUrl}
                    testID={`calendar-detail-attendee-avatar-${att.email}`}
                    imageTestID={`calendar-detail-attendee-avatar-image-${att.email}`}
                  />
                  <View style={styles.attendeeInfo}>
                    <Text
                      numberOfLines={1}
                      style={[typography.secondary, { color: colors.textPrimary }]}
                    >
                      {att.name || att.email}
                    </Text>
                    {att.name ? (
                      <Text
                        numberOfLines={1}
                        style={[typography.caption, { color: colors.textMuted }]}
                      >
                        {att.email}
                      </Text>
                    ) : null}
                  </View>
                  <View
                    style={[
                      styles.statusPill,
                      {
                        backgroundColor: colors.bgSubtle,
                        borderColor: colors.borderHairline,
                        borderRadius: radii.pill,
                      },
                    ]}
                  >
                    <Text style={[typography.micro, { color: colors.textSecondary }]}>
                      {isOrganizer ? 'Organizer' : attendeeStatusLabel(att.status)}
                    </Text>
                  </View>
                </View>
              );
            })}
          </View>
        ) : null}

        {/* Reminders */}
        {activeDoc.alarm_offsets && activeDoc.alarm_offsets.length > 0 ? (
          <View
            testID="calendar-detail-reminders-section"
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            <View style={styles.metaRow}>
              <Bell size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
              <View style={styles.metaContent}>
                {activeDoc.alarm_offsets.map((alarm, idx) => (
                  <Text
                    key={`alarm-${alarm.position ?? idx}-${alarm.minutes_before}`}
                    style={[typography.secondary, { color: colors.textPrimary }]}
                  >
                    {formatReminderMinutes(alarm.minutes_before)}
                  </Text>
                ))}
              </View>
            </View>
          </View>
        ) : null}

        {/* Plain Notes / Description */}
        {activeDoc.description?.trim() ? (
          <View
            testID="calendar-detail-notes-section"
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            <View style={styles.metaRow}>
              <FileText size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
              <Text style={[typography.secondary, { color: colors.textPrimary, flex: 1 }]}>
                {activeDoc.description}
              </Text>
            </View>
          </View>
        ) : null}

        {/* Private Linked Email chip (when present) */}
        {activeDoc.linked_email ? (
          <View
            testID="calendar-detail-linked-email"
            style={[
              styles.sectionBox,
              {
                backgroundColor: sectionBg,
                borderRadius: sectionRadius,
                borderColor: colors.borderHairline,
                borderWidth: isInsetCardSurface ? 1 : 0,
                padding: isInsetCardSurface ? spacing.md : spacing.xs,
              },
              sectionShadow,
            ]}
          >
            <View style={styles.metaRow}>
              <Mail size={15} color={colors.textSecondary} strokeWidth={1.9} style={styles.metaIcon} />
              <View style={styles.metaContent}>
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  Linked email (private)
                </Text>
                <Text style={[typography.secondary, { color: colors.textPrimary }]}>
                  {activeDoc.linked_email.sender || activeDoc.linked_email.message_id}
                </Text>
              </View>
            </View>
          </View>
        ) : null}

        {/* Linked Tasks slot (#1126 seam — defaults to live inline-checkbox LinkedTasksSection) */}
        {linkedTasksSlot !== undefined ? (
          linkedTasksSlot ? (
            <View
              testID="calendar-detail-linked-tasks-slot"
              style={[
                styles.sectionBox,
                {
                  backgroundColor: sectionBg,
                  borderRadius: sectionRadius,
                  borderColor: colors.borderHairline,
                  borderWidth: isInsetCardSurface ? 1 : 0,
                  padding: isInsetCardSurface ? spacing.md : spacing.xs,
                },
                sectionShadow,
              ]}
            >
              {linkedTasksSlot}
            </View>
          ) : null
        ) : queryClient ? (
          <LinkedTasksSection
            testID="calendar-detail-linked-tasks"
            kind="event"
            targetId={activeDoc.id}
            dateTimePrefs={dateTimePrefs}
            apiClient={apiClient}
            cacheStore={mobileRuntime?.storage?.cache ?? null}
            queueEngine={queueEngine}
            stagingStore={wave2StagingStore}
            isOffline={isOffline}
          />
        ) : null}

        {statusMessage ? (
          <Text
            testID="calendar-detail-status-message"
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.accentText }]}
          >
            {statusMessage}
          </Text>
        ) : null}

        {errorMessage ? (
          <Text
            testID="calendar-detail-error-message"
            accessibilityRole="alert"
            style={[typography.caption, { color: colors.statusErr }]}
          >
            {errorMessage}
          </Text>
        ) : null}
      </SwipeDismissSheetScrollView>

      {/* Pinned bottom RSVP & counter-proposal controls */}
      {hasInvitationControls ? (
        <View
          testID="calendar-detail-rsvp-bar"
          style={[
            styles.pinnedFooter,
            {
              backgroundColor: colors.bgElevated,
              borderTopColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
              paddingTop: spacing.sm,
              paddingBottom: Math.max(rootPaddingBottom, spacing.sm),
            },
          ]}
        >
          {isOffline && isRecurring ? (
            <Text
              testID="calendar-rsvp-recurring-offline-notice"
              style={[typography.caption, { color: colors.textMuted }]}
            >
              Connect to answer recurring invitations or propose a new time.
            </Text>
          ) : isOffline && !hasResponseIdempotency ? (
            <CapabilityGateNotice
              testID="calendar-rsvp-capability-notice"
              capability={MOBILE_CAPABILITIES.CALENDAR_RESPONSE_IDEMPOTENCY}
              capabilities={capabilities}
              featureLabel="Offline RSVP"
              description="Connect to answer this invitation on this server."
              variant="inline"
            />
          ) : null}

          {rsvpScopePending ? (
            <View testID="calendar-rsvp-scope-prompt" style={styles.scopePromptRow}>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                Apply response to:
              </Text>
              <View style={styles.scopeButtons}>
                <Pressable
                  testID="calendar-rsvp-scope-occurrence"
                  onPress={() => void executeRsvp(rsvpScopePending, 'occurrence')}
                  accessibilityRole="button"
                  style={[
                    styles.actionPill,
                    {
                      backgroundColor: colors.accent,
                      borderColor: colors.accent,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                    This event only
                  </Text>
                </Pressable>
                <Pressable
                  testID="calendar-rsvp-scope-series"
                  onPress={() => void executeRsvp(rsvpScopePending, 'series')}
                  accessibilityRole="button"
                  style={[
                    styles.actionPill,
                    {
                      backgroundColor: colors.bgCanvas,
                      borderColor: colors.borderStrong,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    All events
                  </Text>
                </Pressable>
                <Pressable
                  testID="calendar-rsvp-scope-cancel"
                  onPress={() => setRsvpScopePending(null)}
                  accessibilityRole="button"
                  style={styles.cancelLink}
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Cancel</Text>
                </Pressable>
              </View>
            </View>
          ) : (
            <View style={styles.rsvpRow}>
              {RSVP_BUTTONS.map(({ status, label }) => {
                const selected = activeParticipation === status;
                const disabled =
                  Boolean(busyAction) ||
                  (isOffline && (isRecurring || !hasResponseIdempotency));
                return (
                  <Pressable
                    key={status}
                    testID={`calendar-rsvp-${status}`}
                    disabled={disabled}
                    accessibilityRole="button"
                    accessibilityLabel={`Respond ${label}`}
                    accessibilityState={{ selected, disabled }}
                    onPress={() => handlePressRsvp(status)}
                    style={({ pressed }) => [
                      styles.rsvpButton,
                      {
                        borderRadius: radii.sm,
                        borderColor: selected ? colors.accent : colors.borderStrong,
                        backgroundColor: selected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : colors.bgCanvas,
                        opacity: disabled ? 0.45 : 1,
                      },
                    ]}
                  >
                    {selected ? (
                      <Check size={14} color={colors.accentText} strokeWidth={2.4} />
                    ) : null}
                    <Text
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.accentText : colors.textPrimary,
                          fontWeight: selected ? '700' : '600',
                        },
                      ]}
                    >
                      {label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          )}

          {activeDoc.can_counter || activeDoc.counter_blocked_reason ? (
            <View style={styles.counterFooterRow}>
              {activeDoc.can_counter ? (
                <Pressable
                  testID="calendar-propose-new-time-button"
                  disabled={isOffline || Boolean(busyAction)}
                  accessibilityRole="button"
                  accessibilityLabel="Propose new time"
                  accessibilityState={{ disabled: isOffline || Boolean(busyAction) }}
                  onPress={handleOpenCounterModal}
                  style={({ pressed }) => [
                    styles.counterButton,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                      opacity: isOffline || Boolean(busyAction) ? 0.5 : 1,
                    },
                  ]}
                >
                  <CalendarClock size={14} color={colors.textSecondary} strokeWidth={1.9} />
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    Propose new time
                  </Text>
                </Pressable>
              ) : null}
              {isOffline && activeDoc.can_counter ? (
                <Text
                  testID="calendar-counter-offline-notice"
                  style={[typography.micro, { color: colors.textMuted }]}
                >
                  Connect to propose a new time.
                </Text>
              ) : !activeDoc.can_counter && activeDoc.counter_blocked_reason ? (
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  {activeDoc.counter_blocked_reason}
                </Text>
              ) : null}
            </View>
          ) : null}
        </View>
      ) : null}

      {/* Counter-proposal modal reusing Wave 1 Calendar primitives */}
      <Modal
        visible={counterOpen}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setCounterOpen(false)}
      >
        <KeyboardAvoidingView
          testID="calendar-counter-modal"
          behavior="padding"
          style={styles.modalBackdrop}
        >
          <Pressable
            onPress={() => setCounterOpen(false)}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                paddingBottom: Math.max(insets.bottom, 16),
              },
            ]}
          >
            <View style={[styles.modalHeader, { borderBottomColor: colors.borderHairline }]}>
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                Propose new time
              </Text>
              <Pressable
                testID="calendar-counter-close"
                onPress={() => setCounterOpen(false)}
                accessibilityRole="button"
                accessibilityLabel="Close proposal form"
                style={styles.iconButton}
              >
                <X size={18} color={colors.textSecondary} />
              </Pressable>
            </View>

            <ScrollView contentContainerStyle={styles.modalBody}>
              <View style={styles.switchRow}>
                <Text style={[typography.body, { color: colors.textPrimary }]}>All day</Text>
                <Switch
                  testID="calendar-counter-all-day"
                  value={counterAllDay}
                  onValueChange={setCounterAllDay}
                />
              </View>

              <View style={styles.pickerRow}>
                <Pressable
                  testID="calendar-counter-start-date"
                  onPress={() => setCounterPicker('startDate')}
                  style={[
                    styles.pickerChip,
                    {
                      borderColor: colors.borderStrong,
                      backgroundColor: colors.bgCanvas,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>Start date</Text>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {formatWallDate(counterStartDate, dateTimePrefs, 'medium') || counterStartDate}
                  </Text>
                </Pressable>
                {!counterAllDay ? (
                  <Pressable
                    testID="calendar-counter-start-time"
                    onPress={() => setCounterPicker('startTime')}
                    style={[
                      styles.pickerChip,
                      {
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textMuted }]}>Start time</Text>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {formatWallTime(
                        combineWallDateTime(counterStartDate, counterStartTime),
                        dateTimePrefs,
                      )}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              <View style={styles.pickerRow}>
                <Pressable
                  testID="calendar-counter-end-date"
                  onPress={() => setCounterPicker('endDate')}
                  style={[
                    styles.pickerChip,
                    {
                      borderColor: colors.borderStrong,
                      backgroundColor: colors.bgCanvas,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textMuted }]}>End date</Text>
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                    {formatWallDate(counterEndDate, dateTimePrefs, 'medium') || counterEndDate}
                  </Text>
                </Pressable>
                {!counterAllDay ? (
                  <Pressable
                    testID="calendar-counter-end-time"
                    onPress={() => setCounterPicker('endTime')}
                    style={[
                      styles.pickerChip,
                      {
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.caption, { color: colors.textMuted }]}>End time</Text>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {formatWallTime(
                        combineWallDateTime(counterEndDate, counterEndTime),
                        dateTimePrefs,
                      )}
                    </Text>
                  </Pressable>
                ) : null}
              </View>

              {!counterAllDay ? (
                <TimeZonePicker
                  testID="calendar-counter-timezone"
                  value={counterTimezone}
                  onChange={setCounterTimezone}
                  deviceTimezone={dualTimeZone.deviceZone}
                />
              ) : null}

              <View style={styles.rsvpRow}>
                {(
                  [
                    { id: 'tentative', label: 'Maybe (original time)' },
                    { id: 'declined', label: 'No (original time)' },
                  ] as const
                ).map((opt) => {
                  const selected = counterAvailability === opt.id;
                  return (
                    <Pressable
                      key={opt.id}
                      testID={`calendar-counter-status-${opt.id}`}
                      onPress={() => setCounterAvailability(opt.id)}
                      style={[
                        styles.rsvpButton,
                        {
                          borderRadius: radii.sm,
                          borderColor: selected ? colors.accent : colors.borderStrong,
                          backgroundColor: selected ? colors.selectionBg : colors.bgCanvas,
                        },
                      ]}
                    >
                      <Text
                        style={[
                          typography.caption,
                          { color: selected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {opt.label}
                      </Text>
                    </Pressable>
                  );
                })}
              </View>

              <TextInput
                testID="calendar-counter-comment"
                value={counterComment}
                onChangeText={setCounterComment}
                placeholder="Optional note to organizer"
                placeholderTextColor={colors.textMuted}
                multiline
                style={[
                  typography.body,
                  styles.noteInput,
                  {
                    color: colors.textPrimary,
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              />

              <View style={styles.modalActions}>
                <Pressable
                  onPress={() => setCounterOpen(false)}
                  style={[
                    styles.actionPill,
                    {
                      borderColor: colors.borderStrong,
                      backgroundColor: colors.bgCanvas,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>Cancel</Text>
                </Pressable>
                <Pressable
                  testID="calendar-counter-submit"
                  disabled={busyAction === 'counter'}
                  onPress={() => void handleSubmitCounter()}
                  style={[
                    styles.actionPill,
                    {
                      borderColor: colors.accent,
                      backgroundColor: colors.accent,
                      borderRadius: radii.sm,
                    },
                  ]}
                >
                  <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                    Send proposal
                  </Text>
                </Pressable>
              </View>
            </ScrollView>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      <CalendarDatePickerModal
        visible={counterPicker === 'startDate'}
        title="Proposed start date"
        value={counterStartDate}
        weekStart={dateTimePrefs.weekStart}
        onSelect={(d) => {
          setCounterStartDate(d);
          if (counterEndDate < d) setCounterEndDate(d);
        }}
        onClose={() => setCounterPicker(null)}
      />
      <CalendarDatePickerModal
        visible={counterPicker === 'endDate'}
        title="Proposed end date"
        value={counterEndDate}
        weekStart={dateTimePrefs.weekStart}
        onSelect={(d) => setCounterEndDate(d)}
        onClose={() => setCounterPicker(null)}
      />
      <CalendarTimePickerModal
        visible={counterPicker === 'startTime'}
        title="Proposed start time"
        value={counterStartTime}
        timeFormat={dateTimePrefs.timeFormat}
        onSelect={setCounterStartTime}
        onClose={() => setCounterPicker(null)}
      />
      <CalendarTimePickerModal
        visible={counterPicker === 'endTime'}
        title="Proposed end time"
        value={counterEndTime}
        timeFormat={dateTimePrefs.timeFormat}
        onSelect={setCounterEndTime}
        onClose={() => setCounterPicker(null)}
      />

      {/* Delete confirmation / 3-way event-following / guest cancellation modal */}
      <Modal
        visible={deletePromptMode !== null}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setDeletePromptMode(null)}
      >
        <View testID="calendar-delete-modal" style={styles.modalBackdrop}>
          <Pressable
            onPress={() => setDeletePromptMode(null)}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />
          <View
            style={[
              styles.modalSheet,
              {
                backgroundColor: colors.bgElevated,
                borderColor: colors.borderStrong,
                borderRadius: radii.md,
                padding: spacing.lg,
                gap: spacing.md,
              },
            ]}
          >
            {deletePromptMode === 'following_tasks' ? (
              <>
                <Text style={[typography.heading, { color: colors.textPrimary }]}>
                  Delete event with following {followingTaskCount === 1 ? 'task' : 'tasks'}?
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  {followingTaskCount === 1
                    ? '1 task follows this event. Choose whether to keep it detached or move it to Trash as well.'
                    : `${followingTaskCount} tasks follow this event. Choose whether to keep them detached or move them to Trash as well.`}
                </Text>
                <View style={styles.deleteVerticalActions}>
                  <Pressable
                    testID="calendar-delete-event-and-tasks"
                    disabled={busyAction === 'delete'}
                    accessibilityRole="button"
                    onPress={() => advanceDeleteFlow(pendingDeleteScope, 'delete')}
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: colors.statusErr,
                        borderColor: colors.statusErr,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodySemibold, { color: '#FFFFFF' }]}>
                      {deleteEventWithFollowingTasksLabel(followingTaskCount)}
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="calendar-delete-event-only"
                    disabled={busyAction === 'delete'}
                    accessibilityRole="button"
                    onPress={() => advanceDeleteFlow(pendingDeleteScope, 'keep')}
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: colors.bgCanvas,
                        borderColor: colors.borderStrong,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      Delete event only
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="calendar-delete-cancel"
                    accessibilityRole="button"
                    onPress={() => setDeletePromptMode(null)}
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: 'transparent',
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : deletePromptMode === 'recurring_scope' ? (
              <>
                <Text style={[typography.heading, { color: colors.textPrimary }]}>
                  Delete repeating event
                </Text>
                <View style={styles.deleteVerticalActions}>
                  {(
                    [
                      { scope: 'occurrence', label: 'This event only' },
                      { scope: 'following', label: 'This and following events' },
                      { scope: 'series', label: 'All events' },
                    ] as const
                  ).map((opt) => (
                    <Pressable
                      key={opt.scope}
                      testID={`calendar-delete-scope-${opt.scope}`}
                      onPress={() => advanceDeleteFlow(opt.scope)}
                      style={[
                        styles.deleteActionBtn,
                        {
                          backgroundColor: colors.bgCanvas,
                          borderColor: colors.borderStrong,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                        {opt.label}
                      </Text>
                    </Pressable>
                  ))}
                  <Pressable
                    testID="calendar-delete-cancel"
                    onPress={() => setDeletePromptMode(null)}
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: 'transparent',
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : deletePromptMode === 'guest_cancel' ? (
              <>
                <Text style={[typography.heading, { color: colors.textPrimary }]}>
                  Notify guests about cancellation?
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  {isOffline
                    ? 'You are offline. Deleting this event will be held in Pending Changes until you confirm emailing guests in the foreground when online.'
                    : isSyncedCalendar
                      ? 'Your synced calendar provider will email cancellation notices to attendees.'
                      : `Send a cancellation email to ${attendeeRows.map((a) => a.email).join(', ')}?`}
                </Text>
                {!isOffline && !isSyncedCalendar && sendingIdentities.length > 1 ? (
                  <View style={styles.senderList}>
                    {sendingIdentities.map((sender) => {
                      const active = sender.id === effectiveSenderId;
                      return (
                        <Pressable
                          key={sender.id}
                          onPress={() => setSelectedSenderId(sender.id)}
                          style={[
                            styles.senderOption,
                            {
                              borderColor: active ? colors.accent : colors.borderHairline,
                              backgroundColor: active ? colors.selectionBg : colors.bgCanvas,
                              borderRadius: radii.sm,
                            },
                          ]}
                        >
                          <Text style={[typography.caption, { color: colors.textPrimary }]}>
                            {sender.email}
                          </Text>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}
                <View style={styles.deleteVerticalActions}>
                  <Pressable
                    testID="calendar-delete-notify-guests"
                    disabled={busyAction === 'delete' || localDeleteSendBlocked}
                    accessibilityState={{
                      disabled: busyAction === 'delete' || localDeleteSendBlocked,
                    }}
                    onPress={() =>
                      void performDelete({
                        scope: pendingDeleteScope,
                        followingTasksAction: pendingFollowingAction,
                        notifyAttendees: true,
                        sendInvitationsFrom: effectiveSenderId ?? undefined,
                      })
                    }
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: colors.statusErr,
                        borderColor: colors.statusErr,
                        borderRadius: radii.sm,
                        opacity: busyAction === 'delete' || localDeleteSendBlocked ? 0.5 : 1,
                      },
                    ]}
                  >
                    <Text style={[typography.bodySemibold, { color: '#FFFFFF' }]}>
                      {isOffline ? 'Queue & confirm when online' : 'Delete & email guests'}
                    </Text>
                  </Pressable>
                  {!isSyncedCalendar ? (
                    <Pressable
                      testID="calendar-delete-without-email"
                      disabled={busyAction === 'delete'}
                      onPress={() =>
                        void performDelete({
                          scope: pendingDeleteScope,
                          followingTasksAction: pendingFollowingAction,
                          notifyAttendees: false,
                        })
                      }
                      style={[
                        styles.deleteActionBtn,
                        {
                          backgroundColor: colors.bgCanvas,
                          borderColor: colors.borderStrong,
                          borderRadius: radii.sm,
                        },
                      ]}
                    >
                      <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                        Delete without emailing
                      </Text>
                    </Pressable>
                  ) : null}
                  <Pressable
                    testID="calendar-delete-cancel"
                    onPress={() => setDeletePromptMode(null)}
                    style={[
                      styles.deleteActionBtn,
                      {
                        backgroundColor: 'transparent',
                        borderColor: colors.borderHairline,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textSecondary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                </View>
              </>
            ) : (
              <>
                <Text style={[typography.heading, { color: colors.textPrimary }]}>
                  Delete event?
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  “{activeDoc.summary || '(Untitled event)'}” will be moved to Calendar Trash.
                </Text>
                <View style={styles.modalActions}>
                  <Pressable
                    testID="calendar-delete-cancel"
                    onPress={() => setDeletePromptMode(null)}
                    style={[
                      styles.actionPill,
                      {
                        borderColor: colors.borderStrong,
                        backgroundColor: colors.bgCanvas,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      Cancel
                    </Text>
                  </Pressable>
                  <Pressable
                    testID="calendar-delete-confirm"
                    disabled={busyAction === 'delete'}
                    onPress={() => void performDelete({ scope: pendingDeleteScope })}
                    style={[
                      styles.actionPill,
                      {
                        borderColor: colors.statusErr,
                        backgroundColor: colors.statusErr,
                        borderRadius: radii.sm,
                      },
                    ]}
                  >
                    <Text style={[typography.bodySemibold, { color: '#FFFFFF' }]}>Delete</Text>
                  </Pressable>
                </View>
              </>
            )}
          </View>
        </View>
      </Modal>

      {queryClient ? (
        <AddToTasksSheet
          visible={addToTasksOpen}
          target={eventFollowTarget}
          dateTimePrefs={dateTimePrefs}
          apiClient={apiClient}
          cacheStore={mobileRuntime?.storage?.cache ?? null}
          queueEngine={queueEngine}
          stagingStore={wave2StagingStore}
          isOffline={isOffline}
          onClose={() => {
            setAddToTasksOpen(false);
            if (activeDoc?.id) {
              void queryClient.invalidateQueries({
                queryKey: CALENDAR_QUERY_KEYS.eventDetail(activeDoc.id, resolvedRecurrenceId),
              });
            }
          }}
        />
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  emptyState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    padding: 24,
  },
  header: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  colorDot: {
    width: 10,
    height: 10,
    borderRadius: 5,
    flexShrink: 0,
  },
  colorDotSmall: {
    width: 10,
    height: 10,
    borderRadius: 5,
    marginTop: 4,
    marginHorizontal: 2,
    flexShrink: 0,
  },
  title: {
    flex: 1,
    minWidth: 0,
  },
  headerActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  iconButton: {
    minWidth: 34,
    minHeight: 34,
    alignItems: 'center',
    justifyContent: 'center',
  },
  scrollBody: {
    flexGrow: 1,
  },
  partialNotice: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
  sectionBox: {
    gap: 10,
  },
  sectionHeaderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  sectionHeading: {
    fontWeight: '600',
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
  },
  metaIcon: {
    marginTop: 2,
    flexShrink: 0,
  },
  metaContent: {
    flex: 1,
    minWidth: 0,
    gap: 3,
  },
  zoneBadge: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
    marginTop: 4,
  },
  conferenceButton: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  locationWrap: {
    flex: 1,
    minWidth: 0,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
  },
  attendeeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
  },
  attendeeInfo: {
    flex: 1,
    minWidth: 0,
  },
  statusPill: {
    paddingHorizontal: 8,
    paddingVertical: 3,
    borderWidth: 1,
  },
  pinnedFooter: {
    borderTopWidth: StyleSheet.hairlineWidth,
    gap: 8,
  },
  rsvpRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  rsvpButton: {
    flex: 1,
    minHeight: 38,
    paddingHorizontal: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
  },
  scopePromptRow: {
    gap: 6,
  },
  scopeButtons: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 8,
  },
  cancelLink: {
    paddingHorizontal: 8,
    paddingVertical: 6,
  },
  counterFooterRow: {
    gap: 4,
  },
  counterButton: {
    minHeight: 38,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 6,
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 18,
    paddingVertical: 24,
  },
  modalSheet: {
    borderWidth: 1,
    maxHeight: '88%',
    overflow: 'hidden',
  },
  modalHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: StyleSheet.hairlineWidth,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  modalBody: {
    padding: 16,
    gap: 12,
  },
  switchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
  },
  pickerRow: {
    flexDirection: 'row',
    gap: 10,
  },
  pickerChip: {
    flex: 1,
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 8,
    gap: 2,
  },
  noteInput: {
    borderWidth: 1,
    minHeight: 72,
    padding: 10,
    textAlignVertical: 'top',
  },
  modalActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 10,
  },
  actionPill: {
    minHeight: 38,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteVerticalActions: {
    gap: 8,
  },
  deleteActionBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 14,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  senderList: {
    gap: 6,
  },
  senderOption: {
    borderWidth: 1,
    paddingHorizontal: 10,
    paddingVertical: 8,
  },
});

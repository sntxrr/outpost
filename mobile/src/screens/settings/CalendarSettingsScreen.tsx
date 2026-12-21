import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import * as WebBrowser from 'expo-web-browser';
import { Check, ChevronDown, CircleAlert, ExternalLink, MapPin, X } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Linking,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  fetchCalendars,
  filterWritableCalendars,
  formatWallDate,
  getDeviceTimeZone,
  normalizeTimeZone,
  safeSwatchColor,
  TimeZonePicker,
  type CalendarDateFormat,
  type CalendarResource,
  type CalendarTimeFormat,
  type CalendarWeekStart,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, type AuthSessionProvider } from '@/core';
import { useExternalLookupsState } from '@/settings/external-lookups';
import {
  MODAL_SUPPORTED_ORIENTATIONS,
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { chromeMetrics as designChromeMetrics, useTheme } from '@/theme';

import {
  buildWebCalendarImportSettingsUrl,
  buildWebCalendarSyncSettingsUrl,
  CALENDAR_DATE_FORMAT_OPTIONS,
  CALENDAR_TIME_FORMAT_OPTIONS,
  CALENDAR_WEEK_START_OPTIONS,
  DEFAULT_SYNCED_CALENDAR_PREFERENCES,
  fetchCalendarSettingsPreferences,
  patchCalendarPreferences,
  type CalendarPreferencePatch,
  type SyncedCalendarPreferences,
} from './calendar-tasks-settings-service';

export interface CalendarSettingsScreenProps {
  readonly apiClient?: OutpostApiClient | null;
  readonly authSession?: AuthSessionProvider;
  /** Optional preloaded calendars list (skips fetching when provided). */
  readonly calendars?: readonly CalendarResource[];
  /** Optional device timezone override (defaults to `getDeviceTimeZone()`). */
  readonly deviceTimezone?: string;
  readonly openWebBrowser?: (url: string) => Promise<void>;
}

const SAMPLE_CIVIL_DATE = '2026-12-09';

type DefaultCalendarPickerOption =
  | { readonly kind: 'automatic'; readonly id: '' }
  | { readonly kind: 'calendar'; readonly id: string; readonly calendar: CalendarResource };

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

async function defaultOpenWebBrowser(url: string): Promise<void> {
  try {
    await WebBrowser.openBrowserAsync(url);
  } catch {
    await Linking.openURL(url);
  }
}

function dateFormatExample(format: CalendarDateFormat): string {
  const shortLabel = formatWallDate(SAMPLE_CIVIL_DATE, { dateFormat: format }, 'short');
  const numericLabel = formatWallDate(SAMPLE_CIVIL_DATE, { dateFormat: format }, 'numeric');
  return format === 'ymd' ? numericLabel : `${shortLabel} · ${numericLabel}`;
}

/**
 * User Settings -> Calendar screen (#1109):
 * - Time zone (reusing Wave 1 `TimeZonePicker`, plus reset to device auto-detect)
 * - Week start, time format, and date format
 * - Default calendar (all writable local & synced calendars via `filterWritableCalendars` + explicit Automatic)
 * - Birthdays and `Tasks calendar` switches
 * - Explicit links to web Settings for `Sync Connection`s and `.ics` imports
 * - Synced via `/api/v1/me/preferences` with `If-Match` / `412` conflict handling
 */
export function CalendarSettingsScreen({
  apiClient: explicitApiClient,
  authSession: explicitAuthSession,
  calendars: providedCalendars,
  deviceTimezone,
  openWebBrowser = defaultOpenWebBrowser,
}: CalendarSettingsScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const queryClient = useOptionalQueryClient();
  const insets = useSafeAreaInsets();
  const { theme } = useTheme();
  const { colors, chromeMetrics, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
  const externalLookups = useExternalLookupsState({ apiClient });
  const authSession = explicitAuthSession ?? coreRuntime?.authSession;
  const sessionState = authSession?.state;

  const instanceUrl =
    sessionState?.status === 'signed_in' || sessionState?.status === 'app_too_old'
      ? sessionState.instanceUrl
      : null;

  const resolvedDeviceZone = useMemo(
    () => normalizeTimeZone(deviceTimezone, getDeviceTimeZone()),
    [deviceTimezone],
  );

  const [syncedPrefs, setSyncedPrefs] = useState<SyncedCalendarPreferences>(
    DEFAULT_SYNCED_CALENDAR_PREFERENCES,
  );
  const [prefsFetchState, setPrefsFetchState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly errorMessage: string | null;
    readonly forClient: OutpostApiClient | null;
    readonly forToken: number;
  }>({
    status: 'loading',
    errorMessage: null,
    forClient: null,
    forToken: 0,
  });
  const [prefsReloadToken, setPrefsReloadToken] = useState(0);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [defaultCalendarModalOpen, setDefaultCalendarModalOpen] = useState(false);

  const [calendarFetchState, setCalendarFetchState] = useState<{
    readonly status: 'loading' | 'ready' | 'error';
    readonly items: readonly CalendarResource[];
    readonly forClient: OutpostApiClient | null;
    readonly forToken: number;
  }>({
    status: 'loading',
    items: [],
    forClient: null,
    forToken: 0,
  });
  const [calendarReloadToken, setCalendarReloadToken] = useState(0);

  const prefsLoadState: 'idle' | 'loading' | 'ready' | 'error' = !apiClient
    ? 'idle'
    : prefsFetchState.forClient === apiClient && prefsFetchState.forToken === prefsReloadToken
      ? prefsFetchState.status
      : 'loading';

  const loadErrorMessage =
    prefsLoadState === 'error' ? prefsFetchState.errorMessage : null;

  const mountedRef = useRef(true);
  const prefsReadyRef = useRef(false);
  const etagRef = useRef<string | null>(null);
  const syncedPrefsRef = useRef<SyncedCalendarPreferences>(DEFAULT_SYNCED_CALENDAR_PREFERENCES);
  const confirmedPrefsRef = useRef<SyncedCalendarPreferences>(DEFAULT_SYNCED_CALENDAR_PREFERENCES);
  const mutationSeqRef = useRef(0);
  const conflictEpochRef = useRef(0);
  const mutationChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!apiClient) {
      prefsReadyRef.current = false;
      etagRef.current = null;
      return;
    }

    const controller = new AbortController();
    const token = prefsReloadToken;
    const startSeq = mutationSeqRef.current;
    prefsReadyRef.current = false;

    void fetchCalendarSettingsPreferences(apiClient, {
      signal: controller.signal,
      queryClient: queryClient ?? undefined,
    }).then((prefsRes) => {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (prefsRes.status === 'ok') {
        if (mutationSeqRef.current === startSeq) {
          etagRef.current = prefsRes.etag;
          syncedPrefsRef.current = prefsRes.calendar;
          confirmedPrefsRef.current = prefsRes.calendar;
          setSyncedPrefs(prefsRes.calendar);
        }
        prefsReadyRef.current = true;
        setSyncNotice(null);
        setPrefsFetchState({
          status: 'ready',
          errorMessage: null,
          forClient: apiClient,
          forToken: token,
        });
      } else {
        prefsReadyRef.current = false;
        etagRef.current = null;
        setPrefsFetchState({
          status: 'error',
          errorMessage: prefsRes.message,
          forClient: apiClient,
          forToken: token,
        });
      }
    });

    return () => {
      controller.abort();
    };
  }, [apiClient, queryClient, prefsReloadToken]);

  useEffect(() => {
    if (providedCalendars || !apiClient) {
      return;
    }

    const controller = new AbortController();
    const token = calendarReloadToken;

    void fetchCalendars(apiClient, { signal: controller.signal })
      .then((items) => {
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }
        setCalendarFetchState({
          status: 'ready',
          items,
          forClient: apiClient,
          forToken: token,
        });
      })
      .catch(() => {
        if (!mountedRef.current || controller.signal.aborted) {
          return;
        }
        setCalendarFetchState({
          status: 'error',
          items: [],
          forClient: apiClient,
          forToken: token,
        });
      });

    return () => {
      controller.abort();
    };
  }, [apiClient, providedCalendars, calendarReloadToken]);

  const calendarsLoadState: 'loading' | 'ready' | 'error' =
    providedCalendars || !apiClient
      ? 'ready'
      : calendarFetchState.forClient === apiClient &&
          calendarFetchState.forToken === calendarReloadToken
        ? calendarFetchState.status
        : 'loading';

  const rawCalendars = providedCalendars ?? calendarFetchState.items;
  const writableCalendars = useMemo(
    () => filterWritableCalendars(rawCalendars),
    [rawCalendars],
  );

  // Matches web/server `getDefaultCalendarID`: first visible writable calendar,
  // falling back to the first writable calendar of any kind (local or synced).
  const fallbackCalendar = useMemo(
    () => writableCalendars.find((cal) => !cal.hidden) ?? writableCalendars[0] ?? null,
    [writableCalendars],
  );

  const selectedDefaultCalendar = useMemo(() => {
    if (!syncedPrefs.defaultCalendarId) {
      return null;
    }
    return writableCalendars.find((cal) => cal.id === syncedPrefs.defaultCalendarId) ?? null;
  }, [syncedPrefs.defaultCalendarId, writableCalendars]);

  const defaultCalendarOptions = useMemo<readonly DefaultCalendarPickerOption[]>(() => {
    return [
      { kind: 'automatic', id: '' },
      ...writableCalendars.map((calendar) => ({
        kind: 'calendar' as const,
        id: calendar.id,
        calendar,
      })),
    ];
  }, [writableCalendars]);

  const enqueuePatch = useCallback(
    (
      optimisticUpdate: (prev: SyncedCalendarPreferences) => SyncedCalendarPreferences,
      patch: CalendarPreferencePatch,
    ) => {
      if (!apiClient || !prefsReadyRef.current) {
        return;
      }
      const thisMutationSeq = ++mutationSeqRef.current;
      const batchEpoch = conflictEpochRef.current;
      const previous = syncedPrefsRef.current;
      const nextOptimistic = optimisticUpdate(previous);
      syncedPrefsRef.current = nextOptimistic;
      setSyncedPrefs(nextOptimistic);
      setSyncNotice(null);

      mutationChainRef.current = mutationChainRef.current.then(async () => {
        if (!mountedRef.current || batchEpoch !== conflictEpochRef.current) {
          return;
        }
        const result = await patchCalendarPreferences(apiClient, {
          patch,
          ifMatch: etagRef.current,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current || batchEpoch !== conflictEpochRef.current) {
          return;
        }
        if (result.status === 'ok') {
          etagRef.current = result.etag;
          confirmedPrefsRef.current = result.calendar;
          if (mutationSeqRef.current === thisMutationSeq) {
            syncedPrefsRef.current = result.calendar;
            setSyncedPrefs(result.calendar);
          } else {
            syncedPrefsRef.current = {
              ...syncedPrefsRef.current,
              etag: result.etag,
            };
          }
          setSyncNotice(null);
          return;
        }
        if (result.status === 'conflict') {
          // Advance the conflict epoch so any earlier queued edits based on the
          // stale pre-conflict view are aborted instead of overwriting or hiding
          // this conflict notice.
          conflictEpochRef.current += 1;
          etagRef.current = result.etag;
          if (result.latest) {
            syncedPrefsRef.current = result.latest;
            confirmedPrefsRef.current = result.latest;
            setSyncedPrefs(result.latest);
          }
          setSyncNotice(result.message);
          return;
        }
        if (mutationSeqRef.current === thisMutationSeq) {
          syncedPrefsRef.current = confirmedPrefsRef.current;
          setSyncedPrefs(confirmedPrefsRef.current);
        }
        setSyncNotice(result.message);
      });
    },
    [apiClient, queryClient],
  );

  const handleSelectTimezone = useCallback(
    (zone: string) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, timezone: zone }),
        { timezone: zone },
      );
    },
    [enqueuePatch],
  );

  const handleResetTimezone = useCallback(() => {
    void Haptics.selectionAsync().catch(() => undefined);
    enqueuePatch(
      (prev) => ({ ...prev, timezone: '' }),
      { timezone: '' },
    );
  }, [enqueuePatch]);

  const handleSelectWeekStart = useCallback(
    (weekStart: CalendarWeekStart) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, weekStart }),
        { weekStart },
      );
    },
    [enqueuePatch],
  );

  const handleSelectTimeFormat = useCallback(
    (timeFormat: CalendarTimeFormat) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, timeFormat }),
        { timeFormat },
      );
    },
    [enqueuePatch],
  );

  const handleSelectDateFormat = useCallback(
    (dateFormat: CalendarDateFormat) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, dateFormat }),
        { dateFormat },
      );
    },
    [enqueuePatch],
  );

  const handleSelectDefaultCalendar = useCallback(
    (calendarId: string) => {
      void Haptics.selectionAsync().catch(() => undefined);
      setDefaultCalendarModalOpen(false);
      enqueuePatch(
        (prev) => ({ ...prev, defaultCalendarId: calendarId }),
        { defaultCalendarId: calendarId },
      );
    },
    [enqueuePatch],
  );

  const handleResetDefaultCalendar = useCallback(() => {
    void Haptics.selectionAsync().catch(() => undefined);
    enqueuePatch(
      (prev) => ({ ...prev, defaultCalendarId: '' }),
      { defaultCalendarId: '' },
    );
  }, [enqueuePatch]);

  const handleToggleBirthdays = useCallback(
    (enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, birthdaysEnabled: enabled }),
        { birthdaysEnabled: enabled },
      );
    },
    [enqueuePatch],
  );

  const handleToggleTasksCalendar = useCallback(
    (enabled: boolean) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, tasksEnabled: enabled }),
        { tasksEnabled: enabled },
      );
    },
    [enqueuePatch],
  );

  const webSyncUrl = buildWebCalendarSyncSettingsUrl(instanceUrl);
  const webImportUrl = buildWebCalendarImportSettingsUrl(instanceUrl);

  const handleOpenWebUrl = useCallback(
    async (url: string | null) => {
      if (!url) {
        return;
      }
      setSyncNotice(null);
      try {
        await openWebBrowser(url);
      } catch {
        setSyncNotice('Could not open the system browser.');
      }
    },
    [openWebBrowser],
  );

  const syncedDisabled = !apiClient || prefsLoadState !== 'ready';
  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  const defaultCalendarTriggerLabel = selectedDefaultCalendar
    ? selectedDefaultCalendar.name
    : fallbackCalendar
      ? `Automatic (${fallbackCalendar.name})`
      : 'Automatic';

  return (
    <WorkSurface testID="calendar-settings-screen">
      <ScrollView
        testID="calendar-settings-scroll"
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {loadErrorMessage ? (
          <View
            testID="calendar-settings-load-error"
            accessibilityRole="alert"
            style={[
              styles.noticeBanner,
              styles.loadErrorRow,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.statusErr,
              },
            ]}
          >
            <CircleAlert size={16} color={colors.statusErr} />
            <Text style={[typography.caption, styles.metaCopy, { color: colors.statusErr }]}>
              {loadErrorMessage}
            </Text>
            <Pressable
              testID="calendar-settings-load-retry"
              onPress={() => setPrefsReloadToken((n) => n + 1)}
              accessibilityRole="button"
              accessibilityLabel="Retry loading Calendar preferences"
              style={styles.inlineLinkButton}
            >
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Try again
              </Text>
            </Pressable>
          </View>
        ) : null}

        {syncNotice ? (
          <View
            testID="calendar-settings-sync-notice"
            accessibilityRole="alert"
            style={[
              styles.noticeBanner,
              {
                paddingHorizontal: horizontalPadding,
                paddingVertical: spacing.sm,
                backgroundColor: colors.bgSubtle,
                borderBottomColor: colors.borderHairline,
              },
            ]}
          >
            <Text style={[typography.caption, { color: colors.statusWarn }]}>{syncNotice}</Text>
          </View>
        ) : null}

        {/* 1. Time zone */}
        <SurfaceSection
          title="Time zone"
          description="Used across Calendar, Mail, Tasks, and reminders. Leave automatic to follow this device."
        >
          <SurfaceCard isLast>
            <TimeZonePicker
              testID="calendar-settings-timezone-picker"
              label="Time zone"
              value={syncedPrefs.timezone || undefined}
              deviceTimezone={resolvedDeviceZone}
              disabled={syncedDisabled}
              onChange={handleSelectTimezone}
            />
            <View style={[styles.metaRow, { marginTop: spacing.sm }]}>
              <Text
                testID="calendar-settings-timezone-status"
                style={[typography.caption, styles.metaCopy, { color: colors.textSecondary }]}
              >
                {syncedPrefs.timezone
                  ? `Active time zone: ${syncedPrefs.timezone}`
                  : `Following device time zone (${resolvedDeviceZone})`}
              </Text>
              {syncedPrefs.timezone ? (
                <Pressable
                  testID="calendar-settings-timezone-reset"
                  disabled={syncedDisabled}
                  onPress={handleResetTimezone}
                  accessibilityRole="button"
                  accessibilityLabel="Use device time zone"
                  style={styles.inlineLinkButton}
                >
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: colors.accentText,
                        fontWeight: '600',
                        opacity: syncedDisabled ? 0.5 : 1,
                      },
                    ]}
                  >
                    Use device time zone
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </SurfaceCard>
        </SurfaceSection>

        {/* 2. Week start & time format */}
        <SurfaceSection title="Week & time">
          <SurfaceCard>
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Week starts on
            </Text>
            <View
              testID="calendar-settings-week-start-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Week starts on"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {CALENDAR_WEEK_START_OPTIONS.map((option) => {
                const selected = syncedPrefs.weekStart === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`calendar-settings-week-start-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectWeekStart(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Week starts on ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: syncedDisabled ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.bodyMedium,
                        { color: selected ? colors.textPrimary : colors.textSecondary },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SurfaceCard>

          <SurfaceCard isLast>
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Time format
            </Text>
            <View
              testID="calendar-settings-time-format-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Time format"
              style={[
                styles.segmentedTrack,
                {
                  borderRadius: radii.md,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgHover,
                  padding: 3,
                },
              ]}
            >
              {CALENDAR_TIME_FORMAT_OPTIONS.map((option) => {
                const selected = syncedPrefs.timeFormat === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`calendar-settings-time-format-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectTimeFormat(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Time format: ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.segmentedItem,
                      {
                        borderRadius: radii.sm,
                        backgroundColor: selected
                          ? colors.bgElevated
                          : pressed
                            ? colors.bgSubtle
                            : 'transparent',
                        opacity: syncedDisabled ? 0.6 : 1,
                      },
                      selected ? shadowTokenToStyle(shadows.shadowSheet) : null,
                    ]}
                  >
                    <Text
                      numberOfLines={1}
                      style={[
                        typography.caption,
                        {
                          color: selected ? colors.textPrimary : colors.textSecondary,
                          fontWeight: selected ? '600' : '500',
                        },
                      ]}
                    >
                      {option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SurfaceCard>
        </SurfaceSection>

        {/* 3. Date format */}
        <SurfaceSection title="Date format">
          {CALENDAR_DATE_FORMAT_OPTIONS.map((option, idx) => {
            const selected = syncedPrefs.dateFormat === option.value;
            return (
              <SurfaceRow
                key={option.value}
                testID={`calendar-settings-date-format-${option.value}`}
                selected={selected}
                disabled={syncedDisabled}
                isLast={idx === CALENDAR_DATE_FORMAT_OPTIONS.length - 1}
                accessibilityRole="radio"
                accessibilityLabel={`Date format: ${option.label}`}
                accessibilityState={{ selected }}
                onPress={() => handleSelectDateFormat(option.value)}
              >
                <View style={styles.row}>
                  <View style={styles.copy}>
                    <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                      {option.label}
                    </Text>
                    <Text style={[typography.caption, { color: colors.textSecondary }]}>
                      {dateFormatExample(option.value)}
                    </Text>
                  </View>
                  {selected ? (
                    <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                  ) : null}
                </View>
              </SurfaceRow>
            );
          })}
        </SurfaceSection>

        {/* 4. Default calendar */}
        <SurfaceSection
          title="Default calendar"
          description="Used for new events and email invitations."
        >
          <SurfaceCard isLast>
            <Text style={[typography.caption, styles.fieldLabel, { color: colors.textSecondary }]}>
              Default calendar
            </Text>

            {calendarsLoadState === 'loading' ? (
              <View
                testID="calendar-settings-default-calendar-loading"
                style={[
                  styles.statusRow,
                  {
                    backgroundColor: colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[typography.body, { color: colors.textMuted }]}>
                  Loading calendars…
                </Text>
              </View>
            ) : calendarsLoadState === 'error' ? (
              <View
                testID="calendar-settings-default-calendar-error"
                accessibilityRole="alert"
                style={[
                  styles.statusRow,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.statusErr,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <CircleAlert size={16} color={colors.statusErr} />
                <Text style={[typography.body, styles.metaCopy, { color: colors.textPrimary }]}>
                  Could not load calendars.
                </Text>
                <Pressable
                  testID="calendar-settings-default-calendar-retry"
                  onPress={() => setCalendarReloadToken((n) => n + 1)}
                  accessibilityRole="button"
                  accessibilityLabel="Retry loading calendars"
                  style={styles.inlineLinkButton}
                >
                  <Text style={[typography.bodySemibold, { color: colors.accentText }]}>
                    Try again
                  </Text>
                </Pressable>
              </View>
            ) : writableCalendars.length === 0 ? (
              <View
                testID="calendar-settings-default-calendar-empty"
                accessibilityRole="alert"
                style={[
                  styles.statusRow,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: radii.sm,
                  },
                ]}
              >
                <CircleAlert size={16} color={colors.textMuted} />
                <Text style={[typography.body, styles.metaCopy, { color: colors.textSecondary }]}>
                  No writable calendar is available.
                </Text>
              </View>
            ) : (
              <Pressable
                testID="calendar-settings-default-calendar-picker-trigger"
                disabled={syncedDisabled}
                accessibilityRole="button"
                accessibilityLabel={`Default calendar: ${defaultCalendarTriggerLabel}`}
                accessibilityState={{ disabled: syncedDisabled, expanded: defaultCalendarModalOpen }}
                onPress={() => setDefaultCalendarModalOpen(true)}
                style={({ pressed }) => [
                  styles.pickerTrigger,
                  {
                    backgroundColor: pressed ? colors.bgHover : colors.bgCanvas,
                    borderColor: colors.borderStrong,
                    borderRadius: radii.sm,
                    opacity: syncedDisabled ? 0.55 : 1,
                  },
                ]}
              >
                <View style={styles.pickerTriggerLeft}>
                  {selectedDefaultCalendar ? (
                    <View
                      style={[
                        styles.swatch,
                        { backgroundColor: safeSwatchColor(selectedDefaultCalendar.color) },
                      ]}
                    />
                  ) : fallbackCalendar ? (
                    <View
                      style={[
                        styles.swatch,
                        { backgroundColor: safeSwatchColor(fallbackCalendar.color) },
                      ]}
                    />
                  ) : null}
                  <Text
                    testID="calendar-settings-default-calendar-value"
                    numberOfLines={1}
                    style={[typography.bodyMedium, styles.metaCopy, { color: colors.textPrimary }]}
                  >
                    {defaultCalendarTriggerLabel}
                  </Text>
                </View>
                <ChevronDown size={16} color={colors.textSecondary} />
              </Pressable>
            )}

            <View style={[styles.metaRow, { marginTop: spacing.sm }]}>
              <Text
                testID="calendar-settings-default-calendar-status"
                style={[typography.caption, styles.metaCopy, { color: colors.textSecondary }]}
              >
                {!selectedDefaultCalendar
                  ? fallbackCalendar
                    ? `Automatic — currently ${fallbackCalendar.name}. Email invites save here when it is a local calendar.`
                    : 'Automatic — uses your first visible writable calendar.'
                  : selectedDefaultCalendar.sync_connection_id
                    ? 'Synced calendar used for new events. Email invites use your last picked local calendar.'
                    : 'Used for new events and email invitations.'}
              </Text>
              {selectedDefaultCalendar ? (
                <Pressable
                  testID="calendar-settings-default-calendar-reset"
                  disabled={syncedDisabled}
                  onPress={handleResetDefaultCalendar}
                  accessibilityRole="button"
                  accessibilityLabel="Use automatic default calendar"
                  style={styles.inlineLinkButton}
                >
                  <Text
                    style={[
                      typography.caption,
                      {
                        color: colors.accentText,
                        fontWeight: '600',
                        opacity: syncedDisabled ? 0.5 : 1,
                      },
                    ]}
                  >
                    Use automatic
                  </Text>
                </Pressable>
              ) : null}
            </View>
          </SurfaceCard>
        </SurfaceSection>

        {/* 5. Built-in calendars */}
        <SurfaceSection title="Built-in calendars">
          <SurfaceRow
            testID="calendar-settings-birthdays-row"
            disabled={syncedDisabled}
            onPress={() => handleToggleBirthdays(!syncedPrefs.birthdaysEnabled)}
            accessibilityLabel="Show Birthdays calendar"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Show Birthdays calendar
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Display birthdays from your Contacts as a read-only calendar.
                </Text>
              </View>
              <Switch
                testID="calendar-settings-birthdays-switch"
                value={syncedPrefs.birthdaysEnabled}
                disabled={syncedDisabled}
                onValueChange={handleToggleBirthdays}
                accessibilityLabel="Show Birthdays calendar"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>

          <SurfaceRow
            testID="calendar-settings-tasks-row"
            disabled={syncedDisabled}
            isLast
            onPress={() => handleToggleTasksCalendar(!syncedPrefs.tasksEnabled)}
            accessibilityLabel="Show Tasks calendar"
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Show Tasks calendar
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Display due tasks and subtasks from Tasks as a read-only calendar.
                </Text>
              </View>
              <Switch
                testID="calendar-settings-tasks-switch"
                value={syncedPrefs.tasksEnabled}
                disabled={syncedDisabled}
                onValueChange={handleToggleTasksCalendar}
                accessibilityLabel="Show Tasks calendar"
                trackColor={{
                  false: colors.borderHairline,
                  true: colors.accent,
                }}
                thumbColor={colors.bgElevated}
              />
            </View>
          </SurfaceRow>
        </SurfaceSection>

        {/* 6. Event locations -> Maps privacy preference note (#1148) */}
        <SurfaceSection title="Event locations">
          <SurfaceCard isLast>
            <View style={styles.row}>
              <View style={styles.pickerTriggerLeft}>
                <MapPin size={16} color={colors.textSecondary} strokeWidth={1.9} />
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Open locations in Maps
                </Text>
              </View>
              <Text
                testID="calendar-settings-maps-status"
                style={[
                  typography.caption,
                  {
                    color: externalLookups.enabled ? colors.accentText : colors.textMuted,
                    fontWeight: '600',
                  },
                ]}
              >
                {externalLookups.enabled
                  ? 'On'
                  : externalLookups.reason === 'admin_disabled'
                    ? 'Disabled by Admin'
                    : 'Off'}
              </Text>
            </View>
            <Text
              testID="calendar-settings-maps-note"
              style={[
                typography.caption,
                { color: colors.textSecondary, marginTop: spacing.xs },
              ]}
            >
              {externalLookups.enabled
                ? 'Tapping an event address or venue opens Maps (or a maps app chooser when more than one is installed). Controlled by Allow optional external lookups in Security settings.'
                : externalLookups.reason === 'admin_disabled'
                  ? 'Disabled by your Admin. Event addresses and venues stay plain text. Controlled by Allow optional external lookups.'
                  : externalLookups.reason === 'user_opted_out'
                    ? 'Off because Allow optional external lookups is turned off in Security settings. Event addresses and venues stay plain text.'
                    : 'Off while server settings are unavailable. Event addresses and venues stay plain text. Controlled by Allow optional external lookups in Security settings.'}
            </Text>
          </SurfaceCard>
        </SurfaceSection>

        {/* 7. Web handoff for Sync Connections & .ics imports */}
        <SurfaceSection
          title="Sync Connections & import"
          description="Manage Sync Connections, calendar subscriptions, CalDAV, and .ics file imports on the web."
          grouped
        >
          <SurfaceCard isLast>
            <View style={{ gap: spacing.sm }}>
              <Pressable
                testID="calendar-settings-open-web-sync"
                onPress={() => void handleOpenWebUrl(webSyncUrl)}
                disabled={!webSyncUrl}
                accessibilityRole="button"
                accessibilityLabel="Manage Sync Connections on the web"
                style={({ pressed }) => [
                  styles.webButton,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: webSyncUrl ? 1 : 0.5,
                  },
                ]}
              >
                <ExternalLink size={15} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodyMedium,
                    styles.webButtonText,
                    { color: colors.accentText },
                  ]}
                >
                  Manage Sync Connections on the web
                </Text>
              </Pressable>

              <Pressable
                testID="calendar-settings-open-web-import"
                onPress={() => void handleOpenWebUrl(webImportUrl)}
                disabled={!webImportUrl}
                accessibilityRole="button"
                accessibilityLabel="Import .ics events on the web"
                style={({ pressed }) => [
                  styles.webButton,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderStrong,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: webImportUrl ? 1 : 0.5,
                  },
                ]}
              >
                <ExternalLink size={15} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodyMedium,
                    styles.webButtonText,
                    { color: colors.accentText },
                  ]}
                >
                  Import .ics events on the web
                </Text>
              </Pressable>
            </View>
          </SurfaceCard>
        </SurfaceSection>
      </ScrollView>

      <Modal
        visible={defaultCalendarModalOpen}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setDefaultCalendarModalOpen(false)}
      >
        <View style={styles.modalBackdrop}>
          <Pressable
            testID="calendar-settings-default-calendar-picker-backdrop"
            accessibilityRole="button"
            accessibilityLabel="Close default calendar picker"
            onPress={() => setDefaultCalendarModalOpen(false)}
            style={[StyleSheet.absoluteFill, { backgroundColor: colors.overlayScrim }]}
          />

          <View
            testID="calendar-settings-default-calendar-picker-sheet"
            style={[
              styles.modalSheet,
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
                styles.modalHeader,
                { borderBottomColor: colors.borderHairline },
              ]}
            >
              <Text style={[typography.heading, { color: colors.textPrimary }]}>
                Choose default calendar
              </Text>
              <Pressable
                testID="calendar-settings-default-calendar-picker-close"
                accessibilityRole="button"
                accessibilityLabel="Close"
                onPress={() => setDefaultCalendarModalOpen(false)}
                style={styles.closeButton}
              >
                <X size={18} color={colors.textSecondary} />
              </Pressable>
            </View>

            <FlatList
              data={defaultCalendarOptions}
              keyExtractor={(item) => (item.kind === 'automatic' ? '__auto__' : item.id)}
              bounces={false}
              removeClippedSubviews={false}
              renderItem={({ item, index }) => {
                const isLast = index === defaultCalendarOptions.length - 1;
                if (item.kind === 'automatic') {
                  const isSelected = !selectedDefaultCalendar;
                  return (
                    <Pressable
                      testID="calendar-settings-default-calendar-picker-option-auto"
                      accessibilityRole="radio"
                      accessibilityLabel="Automatic"
                      accessibilityState={{ selected: isSelected }}
                      onPress={() => handleSelectDefaultCalendar('')}
                      style={({ pressed }) => [
                        styles.modalOptionRow,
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
                      <View style={styles.copy}>
                        <Text
                          numberOfLines={1}
                          style={[
                            isSelected ? typography.bodySemibold : typography.body,
                            { color: isSelected ? colors.accentText : colors.textPrimary },
                          ]}
                        >
                          Automatic
                        </Text>
                        {fallbackCalendar ? (
                          <Text
                            numberOfLines={1}
                            style={[typography.caption, { color: colors.textMuted }]}
                          >
                            {`Uses ${fallbackCalendar.name}`}
                          </Text>
                        ) : null}
                      </View>
                      {isSelected ? (
                        <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                      ) : null}
                    </Pressable>
                  );
                }

                const isSelected = item.id === selectedDefaultCalendar?.id;
                return (
                  <Pressable
                    testID={`calendar-settings-default-calendar-picker-option-${item.id}`}
                    accessibilityRole="radio"
                    accessibilityLabel={item.calendar.name}
                    accessibilityState={{ selected: isSelected }}
                    onPress={() => handleSelectDefaultCalendar(item.id)}
                    style={({ pressed }) => [
                      styles.modalOptionRow,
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
                        styles.swatch,
                        { backgroundColor: safeSwatchColor(item.calendar.color) },
                      ]}
                    />
                    <View style={styles.copy}>
                      <Text
                        numberOfLines={1}
                        style={[
                          isSelected ? typography.bodySemibold : typography.body,
                          { color: isSelected ? colors.accentText : colors.textPrimary },
                        ]}
                      >
                        {item.calendar.name}
                      </Text>
                      {item.calendar.sync_connection_id ? (
                        <Text
                          numberOfLines={1}
                          style={[typography.caption, { color: colors.textMuted }]}
                        >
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
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  noticeBanner: {
    borderBottomWidth: 1,
    marginBottom: 8,
  },
  loadErrorRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  controlLabel: {
    fontWeight: '500',
  },
  fieldLabel: {
    marginBottom: 6,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 12,
  },
  copy: {
    flex: 1,
    minWidth: 0,
    gap: 2,
  },
  metaRow: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    flexWrap: 'wrap',
    gap: 8,
  },
  metaCopy: {
    flex: 1,
    minWidth: 0,
  },
  inlineLinkButton: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 4,
  },
  statusRow: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  pickerTrigger: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 12,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
  },
  pickerTriggerLeft: {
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
  segmentedTrack: {
    flexDirection: 'row',
    borderWidth: 1,
    gap: 3,
  },
  segmentedItem: {
    flex: 1,
    minHeight: 38,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: 6,
  },
  webButton: {
    minHeight: 44,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingVertical: 10,
  },
  webButtonText: {
    flexShrink: 1,
    textAlign: 'center',
  },
  modalBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
  },
  modalSheet: {
    borderWidth: 1,
    maxHeight: '70%',
    overflow: 'hidden',
  },
  modalHeader: {
    minHeight: 48,
    paddingHorizontal: 16,
    borderBottomWidth: 1,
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
  modalOptionRow: {
    minHeight: 50,
    paddingHorizontal: 16,
    paddingVertical: 8,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },
});

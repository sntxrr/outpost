import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import * as WebBrowser from 'expo-web-browser';
import { Check, CircleAlert, ExternalLink } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Switch,
  Text,
  View,
} from 'react-native';

import {
  fetchCalendars,
  filterWritableLocalCalendars,
  formatWallDate,
  getDeviceTimeZone,
  normalizeTimeZone,
  TimeZonePicker,
  WritableCalendarPicker,
  type CalendarDateFormat,
  type CalendarResource,
  type CalendarTimeFormat,
  type CalendarWeekStart,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime, type AuthSessionProvider } from '@/core';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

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
 * - Default calendar (reusing Wave 1 `WritableCalendarPicker`, plus reset to Automatic)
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
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);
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
  const [loadedForClient, setLoadedForClient] = useState<OutpostApiClient | null>(null);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);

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

  const loadingSynced = Boolean(apiClient) && loadedForClient !== apiClient;

  const mountedRef = useRef(true);
  const etagRef = useRef<string | null>(null);
  const syncedPrefsRef = useRef<SyncedCalendarPreferences>(DEFAULT_SYNCED_CALENDAR_PREFERENCES);
  const confirmedPrefsRef = useRef<SyncedCalendarPreferences>(DEFAULT_SYNCED_CALENDAR_PREFERENCES);
  const mutationSeqRef = useRef(0);
  const mutationChainRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (!apiClient) {
      return;
    }

    const controller = new AbortController();
    const startSeq = mutationSeqRef.current;

    void fetchCalendarSettingsPreferences(apiClient, {
      signal: controller.signal,
      queryClient: queryClient ?? undefined,
    }).then((prefsRes) => {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (prefsRes.status === 'ok' && mutationSeqRef.current === startSeq) {
        etagRef.current = prefsRes.etag;
        syncedPrefsRef.current = prefsRes.calendar;
        confirmedPrefsRef.current = prefsRes.calendar;
        setSyncedPrefs(prefsRes.calendar);
        setSyncNotice(null);
      } else if (prefsRes.status === 'error') {
        setSyncNotice(prefsRes.message);
      }

      setLoadedForClient(apiClient);
    });

    return () => {
      controller.abort();
    };
  }, [apiClient, queryClient]);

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
  const writableLocalCalendars = useMemo(
    () => filterWritableLocalCalendars(rawCalendars),
    [rawCalendars],
  );

  const fallbackLocalCalendar = writableLocalCalendars[0] ?? null;
  const savedNonLocalCalendar = useMemo(() => {
    if (!syncedPrefs.defaultCalendarId) {
      return null;
    }
    const isLocal = writableLocalCalendars.some((cal) => cal.id === syncedPrefs.defaultCalendarId);
    if (isLocal) {
      return null;
    }
    return rawCalendars.find((cal) => cal.id === syncedPrefs.defaultCalendarId) ?? null;
  }, [rawCalendars, syncedPrefs.defaultCalendarId, writableLocalCalendars]);

  // Always pass a valid writable local calendar ID to WritableCalendarPicker when
  // one exists so its initial-default effect never emits a spurious PATCH on mount.
  const effectivePickerCalendarId = useMemo(() => {
    if (
      syncedPrefs.defaultCalendarId &&
      writableLocalCalendars.some((cal) => cal.id === syncedPrefs.defaultCalendarId)
    ) {
      return syncedPrefs.defaultCalendarId;
    }
    return fallbackLocalCalendar?.id ?? null;
  }, [fallbackLocalCalendar, syncedPrefs.defaultCalendarId, writableLocalCalendars]);

  const enqueuePatch = useCallback(
    (
      optimisticUpdate: (prev: SyncedCalendarPreferences) => SyncedCalendarPreferences,
      patch: CalendarPreferencePatch,
    ) => {
      if (!apiClient) {
        return;
      }
      const thisMutationSeq = ++mutationSeqRef.current;
      const previous = syncedPrefsRef.current;
      const nextOptimistic = optimisticUpdate(previous);
      syncedPrefsRef.current = nextOptimistic;
      setSyncedPrefs(nextOptimistic);
      setSyncNotice(null);

      mutationChainRef.current = mutationChainRef.current.then(async () => {
        if (!mountedRef.current) {
          return;
        }
        const result = await patchCalendarPreferences(apiClient, {
          patch,
          ifMatch: etagRef.current,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current) {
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

  const syncedDisabled = !apiClient || loadingSynced;
  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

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
            ) : (
              <WritableCalendarPicker
                testID="calendar-settings-default-calendar-picker"
                label="Default calendar"
                calendars={rawCalendars}
                value={effectivePickerCalendarId}
                persistChoice={false}
                disabled={syncedDisabled}
                onChange={handleSelectDefaultCalendar}
              />
            )}

            <View style={[styles.metaRow, { marginTop: spacing.sm }]}>
              <Text
                testID="calendar-settings-default-calendar-status"
                style={[typography.caption, styles.metaCopy, { color: colors.textSecondary }]}
              >
                {!syncedPrefs.defaultCalendarId
                  ? fallbackLocalCalendar
                    ? `Automatic — currently ${fallbackLocalCalendar.name}`
                    : 'Automatic — uses your first writable calendar.'
                  : savedNonLocalCalendar
                    ? `Saved default: ${savedNonLocalCalendar.name} (synced calendar)`
                    : 'Saved as your explicit default calendar.'}
              </Text>
              {syncedPrefs.defaultCalendarId ? (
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

        {/* 6. Web handoff for Sync Connections & .ics imports */}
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
    </WorkSurface>
  );
}

const styles = StyleSheet.create({
  noticeBanner: {
    borderBottomWidth: 1,
    marginBottom: 8,
  },
  controlLabel: {
    fontWeight: '500',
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
    minHeight: 44,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderWidth: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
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
});

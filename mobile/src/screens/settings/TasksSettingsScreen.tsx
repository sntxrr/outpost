import type { OutpostApiClient } from '@outpost/api-client';
import { useQueryClient } from '@tanstack/react-query';
import * as Haptics from 'expo-haptics';
import { Check, ChevronDown, ChevronUp, CircleAlert, Clock } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import {
  CalendarTimePickerModal,
  combineWallDateTime,
  formatWallTime,
} from '@/calendar-primitives';
import { useOptionalCoreRuntime } from '@/core';
import {
  shadowTokenToStyle,
  SurfaceCard,
  SurfaceRow,
  SurfaceSection,
  WorkSurface,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  DEFAULT_SYNCED_TASKS_PREFERENCES,
  fetchTasksSettingsPreferences,
  getTasksTimedReminderLabel,
  patchTasksPreferences,
  TASKS_AUTO_ARCHIVE_OPTIONS,
  TASKS_DEFAULT_DATE_REMINDER_OPTIONS,
  TASKS_DEFAULT_TIMED_REMINDER_OPTIONS,
  type SyncedTasksPreferences,
  type TasksAutoArchive,
  type TasksDefaultDateReminder,
  type TasksDefaultTimedReminder,
  type TasksPreferencePatch,
} from './calendar-tasks-settings-service';

export interface TasksSettingsScreenProps {
  readonly apiClient?: OutpostApiClient | null;
}

function useOptionalQueryClient() {
  try {
    return useQueryClient();
  } catch {
    return null;
  }
}

/**
 * User Settings -> Tasks screen (#1109):
 * - Auto-archive delay (`tasks_auto_archive`)
 * - Default reminder for timed tasks (`tasks_default_timed_reminder`)
 * - Default reminder for date-only tasks (`tasks_default_date_reminder`)
 * - Time of day for date-only reminders (`tasks_date_reminder_time`)
 * - Synced via `/api/v1/me/preferences` with `If-Match` / `412` conflict handling
 */
export function TasksSettingsScreen({
  apiClient: explicitApiClient,
}: TasksSettingsScreenProps = {}) {
  const coreRuntime = useOptionalCoreRuntime();
  const queryClient = useOptionalQueryClient();
  const { theme } = useTheme();
  const { colors, radii, shadows, spacing, surfaceMetrics, typography } = theme;

  const apiClient =
    explicitApiClient !== undefined ? explicitApiClient : (coreRuntime?.apiClient ?? null);

  const [syncedPrefs, setSyncedPrefs] = useState<SyncedTasksPreferences>(
    DEFAULT_SYNCED_TASKS_PREFERENCES,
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
  const [timedPickerExpanded, setTimedPickerExpanded] = useState(false);
  const [timeModalVisible, setTimeModalVisible] = useState(false);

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
  const syncedPrefsRef = useRef<SyncedTasksPreferences>(DEFAULT_SYNCED_TASKS_PREFERENCES);
  const confirmedPrefsRef = useRef<SyncedTasksPreferences>(DEFAULT_SYNCED_TASKS_PREFERENCES);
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

    void fetchTasksSettingsPreferences(apiClient, {
      signal: controller.signal,
      queryClient: queryClient ?? undefined,
    }).then((prefsRes) => {
      if (!mountedRef.current || controller.signal.aborted) {
        return;
      }

      if (prefsRes.status === 'ok') {
        if (mutationSeqRef.current === startSeq) {
          etagRef.current = prefsRes.etag;
          syncedPrefsRef.current = prefsRes.tasks;
          confirmedPrefsRef.current = prefsRes.tasks;
          setSyncedPrefs(prefsRes.tasks);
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

  const enqueuePatch = useCallback(
    (
      optimisticUpdate: (prev: SyncedTasksPreferences) => SyncedTasksPreferences,
      patch: TasksPreferencePatch,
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
        const result = await patchTasksPreferences(apiClient, {
          patch,
          ifMatch: etagRef.current,
          queryClient: queryClient ?? undefined,
        });
        if (!mountedRef.current || batchEpoch !== conflictEpochRef.current) {
          return;
        }
        if (result.status === 'ok') {
          etagRef.current = result.etag;
          confirmedPrefsRef.current = result.tasks;
          if (mutationSeqRef.current === thisMutationSeq) {
            syncedPrefsRef.current = result.tasks;
            setSyncedPrefs(result.tasks);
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

  const handleSelectAutoArchive = useCallback(
    (autoArchive: TasksAutoArchive) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, autoArchive }),
        { autoArchive },
      );
    },
    [enqueuePatch],
  );

  const handleSelectTimedReminder = useCallback(
    (defaultTimedReminder: TasksDefaultTimedReminder) => {
      void Haptics.selectionAsync().catch(() => undefined);
      setTimedPickerExpanded(false);
      enqueuePatch(
        (prev) => ({ ...prev, defaultTimedReminder }),
        { defaultTimedReminder },
      );
    },
    [enqueuePatch],
  );

  const handleSelectDateReminder = useCallback(
    (defaultDateReminder: TasksDefaultDateReminder) => {
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, defaultDateReminder }),
        { defaultDateReminder },
      );
    },
    [enqueuePatch],
  );

  const handleSelectDateReminderTime = useCallback(
    (timeKey: string) => {
      const normalized = timeKey.trim();
      if (normalized === syncedPrefsRef.current.dateReminderTime) {
        return;
      }
      void Haptics.selectionAsync().catch(() => undefined);
      enqueuePatch(
        (prev) => ({ ...prev, dateReminderTime: normalized }),
        { dateReminderTime: normalized },
      );
    },
    [enqueuePatch],
  );

  const formattedDateReminderTime = useMemo(
    () =>
      formatWallTime(combineWallDateTime('2026-01-01', syncedPrefs.dateReminderTime), {
        timeFormat: syncedPrefs.timeFormat,
      }),
    [syncedPrefs.dateReminderTime, syncedPrefs.timeFormat],
  );

  const syncedDisabled = !apiClient || prefsLoadState !== 'ready';
  const horizontalPadding = surfaceMetrics.itemUsesCard
    ? spacing.md
    : surfaceMetrics.contentPaddingHorizontal;

  return (
    <WorkSurface testID="tasks-settings-screen">
      <ScrollView
        testID="tasks-settings-scroll"
        contentContainerStyle={{
          paddingTop: spacing.sm,
          paddingBottom: spacing.xxxl,
        }}
        showsVerticalScrollIndicator={false}
      >
        {loadErrorMessage ? (
          <View
            testID="tasks-settings-load-error"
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
              testID="tasks-settings-load-retry"
              onPress={() => setPrefsReloadToken((n) => n + 1)}
              accessibilityRole="button"
              accessibilityLabel="Retry loading Tasks preferences"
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
            testID="tasks-settings-sync-notice"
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

        {/* 1. Auto-archive */}
        <SurfaceSection
          title="Auto-archive"
          description="Finished tasks move from Done to Archive after this time. Repeating tasks are never auto-archived."
        >
          <SurfaceCard isLast>
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Auto-archive finished tasks
            </Text>
            <View
              testID="tasks-settings-auto-archive-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Auto-archive finished tasks"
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
              {TASKS_AUTO_ARCHIVE_OPTIONS.map((option) => {
                const selected = syncedPrefs.autoArchive === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`tasks-settings-auto-archive-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectAutoArchive(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Auto-archive: ${option.label}`}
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
                      {option.shortLabel ?? option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SurfaceCard>
        </SurfaceSection>

        {/* 2. Default reminders */}
        <SurfaceSection
          title="Default reminders"
          description="Sets what a new task starts with. Each task can still change its own reminder."
        >
          <SurfaceRow
            testID="tasks-settings-timed-reminder-row"
            disabled={syncedDisabled}
            onPress={() => setTimedPickerExpanded((prev) => !prev)}
            accessibilityLabel={`Tasks with a time: ${getTasksTimedReminderLabel(syncedPrefs.defaultTimedReminder)}`}
            accessibilityState={{ expanded: timedPickerExpanded }}
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Tasks with a time
                </Text>
                <Text
                  testID="tasks-settings-timed-reminder-value"
                  style={[typography.secondary, { color: colors.accentText }]}
                >
                  {getTasksTimedReminderLabel(syncedPrefs.defaultTimedReminder)}
                </Text>
              </View>
              {timedPickerExpanded ? (
                <ChevronUp size={16} color={colors.textSecondary} strokeWidth={2} />
              ) : (
                <ChevronDown size={16} color={colors.textSecondary} strokeWidth={2} />
              )}
            </View>
          </SurfaceRow>

          {timedPickerExpanded ? (
            <View
              testID="tasks-settings-timed-reminder-options"
              style={[
                styles.pickerGroup,
                {
                  backgroundColor: colors.bgSubtle,
                  borderBottomColor: colors.borderHairline,
                  marginHorizontal: surfaceMetrics.itemUsesCard ? spacing.md : 0,
                  marginBottom: surfaceMetrics.itemUsesCard ? surfaceMetrics.itemGap : 0,
                  borderRadius: surfaceMetrics.itemUsesCard ? surfaceMetrics.itemRadius : 0,
                  borderWidth: surfaceMetrics.itemUsesCard ? 1 : 0,
                  borderColor: colors.borderHairline,
                },
              ]}
            >
              {TASKS_DEFAULT_TIMED_REMINDER_OPTIONS.map((option) => {
                const selected = syncedPrefs.defaultTimedReminder === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`tasks-settings-timed-reminder-option-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectTimedReminder(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Tasks with a time: ${option.label}`}
                    accessibilityState={{ selected }}
                    style={({ pressed }) => [
                      styles.pickerOption,
                      {
                        paddingHorizontal: horizontalPadding,
                        backgroundColor: selected
                          ? colors.selectionBg
                          : pressed
                            ? colors.bgHover
                            : 'transparent',
                      },
                    ]}
                  >
                    <Text
                      style={[
                        selected ? typography.bodySemibold : typography.body,
                        { color: selected ? colors.accentText : colors.textPrimary },
                      ]}
                    >
                      {option.label}
                    </Text>
                    {selected ? (
                      <Check size={16} color={colors.accentText} strokeWidth={2.2} />
                    ) : null}
                  </Pressable>
                );
              })}
            </View>
          ) : null}

          <SurfaceCard>
            <Text
              style={[
                typography.secondary,
                styles.controlLabel,
                { color: colors.textSecondary, marginBottom: spacing.xs },
              ]}
            >
              Tasks with only a date
            </Text>
            <View
              testID="tasks-settings-date-reminder-control"
              accessibilityRole="radiogroup"
              accessibilityLabel="Tasks with only a date"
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
              {TASKS_DEFAULT_DATE_REMINDER_OPTIONS.map((option) => {
                const selected = syncedPrefs.defaultDateReminder === option.value;
                return (
                  <Pressable
                    key={option.value}
                    testID={`tasks-settings-date-reminder-${option.value}`}
                    disabled={syncedDisabled}
                    onPress={() => handleSelectDateReminder(option.value)}
                    accessibilityRole="radio"
                    accessibilityLabel={`Tasks with only a date: ${option.label}`}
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
                      {option.shortLabel ?? option.label}
                    </Text>
                  </Pressable>
                );
              })}
            </View>
          </SurfaceCard>

          <SurfaceRow
            testID="tasks-settings-date-reminder-time-row"
            disabled={syncedDisabled}
            isLast
            onPress={() => setTimeModalVisible(true)}
            accessibilityLabel={`Time of day for date-only reminders: ${formattedDateReminderTime}`}
          >
            <View style={styles.row}>
              <View style={styles.copy}>
                <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                  Time of day for date-only reminders
                </Text>
                <Text style={[typography.secondary, { color: colors.textSecondary }]}>
                  Used whenever a date-only task has a reminder.
                </Text>
              </View>
              <View style={styles.timeValueWrap}>
                <Clock size={14} color={colors.textSecondary} strokeWidth={2} />
                <Text
                  testID="tasks-settings-date-reminder-time-value"
                  style={[typography.bodyMedium, { color: colors.accentText }]}
                >
                  {formattedDateReminderTime}
                </Text>
              </View>
            </View>
          </SurfaceRow>
        </SurfaceSection>
      </ScrollView>

      <CalendarTimePickerModal
        testID="tasks-settings-date-reminder-time-modal"
        visible={timeModalVisible}
        title="Date-only reminder time"
        value={syncedPrefs.dateReminderTime}
        timeFormat={syncedPrefs.timeFormat}
        onSelect={handleSelectDateReminderTime}
        onClose={() => setTimeModalVisible(false)}
      />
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
  metaCopy: {
    flex: 1,
    minWidth: 0,
  },
  inlineLinkButton: {
    minHeight: 32,
    justifyContent: 'center',
    paddingHorizontal: 4,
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
  timeValueWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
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
  pickerGroup: {
    borderBottomWidth: 1,
    paddingVertical: 4,
    overflow: 'hidden',
  },
  pickerOption: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
  },
});

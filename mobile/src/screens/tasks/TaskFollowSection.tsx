import type { OutpostApiClient } from '@outpost/api-client';
import {
  AlertTriangle,
  Cake,
  Calendar,
  Link2Off,
  Search,
  Trash2,
  X,
} from 'lucide-react-native';
import React, { useMemo, useState } from 'react';
import {
  ActivityIndicator,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
  type ModalProps,
} from 'react-native';
import { KeyboardAvoidingView } from 'react-native-keyboard-controller';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import {
  addCivilDays,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import { useResponsiveLayout } from '@/layout';
import type { TaskFollowInputPayload } from '@/queue';
import {
  useCalendarBirthdaysQuery,
  useCalendarOccurrencesQuery,
} from '@/screens/calendar';
import { shadowTokenToStyle } from '@/surfaces';
import {
  chromeMetrics as designChromeMetrics,
  overlayScrim,
  useTheme,
} from '@/theme';

import {
  FOLLOW_DIALOG_LEAD_OPTIONS,
  eventDeletedBannerText,
  followDetachPrompt,
  formatFollowLead,
  formatFollowSummary,
  formatTaskShortDate,
  type TaskFollowResource,
  type TaskResource,
} from './types';

const MODAL_SUPPORTED_ORIENTATIONS: NonNullable<ModalProps['supportedOrientations']> = [
  'portrait',
  'portrait-upside-down',
  'landscape',
  'landscape-left',
  'landscape-right',
];

export interface FollowDetachConfirmModalProps {
  readonly visible: boolean;
  readonly follow: TaskFollowResource | null;
  readonly onCancel: () => void;
  readonly onProceed: () => void;
  readonly testID?: string;
}

/**
 * Confirmation modal shown before breaking event/birthday following (e.g. changing
 * due date, due time, recurrence, or tapping "Stop following").
 */
export function FollowDetachConfirmModal({
  visible,
  follow,
  onCancel,
  onProceed,
  testID = 'task-follow-detach-modal',
}: FollowDetachConfirmModalProps) {
  const layout = useResponsiveLayout();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  if (!follow) {
    return null;
  }

  const prompt = followDetachPrompt(follow);
  const targetWord = follow.kind === 'birthday' ? 'birthday' : 'event';
  const radius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const modalShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  return (
    <Modal
      visible={visible}
      transparent
      animationType="fade"
      supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
      onRequestClose={onCancel}
    >
      <Pressable
        testID={`${testID}-backdrop`}
        onPress={onCancel}
        style={[
          styles.confirmBackdrop,
          { backgroundColor: overlayScrim[colorMode] },
        ]}
      >
        <Pressable
          testID={testID}
          onPress={(e) => e.stopPropagation()}
          style={[
            styles.confirmCard,
            {
              backgroundColor:
                effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
              borderColor:
                effectiveSurface === 'flat'
                  ? colors.borderStrong
                  : colors.borderHairline,
              borderRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
            },
            modalShadow,
          ]}
        >
          <Text
            accessibilityRole="header"
            style={[typography.bodySemibold, { color: colors.textPrimary }]}
          >
            {prompt}
          </Text>
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            This task will use your date and won’t move if the {targetWord} changes.
            The {targetWord} itself won’t be changed.
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              testID="task-follow-detach-cancel"
              onPress={onCancel}
              accessibilityRole="button"
              accessibilityLabel="Cancel"
              style={({ pressed }) => [
                styles.confirmBtn,
                {
                  borderRadius: radius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.bodyMedium, { color: colors.textPrimary }]}>
                Cancel
              </Text>
            </Pressable>
            <Pressable
              testID="task-follow-detach-proceed"
              onPress={onProceed}
              accessibilityRole="button"
              accessibilityLabel="Stop following"
              style={({ pressed }) => [
                styles.confirmBtn,
                {
                  borderRadius: radius,
                  borderColor: colors.accent,
                  backgroundColor: pressed ? colors.accentHover : colors.accent,
                },
              ]}
            >
              <Text style={[typography.bodySemibold, { color: colors.accentFg }]}>
                Proceed
              </Text>
            </Pressable>
          </View>
        </Pressable>
      </Pressable>
    </Modal>
  );
}

export interface TaskFollowSectionProps {
  readonly task: TaskResource;
  readonly today: string;
  readonly timezone: string;
  readonly dateTimePrefs?: Partial<CalendarDateTimePreferences>;
  readonly apiClient?: OutpostApiClient | null;
  readonly isOffline?: boolean;
  readonly disabled?: boolean;
  readonly keepingDeleted?: boolean;
  readonly deletingTask?: boolean;
  readonly onChangeFollow: (follow: TaskFollowInputPayload) => void | Promise<void>;
  readonly onRequestDetachFollow: () => void;
  readonly onKeepAfterEventDeleted: () => void | Promise<void>;
  readonly onDeleteTask: () => void | Promise<void>;
  readonly showNowFooter?: React.ReactNode;
  readonly testID?: string;
}

/**
 * Event & Birthday following section (#1124):
 * - Queries Calendar events & Birthdays reusing `#1114`'s `calendar-queries.ts`.
 * - Renders `"With <Event> · 1 week before"` summary & `"Show on Board from"` lead-time
 *   options matching web `follow.ts`.
 * - Renders `"Its event was deleted"` (or `"Its birthday was deleted"`) banner with
 *   **Keep** and **Delete** actions when the followed event was deleted externally.
 */
export function TaskFollowSection({
  task,
  today,
  timezone,
  dateTimePrefs,
  apiClient = null,
  isOffline = false,
  disabled = false,
  keepingDeleted = false,
  deletingTask = false,
  onChangeFollow,
  onRequestDetachFollow,
  onKeepAfterEventDeleted,
  onDeleteTask,
  showNowFooter,
  testID = 'task-follow-section',
}: TaskFollowSectionProps) {
  const layout = useResponsiveLayout();
  const insets = useSafeAreaInsets();
  const { theme, surface } = useTheme();
  const { colors, colorMode, radii, shadows, spacing, typography } = theme;
  const effectiveSurface = layout.isPhone ? 'phone' : surface;

  const [pickerOpen, setPickerOpen] = useState(false);
  const [searchText, setSearchText] = useState('');
  const [selectedLeadDays, setSelectedLeadDays] = useState(7);

  const rangeStart = today;
  const rangeEndExclusive = useMemo(() => addCivilDays(today, 90), [today]);
  const birthdayRangeEnd = useMemo(() => addCivilDays(today, 89), [today]);

  const occurrencesQuery = useCalendarOccurrencesQuery(apiClient, {
    start: rangeStart,
    end: rangeEndExclusive,
    timezone,
    enabled: pickerOpen && !isOffline && Boolean(apiClient),
  });

  const birthdaysQuery = useCalendarBirthdaysQuery(apiClient, {
    from: rangeStart,
    to: birthdayRangeEnd,
    enabled: pickerOpen && !isOffline && Boolean(apiClient),
  });

  const filteredEvents = useMemo(() => {
    const items = occurrencesQuery.data?.items ?? [];
    const q = searchText.trim().toLowerCase();
    const seenEventIds = new Set<string>();
    const out = [];
    for (const ev of items) {
      if (seenEventIds.has(ev.id)) continue;
      const title = ev.summary?.trim() || 'Untitled event';
      if (q && !title.toLowerCase().includes(q)) continue;
      seenEventIds.add(ev.id);
      out.push(ev);
    }
    return out.slice(0, 20);
  }, [occurrencesQuery.data?.items, searchText]);

  const filteredBirthdays = useMemo(() => {
    const items = birthdaysQuery.data ?? [];
    const q = searchText.trim().toLowerCase();
    const seenContactIds = new Set<string>();
    const out = [];
    for (const b of items) {
      if (seenContactIds.has(b.contact_id)) continue;
      if (q && !b.summary.toLowerCase().includes(q)) continue;
      seenContactIds.add(b.contact_id);
      out.push(b);
    }
    return out.slice(0, 15);
  }, [birthdaysQuery.data, searchText]);

  const controlRadius = effectiveSurface === 'flat' ? radii.xs : radii.md;
  const chipRadius =
    effectiveSurface === 'flat'
      ? radii.xs
      : effectiveSurface === 'hybrid'
        ? radii.sm
        : radii.pill;
  const modalShadow =
    effectiveSurface === 'inset' || effectiveSurface === 'hybrid'
      ? shadowTokenToStyle(shadows.shadowOverlay)
      : undefined;

  const isDeletedBannerVisible = Boolean(
    task.follow_event_deleted && !task.deleted_at && !task.archived_at,
  );
  const currentDays = task.follow?.show_days_before ?? 0;
  const hasCustomLead =
    currentDays > 0 &&
    !FOLLOW_DIALOG_LEAD_OPTIONS.some((opt) => opt.days === currentDays);

  return (
    <View testID={testID} style={styles.container}>
      {/* Deleted event/birthday notice with Keep / Delete */}
      {isDeletedBannerVisible ? (
        <View
          testID="task-follow-deleted-banner"
          accessibilityRole="alert"
          style={[
            styles.deletedBanner,
            {
              backgroundColor: colors.waitingSurface,
              borderColor: colors.statusWarn,
              borderRadius: controlRadius,
            },
          ]}
        >
          <View style={styles.deletedHeader}>
            <AlertTriangle size={15} color={colors.statusWarn} strokeWidth={2} />
            <Text
              testID="task-follow-deleted-text"
              style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
            >
              {eventDeletedBannerText(task)}
            </Text>
          </View>
          <View style={styles.deletedActions}>
            <Pressable
              testID="task-follow-deleted-keep"
              disabled={disabled || keepingDeleted}
              onPress={() => void onKeepAfterEventDeleted()}
              accessibilityRole="button"
              accessibilityLabel="Keep task"
              style={({ pressed }) => [
                styles.deletedBtn,
                {
                  borderRadius: controlRadius,
                  borderColor: colors.borderStrong,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>
                Keep
              </Text>
            </Pressable>
            <Pressable
              testID="task-follow-deleted-delete"
              disabled={disabled || deletingTask}
              onPress={() => void onDeleteTask()}
              accessibilityRole="button"
              accessibilityLabel="Delete task"
              style={({ pressed }) => [
                styles.deletedBtn,
                {
                  borderRadius: controlRadius,
                  borderColor: colors.statusErr,
                  backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Delete
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Active Event / Birthday Follow details */}
      {task.follow ? (
        <View
          testID="task-follow-active-card"
          style={[
            styles.followCard,
            {
              backgroundColor: colors.bgSubtle,
              borderColor: colors.borderHairline,
              borderRadius: controlRadius,
            },
          ]}
        >
          <View style={styles.followSummaryRow}>
            {task.follow.kind === 'birthday' ? (
              <Cake size={15} color={colors.accentText} strokeWidth={2} />
            ) : (
              <Calendar size={15} color={colors.accentText} strokeWidth={2} />
            )}
            <Text
              testID="task-follow-summary"
              style={[typography.bodyMedium, { color: colors.textPrimary, flex: 1 }]}
            >
              {formatFollowSummary(task.follow)}
            </Text>
            {!disabled ? (
              <Pressable
                testID="task-follow-detach-button"
                onPress={onRequestDetachFollow}
                hitSlop={8}
                accessibilityRole="button"
                accessibilityLabel="Stop following"
                style={styles.detachIconBtn}
              >
                <Link2Off size={15} color={colors.textMuted} strokeWidth={2} />
              </Pressable>
            ) : null}
          </View>

          {task.follow.repeating ? (
            <Text
              testID="task-follow-repeat-note"
              style={[typography.caption, { color: colors.textSecondary }]}
            >
              {task.follow.kind === 'birthday'
                ? 'Repeats yearly with birthday'
                : 'Repeats with event schedule'}
            </Text>
          ) : null}

          <View style={styles.leadGroup}>
            <Text style={[typography.micro, { color: colors.textMuted }]}>
              SHOW ON BOARD FROM
            </Text>
            <View style={styles.leadPills}>
              {FOLLOW_DIALOG_LEAD_OPTIONS.map((opt) => {
                const selected = currentDays === opt.days;
                return (
                  <Pressable
                    key={opt.days}
                    testID={`task-follow-lead-${opt.days}`}
                    disabled={disabled}
                    onPress={() => {
                      if (!task.follow || selected) return;
                      void onChangeFollow(
                        task.follow.kind === 'birthday'
                          ? {
                              kind: 'birthday',
                              contact_id: task.follow.contact_id,
                              show_days_before: opt.days,
                            }
                          : {
                              kind: 'event',
                              event_id: task.follow.event_id,
                              show_days_before: opt.days,
                            },
                      );
                    }}
                    accessibilityRole="radio"
                    accessibilityState={{ selected, disabled }}
                    style={[
                      styles.leadPill,
                      {
                        borderRadius: chipRadius,
                        borderColor: selected
                          ? colors.selectionBorder
                          : colors.borderHairline,
                        backgroundColor: selected
                          ? colors.selectionBg
                          : colors.bgElevated,
                      },
                    ]}
                  >
                    <Text
                      style={[
                        typography.caption,
                        { color: selected ? colors.accentText : colors.textSecondary },
                      ]}
                    >
                      {opt.label}
                    </Text>
                  </Pressable>
                );
              })}
              {hasCustomLead ? (
                <View
                  style={[
                    styles.leadPill,
                    {
                      borderRadius: chipRadius,
                      borderColor: colors.selectionBorder,
                      backgroundColor: colors.selectionBg,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.accentText }]}>
                    {formatFollowLead(currentDays)}
                  </Text>
                </View>
              ) : null}
            </View>
          </View>

          {showNowFooter}
        </View>
      ) : !task.parent_id && !task.deleted_at && !task.archived_at ? (
        <Pressable
          testID="task-follow-picker-open"
          disabled={disabled || isOffline}
          onPress={() => {
            setSearchText('');
            setPickerOpen(true);
          }}
          accessibilityRole="button"
          accessibilityLabel="Follow Calendar event or birthday"
          accessibilityState={{ disabled: disabled || isOffline }}
          style={({ pressed }) => [
            styles.attachFollowBtn,
            {
              borderRadius: controlRadius,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
              opacity: disabled || isOffline ? 0.5 : 1,
            },
          ]}
        >
          <Calendar size={14} color={colors.accentText} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.accentText }]}>
            {isOffline
              ? 'Follow event or birthday (online only)'
              : 'Follow event or birthday'}
          </Text>
        </Pressable>
      ) : null}

      {/* Calendar Event & Birthday Follow Picker Modal */}
      <Modal
        visible={pickerOpen}
        transparent
        animationType="fade"
        supportedOrientations={MODAL_SUPPORTED_ORIENTATIONS}
        onRequestClose={() => setPickerOpen(false)}
      >
        <KeyboardAvoidingView behavior="padding" style={styles.keyboardRoot}>
          <Pressable
            testID="task-follow-picker-backdrop"
            onPress={() => setPickerOpen(false)}
            style={[
              styles.backdrop,
              layout.isPhone ? styles.backdropPhone : styles.backdropTablet,
              { backgroundColor: overlayScrim[colorMode] },
            ]}
          >
            <Pressable
              testID="task-follow-picker-modal"
              onPress={(e) => e.stopPropagation()}
              style={[
                styles.sheet,
                layout.isPhone ? styles.sheetPhone : styles.sheetTablet,
                {
                  backgroundColor:
                    effectiveSurface === 'inset' ? colors.bgElevated : colors.bgCanvas,
                  borderColor:
                    effectiveSurface === 'flat'
                      ? colors.borderStrong
                      : colors.borderHairline,
                  borderTopLeftRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                  borderTopRightRadius: effectiveSurface === 'flat' ? radii.xs : radii.sheet,
                  borderBottomLeftRadius: layout.isPhone
                    ? 0
                    : effectiveSurface === 'flat'
                      ? radii.xs
                      : radii.sheet,
                  borderBottomRightRadius: layout.isPhone
                    ? 0
                    : effectiveSurface === 'flat'
                      ? radii.xs
                      : radii.sheet,
                  paddingBottom: layout.isPhone
                    ? Math.max(spacing.md, insets.bottom)
                    : spacing.md,
                },
                modalShadow,
              ]}
            >
              <View
                style={[styles.modalHeader, { borderBottomColor: colors.borderHairline }]}
              >
                <Calendar size={16} color={colors.accentText} strokeWidth={2} />
                <Text
                  style={[
                    typography.bodySemibold,
                    { color: colors.textPrimary, flex: 1 },
                  ]}
                >
                  Follow event or birthday
                </Text>
                <Pressable
                  testID="task-follow-picker-close"
                  onPress={() => setPickerOpen(false)}
                  hitSlop={10}
                  accessibilityRole="button"
                  accessibilityLabel="Close follow picker"
                >
                  <X size={18} color={colors.textMuted} strokeWidth={2} />
                </Pressable>
              </View>

              {/* Lead-time selector */}
              <View style={styles.modalLeadBar}>
                <Text style={[typography.micro, { color: colors.textMuted }]}>
                  Show on Board:
                </Text>
                <ScrollView
                  horizontal
                  showsHorizontalScrollIndicator={false}
                  contentContainerStyle={styles.leadPills}
                >
                  {FOLLOW_DIALOG_LEAD_OPTIONS.map((opt) => {
                    const selected = selectedLeadDays === opt.days;
                    return (
                      <Pressable
                        key={opt.days}
                        testID={`task-follow-picker-lead-${opt.days}`}
                        onPress={() => setSelectedLeadDays(opt.days)}
                        style={[
                          styles.leadPill,
                          {
                            borderRadius: chipRadius,
                            borderColor: selected
                              ? colors.selectionBorder
                              : colors.borderHairline,
                            backgroundColor: selected
                              ? colors.selectionBg
                              : colors.bgSubtle,
                          },
                        ]}
                      >
                        <Text
                          style={[
                            typography.caption,
                            { color: selected ? colors.accentText : colors.textSecondary },
                          ]}
                        >
                          {opt.label}
                        </Text>
                      </Pressable>
                    );
                  })}
                </ScrollView>
              </View>

              <View
                style={[
                  styles.searchBox,
                  {
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                    borderRadius: controlRadius,
                  },
                ]}
              >
                <Search size={15} color={colors.textMuted} strokeWidth={2} />
                <TextInput
                  testID="task-follow-search-input"
                  value={searchText}
                  onChangeText={setSearchText}
                  placeholder="Filter upcoming events or birthdays…"
                  placeholderTextColor={colors.textMuted}
                  style={[typography.body, styles.searchInput, { color: colors.textPrimary }]}
                />
              </View>

              <ScrollView
                style={styles.resultsList}
                contentContainerStyle={styles.resultsContent}
                keyboardShouldPersistTaps="handled"
              >
                {occurrencesQuery.isLoading || birthdaysQuery.isLoading ? (
                  <View style={styles.loadingWrap}>
                    <ActivityIndicator size="small" color={colors.accent} />
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      Loading Calendar…
                    </Text>
                  </View>
                ) : null}

                {filteredEvents.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      CALENDAR EVENTS
                    </Text>
                    {filteredEvents.map((ev) => {
                      const day = ev.start.slice(0, 10);
                      return (
                        <Pressable
                          key={ev.id}
                          testID={`task-follow-option-event-${ev.id}`}
                          onPress={() => {
                            void onChangeFollow({
                              kind: 'event',
                              event_id: ev.id,
                              show_days_before: selectedLeadDays,
                            });
                            setPickerOpen(false);
                          }}
                          accessibilityRole="button"
                          accessibilityLabel={`Follow event ${ev.summary}`}
                          style={({ pressed }) => [
                            styles.optionRow,
                            {
                              borderRadius: controlRadius,
                              backgroundColor: pressed ? colors.bgHover : 'transparent',
                            },
                          ]}
                        >
                          <Calendar size={15} color={colors.accentText} strokeWidth={2} />
                          <View style={styles.optionCopy}>
                            <Text
                              numberOfLines={1}
                              style={[typography.body, { color: colors.textPrimary }]}
                            >
                              {ev.summary || 'Untitled event'}
                            </Text>
                            <Text style={[typography.micro, { color: colors.textMuted }]}>
                              {formatTaskShortDate(day, today, dateTimePrefs)}
                            </Text>
                          </View>
                        </Pressable>
                      );
                    })}
                  </View>
                ) : null}

                {filteredBirthdays.length > 0 ? (
                  <View style={styles.group}>
                    <Text style={[typography.micro, { color: colors.textMuted }]}>
                      BIRTHDAYS
                    </Text>
                    {filteredBirthdays.map((bday) => (
                      <Pressable
                        key={bday.contact_id}
                        testID={`task-follow-option-birthday-${bday.contact_id}`}
                        onPress={() => {
                          void onChangeFollow({
                            kind: 'birthday',
                            contact_id: bday.contact_id,
                            show_days_before: selectedLeadDays,
                          });
                          setPickerOpen(false);
                        }}
                        accessibilityRole="button"
                        accessibilityLabel={`Follow ${bday.summary}`}
                        style={({ pressed }) => [
                          styles.optionRow,
                          {
                            borderRadius: controlRadius,
                            backgroundColor: pressed ? colors.bgHover : 'transparent',
                          },
                        ]}
                      >
                        <Cake size={15} color={colors.accentText} strokeWidth={2} />
                        <View style={styles.optionCopy}>
                          <Text
                            numberOfLines={1}
                            style={[typography.body, { color: colors.textPrimary }]}
                          >
                            {bday.summary}
                          </Text>
                          <Text style={[typography.micro, { color: colors.textMuted }]}>
                            {formatTaskShortDate(bday.date, today, dateTimePrefs)}
                          </Text>
                        </View>
                      </Pressable>
                    ))}
                  </View>
                ) : null}

                {!occurrencesQuery.isLoading &&
                !birthdaysQuery.isLoading &&
                filteredEvents.length === 0 &&
                filteredBirthdays.length === 0 ? (
                  <View style={styles.loadingWrap}>
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      No upcoming events or birthdays found.
                    </Text>
                  </View>
                ) : null}
              </ScrollView>
            </Pressable>
          </Pressable>
        </KeyboardAvoidingView>
      </Modal>
    </View>
  );
}

const styles = StyleSheet.create({
  container: {
    gap: 8,
  },
  deletedBanner: {
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  deletedHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  deletedActions: {
    flexDirection: 'row',
    gap: 8,
  },
  deletedBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: 5,
    paddingHorizontal: 12,
    minHeight: 34,
    borderWidth: 1,
  },
  followCard: {
    borderWidth: 1,
    padding: 10,
    gap: 8,
  },
  followSummaryRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
  },
  detachIconBtn: {
    padding: 4,
  },
  leadGroup: {
    gap: 6,
  },
  leadPills: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 6,
  },
  leadPill: {
    paddingHorizontal: 9,
    paddingVertical: 5,
    borderWidth: 1,
    minHeight: 30,
    justifyContent: 'center',
  },
  attachFollowBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    paddingHorizontal: 10,
    minHeight: 36,
    borderWidth: 1,
    alignSelf: 'flex-start',
  },
  confirmBackdrop: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  confirmCard: {
    width: '100%',
    maxWidth: 400,
    borderWidth: 1,
    padding: 16,
    gap: 12,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
    marginTop: 4,
  },
  confirmBtn: {
    minHeight: designChromeMetrics.touchTargetMin,
    paddingHorizontal: 16,
    borderWidth: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  keyboardRoot: {
    flex: 1,
  },
  backdrop: {
    flex: 1,
  },
  backdropPhone: {
    justifyContent: 'flex-end',
  },
  backdropTablet: {
    justifyContent: 'center',
    alignItems: 'center',
    padding: 24,
  },
  sheet: {
    borderWidth: 1,
    overflow: 'hidden',
    maxHeight: '82%',
  },
  sheetPhone: {
    width: '100%',
  },
  sheetTablet: {
    width: '100%',
    maxWidth: 480,
  },
  modalHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 16,
    paddingVertical: 12,
    borderBottomWidth: 1,
  },
  modalLeadBar: {
    paddingHorizontal: 16,
    paddingTop: 10,
    gap: 6,
  },
  searchBox: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 16,
    marginTop: 10,
    paddingHorizontal: 10,
    borderWidth: 1,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  searchInput: {
    flex: 1,
    paddingVertical: 8,
  },
  resultsList: {
    maxHeight: 320,
    marginTop: 8,
  },
  resultsContent: {
    paddingHorizontal: 12,
    paddingBottom: 12,
    gap: 10,
  },
  group: {
    gap: 4,
  },
  optionRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 8,
    minHeight: designChromeMetrics.touchTargetMin,
  },
  optionCopy: {
    flex: 1,
    minWidth: 0,
  },
  loadingWrap: {
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 20,
    gap: 6,
  },
});

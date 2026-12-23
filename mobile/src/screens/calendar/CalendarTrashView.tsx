import {
  AlertTriangle,
  ArrowLeft,
  Calendar as CalendarIcon,
  ExternalLink,
  Repeat,
  RotateCcw,
  Trash2,
  WifiOff,
} from 'lucide-react-native';
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  FlatList,
  Pressable,
  StyleSheet,
  Text,
  View,
  type ListRenderItemInfo,
  type RefreshControlProps,
} from 'react-native';

import {
  formatWallDate,
  formatWallTime,
  instantToWallClock,
  projectToViewerWallClock,
  type CalendarDateTimePreferences,
} from '@/calendar-primitives';
import {
  SwipeDismissSheet,
  SwipeDismissSheetScrollView,
} from '@/surfaces';
import { useTheme } from '@/theme';

import {
  mergeCalendarTrashEntries,
  type CalendarCollectionTrashDetailResource,
  type CalendarCollectionTrashSummaryResource,
  type CalendarTrashEntry,
} from './calendar-collection-trash';
import {
  DEFAULT_CALENDAR_COLOR,
  buildCalendarSyncSettingsUrl,
  type CalendarSyncBannerInfo,
  type CalendarTrashItemResource,
} from './calendar-projection';

const EMPTY_TRASH_CALENDARS: readonly CalendarCollectionTrashSummaryResource[] = [];

function formatEventCount(count: number): string {
  return count === 1 ? '1 event' : `${count} events`;
}

/* -------------------------------------------------------------------------- */
/* Non-blocking Sync Conflict banner linking to HTTPS-validated web Settings  */
/* -------------------------------------------------------------------------- */

export interface CalendarSyncConflictBannerProps {
  readonly banner: CalendarSyncBannerInfo;
  readonly instanceUrl: string | null | undefined;
  readonly onOpenWebSettings: (url: string) => void | Promise<void>;
  readonly testID?: string;
}

/**
 * Non-blocking banner surfaced above the Calendar work surface whenever a
 * `Sync Connection` has unresolved `Sync Conflict`s or requires attention.
 * Never blocks Calendar browsing; opens the HTTPS-validated web Settings page.
 */
export function CalendarSyncConflictBanner({
  banner,
  instanceUrl,
  onOpenWebSettings,
  testID = 'calendar-sync-conflict-banner',
}: CalendarSyncConflictBannerProps) {
  const { theme } = useTheme();
  const { colors, radii, typography } = theme;
  const metrics = theme.surfaceMetrics;

  const targetUrl = useMemo(
    () => buildCalendarSyncSettingsUrl(instanceUrl, banner.connectionId),
    [banner.connectionId, instanceUrl],
  );

  return (
    <View
      testID={testID}
      accessibilityRole="alert"
      style={[
        styles.syncBanner,
        {
          backgroundColor: colors.waitingSurface,
          borderBottomColor: colors.statusWarn,
          paddingHorizontal: metrics.contentPaddingHorizontal,
        },
      ]}
    >
      <AlertTriangle size={16} color={colors.statusWarn} strokeWidth={2} />
      <View style={styles.syncBannerText}>
        <Text
          numberOfLines={1}
          style={[typography.caption, styles.syncBannerHeadline, { color: colors.textPrimary }]}
        >
          {banner.headline}
        </Text>
        <Text
          numberOfLines={2}
          style={[typography.caption, { color: colors.textSecondary }]}
        >
          {banner.detail}
        </Text>
      </View>
      {targetUrl ? (
        <Pressable
          testID="calendar-sync-conflict-open-web"
          onPress={() => void onOpenWebSettings(targetUrl)}
          accessibilityRole="link"
          accessibilityLabel="Open web Settings to review Sync Conflicts"
          style={({ pressed }) => [
            styles.syncBannerBtn,
            {
              borderRadius: radii.sm,
              borderColor: colors.statusWarn,
              backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
            },
          ]}
        >
          <Text style={[typography.caption, styles.syncBannerBtnLabel, { color: colors.textPrimary }]}>
            Open web Settings
          </Text>
          <ExternalLink size={12} color={colors.textPrimary} strokeWidth={2} />
        </Pressable>
      ) : null}
    </View>
  );
}

/* -------------------------------------------------------------------------- */
/* Calendar Trash view                                                        */
/* -------------------------------------------------------------------------- */

export interface CalendarTrashViewProps {
  readonly items: readonly CalendarTrashItemResource[];
  readonly calendars?: readonly CalendarCollectionTrashSummaryResource[];
  readonly supportsCalendarTrash?: boolean;
  readonly retentionDays: number;
  readonly timezone: string;
  readonly dateTimePrefs: Partial<CalendarDateTimePreferences>;
  readonly isLoading: boolean;
  readonly hasMore?: boolean;
  readonly isLoadingMore?: boolean;
  readonly isOffline?: boolean;
  readonly busy?: boolean;
  readonly errorMessage?: string | null;
  readonly refreshControl?: React.ReactElement;
  readonly onBack: () => void;
  readonly onRetry?: () => void;
  readonly onLoadMore?: () => void;
  readonly onRestore: (item: CalendarTrashItemResource) => void | Promise<void>;
  readonly onPermanentDelete: (item: CalendarTrashItemResource) => void | Promise<void>;
  readonly onRestoreCalendar?: (
    calendar: CalendarCollectionTrashSummaryResource,
  ) => void | Promise<void>;
  readonly onPermanentDeleteCalendar?: (
    calendar: CalendarCollectionTrashSummaryResource,
  ) => void | Promise<void>;
  readonly onLoadCalendarDetail?: (
    trashCalendarId: string,
  ) => Promise<CalendarCollectionTrashDetailResource>;
  readonly onEmptyTrash: () => void | Promise<void>;
  readonly testID?: string;
}

type ConfirmAction =
  | { readonly kind: 'item'; readonly item: CalendarTrashItemResource }
  | { readonly kind: 'calendar'; readonly calendar: CalendarCollectionTrashSummaryResource }
  | { readonly kind: 'all' };

function safeSwatch(color?: string | null): string {
  const trimmed = color?.trim() ?? '';
  return /^#[0-9a-fA-F]{6}$/.test(trimmed) ? trimmed : DEFAULT_CALENDAR_COLOR;
}

function formatDeletedLabel(
  iso: string,
  timezone: string,
  dateTimePrefs: Partial<CalendarDateTimePreferences>,
): string {
  const parsed = Date.parse(iso);
  if (Number.isNaN(parsed)) {
    return iso.slice(0, 10);
  }
  const day = instantToWallClock(parsed, timezone).slice(0, 10);
  return formatWallDate(day, dateTimePrefs, 'medium');
}

function formatTrashWhen(
  item: CalendarTrashItemResource,
  timezone: string,
  dateTimePrefs: Partial<CalendarDateTimePreferences>,
): string {
  const rawStart = item.starts_at?.trim() ?? '';
  if (!rawStart) {
    return '';
  }
  if (item.all_day || /^\d{4}-\d{2}-\d{2}$/.test(rawStart)) {
    return `${formatWallDate(rawStart.slice(0, 10), dateTimePrefs, 'medium')} · All day`;
  }
  const startWall = projectToViewerWallClock(rawStart, timezone);
  const datePart = formatWallDate(startWall.slice(0, 10), dateTimePrefs, 'medium');
  const startTime = formatWallTime(startWall, dateTimePrefs);
  if (item.ends_at?.trim()) {
    const endWall = projectToViewerWallClock(item.ends_at, timezone);
    const endTime = formatWallTime(endWall, dateTimePrefs);
    return `${datePart} · ${startTime} – ${endTime}`;
  }
  return `${datePart} · ${startTime}`;
}

/**
 * Calendar Trash view (#1118, #1321):
 * - Virtualized `FlatList` combining trashed local Calendar bundles and
 *   soft-deleted Calendar events with retention-days notice
 * - Atomic local Calendar bundle preview & restore, individual event Restore,
 *   permanent delete with confirmation, and Empty Trash with confirmation
 * - Honors tablet Flat Architectural lock / surface metrics and `Phone look` in Light & Dark
 */
export function CalendarTrashView({
  items,
  calendars = EMPTY_TRASH_CALENDARS,
  supportsCalendarTrash = false,
  retentionDays,
  timezone,
  dateTimePrefs,
  isLoading,
  hasMore = false,
  isLoadingMore = false,
  isOffline = false,
  busy = false,
  errorMessage = null,
  refreshControl,
  onBack,
  onRetry,
  onLoadMore,
  onRestore,
  onPermanentDelete,
  onRestoreCalendar,
  onPermanentDeleteCalendar,
  onLoadCalendarDetail,
  onEmptyTrash,
  testID = 'calendar-trash-view',
}: CalendarTrashViewProps) {
  const { theme } = useTheme();
  const { colors, radii, spacing, typography } = theme;

  const metrics = theme.surfaceMetrics;
  const isCardSurface = metrics.itemUsesCard;
  const actionsDisabled = isOffline || busy;

  const [confirmAction, setConfirmAction] = useState<ConfirmAction | null>(null);
  const [previewCalendar, setPreviewCalendar] =
    useState<CalendarCollectionTrashSummaryResource | null>(null);
  const [previewDetail, setPreviewDetail] =
    useState<CalendarCollectionTrashDetailResource | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const previewReqSeqRef = useRef(0);

  const entries = useMemo(
    () => mergeCalendarTrashEntries(items, calendars, { hasMoreEvents: hasMore }),
    [calendars, hasMore, items],
  );

  const closePreview = useCallback(() => {
    previewReqSeqRef.current += 1;
    setPreviewCalendar(null);
    setPreviewDetail(null);
    setPreviewLoading(false);
    setPreviewError(null);
  }, []);

  const handleOpenCalendarPreview = useCallback(
    async (cal: CalendarCollectionTrashSummaryResource) => {
      if (!onLoadCalendarDetail) {
        return;
      }
      const seq = ++previewReqSeqRef.current;
      setPreviewCalendar(cal);
      setPreviewDetail(null);
      setPreviewError(null);
      setPreviewLoading(true);
      try {
        const detail = await onLoadCalendarDetail(cal.id);
        if (previewReqSeqRef.current !== seq) {
          return;
        }
        setPreviewDetail(detail);
      } catch (err) {
        if (previewReqSeqRef.current !== seq) {
          return;
        }
        setPreviewError(
          err instanceof Error && err.message.trim()
            ? err.message.trim()
            : 'Could not load this trashed Calendar.',
        );
      } finally {
        if (previewReqSeqRef.current === seq) {
          setPreviewLoading(false);
        }
      }
    },
    [onLoadCalendarDetail],
  );

  const handleAcceptConfirm = useCallback(async () => {
    if (!confirmAction) {
      return;
    }
    const action = confirmAction;
    setConfirmAction(null);
    if (action.kind === 'item') {
      await onPermanentDelete(action.item);
    } else if (action.kind === 'calendar') {
      if (previewCalendar?.id === action.calendar.id) {
        closePreview();
      }
      await onPermanentDeleteCalendar?.(action.calendar);
    } else {
      closePreview();
      await onEmptyTrash();
    }
  }, [
    closePreview,
    confirmAction,
    onEmptyTrash,
    onPermanentDelete,
    onPermanentDeleteCalendar,
    previewCalendar?.id,
  ]);

  const handleRestoreCalendarPress = useCallback(
    async (cal: CalendarCollectionTrashSummaryResource) => {
      if (previewCalendar?.id === cal.id) {
        closePreview();
      }
      await onRestoreCalendar?.(cal);
    },
    [closePreview, onRestoreCalendar, previewCalendar?.id],
  );

  const renderEntry = useCallback(
    ({ item: entry }: ListRenderItemInfo<CalendarTrashEntry>) => {
      const rowContainerStyle = isCardSurface
        ? {
            marginHorizontal: spacing.md,
            marginVertical: spacing.xs,
            borderRadius: metrics.itemRadius,
            borderWidth: 1,
            borderColor: colors.borderHairline,
            backgroundColor: colors.bgElevated,
            padding: spacing.md,
          }
        : {
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderBottomColor: colors.borderHairline,
            backgroundColor: colors.bgCanvas,
            paddingHorizontal: metrics.contentPaddingHorizontal,
            paddingVertical: spacing.md,
          };

      if (entry.kind === 'calendar') {
        const { calendar: cal } = entry;
        const swatch = safeSwatch(cal.color);
        const deleted = formatDeletedLabel(cal.deleted_at, timezone, dateTimePrefs);
        const headerContent = (
          <View style={styles.rowMain}>
            <View style={styles.rowTitleLine}>
              <View style={[styles.swatch, { backgroundColor: swatch }]} />
              <CalendarIcon size={14} color={colors.textSecondary} strokeWidth={1.85} />
              <Text
                numberOfLines={2}
                style={[typography.body, styles.rowTitle, { color: colors.textPrimary }]}
              >
                {cal.name}
              </Text>
              <View
                style={[
                  styles.recurringBadge,
                  {
                    borderRadius: radii.xs,
                    backgroundColor: colors.bgSubtle,
                    borderColor: colors.borderHairline,
                  },
                ]}
              >
                <Text style={[styles.badgeText, { color: colors.textSecondary }]}>Calendar</Text>
              </View>
            </View>
            <View style={styles.metaLine}>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {formatEventCount(cal.event_count)}
              </Text>
              {deleted ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  · Deleted {deleted}
                </Text>
              ) : null}
            </View>
            <Text style={[typography.caption, { color: colors.textMuted }]}>
              Restores calendar and events together.
            </Text>
          </View>
        );

        return (
          <View
            testID={`calendar-trash-calendar-row-${cal.id}`}
            style={[styles.row, rowContainerStyle]}
          >
            {onLoadCalendarDetail ? (
              <Pressable
                testID={`calendar-trash-calendar-preview-trigger-${cal.id}`}
                onPress={() => void handleOpenCalendarPreview(cal)}
                accessibilityRole="button"
                accessibilityLabel={`Preview trashed Calendar ${cal.name}`}
              >
                {headerContent}
              </Pressable>
            ) : (
              headerContent
            )}

            <View style={styles.rowActions}>
              <Pressable
                testID={`calendar-trash-restore-calendar-${cal.id}`}
                disabled={actionsDisabled || !onRestoreCalendar}
                onPress={() => void handleRestoreCalendarPress(cal)}
                accessibilityRole="button"
                accessibilityLabel={`Restore Calendar ${cal.name}`}
                accessibilityState={{ disabled: actionsDisabled || !onRestoreCalendar }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onRestoreCalendar ? 0.45 : 1,
                  },
                ]}
              >
                <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
                <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                  Restore calendar
                </Text>
              </Pressable>

              <Pressable
                testID={`calendar-trash-delete-calendar-${cal.id}`}
                disabled={actionsDisabled || !onPermanentDeleteCalendar}
                onPress={() => setConfirmAction({ kind: 'calendar', calendar: cal })}
                accessibilityRole="button"
                accessibilityLabel={`Delete Calendar ${cal.name} permanently`}
                accessibilityState={{ disabled: actionsDisabled || !onPermanentDeleteCalendar }}
                style={({ pressed }) => [
                  styles.actionBtn,
                  {
                    borderRadius: radii.sm,
                    borderColor: colors.borderHairline,
                    backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                    opacity: actionsDisabled || !onPermanentDeleteCalendar ? 0.45 : 1,
                  },
                ]}
              >
                <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  Delete permanently
                </Text>
              </Pressable>
            </View>
          </View>
        );
      }

      const item = entry.event;
      const title = item.summary?.trim() || '(No title)';
      const when = formatTrashWhen(item, timezone, dateTimePrefs);
      const deleted = formatDeletedLabel(item.deleted_at, timezone, dateTimePrefs);
      const swatch = safeSwatch(item.calendar_color);
      const calendarLabel = item.calendar_name
        ? item.calendar_id
          ? item.calendar_name
          : `Formerly in ${item.calendar_name}`
        : '';

      return (
        <View
          testID={`calendar-trash-row-${item.id}`}
          style={[styles.row, rowContainerStyle]}
        >
          <View style={styles.rowMain}>
            <View style={styles.rowTitleLine}>
              <View style={[styles.swatch, { backgroundColor: swatch }]} />
              <Text
                numberOfLines={2}
                style={[typography.body, styles.rowTitle, { color: colors.textPrimary }]}
              >
                {title}
              </Text>
              {item.recurring ? (
                <View
                  style={[
                    styles.recurringBadge,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                    },
                  ]}
                >
                  <Repeat size={11} color={colors.textSecondary} strokeWidth={2} />
                  <Text style={[styles.badgeText, { color: colors.textSecondary }]}>
                    Recurring
                  </Text>
                </View>
              ) : null}
              {item.trash_kind === 'occurrence' || item.trash_kind === 'following' ? (
                <View
                  style={[
                    styles.recurringBadge,
                    {
                      borderRadius: radii.xs,
                      backgroundColor: colors.bgSubtle,
                      borderColor: colors.borderHairline,
                    },
                  ]}
                >
                  <Text style={[styles.badgeText, { color: colors.textSecondary }]}>
                    {item.trash_kind === 'occurrence' ? 'One occurrence' : 'This & following'}
                  </Text>
                </View>
              ) : null}
            </View>

            {when ? (
              <Text style={[typography.caption, { color: colors.textSecondary }]}>{when}</Text>
            ) : null}

            <View style={styles.metaLine}>
              {calendarLabel ? (
                <View style={styles.metaChip}>
                  <CalendarIcon size={11} color={colors.textMuted} strokeWidth={1.9} />
                  <Text style={[typography.caption, { color: colors.textMuted }]}>
                    {calendarLabel}
                  </Text>
                </View>
              ) : null}
              {item.location ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  · {item.location}
                </Text>
              ) : null}
              {deleted ? (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  · Deleted {deleted}
                </Text>
              ) : null}
            </View>
          </View>

          <View style={styles.rowActions}>
            <Pressable
              testID={`calendar-trash-restore-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => void onRestore(item)}
              accessibilityRole="button"
              accessibilityLabel={`Restore ${title}`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <RotateCcw size={13} color={colors.accentText} strokeWidth={2} />
              <Text style={[typography.caption, { color: colors.accentText, fontWeight: '600' }]}>
                Restore
              </Text>
            </Pressable>

            <Pressable
              testID={`calendar-trash-delete-${item.id}`}
              disabled={actionsDisabled}
              onPress={() => setConfirmAction({ kind: 'item', item })}
              accessibilityRole="button"
              accessibilityLabel={`Delete ${title} permanently`}
              accessibilityState={{ disabled: actionsDisabled }}
              style={({ pressed }) => [
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
                  opacity: actionsDisabled ? 0.45 : 1,
                },
              ]}
            >
              <Trash2 size={13} color={colors.statusErr} strokeWidth={1.9} />
              <Text style={[typography.caption, { color: colors.statusErr }]}>
                Delete permanently
              </Text>
            </Pressable>
          </View>
        </View>
      );
    },
    [
      actionsDisabled,
      colors.accentText,
      colors.bgCanvas,
      colors.bgElevated,
      colors.bgHover,
      colors.bgSubtle,
      colors.borderHairline,
      colors.statusErr,
      colors.textMuted,
      colors.textPrimary,
      colors.textSecondary,
      dateTimePrefs,
      handleOpenCalendarPreview,
      handleRestoreCalendarPress,
      isCardSurface,
      metrics.contentPaddingHorizontal,
      metrics.itemRadius,
      onLoadCalendarDetail,
      onPermanentDeleteCalendar,
      onRestore,
      onRestoreCalendar,
      radii.sm,
      radii.xs,
      spacing.md,
      spacing.xs,
      timezone,
      typography.body,
      typography.caption,
    ],
  );

  return (
    <View
      testID={testID}
      style={[
        styles.root,
        { backgroundColor: isCardSurface ? colors.bgSubtle : colors.bgCanvas },
      ]}
    >
      {/* Header bar with Back to Calendar + Empty Trash */}
      <View
        style={[
          styles.headerBar,
          {
            backgroundColor: colors.bgCanvas,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Pressable
          testID="calendar-trash-back"
          onPress={onBack}
          accessibilityRole="button"
          accessibilityLabel="Back to Calendar"
          style={({ pressed }) => [
            styles.actionBtn,
            {
              borderRadius: radii.sm,
              borderColor: colors.borderHairline,
              backgroundColor: pressed ? colors.bgHover : colors.bgSubtle,
            },
          ]}
        >
          <ArrowLeft size={14} color={colors.textPrimary} strokeWidth={2} />
          <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
            Back to Calendar
          </Text>
        </Pressable>

        {entries.length > 0 ? (
          <Pressable
            testID="calendar-trash-empty-button"
            disabled={actionsDisabled}
            onPress={() => setConfirmAction({ kind: 'all' })}
            accessibilityRole="button"
            accessibilityLabel="Empty Calendar Trash"
            accessibilityState={{ disabled: actionsDisabled }}
            style={({ pressed }) => [
              styles.actionBtn,
              {
                borderRadius: radii.sm,
                borderColor: colors.statusErr,
                backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                opacity: actionsDisabled ? 0.45 : 1,
              },
            ]}
          >
            <Trash2 size={13} color={colors.statusErr} strokeWidth={2} />
            <Text style={[typography.caption, { color: colors.statusErr, fontWeight: '600' }]}>
              Empty Trash
            </Text>
          </Pressable>
        ) : null}
      </View>

      {/* Retention notice */}
      <View
        style={[
          styles.retentionBar,
          {
            backgroundColor: colors.bgSubtle,
            borderBottomColor: colors.borderHairline,
            paddingHorizontal: metrics.contentPaddingHorizontal,
          },
        ]}
      >
        <Trash2 size={14} color={colors.textMuted} strokeWidth={1.85} />
        <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
          {`Items in Trash are permanently deleted after ${retentionDays} days.`}
        </Text>
      </View>

      {isOffline ? (
        <View
          testID="calendar-trash-offline"
          style={[
            styles.retentionBar,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <WifiOff size={14} color={colors.textMuted} strokeWidth={1.85} />
          <Text style={[typography.caption, { color: colors.textSecondary, flex: 1 }]}>
            Connect to restore or permanently delete trashed events.
          </Text>
        </View>
      ) : null}

      {errorMessage ? (
        <View
          testID="calendar-trash-error"
          accessibilityRole="alert"
          style={[
            styles.retentionBar,
            {
              backgroundColor: colors.bgElevated,
              borderBottomColor: colors.borderHairline,
              paddingHorizontal: metrics.contentPaddingHorizontal,
            },
          ]}
        >
          <Text style={[typography.caption, { color: colors.statusErr, flex: 1 }]}>
            {errorMessage}
          </Text>
          {onRetry ? (
            <Pressable
              testID="calendar-trash-retry"
              onPress={onRetry}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                { borderRadius: radii.sm, borderColor: colors.borderStrong },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                Try again
              </Text>
            </Pressable>
          ) : null}
        </View>
      ) : null}

      {/* Inline destructive confirmation card */}
      {confirmAction ? (
        <View
          testID={
            confirmAction.kind === 'all'
              ? 'calendar-trash-empty-confirm'
              : 'calendar-trash-delete-confirm'
          }
          accessibilityRole="alert"
          style={[
            styles.confirmCard,
            {
              marginHorizontal: metrics.contentPaddingHorizontal,
              marginTop: spacing.sm,
              borderRadius: radii.md,
              borderColor: colors.statusErr,
              backgroundColor: colors.bgElevated,
              padding: spacing.md,
            },
          ]}
        >
          <Text style={[typography.secondary, { color: colors.textPrimary, fontWeight: '600' }]}>
            {confirmAction.kind === 'all'
              ? 'Empty Calendar Trash?'
              : confirmAction.kind === 'calendar'
                ? 'Delete Calendar permanently?'
                : 'Delete permanently?'}
          </Text>
          <Text style={[typography.caption, { color: colors.textSecondary }]}>
            {confirmAction.kind === 'all'
              ? calendars.length > 0 || supportsCalendarTrash
                ? 'Every event and calendar in Calendar Trash will be permanently deleted. This cannot be undone.'
                : 'Every event in Calendar Trash will be permanently deleted. This cannot be undone.'
              : confirmAction.kind === 'calendar'
                ? `"${confirmAction.calendar.name}" and its ${formatEventCount(confirmAction.calendar.event_count)} will be removed permanently. This cannot be undone.`
                : `"${confirmAction.item.summary?.trim() || '(No title)'}" will be removed permanently. This cannot be undone.`}
          </Text>
          <View style={styles.confirmActions}>
            <Pressable
              testID="calendar-trash-confirm-cancel"
              onPress={() => setConfirmAction(null)}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.borderHairline,
                  backgroundColor: colors.bgSubtle,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.textPrimary }]}>Cancel</Text>
            </Pressable>
            <Pressable
              testID="calendar-trash-confirm-accept"
              onPress={() => void handleAcceptConfirm()}
              accessibilityRole="button"
              style={[
                styles.actionBtn,
                {
                  borderRadius: radii.sm,
                  borderColor: colors.statusErr,
                  backgroundColor: colors.statusErr,
                },
              ]}
            >
              <Text style={[typography.caption, { color: colors.accentFg, fontWeight: '600' }]}>
                {confirmAction.kind === 'all' ? 'Empty Trash' : 'Delete permanently'}
              </Text>
            </Pressable>
          </View>
        </View>
      ) : null}

      {/* Body */}
      {isLoading && entries.length === 0 ? (
        <View style={styles.centeredState}>
          <ActivityIndicator color={colors.accent} />
          <Text style={[typography.secondary, { color: colors.textSecondary }]}>
            Loading Trash…
          </Text>
        </View>
      ) : entries.length === 0 ? (
        <View testID="calendar-trash-empty" style={styles.centeredState}>
          <Trash2 size={28} color={colors.textMuted} strokeWidth={1.6} />
          <Text style={[typography.body, { color: colors.textPrimary, fontWeight: '600' }]}>
            Trash is empty.
          </Text>
          <Text style={[typography.caption, styles.emptySubtext, { color: colors.textSecondary }]}>
            {supportsCalendarTrash
              ? `Deleted events and calendars stay here for ${retentionDays} days before being permanently removed.`
              : `Deleted events stay here for ${retentionDays} days before being permanently removed.`}
          </Text>
        </View>
      ) : (
        <FlatList
          testID="calendar-trash-list"
          data={entries}
          keyExtractor={(entry) => `${entry.kind}:${entry.id}`}
          renderItem={renderEntry}
          refreshControl={refreshControl as React.ReactElement<RefreshControlProps> | undefined}
          onEndReached={() => {
            if (hasMore && !isLoadingMore) {
              onLoadMore?.();
            }
          }}
          onEndReachedThreshold={0.4}
          ListFooterComponent={
            isLoadingMore ? (
              <View testID="calendar-trash-loading-more" style={styles.footerWrap}>
                <ActivityIndicator size="small" color={colors.accent} />
                <Text style={[typography.caption, { color: colors.textSecondary }]}>
                  Loading more trashed events…
                </Text>
              </View>
            ) : hasMore && onLoadMore ? (
              <View style={styles.footerWrap}>
                <Pressable
                  testID="calendar-trash-load-more"
                  onPress={onLoadMore}
                  accessibilityRole="button"
                  accessibilityLabel="Load more trashed events"
                  style={({ pressed }) => [
                    styles.actionBtn,
                    {
                      borderRadius: radii.sm,
                      borderColor: colors.borderStrong,
                      backgroundColor: pressed ? colors.bgHover : colors.bgElevated,
                    },
                  ]}
                >
                  <Text style={[typography.caption, { color: colors.textPrimary, fontWeight: '600' }]}>
                    Load more
                  </Text>
                </Pressable>
              </View>
            ) : undefined
          }
          removeClippedSubviews={false}
          contentContainerStyle={styles.listContent}
        />
      )}

      {/* Read-only trashed Calendar bundle preview sheet */}
      <SwipeDismissSheet
        visible={previewCalendar !== null}
        onDismiss={closePreview}
        testID="calendar-trash-bundle-preview-sheet"
        backdropAccessibilityLabel="Close trashed Calendar preview"
      >
        {previewCalendar ? (
          <View style={styles.previewSheetRoot}>
            <View
              style={[
                styles.previewHeader,
                { borderBottomColor: colors.borderHairline, paddingHorizontal: spacing.md },
              ]}
            >
              <View style={styles.rowTitleLine}>
                <View
                  style={[styles.swatch, { backgroundColor: safeSwatch(previewCalendar.color) }]}
                />
                <CalendarIcon size={16} color={colors.textSecondary} strokeWidth={1.85} />
                <Text
                  numberOfLines={1}
                  style={[typography.body, styles.rowTitle, { color: colors.textPrimary }]}
                >
                  {previewCalendar.name}
                </Text>
              </View>
              <Text style={[typography.caption, { color: colors.textSecondary }]}>
                {`${formatEventCount(previewCalendar.event_count)} · Deleted ${formatDeletedLabel(previewCalendar.deleted_at, timezone, dateTimePrefs)}`}
              </Text>
            </View>

            <SwipeDismissSheetScrollView
              style={styles.previewBody}
              contentContainerStyle={{ padding: spacing.md, gap: spacing.sm }}
            >
              {previewLoading ? (
                <View style={styles.previewCentered}>
                  <ActivityIndicator color={colors.accent} />
                  <Text style={[typography.caption, { color: colors.textSecondary }]}>
                    Loading calendar events…
                  </Text>
                </View>
              ) : previewError ? (
                <Text style={[typography.caption, { color: colors.statusErr }]}>
                  {previewError}
                </Text>
              ) : previewDetail && previewDetail.events.length > 0 ? (
                <>
                  {previewDetail.events.map((ev) => {
                    const evTitle = ev.summary?.trim() || '(No title)';
                    const evWhen = formatTrashWhen(ev, timezone, dateTimePrefs);
                    return (
                      <View
                        key={ev.id}
                        testID={`calendar-trash-preview-event-${ev.id}`}
                        style={[
                          styles.previewEventRow,
                          { borderBottomColor: colors.borderHairline },
                        ]}
                      >
                        <Text
                          style={[typography.secondary, { color: colors.textPrimary, fontWeight: '500' }]}
                        >
                          {evTitle}
                        </Text>
                        {evWhen ? (
                          <Text style={[typography.caption, { color: colors.textSecondary }]}>
                            {evWhen}
                          </Text>
                        ) : null}
                      </View>
                    );
                  })}
                  {previewDetail.event_count > previewDetail.events.length ? (
                    <Text style={[typography.caption, { color: colors.textMuted }]}>
                      {`Showing ${previewDetail.events.length} of ${previewDetail.event_count} events.`}
                    </Text>
                  ) : null}
                </>
              ) : (
                <Text style={[typography.caption, { color: colors.textMuted }]}>
                  No events were in this calendar.
                </Text>
              )}
            </SwipeDismissSheetScrollView>
          </View>
        ) : null}
      </SwipeDismissSheet>
    </View>
  );
}

const styles = StyleSheet.create({
  syncBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  syncBannerText: {
    flex: 1,
    minWidth: 0,
    gap: 1,
  },
  syncBannerHeadline: {
    fontWeight: '600',
  },
  syncBannerBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 32,
    paddingHorizontal: 10,
    borderWidth: 1,
  },
  syncBannerBtnLabel: {
    fontWeight: '600',
  },
  root: {
    flex: 1,
    minHeight: 0,
    minWidth: 0,
  },
  headerBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: 1,
  },
  retentionBar: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingVertical: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  confirmCard: {
    borderWidth: 1,
    gap: 8,
  },
  confirmActions: {
    flexDirection: 'row',
    justifyContent: 'flex-end',
    gap: 8,
  },
  centeredState: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 24,
  },
  emptySubtext: {
    textAlign: 'center',
  },
  listContent: {
    paddingVertical: 6,
    paddingBottom: 24,
  },
  row: {
    gap: 10,
  },
  rowMain: {
    gap: 4,
  },
  rowTitleLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  swatch: {
    width: 10,
    height: 10,
    borderRadius: 3,
  },
  rowTitle: {
    fontWeight: '600',
    flexShrink: 1,
  },
  recurringBadge: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    borderWidth: 1,
    paddingHorizontal: 6,
    paddingVertical: 2,
  },
  badgeText: {
    fontSize: 11,
    fontWeight: '500',
  },
  metaLine: {
    flexDirection: 'row',
    alignItems: 'center',
    flexWrap: 'wrap',
    gap: 6,
  },
  metaChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
  },
  rowActions: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    flexWrap: 'wrap',
  },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 5,
    minHeight: 34,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderWidth: 1,
  },
  footerWrap: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 14,
    gap: 6,
  },
  previewSheetRoot: {
    maxHeight: 460,
  },
  previewHeader: {
    gap: 4,
    paddingBottom: 12,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  previewBody: {
    maxHeight: 380,
  },
  previewCentered: {
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingVertical: 24,
  },
  previewEventRow: {
    gap: 2,
    paddingBottom: 8,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
});
